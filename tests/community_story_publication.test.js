'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { Types: { ObjectId } } = require('mongoose');
const News = require('../models/News');
const Article = require('../models/Article');
const Submission = require('../models/CommunitySubmission');
const Youth = require('../models/YouthPulseSubmission');
const { resolveCommunityStoryPublications } = require('../services/communityStoryPublication');

const oid = number => number.toString(16).padStart(24, '0');
function story(number) {
  const submission = { _id: oid(number), status: 'APPROVED', linkedArticleId: oid(number + 1000) };
  const root = { _id: submission.linkedArticleId, communityReportId: submission._id,
    source: 'community', language: 'en', originalLang: 'en', status: 'published',
    sourceArticleId: submission.linkedArticleId, translationKey: `group-${number}` };
  const copy = { _id: oid(number + 2000), sourceNewsId: root._id, sourceArticleId: root._id,
    language: 'en', translationKey: root.translationKey, status: 'published' };
  return { submission, root, copy };
}
function translated(root, language, n) {
  const edition = { _id: oid(n), sourceArticleId: root._id, translationKey: root.translationKey,
    language, originalLang: language, status: 'published', sourceLanguage: root.language };
  return { edition, copy: { ...edition, _id: oid(n + 10), sourceNewsId: edition._id } };
}
function fixture(t, news, copies, claims, youth = []) {
  const calls = [];
  for (const [model, rows] of [[News, news], [Article, copies], [Submission, claims], [Youth, youth]]) {
    t.mock.method(model.collection, 'find', filter => {
      calls.push(filter);
      return { toArray: async () => rows.filter(row => filter.$or.some(clause => {
        const [[field, { $in }]] = Object.entries(clause);
        const value = field.split('.').reduce((o, k) => o?.[k], row);
        return $in.some(want => want instanceof RegExp ? want.test(value) : String(value) === String(want));
      })) };
    });
  }
  return calls;
}
async function resolve(doc) {
  return (await resolveCommunityStoryPublications([doc])).get(String(doc._id));
}
function hidden(actual, expected) {
  assert.deepEqual(actual, { publicationStatus: expected, isPublished: false, publicUrl: null, editions: [],
    publicArticleId: null, publishedAt: null, publicSlug: null, publicSlugs: null });
}

test('batched reciprocal CMS + public-copy evidence counts a story, not its editions; URLs use the exact native edition', async t => {
  const { root, copy, submission } = story(1);
  const hi = translated(root, 'hi', 30), gu = translated(root, 'gu', 31);
  const draft = story(2);
  draft.root.status = 'draft';
  draft.submission.articleId = draft.root._id; // historical second forward link is the CMS id
  const calls = fixture(t, [hi.edition, root, draft.root, gu.edition], [hi.copy, gu.copy, copy], [submission, draft.submission]);
  const outcomes = await resolveCommunityStoryPublications([submission, draft.submission]);
  const verified = outcomes.get(submission._id);
  assert.equal(outcomes.size, 2);
  assert.equal(calls.length, 5);
  assert.equal(verified.publicationStatus, 'published');
  assert.equal(verified.isPublished, true);
  assert.equal(verified.publicUrl, `/api/public/news/${root._id}?lang=en`);
  assert.deepEqual(verified.editions, [root, gu.edition, hi.edition].map(row => (
    { language: row.language, publicUrl: `/api/public/news/${row._id}?lang=${row.language}` }
  )));
  hidden(outcomes.get(draft.submission._id), 'draft');
  hi.edition.deletedAt = new Date();
  assert.deepEqual((await resolve(submission)).editions.map(e => e.language), ['en', 'gu']);
});

test('no public status or URL comes from submission labels, dates, slugs, dangling or one-way references', async t => {
  const { root, copy, submission } = story(3);
  root.slug = copy.slug = 'unrelated-story';
  const calls = fixture(t, [root], [copy], [submission]);
  const receipt = { _id: oid(10), status: 'APPROVED' };
  hidden(await resolve(receipt), 'not_published');
  assert.equal(calls.length, 0);
  for (const stale of [{ status: 'PUBLISHED' }, { publishedAt: new Date() }, { linkedArticleSlug: root.slug },
    { articleId: copy._id }, { linkedArticleId: root._id }, { linkedArticleId: 'bad-link' }]) {
    hidden(await resolve({ ...receipt, ...stale }), 'unverified');
  }
  hidden(await resolve({ _id: submission._id, status: 'APPROVED' }), 'not_published'); // never discover a story by a reverse pointer alone
  delete submission.linkedArticleId;
  submission.articleId = root._id; // historical News id and independently backed public ref both supported
  assert.equal((await resolve(submission)).isPublished, true);
  submission.articleId = copy._id;
  assert.equal((await resolve(submission)).isPublished, true);
  submission.linkedArticleId = oid(555);
  hidden(await resolve(submission), 'unverified');
});

test('an explicit Article reference cannot substitute a wrong, deleted, missing or unowned edition', async t => {
  const { root, copy, submission } = story(4);
  const hi = translated(root, 'hi', 77);
  const other = story(9);
  const copies = [copy, hi.copy, other.copy];
  fixture(t, [root, hi.edition, other.root], copies, [submission]);
  submission.articleId = hi.copy._id;
  assert.equal((await resolve(submission)).publicArticleId, hi.copy._id); // proven child ref
  hi.edition.deletedAt = new Date();
  hidden(await resolve(submission), 'deleted');
  delete hi.edition.deletedAt;
  for (const wrong of [other.copy._id, oid(666)]) {
    submission.articleId = wrong;
    hidden(await resolve(submission), 'unverified');
  }
  submission.articleId = copy._id;
  copy.deletedAt = new Date();
  hidden(await resolve(submission), 'deleted');
  delete copy.deletedAt;
  copy.language = 'hi';
  hidden(await resolve(submission), 'unverified');
  copy.language = 'en';
  delete copy.sourceNewsId;
  hidden(await resolve(submission), 'unverified');
  // Standalone/unowned articles (even with the exact slug and group) are not a public projection.
  root.slug = copy.slug = 'identical-slug';
  hi.edition.status = 'deleted';
  submission.articleId = null;
  hidden(await resolve(submission), 'unverified');
});

test('a conflicting source, translated reciprocal owner or second root is not publication authority', async t => {
  const { root, copy, submission } = story(5);
  const hi = translated(root, 'hi', 90);
  const news = [root, hi.edition];
  fixture(t, news, [copy, hi.copy], [submission]);
  for (const patch of [{ youthPulseSubmissionId: oid(8) }, { youthPulseContributorId: oid(8) },
    { sourceType: 'youth_pulse' }, { source: 'editor' }, { originType: 'youth_pulse' },
    { translationGroupId: 'different-key' }, { translationMeta: { sourceArticleId: oid(8) } }]) {
    Object.assign(root, patch);
    hidden(await resolve(submission), 'unverified');
    for (const key of Object.keys(patch)) delete root[key];
    root.source = 'community';
  }
  hi.edition.communityReportId = oid(99);
  hidden(await resolve(submission), 'unverified');
  delete hi.edition.communityReportId;
  root.communityReportId = null;
  hi.edition.communityReportId = submission._id;
  hidden(await resolve({ ...submission, linkedArticleId: hi.edition._id }), 'unverified');
  root.communityReportId = submission._id; // two reciprocal witnesses
  assert.equal((await resolve(submission)).isPublished, true); // proven members of one canonical story
  delete hi.edition.communityReportId;
  const mixed = { ...story(90).root, translationKey: root.translationKey };
  news.push(mixed);
  hidden(await resolve(submission), 'unverified');
});

test('current visibility is required on both native records even when timestamps or review labels survive', async t => {
  const { root, copy, submission } = story(6);
  submission.status = 'PUBLISHED';
  submission.publishedAt = new Date('2020-01-01');
  const copies = [copy];
  fixture(t, [root], copies, [submission]);
  for (const target of [root, copy]) {
    for (const [patch, expected] of [
      [{ status: 'archived' }, 'unpublished'], [{ status: 'deleted' }, 'deleted'],
      [{ status: 'scheduled' }, 'scheduled'], [{ status: 'draft', publishedAt: new Date('2020-01-01') }, 'unpublished'],
      [{ scheduledAt: new Date('2100-01-01') }, 'scheduled'], [{ publishAt: new Date('2100-01-01') }, 'scheduled'],
      [{ embargoUntil: new Date('2100-01-01') }, 'scheduled'], [{ publishedAt: new Date('2100-01-01') }, 'scheduled'],
      [{ workflow: { embargoUntil: new Date('2100-01-01') } }, 'scheduled'],
      [{ isPrivate: true }, 'unpublished'], [{ visibility: 'private' }, 'unpublished'],
      [{ locked: true }, 'unpublished'], [{ workflow: { locked: true } }, 'unpublished'],
      [{ deletedAt: new Date() }, 'deleted'],
    ]) {
      Object.assign(target, patch);
      hidden(await resolve(submission), expected);
      for (const key of Object.keys(patch)) delete target[key];
      target.status = 'published';
    }
  }
  copies.length = 0; // Public CMS detail by itself is not a published-copy witness.
  hidden(await resolve(submission), 'unverified');
  root.status = 'draft';
  hidden(await resolve(submission), 'draft');
});

test('reader evidence is recomputed, never manufactures edition links from cached buckets, and propagates read errors', async t => {
  const { root, copy, submission } = story(7);
  root.translations = { gu: { title: 'title', summary: 'summary', content: 'body' } };
  const hi = translated(root, 'hi', 99);
  const news = [root, hi.edition], copies = [copy, hi.copy];
  fixture(t, news, copies, [submission]);
  assert.equal((await resolve(submission)).editions.length, 2);
  root.status = 'draft';
  const childOnly = await resolve(submission);
  assert.deepEqual(childOnly.editions, [{ language: 'hi', publicUrl: `/api/public/news/${hi.edition._id}?lang=hi` }]);
  assert.equal(childOnly.publicArticleId, hi.copy._id);
  root.deletedAt = new Date();
  hidden(await resolve(submission), 'deleted');
  delete root.deletedAt;
  root.status = 'published';
  hi.edition.originalLang = 'en'; // native no-fallback detail cannot promise this Hindi edition
  assert.deepEqual((await resolve(submission)).editions.map(e => e.language), ['en']);
  root.status = 'draft';
  hidden(await resolve(submission), 'draft');
  t.mock.method(News.collection, 'find', () => { throw new Error('test lookup unavailable'); });
  await assert.rejects(resolve(submission), /test lookup unavailable/);
});

test('competing forward claims veto a reciprocal source, including claims outside the caller cohort', async t => {
  const { root, copy, submission } = story(12);
  root.slug = copy.slug = 'public-fixture';
  const claims = [submission], youth = [];
  fixture(t, [root], [copy], claims, youth);
  const populated = { ...submission, linkedArticleId: { _id: new ObjectId(root._id), status: 'ignored' } };
  assert.equal((await resolve(populated)).isPublished, true);
  for (const competing of [{ linkedArticleId: root._id }, { articleId: copy._id }, { articleSlug: copy.slug }]) {
    claims.push({ _id: oid(42), ...competing });
    hidden(await resolve(populated), 'unverified');
    claims.pop();
  }
  youth.push({ _id: oid(50), linkedDraftId: root._id });
  hidden(await resolve(populated), 'unverified');
  youth.pop();
  assert.equal((await resolve({ ...submission, linkedArticleId: new ObjectId(root._id) })).isPublished, true);
});

test('legacy language proof sends literal Indic ranges over BSON, not JavaScript-only regex escapes', async t => {
  const { root, copy, submission } = story(14);
  fixture(t, [root], [copy], [submission]);
  await resolve(submission);
  const projection = News.collection.find.mock.calls.map(c => c.arguments[1].projection).find(p => p.legacyEnglish);
  const { BSON } = require('mongoose').mongo;
  const wire = BSON.deserialize(BSON.serialize(projection));
  const pattern = wire.legacyEnglish.$cond[1].$not[0].$regexMatch.regex;
  assert.equal(typeof pattern, 'string');
  assert.doesNotMatch(pattern, /\\/);
  const matches = new RegExp(pattern);
  assert.equal(matches.test('समाचार'), true);
  assert.equal(matches.test('સમાચાર'), true);
  assert.equal(matches.test('News'), false);
});

test('public-copy date and positive slug aliases are verified independently of submission URLs', async t => {
  const { root, copy, submission } = story(15);
  root.slug = 'cms-slug';
  copy.slug = 'public-slug';
  copy.publishedAt = new Date('2020-01-01');
  const hi = translated(root, 'hi', 300);
  hi.copy.slug = 'सार्वजनिक-कहानी';
  const copies = [copy, hi.copy];
  fixture(t, [root, hi.edition], copies, [submission]);
  let result = await resolve(submission);
  assert.equal(result.publicArticleId, copy._id);
  assert.deepEqual(result.publishedAt, copy.publishedAt);
  assert.equal(result.publicSlug, 'public-slug');
  assert.deepEqual(result.publicSlugs, { en: copy.slug, hi: hi.copy.slug });
  // The slug reader can return another Article from any of its slug fields. Keep a proven
  // by-ID detail URL, but never advertise an alias that can return an unrelated story.
  copies.push({ _id: oid(88), slugs: { gu: copy.slug }, status: 'published' });
  result = await resolve(submission);
  assert.equal(result.isPublished, true);
  assert.equal(result.publicSlug, null);
  assert.deepEqual(result.publicSlugs, { hi: hi.copy.slug });
  submission.articleSlug = copy.slug;
  hidden(await resolve(submission), 'unverified');
  submission.articleSlug = 'foreign-unregistered-alias';
  hidden(await resolve(submission), 'unverified');
});
