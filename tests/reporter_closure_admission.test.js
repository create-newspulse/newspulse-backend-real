'use strict';
require('./helpers/publicNewsIsolation');
const test = require('node:test');
const assert = require('node:assert/strict');
const { once } = require('node:events');
const path = require('node:path');
const request = require('supertest');

process.env.NEWSPULSE_ENABLE_TOGGLE_QUERY_IN_TESTS = '1';
const nested = path.resolve(__dirname, '..', 'newspulse-backend-real-main');
test.mock.method(require(require.resolve('dotenv', { paths: [nested] })), 'config', () => ({ parsed: {} }));
const build = 'sha256:' + 'a'.repeat(64);
test.mock.method(require('../lib/reporterRuntimeBuild'), 'verifiedBuild', () => build);
const primary = require('../server');
const legacy = require('../newspulse-backend-real-main/server');
const founder = require('../models/FounderFeatureToggles');
const community = require('../models/CommunitySettings');
const system = require('../models/SystemSettings');
const id = '507f1f77bcf86cd799439011';
const versioned = '/api/reporter-runtime/v1';
let http, oldHttp, switches, communitySettings, systemSettings, failRead;

async function loopback(app) {
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  test.after(() => new Promise(resolve => server.close(resolve)));
  return request(server);
}
test.before(async () => {
  http = await loopback(primary);
  oldHttp = await loopback(legacy);
});
test.beforeEach(t => {
  switches = { communityReporterClosed: true, reporterPortalClosed: true, youthPulseSubmissionsClosed: true };
  communitySettings = {};
  systemSettings = {};
  failRead = null;
  for (const [model, read] of [
    [founder, () => switches], [community, () => communitySettings], [system, () => systemSettings],
    [require('../models/FeatureToggles'), () => null], [require('../models/CommunityFeatureSettings'), () => null],
  ]) {
    t.mock.method(model, 'findOne', () => ({ lean: async () => {
      if (model === failRead) throw new Error('synthetic settings outage');
      return read();
    } }));
  }
});

// Stop at the actual first body parser; a classified request must not get this far even on GET.
function parserBoundary(t, app) {
  const layer = app._router.stack.find(layer => layer.name === 'jsonParser');
  return t.mock.method(layer, 'handle', (_req, res) => res.sendStatus(204));
}

test('full closure stops direct, compatible and admitted versioned operations before parsing, sessions or handlers', async t => {
  const parser = parserBoundary(t, primary);
  const session = t.mock.method(require('../routes/reporterPortal').stack.find(l => l.name === 'session'), 'handle');
  for (const [method, url, status, code] of [
    ['post', '/api/community/submissions', 503, 'COMMUNITY_CLOSED'],
    ['post', '/api/api/community/stories/submit', 503, 'COMMUNITY_CLOSED'],
    ['post', '/api/public/community-reporter/submit', 503, 'COMMUNITY_REPORTER_CLOSED'],
    ['post', '/api/public/community-reporter/upload-id', 404, 'JOURNALIST_VERIFICATION_NOT_AVAILABLE'],
    ['post', '/api/community/youth-pulse/submissions', 403], ['post', '/api/community/submissions/youth-pulse', 403],
    ['post', '/api/reporter-portal/auth/request-login-otp', 503, 'REPORTER_PORTAL_CLOSED'],
    ['post', '/api/reporter-auth/verify-code', 503, 'REPORTER_PORTAL_CLOSED'],
    ['get', '/api/community-reporter/portal/auth/session', 503, 'REPORTER_PORTAL_CLOSED'],
    ['post', '/api/reporter-auth/logout', 503, 'REPORTER_PORTAL_CLOSED'],
    ['get', '/api/community/stories/my', 503, 'REPORTER_PORTAL_CLOSED'],
    ['get', '/api/public/community-reporter/my-stories', 503, 'REPORTER_PORTAL_CLOSED'],
    ['post', `/api/public/community-reporter/${id}/withdraw`, 503, 'REPORTER_PORTAL_CLOSED'],
    ['patch', `${versioned}/reporter-portal/submissions/${id}`, 503, 'REPORTER_PORTAL_CLOSED'],
    ['post', '/api/journalists/apply', 503],
    ['get', '/reporters', 503, 'REPORTER_DESK_CLOSED'],
    ['get', '/api/community-reporter/id-documents/fixture.pdf', 503, 'REPORTER_DESK_CLOSED'],
    ['patch', `/admin-api/api/admin/community-reporter/submissions/${id}/reporter-feedback`, 503, 'REPORTER_DESK_CLOSED'],
    ['post', `/admin/community/submissions/${id}/publish-handoff`, 503, 'REPORTER_DESK_CLOSED'],
    ['post', `/admin-api/community/stories/${id}/withdraw`, 503, 'REPORTER_DESK_CLOSED'],
    ['post', `${versioned}/admin/community-reporter/submissions/${id}/decision`, 503, 'REPORTER_DESK_CLOSED'],
    ['put', `${versioned}/articles/${id}`, 503, 'REPORTER_DESK_CLOSED'],
    ['post', `${versioned}/articles/${id}/publish`, 503, 'REPORTER_DESK_CLOSED'],
  ]) {
    let req = http[method](url).set('Cookie', 'reporter_portal_session=synthetic').set('X-NP-Reporter-Build', build);
    if (!['get', 'head'].includes(method)) req = req.type('json').send('{');
    const res = await req;
    assert.equal(res.status, status, `${method} ${url}`);
    assert.equal(res.body.ok, false);
    if (code) assert.equal(res.body.code, code);
    assert.match(res.headers['cache-control'], /no-store/);
    assert.equal(res.headers['set-cookie'], undefined);
  }
  assert.equal(parser.mock.callCount(), 0);
  assert.equal(session.mock.callCount(), 0);
});

test('legacy entry refuses intake, private/desk aliases and unsupported versioned transport before parsing', async t => {
  const parser = parserBoundary(t, legacy);
  await oldHttp.post('/api/community/submissions').type('json').send('{').expect(503);
  await oldHttp.get('/api/community-reporter/my-stories').expect(503);
  await oldHttp.get('/api/community-reporter/contacts').expect(503);
  await oldHttp.post(`${versioned}/community/submissions`).set('X-NP-Reporter-Build', build).expect(404);
  assert.equal(parser.mock.callCount(), 0);
});

test('a failed settings read never authorizes sensitive operations or blocks unrelated CMS traffic', async t => {
  const parser = parserBoundary(t, primary);
  for (const model of [founder, system]) {
    failRead = model;
    for (const [method, url] of [['post', '/api/community/stories/submit'], ['get', '/api/community/stories/my'],
      ['post', '/api/reporter-portal/auth/logout'], ['post', '/api/community/submissions/youth-pulse'],
      ['get', '/admin-api/admin/community/my-stories']]) {
      const res = await http[method](url).expect(503);
      assert.equal(res.body.code, 'REPORTER_ACCESS_UNAVAILABLE');
    }
  }
  assert.equal(parser.mock.callCount(), 0);
  for (const [method, url] of [
    ['get', '/api/public/news'], ['put', `/api/articles/${id}`], ['post', `/api/articles/${id}/publish`],
    ['post', '/admin/login'], ['patch', '/api/admin/founder/feature-toggles'],
    ['put', '/api/admin/community/settings/community-reporter'], ['get', `${versioned}/admin/settings/community-reporter`],
  ]) {
    await http[method](url).set('X-NP-Reporter-Build', build).expect(204);
  }
  await http.get(`${versioned}/contract`).expect(200);
});

test('partial closures retain independent intake, staff authorization and revocation-only logout', async () => {
  switches.communityReporterClosed = false;
  const guest = () => http.post('/api/public/community-reporter/submissions').type('json').send('{');
  await guest().expect(400);
  await guest().set('Cookie', 'reporter_portal_session=synthetic').expect(503);
  await http.post('/api/community/youth-pulse/submissions').type('json').send('{').expect(403);
  await http.get('/api/admin/community-reporter/queue').expect(401);
  await http.post('/api/reporter-auth/logout').expect(200);
  communitySettings.allowNewSubmissions = false;
  await guest().expect(503);
  switches.reporterPortalClosed = false;
  systemSettings.communityMyStoriesEnabled = false;
  await http.get('/api/reporter-auth/session').expect(503);
  systemSettings.communityMyStoriesEnabled = true;
  await http.get('/api/reporter-portal/profile').expect(401);
  switches.youthPulseSubmissionsClosed = false;
  await http.post('/api/community/youth-pulse/submissions').type('json').send('{').expect(400);
  communitySettings.allowJournalistApplications = false;
  await http.post('/api/journalists/apply').type('json').send('{').expect(503);
});

test('Founder can read the closed switches; public availability reads and normal CMS authorization remain intact', async t => {
  const accounts = require('./helpers/accountAuthFixture').accountAuthFixture();
  accounts.install(t);
  const token = accounts.token('founder');
  const result = await http.get('/api/admin/founder/feature-toggles').auth(token, { type: 'bearer' }).expect(200);
  for (const key of Object.keys(switches)) assert.equal(result.body.settings[key], true);
  await http.post(`/api/admin/community-reporter/submissions/${id}/decision`).auth(token, { type: 'bearer' }).expect(503);
  const config = await http.get('/api/community-reporter/config').expect(200);
  assert.equal(config.body.communityMyStoriesEnabled, false);
  await http.put(`/api/articles/${id}`).send({ title: 'Synthetic save' }).expect(401);
  await http.post(`/api/articles/${id}/publish`).expect(401);
});
