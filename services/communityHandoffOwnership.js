const mongoose = require('mongoose');
const CommunitySubmission = require('../models/CommunitySubmission');
const YouthPulseSubmission = require('../models/YouthPulseSubmission');
const News = require('../models/News');
const Article = require('../models/Article');
const { getSubmissionDeskMetadata } = require('./communitySubmissionWorkflow');
const { getStoryKeys, getStorySlugs } = require('./articleSlugUniqueness.service');
const {
  buildTranslationGroupStatus, normalizeLang,
  resolvePersistedTranslationSourceId, resolveRowLang, assertTranslationSourceLanguage, assertPublicCopyIdentity,
} = require('./translationGroupStatus');
const { canonicalizeSlug, getSlugCandidates } = require('../lib/slug');

const evidenceFields = {
  _id: 1, status: 1, deletedAt: 1, isDeleted: 1, slug: 1, slugs: 1, lang: 1, language: 1, originalLang: 1,
  translationKey: 1, translationGroupId: 1, sourceArticleId: 1, sourceLanguage: 1, translationMeta: 1,
  communityReportId: 1, source: 1, sourceType: 1, submissionSource: 1, originType: 1, youthPulseSubmissionId: 1,
  youthPulseContributorId: 1, isTranslated: 1, machineGenerated: 1, humanEdited: 1, translatedByProvider: 1, translatedAt: 1, translationJobId: 1,
};

function conflict(message = 'The linked CMS source cannot be verified. Editorial review is required.') {
  return Object.assign(new Error(message), { statusCode: 409, code: 'COMMUNITY_HANDOFF_CONFLICT' });
}

function id(value) {
  if (value == null) return null;
  const hex = typeof value === 'string' ? value.trim() : value instanceof mongoose.Types.ObjectId ? value.toHexString() : '';
  if (!/^[a-f\d]{24}$/i.test(hex)) throw conflict();
  return hex.toLowerCase();
}

// Native predicates keep legacy string IDs out of Mongoose's ObjectId casting.
// Only validated hex enters the regex. An array containing a match is evidence,
// not a valid scalar owner, and is rejected when its row is checked.
function references(fields, ids) {
  const values = [...new Set(ids.map(id).filter(Boolean))].flatMap(hex => [new mongoose.Types.ObjectId(hex), new RegExp(`^\\s*${hex}\\s*$`, 'i')]);
  return { $or: fields.map(field => ({ [field]: { $in: values } })) };
}

function isRemoved(row) {
  return row.deletedAt != null || (row.isDeleted != null && row.isDeleted !== false)
    || ['deleted', 'trash', 'trashed'].includes(String(row.status || '').trim().toLowerCase());
}

function assertProvenance(row, submission) {
  if (row.communityReportId != null && id(row.communityReportId) !== id(submission._id)) throw conflict();
  const token = value => typeof value === 'string' ? value.trim().toLowerCase().replace(/-/g, '_') : null;
  const kinds = ['community', 'community_reporter', 'journalist'];
  // The legacy Community youth desk used source:"youth-pulse", but never
  // the dedicated YouthPulseSubmission owner or sourceType:"youth_pulse".
  const sources = getSubmissionDeskMetadata(submission).isYouthPulse ? [...kinds, 'youth_pulse'] : kinds;
  if ((row.source != null && !sources.includes(token(row.source)))
    || [row.sourceType, row.submissionSource, row.originType].some(v => v != null && !kinds.includes(token(v)))
    || row.youthPulseSubmissionId != null || row.youthPulseContributorId != null) throw conflict();
}

function isMarkedTranslation(row) {
  return Boolean(row.isTranslated || row.machineGenerated || row.humanEdited || row.translationJobId || row.translatedAt || row.translatedByProvider
    || row.translationMeta?.targetLanguage || row.translationMeta?.provider || row.translationMeta?.machineGenerated || row.translationMeta?.humanEdited);
}

async function resolveExistingSource(submission, session) {
  const submissionId = id(submission._id);
  const linked = id(submission.linkedArticleId);
  const legacy = id(submission.articleId);
  const slugs = [submission.linkedArticleSlug, submission.articleSlug].filter(value => value != null && value !== '');
  const reverseFilter = references(['communityReportId'], [submissionId]);
  const reverse = await News.collection.find(reverseFilter, {
    session, projection: { _id: 1, communityReportId: 1, sourceArticleId: 1, 'translationMeta.sourceArticleId': 1 },
  }).limit(4).toArray();

  if (!reverse.length) {
    if (linked || legacy || slugs.length || submission.publishedAt != null || /^publish(?:ed|ed_final)?$/i.test(String(submission.status).trim())) {
      throw conflict('A previous article or publication is recorded without a reciprocal CMS source. Editorial review is required.');
    }
    return null;
  }

  // Multiple rows can be legitimate translations, not multiple drafts. The
  // canonical row itself must point back; a child cannot vouch for its parent.
  if (reverse.length > 3 || reverse.some(row => id(row.communityReportId) !== submissionId)) throw conflict();
  const roots = new Set(reverse.map(resolvePersistedTranslationSourceId).filter(Boolean));
  if (roots.size > 1 || (!roots.size && reverse.length !== 1)) throw conflict();
  const sourceId = [...roots][0] || id(reverse[0]._id);
  if (!reverse.some(row => id(row._id) === sourceId) || (linked && linked !== sourceId)) throw conflict();
  const source = await News.findById(sourceId, evidenceFields, { session }).lean();
  if (!source || id(source.communityReportId) !== submissionId || isRemoved(source)) throw conflict();
  assertProvenance(source, submission);
  // Orphan recovery needs a typed origin in addition to the single reverse owner.
  if (!linked && !legacy && !source.source) throw conflict();

  // Read typed IDs AND legacy raw string/array claims. The source can lack a
  // key that survives on one child; include collisions with that key as well.
  const keys = getStoryKeys(source);
  const byKey = values => values.length ? ['translationKey', 'translationGroupId'].map(field => ({ [field]: { $in: values } })) : [];
  const group = references(['sourceArticleId', 'translationMeta.sourceArticleId'], [sourceId]);
  group.$or.push({ _id: source._id }, ...byKey(keys));
  const readGroup = () => News.collection.find(group, { session, projection: evidenceFields }).limit(4).toArray();
  let members = await readGroup();
  const additional = [...new Set(members.flatMap(getStoryKeys).filter(key => !keys.includes(key)))];
  if (additional.length) {
    group.$or.push(...byKey(additional));
    members = await readGroup();
  }
  if (!members.length || members.length > 3) throw conflict();
  const byId = new Map(members.map(row => [id(row._id), row]));
  if (!byId.has(sourceId) || reverse.some(row => !byId.has(id(row._id)))) throw conflict();
  for (const row of members) assertProvenance(row, submission);
  const lang = resolveRowLang(source);
  let groupKey = keys[0] || null;
  if (members.length > 1 || resolvePersistedTranslationSourceId(source)) {
    if (buildTranslationGroupStatus(source, members).sourceArticleId !== sourceId) throw conflict();
    groupKey = members.flatMap(getStoryKeys)[0] || null;
  } else {
    // A reciprocal, standalone historical edition can be opened, not repaired:
    // no new translation key/source identity is invented for the publisher.
    if (keys.length > 1 || isMarkedTranslation(source)
      || ['translationGroupId', 'translationKey'].some(field => source[field] != null && typeof source[field] !== 'string')) throw conflict();
    assertTranslationSourceLanguage(source, lang);
  }

  const memberIds = [...byId.keys()];
  // Conflicting ownership can surface from *either* end of a copy (or its
  // persisted group key). Don't use such a copy as a witness for a legacy URL.
  const copyFilter = references(['sourceNewsId', 'sourceArticleId', 'translationMeta.sourceArticleId'], memberIds);
  if (groupKey) copyFilter.$or.push({ translationKey: groupKey }, { translationGroupId: groupKey });
  if (legacy) copyFilter.$or.push({ _id: new mongoose.Types.ObjectId(legacy) });
  const copies = await Article.collection.find(copyFilter, {
    session, projection: { ...evidenceFields, sourceNewsId: 1 },
  }).limit(4).toArray();
  const owners = new Set();
  for (const copy of copies) {
    const editionId = id(copy.sourceNewsId);
    const edition = byId.get(editionId);
    if (!edition || owners.has(editionId) || (copy.originalLang && normalizeLang(copy.originalLang) !== resolveRowLang(edition))) throw conflict();
    owners.add(editionId);
    assertProvenance(copy, submission);
    assertPublicCopyIdentity(copy, { sourceId, editionId, editionLanguage: resolveRowLang(edition), groupKey, baseLang: lang });
  }

  if (legacy) {
    const copy = copies.find(row => id(row._id) === legacy);
    if (copy) {
      // articleId historically held *either* kind. Don't guess in an ID collision.
      if (await News.collection.findOne({ _id: copy._id }, { session, projection: { _id: 1 } })
        || isRemoved(copy) || isRemoved(byId.get(id(copy.sourceNewsId)))) throw conflict();
    } else if (legacy !== sourceId) throw conflict();
  }

  const known = [...new Set([...members, ...copies].filter(row => !isRemoved(row)).flatMap(getStorySlugs))];
  if (slugs.length) {
    if (slugs.some(slug => typeof slug !== 'string' || !known.includes(canonicalizeSlug(slug)))) throw conflict();
    const aliases = [...new Set(slugs.flatMap(getSlugCandidates))];
    const names = ['slug', 'slugs.en', 'slugs.hi', 'slugs.gu'].map(field => ({ [field]: { $in: aliases } }));
    for (const [Model, rows] of [[News, members], [Article, copies]]) {
      if (await Model.collection.findOne({ _id: { $nin: rows.map(row => row._id) }, $or: names }, { session, projection: { _id: 1 } })) {
        throw conflict();
      }
    }
  }

  // Reject a second forward owner, including a public-copy link or a Youth
  // draft link. A matching reverse pointer alone doesn't resolve that conflict.
  const claimIds = [...memberIds, ...copies.map(copy => copy._id)];
  const claims = references(['linkedArticleId', 'articleId'], claimIds);
  if (known.length) claims.$or.push({ articleSlug: { $in: known } }, { linkedArticleSlug: { $in: known } });
  const other = await CommunitySubmission.collection.findOne({ _id: { $ne: submission._id }, ...claims }, { session, projection: { _id: 1 } });
  if (other || await YouthPulseSubmission.collection.findOne(
    references(['linkedDraftId', 'linkedArticleId'], memberIds), { session, projection: { _id: 1 } },
  )) throw conflict();
  return source;
}

module.exports = { resolveExistingSource, conflict, isRemoved, references, assertProvenance, isMarkedTranslation };
