const test = require('node:test');
const assert = require('node:assert/strict');
const { installEditorialFixture } = require('./helpers/editorialLifecycleFixture');
const Contributor = require('../models/Contributor');

// Use the same filtered and projected in-memory rows for both the ID lookup
// and canonical-alias verification. No source link is different from a missing parent.
function publicCopy(context, fields = {}) {
  const state = installEditorialFixture(context);
  const doc = {
    _id: '507f1f77bcf86cd799439097', status: 'published', publishedAt: new Date('2020-01-01'),
    slug: 'pa3', slugs: { en: 'pa3', hi: 'pa3-hi' }, language: 'en', originalLang: 'en',
    title: 'Hello C', summary: 'SummaryC', content: '<p>BodyC</p>',
    translations: {}, translationStatus: {}, ...fields,
  };
  state.rows.Article.push(doc);
  const get = query => state.request('get', `/api/public/news/${doc._id}?${query}`, undefined, null);
  return { state, doc, get };
}

test('PublicArticle fallback projection preserves canonical Pulse Series and contributor metadata', async context => {
  const contributorId = '507f1f77bcf86cd799439096';
  context.mock.method(Contributor, 'findById', () => ({ lean: async () => null }));
  const pulseDialogue = { contributorId, series: 'Display label', seriesSlug: 'canonical-series',
    dialogueFormat: 'essay', bylineSnapshot: { name: 'Writer' }, editorNote: 'Existing note' };
  const { get } = publicCopy(context, {
    category: 'pulse-dialogue', slug: 'pulse-fallback', slugs: { en: 'pulse-fallback' }, pulseDialogue,
  });
  const response = await get('lang=en');
  assert.equal(response.status, 200);
  assert.equal(response.body.pulseDialogue.series, 'Display label');
  assert.equal(response.body.pulseDialogue.seriesSlug, 'canonical-series');
  assert.equal(response.body.pulseDialogue.contributorId, contributorId);
  assert.deepEqual(response.body.pulseDialogue.bylineSnapshot, pulseDialogue.bylineSnapshot);
  assert.equal(response.body.pulseDialogue.editorNote, 'Existing note');
  assert.equal(response.body.pulseDialogue.profileAvailable, false);
});

test('GET /api/public/news/:slugOrId resolves PublicArticle _id when News is missing', async context => {
  const { get } = publicCopy(context, {
    _id: '507f1f77bcf86cd799439099', slug: 'pa1', slugs: { en: 'pa1', gu: 'pa1-gu' },
    title: 'Hello', summary: 'SummaryA', content: 'BodyA',
    translations: { gu: { title: 'હેલ્લો', summary: 'સાર', content: 'દેહ',
      generatedAt: new Date('2020-01-02').toISOString(), provider: 'google' } },
    translationStatus: { gu: 'ready' },
  });
  const res = await get('lang=gu');
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.title, 'હેલ્લો');
  assert.equal(res.body.description, 'સાર');
  assert.equal(res.body.content, 'દેહ');
  assert.equal(res.body.requestedLang, 'gu');
  assert.equal(res.body.resolvedLang, 'gu');
  assert.equal(res.body.isTranslated, true);
  assert.equal(res.body.canonicalDetailUrl, '/gu/news/pa1-gu');
});

test('GET /api/public/news/:slugOrId returns 404 for PublicArticle when requested locale is not published and fallback is disabled', async context => {
  const { get } = publicCopy(context, { _id: '507f1f77bcf86cd799439098', slug: 'pa2', slugs: { en: 'pa2' } });
  const res = await get('lang=hi');
  assert.equal(res.statusCode, 404);
  assert.equal(res.body.requestedLang, 'hi');
  assert.deepEqual(res.body.publishedLocales, ['en']);
  assert.equal(res.body.translationAvailability.requestedLocalePublished, false);
  assert.equal(Object.hasOwn(res.body, 'content'), false);
});

test('GET /api/public/news/:slugOrId allows PublicArticle base fallback when explicitly enabled', async context => {
  const { get } = publicCopy(context);
  const res = await get('lang=hi&fallback=true');
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.title, 'Hello C');
  assert.equal(res.body.description, 'SummaryC');
  assert.equal(res.body.resolvedLang, 'en');
  assert.equal(res.body.translationAvailability.requestedLocalePublished, false);
  assert.equal(res.body.canonicalDetailUrl, '/news/pa3');
});

for (const [label, fields] of [
  ['an absent publication status', { status: undefined }],
  ['a missing explicit parent', { sourceNewsId: '507f1f77bcf86cd799439096' }],
]) {
  test(`public-copy fallback with ${label} is withheld even when language fallback is enabled`, async context => {
    const { get } = publicCopy(context, fields);
    const res = await get('lang=hi&fallback=true');
    assert.equal(res.status, 404);
    for (const key of ['title', 'content', 'pulseDialogue', 'canonicalDetailUrl']) assert.equal(Object.hasOwn(res.body, key), false);
  });
}

test('ambiguous public-only canonical aliases retain the specific ID URL on base fallback', async context => {
  const { state, doc, get } = publicCopy(context);
  state.rows.Article.push({ ...structuredClone(doc), _id: '507f1f77bcf86cd799439099' });
  const res = await get('lang=hi&fallback=true');
  assert.equal(res.status, 200);
  assert.equal(res.body.canonicalDetailUrl, `/news/${doc._id}`);
  assert.equal(res.body.resolvedLang, 'en');
});
