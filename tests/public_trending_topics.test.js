const test = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const request = require('supertest');
const mongoose = require('mongoose');
process.env.NODE_ENV = 'test';
process.env.NEWSPULSE_ALLOW_REDIS_IN_TESTS = '0';
const TrendingTopic = require('../models/TrendingTopic');
const { DEFAULT_TRENDING_TOPICS } = require('../lib/trendingTopics');
const { publicShortcut } = require('../lib/trendingTopicDestinations');
const path = '/api/public/trending-topics';
const app = express().use(path, require('../routes/publicTrendingTopics.routes'));
const rows = DEFAULT_TRENDING_TOPICS.map((topic, order) => Object.freeze({ ...topic, order, enabled: true }));
const approved = [
  ['breaking', '/breaking'], ['sports', '/sports'], ['gold-rates', '/business'], ['fuel-prices', '/business'],
  ['weather', '/national'], ['gujarat', '/regional/gujarat'], ['markets', '/business'],
  ['tech-ai', '/science-technology'], ['education', '/youth-pulse'],
];

function mockReads(t, records, connected = true) {
  Object.defineProperty(mongoose.connection, 'readyState', { configurable: true, value: connected ? 1 : 0 });
  t.after(() => { delete mongoose.connection.readyState; });
  t.mock.method(TrendingTopic, 'find', (filter) => {
    assert.equal(connected, true);
    assert.deepEqual(filter, { enabled: true });
    return {
      select(fields) { assert.ok(fields.split(' ').includes('founderOverrideHref')); return this; },
      sort(sort) { assert.deepEqual(sort, { order: 1 }); return this; },
      lean: async () => records.filter((row) => row.enabled).sort((a, b) => a.order - b.order),
    };
  });
  t.mock.method(TrendingTopic, 'exists', async () => records.length ? { _id: 'found' } : null);
  for (const method of ['countDocuments', 'insertMany', 'deleteMany', 'bulkWrite', 'updateOne']) {
    const stub = t.mock.method(TrendingTopic, method, () => { throw new Error(`Unexpected ${method}`); });
    t.after(() => assert.equal(stub.mock.callCount(), 0, method));
  }
}

test('published policy keeps the raw URLs, rows, order and the nine approved public destinations', async (t) => {
  mockReads(t, [...rows].reverse());
  const { body } = await request(app).get(path).expect(200);
  assert.equal(body.success, true);
  assert.equal(body.data.source, 'db');
  assert.equal(body.data.destinationPolicyVersion, 1);
  const [badge, ...items] = body.data.items;
  assert.equal(badge.key, 'trending');
  assert.deepEqual(items.map(({ key, publicHref }) => [key, publicHref]), approved);
  assert.deepEqual(body.data.items.map(({ publicHref, destinationSource, ...rest }) => rest), rows);
  assert.ok(items.every((item) => item.destinationSource === 'approved-policy'));
});

test('only the explicit field selects an override, even for equal URLs; unrelated legacy paths are unclassified', async (t) => {
  const weather = rows.find((row) => row.key === 'weather');
  const exact = '/hi/weather?region=GJ%2F01#live';
  mockReads(t, [{ ...weather, founderOverrideHref: exact }]);
  const { body } = await request(app).get(path).query({ founderOverrideHref: '/ignored' }).expect(200);
  const [item] = body.data.items;
  assert.equal(item.href, '/weather');
  assert.equal(item.publicHref, exact);
  assert.equal(item.destinationSource, 'founder-override');
  assert.equal('founderOverrideHref' in item, false);
  assert.equal(publicShortcut({ ...weather, founderOverrideHref: '/national' }).destinationSource, 'founder-override');
  assert.equal(publicShortcut({ ...weather, key: 'WEATHER', href: '/other' }).publicHref, '/national');
  const custom = publicShortcut({ ...weather, key: 'local', href: exact });
  assert.equal(custom.publicHref, exact);
  assert.equal(custom.destinationSource, 'legacy-unclassified');
  const fallback = publicShortcut({ ...weather, key: 'local', href: 'unroutable' });
  assert.equal(fallback.publicHref, '/search?q=Weather');
  assert.equal(fallback.destinationSource, 'search-fallback');
});

test('invalid explicit destinations cannot be silently substituted or published', async (t) => {
  const invalid = { ...rows[1], founderOverrideHref: '//elsewhere.invalid' };
  assert.ok(new TrendingTopic(invalid).validateSync()?.errors.founderOverrideHref);
  mockReads(t, [invalid]);
  const { body } = await request(app).get(path).expect(500);
  assert.equal(body.success, false);
});

for (const [name, connected, records, source] of [
  ['offline', false, [], 'default'], ['empty collection', true, [], 'default'],
  ['all disabled', true, [{ ...rows[1], enabled: false }], 'db'],
]) {
  test(`${name} is served without seeding, resetting or rewriting rows`, async (t) => {
    mockReads(t, records, connected);
    const { body: { data } } = await request(app).get(path).expect(200);
    assert.equal(data.source, source);
    assert.deepEqual(data.items.filter((row) => row.key !== 'trending').map(({ key, publicHref }) => [key, publicHref]),
      source === 'default' ? approved : []);
  });
}
