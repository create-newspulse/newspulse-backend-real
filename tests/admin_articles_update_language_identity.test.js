require('./helpers/publicNewsIsolation');
const test = require('node:test');
const assert = require('node:assert/strict');
const request = require('supertest');

process.env.NODE_ENV = 'test';
process.env.JWT_SECRET = process.env.JWT_SECRET || 'local-test-jwt-key';

const app = require('../server');
const News = require('../models/News');
const PublicArticle = require('../models/Article');
const Contributor = require('../models/Contributor');
const { installEditorialFixture } = require('./helpers/editorialLifecycleFixture');

let fixture;
function makeFounderToken() {
  return fixture.token('founder');
}

function queryResult(value) {
  return {
    select() { return this; },
    lean: async () => value,
    then(resolve, reject) { return Promise.resolve(value).then(resolve, reject); },
    catch(reject) { return Promise.resolve(value).catch(reject); },
  };
}

function makeArticle(overrides = {}) {
  const id = overrides._id || '507f1f77bcf86cd799439a01';
  const groupKey = overrides.translationGroupId === undefined ? 'tg-update-language-1' : overrides.translationGroupId;
  return {
    _id: id,
    title: 'Existing title',
    description: 'Existing summary',
    content: '<p>Existing content</p>',
    category: 'national',
    status: 'draft',
    workflowStage: 'DRAFT',
    slug: 'existing-title',
    slugs: { en: 'existing-title', hi: 'existing-title-hi', gu: 'existing-title-gu' },
    tags: [],
    language: 'en',
    lang: 'en',
    originalLang: 'en',
    translationGroupId: groupKey,
    translationKey: groupKey,
    sourceArticleId: '507f1f77bcf86cd799439fff',
    syncVersion: 0,
    ...overrides,
  };
}

function installUpdateStubs(t, beforeDoc, options = {}) {
  const state = fixture = installEditorialFixture(t);
  state.rows.News.push(structuredClone(beforeDoc));
  if (options.duplicate) state.rows.News.push(makeArticle({
    ...options.duplicate, slug: `duplicate-${options.duplicate._id}`, slugs: {},
  }));
  const updates = [];
  const findOneQueries = [];
  const findOne = News.findOne;
  t.mock.method(News, 'findOne', (query, ...args) => {
    if (query?._id?.$ne && ['en', 'hi', 'gu'].some(lang => hasLanguageClause(query, lang))) {
      findOneQueries.push(query);
      const duplicate = options.duplicateForQuery?.(query);
      if (duplicate) return queryResult(duplicate);
    }
    return findOne(query, ...args);
  });
  for (const method of ['findByIdAndUpdate', 'findOneAndUpdate']) {
    const write = News[method];
    t.mock.method(News, method, (filter, op, writeOptions) => {
      updates.push({ id: String(method === 'findOneAndUpdate' ? filter._id : filter), op });
      return write(filter, op, writeOptions);
    });
  }
  t.mock.method(Contributor, 'findById', () => ({ lean: async () => ({
    _id: '507f1f77bcf86cd799439b01', status: 'active', canonicalName: 'Pulse Contributor',
  }) }));
  return { state, updates, findOneQueries };
}

function putArticle(id, body) {
  return request(app)
    .put(`/api/articles/${id}`)
    .set('Authorization', `Bearer ${makeFounderToken()}`)
    .send(body);
}

function restoreDraft(id, body = {}) {
  return request(app)
    .post(`/api/admin/drafts/${id}/restore`)
    .set('Authorization', `Bearer ${makeFounderToken()}`)
    .send(body);
}

function assertNoIdentityRewrite(updateOp) {
  assert.equal(Object.prototype.hasOwnProperty.call(updateOp.$set || {}, 'language'), false);
  assert.equal(Object.prototype.hasOwnProperty.call(updateOp.$set || {}, 'lang'), false);
  assert.equal(Object.prototype.hasOwnProperty.call(updateOp.$set || {}, 'originalLang'), false);
  assert.equal(Object.prototype.hasOwnProperty.call(updateOp.$set || {}, 'translationGroupId'), false);
  assert.equal(Object.prototype.hasOwnProperty.call(updateOp.$set || {}, 'translationKey'), false);
  assert.equal(Object.prototype.hasOwnProperty.call(updateOp.$set || {}, 'sourceArticleId'), false);
}

function hasLanguageClause(query, lang) {
  return JSON.stringify(query).includes(`"language":"${lang}"`)
    || JSON.stringify(query).includes(`"lang":"${lang}"`);
}

function excludesDeletedStatus(query) {
  return JSON.stringify(query).includes('"status":{"$ne":"deleted"}');
}

function assertSingleActiveSlotQuery(stubs, lang) {
  assert.equal(stubs.findOneQueries.length, 1);
  assert.equal(hasLanguageClause(stubs.findOneQueries[0], lang), true);
  assert.equal(excludesDeletedStatus(stubs.findOneQueries[0]), true);
}

function addCanonicalSource(state, child, lang) {
  state.rows.News.push(makeArticle({
    _id: child.sourceArticleId, sourceArticleId: child.sourceArticleId, sourceLanguage: lang,
    language: lang, lang, originalLang: lang, slug: 'canonical-source', slugs: { [lang]: 'canonical-source' },
    translationGroupId: child.translationGroupId, translationKey: child.translationKey,
  }));
}

function installDraftRestoreStubs(t, draftDoc, options = {}) {
  const stubs = installUpdateStubs(t, draftDoc, options);
  return {
    ...stubs,
    get doc() { return stubs.state.rows.News.find(doc => doc._id === draftDoc._id); },
  };
}

test('editing a published Regional child syncs content and media without changing publication identity', async (t) => {
  const { installEditorialFixture } = require('./helpers/editorialLifecycleFixture');
  const state = installEditorialFixture(t);
  const before = makeArticle({
    category: 'regional',
    status: 'published',
    publishedAt: new Date('2026-01-02T00:00:00.000Z'),
    createdAt: new Date('2026-01-01T00:00:00.000Z'),
    views: 31,
    sourceLanguage: 'gu',
    location: { state: 'Gujarat' },
    geo: { state: null, district: null, city: null },
  });
  state.rows.News.push(before);
  addCanonicalSource(state, before, 'gu');
  const copies = [];
  const syncCopy = PublicArticle.findOneAndUpdate;
  t.mock.method(PublicArticle, 'findOneAndUpdate', (filter, update, options) => {
    copies.push({ filter, update });
    return syncCopy(filter, update, options);
  });
  const res = await state.request('put', `/api/articles/${before._id}`, {
    title: 'Edited Regional title',
    content: '<p>Edited Regional body</p>',
    coverImage: { url: 'https://images.example/child-edited.jpg', publicId: 'child-edited', alt: 'Child image' },
    seo: { metaTitle: 'Edited Regional SEO' },
  });
  assert.equal(res.status, 200);
  assert.deepEqual(res.body.publicSync, { ok: true, failedArticleIds: [] });
  assert.equal(res.body.article._id, before._id);
  assert.equal(res.body.article.slug, before.slug);
  assert.equal(res.body.article.views, before.views);
  assert.equal(res.body.article.publishedAt, before.publishedAt.toISOString());
  assert.ok(copies.length > 0);
  const written = copies.find(entry => entry.update.$setOnInsert?.sourceNewsId === before._id);
  assert.ok(written);
  for (const field of ['sourceNewsId', 'sourceArticleId', 'publishedAt', 'status', 'slug', 'views']) {
    assert.equal(Object.hasOwn(written.update.$set, field), false, field);
  }
  const copy = state.rows.Article.find(row => row.sourceNewsId === before._id);
  assert.ok(copy);
  assert.equal(copy.sourceNewsId, before._id);
  assert.equal(copy.status, 'published');
  assert.deepEqual(copy.publishedAt, before.publishedAt);
  assert.equal(copy.title, 'Edited Regional title');
  assert.equal(copy.coverImage.publicId, 'child-edited');
  assert.equal(copy.seo.metaTitle, 'Edited Regional SEO');
  assert.equal(copy.geo.state, 'gujarat');
  assert.equal(copy.sourceArticleId, before.sourceArticleId);
  assert.equal(copy.translationKey, before.translationKey);
  const { _id: originalCopyId } = copy;
  const updated = await state.request('put', `/api/articles/${before._id}`, { summary: 'Second regional summary' });
  assert.equal(updated.status, 200);
  const liveCopies = state.rows.Article.filter(row => row.sourceNewsId === before._id);
  assert.equal(liveCopies.length, 1);
  assert.equal(liveCopies[0]._id, originalCopyId);
  assert.equal(liveCopies[0].summary, 'Second regional summary');
  assert.equal(liveCopies[0].slug, copy.slug);
  assert.deepEqual(liveCopies[0].publishedAt, before.publishedAt);
});

test('PUT existing EN article edit does not perform a false duplicate-language conflict', async (t) => {
  const id = '507f1f77bcf86cd799439a11';
  const stubs = installUpdateStubs(t, makeArticle({ _id: id, language: 'en', lang: 'en', originalLang: 'en' }));

  const res = await putArticle(id, { content: '<p>Edited English body</p>', language: 'en' });

  assert.equal(res.statusCode, 200);
  assertSingleActiveSlotQuery(stubs, 'en');
  assertNoIdentityRewrite(stubs.updates[0].op);
});

test('PUT existing HI article with missing language but lang=hi ignores stale default English payload', async (t) => {
  const id = '507f1f77bcf86cd799439a12';
  const stubs = installUpdateStubs(t, makeArticle({ _id: id, language: undefined, lang: 'hi', originalLang: 'hi' }));

  const res = await putArticle(id, { content: '<p>Edited Hindi body</p>', language: 'en' });

  assert.equal(res.statusCode, 200);
  assertSingleActiveSlotQuery(stubs, 'hi');
  assertNoIdentityRewrite(stubs.updates[0].op);
});

test('PUT existing GU article with missing language but lang=gu ignores stale default English payload', async (t) => {
  const id = '507f1f77bcf86cd799439a13';
  const stubs = installUpdateStubs(t, makeArticle({ _id: id, language: undefined, lang: 'gu', originalLang: 'gu' }));

  const res = await putArticle(id, { content: '<p>Edited Gujarati body</p>', language: 'en' });

  assert.equal(res.statusCode, 200);
  assertSingleActiveSlotQuery(stubs, 'gu');
  assertNoIdentityRewrite(stubs.updates[0].op);
});

test('PUT existing translated article can use originalLang fallback without false conflict', async (t) => {
  const id = '507f1f77bcf86cd799439a14';
  const stubs = installUpdateStubs(t, makeArticle({ _id: id, language: undefined, lang: undefined, originalLang: 'hi' }));

  const res = await putArticle(id, { content: '<p>Edited originalLang fallback body</p>', language: 'en' });

  assert.equal(res.statusCode, 200);
  assertSingleActiveSlotQuery(stubs, 'hi');
  assertNoIdentityRewrite(stubs.updates[0].op);
});

test('PUT existing HI article explicitly changed to EN returns genuine duplicate 409 when EN sibling exists', async (t) => {
  const id = '507f1f77bcf86cd799439a15';
  const stubs = installUpdateStubs(t, makeArticle({ _id: id, language: 'hi', lang: 'hi', originalLang: 'hi' }), {
    duplicateForQuery: (query) => (hasLanguageClause(query, 'en')
      ? { _id: '507f1f77bcf86cd799439a16', language: 'en', lang: 'en', translationGroupId: 'tg-update-language-1' }
      : null),
  });

  const res = await putArticle(id, { content: '<p>Edited body</p>', language: 'en' });

  assert.equal(res.statusCode, 409);
  assert.match(res.body.message, /translationGroupId and language/i);
  assert.equal(stubs.updates.length, 0);
});

test('PUT existing GU article explicitly changed to HI returns genuine duplicate 409 when HI sibling exists', async (t) => {
  const id = '507f1f77bcf86cd799439a17';
  const stubs = installUpdateStubs(t, makeArticle({ _id: id, language: 'gu', lang: 'gu', originalLang: 'gu' }), {
    duplicateForQuery: (query) => (hasLanguageClause(query, 'hi')
      ? { _id: '507f1f77bcf86cd799439a18', language: 'hi', lang: 'hi', translationGroupId: 'tg-update-language-1' }
      : null),
  });

  const res = await putArticle(id, { content: '<p>Edited body</p>', language: 'hi' });

  assert.equal(res.statusCode, 409);
  assert.match(res.body.message, /translationGroupId and language/i);
  assert.equal(stubs.updates.length, 0);
});

test('PUT published GU edit succeeds when only same-group GU duplicate is soft-deleted', async (t) => {
  const id = '507f1f77bcf86cd799439a22';
  const stubs = installUpdateStubs(t, makeArticle({ _id: id, language: 'gu', lang: 'gu', originalLang: 'gu', status: 'published' }), {
    duplicateForQuery: (query) => (hasLanguageClause(query, 'gu') && !excludesDeletedStatus(query)
      ? { _id: '507f1f77bcf86cd799439c22', language: 'gu', lang: 'gu', status: 'deleted', translationGroupId: 'tg-update-language-1' }
      : null),
  });

  const res = await putArticle(id, { content: '<p>Edited Gujarati published body</p>', language: 'gu' });

  assert.equal(res.statusCode, 200);
  assertSingleActiveSlotQuery(stubs, 'gu');
  assertNoIdentityRewrite(stubs.updates[0].op);
});

test('PUT published HI edit succeeds when only same-group HI duplicate is soft-deleted', async (t) => {
  const id = '507f1f77bcf86cd799439a23';
  const stubs = installUpdateStubs(t, makeArticle({ _id: id, language: 'hi', lang: 'hi', originalLang: 'hi', status: 'published' }), {
    duplicateForQuery: (query) => (hasLanguageClause(query, 'hi') && !excludesDeletedStatus(query)
      ? { _id: '507f1f77bcf86cd799439c23', language: 'hi', lang: 'hi', status: 'deleted', translationGroupId: 'tg-update-language-1' }
      : null),
  });

  const res = await putArticle(id, { content: '<p>Edited Hindi published body</p>', language: 'hi' });

  assert.equal(res.statusCode, 200);
  assertSingleActiveSlotQuery(stubs, 'hi');
  assertNoIdentityRewrite(stubs.updates[0].op);
});

test('PUT published EN edit succeeds when only same-group EN duplicate is soft-deleted', async (t) => {
  const id = '507f1f77bcf86cd799439a24';
  const stubs = installUpdateStubs(t, makeArticle({ _id: id, language: 'en', lang: 'en', originalLang: 'en', status: 'published' }), {
    duplicateForQuery: (query) => (hasLanguageClause(query, 'en') && !excludesDeletedStatus(query)
      ? { _id: '507f1f77bcf86cd799439c24', language: 'en', lang: 'en', status: 'deleted', translationGroupId: 'tg-update-language-1' }
      : null),
  });

  const res = await putArticle(id, { content: '<p>Edited English published body</p>', language: 'en' });

  assert.equal(res.statusCode, 200);
  assertSingleActiveSlotQuery(stubs, 'en');
  assertNoIdentityRewrite(stubs.updates[0].op);
});

test('PUT language change for a verified child checks the active language slot, excluding deleted records', async (t) => {
  const id = '507f1f77bcf86cd799439a25';
  const child = makeArticle({ _id: id, language: 'en', lang: 'en', originalLang: 'en', sourceLanguage: 'hi' });
  const stubs = installUpdateStubs(t, child, {
    duplicateForQuery: (query) => (hasLanguageClause(query, 'gu') && !excludesDeletedStatus(query)
      ? { _id: '507f1f77bcf86cd799439c25', language: 'gu', lang: 'gu', status: 'deleted', translationGroupId: 'tg-update-language-1' }
      : null),
  });
  addCanonicalSource(stubs.state, child, 'hi');
  const res = await putArticle(id, { content: '<p>Edited body</p>', language: 'gu' });

  assert.equal(res.statusCode, 200);
  assert.equal(stubs.findOneQueries.length, 1);
  assert.equal(excludesDeletedStatus(stubs.findOneQueries[0]), true);
  assert.equal(stubs.updates[0].op.$set.language, 'gu');
  assert.equal(stubs.updates[0].op.$set.lang, 'gu');
  assert.equal(stubs.state.rows.News.find(row => row._id === id).sourceArticleId, child.sourceArticleId);
});

test('an available active slot does not authorize relabeling a group with a persisted retired edition', async t => {
  const child = makeArticle({ sourceLanguage: 'hi' });
  const stubs = installUpdateStubs(t, child, {
    duplicate: { _id: '507f1f77bcf86cd799439c25', language: 'gu', lang: 'gu', originalLang: 'gu',
      sourceLanguage: 'hi', status: 'deleted', deletedAt: new Date('2024-01-01') },
  });
  addCanonicalSource(stubs.state, child, 'hi');
  const before = structuredClone(stubs.state.rows);
  const conflict = await putArticle(child._id, { content: '<p>Edited body</p>', language: 'gu' });
  assert.equal(conflict.statusCode, 409);
  assert.equal(conflict.body.code, 'TRANSLATION_SOURCE_IDENTITY_INVALID');
  assert.match(conflict.body.message, /historical edition group/i);
  assertSingleActiveSlotQuery(stubs, 'gu');
  assert.deepEqual(stubs.state.rows, before);
  assert.deepEqual(stubs.state.invalidations, []);
  const edit = await putArticle(child._id, { content: '<p>Edited body</p>' });
  assert.equal(edit.statusCode, 200);
  assert.equal(stubs.state.rows.News[0].language, 'en');
  assert.equal(stubs.state.rows.News[0].content, '<p>Edited body</p>');
  assert.deepEqual(stubs.state.rows.News[1], before.News[1]);
});

test('PUT published GU changed into existing active GU slot returns genuine 409', async (t) => {
  const id = '507f1f77bcf86cd799439a26';
  const stubs = installUpdateStubs(t, makeArticle({ _id: id, language: 'hi', lang: 'hi', originalLang: 'hi', status: 'published' }), {
    duplicateForQuery: (query) => (hasLanguageClause(query, 'gu')
      ? { _id: '507f1f77bcf86cd799439c26', language: 'gu', lang: 'gu', status: 'published', translationGroupId: 'tg-update-language-1' }
      : null),
  });

  const res = await putArticle(id, { content: '<p>Edited body</p>', language: 'gu' });

  assert.equal(res.statusCode, 409);
  assert.match(res.body.message, /translationGroupId and language/i);
  assert.equal(stubs.updates.length, 0);
});

test('PUT ordinary published GU edit returns 409 when active GU duplicate exists', async (t) => {
  const id = '507f1f77bcf86cd799439a2a';
  const stubs = installUpdateStubs(t, makeArticle({ _id: id, language: 'gu', lang: 'gu', originalLang: 'gu', status: 'published' }), {
    duplicateForQuery: (query) => (hasLanguageClause(query, 'gu')
      ? { _id: '507f1f77bcf86cd799439c2a', language: 'gu', lang: 'gu', status: 'draft', translationGroupId: 'tg-update-language-1' }
      : null),
  });

  const res = await putArticle(id, { content: '<p>Ordinary Gujarati edit</p>', language: 'gu' });

  assert.equal(res.statusCode, 409);
  assert.match(res.body.message, /translationGroupId and language/i);
  assert.equal(stubs.updates.length, 0);
});

test('PUT ordinary draft HI edit returns 409 when active HI duplicate exists', async (t) => {
  const id = '507f1f77bcf86cd799439a2b';
  const stubs = installUpdateStubs(t, makeArticle({ _id: id, language: 'hi', lang: 'hi', originalLang: 'hi', status: 'draft' }), {
    duplicateForQuery: (query) => (hasLanguageClause(query, 'hi')
      ? { _id: '507f1f77bcf86cd799439c2b', language: 'hi', lang: 'hi', status: 'published', translationGroupId: 'tg-update-language-1' }
      : null),
  });

  const res = await putArticle(id, { content: '<p>Ordinary Hindi edit</p>', language: 'hi' });

  assert.equal(res.statusCode, 409);
  assert.match(res.body.message, /translationGroupId and language/i);
  assert.equal(stubs.updates.length, 0);
});

test('PUT ordinary published EN edit returns 409 when active EN duplicate exists', async (t) => {
  const id = '507f1f77bcf86cd799439a2c';
  const stubs = installUpdateStubs(t, makeArticle({ _id: id, language: 'en', lang: 'en', originalLang: 'en', status: 'published' }), {
    duplicateForQuery: (query) => (hasLanguageClause(query, 'en')
      ? { _id: '507f1f77bcf86cd799439c2c', language: 'en', lang: 'en', status: 'draft', translationGroupId: 'tg-update-language-1' }
      : null),
  });

  const res = await putArticle(id, { content: '<p>Ordinary English edit</p>', language: 'en' });

  assert.equal(res.statusCode, 409);
  assert.match(res.body.message, /translationGroupId and language/i);
  assert.equal(stubs.updates.length, 0);
});

test('PUT draft HI changed into existing published HI slot returns genuine 409', async (t) => {
  const id = '507f1f77bcf86cd799439a27';
  const stubs = installUpdateStubs(t, makeArticle({ _id: id, language: 'en', lang: 'en', originalLang: 'en', status: 'draft' }), {
    duplicateForQuery: (query) => (hasLanguageClause(query, 'hi')
      ? { _id: '507f1f77bcf86cd799439c27', language: 'hi', lang: 'hi', status: 'published', translationGroupId: 'tg-update-language-1' }
      : null),
  });

  const res = await putArticle(id, { content: '<p>Edited body</p>', language: 'hi' });

  assert.equal(res.statusCode, 409);
  assert.match(res.body.message, /translationGroupId and language/i);
  assert.equal(stubs.updates.length, 0);
});

test('PUT restore of deleted GU returns 409 when active GU sibling already exists', async (t) => {
  const id = '507f1f77bcf86cd799439a28';
  const stubs = installUpdateStubs(t, makeArticle({ _id: id, language: 'gu', lang: 'gu', originalLang: 'gu', status: 'deleted' }), {
    duplicate: { _id: '507f1f77bcf86cd799439c28', language: 'gu', lang: 'gu', status: 'published', translationGroupId: 'tg-update-language-1' },
  });
  const before = structuredClone(stubs.state.rows);

  const res = await putArticle(id, { status: 'draft' });

  assert.equal(res.statusCode, 409);
  assert.match(res.body.message, /completely soft-deleted story/i);
  assert.equal(stubs.updates.length, 0);
  assert.deepEqual(stubs.state.rows, before);
  assert.deepEqual(stubs.state.invalidations, []);
});

test('PUT restore of deleted GU succeeds when no active GU sibling exists', async (t) => {
  const id = '507f1f77bcf86cd799439a29';
  const stubs = installUpdateStubs(t, makeArticle({ _id: id, language: 'gu', lang: 'gu', originalLang: 'gu', status: 'deleted' }));

  const res = await putArticle(id, { status: 'draft' });

  assert.equal(res.statusCode, 200);
  assert.equal(stubs.state.rows.News[0].language, 'gu');
  assert.equal(stubs.state.rows.News[0].status, 'draft');
  assert.equal(stubs.updates[0].op.$set.status, 'draft');
});

test('POST draft restore of deleted GU returns 409 when active GU sibling exists', async (t) => {
  const id = '507f1f77bcf86cd799439a2d';
  const stubs = installDraftRestoreStubs(t, makeArticle({ _id: id, language: 'gu', lang: 'gu', originalLang: 'gu', status: 'deleted' }), {
    duplicate: { _id: '507f1f77bcf86cd799439c2d', language: 'gu', lang: 'gu', status: 'published', translationGroupId: 'tg-update-language-1' },
  });
  const before = structuredClone(stubs.state.rows);

  const res = await restoreDraft(id);

  assert.equal(res.statusCode, 409);
  assert.match(res.body.message, /completely soft-deleted story/i);
  assert.equal(stubs.updates.length, 0);
  assert.deepEqual(stubs.state.rows, before);
  assert.deepEqual(stubs.state.invalidations, []);
});

test('POST draft restore rejects duplicate soft-deleted GU editions without partially restoring the group', async (t) => {
  const id = '507f1f77bcf86cd799439a2e';
  const stubs = installDraftRestoreStubs(t, makeArticle({ _id: id, language: 'gu', lang: 'gu', originalLang: 'gu', status: 'deleted', deletedAt: new Date() }), {
    duplicate: { _id: '507f1f77bcf86cd799439c2e', language: 'gu', lang: 'gu', status: 'deleted', translationGroupId: 'tg-update-language-1' },
  });
  const before = structuredClone(stubs.state.rows);

  const res = await restoreDraft(id);

  assert.equal(res.statusCode, 409);
  assert.match(res.body.message, /duplicate language records/i);
  assert.deepEqual(stubs.state.rows, before);
  assert.equal(stubs.updates.length, 0);
  assert.deepEqual(stubs.state.invalidations, []);
});

test('PUT duplicate validation query excludes the current article id', async (t) => {
  const id = '507f1f77bcf86cd799439a19';
  const child = makeArticle({ _id: id, language: 'en', lang: 'en', originalLang: 'en', sourceLanguage: 'gu' });
  const stubs = installUpdateStubs(t, child);
  addCanonicalSource(stubs.state, child, 'gu');

  const res = await putArticle(id, { content: '<p>Edited body</p>', language: 'hi' });

  assert.equal(res.statusCode, 200);
  assert.equal(stubs.findOneQueries.length, 1);
  assert.deepEqual(stubs.findOneQueries[0]._id, { $ne: id });
  assert.equal(stubs.state.rows.News.find(row => row._id === id).language, 'hi');
});

test('a language slot is not permission to change an edition with a missing canonical source', async t => {
  const child = makeArticle();
  const { state } = installUpdateStubs(t, child);
  const before = structuredClone(state.rows);
  const response = await putArticle(child._id, { language: 'hi' });
  assert.equal(response.status, 409);
  assert.equal(response.body.code, 'TRANSLATION_SOURCE_IDENTITY_INVALID');
  assert.deepEqual(state.rows, before);
  assert.deepEqual(state.invalidations, []);
});

test('PUT ordinary edit leaves translation identity fields unchanged', async (t) => {
  const id = '507f1f77bcf86cd799439a20';
  const stubs = installUpdateStubs(t, makeArticle({ _id: id, language: undefined, lang: 'hi', originalLang: 'hi', sourceArticleId: '507f1f77bcf86cd799439aaa' }));

  const res = await putArticle(id, { summary: 'Edited summary', language: 'en' });

  assert.equal(res.statusCode, 200);
  assertNoIdentityRewrite(stubs.updates[0].op);
});

test('PUT Pulse Dialogue ordinary edit does not trigger false language conflict', async (t) => {
  const id = '507f1f77bcf86cd799439a21';
  const contributorId = '507f1f77bcf86cd799439b01';
  const stubs = installUpdateStubs(t, makeArticle({
    _id: id,
    category: 'pulse-dialogue',
    language: undefined,
    lang: 'gu',
    originalLang: 'gu',
    pulseDialogue: { contributorId, dialogueFormat: 'essay', series: 'Original series' },
  }));

  const res = await putArticle(id, {
    content: '<p>Edited Pulse Dialogue body</p>',
    language: 'en',
    pulseDialogue: { contributorId, series: 'Updated series' },
  });

  assert.equal(res.statusCode, 200);
  assertSingleActiveSlotQuery(stubs, 'gu');
  assertNoIdentityRewrite(stubs.updates[0].op);
  assert.equal(stubs.updates[0].op.$set['pulseDialogue.series'], 'Updated series');
});