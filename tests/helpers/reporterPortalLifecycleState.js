// Called only inside the sterile, marker-verified reporter DB suite. Does not connect.
const assert = require('node:assert/strict');
const crypto = require('node:crypto');

module.exports = async function reporterPortalLifecycleState(t, { Account, Session, Otp, challenges, sessions }) {
  const makeAccount = () => Account.create({ fullName: 'Fixture', email: `${crypto.randomUUID()}@example.invalid` });
  await t.test('both challenge purposes have one consumable instance; stale cleanup cannot alter a newer or consumed instance', async () => {
    const account = await makeAccount();
    for (const purpose of [challenges.LOGIN, challenges.EMAIL_CHANGE]) {
      const email = purpose === challenges.LOGIN ? account.email : 'pending@example.invalid';
      const first = await challenges.issueReporterOtp(account, email, purpose, crypto.randomUUID());
      const code = crypto.randomUUID();
      const next = await challenges.issueReporterOtp(account, email, purpose, code);
      await challenges.cancelReporterOtp(first);
      const results = await Promise.all([1, 2].map(() => challenges.verifyReporterOtpChallenge(account, email, purpose, code, next.challengeId)));
      assert.equal(results.filter(result => result.ok).length, 1);
      await challenges.cancelReporterOtp(next);
      const row = await Otp.findById(next._id).lean();
      assert.equal(row.status, 'consumed');
      assert.equal(row.used, true);
      assert.ok(row.consumedAt);
      assert.equal(await Otp.countDocuments({ purpose, reporterId: account._id, status: 'active' }), 0);
    }
  });

  await t.test('standing advances atomically even when row cleanup fails; later generations do not revive previous rows', async t => {
    const account = await makeAccount();
    const old = await sessions.createReporterSession(account);
    const cleanup = t.mock.method(Session, 'updateMany', async () => { throw new Error('synthetic cleanup interruption'); });
    const blocked = await sessions.updateReporterStanding(account._id, { $set: { status: 'suspended' } }, 'suspended');
    assert.equal(blocked.portalAuthVersion, account.portalAuthVersion + 1);
    assert.equal((await Account.findById(account._id)).status, 'suspended');
    assert.equal((await sessions.validateReporterSessionToken(old.token)).ok, false);
    cleanup.mock.restore();
    const active = await sessions.updateReporterStanding(account._id, { $set: { status: 'active' } }, 'reactivated');
    const current = await sessions.createReporterSession(active);
    await sessions.revokeOlderReporterSessions(blocked, 'delayed_cleanup');
    assert.ok((await Session.findById(old.session._id)).revokedAt);
    assert.equal((await Session.findById(current.session._id)).revokedAt, null);
    assert.equal((await sessions.validateReporterSessionToken(old.token)).ok, false);
  });

  await t.test('logout revokes the independently presented cookie, bearer and Express session rows only', async () => {
    const account = await makeAccount();
    const [cookie, bearer, express, unrelated] = await Promise.all([1, 2, 3, 4].map(() => sessions.createReporterSession(account)));
    await sessions.logoutReporterCredentials([cookie.token, bearer.token], {
      verified: true, reporterId: String(account._id), sessionId: String(express.session._id),
      portalAuthVersion: account.portalAuthVersion, expiresAt: express.expiresAt,
    });
    assert.equal(await Session.countDocuments({ reporterId: account._id, revokedReason: 'logout' }), 3);
    assert.equal((await Session.findById(unrelated.session._id)).revokedAt, null);
  });

  await t.test('absent auth fields on historical contacts do not become persisted authority through login, standing or sync', async () => {
    const { resolveReporterFromEmail, isPortalAccountEnabled } = require('../../services/reporterPortalAccount');
    const { upsertReporterContactFromPayload } = require('../../services/reporterContactService');
    for (const field of ['portalAuthVersion', 'portalAccessEnabled', 'status']) {
      const account = await makeAccount();
      const sess = await sessions.createReporterSession(account);
      const binding = { verified: true, reporterId: String(account._id), sessionId: String(sess.session._id),
        expiresAt: sess.expiresAt, portalAuthVersion: sess.session.portalAuthVersion };
      await Account.updateOne({ _id: account._id }, { $unset: { [field]: 1 } });
      // create:true must not provision an existing ambiguous/incomplete row.
      assert.equal(isPortalAccountEnabled(await resolveReporterFromEmail(account.email, { create: true })), false);
      assert.equal((await sessions.validateExpressReporterSession(binding)).ok, false);
      assert.equal((await sessions.validateReporterSessionToken(sess.token)).ok, false);
      await upsertReporterContactFromPayload({ email: account.email, languages: ['English'], portalAccessEnabled: true, portalAuthVersion: 0 });
      assert.equal((await Account.findById(account._id).lean())[field], undefined);
      if (field === 'portalAuthVersion') {
        await sessions.updateReporterStanding(account._id, { $set: { status: 'active' } }, 'standing_active');
        assert.equal((await Account.findById(account._id).lean()).portalAuthVersion, undefined);
      }
    }
  });
};
