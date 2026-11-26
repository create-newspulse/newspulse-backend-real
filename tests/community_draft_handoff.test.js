require('./helpers/publicNewsIsolation');
const test = require('node:test');
const assert = require('node:assert/strict');
const News = require('../models/News');
const { draftInput, createDraftArticleFromSubmission: handoff } = require('../services/communityDraftFromSubmission');
const { installEditorialFixture, seedGroup } = require('./helpers/editorialLifecycleFixture');
const { installCommunityHandoff } = require('./helpers/communityHandoffFixture');

const subId = '507f1f77bcf86cd799439001';
const other = '507f1f77bcf86cd7994390ff';
const story = () => ({ _id: subId, headline: 'Original', body: 'Submitted text', category: 'national', status: 'SUBMITTED', reporterProfileId: other });
const req = { _authUserDoc: { _id: other }, admin: { email: 'editor@example.invalid' } };

test('draft uses only stored declared language, desk metadata and authenticated creator', () => {
  for (const [declared, expected] of [[undefined, 'en'], ['Hindi', 'hi'], ['gu-IN', 'gu']]) {
    const source = story();
    source.originalLanguage = declared;
    source.track = 'student-voices';
    const doc = draftInput(source, { ...req, body: { createdByUserId: subId, language: 'en', status: 'published' } });
    assert.ok([doc.lang, doc.language, doc.originalLang, doc.sourceLanguage].every(lang => lang === expected));
    assert.ok(doc.translationKey && doc.translationKey === doc.translationGroupId);
    assert.equal(String(doc.sourceArticleId), String(doc._id));
    assert.equal(String(doc.communityReportId), subId);
    assert.equal(doc.status, 'draft');
    assert.equal(doc.createdByUserId, other);
    assert.equal(doc.source, 'youth-pulse');
    assert.ok(doc.tags.includes('track:student-voices'));
    assert.equal(doc.youthPulseSubmissionId, undefined);
  }
  for (const patch of [{ originalLanguage: 'unsupported' }, { originalLanguage: 'Hindi', language: 'gu' }]) {
    assert.throws(() => draftInput({ ...story(), ...patch }, req), { statusCode: 409 });
  }
});

test('failed insert rolls the decision back; retry, alternate approvals and handoff run effects only once', async t => {
  const state = installEditorialFixture(t);
  const effects = installCommunityHandoff(t, state, story());
  const save = News.prototype.save;
  t.mock.method(News.prototype, 'save', async () => { throw new Error('Synthetic insert failure'); });
  await assert.rejects(handoff(subId, { req }), /Synthetic insert failure/);
  assert.equal(state.rows.CommunitySubmission[0].status, 'SUBMITTED');
  assert.equal(state.rows.CommunitySubmission[0].linkedArticleId, undefined);
  assert.equal(state.rows.News.length, 0);
  assert.equal(effects.directory.mock.callCount(), 0);
  News.prototype.save = save;

  const base = '/api/admin/community-reporter/submissions/' + subId;
  const first = await state.request('patch', `/api/admin/community/submissions/${subId}/status`, { status: 'APPROVED' });
  assert.equal(first.status, 200, first.text);
  assert.equal(first.body.created, true);
  assert.equal(first.body.articleId, String(state.rows.News[0]._id));
  const cms = state.rows.News[0];
  Object.assign(cms, { status: 'published', slug: 'published-story', title: 'Human title', content: 'Human body',
    publishedAt: new Date('2025-01-03'), updatedAt: new Date('2025-01-07'), humanEdited: true, translatedByProvider: 'manual' });
  const before = JSON.stringify(cms);
  for (const [method, suffix, body] of [
    ['patch', '/status', { status: 'approved' }], ['post', '/decision', { action: 'approve' }],
    ['post', '/approve', {}], ['post', '/publish-handoff', {}],
  ]) {
    const repeat = await state.request(method, base + suffix, body);
    assert.equal(repeat.status, 200, repeat.text);
    assert.equal(repeat.body.articleId, first.body.articleId);
    assert.equal(repeat.body.created, false);
  }
  for (const [method, suffix, body] of [['patch', '/status', { status: 'PUBLISHED' }], ['post', '/decision', { action: 'publish' }]]) {
    const response = await state.request(method, base + suffix, body);
    assert.equal(response.status, 409);
    assert.equal(response.body.code, 'USE_CANONICAL_PUBLISHER');
  }
  assert.equal(state.rows.CommunitySubmission[0].status, 'APPROVED');
  assert.equal(state.rows.News.length, 1);
  assert.equal(JSON.stringify(cms), before);
  assert.equal(effects.directory.mock.callCount(), 1);
  assert.equal(effects.network.mock.callCount(), 1);
  assert.equal(effects.stats.mock.callCount(), 1);
});

test('recover a unique reverse source with proven translations or a legacy public-copy ID without writing editions', async t => {
  const state = installEditorialFixture(t);
  const { ids } = seedGroup(state);
  const source = { ...story(), status: 'PUBLISHED', publishedAt: new Date('2025-01-01') };
  installCommunityHandoff(t, state, source);
  for (const row of state.rows.News) {
    Object.assign(row, { source: 'community', communityReportId: subId.toUpperCase(), humanEdited: true });
  }
  // Legacy copies may point to a translated CMS edition. Only the verified
  // root is handed to the editor; preserve the independent public Article ID.
  const before = JSON.stringify([state.rows.News, state.rows.Article]);
  for (const legacy of [undefined, ids[0], state.rows.Article[1]._id]) {
    delete source.linkedArticleId;
    source.articleId = legacy;
    const result = await handoff(subId, { req, requireApproved: true });
    assert.equal(String(result.article._id), ids[0]);
    assert.equal(String(result.submission.linkedArticleId), ids[0]);
    assert.equal(result.submission.articleId, legacy);
    assert.equal(result.submission.status, 'PUBLISHED');
    assert.equal(result.created, false);
    assert.equal(result.statusChanged, false);
  }
  assert.equal(JSON.stringify([state.rows.News, state.rows.Article]), before);
  assert.equal(News.prototype.save.mock.callCount(), 0);
});

test('ambiguous, stale and cross-kind historical claims fail closed without updating either side', async t => {
  const state = installEditorialFixture(t);
  const source = story();
  installCommunityHandoff(t, state, source);
  seedGroup(state);
  Object.assign(state.rows.News[0], { source: 'community', communityReportId: subId });
  const rootId = state.rows.News[0]._id;
  source.linkedArticleId = rootId;
  const baseline = structuredClone(state.rows);
  const cases = {
    'invalid legacy BSON': (sub) => { sub.linkedArticleId = { invalid: true }; },
    'stale articleId beside valid linkedArticleId': (sub) => { sub.articleId = other; },
    'foreign reverse owner': (_sub, root) => { root.communityReportId = other; },
    'two independent roots': (_sub, root) => state.rows.News.push({ ...root, _id: other, sourceArticleId: other }),
    'translation as source': (sub) => { sub.linkedArticleId = state.rows.News[1]._id; },
    'source deleted': (_sub, root) => { root.deletedAt = new Date(); },
    'sub trashed': sub => { sub.isDeleted = true; },
    'sub withdrawn': sub => { sub.status = 'WITHDRAWN'; },
    'untyped reverse only': (sub, root) => { delete sub.linkedArticleId; delete root.source; },
    'foreign forward owner': () => state.rows.CommunitySubmission.push({ _id: other, articleId: state.rows.Article[1]._id }),
    'conflicting youth kind': (_sub, root) => { root.youthPulseSubmissionId = subId; },
    'malformed community kind': (_sub, root) => { root.source = ['community']; },
    'foreign Youth forward claim': () => state.rows.YouthPulseSubmission.push({ _id: other, linkedDraftId: rootId }),
    'conflicting copy group': () => { state.rows.Article[1].sourceNewsId = other; },
    'conflicting News group key found only on children': (_sub, root) => {
      delete root.translationKey; delete root.translationGroupId;
      state.rows.News.push({ ...state.rows.News[1], _id: other, sourceArticleId: other });
    },
    'malformed child source pointer': () => {
      const child = state.rows.News[1];
      delete child.translationGroupId; delete child.translationKey;
      child.sourceArticleId = [rootId];
    },
    'stale copy': sub => { sub.articleId = state.rows.Article[0]._id; state.rows.Article[0].status = 'deleted'; },
    'ambiguous ID in both collections': sub => { sub.articleId = rootId; state.rows.Article[0]._id = rootId; },
    'conflicting slug': sub => { sub.articleSlug = 'foreign-slug'; },
    'duplicate legacy URL': sub => { sub.articleSlug = 'story-en'; state.rows.News.push({ _id: other, slug: 'story-en' }); },
    'unproven historical translation': (_sub, root) => {
      delete root.sourceArticleId;
      root.translationMeta = { targetLanguage: 'en' };
      state.rows.News.splice(1);
      state.rows.Article = [];
    },
  };
  for (const [label, patch] of Object.entries(cases)) {
    state.rows = structuredClone(baseline);
    patch(state.rows.CommunitySubmission[0], state.rows.News[0]);
    const before = JSON.stringify(state.rows);
    await assert.rejects(handoff(subId, { req }), { statusCode: 409 }, label);
    assert.equal(JSON.stringify(state.rows), before, label);
  }
  assert.equal(News.prototype.save.mock.callCount(), 0);
});
