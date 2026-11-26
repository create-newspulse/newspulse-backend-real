const { withPublicAuthorByline } = require('../services/authorByline.service');
const { serializePublicArticle } = require('../services/publicArticleSerializer.service');
const { PUBLIC_COVER_IMAGE_FALLBACK_UNSET } = require('../services/articleCoverImage.service');
const mongoose = require('mongoose');
const { isContentDatabaseUnavailable } = require('../lib/contentErrors');

const News = require('../models/News');
const PublicArticle = require('../models/Article');
const { safeTranslateText, normalizeLang } = require('../services/translate/safeTranslate');
const { ensureOnDemandNewsTranslation, hasFullTranslation } = require('../services/newsOnDemandTranslation.service');
const { translateHtmlStrict, detectLangFromContent } = require('../services/articleTranslation.service');
const { isGoogleTranslateConfigured } = require('../services/translationEnabled');
const {
  buildPubliclyVisibleNewsArticleFilter,
  buildPubliclyVisiblePublicArticleFilter,
  hasVisibleNewsSource,
  isPubliclyVisibleNewsArticle,
} = require('../services/publicArticleVisibility.service');
const { getLinkedSponsoredFeatureForArticle } = require('../services/sponsoredFeatures.service');
const { publicCopyCandidates } = require('../services/syncPublicArticleFromNews.service');
const {
  findArticleSlugMatches, resolveCanonicalArticleSlug, assertSameArticleStory, ambiguousArticleSlug,
} = require('../services/articleSlugResolution.service');
const { getStoryKeys } = require('../services/articleSlugUniqueness.service');
const { SUPPORTED_LANGS, resolveRowLang, resolvePersistedTranslationSourceId } = require('../services/translationGroupStatus');
const { buildPublicCategoryFilter, getCanonicalPublicCategoryKey, getPublicCategoryMatchValues } = require('../lib/categories');
const { buildYouthPulseTrackFilter, normalizeTrackValue } = require('../services/communitySubmissionWorkflow');
const { detectSlugLocale, pickLocalizedArticleSlug } = require('../lib/slug');
const { timeAsync } = require('../lib/timingDiagnostics');
const {
  UNAVAILABLE_MESSAGE: FAITH_UNAVAILABLE_MESSAGE,
  listFaithCultureNews,
} = require('../services/faithCultureNews.service');
const {
  PublicNewsQueryError,
  parsePublicNewsPagination,
  listPublicNewsPage,
} = require('../services/publicNewsPagination.service');
const {
  getPublicContentGroupKey,
  getPublicContentLookup,
  buildPublicContentSiblingOrClauses,
} = require('../services/publicCategoryListing.service');
const {
  attachPublicPulseDialogueContributor,
  attachPublicPulseDialogueContributorsBatch,
} = require('../services/pulseDialogue.service');

function isDbReady() {
  return mongoose.connection && mongoose.connection.readyState === 1;
}

function publicNewsReadError(res, error) {
  if (error?.code === 'ARTICLE_SLUG_AMBIGUOUS' || error?.code === 'TRANSLATION_SOURCE_IDENTITY_INVALID') {
    console.warn('[public-news] Ambiguous article lookup', { code: error.code });
    return res.status(409).json({ ok: false, code: 'ARTICLE_SLUG_AMBIGUOUS', message: 'Article slug is ambiguous. Use the article ID.' });
  }
  const status = isContentDatabaseUnavailable(error) ? 503 : 500;
  console.error('[public-news] Read failed', { status, code: error?.code || null });
  return res.status(status).json({
    ok: false, code: status === 503 ? 'NEWS_UNAVAILABLE' : 'NEWS_QUERY_FAILED',
    message: status === 503 ? FAITH_UNAVAILABLE_MESSAGE : 'Unable to load news.',
  });
}

function isDbReadyOrTest() {
  return (mongoose.connection && mongoose.connection.readyState === 1) || String(process.env.NODE_ENV || '').toLowerCase() === 'test';
}

function normalizeSlugOrId(v) {
  return String(v || '').trim();
}

function isObjectIdLike(v) {
  return /^[0-9a-f]{24}$/i.test(String(v || '').trim());
}

function escapeRegExp(str) {
  return String(str || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function normalizeCategorySlug(v) {
  return getCanonicalPublicCategoryKey(v);
}

function normalizeTopicSlug(v) {
  const s = String(v ?? '').trim().toLowerCase();
  return s ? s : null;
}

function normalizeLocationPart(v) {
  const s = String(v ?? '').trim();
  return s ? s : null;
}

function parseTruthy(v) {
  const s = String(v ?? '').trim().toLowerCase();
  return s === 'true' || s === '1' || s === 'yes' || s === 'y';
}

function isFallbackModeEnabled(req) {
  if (parseTruthy(req?.query?.strictLocale)) return false;
  return Boolean(
    parseTruthy(req?.query?.fallback)
    || parseTruthy(req?.query?.fallbackToBase)
    || parseTruthy(req?.query?.allowFallback)
  );
}

function isAutoTranslateOnReadEnabled() {
  const s = String(process.env.ENABLE_AUTO_TRANSLATE_ON_READ ?? '').trim().toLowerCase();
  return s === 'true' || s === '1' || s === 'yes' || s === 'y';
}

function normalizeLanguage(v) {
  const raw = String(v ?? '').trim();
  if (!raw) return null;

  // Native script hints
  if (/[\u0A80-\u0AFF]/.test(raw)) return 'gu';
  if (/[\u0900-\u097F]/.test(raw)) return 'hi';

  const lower = raw.toLowerCase();
  const primary = lower.split(/[-_]/)[0];
  if (primary === 'en' || primary === 'hi' || primary === 'gu') return primary;

  const lettersOnly = lower.replace(/[^a-z]/g, '');
  if (lettersOnly === 'english' || lettersOnly === 'eng') return 'en';
  if (lettersOnly === 'hindi' || lettersOnly === 'hin') return 'hi';
  if (lettersOnly === 'gujarati' || lettersOnly === 'gujrati' || lettersOnly === 'guj' || lettersOnly === 'gj') return 'gu';

  return null;
}

function getRequestedLang(req) {
  // Canonical param is `lang`, but accept `language` for backward compatibility.
  return (
    normalizeLanguage(req.query.lang) ||
    normalizeLanguage(req.query.language) ||
    normalizeLanguage(req.headers['x-lang']) ||
    normalizeLanguage(req.headers['x-language']) ||
    normalizeLanguage(req.lang) ||
    null
  );
}

function buildExactStoredLangMatch(lang) {
  const desired = normalizeLanguage(lang) || normalizeLang(lang);
  if (!desired) return null;
  const upper = desired.toUpperCase();
  return { $or: [{ language: { $in: [desired, upper] } }, { lang: { $in: [desired, upper] } }] };
}

function defaultRealTranslationAvailability() {
  return { en: false, hi: false, gu: false };
}

function getStoredLanguageForDoc(doc) {
  return normalizeLanguage(doc?.language) || normalizeLanguage(doc?.lang) || normalizeLanguage(doc?.originalLang) || null;
}

function buildRealTranslationAvailabilityFromDocs(docs) {
  const translations = defaultRealTranslationAvailability();
  for (const doc of Array.isArray(docs) ? docs : []) {
    const lang = getStoredLanguageForDoc(doc);
    if (lang && Object.prototype.hasOwnProperty.call(translations, lang)) translations[lang] = true;
  }
  return translations;
}

async function getPublishedRealTranslationAvailability(doc) {
  const ownLang = getStoredLanguageForDoc(doc);
  const ownStatus = String(doc?.status || '').trim().toLowerCase();
  const groupKey = String(doc?.translationGroupId || doc?.translationKey || '').trim();

  if (!groupKey) {
    const translations = defaultRealTranslationAvailability();
    if (ownLang && ownStatus === 'published') translations[ownLang] = true;
    return translations;
  }

  const filter = buildPublicPublishedFilter({});
  filter.$and.push({ $or: [{ translationGroupId: groupKey }, { translationKey: groupKey }] });
  filter.$and.push({
    $or: [
      { language: { $in: ['en', 'hi', 'gu', 'EN', 'HI', 'GU'] } },
      { lang: { $in: ['en', 'hi', 'gu', 'EN', 'HI', 'GU'] } },
    ],
  });

  const docs = await News.find(filter)
    .select('_id language lang originalLang status publishedAt deletedAt translationGroupId translationKey')
    .lean();
  return buildRealTranslationAvailabilityFromDocs(docs);
}

async function findPublishedTranslationSiblingForLang(doc, requestedLang, selectFields) {
  const desired = normalizeLanguage(requestedLang) || normalizeLang(requestedLang);
  if (!doc || !desired) return null;

  const storedLang = normalizeLanguage(doc.language) || normalizeLanguage(doc.lang);
  if (storedLang === desired) return null;

  const groupKey = String(doc.translationGroupId || doc.translationKey || '').trim();
  if (!groupKey) return null;

  const exactLangMatch = buildExactStoredLangMatch(desired);
  if (!exactLangMatch) return null;

  const filter = buildPublicPublishedFilter({});
  filter.$and.push({ $or: [{ translationGroupId: groupKey }, { translationKey: groupKey }] });
  filter.$and.push(exactLangMatch);
  if (doc._id) filter._id = { $ne: doc._id };

  const siblings = await News.find(filter)
    .select(selectFields || PUBLIC_DETAIL_SELECT)
    .lean();
  if (siblings.length > 1) throw ambiguousArticleSlug();
  if (siblings.length) await assertSameArticleStory([doc, ...siblings]);
  return siblings[0] || null;
}

function buildOriginalLangMatch(lang) {
  const lower = String(lang).trim().toLowerCase();
  const upper = lower.toUpperCase();
  return {
    $or: [
      { originalLang: { $in: [lower, upper] } },
      // Backward compatibility: many older docs only have lang/language.
      { $and: [
        { $or: [{ originalLang: null }, { originalLang: { $exists: false } }] },
        { $or: [{ lang: { $in: [lower, upper] } }, { language: { $in: [lower, upper] } }] },
      ] },
    ],
  };
}

function buildReadyTranslationMatch(lang) {
  const desired = String(lang).trim().toLowerCase();
  // Feed must never include placeholder/pending translations.
  // Require: translationStatus.<lang> === 'ready' and full bucket fields exist.
  return {
    $and: [
      { [`translationStatus.${desired}`]: 'ready' },
      { [`translations.${desired}.title`]: { $exists: true, $ne: '' } },
      { [`translations.${desired}.summary`]: { $exists: true, $ne: '' } },
      { [`translations.${desired}.content`]: { $exists: true, $ne: '' } },
    ],
  };
}

const PUBLIC_NEWS_CATEGORY_COLLATION = Object.freeze({ locale: 'en', strength: 2 });

function buildPublicNewsCategoryFilter(value) {
  const matchValues = getPublicCategoryMatchValues(value);
  return matchValues.length ? { $in: matchValues } : null;
}

function applyPublicNewsCategoryCollation(query) {
  if (query && typeof query.collation === 'function') {
    return query.collation(PUBLIC_NEWS_CATEGORY_COLLATION);
  }
  return query;
}

function isPlainTextBody(content) {
  const s = String(content || '');
  if (!s.trim()) return true;
  return !/[<][^>]+[>]/.test(s);
}

async function translateNewsDocFields(doc, targetLang, { contextPrefix = 'news', strict = false } = {}) {
  const requested = normalizeLang(targetLang);
  if (!requested) return { doc, changed: false, flags: { bodyTranslated: false } };

  const source = detectLangFromContent(doc.content) || normalizeLang(doc.lang || doc.language) || 'gu';
  if (source === requested) return { doc, changed: false, flags: { bodyTranslated: false } };

  let changed = false;
  const warnings = [];

  const titleRes = await safeTranslateText({
    text: doc.title || '',
    sourceLang: source,
    targetLang: requested,
    context: `${contextPrefix}:title`,
    strict,
  });
  if (!titleRes.usedFallback && titleRes.text) {
    doc.title = titleRes.text;
    changed = true;
  } else if (titleRes.warnings?.length) {
    warnings.push(...titleRes.warnings);
  }

  const descRes = await safeTranslateText({
    text: doc.description || doc.summary || '',
    sourceLang: source,
    targetLang: requested,
    context: `${contextPrefix}:summary`,
    strict,
  });
  if (!descRes.usedFallback && descRes.text) {
    doc.description = descRes.text;
    changed = true;
  } else if (descRes.warnings?.length) {
    warnings.push(...descRes.warnings);
  }

  let bodyTranslated = false;
  if (typeof doc.content === 'string' && doc.content.trim()) {
    if (isPlainTextBody(doc.content)) {
      const bodyRes = await safeTranslateText({
        text: doc.content,
        sourceLang: source,
        targetLang: requested,
        context: `${contextPrefix}:body`,
        strict: false,
      });
      if (!bodyRes.usedFallback && bodyRes.text) {
        doc.content = bodyRes.text;
        changed = true;
        bodyTranslated = true;
      } else {
        bodyTranslated = false;
        warnings.push('body_not_translated');
      }
    } else {
      // Rich text (HTML): translate in HTML mode with chunking.
      const htmlRes = await translateHtmlStrict({ html: doc.content, sourceLang: source, targetLang: requested, maxChunkChars: 4000 });
      if (htmlRes && htmlRes.ok && typeof htmlRes.html === 'string' && htmlRes.html.trim()) {
        doc.content = htmlRes.html;
        changed = true;
        bodyTranslated = true;
      } else {
        bodyTranslated = false;
        warnings.push('body_not_translated');
        try {
          console.warn('[i18n][news] html body translation failed', {
            slug: String(doc.slug || ''),
            from: source,
            to: requested,
            error: htmlRes && htmlRes.ok === false ? htmlRes.error : 'empty_output',
          });
        } catch (_) {}
      }
    }
  }

  if (changed) {
    doc.lang = requested;
    doc.language = requested;
  }

  if (warnings.length) {
    doc.translation = {
      requestedLang: requested,
      sourceLang: source,
      bodyTranslated,
      warnings: Array.from(new Set(warnings)).slice(0, 8),
    };
  }

  return { doc, changed, flags: { bodyTranslated } };
}

// POST /api/public/news/:id/translate
// Stores translations in News.translations[lang] so switching is instant.
async function translatePublicNews(req, res) {
  try {
    const target = normalizeLanguage(req.body && req.body.lang);
    if (!target) return res.status(400).json({ success: false });

    if (!isDbReadyOrTest()) {
      return res.status(503).json({ success: false, message: 'Database unavailable' });
    }

    const apiKey = String(process.env.GOOGLE_TRANSLATE_API_KEY || '').trim();
    if (!apiKey) {
      return res.status(400).json({ success: false, message: 'Missing GOOGLE_TRANSLATE_API_KEY' });
    }

    const id = String(req.params.id || '').trim();
    if (!mongoose.isValidObjectId(id)) return res.status(400).json({ success: false, message: 'Invalid id' });

    const doc = await News.findById(id);
    if (!isPubliclyVisibleNewsArticle(doc)) {
      return res.status(404).json({ success: false });
    }

    if (doc.translations && doc.translations[target] && String(doc.translations[target].content || '').trim()) {
      const obj = doc.toObject ? doc.toObject({ virtuals: true }) : doc;
      return res.status(200).json({ success: true, data: { ...serializePublicArticle(obj), activeLang: target } });
    }

    const title = String(doc.title || '');
    const summary = String(doc.summary || doc.description || '');
    const content = String(doc.content || doc.body || '');

    // Translate + cache full (title+summary+content). Never silently skip body.
    // NOTE: we translate from detected source (or stored lang) and use HTML mode for HTML bodies.
    const obj0 = doc.toObject ? doc.toObject({ virtuals: true }) : doc;
    const localized = await timeAsync('external.publicNews.translateEndpoint', { req, res }, () => (
      ensureOnDemandNewsTranslation({
        doc: { ...obj0, title, description: summary, content },
        requestedLang: target,
        logger: console,
        lockOwner: true,
        now: new Date(),
      })
    ));

    doc.translations = doc.translations || {};
    doc.translations[target] = doc.translations[target] || { title: '', summary: '', content: '', generatedAt: null };
    const prevProvider = doc.translations[target] && doc.translations[target].provider ? doc.translations[target].provider : undefined;
    const prevGeneratedAt = doc.translations[target] && doc.translations[target].generatedAt ? doc.translations[target].generatedAt : undefined;

    const newBucket = {
      title: String(localized?.out?.title || '').trim(),
      summary: String(localized?.out?.description || '').trim(),
      content: String(localized?.out?.content || '').trim(),
    };

    // If translation failed (strict fallback), keep previous values (or original) but log.
    const resolvedToTarget = Boolean(localized && localized.resolvedLang === target && localized.translationPending === false);
    if (resolvedToTarget && newBucket.title && newBucket.summary && newBucket.content) {
      doc.translations[target] = {
        ...newBucket,
        provider: 'google',
        generatedAt: new Date(),
      };
    } else {
      try {
        console.warn('[i18n][news] translate endpoint did not produce full translation', {
          id,
          slug: String(doc.slug || ''),
          target,
          resolvedLang: localized?.resolvedLang,
          translationPending: !!localized?.translationPending,
        });
      } catch (_) {}
      doc.translations[target] = {
        title: (doc.translations[target] && doc.translations[target].title) ? doc.translations[target].title : title,
        summary: (doc.translations[target] && doc.translations[target].summary) ? doc.translations[target].summary : summary,
        content: (doc.translations[target] && doc.translations[target].content) ? doc.translations[target].content : content,
      };

      // Never persist provider: null (schema enum rejects it). Preserve existing values only when set.
      if (prevProvider) doc.translations[target].provider = prevProvider;
      if (prevGeneratedAt) doc.translations[target].generatedAt = prevGeneratedAt;
    }

    try {
      // Mongoose applies this predicate to save's update, so a concurrent visibility change wins.
      doc.$where = buildPubliclyVisibleNewsArticleFilter();
      await doc.save();
      try {
        console.info('[i18n][news] saved translation via public translate endpoint', { id, slug: String(doc.slug || ''), target });
      } catch (_) {}
    } catch (e) {
      if (e?.name === 'DocumentNotFoundError') return res.status(404).json({ success: false });
      try {
        console.warn('[i18n][news] failed saving translation via public translate endpoint', {
          id,
          slug: String(doc.slug || ''),
          target,
          message: e?.message || String(e),
        });
      } catch (_) {}
      throw e;
    }

    const obj = doc.toObject ? doc.toObject({ virtuals: true }) : doc;
    return res.status(200).json({ success: true, data: { ...serializePublicArticle(obj), activeLang: target } });
  } catch (e) {
    return res.status(500).json({ success: false, message: 'translate failed' });
  }
}

function buildPublicPublishedFilter({ category, track, q, founderOnly, type }) {
  const normalizedCategory = category ? normalizeCategorySlug(category) : null;
  const normalizedTrack = normalizeTrackValue(track);

  const filter = buildPubliclyVisibleNewsArticleFilter();

  if (normalizedCategory) {
    // Case-safe for older mixed-case data via query collation on public-news category reads.
    filter.category = buildPublicNewsCategoryFilter(normalizedCategory);
  } else if (normalizedTrack) {
    filter.category = buildPublicNewsCategoryFilter('youth-pulse');
  }

  const trackFilter = buildYouthPulseTrackFilter(normalizedTrack);
  if (trackFilter) {
    filter.$and.push(trackFilter);
  }

  if (founderOnly) {
    filter.$and.push({
      $or: [
        { isFounder: true },
        { authorRole: { $regex: '^FOUNDER$', $options: 'i' } },
        // Works for both string and array-valued fields.
        { authorTag: { $regex: 'Founder', $options: 'i' } },
      ],
    });
  }

  if (type === 'video') {
    filter.$and.push({
      $or: [
        { contentType: { $regex: '^video$', $options: 'i' } },
        { mediaType: { $regex: '^video$', $options: 'i' } },
        { postType: { $regex: '^video$', $options: 'i' } },
        { videoUrl: { $exists: true, $ne: '' } },
      ],
    });
  }

  if (q) {
    const safe = escapeRegExp(q);
    // Regex search is simple but can be slow on large collections; keep it bounded.
    const rx = new RegExp(safe, 'i');
    filter.$and.push({
      $or: [
        { title: rx },
        { summary: rx },
        { description: rx },
        { content: rx },
      ],
    });
  }

  return filter;
}

const PUBLIC_SELECT = [
  'status',
  'title',
  'description',
  'content',
  'slug',
  'slugs',
  'tags',
  'category',
  'track',
  'topic',
  'location',
  'lang',
  'language',
  'originalLang',
  'translationKey',
  'translationGroupId',
  'spotlightEnabled',
  'spotlightPinned',
  'spotlightPriority',
  'spotlightExpiresAt',
  'isSponsored',
  'isSponsoredArticle',
  'sponsorName',
  'sponsorLabel',
  'sponsorDisclosure',
  'sponsorCtaText',
  'sponsorCtaUrl',
  'sponsorDestinationUrl',
  'sponsorFeatureEligible',
  'sponsorFeatureLinkedId',
  // Image fields (legacy + new)
  'imageUrl',
  'imageURL',
  'coverImageUrl',
  'coverImage',
  // Optional/legacy fields that may exist in older docs
  'image',
  'thumbnail',
  'images',
  'imageAlt',
  'imageCaption',
  'pulseDialogue',
  'authorByline.enabled',
  'authorByline.snapshot',
  'publishedAt',
  'date',
  'createdAt',
  'updatedAt',
].join(' ');

// Detail endpoints need `translations` for caching + instant language switching.
const PUBLIC_DETAIL_SELECT = `${PUBLIC_SELECT} originalLang translations translationStatus translationError translationNextRetryAt sourceArticleId translationMeta.sourceArticleId`;

// Feed needs translationStatus to filter and translations to localize.
const PUBLIC_FEED_SELECT = `${PUBLIC_SELECT} originalLang translations translationStatus`;

const PUBLIC_ARTICLE_DETAIL_SELECT = [
  'status',
  'pulseDialogue',
  'authorByline.enabled',
  'authorByline.snapshot',
  'title',
  'summary',
  'content',
  'slug',
  'slugs',
  'tags',
  'category',
  'language',
  'lang',
  'originalLang',
  'translationKey',
  'translationGroupId',
  'sourceNewsId',
  'sourceArticleId',
  'translationMeta.sourceArticleId',
  'spotlightEnabled',
  'spotlightPinned',
  'spotlightPriority',
  'spotlightExpiresAt',
  'isSponsored',
  'isSponsoredArticle',
  'sponsorName',
  'sponsorLabel',
  'sponsorDisclosure',
  'sponsorCtaText',
  'sponsorCtaUrl',
  'sponsorDestinationUrl',
  'sponsorFeatureEligible',
  'sponsorFeatureLinkedId',
  'translations',
  'translationStatus',
  'translationError',
  'translationNextRetryAt',
  'coverImageUrl',
  'coverImage',
  'imageUrl',
  'imageURL',
  'publishedAt',
  'createdAt',
  'updatedAt',
  'geo',
  'state',
  'district',
  'city',
].join(' ');

function _mapPublicArticleToNewsLikeShape(articleDoc) {
  const out = { ...(articleDoc || {}) };
  out.description = out.description || out.summary || '';
  out.summary = out.summary || out.description || '';
  out.lang = out.lang || out.language || out.originalLang || 'en';
  out.language = out.language || out.lang || 'en';
  if (out.isSponsoredArticle === true && out.isSponsored !== true) out.isSponsored = true;
  if (out.isSponsored === true && !out.sponsorLabel) out.sponsorLabel = 'Sponsored';
  return out;
}

function _normalizeOptionalString(v) {
  if (v === null || v === undefined) return null;
  const s = String(v).trim();
  return s ? s : null;
}

function _extractImageUrlFromAny(v) {
  if (!v) return null;
  if (typeof v === 'string') return _normalizeOptionalString(v);
  if (typeof v === 'object' && !Array.isArray(v)) {
    // Common shapes: { url }, { src }, { secure_url }
    return _normalizeOptionalString(v.url || v.src || v.secure_url || null);
  }
  return null;
}

function _extractFirstImgSrcFromHtml(html) {
  if (typeof html !== 'string' || !html.trim()) return null;

  const m = html.match(/<img\b[^>]*\bsrc\s*=\s*(?:"([^"]+)"|'([^']+)'|([^\s>]+))/i);
  const raw = (m && (m[1] || m[2] || m[3])) ? String(m[1] || m[2] || m[3]) : '';
  const url = _normalizeOptionalString(raw);
  if (!url) return null;
  if (url.length > 2048) return null;

  const lower = url.toLowerCase();
  if (lower.startsWith('javascript:')) return null;
  if (lower.startsWith('data:') && !lower.startsWith('data:image/')) return null;

  return url;
}

function withCoverImageUrl(obj) {
  const out = withPublicAuthorByline({ ...(obj || {}) });
  const coverRemoved = out.coverImage?.removed === true;
  if (coverRemoved) {
    for (const field of Object.keys(PUBLIC_COVER_IMAGE_FALLBACK_UNSET)) delete out[field];
  }

  // Normalize imageUrl with the requested priority, plus legacy fields.
  // Priority: imageUrl || coverImage || image || thumbnail || images[0] || null
  const candidates = [];
  candidates.push(_extractImageUrlFromAny(out.imageUrl));
  candidates.push(_extractImageUrlFromAny(out.coverImageUrl));
  candidates.push(_extractImageUrlFromAny(out.coverImage));
  candidates.push(_extractImageUrlFromAny(out.imageURL));
  candidates.push(_extractImageUrlFromAny(out.image));
  candidates.push(_extractImageUrlFromAny(out.thumbnail));

  if (Array.isArray(out.images) && out.images.length) {
    candidates.push(_extractImageUrlFromAny(out.images[0]));
  }

  let imageUrl = coverRemoved ? null : candidates.find(Boolean) || null;

  // Optional fallback: extract from body HTML when no explicit image exists.
  if (!coverRemoved && !imageUrl) {
    imageUrl = _extractFirstImgSrcFromHtml(out.content) || null;
  }

  out.imageUrl = imageUrl;

  // Keep backward-compatible coverImageUrl populated.
  const coverFromObj = (out.coverImage && typeof out.coverImage === 'object') ? _normalizeOptionalString(out.coverImage.url) : null;
  out.coverImageUrl = coverRemoved ? null
    : _normalizeOptionalString(out.coverImageUrl) || _normalizeOptionalString(out.imageURL) || coverFromObj || out.imageUrl || null;

  // Normalize optional alt/caption fields (pass-through if present).
  const alt =
    _normalizeOptionalString(out.imageAlt) ||
    (out.coverImage && typeof out.coverImage === 'object' ? _normalizeOptionalString(out.coverImage.alt) : null) ||
    (out.image && typeof out.image === 'object' ? _normalizeOptionalString(out.image.alt) : null) ||
    null;

  const caption =
    _normalizeOptionalString(out.imageCaption) ||
    (out.coverImage && typeof out.coverImage === 'object' ? _normalizeOptionalString(out.coverImage.caption) : null) ||
    (out.image && typeof out.image === 'object' ? _normalizeOptionalString(out.image.caption) : null) ||
    null;

  out.imageAlt = alt;
  out.imageCaption = caption;

  out.lang = out.lang || out.language || 'gu';
  out.language = out.language || out.lang || 'gu';
  return out;
}

function estimateReadMinutesFromContent(value) {
  const plainText = String(value || '')
    .replace(/<[^>]*>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  if (!plainText) return 1;
  const words = plainText.split(' ').filter(Boolean).length;
  return Math.max(1, Math.ceil(words / 220));
}

function attachMobileResponseFields(obj, { includeBody = false } = {}) {
  const out = { ...(obj || {}) };
  const rawId = out.id || out.articleId || out._id || null;
  out.id = rawId ? String(rawId) : null;
  out.slug = out.slug || out.canonicalSlug || out.localizedSlug || null;
  out.summary = out.summary || out.description || '';
  out.description = out.description || out.summary || '';
  out.excerpt = out.excerpt || out.summary || out.description || '';
  out.language = out.language || out.lang || 'gu';
  out.lang = out.lang || out.language || 'gu';
  out.readMinutes = Number.isFinite(Number(out.readMinutes))
    ? Math.max(1, Number(out.readMinutes))
    : estimateReadMinutesFromContent(out.content || out.summary || out.description || '');

  if (out.isSponsoredArticle === true || out.isSponsored === true) {
    const articleCtaText = _normalizeOptionalString(out.sponsorCtaText);
    const articleDestinationUrl = _normalizeOptionalString(out.sponsorDestinationUrl || out.sponsorCtaUrl);
    const linkedFeatureDestinationUrl = _normalizeOptionalString(out.linkedSponsoredFeature && out.linkedSponsoredFeature.destinationUrl);
    const linkedFeatureCtaText = _normalizeOptionalString(out.linkedSponsoredFeature && out.linkedSponsoredFeature.ctaText);

    out.sponsorCtaText = articleCtaText;
    out.sponsorDestinationUrl = articleDestinationUrl;
    out.sponsorCtaUrl = articleDestinationUrl;

    if (articleDestinationUrl) {
      out.resolvedSponsorCtaText = articleCtaText;
      out.resolvedSponsorDestinationUrl = articleDestinationUrl;
      out.resolvedSponsorCtaSource = 'article';
    } else if (linkedFeatureDestinationUrl) {
      out.resolvedSponsorCtaText = linkedFeatureCtaText;
      out.resolvedSponsorDestinationUrl = linkedFeatureDestinationUrl;
      out.resolvedSponsorCtaSource = 'linked_feature';
    } else {
      out.resolvedSponsorCtaText = null;
      out.resolvedSponsorDestinationUrl = null;
      out.resolvedSponsorCtaSource = null;
    }
  }

  if (includeBody) {
    out.body = typeof out.body === 'string' && out.body.trim() ? out.body : (out.content || '');
  }

  return serializePublicArticle(out);
}

async function withPublicCopyPublication(doc, { parentDocs } = {}) {
  let copies;
  try {
    ({ copies } = await publicCopyCandidates(doc, { preservePublicationMetadata: true }));
  } catch (error) {
    if (error?.code !== 'TRANSLATION_SOURCE_IDENTITY_INVALID') throw error;
    // A conflicting projection must not hide an independently visible CMS article.
    console.warn('[public-news] Ignored conflicting public-copy metadata', { code: error.code });
    return doc;
  }
  const copy = copies[0];
  if (!copy || !isPubliclyVisibleNewsArticle(copy) || !await hasVisibleNewsSource(copy, { parentDocs })) return doc;
  return { ...doc, slug: copy.slug, slugs: copy.slugs || null, publishedAt: copy.publishedAt ?? null };
}

async function findPublicNewsFallback(slugOrId, requestedLang, { slugOnly = false, parentDocs } = {}) {
  let copy;
  if (!slugOnly && isObjectIdLike(slugOrId)) {
    copy = await PublicArticle.findOne({
      ...buildPubliclyVisiblePublicArticleFilter(), _id: slugOrId,
    }).select(PUBLIC_ARTICLE_DETAIL_SELECT).lean();
  } else {
    const matches = await findArticleSlugMatches(slugOrId, {
      requestedLang, newsSelect: PUBLIC_DETAIL_SELECT, articleSelect: PUBLIC_ARTICLE_DETAIL_SELECT, parentDocs,
    });
    if (matches.news) return { doc: matches.news, docSource: 'news' };
    copy = matches.publicArticle;
  }
  if (!copy || !await hasVisibleNewsSource(copy, { parentDocs })) return null;
  if (!copy.sourceNewsId) return { doc: _mapPublicArticleToNewsLikeShape(copy), docSource: 'publicArticle' };
  const doc = await News.findOne({
    ...buildPublicPublishedFilter({}), _id: copy.sourceNewsId,
  }).select(PUBLIC_DETAIL_SELECT).lean();
  return doc ? { doc, docSource: 'news' } : null;
}

function pickCanonicalSlug(doc, lang) {
  const target = normalizeLang(lang) || normalizeLang(doc?.lang || doc?.language) || 'en';
  return pickLocalizedArticleSlug(doc, target);
}

function attachLocalizationFields(doc, requestedLang) {
  const desired = normalizeLang(requestedLang);
  const resolved = normalizeLang(doc?.resolvedLang) || desired || _resolveBaseLang(doc);
  const publishedLocales = _getPublishedLocales(doc);
  const safeSlugLang = desired && publishedLocales.includes(desired) ? desired : resolved;

  doc.canonicalSlug = pickCanonicalSlug(doc, safeSlugLang);
  doc.localizedSlug = doc.canonicalSlug;
  doc.localizedTitle = doc.title || '';
  doc.localizedContent = doc.content || '';
  return doc;
}

function _buildFrontendNewsPath(doc, lang, canonicalSlug = null) {
  const desired = normalizeLang(lang) || _resolveBaseLang(doc);
  const slug = canonicalSlug || pickCanonicalSlug(doc, desired);
  if (!slug) return null;

  const prefix = desired === 'en' ? '' : `/${desired}`;
  return `${prefix}/news/${encodeURIComponent(String(slug))}`;
}

function _buildPublicNewsApiPath(doc, requestedLang, { fallbackEnabled = false, canonicalSlug = null } = {}) {
  const desired = normalizeLang(requestedLang);
  const slug = canonicalSlug || pickCanonicalSlug(doc, desired);
  if (!slug) return null;

  const params = [];
  if (desired) params.push(`lang=${encodeURIComponent(desired)}`);
  if (fallbackEnabled) params.push('fallback=true');
  return `/api/public/news/${encodeURIComponent(String(slug))}${params.length ? `?${params.join('&')}` : ''}`;
}

function _getPublishedLocales(doc) {
  const base = _resolveBaseLang(doc);
  const out = new Set();

  if (String(doc?.status || '').trim().toLowerCase() === 'published') {
    out.add(base);
  }

  for (const lang of ['en', 'hi', 'gu']) {
    if (lang === base) continue;
    const bucket = doc?.translations?.[lang];
    if (!hasFullTranslation(bucket)) continue;

    const status = String(doc?.translationStatus?.[lang] || '').trim().toLowerCase();
    if (status === 'ready') out.add(lang);
  }

  return Array.from(out);
}

function _hasPublishedLocale(doc, lang) {
  const desired = normalizeLang(lang);
  if (!desired) return false;
  return _getPublishedLocales(doc).includes(desired);
}

function _attachPublicRouteData(doc, requestedLang, { fallbackEnabled = false, realTranslations = null, canonicalSlug = null } = {}) {
  const requested = normalizeLang(requestedLang) || _resolveBaseLang(doc);
  const resolved = normalizeLang(doc?.resolvedLang) || _resolveBaseLang(doc);
  const publishedLocales = _getPublishedLocales(doc);
  const requestedLocalePublished = publishedLocales.includes(requested);
  const safeDetailLang = requestedLocalePublished ? requested : resolved;
  const realAvailability = realTranslations || defaultRealTranslationAvailability();
  const isFallback = Boolean(requested && resolved && requested !== resolved && fallbackEnabled);

  doc.locale = requested;
  doc.articleId = doc && doc._id ? String(doc._id) : null;
  doc.availableLocales = publishedLocales;
  doc.publishedLocales = publishedLocales;
  doc.translations = realAvailability;
  doc.requestedLanguage = requested;
  doc.resolvedLanguage = resolved;
  doc.isFallback = isFallback;
  doc.translationAvailability = {
    requestedLang: requested,
    requestedLanguage: requested,
    resolvedLang: resolved,
    resolvedLanguage: resolved,
    isFallback,
    isTranslated: Boolean(doc?.isTranslated),
    requestedLocalePublished,
    translations: realAvailability,
    availableLocales: publishedLocales,
    publishedLocales,
    fallbackEnabled: Boolean(fallbackEnabled),
  };
  if (canonicalSlug) {
    doc.canonicalSlug = canonicalSlug;
    doc.localizedSlug = canonicalSlug;
  }
  doc.canonicalDetailUrl = _buildFrontendNewsPath(doc, safeDetailLang, canonicalSlug);
  doc.detailApiUrl = _buildPublicNewsApiPath(doc, requested, { fallbackEnabled, canonicalSlug });
  return doc;
}

async function _attachLinkedSponsoredFeature(doc, { now = new Date() } = {}) {
  if (!doc || (doc.isSponsoredArticle !== true && doc.isSponsored !== true)) {
    if (doc && typeof doc === 'object') {
      try { delete doc.linkedSponsoredFeature; } catch (_) {}
    }
    return doc;
  }

  const linkedSponsoredFeature = await getLinkedSponsoredFeatureForArticle(doc, { now });
  if (linkedSponsoredFeature) {
    doc.linkedSponsoredFeature = linkedSponsoredFeature;
  } else {
    try { delete doc.linkedSponsoredFeature; } catch (_) {}
  }

  return doc;
}

function _matchesDebugStory(doc, rawLookupValue) {
  const target = String(
    process.env.DEBUG_PUBLIC_NEWS_STORY
    || process.env.DEBUG_PUBLIC_NEWS_DETAIL_ID
    || ''
  ).trim();
  if (!target) return false;

  const slugs = doc?.slugs && typeof doc.slugs === 'object' && !Array.isArray(doc.slugs)
    ? Object.values(doc.slugs)
    : [];
  const candidates = [
    rawLookupValue,
    doc?._id,
    doc?.translationGroupId,
    doc?.translationKey,
    doc?.slug,
    ...slugs,
  ]
    .map((value) => String(value || '').trim())
    .filter(Boolean);

  return candidates.includes(target);
}

function _debugPublicNewsStory(event, payload) {
  try {
    console.log('[public-news][locale]', event, payload);
  } catch (_) {}
}

function _debugPublicCategoryListing(payload) {
  if (String(process.env.NODE_ENV || '').toLowerCase() === 'production') return;
  try {
    console.log('[public-news][category]', payload);
  } catch (_) {}
}

function _resultCountMetadata(result) {
  return { resultCount: Array.isArray(result) ? result.length : 0 };
}

function _countResultMetadata(result) {
  const countResult = Number(result || 0);
  return { countResult: Number.isFinite(countResult) && countResult >= 0 ? countResult : 0 };
}

function _pickBestLocalizedGroupedNewsDoc(groupDocs, requestedLang, { strictLocale = false } = {}) {
  if (!Array.isArray(groupDocs) || !groupDocs.length) return null;

  const desired = normalizeLanguage(requestedLang) || normalizeLang(requestedLang);
  let best = null;
  for (const rawDoc of groupDocs) {
    const doc = { ...rawDoc };
    const localized = _localizePublicNewsDocInPlace(doc, desired || requestedLang, { fallbackToBase: !strictLocale });
    if (!localized.ok) continue;

    const storedLang = normalizeLanguage(doc.language) || normalizeLanguage(doc.lang) || normalizeLanguage(doc.originalLang);
    let rank = 1;
    if (storedLang && desired && storedLang === desired && localized.resolvedLang === desired) {
      rank = 4;
    } else if (desired && localized.resolvedLang === desired) {
      rank = doc.isTranslated ? 2 : 3;
    }

    const candidate = {
      doc,
      rank,
      publishedAt: new Date(doc.publishedAt || 0).getTime() || 0,
      createdAt: new Date(doc.createdAt || 0).getTime() || 0,
    };

    if (!best) {
      best = candidate;
      continue;
    }
    if (candidate.rank > best.rank) {
      best = candidate;
      continue;
    }
    if (candidate.rank === best.rank) {
      if (candidate.publishedAt > best.publishedAt) {
        best = candidate;
        continue;
      }
      if (candidate.publishedAt === best.publishedAt && candidate.createdAt > best.createdAt) {
        best = candidate;
      }
    }
  }

  return best;
}

async function _resolveGroupedCategoryNewsItems({
  baseFilter,
  categoryFilter,
  requestedLang,
  page,
  limit,
  sort,
  categorySlug,
  normalizedCategoryKey,
  timingContext,
  strictLocale = false,
}) {
  const matchedDocs = await timeAsync('mongo.publicNews.category.matched.find', {
    ...timingContext,
    getResultMetadata: _resultCountMetadata,
  }, () => (
    applyPublicNewsCategoryCollation(News.find(categoryFilter).select(PUBLIC_FEED_SELECT).sort(sort)).lean()
  ));
  const lookups = (matchedDocs || []).map((doc) => getPublicContentLookup(doc));
  const groupKeys = Array.from(new Set(lookups.map((entry) => entry.groupKey).filter(Boolean)));
  const canonicalSlugs = Array.from(new Set(
    lookups
      .filter((entry) => !entry.groupKey && entry.canonicalSlug)
      .map((entry) => entry.canonicalSlug)
  ));

  let siblingDocs = [];
  const siblingClauses = buildPublicContentSiblingOrClauses({ groupKeys, canonicalSlugs });
  if (siblingClauses.length) {
    const siblingFilter = {
      ...baseFilter,
      ...(categoryFilter.category ? { category: categoryFilter.category } : {}),
      $and: [
        ...((baseFilter && Array.isArray(baseFilter.$and)) ? baseFilter.$and : []),
        { $or: siblingClauses },
      ],
    };
    siblingDocs = await timeAsync('mongo.publicNews.category.siblings.find', {
      ...timingContext,
      getResultMetadata: _resultCountMetadata,
    }, () => (
      News.find(siblingFilter).select(PUBLIC_FEED_SELECT).sort(sort).lean()
    ));
  }

  const groupedDocs = new Map();
  for (const doc of [...(matchedDocs || []), ...(siblingDocs || [])]) {
    const key = getPublicContentGroupKey(doc);
    if (!groupedDocs.has(key)) groupedDocs.set(key, []);
    groupedDocs.get(key).push(doc);
  }

  const includedKeys = Array.from(new Set((matchedDocs || []).map((doc) => getPublicContentGroupKey(doc))));
  const resolvedItems = includedKeys
    .map((key) => {
      const picked = _pickBestLocalizedGroupedNewsDoc(groupedDocs.get(key) || [], requestedLang, { strictLocale });
      if (!picked) return null;

      const out = withCoverImageUrl(picked.doc);
      attachLocalizationFields(out, requestedLang);
      _attachPublicRouteData(out, requestedLang, { fallbackEnabled: true });

      try { delete out.translations; } catch (_) {}
      try { delete out.translationStatus; } catch (_) {}
      try { delete out.translationError; } catch (_) {}
      try { delete out.translationNextRetryAt; } catch (_) {}

      const mobileReady = attachMobileResponseFields(out);

      mobileReady.__sortPublishedAt = new Date(mobileReady.publishedAt || 0).getTime() || 0;
      mobileReady.__sortCreatedAt = new Date(mobileReady.createdAt || 0).getTime() || 0;
      return mobileReady;
    })
    .filter(Boolean)
    .sort((left, right) => {
      if (right.__sortPublishedAt !== left.__sortPublishedAt) return right.__sortPublishedAt - left.__sortPublishedAt;
      return right.__sortCreatedAt - left.__sortCreatedAt;
    });

  _debugPublicCategoryListing({
    requestedLocale: requestedLang,
    requestedCategorySlug: categorySlug || null,
    normalizedCategoryKey: normalizedCategoryKey || null,
    matchedTranslationGroupIds: groupKeys,
    returnedArticles: resolvedItems.map((item) => ({
      id: String(item._id || ''),
      language: String(item.language || item.lang || ''),
      translationGroupId: String(item.translationKey || item.translationGroupId || ''),
    })),
  });

  const total = resolvedItems.length;
  const skip = (page - 1) * limit;
  const items = resolvedItems.slice(skip, skip + limit).map((item) => {
    try { delete item.__sortPublishedAt; } catch (_) {}
    try { delete item.__sortCreatedAt; } catch (_) {}
    return item;
  });

  await attachPublicPulseDialogueContributorsBatch(items, undefined, timingContext);

  return { items, total, totalPages: Math.max(Math.ceil(total / limit), 1) };
}

function buildPendingTranslationResponse(doc, requestedLang) {
  const desired = normalizeLang(requestedLang);
  const source =
    normalizeLang(doc?.originalLang) ||
    detectLangFromContent(doc?.content) ||
    normalizeLang(doc?.lang || doc?.language) ||
    'en';

  return {
    status: 'pending',
    requestedLang: desired || null,
    resolvedLang: source,
    canonicalSlug: pickCanonicalSlug(doc, desired || source),
    slug: doc?.slug || null,
    _id: doc?._id || null,
    translationKey: doc?.translationKey || doc?.translationGroupId || null,
  };
}

function detectStrongScriptLang(textOrHtml) {
  const s = String(textOrHtml || '').replace(/<[^>]*>/g, ' ');
  if (!s.trim()) return null;

  const gu = (s.match(/[\u0A80-\u0AFF]/g) || []).length;
  const hi = (s.match(/[\u0900-\u097F]/g) || []).length;
  const MIN = 12;

  if (gu >= MIN && gu > hi) return 'gu';
  if (hi >= MIN && hi > gu) return 'hi';
  return null;
}

function _resolveBaseLang(doc) {
  const original = normalizeLang(doc?.originalLang);
  if (original) return original;

  const stored = normalizeLang(doc?.lang || doc?.language);
  if (stored && stored !== 'en') return stored;

  // If stored is missing or 'en', allow strong script-based detection to correct obvious mislabels.
  const strong = detectStrongScriptLang(doc?.content);
  if (strong && strong !== 'en') return strong;

  return stored || detectLangFromContent(doc?.content) || 'en';
}

function _applyCachedTranslationInPlace(doc, desired, options = {}) {
  const allowMissingStatus = options && options.allowMissingStatus === true;
  const t = doc?.translations?.[desired];
  if (!hasFullTranslation(t)) return false;
  const rawStatus = doc?.translationStatus?.[desired];
  const status = rawStatus === null || rawStatus === undefined ? null : String(rawStatus).trim().toLowerCase();
  if (status !== 'ready' && !(allowMissingStatus && !status)) return false;

  doc.title = t.title;
  doc.description = t.summary;
  doc.summary = t.summary;
  doc.content = t.content;
  doc.requestedLang = desired;
  doc.resolvedLang = desired;
  doc.isTranslated = true;
  doc.translationProvider = (t.provider === null || t.provider === undefined || String(t.provider).trim() === '')
    ? 'google'
    : String(t.provider).trim().toLowerCase();
  doc.translationGeneratedAt = t.generatedAt || null;
  doc.lang = desired;
  doc.language = desired;
  return true;
}

function _setBaseLocalizationInPlace(doc, baseLang, requestedLang) {
  const base = normalizeLang(baseLang) || _resolveBaseLang(doc);
  doc.requestedLang = requestedLang || null;
  doc.resolvedLang = base;
  doc.isTranslated = false;
  doc.lang = base;
  doc.language = base;
  doc.summary = doc.description || '';
  return base;
}

function _applyBestAvailableCachedLocalizationInPlace(doc, requestedLang) {
  const requested = normalizeLang(requestedLang);
  const base = _resolveBaseLang(doc);

  const ordered = [requested, 'en', 'hi', 'gu', base].filter(Boolean);
  const seen = new Set();
  for (const lang of ordered) {
    if (!lang || seen.has(lang)) continue;
    seen.add(lang);

    if (lang === base) {
      return { resolvedLang: _setBaseLocalizationInPlace(doc, base, requested), translated: false };
    }

    const ok = _applyCachedTranslationInPlace(doc, lang);
    if (ok) {
      // Preserve requestedLang even if we fell back to another cached language.
      doc.requestedLang = requested || null;
      doc.resolvedLang = lang;
      return { resolvedLang: lang, translated: true };
    }
  }

  return { resolvedLang: _setBaseLocalizationInPlace(doc, base, requested), translated: false };
}

function _applyRequestedCachedLocalizationOrBaseInPlace(doc, requestedLang) {
  const requested = normalizeLang(requestedLang);
  const base = _resolveBaseLang(doc);

  if (!requested || requested === base) {
    return { resolvedLang: _setBaseLocalizationInPlace(doc, base, requested), translated: false };
  }

  const localized = _applyCachedTranslationInPlace(doc, requested, { allowMissingStatus: true });
  if (localized) {
    doc.requestedLang = requested;
    doc.resolvedLang = requested;
    return { resolvedLang: requested, translated: true };
  }

  return { resolvedLang: _setBaseLocalizationInPlace(doc, base, requested), translated: false };
}

function _localizePublicNewsDocInPlace(doc, requestedLang, { fallbackToBase = false } = {}) {
  const requested = normalizeLang(requestedLang);
  const base = _resolveBaseLang(doc);
  const publishedLocales = _getPublishedLocales(doc);

  if (!requested) {
    return {
      ok: true,
      excludedReason: null,
      publishedLocales,
      resolvedLang: _setBaseLocalizationInPlace(doc, base, null),
    };
  }

  if (requested === base) {
    return {
      ok: true,
      excludedReason: null,
      publishedLocales,
      resolvedLang: _setBaseLocalizationInPlace(doc, base, requested),
    };
  }

  if (_hasPublishedLocale(doc, requested)) {
    _applyCachedTranslationInPlace(doc, requested);
    doc.requestedLang = requested;
    doc.resolvedLang = requested;
    return {
      ok: true,
      excludedReason: null,
      publishedLocales,
      resolvedLang: requested,
    };
  }

  if (!fallbackToBase) {
    return {
      ok: false,
      excludedReason: 'requested_locale_not_published',
      publishedLocales,
      resolvedLang: null,
    };
  }

  return {
    ok: true,
    excludedReason: 'fallback_to_base',
    publishedLocales,
    resolvedLang: _setBaseLocalizationInPlace(doc, base, requested),
  };
}

function _preparePublicNewsFeedItems(itemsRaw, requestedLang, { fallbackToBase = false } = {}) {
  const desired = normalizeLang(requestedLang);

  const items = (itemsRaw || []).map(withCoverImageUrl);

  const localizedItems = items
    .map((it) => {
      const out = { ...it };
      const localized = _localizePublicNewsDocInPlace(out, desired, { fallbackToBase });

      if (_matchesDebugStory(out)) {
        _debugPublicNewsStory('list_candidate', {
          requestedLang: desired,
          matchedArticleGroup: String(out.translationGroupId || out.translationKey || ''),
          availableLocales: _getPublishedLocales(out),
          publishedLocales: localized.publishedLocales,
          resolverUsed: 'list',
          excludedReason: localized.ok ? null : localized.excludedReason,
        });
      }

      if (!localized.ok) return null;

      attachLocalizationFields(out, desired);
      _attachPublicRouteData(out, desired, { fallbackEnabled: fallbackToBase });
      return attachMobileResponseFields(out);
    })
    .filter(Boolean);

  for (const it of localizedItems) {
    try { delete it.translations; } catch (_) {}
    try { delete it.translationStatus; } catch (_) {}
    try { delete it.translationError; } catch (_) {}
    try { delete it.translationNextRetryAt; } catch (_) {}
  }

  return localizedItems;
}

async function _collectPlainLatestPublicNewsItems({ filter, desired, fallbackEnabled, sort, limit, count, timingContext }) {
  const totalRaw = Math.max(Number(count || 0), 0);
  if (!totalRaw || limit <= 0) return [];

  const batchSize = Math.max(limit * 3, 12);
  const accepted = [];
  let rawSkip = 0;

  while (accepted.length < limit && rawSkip < totalRaw) {
    const batchRaw = await timeAsync('mongo.publicNews.latest.fallbackBatch', timingContext, () => (
      News.find(filter)
        .select(PUBLIC_FEED_SELECT)
        .sort(sort)
        .skip(rawSkip)
        .limit(batchSize)
        .lean()
    ));

    if (!Array.isArray(batchRaw) || !batchRaw.length) break;

    const localizedBatch = _preparePublicNewsFeedItems(batchRaw, desired, { fallbackToBase: fallbackEnabled });
    if (localizedBatch.length) accepted.push(...localizedBatch);
    rawSkip += batchRaw.length;
  }

  return accepted.slice(0, limit);
}

async function tryAcquireNewsTranslationLock({ id, lang, now = new Date() }) {
  const desired = normalizeLang(lang);
  if (!desired || !id) return false;

  const nowDt = now instanceof Date ? now : new Date(now);

  try {
    const lockRes = await News.updateOne(
      {
        _id: id,
        $and: [
          { [`translationStatus.${desired}`]: { $ne: 'pending' } },
          {
            $or: [
              { [`translationStatus.${desired}`]: { $ne: 'failed' } },
              { [`translationNextRetryAt.${desired}`]: { $exists: false } },
              { [`translationNextRetryAt.${desired}`]: null },
              { [`translationNextRetryAt.${desired}`]: { $lte: nowDt } },
            ],
          },
        ],
      },
      {
        $set: {
          [`translationStatus.${desired}`]: 'pending',
          [`translationError.${desired}`]: null,
          [`translationNextRetryAt.${desired}`]: null,
        },
      }
    );

    const modified = typeof lockRes?.modifiedCount === 'number'
      ? lockRes.modifiedCount
      : (typeof lockRes?.nModified === 'number' ? lockRes.nModified : 0);
    return modified === 1;
  } catch (_) {
    return false;
  }
}

function toPublicSponsoredNewsItem(item) {
  if (typeof item.slug !== 'string' || !item.slug.trim()
      || typeof item.canonicalSlug !== 'string' || !item.canonicalSlug.trim()) {
    throw new Error('Sponsored article is missing a persisted slug');
  }
  return {
    _id: item.id,
    id: item.id,
    articleId: item.articleId,
    slug: item.slug,
    canonicalSlug: item.canonicalSlug,
    localizedSlug: item.localizedSlug,
    canonicalDetailUrl: item.canonicalDetailUrl,
    detailApiUrl: item.detailApiUrl,
    language: item.language,
    lang: item.lang,
    requestedLanguage: item.requestedLanguage,
    resolvedLanguage: item.resolvedLanguage,
    isFallback: false,
    isTranslated: item.isTranslated,
    title: item.title,
    summary: item.summary,
    imageUrl: item.imageUrl,
    coverImageUrl: item.coverImageUrl,
    coverImage: item.coverImageUrl ? { url: item.coverImageUrl, alt: item.imageAlt || null } : null,
    category: item.category,
    publishedAt: item.publishedAt ?? item.publishAt ?? item.createdAt ?? null,
    isSponsored: true,
    isSponsoredArticle: true,
    sponsorName: item.sponsorName || null,
    sponsorLabel: item.sponsorLabel || 'Sponsored',
    sponsorDisclosure: item.sponsorDisclosure || null,
    sponsorCtaText: item.sponsorCtaText || null,
    sponsorCtaUrl: item.sponsorCtaUrl || null,
  };
}

function resolvePublicNewsListRequest(req) {
  const category = normalizeCategorySlug(req.query.category);
  if (req.query.sponsoredOnly !== undefined && !['true', 'false'].includes(req.query.sponsoredOnly)) {
    throw new PublicNewsQueryError('sponsoredOnly');
  }
  const sponsoredOnly = req.query.sponsoredOnly === 'true';
  const rawLang = req.query.lang ?? req.query.language ?? req.headers['x-lang'] ?? req.headers['x-language'] ?? req.lang;
  if (sponsoredOnly && rawLang != null && (typeof rawLang !== 'string' || !normalizeLanguage(rawLang))) {
    throw new PublicNewsQueryError('lang');
  }
  const pagination = sponsoredOnly || category === 'faith-culture'
    ? parsePublicNewsPagination(req.query)
    : {
      page: Math.max(parseInt(req.query.page || '1', 10), 1),
      limit: Math.min(Math.max(parseInt(req.query.limit || '30', 10), 1), 100),
    };
  return {
    ...pagination,
    sponsoredOnly,
    category,
    track: normalizeTrackValue(req.query.track),
    topic: normalizeTopicSlug(req.query.topic),
    state: normalizeLocationPart(req.query.state || req.query.locationState),
    founderOnly: parseTruthy(req.query.founderOnly),
    type: String(req.query.type || '').trim().toLowerCase(),
    desired: normalizeLang(getRequestedLang(req) || 'gu') || 'gu',
    fallbackEnabled: !sponsoredOnly && isFallbackModeEnabled(req),
    strictLocale: sponsoredOnly || parseTruthy(req.query.strictLocale),
    q: String(req.query.q || '').trim().slice(0, 80),
  };
}

// GET /api/public/news?category=&type=video&founderOnly=true&limit=30&page=1
async function listPublicNews(req, res) {
  let isFaithCulture = normalizeCategorySlug(req.query.category) === 'faith-culture';
  try {
    res.set('Cache-Control', 'no-store');
    const { page, limit, category, track, topic, state, founderOnly, type, desired, fallbackEnabled, q, sponsoredOnly } = resolvePublicNewsListRequest(req);
    if (sponsoredOnly) isFaithCulture = false;

    if (!isDbReady()) {
      if (isFaithCulture) return res.status(503).json({ message: FAITH_UNAVAILABLE_MESSAGE });
      return res.status(503).json({ ok: false, code: 'NEWS_UNAVAILABLE', message: FAITH_UNAVAILABLE_MESSAGE });
    }

    if (req.query.track !== undefined && !track) {
      return res.status(400).json({ message: 'Invalid Youth Pulse track' });
    }

    const filter = buildPublicPublishedFilter({
      category: category || undefined,
      track: track || undefined,
      q: q || undefined,
      founderOnly,
      type,
    });
    if (topic) filter.$and.push({ topic: new RegExp(`^${escapeRegExp(topic)}$`, 'i') });
    if (state) filter.$and.push({ 'location.state': new RegExp(`^${escapeRegExp(state)}$`, 'i') });

    if (sponsoredOnly) {
      if (category || track) filter.category = buildPublicCategoryFilter(category || 'youth-pulse');
      filter.$and.push(
        { $or: [{ isSponsoredArticle: true }, { isSponsored: true }] },
        { visibility: { $not: /^private$/i } },
        { $or: ['slug', 'slugs.en', 'slugs.hi', 'slugs.gu'].map(field => ({ [field]: /\S/ })) }
      );
      const { docs, total, totalPages } = await listPublicNewsPage({
        filter, lang: desired, page, limit, select: PUBLIC_FEED_SELECT, timingContext: { req, res }, scope: 'sponsored',
      });
      const items = _preparePublicNewsFeedItems(docs.map(doc => ({
        ...doc, description: doc.description || doc.summary || '',
      })), desired, { fallbackToBase: false });
      if (items.length !== docs.length || items.some(item => item.resolvedLanguage !== desired
          || (item.isSponsoredArticle !== true && item.isSponsored !== true)
          || !hasFullTranslation({ title: item.title, summary: item.summary, content: item.content }))) {
        throw new Error('Sponsored page eligibility changed during hydration');
      }
      return res.status(200).json({ items: items.map(toPublicSponsoredNewsItem), page, limit, total, totalPages });
    }

    if (isFaithCulture) {
      const { docs, total, totalPages, hasMore } = await listFaithCultureNews({
        filter, lang: desired, page, limit, select: PUBLIC_FEED_SELECT, timingContext: { req, res },
      });
      const items = _preparePublicNewsFeedItems(docs.map(doc => ({
        ...doc, description: doc.description || doc.summary || '',
      })), desired, { fallbackToBase: false });
      if (items.length !== docs.length || items.some(item => item.resolvedLanguage !== desired
          || !hasFullTranslation({ title: item.title, summary: item.summary, content: item.content }))) {
        throw new Error('Faith page eligibility changed during hydration');
      }
      await attachPublicPulseDialogueContributorsBatch(items, undefined, { req, res });
      return res.status(200).json({ items, page, limit, total, totalPages, hasMore });
    }

    const isGroupedCategoryListing = Boolean(category);
    const isPlainLatestRequest = !isGroupedCategoryListing
      && !track
      && !topic
      && !state
      && !q
      && !founderOnly
      && !type
      && page === 1;

    // Feed rules:
    // - By default, locale feeds only expose docs published in that locale.
    // - Base fallback is allowed only when explicitly requested.
    if (!isGroupedCategoryListing && !fallbackEnabled && desired) {
      filter.$and.push({
        $or: [
          buildOriginalLangMatch(desired),
          buildReadyTranslationMatch(desired),
        ],
      });
    }

    const sort = { publishedAt: -1, createdAt: -1 };

    let items = [];
    let total = 0;
    let totalPages = 1;

    if (isGroupedCategoryListing) {
      const baseFilter = buildPublicPublishedFilter({
        track: track || undefined,
        q: q || undefined,
        founderOnly,
        type,
      });
      if (topic) baseFilter.$and.push({ topic: new RegExp(`^${escapeRegExp(topic)}$`, 'i') });
      if (state) baseFilter.$and.push({ 'location.state': new RegExp(`^${escapeRegExp(state)}$`, 'i') });

      const resolved = await _resolveGroupedCategoryNewsItems({
        baseFilter,
        categoryFilter: filter,
        requestedLang: desired,
        page,
        limit,
        sort,
        categorySlug: req.query.category,
        normalizedCategoryKey: category,
        timingContext: { req, res },
        strictLocale: parseTruthy(req.query.strictLocale),
      });
      items = resolved.items;
      total = resolved.total;
      totalPages = resolved.totalPages;
    } else {
      const skip = (page - 1) * limit;
      const [itemsRaw, count] = await Promise.all([
        timeAsync('mongo.publicNews.latest.find', {
          req,
          res,
          getResultMetadata: _resultCountMetadata,
        }, () => News.find(filter).select(PUBLIC_FEED_SELECT).sort(sort).skip(skip).limit(limit).lean()),
        timeAsync('mongo.publicNews.latest.count', {
          req,
          res,
          getResultMetadata: _countResultMetadata,
        }, () => News.countDocuments(filter)),
      ]);

      items = _preparePublicNewsFeedItems(itemsRaw || [], desired, { fallbackToBase: fallbackEnabled });
      if (!items.length && isPlainLatestRequest && Number(count || 0) > limit) {
        items = await _collectPlainLatestPublicNewsItems({
          filter,
          desired,
          fallbackEnabled,
          sort,
          limit,
          count,
          timingContext: { req, res },
        });
      }

      total = count;
      totalPages = Math.max(Math.ceil(total / limit), 1);
    }

    return res.status(200).json({ items, page, limit, total, totalPages });
  } catch (e) {
    if (e instanceof PublicNewsQueryError) return res.status(400).json({ message: e.message });
    if (isFaithCulture) {
      console.error('[public-news][faith-culture] Feed query failed');
      return res.status(503).json({ message: FAITH_UNAVAILABLE_MESSAGE });
    }
    return publicNewsReadError(res, e);
  }
}

async function listPublicBreakingNews(req, res) {
  req.query = {
    ...(req.query || {}),
    category: 'breaking',
    sponsoredOnly: undefined,
  };

  return listPublicNews(req, res);
}

async function findPublishedKeyedEdition(translationKey, requestedLang) {
  const filter = buildPublicPublishedFilter({});
  filter.$and.push({ $or: [{ translationKey }, { translationGroupId: translationKey }] });
  // Check the other visible editions too: a locale predicate alone can conceal a colliding story.
  filter.$and.push({ $or: SUPPORTED_LANGS.map(buildExactStoredLangMatch) });
  // News schema setters would cast both 'GU' and 'gu' to 'gu' on a model query.
  // Read persisted values with the same explicit public projection and visibility filter.
  const projection = Object.fromEntries(PUBLIC_SELECT.split(' ').map(field => [field, 1]));
  const rows = await News.collection.find(filter, {
    projection: { ...projection, sourceArticleId: 1, 'translationMeta.sourceArticleId': 1, 'translationMeta.targetLanguage': 1 },
    limit: SUPPORTED_LANGS.length + 1,
  }).toArray();
  if (rows.length > SUPPORTED_LANGS.length) throw ambiguousArticleSlug();
  await assertSameArticleStory(rows);
  const byLang = new Map();
  for (const row of rows) {
    const lang = resolveRowLang(row);
    if (!lang || byLang.has(lang)) throw ambiguousArticleSlug();
    byLang.set(lang, row);
  }
  const declaredRoot = rows.map(resolvePersistedTranslationSourceId).find(Boolean);
  const row = requestedLang ? byLang.get(requestedLang) : rows.find(item => String(item._id) === declaredRoot)
    || rows.sort((a, b) => String(a._id).localeCompare(String(b._id)))[0];
  if (!row) return null;

  // A published child may have a nonpublic source. Read identity only, never its content.
  const rootId = resolvePersistedTranslationSourceId(row);
  if (rootId && !rows.some(item => String(item._id) === rootId)) {
    const source = await News.findById(rootId).select('_id translationKey translationGroupId sourceArticleId translationMeta.sourceArticleId').lean();
    if (!source) throw ambiguousArticleSlug();
    await assertSameArticleStory([row, source]);
  }
  const { sourceArticleId, translationMeta, ...publicEdition } = row;
  const lang = resolveRowLang(row);
  return { ...publicEdition, language: lang, lang };
}

// GET /api/public/news/translation?translationKey=...&lang=...
async function getPublicNewsByTranslationKey(req, res) {
  try {
    res.set('Cache-Control', 'no-store');

    const [translationKey] = getStoryKeys({ translationKey: req.query.translationKey });
    if (!translationKey) return res.status(400).json({ message: 'Missing translationKey' });

    const localeInputs = [req.query.lang, req.query.language, req.headers['x-lang'], req.headers['x-language']]
      .filter(value => value !== undefined);
    const requestedLang = localeInputs.every(value => typeof value === 'string') ? getRequestedLang(req) : null;
    if (localeInputs.length && !requestedLang) return res.status(400).json({ message: 'Unsupported language' });

    if (!isDbReady()) {
      return res.status(503).json({ ok: false, code: 'NEWS_UNAVAILABLE', message: FAITH_UNAVAILABLE_MESSAGE });
    }

    const doc = await findPublishedKeyedEdition(translationKey, requestedLang);
    if (!doc) return res.status(404).json({ message: 'Not found' });

    const out = withCoverImageUrl(doc);
    return res.status(200).json(attachMobileResponseFields(out));
  } catch (e) {
    return publicNewsReadError(res, e);
  }
}

// GET /api/public/news/translations/:translationGroupId
async function listPublicNewsTranslations(req, res) {
  try {
    res.set('Cache-Control', 'no-store');

    const translationGroupId = String(req.params.translationGroupId || '').trim();
    if (!translationGroupId) return res.status(400).json({ ok: false, message: 'Missing translationGroupId' });

    if (!isDbReady()) {
      return res.status(503).json({ ok: false, code: 'NEWS_UNAVAILABLE', message: FAITH_UNAVAILABLE_MESSAGE });
    }

    const filter = buildPublicPublishedFilter({});
    filter.$and.push({ translationGroupId });

    const itemsRaw = await News.find(filter)
      .select(PUBLIC_SELECT)
      .sort({ language: 1, publishedAt: -1, createdAt: -1 })
      .lean();

    const items = await Promise.all((itemsRaw || []).map(async doc =>
      attachMobileResponseFields(withCoverImageUrl(await withPublicCopyPublication(doc)))));
    return res.status(200).json(items);
  } catch (e) {
    return publicNewsReadError(res, e);
  }
}

// GET /api/public/news/:slugOrId
async function getPublicNewsBySlugOrId(req, res) {
  try {
    res.set('Cache-Control', 'no-store');

    const debugEnabled = parseTruthy(process.env.DEBUG_PUBLIC_NEWS_DETAIL) || parseTruthy(process.env.PUBLIC_NEWS_DETAIL_DEBUG);
    const debugOnly = String(process.env.DEBUG_PUBLIC_NEWS_DETAIL_ID || '').trim();

    const slugOrIdRaw = normalizeSlugOrId(req.params.slugOrId);
    if (!slugOrIdRaw) {
      return res.status(404).json({ message: 'Not found' });
    }

    if (!isDbReady()) {
      return res.status(503).json({ ok: false, code: 'NEWS_UNAVAILABLE', message: FAITH_UNAVAILABLE_MESSAGE });
    }

    const base = buildPublicPublishedFilter({});
    let doc = null;
    let docSource = 'news';
    const fallbackEnabled = isFallbackModeEnabled(req);
    const resolverUsed = isObjectIdLike(slugOrIdRaw) ? 'id' : 'slug';
    const parentDocs = new Map();

    const requestedLang = getRequestedLang(req);
    const shouldDebug = debugEnabled && (!debugOnly || debugOnly === slugOrIdRaw);
    const debug = (event, payload) => {
      if (!shouldDebug) return;
      try {
        console.log('[public-news][detail]', event, {
          slugOrId: slugOrIdRaw,
          requestedLang: requestedLang || null,
          resolverUsed,
          ...(payload || {}),
        });
      } catch (_) {}
    };

    debug('lookup_built', { isObjectIdLike: isObjectIdLike(slugOrIdRaw) });

    if (isObjectIdLike(slugOrIdRaw)) {
      doc = await News.findOne({ ...base, _id: slugOrIdRaw }).select(PUBLIC_DETAIL_SELECT).lean();
    }

    if (!doc) {
      const fallback = await findPublicNewsFallback(slugOrIdRaw, requestedLang, { parentDocs });
      if (fallback) {
        doc = fallback.doc;
        docSource = fallback.docSource;
      }
    }

    if (!doc) {
      debug('not_found', {});
      return res.status(404).json({ message: 'Not found' });
    }

    const siblingForRequestedLang = await findPublishedTranslationSiblingForLang(doc, requestedLang, PUBLIC_DETAIL_SELECT);
    if (siblingForRequestedLang) {
      doc = siblingForRequestedLang;
      docSource = 'news';
    }
    if (docSource === 'news') doc = await withPublicCopyPublication(doc, { parentDocs });
    const realTranslations = await getPublishedRealTranslationAvailability(doc);

    if (_matchesDebugStory(doc, slugOrIdRaw)) {
      _debugPublicNewsStory('detail_matched', {
        requestedLang: requestedLang || null,
        matchedArticleGroup: String(doc?.translationGroupId || doc?.translationKey || ''),
        availableLocales: _getPublishedLocales(doc),
        publishedLocales: _getPublishedLocales(doc),
        resolverUsed,
        excludedReason: null,
      });
    }

    debug('resolved_doc', {
      docSource,
      resolvedId: doc?._id ? String(doc._id) : null,
      status: String(doc?.status || ''),
      lang: String(doc?.lang || ''),
      language: String(doc?.language || ''),
      originalLang: String(doc?.originalLang || ''),
      publishedAt: doc?.publishedAt || null,
    });

    let out = withCoverImageUrl(doc);
    const rawForTranslation = { ...out };

    const inferredLang = requestedLang ? null : detectSlugLocale(out, slugOrIdRaw);
    const effectiveRequestedLang = requestedLang || inferredLang;
    const desired = normalizeLang(effectiveRequestedLang);
    if (!desired) {
      const base = _resolveBaseLang(out);
      _setBaseLocalizationInPlace(out, base, null);
      try { delete out.translations; } catch (_) {}
      try { delete out.translationStatus; } catch (_) {}
      await _attachLinkedSponsoredFeature(out);
      await attachPublicPulseDialogueContributor(out, out.resolvedLang || base);
      attachLocalizationFields(out, out.resolvedLang);
      const canonicalSlug = await resolveCanonicalArticleSlug(out, out.resolvedLang, {
        publicCopy: docSource === 'publicArticle', resolvedAlias: resolverUsed === 'slug' ? slugOrIdRaw : null, parentDocs,
      });
      _attachPublicRouteData(out, out.resolvedLang, { fallbackEnabled, realTranslations, canonicalSlug });
      return res.status(200).json(attachMobileResponseFields(out, { includeBody: true }));
    }

    // 1) Prefer cached translation for requested language.
    // 2) Fall back to other cached languages in order: requested → en → hi → gu → base.
    // 3) Optionally auto-translate requested language on read (dev-only), if enabled.
    const baseLang = _resolveBaseLang(out);
    const cachedRes = _localizePublicNewsDocInPlace(out, desired, { fallbackToBase: fallbackEnabled });

    if (!cachedRes.ok) {
      if (_matchesDebugStory(out, slugOrIdRaw) || shouldDebug) {
        _debugPublicNewsStory('detail_excluded', {
          requestedLang: desired,
          matchedArticleGroup: String(out.translationGroupId || out.translationKey || ''),
          availableLocales: _getPublishedLocales(out),
          publishedLocales: cachedRes.publishedLocales,
          resolverUsed,
          excludedReason: cachedRes.excludedReason,
        });
      }

      return res.status(404).json({
        message: 'Not found',
        requestedLang: desired,
        availableLocales: cachedRes.publishedLocales,
        publishedLocales: cachedRes.publishedLocales,
        translationAvailability: {
          requestedLang: desired,
          requestedLanguage: desired,
          resolvedLang: null,
          resolvedLanguage: null,
          isFallback: false,
          isTranslated: false,
          requestedLocalePublished: false,
          translations: realTranslations,
          availableLocales: cachedRes.publishedLocales,
          publishedLocales: cachedRes.publishedLocales,
          fallbackEnabled,
        },
      });
    }

    const shouldAuto = isAutoTranslateOnReadEnabled();
    const needsRequested = desired !== baseLang && cachedRes.resolvedLang !== desired;

    const allowOnDemandTranslate = docSource === 'news';

    if (shouldAuto && fallbackEnabled && needsRequested && allowOnDemandTranslate && isGoogleTranslateConfigured()) {
      const now = new Date();
      const lockOwner = await tryAcquireNewsTranslationLock({ id: out?._id, lang: desired, now });
      const localized = await timeAsync('external.publicNews.detail.translate', { req, res }, () => (
        ensureOnDemandNewsTranslation({
          doc: rawForTranslation,
          requestedLang: desired,
          logger: console,
          lockOwner,
          now,
        })
      ));

      if (localized && localized.dbSet && out && out._id) {
        try {
          await News.updateOne({ _id: out._id }, { $set: localized.dbSet }).catch(() => null);
        } catch (_) {}
      }

      if (localized && localized.out && localized.resolvedLang === desired && localized.translationPending === false) {
        out = withCoverImageUrl(localized.out);
        out.requestedLang = desired;
        out.resolvedLang = desired;
        out.isTranslated = true;
        out.summary = out.description || out.summary || '';
      } else {
        // Keep the best cached/base fallback already applied.
        out.requestedLang = desired;
      }
    } else {
      out.requestedLang = desired;
    }

    try { delete out.translations; } catch (_) {}
    try { delete out.translationStatus; } catch (_) {}
    try { delete out.translationError; } catch (_) {}
    try { delete out.translationNextRetryAt; } catch (_) {}
    await _attachLinkedSponsoredFeature(out);
    await attachPublicPulseDialogueContributor(out, desired);
    attachLocalizationFields(out, desired);
    const canonicalSlug = await resolveCanonicalArticleSlug(out, out.resolvedLang || desired, {
      publicCopy: docSource === 'publicArticle', resolvedAlias: resolverUsed === 'slug' ? slugOrIdRaw : null, parentDocs,
    });
    _attachPublicRouteData(out, desired, { fallbackEnabled, realTranslations, canonicalSlug });
    return res.status(200).json(attachMobileResponseFields(out, { includeBody: true }));
  } catch (e) {
    return publicNewsReadError(res, e);
  }
}

// GET /api/public/news/slug/:slug
// Unicode-safe: tries both decoded and raw slug variants.
async function getPublicNewsBySlug(req, res) {
  try {
    res.set('Cache-Control', 'no-store');

    const decodedParam = String(req.params.slug ?? '').trim();
    if (!decodedParam) return res.status(400).json({ message: 'Missing slug' });

    if (!isDbReady()) {
      return res.status(503).json({ ok: false, code: 'NEWS_UNAVAILABLE', message: FAITH_UNAVAILABLE_MESSAGE });
    }

    // Express usually decodes route params. To also try the raw percent-encoded
    // form (which may be stored by older clients), extract it from originalUrl.
    const originalUrl = String(req.originalUrl || req.url || '');
    const rawFromUrl = (() => {
      const m = originalUrl.match(/\/slug\/([^?]+)/);
      return m && m[1] ? String(m[1]).trim() : '';
    })();

    const requestedLang = getRequestedLang(req);

    const fallbackEnabled = isFallbackModeEnabled(req);
    const parentDocs = new Map();
    const match = await findPublicNewsFallback(rawFromUrl || decodedParam, requestedLang, { slugOnly: true, parentDocs });
    const doc = match?.doc;
    const docSource = match?.docSource;

    if (!doc) return res.status(404).json({ message: 'Not found' });

    const siblingForRequestedLang = await findPublishedTranslationSiblingForLang(doc, requestedLang, PUBLIC_DETAIL_SELECT);
    const resolvedDoc = siblingForRequestedLang || docSource === 'news'
      ? await withPublicCopyPublication(siblingForRequestedLang || doc, { parentDocs }) : doc;
    const realTranslations = await getPublishedRealTranslationAvailability(resolvedDoc);

    let out = withCoverImageUrl(resolvedDoc);
    const rawForTranslation = { ...out };

    const inferredLang = requestedLang ? null : detectSlugLocale(out, rawFromUrl || decodedParam);
    const effectiveRequestedLang = requestedLang || inferredLang;
    const desired = normalizeLang(effectiveRequestedLang);
    if (!desired) {
      const base = _resolveBaseLang(out);
      _setBaseLocalizationInPlace(out, base, null);
      try { delete out.translations; } catch (_) {}
      try { delete out.translationStatus; } catch (_) {}
      await _attachLinkedSponsoredFeature(out);
      attachLocalizationFields(out, desired);
      const canonicalSlug = await resolveCanonicalArticleSlug(out, out.resolvedLang, {
        publicCopy: !siblingForRequestedLang && docSource === 'publicArticle', resolvedAlias: rawFromUrl || decodedParam, parentDocs,
      });
      _attachPublicRouteData(out, out.resolvedLang, { fallbackEnabled, realTranslations, canonicalSlug });
      return res.status(200).json(attachMobileResponseFields(out, { includeBody: true }));
    }

    const baseLang = _resolveBaseLang(out);
    const cachedRes = _localizePublicNewsDocInPlace(out, desired, { fallbackToBase: fallbackEnabled });

    if (!cachedRes.ok) {
      return res.status(404).json({
        message: 'Not found',
        requestedLang: desired,
        availableLocales: cachedRes.publishedLocales,
        publishedLocales: cachedRes.publishedLocales,
        translationAvailability: {
          requestedLang: desired,
          requestedLanguage: desired,
          resolvedLang: null,
          resolvedLanguage: null,
          isFallback: false,
          isTranslated: false,
          requestedLocalePublished: false,
          translations: realTranslations,
          availableLocales: cachedRes.publishedLocales,
          publishedLocales: cachedRes.publishedLocales,
          fallbackEnabled,
        },
      });
    }

    const shouldAuto = isAutoTranslateOnReadEnabled();
    const needsRequested = desired !== baseLang && cachedRes.resolvedLang !== desired;

    if (shouldAuto && fallbackEnabled && needsRequested && isGoogleTranslateConfigured()) {
      const now = new Date();
      const lockOwner = await tryAcquireNewsTranslationLock({ id: out?._id, lang: desired, now });
      const localized = await timeAsync('external.publicNews.articleFallback.translate', { req, res }, () => (
        ensureOnDemandNewsTranslation({
          doc: rawForTranslation,
          requestedLang: desired,
          logger: console,
          lockOwner,
          now,
        })
      ));

      if (localized && localized.dbSet && out && out._id) {
        try {
          await News.updateOne({ _id: out._id }, { $set: localized.dbSet }).catch(() => null);
        } catch (_) {}
      }

      if (localized && localized.out && localized.resolvedLang === desired && localized.translationPending === false) {
        out = withCoverImageUrl(localized.out);
        out.requestedLang = desired;
        out.resolvedLang = desired;
        out.isTranslated = true;
        out.summary = out.description || out.summary || '';
      } else {
        out.requestedLang = desired;
      }
    } else {
      out.requestedLang = desired;
    }

    try { delete out.translations; } catch (_) {}
    try { delete out.translationStatus; } catch (_) {}
    try { delete out.translationError; } catch (_) {}
    try { delete out.translationNextRetryAt; } catch (_) {}
    await _attachLinkedSponsoredFeature(out);
    attachLocalizationFields(out, desired);
    const canonicalSlug = await resolveCanonicalArticleSlug(out, out.resolvedLang || desired, {
      publicCopy: !siblingForRequestedLang && docSource === 'publicArticle', resolvedAlias: rawFromUrl || decodedParam, parentDocs,
    });
    _attachPublicRouteData(out, desired, { fallbackEnabled, realTranslations, canonicalSlug });
    return res.status(200).json(attachMobileResponseFields(out, { includeBody: true }));
  } catch (e) {
    return publicNewsReadError(res, e);
  }
}

function serializePublicNewsGroup(groupDocs, requestedLang, { strictLocale = false } = {}) {
  const picked = _pickBestLocalizedGroupedNewsDoc(groupDocs, requestedLang, { strictLocale });
  if (!picked) return null;
  const out = withCoverImageUrl(picked.doc);
  attachLocalizationFields(out, requestedLang);
  _attachPublicRouteData(out, requestedLang, { fallbackEnabled: !strictLocale });
  for (const field of ['translations', 'translationStatus', 'translationError', 'translationNextRetryAt']) delete out[field];
  return attachMobileResponseFields(out);
}

module.exports = {
  PUBLIC_FEED_SELECT,
  serializePublicNewsGroup,
  resolveGroupedPublicNewsItems: _resolveGroupedCategoryNewsItems,
  resolvePublicNewsListRequest,
  listPublicBreakingNews,
  listPublicNews,
  listPublicNewsTranslations,
  getPublicNewsByTranslationKey,
  getPublicNewsBySlugOrId,
  getPublicNewsBySlug,
  translatePublicNews,
};
