const crypto = require('crypto');
const bcrypt = require('bcrypt');
const OtpToken = require('../models/OtpToken');
const { isAccountId, isGeneration } = require('./reporterPortalAccount');

const LOGIN = 'reporter_portal_login';
const EMAIL_CHANGE = 'reporter_portal_email_change';
const LIFETIME_MS = 10 * 60 * 1000;

// One writable slot per account, purpose and generation. The built-in unique _id
// serializes resends even on standalone MongoDB with automatic index creation off.
function slot(reporter, purpose) {
  if (!isAccountId(reporter?._id) || !isGeneration(reporter.portalAuthVersion) || ![LOGIN, EMAIL_CHANGE].includes(purpose)) {
    throw new Error('Invalid reporter challenge scope');
  }
  const reporterId = String(reporter._id);
  const portalAuthVersion = reporter.portalAuthVersion;
  const _id = crypto.createHash('sha256').update(`${purpose}:${reporterId}:${portalAuthVersion}`).digest('hex').slice(0, 24);
  return { _id, reporterId, purpose, portalAuthVersion };
}

function resolveOtpChallengeStatus(challenge, now = new Date()) {
  if (!challenge) return 'missing';
  if (challenge.used === true || challenge.consumedAt || challenge.status === 'consumed') return 'consumed';
  if (challenge.replacedAt || challenge.replacedByChallengeId || challenge.status === 'replaced') return 'replaced';
  if (challenge.expiredAt || challenge.status === 'expired' || !(new Date(challenge.expiresAt).getTime() > now.getTime())) return 'expired';
  return challenge.status === 'active' && challenge.used === false ? 'active' : 'invalid';
}

async function issueReporterOtp(reporter, email, purpose, code) {
  const scope = slot(reporter, purpose);
  const codeHash = await bcrypt.hash(code, 10);
  const createdAt = new Date();
  const challenge = {
    ...scope, email, codeHash, challengeId: crypto.randomUUID(),
    createdAt, expiresAt: new Date(createdAt.getTime() + LIFETIME_MS),
    status: 'active', used: false, verificationAttempts: 0, consumedAt: null,
    expiredAt: null, replacedAt: null, replacedByChallengeId: null,
  };
  const { _id, ...fields } = challenge;
  let previous;
  try {
    previous = await OtpToken.findOneAndUpdate(scope, { $set: fields }, { upsert: true, new: false, lean: true });
  } catch (error) {
    if (error?.code !== 11000) throw error;
    // Concurrent first issuance: rotate only a row with this exact scope.
    previous = await OtpToken.findOneAndUpdate(scope, { $set: fields }, { new: false, lean: true });
    if (!previous) throw error;
  }
  if (previous) {
    // Terminal history is for a helpful resend error only. It is never an auth candidate.
    const priorState = resolveOtpChallengeStatus(previous);
    try {
      await OtpToken.create({
        email: previous.email, purpose, reporterId: scope.reporterId, portalAuthVersion: scope.portalAuthVersion,
        codeHash: previous.codeHash, challengeId: previous.challengeId, createdAt: previous.createdAt, expiresAt: previous.expiresAt,
        status: priorState === 'consumed' ? 'consumed' : priorState === 'expired' ? 'expired' : 'replaced',
        used: previous.used, consumedAt: previous.consumedAt, expiredAt: previous.expiredAt,
        replacedAt: createdAt, replacedByChallengeId: challenge.challengeId,
      });
    } catch (_) {
      // Diagnostic history is not a prerequisite for delivery or single use.
      console.warn('[reporter-auth] previous challenge history unavailable');
    }
  }
  return challenge;
}

function getReporterOtp(reporter, email, purpose) {
  return OtpToken.findOne({ ...slot(reporter, purpose), email }, null, { lean: true });
}

function activeInstance(challenge) {
  const { _id, email, purpose, reporterId, portalAuthVersion, challengeId, codeHash } = challenge;
  return {
    _id, email, purpose, reporterId, portalAuthVersion, challengeId, codeHash,
    status: 'active', used: false, consumedAt: null, expiredAt: null, replacedAt: null, replacedByChallengeId: null,
  };
}

async function cancelReporterOtp(challenge) {
  if (challenge) await OtpToken.updateOne(activeInstance(challenge), { $set: { status: 'expired', expiredAt: new Date() } });
}

async function verifyReporterOtpChallenge(reporter, email, purpose, otp, requiredChallengeId) {
  const challenge = await getReporterOtp(reporter, email, purpose);
  const state = resolveOtpChallengeStatus(challenge);
  if (state !== 'active') return { ok: false, reason: state };
  if (requiredChallengeId && requiredChallengeId !== challenge.challengeId) return { ok: false, reason: 'replaced' };
  if (!await bcrypt.compare(otp, challenge.codeHash)) {
    const replaced = await OtpToken.find({
      email, purpose, reporterId: reporter._id, portalAuthVersion: reporter.portalAuthVersion,
      status: 'replaced', expiresAt: { $gt: new Date() },
    }).sort({ createdAt: -1 }).limit(3);
    for (const prior of replaced) {
      if (await bcrypt.compare(otp, prior.codeHash)) return { ok: false, reason: 'replaced' };
    }
    return { ok: false, reason: 'invalid' };
  }

  // Bcrypt can outlive both the deadline and this particular issuance. Only
  // the conditional write grants verification; also check Mongo's write-time clock.
  const now = new Date();
  const consumed = await OtpToken.findOneAndUpdate({
    ...activeInstance(challenge), expiresAt: { $gt: now }, $expr: { $gt: ['$expiresAt', '$$NOW'] },
  }, { $set: { used: true, consumedAt: now, status: 'consumed' } }, { new: true });
  if (consumed) return { ok: true, challenge: consumed };
  const current = await getReporterOtp(reporter, email, purpose);
  const reason = resolveOtpChallengeStatus(current);
  return { ok: false, reason: current && current.challengeId !== challenge.challengeId ? 'replaced' : reason === 'active' ? 'invalid' : reason };
}

module.exports = { LOGIN, EMAIL_CHANGE, cancelReporterOtp, getReporterOtp, issueReporterOtp, resolveOtpChallengeStatus, verifyReporterOtpChallenge };
