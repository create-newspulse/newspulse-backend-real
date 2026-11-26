'use strict';

const News = require('../models/News');
const { Types: { ObjectId } } = require('mongoose');
const Article = require('../models/Article');
const CommunitySubmission = require('../models/CommunitySubmission');
const YouthPulseSubmission = require('../models/YouthPulseSubmission');
const { getStoryKeys, getStorySlugs } = require('./articleSlugUniqueness.service');
const { canonicalizeSlug, getSlugCandidates, isLocalizedArticleSlug, pickLocalizedArticleSlug } = require('../lib/slug');
const { COMMUNITY_REVIEW_LABELS, normalizeWorkflowStatus } = require('./communitySubmissionWorkflow');
const { references, assertProvenance, isMarkedTranslation, isRemoved } = require('./communityHandoffOwnership');
const { buildPubliclyVisiblePublicArticleFilter, isPubliclyVisibleNewsArticle, normalizeLang } = require('./publicArticleVisibility.service');
const {
  assertPublicCopyIdentity, assertTranslationSourceLanguage, buildTranslationGroupStatus,
  resolvePersistedTranslationSourceId, resolveRowLang, TRANSLATION_SOURCE_IDENTITY_INVALID,
} = require('./translationGroupStatus');

const PUBLICATION_STATUSES = Object.freeze([
  'not_published', 'draft', 'scheduled', 'published', 'unpublished', 'deleted', 'unverified',
]);
const BATCH_SIZE = 100;
const IDENTITY = '_id slug slugs language lang originalLang sourceLanguage sourceArticleId translationMeta translationGroupId translationKey';
const VISIBILITY = 'status publishedAt publishAt scheduledAt embargoUntil locked deletedAt isDeleted visibility isPrivate workflow.locked workflow.embargoUntil';
const PROVENANCE = 'communityReportId source sourceType submissionSource originType youthPulseSubmissionId youthPulseContributorId';
const NEWS_FIELDS = `${IDENTITY} ${VISIBILITY} ${PROVENANCE} isTranslated machineGenerated humanEdited translatedByProvider translatedAt translationJobId`;
const COPY_FIELDS = `${IDENTITY} ${VISIBILITY} sourceNewsId ${PROVENANCE}`;

function token(value) {
  return typeof value === 'string' ? value.trim().toLowerCase().replace(/[\s-]+/g, '_') : '';
}

function id(value) {
  const s = typeof value === 'string' ? value.trim() : typeof value?.toHexString === 'function' ? value.toHexString() : null;
  return typeof s === 'string' && /^[a-f\d]{24}$/i.test(s) ? s.toLowerCase() : null;
}

// Desk queries may populate either forward reference. Never trust any fields from that population.
function forwardId(value) { return id(value) || id(value?._id); }

function publication(publicationStatus) {
  return { publicationStatus, isPublished: false, publicUrl: null, editions: [],
    publicArticleId: null, publishedAt: null, publicSlug: null, publicSlugs: null };
}

function hasPublicationHint(doc) {
  return doc.linkedArticleId != null || doc.articleId != null || doc.publishedAt != null
    || !!(doc.articleSlug || doc.linkedArticleSlug)
    || ['publish', 'published', 'published_final', 'scheduled', 'draft_created', 'unpublished'].includes(token(doc.status));
}

function getCommunityReviewStatus(doc) {
  const status = token(doc.status);
  if (doc.isDeleted === true || ['trash', 'trashed', 'discarded', 'deleted'].includes(status)) return 'DELETED';
  if (status === 'withdrawn') return 'WITHDRAWN';
  if (status === 'archived') return 'ARCHIVED';
  if (COMMUNITY_REVIEW_LABELS.approved.includes(status)) return 'APPROVED';
  if (COMMUNITY_REVIEW_LABELS.rejected.includes(status)) return 'REJECTED';
  const workflow = normalizeWorkflowStatus(status);
  if (!workflow && COMMUNITY_REVIEW_LABELS.pending.includes(status)) return 'UNDER_REVIEW';
  if (['NEW', 'AI_REVIEWED'].includes(workflow)) return 'UNDER_REVIEW';
  // A historical publication label is not an editorial decision.
  return workflow && workflow !== 'PUBLISHED' ? workflow : 'UNKNOWN';
}

function isPendingReview(reviewStatus) {
  return ['SUBMITTED', 'UNDER_REVIEW', 'NEEDS_REVISION'].includes(reviewStatus);
}

function reporterStoryState(doc, evidence) {
  const reviewStatus = getCommunityReviewStatus(doc);
  return {
    reviewStatus, isReceived: reviewStatus !== 'DRAFT',
    portalStatus: evidence.isPublished ? 'PUBLISHED' : reviewStatus,
    // Preserve documented workflow labels for old clients, not obsolete publication claims or unknown strings.
    rawStatus: reviewStatus !== 'UNKNOWN' ? doc.status : null,
    publicationStatus: evidence.publicationStatus, isPublished: evidence.isPublished,
    publicUrl: evidence.publicUrl, editions: evidence.editions,
  };
}

function matchesReporterStoryFilters(doc, evidence, { status, publicationStatus }) {
  if ((publicationStatus != null && typeof publicationStatus !== 'string') || (status != null && typeof status !== 'string')) return false;
  const state = token(publicationStatus);
  if (state && state !== 'all' && (state === 'not_published' ? evidence.isPublished : state !== evidence.publicationStatus)) return false;
  const requested = token(status);
  if (!requested || requested === 'all') return true;
  if (requested === 'published') return evidence.isPublished;
  const review = getCommunityReviewStatus(doc);
  if (requested === 'pending') return isPendingReview(review);
  if (requested === 'received') return review !== 'DRAFT';
  return requested === token(review) || (review !== 'UNKNOWN' && requested === token(doc.status));
}

function add(index, key, row) {
  if (!key) return;
  if (!index.has(key)) index.set(key, []);
  index.get(key).push(row);
}

function visibilityState(doc, now) {
  if (isRemoved(doc)) return 'deleted';
  if (doc.status === 'scheduled') return 'scheduled';
  if (doc.status === 'draft') return doc.publishedAt != null ? 'unpublished' : 'draft';
  if (doc.status === 'archived') return 'unpublished';
  if (doc.status !== 'published') return 'unverified';
  const gates = [doc.publishedAt, doc.publishAt, doc.scheduledAt, doc.embargoUntil, doc.workflow?.embargoUntil];
  // Native BSON dates match the reader's Mongo $lte predicates. A parseable legacy string does not.
  if (gates.some(v => v != null && (!(v instanceof Date) || !Number.isFinite(v.getTime())))
    || (doc.workflow != null && (typeof doc.workflow !== 'object' || Array.isArray(doc.workflow)))
    || [doc.locked, doc.workflow?.locked, doc.isPrivate].some(v => v != null && typeof v !== 'boolean')
    || (doc.visibility != null && typeof doc.visibility !== 'string')) return 'unverified';
  if (isPubliclyVisibleNewsArticle(doc, { now })) return 'published';
  if (gates.some(date => date != null && date > now)) return 'scheduled';
  return 'unpublished';
}

function verifyCopy(copy, edition, submission, identity) {
  const language = resolveRowLang(edition);
  assertProvenance(copy, submission);
  if (copy.originalLang && normalizeLang(copy.originalLang) !== language) return false;
  assertPublicCopyIdentity(copy, {
    ...identity, editionId: edition._id, editionLanguage: language,
  });
  return true;
}

function invalidIdentity(error) {
  return ['COMMUNITY_HANDOFF_CONFLICT', TRANSLATION_SOURCE_IDENTITY_INVALID].includes(error.code);
}

function fieldValues(value) {
  return value == null ? [] : Array.isArray(value) ? value.flat(Infinity) : [value];
}

function indexFields(docs, fields, convert = value => value) {
  const index = new Map();
  for (const doc of docs) for (const field of fields) {
    const value = field.split('.').reduce((obj, k) => obj?.[k], doc);
    for (const item of fieldValues(value)) add(index, convert(item), doc);
  }
  return index;
}

function selectRows(index, keys) {
  return [...new Set(keys.flatMap(key => index.get(key) || []))];
}

const slugFields = ['slug', 'slugs.en', 'slugs.hi', 'slugs.gu'];
const sourceFields = ['sourceArticleId', 'translationMeta.sourceArticleId'];
const keyFields = ['translationKey', 'translationGroupId'];
const forwardFields = ['linkedArticleId', 'articleId'];
const hintFields = ['linkedArticleSlug', 'articleSlug'];
const keyClauses = keys => keys.length ? keyFields.map(field => ({ [field]: { $in: keys } })) : [];
const storedHints = doc => hintFields.map(field => doc[field]).filter(s => s != null && s !== '');

function findRows(model, filter, fields, extraProjection) {
  const projection = Object.fromEntries(fields.split(' ').map(k => [k, 1]));
  return model.collection.find(filter, { projection: { ...projection, ...extraProjection } }).toArray();
}

function resolveStory(submission, source, rows, copies, indexes, now) {
  const sourceId = id(source._id);
  const linked = forwardId(submission.linkedArticleId);
  const article = forwardId(submission.articleId);
  const { newsById, claimsById, claimsBySlug, youthById, aliasNews, aliasCopies, publicAliases } = indexes;
  if (id(source.communityReportId) !== id(submission._id)
    || (submission.linkedArticleId != null && linked !== sourceId)
    || (submission.articleId != null && !article) || (!linked && !article)
    || rows.length > 3) return publication('unverified');
  for (const row of rows) assertProvenance(row, submission);

  const keys = getStoryKeys(source);
  const sourceState = visibilityState(source, now);
  const declared = resolvePersistedTranslationSourceId(source);
  const baseLang = resolveRowLang(source);
  const standalone = !declared && rows.length === 1;
  if (standalone) {
    if (keys.length > 1 || isMarkedTranslation(source)
      || keyFields.some(field => source[field] != null && typeof source[field] !== 'string')) return publication('unverified');
    assertTranslationSourceLanguage(source, baseLang);
  } else if (buildTranslationGroupStatus(source, rows).sourceArticleId !== sourceId) {
    return publication('unverified');
  }
  const identity = { sourceId, baseLang, groupKey: rows.flatMap(getStoryKeys)[0] || null };
  const members = new Map(rows.map(row => [id(row._id), row]));
  const byOwner = new Map();
  for (const copy of copies) {
    const owner = id(copy.sourceNewsId);
    if (!members.has(owner) || byOwner.has(owner) || !verifyCopy(copy, members.get(owner), submission, identity)) {
      return publication('unverified');
    }
    byOwner.set(owner, copy);
  }
  const reference = article && copies.find(copy => id(copy._id) === article);
  // Historical handoff often stored the CMS id in articleId. A genuine Article id must prove
  // its *own* native edition, never a same-language or same-slug substitute.
  if (reference ? newsById.has(article) : article && article !== sourceId) return publication('unverified');

  const owned = [...rows, ...copies];
  const known = owned.filter(r => !isRemoved(r)).flatMap(getStorySlugs);
  for (const hint of storedHints(submission)) {
    // The owner's matching tombstone may explain a retained slug but cannot make it a public URL.
    if (typeof hint !== 'string' || !owned.some(r => getStorySlugs(r).includes(canonicalizeSlug(hint)))) return publication('unverified');
    const aliases = getSlugCandidates(hint);
    if (selectRows(aliasNews, aliases).some(hit => !members.has(id(hit._id)))
      || selectRows(aliasCopies, aliases).some(hit => !copies.some(c => id(c._id) === id(hit._id)))) return publication('unverified');
  }
  const claimIds = owned.map(r => id(r._id));
  if (selectRows(youthById, [...members.keys()]).length
    || [...selectRows(claimsById, claimIds), ...selectRows(claimsBySlug, known)]
      .some(claim => id(claim._id) !== id(submission._id))) return publication('unverified');
  if (sourceState === 'deleted') return publication('deleted');
  if (reference) {
    const ownerState = visibilityState(members.get(id(reference.sourceNewsId)), now);
    const copyState = visibilityState(reference, now);
    if (ownerState === 'deleted' || copyState === 'deleted') return publication('deleted');
    if (ownerState !== 'published' || copyState !== 'published') {
      return publication(ownerState !== 'published' ? ownerState : copyState === 'draft' ? 'unpublished' : copyState);
    }
  }

  const visible = [];
  const nonPublic = new Set();
  for (const row of rows) {
    const editionId = id(row._id);
    if (visibilityState(row, now) !== 'published') continue;
    // A group key, translation bucket or URL alone is never a submission -> edition relationship.
    if (editionId !== sourceId && resolvePersistedTranslationSourceId(row) !== sourceId) continue;
    const language = resolveRowLang(row);
    // The detail reader uses originalLang first (and can infer a missing English base from its body).
    // Do not advertise a locale unless the by-ID, no-fallback detail route will serve that edition.
    if (!language || normalizeLang(row.language || row.lang) !== language
      || (row.originalLang ? normalizeLang(row.originalLang) !== language : language === 'en' && row.legacyEnglish !== true)) continue;
    const copy = byOwner.get(editionId);
    if (!copy) continue;
    const state = visibilityState(copy, now);
    if (state !== 'published') { nonPublic.add(state); continue; }
    visible.push({ language, publicUrl: `/api/public/news/${editionId}?lang=${language}`, copy });
  }
  if (reference && !visible.some(v => v.copy === reference)) return publication('unverified');
  if (visible.length) {
    visible.sort((a, b) => Number(b.copy === reference) - Number(a.copy === reference)
      || Number(b.language === baseLang) - Number(a.language === baseLang) || a.language.localeCompare(b.language));
    const first = visible[0], publicSlugs = {};
    for (const { copy, language } of visible) {
      const slug = pickLocalizedArticleSlug(copy, language);
      if (!isLocalizedArticleSlug(slug, language)) continue;
      const aliases = getSlugCandidates(slug);
      if (selectRows(aliasNews, aliases).some(hit => !members.has(id(hit._id)))) continue;
      // /public/stories/:slug uses findOne across all slug fields before checking its parent.
      // Every possible first match must serve this story in this language, not just one of them.
      const hits = selectRows(publicAliases, aliases);
      if (hits.length && hits.every(hit => visibilityState(hit, now) === 'published' && visible.some(v => id(v.copy._id) === id(hit._id)
        && id(v.copy.sourceNewsId) === id(hit.sourceNewsId) && verifyCopy(hit, members.get(id(hit.sourceNewsId)), submission, identity)
        && (v.language === language || hit.readableIn?.[language] === true)))) publicSlugs[language] = slug;
    }
    return { publicationStatus: 'published', isPublished: true, publicUrl: first.publicUrl,
      editions: visible.map(({ language, publicUrl }) => ({ language, publicUrl })),
      publicArticleId: id(first.copy._id), publishedAt: first.copy.publishedAt || null,
      publicSlug: publicSlugs[first.language] || null, publicSlugs: Object.keys(publicSlugs).length ? publicSlugs : null };
  }
  if (sourceState !== 'published') return publication(sourceState);
  if (nonPublic.size === 1) {
    const [state] = nonPublic;
    return publication(state === 'draft' ? 'unpublished' : state);
  }
  return publication('unverified');
}

// Project only the three readiness bits used by the stories reader. Do not transfer news bodies
// or large translated HTML buckets to count or verify an ownership cohort.
const trimChars = '\t\n\v\f\r \u00a0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200a\u2028\u2029\u202f\u205f\u3000\ufeff';
const readableIn = Object.fromEntries(['en', 'hi', 'gu'].map(lang => [lang, { $and: [
  { $in: [{ $ifNull: [`$translationStatus.${lang}`, null] }, [null, 'ready']] },
  ...['title', 'summary', 'content'].map(field => {
    const value = `$translations.${lang}.${field}`;
    return { $ne: [{ $trim: { input: { $cond: [{ $eq: [{ $type: value }, 'string'] }, value, ''] }, chars: trimChars } }, ''] };
  }),
] }]));
// Public news detail can override an English label from strong Indic script when originalLang
// is absent. A legacy English edition with no such script is provable without reading its body.
// BSON must carry the literal code points: PCRE2 rejects JavaScript RegExp.source's \u escapes.
const indicBlocks = String.fromCodePoint(0x5b, 0x0900, 0x2d, 0x097f, 0x0a80, 0x2d, 0x0aff, 0x5d);
const legacyEnglish = { $cond: [{ $eq: [{ $ifNull: ['$originalLang', ''] }, ''] }, { $not: [{ $regexMatch: {
  input: { $cond: [{ $eq: [{ $type: '$content' }, 'string'] }, '$content', ''] }, regex: indicBlocks,
} }] }, false] };

async function resolveBatch(batch, result, now) {
  const submissionIds = batch.map(s => id(s._id));
  if (!submissionIds.length) return;
  const reverse = await findRows(News, references(['communityReportId'], submissionIds), NEWS_FIELDS);
  const bySubmission = indexFields(reverse, ['communityReportId'], id);
  const anchored = [];
  for (const doc of batch) {
    const matches = bySubmission.get(id(doc._id)) || [];
    if (!matches.length || matches.length > 3 || matches.some(row => id(row.communityReportId) !== id(doc._id))) continue;
    try {
      const ids = new Set(matches.map(resolvePersistedTranslationSourceId).filter(Boolean));
      if (ids.size > 1 || (!ids.size && matches.length !== 1)) continue;
      const sourceId = [...ids][0] || id(matches[0]._id);
      const root = matches.find(row => id(row._id) === sourceId);
      if (root && (doc.linkedArticleId == null || forwardId(doc.linkedArticleId) === sourceId)) anchored.push({ doc, root, matches });
    } catch (error) {
      if (!invalidIdentity(error)) throw error;
    }
  }
  if (!anchored.length) return;
  const rootIds = anchored.map(({ root }) => id(root._id));
  const articleIds = anchored.map(({ doc }) => forwardId(doc.articleId)).filter(Boolean);
  const keys = anchored.flatMap(({ matches }) => matches.flatMap(getStoryKeys));
  const initialGroup = await findRows(News, { $or: [
    { _id: { $in: [...rootIds, ...articleIds].map(v => new ObjectId(v)) } },
    ...references(sourceFields, rootIds).$or, ...keyClauses(keys),
  ] }, NEWS_FIELDS, { legacyEnglish });
  // A legacy source may only be keyed through a directly linked edition. Include collisions with
  // that key just as the canonical translation-group reader does.
  const additionalKeys = [...new Set(initialGroup.flatMap(getStoryKeys).filter(k => !keys.includes(k)))];
  const groups = additionalKeys.length
    ? [...new Map([...initialGroup, ...await findRows(News, { $or: keyClauses(additionalKeys) }, NEWS_FIELDS, { legacyEnglish })]
      .map(row => [id(row._id), row])).values()] : initialGroup;
  const newsById = new Map(groups.map(r => [id(r._id), r]));
  if (!newsById.size) return;
  const bySource = indexFields(groups, sourceFields, id), byKey = indexFields(groups, keyFields);
  const memberIds = [...newsById.keys()];
  const copies = await findRows(Article, { $or: [
    ...references(['sourceNewsId', ...sourceFields], memberIds).$or, ...keyClauses(groups.flatMap(getStoryKeys)),
    ...(articleIds.length ? [{ _id: { $in: articleIds.map(v => new ObjectId(v)) } }] : []),
  ] }, COPY_FIELDS);
  const copyRefs = indexFields(copies, ['_id', 'sourceNewsId', ...sourceFields], id), copyKeys = indexFields(copies, keyFields);
  const known = [...new Set([...groups, ...copies].filter(r => !isRemoved(r)).flatMap(getStorySlugs))];
  const claimFilter = references(forwardFields, [...memberIds, ...copies.map(r => id(r._id))]);
  if (known.length) claimFilter.$or.push(...hintFields.map(field => ({ [field]: { $in: known } })));
  const claimFields = [...forwardFields, ...hintFields, 'category', 'desk', 'track', 'submissionType', 'intakeSource'].join(' ');
  const [claims, youth] = await Promise.all([
    findRows(CommunitySubmission, claimFilter, `_id ${claimFields}`),
    findRows(YouthPulseSubmission, references(['linkedDraftId', 'linkedArticleId'], memberIds), '_id linkedDraftId linkedArticleId'),
  ]);
  const self = new Map(claims.map(row => [id(row._id), row]));
  const hints = [...new Set(anchored.flatMap(({ doc }) => storedHints(self.get(id(doc._id)) || doc))
    .filter(s => typeof s === 'string').flatMap(getSlugCandidates))];
  const localized = copies.filter(r => visibilityState(r, now) === 'published')
    .map(r => pickLocalizedArticleSlug(r, normalizeLang(r.language || r.lang)))
    .filter(s => s && !id(s)).flatMap(getSlugCandidates);
  const aliases = [...new Set([...hints, ...localized])];
  const matchAliases = values => ({ $or: slugFields.map(field => ({ [field]: { $in: values } })) });
  const [newsHits, copyHits, publicHits] = await Promise.all([
    aliases.length ? findRows(News, matchAliases(aliases), '_id slug slugs') : [],
    hints.length ? findRows(Article, matchAliases(hints), '_id slug slugs') : [],
    localized.length ? findRows(Article, { ...buildPubliclyVisiblePublicArticleFilter({ now }),
      ...matchAliases([...new Set(localized)]) }, COPY_FIELDS, { readableIn }) : [],
  ]);
  const indexes = { newsById, claimsById: indexFields(claims, forwardFields, id), claimsBySlug: indexFields(claims, hintFields),
    youthById: indexFields(youth, ['linkedDraftId', 'linkedArticleId'], id),
    aliasNews: indexFields(newsHits, slugFields), aliasCopies: indexFields(copyHits, slugFields),
    publicAliases: indexFields(publicHits, slugFields) };

  for (const { doc, root, matches } of anchored) {
    const sourceId = id(root._id);
    const current = newsById.get(sourceId), claimant = self.get(id(doc._id));
    if (!claimant || forwardFields.some(field => forwardId(doc[field]) !== id(claimant[field])
      || (claimant[field] != null && !id(claimant[field])))) continue;
    if (!current || JSON.stringify(getStoryKeys(current)) !== JSON.stringify(getStoryKeys(root))) continue;
    const direct = [current, ...(bySource.get(sourceId) || [])];
    const rows = [...new Set([...direct, ...selectRows(byKey, direct.flatMap(getStoryKeys))])];
    if (matches.some(r => !rows.some(row => id(row._id) === id(r._id)))) continue;
    const related = [...new Set([...selectRows(copyRefs, rows.map(r => id(r._id))),
      ...selectRows(copyKeys, rows.flatMap(getStoryKeys)),
      ...copies.filter(r => id(r._id) === forwardId(doc.articleId))])];
    try {
      result.set(String(doc._id), resolveStory(claimant, current, rows, related, indexes, now));
    } catch (error) {
      if (!invalidIdentity(error)) throw error;
    }
  }
}

/**
 * Resolve an already-authorized CommunitySubmission cohort; keyed by String(submission._id).
 * No forward link/claim on the receipt => not_published, without a lookup. Contradictory evidence
 * => unverified; infrastructure errors propagate rather than producing a successful zero count.
 * Positive evidence contains native reader URLs and, separately, unambiguous public-copy aliases
 * for Admin. Owner responses must project reporterStoryState, not spread the internal evidence.
 */
async function resolveCommunityStoryPublications(submissions) {
  const result = new Map();
  const now = new Date();
  const linked = [];
  for (const doc of submissions) {
    result.set(String(doc._id), publication(!id(doc._id) || hasPublicationHint(doc) ? 'unverified' : 'not_published'));
    if (id(doc._id) && (forwardId(doc.linkedArticleId) || forwardId(doc.articleId))) linked.push(doc);
  }
  for (let i = 0; i < linked.length; i += BATCH_SIZE) {
    await resolveBatch(linked.slice(i, i + BATCH_SIZE), result, now);
  }
  return result;
}

module.exports = {
  PUBLICATION_STATUSES, resolveCommunityStoryPublications, getCommunityReviewStatus, isPendingReview,
  reporterStoryState, matchesReporterStoryFilters,
};
