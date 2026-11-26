const test = require('node:test');
const assert = require('node:assert/strict');
const request = require('supertest');
const mongoose = require('mongoose');

process.env.NODE_ENV = 'test';

const app = require('../server');
const News = require('../models/News');

test('GET /api/public/news/translation returns 400 when missing translationKey', async () => {
  const res = await request(app).get('/api/public/news/translation');
  assert.equal(res.statusCode, 400);
});

test('GET /api/public/news/translation returns a published doc by translationKey + lang', async () => {
  const prevReadyState = mongoose.connection.readyState;
  const prevFind = News.collection.find;

  try {
    mongoose.connection.readyState = 1;

    const doc = {
      _id: '64b7f2f2f2f2f2f2f2f2f2f2',
      title: 'Hello',
      description: 'Desc',
      slug: 'hello',
      status: 'published',
      lang: 'en',
      language: 'en',
      translationKey: 'tk-1',
      translationGroupId: 'tk-1',
      coverImageUrl: null,
      imageURL: '/uploads/a.png',
    };

    let lastFilter = null;
    News.collection.find = (filter) => {
      lastFilter = filter;
      return { toArray: async () => [doc] };
    };

    const res = await request(app).get('/api/public/news/translation?translationKey=tk-1&lang=en');
    assert.equal(res.statusCode, 200);
    assert.equal(res.body.translationKey, 'tk-1');
    assert.equal(res.body.lang, 'en');
    // coverImageUrl should be normalized (fallback to imageURL)
    assert.equal(res.body.coverImageUrl, '/uploads/a.png');

    // Ensure query was built using translationKey OR translationGroupId.
    const ands = Array.isArray(lastFilter && lastFilter.$and) ? lastFilter.$and : [];
    assert.ok(ands.some((c) => c && c.$or && Array.isArray(c.$or) && c.$or.some((x) => x.translationKey === 'tk-1' || x.translationGroupId === 'tk-1')));
  } finally {
    News.collection.find = prevFind;
    mongoose.connection.readyState = prevReadyState;
  }
});

test('keyed news rejects invalid-only locales and nonscalar parameters before reading', async () => {
  for (const query of [
    { translationKey: 'tk-1', lang: 'zz' }, { translationKey: 'tk-1', language: '' },
    { translationKey: ['a', 'b'] }, { translationKey: 'tk-1', lang: ['gu', 'en'] },
    { translationKey: 'undefined' },
  ]) {
    const r = await request(app).get('/api/public/news/translation').query(query);
    assert.equal(r.statusCode, 400);
    assert.match(r.headers['cache-control'], /no-store/);
  }
});

test('a query failure is not an authoritative miss', async t => {
  const prev = mongoose.connection.readyState;
  t.after(() => { mongoose.connection.readyState = prev; });
  mongoose.connection.readyState = 1;
  t.mock.method(News.collection, 'find', () => { throw new Error('fixture query failure'); });
  const r = await request(app).get('/api/public/news/translation?translationKey=tk-1&lang=gu');
  assert.equal(r.statusCode, 500);
  assert.equal(r.body.code, 'NEWS_QUERY_FAILED');
  assert.equal(r.body.title, undefined);
});
