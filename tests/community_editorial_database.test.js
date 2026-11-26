const test = require('node:test');
const assert = require('node:assert/strict');
const { openEditorialFixture } = require('./helpers/communityEditorialDb');

test('Community editorial workflow on an owned disposable replica', { skip: !process.env.NP5B_FIXTURE_URI }, async t => {
  const f = await openEditorialFixture(t);
  const { News, Article, Story, admin, portal, check, contact } = f;
  const sid = await f.submit();
  const desk = '/api/admin/community/my-stories';
  const src = async id => News.findById(id).select('+createdByUserId').lean();
  const stored = async () => JSON.stringify(await Promise.all([
    News.collection.find({}).sort({ _id: 1 }).toArray(), Article.collection.find({}).sort({ _id: 1 }).toArray(),
  ]));
  const published = async n => {
    assert.equal((await f.stats()).summary.published, n, 'reporter: distinct verified publications');
    const page = await check('get', `${desk}?publicationStatus=published&limit=1`);
    assert.equal(page.total, n, 'Story Desk total before pagination');
    const stats = await check('get', '/api/admin/community-reporter/contacts');
    const row = stats.items.find(d => String(d.id || d._id) === String(contact._id));
    assert.ok(row, 'directory includes the fixture contact');
    assert.equal(row.publishedStories, n, 'directory reads current public evidence, not a cached decision');
  };
  // check() verifies status even on paths where a successful response has no body.
  let articleId, urls, emittedUrls;
  await t.test('receipt alone does not publish or create a CMS article', async () => {
    assert.equal(await News.countDocuments({}), 0);
    assert.equal(await Article.countDocuments({}), 0);
    assert.equal((await f.stats()).summary.published, 0);
  });
  await t.test('queue approval creates one source; no public copy; repeated approval returns its ID', async () => {
    articleId = (await f.approve(sid, 'editor')).articleId;
    assert.ok(articleId);
    const a = await src(articleId);
    assert.deepEqual([String(a.communityReportId), String(a.sourceArticleId), a.sourceLanguage, a.status], [sid, String(a._id), 'en', 'draft']);
    assert.ok(a.translationGroupId && a.translationGroupId === a.translationKey && a.createdByUserId);
    const before = await stored();
    assert.equal((await f.approve(sid)).articleId, articleId);
    assert.equal((await f.handoff(sid)).articleId, articleId);
    assert.equal(await stored(), before);
    const s = (await f.stats()).summary;
    assert.equal(s.approved, 1); assert.equal(s.published, 0);
    const dto = (await check('get', `${portal}/submissions/${sid}`, 200, 'owner')).item;
    assert.equal(dto.publicationStatus, 'draft'); assert.equal(dto.publicUrl, null);
    const notLive = await check('get', `${portal}/submissions?publicationStatus=not_published`, 200, 'owner');
    assert.ok(notLive.items.some(item => item.id === sid));
    await published(0);
  });
  await t.test('ordinary authorized PUT saves the human edit; concurrent retries never touch CMS bytes', async () => {
    const edit = { title: 'Edited synthetic title', content: '<p>Staff-edited synthetic body</p>',
      description: 'Edited synthetic summary', category: 'business', slug: 'edited-synthetic-title',
      coverImage: { url: '/uploads/synthetic-cover.jpg', alt: 'Fixture cover' } };
    await check('put', `/api/articles/${articleId}`, 200, 'founder', edit);
    const s = await src(articleId);
    assert.deepEqual([s.title, s.content, s.description, s.category, s.coverImage.url],
      [edit.title, edit.content, edit.description, edit.category, edit.coverImage.url]);
    const before = await stored();
    const responses = await Promise.all([f.approve(sid), f.handoff(sid),
      check('post', `${admin}/${sid}/decision`, 200, 'editor', { decision: 'approve' }),
      check('patch', `/api/admin/community/submissions/${sid}/status`, 200, 'founder', { status: 'APPROVED' })]);
    assert.ok(responses.every(r => r.ok || r.success)); assert.equal(await stored(), before);
    assert.equal(await News.countDocuments({ communityReportId: sid }), 1);
  });
  await t.test('queue grant is not publish authority; canonical Founder publish creates three public editions', async () => {
    await check('post', `/api/articles/${articleId}/publish`, 403, 'editor');
    assert.equal(await Article.countDocuments({ status: 'published' }), 0);
    await check('post', `/api/articles/${articleId}/publish`, 200);
    const copies = await f.editions(); assert.deepEqual(copies.map(c => c.language), ['en', 'gu', 'hi']);
    assert.ok(copies.every(c => String(c.sourceArticleId) === articleId && c.publishedAt && c.sourceNewsId));
    urls = copies.map(f.url); assert.deepEqual(await f.codes(urls), [200, 200, 200]);
    const facts = await f.load('services/communityStoryPublication').resolveCommunityStoryPublications([await Story.findById(sid).lean()]);
    emittedUrls = facts.get(sid).editions.map(e => e.publicUrl);
    assert.equal(new Set(emittedUrls).size, 3); assert.deepEqual(await f.codes(emittedUrls), [200, 200, 200]);
    const dto = (await check('get', `${portal}/submissions/${sid}`, 200, 'owner')).item;
    assert.ok(emittedUrls.includes(dto.publicUrl)); assert.equal(dto.isPublished, true);
    await published(1);
  });
  await t.test('published reapproval preserves all CMS/public IDs, URLs, dates, editorial content and translation bytes', async () => {
    const before = await stored(); const a = await src(articleId); assert.equal(a.status, 'published'); assert.ok(a.publishedAt);
    await f.approve(sid); await f.handoff(sid);
    assert.equal(await stored(), before);
    assert.deepEqual(await f.codes(urls), [200, 200, 200]); assert.deepEqual(await f.codes(emittedUrls), [200, 200, 200]);
    await published(1);
  });
  await t.test('Founder unpublish, schedule and article soft-delete remove publications and all live links', async () => {
    await check('post', `/api/articles/${articleId}/unpublish`, 200, 'founder', { toStatus: 'draft' });
    assert.deepEqual(await f.codes(urls), [404, 404, 404]);
    await published(0);
    let dto = (await check('get', `${portal}/submissions/${sid}`, 200, 'owner')).item;
    assert.equal(dto.publicationStatus, 'unpublished'); assert.equal(dto.publicUrl, null);
    await check('post', `/api/articles/${articleId}/schedule`, 200, 'founder', { publishAt: new Date(Date.now() + 3_600_000).toISOString() });
    dto = (await check('get', `${portal}/submissions/${sid}`, 200, 'owner')).item;
    assert.equal(dto.publicationStatus, 'scheduled'); assert.equal(dto.publicUrl, null); await published(0);
    await check('post', `/api/articles/${articleId}/publish`, 200);
    await published(1);
    await check('delete', `/api/articles/${articleId}`, 200);
    assert.deepEqual(await f.codes(urls), [404, 404, 404]); await published(0);
    dto = (await check('get', `${portal}/submissions/${sid}`, 200, 'owner')).item;
    assert.equal(dto.publicationStatus, 'deleted'); assert.equal(dto.publicUrl, null);
    await check('post', `${admin}/${sid}/approve`, 409);
    assert.equal(await News.countDocuments({ communityReportId: sid }), 1);
  });
  await t.test('simultaneous first decisions across three approval aliases have the same source', async () => {
    const id = await f.submit('Separate concurrency fixture');
    await Promise.all([f.approve(id, 'editor'), f.approve(id),
      check('post', `${admin}/${id}/decision`, 200, 'editor', { decision: 'approve' }),
      check('patch', `${admin}/${id}/status`, 200, 'founder', { status: 'APPROVED' })]);
    const row = await Story.findById(id);
    assert.equal(await News.countDocuments({ communityReportId: id }), 1);
    assert.equal(String((await News.findOne({ communityReportId: id }))._id), String(row.linkedArticleId));
  });
  await t.test('an interrupted transaction rolls back both writes; retry succeeds; reciprocal orphan can be relinked without a CMS save', async inner => {
    const id = await f.submit('Separate interruption fixture');
    const save = inner.mock.method(News.prototype, 'save', async function interrupted() { throw Error('injected storage interruption'); });
    try {
      await check('post', `${admin}/${id}/approve`, 500);
      const s = await Story.findById(id).lean();
      assert.notEqual(s.status, 'APPROVED'); assert.ok(!s.linkedArticleId);
      assert.equal(await News.countDocuments({ communityReportId: id }), 0);
    } finally { save.mock.restore(); }
    const first = await f.approve(id);
    const doc = await Story.findById(id);
    await Story.collection.updateOne({ _id: doc._id }, { $unset: { linkedArticleId: 1, articleId: 1 } });
    const saved = await stored();
    assert.equal((await f.handoff(id)).articleId, first.articleId);
    assert.equal(await stored(), saved); assert.equal(String((await Story.findById(id)).linkedArticleId), first.articleId);
  });
  await t.test('conflicting forward or duplicate reverse ownership returns 409 without changing either story', async () => {
    const id = await f.submit('Separate conflicting link fixture');
    const a = await f.approve(id), second = await f.submit('Second synthetic link fixture');
    const doc = await Story.findById(second);
    await Story.collection.updateOne({ _id: doc._id }, { $set: { linkedArticleId: a.articleId } });
    const before = await stored(); await check('post', `${admin}/${second}/approve`, 409);
    await check('post', `${admin}/${id}/approve`, 409);
    assert.equal(await stored(), before); assert.notEqual((await Story.findById(second)).status, 'APPROVED');
    await Story.collection.updateOne({ _id: doc._id }, { $unset: { linkedArticleId: 1 } });
    const srcDoc = await src(a.articleId); const clone = { ...srcDoc }; delete clone._id;
    await News.collection.insertOne(clone);
    const duplicated = await stored(); await check('post', `${admin}/${id}/approve`, 409); assert.equal(await stored(), duplicated);
  });
  await t.test('legacy ambiguous source identity remains 409 in canonical CMS; no automatic repair', async () => {
    const id = await f.submit('Separate legacy identity fixture'); const first = await f.approve(id);
    const source = await src(first.articleId);
    await News.collection.updateOne({ _id: source._id }, { $set: { slug: 'legacy-identity-fixture' },
      $unset: { sourceArticleId: 1, sourceLanguage: 1, translationKey: 1, translationGroupId: 1 } });
    const old = await stored(); await check('post', `/api/articles/${first.articleId}/publish`, 409);
    assert.equal(await stored(), old);
  });
  await t.test('reject, submission trash and restore are distinct; none creates or publishes content', async () => {
    const id = await f.submit('Separate rejection fixture'); const before = await stored();
    const rejectedCount = (await f.stats()).summary.rejected;
    await check('post', `${admin}/${id}/reject`, 200, 'editor', { reason: 'Synthetic editorial decision' });
    const rejected = await Story.findById(id).lean(); assert.equal(rejected.status, 'REJECTED'); assert.notEqual(rejected.isDeleted, true);
    assert.equal((await f.stats()).summary.rejected, rejectedCount + 1);
    await check('post', `${admin}/${id}/trash`, 200); assert.equal((await Story.findById(id)).isDeleted, true);
    assert.equal((await f.stats()).summary.rejected, rejectedCount);
    await check('post', `${admin}/${id}/approve`, 409);
    await check('post', `${admin}/${id}/restore`, 200); assert.notEqual((await Story.findById(id)).isDeleted, true);
    assert.equal((await f.stats()).summary.rejected, rejectedCount + 1);
    assert.equal(await stored(), before);
  });
  await t.test('declared Hindi and Gujarati sources retain their native identity through intake, ordinary Save and publication', async () => {
    const form = { action: 'draft', category: 'regional', headline: 'Source-language fixture' };
    await check('post', `${portal}/submissions`, 400, 'owner', { ...form, originalLanguage: 'unsupported' });
    for (const [lang, title, n] of [['hi', '\u0938\u092e\u093e\u091a\u093e\u0930', 51], ['gu', '\u0ab8\u0aae\u0abe\u0a9a\u0abe\u0ab0', 52]]) {
      const headline = `${title} ${n}`;
      const draft = (await check('post', `${portal}/submissions`, 201, 'owner', {
        ...form, ...(lang === 'hi' ? { originalLanguage: 'HI' } : {}), preferredLanguages: ['en'],
        headline, story: `${headline}.`,
      }, { 'Idempotency-Key': require('node:crypto').randomUUID() })).item;
      assert.equal(draft.originalLanguage, lang === 'hi' ? 'hi' : null);
      const submitted = (await check('patch', `${portal}/submissions/${draft.id}`, 200, 'owner', {
        action: 'submit', generalEthicsAccepted: true, story: `${headline}. ${headline}.`, originalLanguage: lang,
      })).item;
      assert.equal(submitted.originalLanguage, lang);
      const { articleId: source } = await f.approve(draft.id);
      const news = await src(source);
      assert.deepEqual([news.originalLang, news.sourceLanguage, String(news.sourceArticleId)], [lang, lang, source]);
      await check('put', `/api/articles/${source}`, 200, 'founder', { slug: `${title}-${n}` });
      await check('post', `/api/articles/${source}/publish`, 200);
      const owner = (await check('get', `${portal}/submissions/${draft.id}`, 200, 'owner')).item;
      assert.equal(owner.reviewStatus, 'APPROVED'); assert.equal(owner.publicationStatus, 'published');
      assert.deepEqual(owner.editions.map(edition => edition.language).sort(), ['en', 'gu', 'hi']);
      assert.deepEqual(await f.codes(owner.editions.map(edition => edition.publicUrl)), [200, 200, 200]);
    }
  });
  await t.test('Admin directory lookup uses live evidence for an assigned legacy contact without email', async () => {
    const Contact = f.load('models/ReporterContact');
    const { insertedId } = await Contact.collection.insertOne({
      fullName: 'Synthetic legacy directory contact', stats: { publishedStories: 9 },
    });
    const id = await f.submit('Assigned legacy directory fixture');
    const { articleId: source } = await f.approve(id);
    const row = await Story.findById(id);
    await Story.collection.updateOne({ _id: row._id }, { $set: { reporterId: insertedId } });
    const lookup = async () => (await check('get', `/api/admin/community/reporter-directory/lookup?identifier=${insertedId}`)).stats;
    const draft = await lookup();
    assert.deepEqual([draft.totalStories, draft.approvedStories, draft.publishedStories], [1, 1, 0]);
    await check('put', `/api/articles/${source}`, 200, 'founder', { slug: 'assigned-legacy-directory-fixture' });
    await check('post', `/api/articles/${source}/publish`, 200);
    assert.equal((await lookup()).publishedStories, 1);
    await check('post', `/api/articles/${source}/unpublish`, 200, 'founder', { toStatus: 'draft' });
    assert.equal((await lookup()).publishedStories, 0);
  });
});
