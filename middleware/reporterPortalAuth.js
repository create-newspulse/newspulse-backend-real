const { getEffectiveCommunityAccessState } = require('../services/communityAccessToggleService');
const { canonicalMailbox, isDbReady } = require('../services/reporterPortalAccount');
const {
  isReporterSessionToken, validateReporterSessionToken, validateExpressReporterSession, validateLegacyReporterToken,
} = require('../services/reporterPortalSessionService');

const REPORTER_PORTAL_COOKIE_NAME = 'reporter_portal_session';
const REPORTER_PORTAL_LOGIN_CHALLENGE_COOKIE_NAME = 'reporter_portal_login_challenge';

function getBearerToken(req) {
  const value = String(req.headers?.authorization || '');
  return /^Bearer /i.test(value) ? value.slice(7).trim() || null : null;
}

function getReporterPortalCookieToken(req) {
  return String(req.cookies?.[REPORTER_PORTAL_COOKIE_NAME] || '').trim() || null;
}

function getReporterLoginChallengeCookieToken(req) {
  return String(req.cookies?.[REPORTER_PORTAL_LOGIN_CHALLENGE_COOKIE_NAME] || '').trim() || null;
}

function getReporterPortalToken(req) {
  return getBearerToken(req) || getReporterPortalCookieToken(req);
}

async function requireReporterPortalOpen(req, res, next) {
  try {
    const state = await getEffectiveCommunityAccessState();
    req.reporterPortalState = state;
    if (state && (state.reporterPortalClosed || state.allowMyStoriesPortal === false || state.reporterPortalEnabled === false)) {
      return res.status(503).json({ ok: false, code: 'REPORTER_PORTAL_CLOSED', message: 'Reporter Portal is currently closed.' });
    }
    return next();
  } catch (error) { return next(error); }
}

function deny(req, res, reason) {
  if (reason === 'unavailable') return res.status(503).json({ ok: false, code: 'REPORTER_AUTH_UNAVAILABLE', message: 'Reporter authentication unavailable.' });
  if (reason === 'disabled') return res.status(403).json({ ok: false, code: 'REPORTER_PORTAL_FORBIDDEN', message: 'Reporter portal access is disabled for this account.' });
  if (reason === 'expired') return res.status(401).json({ ok: false, code: 'SESSION_EXPIRED', message: 'Session expired. Request a new verification code.' });
  const legacyList = /\/api\/community-reporter\/my-stories(?:$|\/|\?)/i.test(String(req.originalUrl || ''));
  return res.status(401).json({ ok: false, code: legacyList ? 'REPORTER_SESSION_REQUIRED' : 'REPORTER_SESSION_MISSING', message: 'Reporter session missing or expired.' });
}

async function requireReporterPortalAuth(req, res, next) {
  try {
    const bearer = getBearerToken(req);
    const token = bearer || getReporterPortalCookieToken(req);
    const binding = req.session?.reporter;
    if (!token && !binding) return deny(req, res, 'missing');
    if (!isDbReady()) return deny(req, res, 'unavailable');
    let result;
    let authModel;
    if (token) {
      const opaque = isReporterSessionToken(token);
      authModel = `${bearer ? 'bearer' : 'cookie'}-${opaque ? 'session' : 'token'}`;
      result = opaque ? await validateReporterSessionToken(token) : await validateLegacyReporterToken(token);
    } else {
      authModel = 'session';
      result = await validateExpressReporterSession(binding);
    }
    if (!result.ok) return deny(req, res, result.reason);
    const { reporter } = result;
    req._reporterPortalDoc = reporter;
    req.reporterPortalSession = result.session || null;
    req.reporterPortalTokenPayload = result.payload;
    req.reporterPortalAuthModel = authModel;
    req.reporterPortal = {
      reporterId: String(reporter._id), email: canonicalMailbox(reporter), fullName: reporter.fullName || 'Reporter',
      reporterType: reporter.reporterType || 'community', verificationLevel: reporter.verificationLevel || 'community_default',
      portalAccessEnabled: true, portalAuthVersion: reporter.portalAuthVersion, status: reporter.status, verified: true,
    };
    return next();
  } catch (_) {
    return deny(req, res, 'unavailable');
  }
}

function optionalReporterPortalAuth(req, res, next) {
  return (getReporterPortalToken(req) || req.session?.reporter) ? requireReporterPortalAuth(req, res, next) : next();
}

module.exports = {
  getBearerToken, getReporterLoginChallengeCookieToken, getReporterPortalCookieToken, getReporterPortalToken,
  REPORTER_PORTAL_COOKIE_NAME, REPORTER_PORTAL_LOGIN_CHALLENGE_COOKIE_NAME,
  optionalReporterPortalAuth, requireReporterPortalAuth, requireReporterPortalOpen,
};
