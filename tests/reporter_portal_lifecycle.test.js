const { test } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const bcrypt = require('bcrypt');
const jwt = require('jsonwebtoken');
const mongoose = require('mongoose');
const Contact = require('../models/ReporterContact');
const Session = require('../models/ReporterSession');
const Otp = require('../models/OtpToken');
const account = require('../services/reporterPortalAccount');
const otp = require('../services/reporterPortalOtpService');
const lifecycle = require('../services/reporterPortalSessionService');

const id = '507f191e810c19729de860aa';
const mailbox = 'account@example.invalid';
const reporter = { _id: id, email: mailbox, status: 'active', portalAccessEnabled: true, portalAuthVersion: 4 };
function ready(t, value = 1) {
  const old = Object.getOwnPropertyDescriptor(mongoose.connection, 'readyState');
  Object.defineProperty(mongoose.connection, 'readyState', { configurable: true, value });
  t.after(() => { if (old) Object.defineProperty(mongoose.connection, 'readyState', old); else delete mongoose.connection.readyState; });
}

test('only a unique canonical mailbox can resolve a reporter; an alias or missing account is not a login', async t => {
  ready(t);
  let rows = [];
  t.mock.method(Contact, 'find', () => ({ limit: async () => rows }));
  t.mock.method(Contact, 'findOneAndUpdate', () => assert.fail('Ambiguous records cannot be provisioned over'));
  assert.equal(await account.resolveReporterFromEmail(mailbox), null);
  rows = [reporter];
  assert.equal((await account.resolveReporterFromEmail(mailbox))._id, id);
  for (const conflict of [
    [reporter, { ...reporter, _id: new mongoose.Types.ObjectId() }],
    [{ ...reporter, email: 'other@example.invalid', emailLower: mailbox }],
    [{ ...reporter, reporterKey: 'other@example.invalid' }],
  ]) {
    rows = conflict;
    assert.equal(await account.resolveReporterFromEmail(mailbox, { create: true }), null);
  }
});

for (const purpose of [otp.LOGIN, otp.EMAIL_CHANGE]) {
  test(`${purpose}: claim uses the post-comparison deadline and cannot consume an expired instance`, async t => {
    t.mock.timers.enable({ apis: ['Date'], now: Date.UTC(2030, 0, 1) });
    const expiresAt = new Date(Date.now() + 100);
    t.mock.method(Otp, 'findOne', async scope => ({
      ...scope, challengeId: crypto.randomUUID(), status: 'active', used: false,
      codeHash: 'synthetic-comparison', expiresAt,
    }));
    t.mock.method(bcrypt, 'compare', async () => { t.mock.timers.tick(101); return true; });
    let claims = 0;
    t.mock.method(Otp, 'findOneAndUpdate', async filter => {
      claims++;
      assert.ok(filter.expiresAt.$gt >= expiresAt, 'deadline must be checked after comparison');
      assert.deepEqual(filter.$expr, { $gt: ['$expiresAt', '$$NOW'] });
      return null;
    });
    const result = await otp.verifyReporterOtpChallenge(reporter, mailbox, purpose, 'synthetic');
    assert.equal(result.ok, false);
    assert.equal(claims, 1);
  });
}

test('terminal fields and absent or malformed deadlines override a stored active flag', () => {
  const live = { status: 'active', expiresAt: new Date(Date.now() + 60000), used: false };
  assert.equal(otp.resolveOtpChallengeStatus(live), 'active');
  for (const patch of [{ used: true }, { consumedAt: new Date() }, { replacedAt: new Date() },
    { replacedByChallengeId: 'other' }, { expiredAt: new Date() }, { expiresAt: null }, { expiresAt: 'invalid' }]) {
    assert.notEqual(otp.resolveOtpChallengeStatus({ ...live, ...patch }), 'active');
  }
});

test('Express identity needs a live matching row and current enabled account; legacy JWTs need id, version and exp', async t => {
  ready(t);
  const oldSecret = process.env.JWT_SECRET;
  process.env.JWT_SECRET = crypto.randomBytes(32).toString('hex');
  t.after(() => { if (oldSecret === undefined) delete process.env.JWT_SECRET; else process.env.JWT_SECRET = oldSecret; });
  const future = new Date(Date.now() + 60000);
  const row = { _id: new mongoose.Types.ObjectId().toString(), reporterId: id, email: mailbox, expiresAt: future, portalAuthVersion: 4 };
  const binding = { sessionId: row._id, reporterId: id, expiresAt: future, portalAuthVersion: 4, verified: true };
  let current = reporter;
  t.mock.method(Contact, 'findById', async key => String(key) === id ? current : null);
  t.mock.method(Contact, 'findOne', () => assert.fail('Never look up an account by credential email'));
  t.mock.method(Session, 'findOne', async filter => filter._id === row._id && filter.reporterId === id && filter.portalAuthVersion === 4 ? row : null);
  t.mock.method(Session, 'findOneAndUpdate', async () => row);
  const claims = { type: 'reporter_portal', sub: id, portalAuthVersion: 4, email: mailbox, exp: Math.floor(future.getTime() / 1000) };
  const verify = fields => lifecycle.validateLegacyReporterToken(jwt.sign(fields, process.env.JWT_SECRET));
  assert.ok((await lifecycle.validateExpressReporterSession(binding)).ok);
  assert.ok((await verify(claims)).ok);
  for (const key of ['sub', 'portalAuthVersion', 'exp']) {
    const partial = { ...claims }; delete partial[key];
    assert.equal((await verify(partial)).ok, false);
  }
  assert.equal((await verify({ ...claims, reporterId: new mongoose.Types.ObjectId().toString() })).ok, false);
  assert.equal((await lifecycle.validateExpressReporterSession({ ...binding, sessionId: undefined })).ok, false);
  for (const record of [null, { ...reporter, status: 'suspended' }, { ...reporter, portalAccessEnabled: false }, { ...reporter, portalAuthVersion: 5 }]) {
    current = record;
    assert.equal((await lifecycle.validateExpressReporterSession(binding)).ok, false);
    assert.equal((await verify(claims)).ok, false);
  }
  current = reporter;
  row.revokedAt = new Date();
  assert.equal((await lifecycle.validateExpressReporterSession(binding)).ok, false);
  row.revokedAt = null;
  row.expiresAt = new Date(0);
  assert.equal((await lifecycle.validateExpressReporterSession(binding)).ok, false);
});

test('disconnected credential validation does not trust a signed payload or a saved binding', async t => {
  ready(t, 0);
  t.mock.method(Contact, 'findById', () => assert.fail('No buffered account lookup'));
  t.mock.method(Session, 'findOne', () => assert.fail('No buffered session lookup'));
  const binding = { sessionId: id, reporterId: id, portalAuthVersion: 0, verified: true, expiresAt: new Date(Date.now() + 60000) };
  assert.equal((await lifecycle.validateExpressReporterSession(binding)).ok, false);
  assert.equal((await lifecycle.validateReporterSessionToken(`rps_${crypto.randomUUID()}`)).ok, false);
});
