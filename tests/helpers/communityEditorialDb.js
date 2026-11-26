const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const path = require('node:path');
const mongoose = require('mongoose');
const supertest = require('supertest');

// The launcher owns an authenticated, empty, single-use replica on loopback. No application
// connection string, deployment environment or real provider is a permissible fallback.
async function openEditorialFixture(t, root = path.resolve(__dirname, '..', '..')) {
  const uri = process.env.NP5B_FIXTURE_URI || '';
  const match = /^mongodb:\/\/app:[a-f0-9]{64}@127\.0\.0\.1:\d+\/(np5a_test_[a-f0-9]{16})\?replicaSet=(p5[a-f0-9]{12})$/.exec(uri);
  const marker = process.env.NP5B_FIXTURE_MARKER;
  assert.ok(match && ['test', 'development'].includes(process.env.NODE_ENV) && /^[a-f0-9]{64}$/.test(marker || '')
    && !['MONGODB_URI', 'MONGO_URI', 'RENDER', 'RENDER_SERVICE_ID', 'SMTP_HOST', 'RESEND_API_KEY'].some(k => process.env[k]));
  await mongoose.connect(uri, { autoCreate: false, autoIndex: false });
  t.after(() => mongoose.disconnect());
  const db = mongoose.connection.db;
  assert.equal(db.databaseName, match[1]);
  assert.deepEqual((await db.listCollections({}, { nameOnly: true }).toArray()).map(c => c.name), ['fixture_marker']);
  assert.equal(await db.collection('fixture_marker').countDocuments({ _id: marker }), 1);
  const auth = await db.command({ connectionStatus: 1 });
  assert.deepEqual(auth.authInfo.authenticatedUserRoles, [{ role: 'readWrite', db: match[1] }]);
  require('dotenv').config = () => ({ parsed: {} });
  const load = name => require(path.join(root, name));
  const translator = load('services/googleTranslationService');
  // Use target-script text: echoing a Hindi title into an English edition rightly fails slug validation.
  const fixtureText = { en: 'Fixture news', hi: '\u0938\u092e\u093e\u091a\u093e\u0930', gu: '\u0ab8\u0aae\u0abe\u0a9a\u0abe\u0ab0' };
  t.mock.method(translator, 'translateText', async (text, _from, to) => {
    assert.ok(Object.hasOwn(fixtureText, to), 'Unsupported fixture translation target');
    const suffix = crypto.createHash('sha256').update(text).digest('hex').slice(0, 12);
    return { ok: true, text: `${fixtureText[to]} ${suffix}` };
  });
  const http = supertest(load('server'));
  const User = load('models/User'), Contact = load('models/ReporterContact'), Story = load('models/CommunitySubmission');
  const News = load('models/News'), Article = load('models/Article');
  await load('models/SiteSettings').create({ adminModulePolicy: { modulePolicies: {
    communityReporterQueue: 'available', manageNews: 'available', addNews: 'available', draftDesk: 'available',
  }, version: 1 } });
  const staff = {};
  for (const role of ['founder', 'editor']) {
    const user = await User.create({
      role, email: `${role}@example.invalid`, name: `Fixture ${role}`, staffId: `fixture-${role}`,
      passwordHash: crypto.randomUUID(), status: 'active', accountStatus: 'active', loginAllowed: true,
      noExpiry: true, isFounder: role === 'founder', specialRightsConfigured: true, specialRightsOverride: [],
      moduleAccessStates: { communityReporterQueue: 'enabled', manageNews: 'disabled' },
    });
    staff[role] = require('jsonwebtoken').sign({
      sub: String(user._id), email: user.email, role, type: 'access', tokenVersion: 0,
    }, process.env.JWT_SECRET, { expiresIn: '10m' });
  }
  const contact = await Contact.create({ fullName: 'Synthetic contributor', email: 'desk-fixture@example.invalid',
    emailLower: 'desk-fixture@example.invalid', portalAuthVersion: 0, portalAccessEnabled: true, status: 'active' });
  const { token } = await load('services/reporterPortalSessionService').createReporterSession(contact);
  const portal = '/api/reporter-portal', admin = '/api/admin/community-reporter/submissions';
  const request = (verb, url, actor = 'founder', body) => {
    let req = http[verb](url);
    if (actor) req = req.set('Authorization', `Bearer ${actor === 'owner' ? token : staff[actor]}`);
    return body ? req.send(body) : req;
  };
  async function check(verb, url, code = 200, actor, body, headers = {}) {
    const r = await request(verb, url, actor, body).set(headers);
    assert.equal(r.status, code, `${verb} ${url.replace(/[a-f0-9]{24}/g, ':id')}: ${r.status} ${r.body?.code || ''} ${String(r.body?.message || '').slice(0, 140)}`);
    return r.body;
  }
  const submit = async (title = 'Synthetic regional report') =>
    (await check('post', `${portal}/submissions`, 201, 'owner', {
      action: 'submit', generalEthicsAccepted: true, category: 'regional', headline: title, story: 'Synthetic original text for the editorial fixture.',
    })).item.id;
  const approve = async (id, actor='founder') => check('post', `${admin}/${id}/approve`, 200, actor);
  const handoff = async id => check('post', `${admin}/${id}/publish-handoff`, 200);
  const stats = () => check('get', `${portal}/submissions/stats`, 200, 'owner');
  const editions = () => Article.find({}).sort({ language: 1 }).lean();
  const url = d => `/api/public/stories/${encodeURIComponent(d.slug)}?lang=${d.language}`;
  const codes = async urls => Promise.all(urls.map(async u => (await request('get', u, null)).status));
  return { http, request, check, submit, approve, handoff, stats, editions, url, codes, admin, portal, News, Article, Story, contact, load };
}

module.exports = { openEditorialFixture };
