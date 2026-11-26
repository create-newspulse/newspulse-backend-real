const crypto = require('crypto');
const jwt = require('jsonwebtoken');

const ReporterSession = require('../models/ReporterSession');
const ReporterContact = require('../models/ReporterContact');
const { normalizeEmail } = require('../lib/normalizeEmail');
const {
  canonicalMailbox, currentAccountFilter, isAccountId, isDbReady, isGeneration, isPortalAccountEnabled,
} = require('./reporterPortalAccount');

const REPORTER_SESSION_TOKEN_PREFIX = 'rps_';
const DEFAULT_REPORTER_SESSION_DURATION_MS = 24 * 60 * 60 * 1000;

function parseDurationMs(value, fallbackMs = DEFAULT_REPORTER_SESSION_DURATION_MS) {
  const raw = String(value || '').trim().toLowerCase();
  if (!raw) return fallbackMs;

  if (/^\d+$/.test(raw)) return Math.max(1, Number(raw)) * 1000;

  const match = raw.match(/^(\d+(?:\.\d+)?)(ms|s|m|h|d)$/);
  if (!match) return fallbackMs;

  const amount = Number(match[1]);
  if (!Number.isFinite(amount) || amount <= 0) return fallbackMs;

  const unit = match[2];
  const multipliers = {
    ms: 1,
    s: 1000,
    m: 60 * 1000,
    h: 60 * 60 * 1000,
    d: 24 * 60 * 60 * 1000,
  };
  return Math.max(1, Math.floor(amount * multipliers[unit]));
}

function getReporterSessionExpiresIn() {
  return String(process.env.REPORTER_PORTAL_SESSION_EXPIRES_IN || process.env.REPORTER_PORTAL_JWT_EXPIRES_IN || '24h').trim() || '24h';
}

function getReporterSessionDurationMs() {
  return parseDurationMs(getReporterSessionExpiresIn());
}

function getReporterSessionExpiresAt(now = new Date()) {
  return new Date(now.getTime() + getReporterSessionDurationMs());
}

function generateReporterSessionToken() {
  return `${REPORTER_SESSION_TOKEN_PREFIX}${crypto.randomBytes(32).toString('base64url')}`;
}

function isReporterSessionToken(token) {
  return String(token || '').startsWith(REPORTER_SESSION_TOKEN_PREFIX);
}

function hashReporterSessionToken(token) {
  return ReporterSession.hashToken(token);
}

function getClientIp(req) {
  return String(
    req?.headers?.['x-forwarded-for']?.split(',')[0]?.trim()
    || req?.ip
    || req?.socket?.remoteAddress
    || ''
  );
}

function buildReporterSessionPayload(session) {
  const expiresAt = session?.expiresAt ? new Date(session.expiresAt) : null;
  return {
    sub: session?.reporterId ? String(session.reporterId) : null,
    reporterId: session?.reporterId ? String(session.reporterId) : null,
    email: normalizeEmail(session?.email) || null,
    portalAuthVersion: session?.portalAuthVersion,
    type: 'reporter_portal_session',
    exp: expiresAt ? Math.floor(expiresAt.getTime() / 1000) : undefined,
  };
}

async function createReporterSession(reporter, options = {}) {
  if (!isDbReady() || !isAccountId(reporter?._id) || !isPortalAccountEnabled(reporter)
    || !isGeneration(reporter.portalAuthVersion) || !canonicalMailbox(reporter)) throw new Error('Inactive reporter account');
  const token = generateReporterSessionToken();
  const expiresAt = options.expiresAt || getReporterSessionExpiresAt(options.now || new Date());
  const session = await ReporterSession.create({
    reporterId: reporter._id,
    email: normalizeEmail(reporter.email || reporter.emailLower),
    tokenHash: hashReporterSessionToken(token),
    portalAuthVersion: reporter.portalAuthVersion,
    expiresAt,
    lastSeenAt: options.now || new Date(),
    userAgent: options.req?.get ? String(options.req.get('user-agent') || '').slice(0, 500) || null : null,
    ipAddress: getClientIp(options.req) || null,
  });

  // A suspension may have completed (including its row cleanup) before this insert.
  const current = await validateAccount(buildReporterSessionPayload(session));
  if (!current.ok || !(new Date(expiresAt).getTime() > Date.now())) {
    await revokeReporterSessionToken(token, 'issuance_invalidated');
    throw new Error('Reporter session issuance invalidated');
  }
  return { token, session, expiresAt, reporter: current.reporter };
}

async function validateAccount(payload) {
  if (!isDbReady()) return { ok: false, reason: 'unavailable' };
  const id = payload?.reporterId ?? payload?.sub;
  if (!isAccountId(id) || !isGeneration(payload.portalAuthVersion)
    || (payload.sub != null && String(id) !== String(payload.sub))) return { ok: false, reason: 'invalid' };
  const reporter = await ReporterContact.findById(id, null, { lean: true });
  if (!reporter || String(reporter._id) !== String(id) || reporter.portalAuthVersion !== payload.portalAuthVersion
    || !canonicalMailbox(reporter) || (payload.email && canonicalMailbox(reporter) !== normalizeEmail(payload.email))) {
    return { ok: false, reason: 'missing' };
  }
  if (!isPortalAccountEnabled(reporter)) return { ok: false, reason: 'disabled' };
  return { ok: true, reporter };
}

async function validateDurableSession(filter) {
  if (!isDbReady()) return { ok: false, reason: 'unavailable' };
  const session = await ReporterSession.findOne(filter, null, { lean: true });
  if (!session) return { ok: false, reason: 'missing' };
  if (session.revokedAt != null) return { ok: false, reason: 'revoked' };
  if (!(new Date(session.expiresAt).getTime() > Date.now())) return { ok: false, reason: 'expired' };
  const payload = buildReporterSessionPayload(session);
  const current = await validateAccount(payload);
  if (!current.ok) return current;
  const now = new Date();
  const touched = await ReporterSession.findOneAndUpdate({
    ...filter, _id: session._id, reporterId: session.reporterId, portalAuthVersion: session.portalAuthVersion,
    revokedAt: null, expiresAt: { $gt: now }, $expr: { $gt: ['$expiresAt', '$$NOW'] },
  }, { $max: { lastSeenAt: now } }, { new: true });
  if (!touched || !(new Date(touched.expiresAt).getTime() > Date.now())) return { ok: false, reason: 'expired' };
  return { ok: true, session: touched, payload, reporter: current.reporter };
}

function validateReporterSessionToken(token) {
  if (!isReporterSessionToken(token)) return { ok: false, reason: 'format' };
  return validateDurableSession({ tokenHash: hashReporterSessionToken(token) });
}

function expressSessionSelector(binding) {
  if (binding?.verified !== true || !isAccountId(binding.sessionId) || !isAccountId(binding.reporterId)
    || !isGeneration(binding.portalAuthVersion)) return null;
  return { _id: binding.sessionId, reporterId: binding.reporterId, portalAuthVersion: binding.portalAuthVersion };
}

async function validateExpressReporterSession(binding) {
  const filter = expressSessionSelector(binding);
  if (!filter) return { ok: false, reason: 'missing' };
  if (!(new Date(binding.expiresAt).getTime() > Date.now())) return { ok: false, reason: 'expired' };
  const result = await validateDurableSession(filter);
  if (result.ok && new Date(binding.expiresAt).getTime() !== new Date(result.session.expiresAt).getTime()) {
    return { ok: false, reason: 'invalid' };
  }
  return result;
}

function decodeLegacyReporterToken(token) {
  const secret = String(process.env.JWT_SECRET || '').trim();
  if (!secret) return null;
  try {
    const payload = jwt.verify(token, secret, { algorithms: ['HS256'] });
    return payload.type === 'reporter_portal' && Number.isSafeInteger(payload.exp) && new Date(payload.exp * 1000).getTime() > Date.now()
      ? payload : null;
  } catch (_error) { return null; }
}

async function validateLegacyReporterToken(token) {
  const payload = decodeLegacyReporterToken(token);
  if (!payload) return { ok: false, reason: 'invalid' };
  const result = await validateAccount(payload);
  return result.ok && payload.exp * 1000 <= Date.now() ? { ok: false, reason: 'expired' } : { ...result, payload };
}

async function revokeReporterSessionToken(token, reason = 'logout') {
  if (!isReporterSessionToken(token)) return;
  return revokeRows({ tokenHash: hashReporterSessionToken(token) }, reason);
}

function revokeRows(filter, reason) {
  return ReporterSession.updateMany({ ...filter, revokedAt: null }, { $set: { revokedAt: new Date(), revokedReason: reason } });
}

async function revokeOlderReporterSessions(account, reason) {
  // The account generation is authoritative, even if cleanup fails or a newer
  // generation logs in before cleanup. Never mark newer sessions revoked.
  try {
    await revokeRows({ reporterId: account._id, portalAuthVersion: { $lt: account.portalAuthVersion } }, reason);
  } catch (_) {
    console.warn('[reporter-auth] prior generation invalidated; session row cleanup failed');
  }
}

async function logoutReporterCredentials(tokens, binding) {
  const selector = expressSessionSelector(binding);
  const presented = new Set(tokens.filter(Boolean));
  if ((presented.size || selector) && !isDbReady()) throw new Error('Session store unavailable');
  let modified = selector ? (await revokeRows(selector, 'logout')).modifiedCount : 0;
  for (const token of presented) {
    if (isReporterSessionToken(token)) {
      modified += (await revokeReporterSessionToken(token)).modifiedCount;
    } else {
      const result = await validateLegacyReporterToken(token);
      if (!result.ok) continue;
      const changed = await ReporterContact.findOneAndUpdate(currentAccountFilter(result.reporter),
        { $inc: { portalAuthVersion: 1 } }, { new: true });
      if (changed) {
        modified++;
        await revokeOlderReporterSessions(changed, 'logout');
      }
    }
  }
  return modified > 0;
}

async function updateReporterStanding(id, update, reason) {
  // Changing standing and cutting off every existing credential are a single write.
  const account = await ReporterContact.findOneAndUpdate({ _id: id, portalAuthVersion: { $gte: 0, $lt: Number.MAX_SAFE_INTEGER } }, {
    ...update, $inc: { ...update.$inc, portalAuthVersion: 1 },
  }, { new: true, lean: true });
  if (account) await revokeOlderReporterSessions(account, reason);
  // A standing edit can still disable a legacy contact; it must never bootstrap
  // a missing generation by applying $inc to a field that does not exist.
  return account || ReporterContact.findOneAndUpdate({ _id: id, portalAuthVersion: null }, update, { new: true, lean: true });
}

module.exports = {
  REPORTER_SESSION_TOKEN_PREFIX,
  buildReporterSessionPayload,
  createReporterSession,
  getReporterSessionDurationMs,
  getReporterSessionExpiresAt,
  getReporterSessionExpiresIn,
  hashReporterSessionToken,
  isReporterSessionToken,
  parseDurationMs,
  revokeReporterSessionToken,
  logoutReporterCredentials,
  revokeOlderReporterSessions,
  updateReporterStanding,
  validateExpressReporterSession,
  validateLegacyReporterToken,
  validateReporterSessionToken,
};