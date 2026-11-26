const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const mongoose = require('mongoose');

// No normal app URI is accepted. The launcher must own an authenticated, empty loopback
// database and place a matching one-time synthetic fixture marker there.
test('reporter security contracts on a disposable Mongo database', { skip: !process.env.NP5A_FIXTURE_URI }, async t => {
  const uri = process.env.NP5A_FIXTURE_URI;
  const m = /^mongodb:\/\/app:[a-f0-9]{64}@127\.0\.0\.1:(\d+)\/(np5a_test_[a-f0-9]{16})\?replicaSet=(p5[a-f0-9]{12})$/.exec(uri);
  assert.ok(m && process.env.NODE_ENV === 'test' && !process.env.RENDER && !process.env.RENDER_SERVICE_ID
    && /^[a-f0-9]{64}$/.test(process.env.NP5A_FIXTURE_MARKER || ''), 'Dedicated synthetic fixture required');
  await mongoose.connect(uri, { autoIndex: false, autoCreate: false });
  t.after(() => mongoose.disconnect());
  assert.equal(mongoose.connection.name, m[2]);
  assert.equal(await mongoose.connection.db.collection('fixture_marker').countDocuments({ _id: process.env.NP5A_FIXTURE_MARKER }), 1);
  assert.deepEqual((await mongoose.connection.db.listCollections({}, { nameOnly: true }).toArray()).map(c => c.name), ['fixture_marker']);

  const app = require('express')();
  app.use(require('express').json());
  const admin = '/api/admin/community-reporter', portal = '/api/reporter-portal', compat = '/api/community-reporter';
  // Probe only middleware admission, never private content, after a standing change.
  app.get('/fixture/session-admitted', require('../middleware/reporterPortalAuth').requireReporterPortalAuth, (_req, res) => res.sendStatus(204));
  app.use(portal, require('../routes/reporterPortal'));
  app.use(compat, require('../routes/communityReporter'));
  app.use('/api/community', require('../routes/communityStories'));
  app.use('/api/reporter-auth', require('../routes/reporterAuthCompat'));
  app.use(admin, require('../routes/adminCommunityReporter'));
  const settings = require('../newspulse-backend-real-main/routes/adminSettings');
  const settingGuard = settings.stack.find(l => l.route?.path === '/settings/community-reporter' && l.route.methods.put).route.stack[0].handle;
  app.put('/fixture/settings-admitted', settingGuard, (_req, res) => res.sendStatus(204));
  const http = require('supertest')(app);
  const Story = require('../models/CommunitySubmission'), Contact = require('../models/ReporterContact');
  const News = require('../models/News');
  const User = require('../models/User'), Settings = require('../models/SiteSettings');
  const Otp = require('../models/OtpToken'), Sessions = require('../models/ReporterSession');
  const auth = require('../services/reporterPortalSessionService'), otp = require('../services/reporterPortalOtpService');
  const { ownedSubmissionFilter } = require('../services/reporterSubmissionAccess');
  const modelId = () => new mongoose.Types.ObjectId();
  const mail = s => `${s}@example.invalid`;
  const cred = token => ({ Authorization: `Bearer ${token}` });
  const { sign } = require('jsonwebtoken');
  await Settings.create({ adminModulePolicy: { modulePolicies: { communityReporterQueue: 'available' }, version: 1 } });
  const staff = {};
  for (const [name, role, grant] of [['founder', 'founder', true], ['desk', 'editor', true], ['other', 'editor', false]]) {
    const user = await User.create({ email: mail(name), name, staffId: `fixture-${name}`, passwordHash: crypto.randomUUID(),
      role, isFounder: role === 'founder', noExpiry: true, status: 'active', accountStatus: 'active',
      moduleAccessStates: { communityReporterQueue: grant ? 'enabled' : 'disabled' } });
    staff[name] = cred(sign({ sub: String(user._id), email: user.email, type: 'access', role, tokenVersion: 0 }, process.env.JWT_SECRET, { expiresIn: '5m' }));
  }
  const login = async name => {
    const email = mail(name);
    const challenge = await http.post(portal + '/auth/request-login-otp').send({ email });
    assert.equal(challenge.status, 200);
    assert.ok(typeof challenge.body.devCode === 'string', 'In-process test delivery required');
    const response = await http.post(portal + '/auth/verify-login-otp').send({ email, otp: challenge.body.devCode });
    assert.equal(response.status, 200);
    assert.ok(response.body.token && response.body.reporter.id);
    return { id: response.body.reporter.id, headers: cred(response.body.token), token: response.body.token };
  };
  const a = await login('one'), b = await login('two');
  const submit = async (reporter, headline) => {
    const r = await http.post(portal + '/submissions').set(reporter.headers).send({ action: 'submit', generalEthicsAccepted: true, category: 'Regional', headline, story: 'Synthetic test submission' });
    assert.equal(r.status, 201);
    return r.body.item.id;
  };
  const sa = await submit(a, 'Fixture A'), sb = await submit(b, 'Fixture B');
  const ids = async who => {
    const r = await http.get(portal + '/submissions').set(who.headers);
    assert.equal(r.status, 200);
    return r.body.items.map(s => s.id).sort();
  };
  await t.test('directory assignment is not ownership; conflicting and unwitnessed legacy rows are withheld', async () => {
    assert.deepEqual(await ids(a), [sa]); assert.deepEqual(await ids(b), [sb]);
    const moved = await http.post(`${admin}/contacts/${a.id}/reassign-stories`).set(staff.founder).send({ toContactId: b.id });
    assert.equal(moved.status, 200); assert.equal(moved.body.reassigned.reporterIdMatches, 1);
    const doc = await Story.findById(sa).lean();
    assert.equal(String(doc.reporterId), b.id); assert.equal(String(doc.submittedByAccountId), a.id);
    const inserted = await Story.collection.insertMany([
      { _id: modelId(), reporterAccountId: doc.reporterAccountId, reporterId: doc.reporterId, email: mail('one') },
      { _id: modelId(), submittedByAccountId: doc.submittedByAccountId, reporterAccountId: doc.reporterId },
      { _id: modelId(), reporterId: doc.reporterId, email: mail('two') },
    ]);
    assert.deepEqual(await ids(a), [sa]); assert.deepEqual(await ids(b), [sb]);
    assert.equal(await Story.countDocuments({ _id: sa, ...ownedSubmissionFilter({ reporterId: b.id }) }), 0);
    await Story.updateOne({ _id: sa }, { $set: { submittedByAccountId: b.id, reporterAccountId: b.id, headline: 'Fixture revision' } });
    assert.deepEqual(await ids(a), [sa]); assert.deepEqual(await ids(b), [sb]);
    assert.equal((await http.patch(portal + '/profile').set(b.headers).send({ fullName: 'Second fixture contributor' })).status, 200);
    assert.equal((await Story.findById(sb)).reporterName, 'Second fixture contributor');
    assert.notEqual((await Story.findById(sa)).reporterName, 'Second fixture contributor');
    assert.equal(await Story.collection.countDocuments({ _id: { $in: Object.values(inserted.insertedIds) }, reporterName: { $exists: true } }), 0);
  });
  await t.test('private notes stay internal; only explicitly released Founder feedback crosses every owner projection', async () => {
    await Story.collection.updateOne({ _id: new mongoose.Types.ObjectId(sa) }, { $set: {
      editorialNotes: 'internal-only', internalComment: 'internal-only', verificationNotes: 'internal-only',
      rejectReason: 'internal-only', 'contact.phone': 'internal-only', 'contact.email': mail('other-contact'),
      attachments: [{ url: 'https://example.invalid/evidence', name: 'public field', internal: 'internal-only' }],
      'location.staffMemo': 'internal-only', reporterFeedback: 'internal-only', reporterFeedbackAt: new Date(),
    } });
    const path = `${admin}/submissions/${sa}/reporter-feedback`;
    const msg = { reporterFeedback: 'Please clarify the event date.' };
    assert.equal((await http.patch(path).set(staff.founder).send(msg)).status, 404);
    // Rejection does not publish or trash the record.
    assert.equal((await http.post(`${admin}/submissions/${sa}/reject`).set(staff.desk).send({ reason: 'internal-only' })).status, 200);
    assert.equal((await http.get(`${portal}/submissions/${sa}`).set(a.headers)).body.item.reporterFeedback, null);
    assert.equal((await http.patch(path).set(staff.desk).send(msg)).status, 403);
    assert.equal((await http.patch(path).send(msg)).status, 401);
    for (const reporterFeedback of [42, ' ', 'x'.repeat(2001)]) {
      assert.equal((await http.patch(path).set(staff.founder).send({ reporterFeedback })).status, 400);
    }
    assert.equal((await http.patch(path).set(staff.founder).send(msg)).status, 200);
    for (const url of [`${portal}/submissions/${sa}`, `/api/reporter-auth/submissions/${sa}`, `${compat}/my-stories`, `${compat}/reporter-stories`]) {
      const r = await http.get(url).set(a.headers);
      assert.equal(r.status, 200);
      const dto = r.body.item || r.body.stories[0];
      assert.equal(dto.reporterFeedback, msg.reporterFeedback);
      assert.equal(dto.attachments[0].url, 'https://example.invalid/evidence');
      assert.equal(JSON.stringify(dto).includes('internal-only'), false);
      assert.equal(JSON.stringify(dto).includes(mail('other-contact')), false);
      for (const key of ['internalComment', 'reporterFeedbackBy', 'reporterDocumentId', 'contact', 'email', 'ipAddress', 'editorialNotes']) assert.equal(Object.hasOwn(dto, key), false);
    }
    const detail = await http.get(`${admin}/submissions/${sa}`).set(staff.desk);
    assert.equal(detail.status, 200); assert.equal(detail.body.submission.editorialNotes, 'internal-only');
    assert.equal((await http.patch(path).set(staff.founder).send({ reporterFeedback: null })).status, 200);
    assert.equal((await http.get(`${portal}/submissions/${sa}`).set(a.headers)).body.item.reporterFeedback, null);
    await Story.updateOne({ _id: sa }, { $set: { isDeleted: true } });
    assert.equal((await http.patch(path).set(staff.founder).send(msg)).status, 404);
    assert.deepEqual(await ids(a), []);
    await Story.collection.updateOne({ _id: new mongoose.Types.ObjectId(sa) }, { $set: { isDeleted: false } });
    assert.equal(await News.countDocuments({}), 0);
  });
  await t.test('editorial guard denies ungranted and anonymous actors before any record lookup or change', async () => {
    const nonexistent = String(modelId()), next = { status: 'REJECTED' };
    for (const [actor, code] of [[staff.other, 403], [{}, 401]]) {
      assert.equal((await http.patch(`${admin}/submissions/${nonexistent}/status`).set(actor).send(next)).status, code);
    }
    assert.equal((await Story.findById(sb)).status, 'SUBMITTED');
    assert.equal((await http.put('/fixture/settings-admitted').set(staff.desk)).status, 403);
    assert.equal((await http.put('/fixture/settings-admitted').set(staff.founder)).status, 204);
  });
  await t.test('challenge store permits one concurrent claim, no second use, no claim after expiry', async () => {
    const contact = await Contact.findById(a.id);
    const code = String(crypto.randomInt(100000, 1000000));
    const issued = await otp.issueReporterOtp(contact, contact.email, otp.LOGIN, code);
    const claim = () => otp.verifyReporterOtpChallenge(contact, contact.email, otp.LOGIN, code, issued.challengeId);
    const pair = await Promise.all([claim(), claim()]);
    assert.equal(pair.filter(x => x.ok).length, 1);
    assert.equal((await claim()).ok, false);
    const next = await otp.issueReporterOtp(contact, contact.email, otp.EMAIL_CHANGE, code);
    await Otp.updateOne({ _id: next._id }, { $set: { expiresAt: new Date(Date.now() - 1000) } });
    assert.equal((await otp.verifyReporterOtpChallenge(contact, contact.email, otp.EMAIL_CHANGE, code, next.challengeId)).ok, false);
  });
  await t.test('suspension, reactivation, expiry and logout do not restore old credentials', async () => {
    const session = await Sessions.findOne({ reporterId: b.id, revokedAt: null });
    assert.ok(session);
    const binding = { verified: true, reporterId: b.id, sessionId: String(session._id), portalAuthVersion: session.portalAuthVersion, expiresAt: session.expiresAt };
    assert.equal((await auth.validateExpressReporterSession(binding)).ok, true);
    const admitted = (who) => http.get('/fixture/session-admitted').set(who.headers);
    assert.equal((await admitted(b)).status, 204);
    const standing = `${admin}/reporters/${b.id}/status`;
    assert.equal((await http.post(standing).set(staff.founder).send({ status: 'suspended' })).status, 200);
    assert.equal(await Sessions.countDocuments({ reporterId: b.id, revokedAt: null }), 0);
    assert.equal((await auth.validateReporterSessionToken(b.token)).ok, false);
    assert.equal((await auth.validateExpressReporterSession(binding)).ok, false);
    assert.ok([401, 403].includes((await admitted(b)).status));
    assert.equal((await http.post(standing).set(staff.founder).send({ status: 'active' })).status, 200);
    assert.equal((await auth.validateReporterSessionToken(b.token)).ok, false);
    assert.equal((await auth.validateExpressReporterSession(binding)).ok, false);
    assert.equal((await admitted(b)).status, 401);
    const fresh = await login('two');
    assert.deepEqual(await ids(fresh), [sb]);
    assert.equal((await http.post(`${portal}/auth/logout`).set(fresh.headers)).status, 200);
    assert.equal((await auth.validateReporterSessionToken(fresh.token)).ok, false);
    assert.equal((await admitted(fresh)).status, 401);
    await Sessions.updateOne({ reporterId: a.id, revokedAt: null }, { $set: { expiresAt: new Date(Date.now() - 1000) } });
    assert.equal((await auth.validateReporterSessionToken(a.token)).ok, false);
  });
  await t.test('an established mailbox changes only through verified account flow; identity sync follows the account', async () => {
    const patch = (id, email) => http.patch(`${admin}/contacts/${id}`).set(staff.founder).send({ email });
    assert.equal((await patch(a.id, mail('new-one'))).body.code, 'VERIFIED_EMAIL_CHANGE_REQUIRED');
    const current = await login('one'), email = mail('new-one');
    const challenge = await http.post(portal + '/profile/email/request-change').set(current.headers).send({ email });
    assert.equal(challenge.status, 200);
    const confirmed = await http.post(portal + '/profile/email/confirm-change').set(current.headers).send({ email, otp: challenge.body.devCode });
    assert.equal(confirmed.status, 200);
    assert.equal((await auth.validateReporterSessionToken(current.token)).ok, false);
    const renewed = await login('new-one');
    assert.equal(renewed.id, a.id);
    assert.deepEqual(await ids(renewed), [sa]);
    assert.equal((await Story.findById(sa)).reporterEmail, email);
    assert.equal((await Story.findById(sb)).reporterEmail, mail('two'));
    const unused = await Contact.create({ email: mail('unused'), fullName: 'Directory fixture' });
    assert.equal((await patch(unused._id, email)).body.code, 'EMAIL_ALREADY_IN_USE');
    assert.equal((await patch(unused._id, mail('corrected'))).status, 200);
    const corrected = await Contact.findById(unused._id).lean();
    assert.equal(corrected.email, mail('corrected')); assert.equal(corrected.reporterKey, corrected.email);
    assert.equal(corrected.portalAuthVersion, 1); assert.equal(corrected.lastPortalLoginAt, null);
    await Contact.collection.updateOne({ _id: unused._id }, { $unset: { lastPortalLoginAt: '' } });
    assert.equal((await patch(unused._id, mail('uncertain'))).body.code, 'VERIFIED_EMAIL_CHANGE_REQUIRED');
  });
  await t.test('anonymous receipt does not acquire a portal owner; authenticated branded intake uses the session identity', async () => {
    const who = await login('two');
    const input = { name: 'Form contact', email: mail('new-one'), location: 'Test city', category: 'Civic Issue', headline: 'Fixture receipt', story: 'Synthetic report' };
    const publicForm = await http.post(compat + '/submissions').send(input);
    assert.equal(publicForm.status, 201);
    const publicDoc = await Story.findById(publicForm.body.item.id).lean();
    assert.ok(publicDoc.submittedByAccountId == null); assert.ok(publicDoc.reporterAccountId == null);
    const branded = await http.post(compat + '/submissions').set(who.headers).send(input);
    assert.equal(branded.status, 201);
    const own = await Story.findById(branded.body.item.id).lean();
    assert.equal(String(own.submittedByAccountId), b.id);
    assert.equal(String(own.reporterAccountId), b.id);
    assert.equal(own.reporterEmail, mail('two'));
    for (const receipt of [publicForm.body.item, branded.body.item]) {
      for (const key of ['email', 'contact', 'reporterId', 'reporterFeedback', 'internalComment', 'riskScore']) assert.equal(Object.hasOwn(receipt, key), false);
    }
    assert.deepEqual(await ids(who), [sb, branded.body.item.id].sort());
    const legacyReceipt = await http.post('/api/community/stories/submit').send({ ...input, reporterName: input.name, reporterEmail: input.email });
    assert.equal(legacyReceipt.status, 201);
    assert.ok(legacyReceipt.body.storyId);
    for (const key of ['reporterName', 'reporterType', 'reporterId', 'email', 'contact']) assert.equal(Object.hasOwn(legacyReceipt.body, key), false);
  });
  await t.test('ambiguous mailbox aliases cannot select a portal or staff-management identity', async () => {
    const { resolveReporterFromEmail } = require('../services/reporterPortalAccount');
    const { findReporterContactByIdentifier } = require('../services/reporterLookup.service');
    const account = await Contact.create({ fullName: 'Directory fixture', email: mail('unique') });
    assert.equal(String((await findReporterContactByIdentifier(account.email)).contact._id), String(account._id));
    await Contact.collection.insertOne({ email: mail('alternative'), emailLower: account.email });
    assert.equal((await findReporterContactByIdentifier(account.email)).contact, null);
    assert.equal(await resolveReporterFromEmail(account.email, { create: true }), null);
  });
  await require('./helpers/reporterPortalLifecycleState')(t, { Account: Contact, Session: Sessions, Otp, challenges: otp, sessions: auth });
});
