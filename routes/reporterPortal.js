const express = require('express');
const { safeSecurityLog } = require('../lib/securityLog');
const session = require('express-session');
const crypto = require('crypto');
const jwt = require('jsonwebtoken');
const mongoose = require('mongoose');
const { createExpressSessionStore } = require('../lib/expressSessionStore');
const { readCommunityStoryLanguage } = require('../middleware/lang');

const CommunitySubmission = require('../models/CommunitySubmission');
const { ownedSubmissionFilter: buildReporterOwnershipFilter, authenticatedOwnerFields, reporterStoryFields } = require('../services/reporterSubmissionAccess');
const { allowOwnerDrafts } = require('../services/reporterDraftScope');
const draftWrite = require('../services/reporterDraftWrite');
const {
  PUBLICATION_STATUSES, getCommunityReviewStatus, isPendingReview, matchesReporterStoryFilters,
  reporterStoryState, resolveCommunityStoryPublications,
} = require('../services/communityStoryPublication');
const ReporterContact = require('../models/ReporterContact');
const ActivityLog = require('../models/ActivityLog');
const {
  classifyAndWrapMailerError,
  REPORTER_OTP_MAIL_SCOPE,
  sendMail,
  getTransporter,
  getMailerStatus,
} = require('../lib/mailer');
const { sendEmail: sendEmailStub } = require('../lib/emailStub');
const { normalizeEmail } = require('../lib/normalizeEmail');
const {
  COMMUNITY_REPORTER_CATEGORIES,
  extractSubmissionAttachments,
  inferSubmissionDeskMetadata,
  normalizeCommunityReporterCategory,
} = require('../services/communitySubmissionWorkflow');
const {
  requireReporterPortalAuth,
  requireReporterPortalOpen,
  REPORTER_PORTAL_COOKIE_NAME,
  REPORTER_PORTAL_LOGIN_CHALLENGE_COOKIE_NAME,
} = require('../middleware/reporterPortalAuth');
const {
  createReporterSession,
  getReporterSessionDurationMs,
  logoutReporterCredentials,
  revokeOlderReporterSessions,
} = require('../services/reporterPortalSessionService');
const {
  LOGIN: REPORTER_PORTAL_OTP_PURPOSE, EMAIL_CHANGE: REPORTER_PORTAL_EMAIL_CHANGE_OTP_PURPOSE,
  cancelReporterOtp, getReporterOtp, issueReporterOtp, resolveOtpChallengeStatus, verifyReporterOtpChallenge,
} = require('../services/reporterPortalOtpService');
const {
  canonicalMailbox, currentAccountFilter, findMailboxCandidates, isAccountId, isDbReady, isPortalAccountEnabled, resolveReporterFromEmail,
} = require('../services/reporterPortalAccount');

const router = express.Router();

const REPORTER_PORTAL_MAIL_SCOPE = REPORTER_OTP_MAIL_SCOPE;
const OTP_REQUEST_RATE_LIMIT = { windowMs: 15 * 60 * 1000, maxAttempts: 8 };
const OTP_VERIFY_RATE_LIMIT = { windowMs: 10 * 60 * 1000, maxAttempts: 10 };
const REPORTER_AUTH_REQUEST_BURST_WINDOW_MS = 5 * 1000;
const otpRequestAttempts = new Map();
const otpVerifyAttempts = new Map();
const reporterAuthRequestBursts = new Map();

function getReporterSessionSecret() {
  return String(process.env.REPORTER_PORTAL_SESSION_SECRET || process.env.REPORTER_SESSION_SECRET || process.env.JWT_SECRET || '').trim();
}

function resolveReporterCookieDomainFromHost(hostname) {
  const normalized = String(hostname || '').trim().toLowerCase();
  if (!normalized) return null;
  if (normalized === 'newspulse.co.in' || normalized.endsWith('.newspulse.co.in')) return '.newspulse.co.in';
  return null;
}

function getConfiguredReporterCookieDomain() {
  const candidates = [
    process.env.REPORTER_PORTAL_BASE_URL,
    process.env.APP_BASE_URL,
    process.env.SITE_URL,
    process.env.PUBLIC_BASE_URL,
    process.env.RENDER_EXTERNAL_URL,
  ].filter(Boolean);

  for (const candidate of candidates) {
    try {
      const parsed = new URL(String(candidate));
      const domain = resolveReporterCookieDomainFromHost(parsed.hostname);
      if (domain) return domain;
    } catch (_) {}
  }

  return isProductionLike() ? '.newspulse.co.in' : null;
}

function getRequestHostname(req) {
  const forwardedHost = String(req?.get('x-forwarded-host') || '').trim();
  if (forwardedHost) {
    return forwardedHost.split(',')[0].trim().split(':')[0].trim().toLowerCase();
  }

  const host = String(req?.get('Host') || '').trim();
  if (host) {
    return host.split(':')[0].trim().toLowerCase();
  }

  try {
    const origin = String(req?.get('Origin') || '').trim();
    if (origin) return new URL(origin).hostname.trim().toLowerCase();
  } catch (_) {}

  return '';
}

function resolveReporterCookieDomainForRequest(req) {
  const requestDomain = resolveReporterCookieDomainFromHost(getRequestHostname(req));
  if (requestDomain) return requestDomain;

  const configuredDomain = getConfiguredReporterCookieDomain();
  if (!configuredDomain) return null;

  const normalizedConfigured = String(configuredDomain).replace(/^\./, '').toLowerCase();
  const hostname = getRequestHostname(req);
  if (!hostname) return configuredDomain;
  if (hostname === normalizedConfigured || hostname.endsWith(`.${normalizedConfigured}`)) return configuredDomain;
  return null;
}

function isLoopbackHostname(hostname) {
  return /^(localhost|127\.0\.0\.1)$/i.test(String(hostname || '').trim());
}

function buildLoopbackCanonicalUrl(req) {
  try {
    const origin = String(req.get('Origin') || '').trim();
    const host = String(req.get('Host') || '').trim();
    if (!origin || !host) return null;

    const originUrl = new URL(origin);
    const requestHost = host.split(':')[0];
    const requestPort = host.includes(':') ? host.split(':').slice(1).join(':') : '';
    const originHost = String(originUrl.hostname || '').trim();
    const protocol = String(req.get('x-forwarded-proto') || originUrl.protocol || (req.secure ? 'https:' : 'http:')).trim();

    if (!isLoopbackHostname(originHost) || !isLoopbackHostname(requestHost)) return null;
    if (originHost.toLowerCase() === requestHost.toLowerCase()) return null;

    return `${protocol}//${originHost}${requestPort ? `:${requestPort}` : ''}${req.originalUrl || req.url}`;
  } catch (_) {
    return null;
  }
}

function getReporterSessionCookieConfig() {
  return {
    httpOnly: true,
    sameSite: 'lax',
    secure: false,
    path: '/',
    maxAge: getReporterSessionDurationMs(),
  };
}

function createReporterSessionMiddleware(options = {}) {
  const cookie = getReporterSessionCookieConfig();
  const storeOptions = {
    prefix: options.prefix,
    productionLike: options.productionLike,
    ttlMs: cookie.maxAge,
  };
  if (Object.prototype.hasOwnProperty.call(options, 'redisClient')) {
    storeOptions.client = options.redisClient;
  }
  const store = createExpressSessionStore(storeOptions);

  return session({
    name: 'reporter_portal.sid',
    secret: getReporterSessionSecret() || 'reporter-portal-dev-session-secret',
    resave: false,
    saveUninitialized: false,
    proxy: true,
    cookie,
    ...(store ? { store } : {}),
  });
}

const reporterSessionMiddleware = createReporterSessionMiddleware();

function isHttpsRequest(req) {
  return !!(req && (req.secure || String(req.get('x-forwarded-proto') || '').toLowerCase() === 'https'));
}

function getReporterRequestOriginProtocol(req) {
  const forwardedProto = String(req?.get('x-forwarded-proto') || '').trim().toLowerCase();
  if (forwardedProto) return forwardedProto.split(',')[0].trim() || null;
  if (req?.secure) return 'https';

  for (const header of ['Origin', 'Referer']) {
    try {
      const value = String(req?.get(header) || '').trim();
      if (!value) continue;
      const url = new URL(value);
      return String(url.protocol || '').replace(/:$/, '').trim().toLowerCase() || null;
    } catch (_) {}
  }

  return null;
}

function isLocalhostRequest(req) {
  const hostname = getRequestHostname(req);
  if (isLoopbackHostname(hostname)) return true;

  for (const header of ['Origin', 'Referer']) {
    try {
      const value = String(req?.get(header) || '').trim();
      if (!value) continue;
      if (isLoopbackHostname(new URL(value).hostname)) return true;
    } catch (_) {}
  }

  return false;
}

function shouldUseSecureReporterCookies(req) {
  if (isLocalhostRequest(req)) return false;
  if (isHttpsRequest(req)) return true;
  return getReporterRequestOriginProtocol(req) === 'https';
}

function ensureReporterSessionProxyProtocol(req, secure) {
  if (!secure || !req?.headers) return;
  const current = String(req.headers['x-forwarded-proto'] || '').trim().toLowerCase();
  if (current) return;
  req.headers['x-forwarded-proto'] = 'https';
}

function getReporterPortalCookieOptions(req, expiresAt) {
  const maxAge = expiresAt ? Math.max(new Date(expiresAt).getTime() - Date.now(), 0) : undefined;
  const domain = resolveReporterCookieDomainForRequest(req);
  const secure = shouldUseSecureReporterCookies(req);
  return {
    httpOnly: true,
    sameSite: secure ? 'none' : 'lax',
    secure,
    path: '/',
    ...(domain ? { domain } : {}),
    ...(maxAge !== undefined ? { maxAge } : {}),
    ...(expiresAt ? { expires: expiresAt } : {}),
  };
}

function syncReporterSessionCookieForRequest(req) {
  if (!req?.session?.cookie) return;
  const cookie = req.session.cookie;
  const domain = resolveReporterCookieDomainForRequest(req);
  const secure = shouldUseSecureReporterCookies(req);

  ensureReporterSessionProxyProtocol(req, secure);

  cookie.httpOnly = true;
  cookie.sameSite = secure ? 'none' : 'lax';
  cookie.secure = secure;
  cookie.path = '/';
  const deadline = req.session.reporter?.expiresAt || req.session.reporterAuthChallenge?.expiresAt;
  cookie.maxAge = deadline ? Math.max(0, new Date(deadline).getTime() - Date.now()) : getReporterSessionDurationMs();

  if (domain) cookie.domain = domain;
  else delete cookie.domain;
}

function describeReporterCookieOptions(options) {
  return {
    domain: options?.domain || null,
    path: options?.path || '/',
    sameSite: options?.sameSite || null,
    secure: options?.secure === true,
    httpOnly: options?.httpOnly !== false,
    maxAge: options?.maxAge ?? null,
  };
}

function setReporterPortalSessionCookie(res, req, token, expiresAt) {
  const options = getReporterPortalCookieOptions(req, expiresAt);
  res.cookie(REPORTER_PORTAL_COOKIE_NAME, token, options);
  return options;
}

function clearReporterPortalSessionCookie(res, req) {
  res.clearCookie(REPORTER_PORTAL_COOKIE_NAME, getReporterPortalCookieOptions(req));
}

function getReporterBearerToken(req) {
  const auth = String(req?.headers?.authorization || '');
  if (!auth.toLowerCase().startsWith('bearer ')) return null;
  const token = auth.slice(7).trim();
  return token || null;
}

function getReporterPortalCookieToken(req) {
  const cookieToken = req && req.cookies ? req.cookies[REPORTER_PORTAL_COOKIE_NAME] : null;
  const token = String(cookieToken || '').trim();
  return token || null;
}

function getReporterPortalTokenDetails(req) {
  const bearerToken = getReporterBearerToken(req);
  if (bearerToken) return { token: bearerToken, authModel: 'bearer-token' };

  const cookieToken = getReporterPortalCookieToken(req);
  if (cookieToken) return { token: cookieToken, authModel: 'cookie-token' };

  return { token: null, authModel: 'none' };
}

function buildReporterLoginChallengeToken(challenge) {
  const secret = getReporterSessionSecret();
  if (!secret) throw new Error('Reporter session secret missing');

  return jwt.sign(
    {
      type: 'reporter_portal_login_challenge',
      challengeId: String(challenge?.challengeId || challenge?._id || ''),
      reporterId: String(challenge.reporterId),
      purpose: challenge?.purpose || REPORTER_PORTAL_OTP_PURPOSE,
      exp: Math.floor(new Date(challenge.expiresAt).getTime() / 1000),
    },
    secret
  );
}

function getReporterLoginChallengeToken(req) {
  return String(req?.cookies?.[REPORTER_PORTAL_LOGIN_CHALLENGE_COOKIE_NAME] || '').trim() || null;
}

function decodeReporterLoginChallengeToken(req) {
  const token = getReporterLoginChallengeToken(req);
  const secret = getReporterSessionSecret();
  if (!token || !secret) return null;
  const payload = jwt.verify(token, secret, { algorithms: ['HS256'] });
  if (payload?.type !== 'reporter_portal_login_challenge' || payload.purpose !== REPORTER_PORTAL_OTP_PURPOSE
    || !Number.isSafeInteger(payload.exp)) return null;
  return {
    challengeId: String(payload.challengeId || '').trim() || null,
    reporterId: payload.reporterId,
    purpose: String(payload.purpose || REPORTER_PORTAL_OTP_PURPOSE).trim() || REPORTER_PORTAL_OTP_PURPOSE,
    expiresAt: payload.exp ? new Date(payload.exp * 1000) : null,
  };
}

function setReporterPortalLoginChallengeCookie(res, req, challenge) {
  const token = buildReporterLoginChallengeToken(challenge);
  const options = getReporterPortalCookieOptions(req, challenge?.expiresAt || null);
  res.cookie(REPORTER_PORTAL_LOGIN_CHALLENGE_COOKIE_NAME, token, options);
  return { token, options };
}

function clearReporterPortalLoginChallengeCookie(res, req) {
  res.clearCookie(REPORTER_PORTAL_LOGIN_CHALLENGE_COOKIE_NAME, getReporterPortalCookieOptions(req));
}

function getReporterChallengeSessionId(challenge) {
  return String(challenge?.challengeId || challenge?._id || '').trim() || null;
}

function buildReporterPendingChallenge(challenge, fallback = {}) {
  return {
    challengeId: getReporterChallengeSessionId(challenge) || String(fallback.challengeId || '').trim() || null,
    reporterId: String(challenge?.reporterId || fallback.reporterId || ''),
    email: normalizeEmail(challenge?.email || fallback.email) || null,
    purpose: String(challenge?.purpose || fallback.purpose || REPORTER_PORTAL_OTP_PURPOSE).trim() || REPORTER_PORTAL_OTP_PURPOSE,
    expiresAt: challenge?.expiresAt || fallback.expiresAt || null,
  };
}

async function restoreReporterPendingChallengePersistence(req, res, challenge, options = {}) {
  const pending = buildReporterPendingChallenge(challenge);
  let sessionPersisted = false;
  let challengeCookie = null;

  try {
    await saveReporterLoginChallengeSession(req, pending);
    sessionPersisted = true;
  } catch (error) {
    logReporterAuthError('challenge-persist', {
      route: options.route || '/api/reporter-auth/request-code',
      normalizedEmail: pending.email,
      pendingChallengeId: pending.challengeId,
      persistenceSource: options.source || 'unknown',
      action: 'session-save-failed',
      errorMessage: error?.message || String(error),
    });
  }

  try {
    challengeCookie = setReporterPortalLoginChallengeCookie(res, req, pending);
  } catch (error) {
    logReporterAuthError('challenge-persist', {
      route: options.route || '/api/reporter-auth/request-code',
      normalizedEmail: pending.email,
      pendingChallengeId: pending.challengeId,
      persistenceSource: options.source || 'unknown',
      action: 'cookie-issue-failed',
      errorMessage: error?.message || String(error),
    });
  }

  logReporterAuth('challenge-persist', {
    route: options.route || '/api/reporter-auth/request-code',
    normalizedEmail: pending.email,
    pendingChallengeId: pending.challengeId,
    persistenceSource: options.source || 'unknown',
    action: 'persisted',
    sessionPersisted,
    cookie: challengeCookie ? describeReporterCookieOptions(challengeCookie.options) : null,
    sessionCookie: describeReporterCookieOptions(req?.session?.cookie),
  });

  return { pending, sessionPersisted, cookie: challengeCookie };
}

async function saveReporterLoginChallengeSession(req, challenge) {
  if (!req || !req.session) return;
  req.session.reporterAuthChallenge = buildReporterPendingChallenge(challenge);
  syncReporterSessionCookieForRequest(req);
  await new Promise((resolve, reject) => {
    req.session.save((error) => {
      if (error) return reject(error);
      return resolve();
    });
  });
}

async function clearReporterLoginChallengeSession(req) {
  if (!req?.session) return;
  delete req.session.reporterAuthChallenge;
  await new Promise((resolve, reject) => {
    req.session.save((error) => {
      if (error) return reject(error);
      return resolve();
    });
  });
}

async function saveReporterSession(req, sessionRow) {
  if (!req || !req.session) return;
  await new Promise((resolve, reject) => req.session.regenerate(error => error ? reject(error) : resolve()));
  req.session.reporter = {
    sessionId: String(sessionRow._id), reporterId: String(sessionRow.reporterId), portalAuthVersion: sessionRow.portalAuthVersion,
    expiresAt: sessionRow.expiresAt, verified: true,
  };
  syncReporterSessionCookieForRequest(req);
  await new Promise((resolve, reject) => {
    req.session.save((error) => {
      if (error) return reject(error);
      return resolve();
    });
  });
}

async function destroyReporterSession(req) {
  if (!req || !req.session) return;
  await new Promise((resolve, reject) => {
    req.session.destroy(error => error ? reject(error) : resolve());
  });
}

function redirectLoopbackReporterHost(req, res, next) {
  return next();
}

router.use(redirectLoopbackReporterHost);
router.use(reporterSessionMiddleware);
router.use((req, _res, next) => {
  syncReporterSessionCookieForRequest(req);
  return next();
});

function firstNonEmpty(...values) {
  for (const value of values) {
    if (typeof value === 'string' && value.trim()) return value.trim();
  }
  return '';
}

function shouldLogReporterContactPipeline() {
  const enabled = String(process.env.REPORTER_CONTACT_PIPELINE_LOG || '').trim() === '1';
  const env = String(process.env.NODE_ENV || '').toLowerCase();
  return enabled || (env && env !== 'production');
}

function logReporterContactPipeline(payload) {
  if (!shouldLogReporterContactPipeline()) return;
  try {
    console.log('[reporter-contact-pipeline]', safeSecurityLog(payload));
  } catch (_) {}
}

function normalizeToken(value) {
  return String(value || '')
    .trim()
    .toLowerCase()
    .replace(/[\s_]+/g, '-')
    .replace(/-+/g, '-');
}

function generateOtp() {
  return crypto.randomInt(100000, 1000000).toString();
}

function maskEmail(email) {
  try {
    const [user, domain] = String(email || '').split('@');
    if (!user || !domain) return email;
    return `${user.slice(0, Math.min(2, user.length))}***@${domain}`;
  } catch (_) {
    return email;
  }
}

function getClientIp(req) {
  return String(
    req.headers['x-forwarded-for']?.split(',')[0]?.trim()
    || req.ip
    || req.socket?.remoteAddress
    || 'unknown'
  ).trim();
}

function buildReporterAuthTraceId() {
  if (typeof crypto.randomUUID === 'function') return crypto.randomUUID();
  return crypto.randomBytes(12).toString('hex');
}

function ensureReporterAuthTrace(req, res) {
  if (!req?.reporterAuthTraceId) {
    req.reporterAuthTraceId = buildReporterAuthTraceId();
  }
  if (res && typeof res.setHeader === 'function' && !res.headersSent) {
    res.setHeader('x-reporter-auth-trace', req.reporterAuthTraceId);
  }
  return req.reporterAuthTraceId;
}

function pruneReporterAuthRequestBursts(now = Date.now()) {
  for (const [key, entries] of reporterAuthRequestBursts.entries()) {
    const freshEntries = (Array.isArray(entries) ? entries : []).filter((entry) => now - Number(entry?.seenAt || 0) < REPORTER_AUTH_REQUEST_BURST_WINDOW_MS);
    if (freshEntries.length) {
      reporterAuthRequestBursts.set(key, freshEntries);
    } else {
      reporterAuthRequestBursts.delete(key);
    }
  }
}

function buildReporterAuthRequestBurstKey(req, email) {
  const normalizedEmail = normalizeEmail(email) || 'unknown-email';
  const requestHost = getRequestHostname(req) || 'unknown-host';
  const origin = String(req?.get('Origin') || '').trim().toLowerCase() || 'unknown-origin';
  const requestType = isReporterAuthCompatRequest(req) ? 'compat' : 'portal';
  return [requestType, normalizedEmail, getClientIp(req), requestHost, origin].join('|');
}

function trackReporterAuthRequestBurst(req, email) {
  const now = Date.now();
  pruneReporterAuthRequestBursts(now);

  const burstKey = buildReporterAuthRequestBurstKey(req, email);
  const entries = Array.isArray(reporterAuthRequestBursts.get(burstKey)) ? reporterAuthRequestBursts.get(burstKey) : [];
  const nextEntries = entries.concat({
    seenAt: now,
    traceId: req?.reporterAuthTraceId || null,
  });

  reporterAuthRequestBursts.set(burstKey, nextEntries);

  const firstSeenAt = nextEntries[0]?.seenAt || now;
  const lastSeenAt = nextEntries[nextEntries.length - 1]?.seenAt || now;
  const diagnostics = {
    requestBurstKey: burstKey,
    requestBurstCount: nextEntries.length,
    requestBurstDuplicate: nextEntries.length > 1,
    requestBurstWindowMs: REPORTER_AUTH_REQUEST_BURST_WINDOW_MS,
    requestBurstFirstSeenAt: new Date(firstSeenAt).toISOString(),
    requestBurstLastSeenAt: new Date(lastSeenAt).toISOString(),
  };

  if (req) req.reporterAuthRequestBurstDiagnostics = diagnostics;
  return diagnostics;
}

function isReporterAuthCompatRequest(req) {
  const path = String(req?.originalUrl || req?.url || '');
  return req?.reporterAuthCompat === true || /\/api\/reporter-auth(?:\/|$)/i.test(path);
}

function isRenderLike() {
  return !!(process.env.RENDER || process.env.RENDER_SERVICE_ID || process.env.RENDER_EXTERNAL_URL);
}

function isProductionLike() {
  return String(process.env.NODE_ENV || '').toLowerCase() === 'production' || isRenderLike();
}

function getReporterPortalBaseUrl() {
  return firstNonEmpty(process.env.APP_BASE_URL, process.env.SITE_URL, process.env.PUBLIC_BASE_URL, process.env.RENDER_EXTERNAL_URL);
}

function isReporterOtpDevelopmentDelivery() {
  return !isProductionLike();
}

function shouldExposeDevOtp() {
  if (isProductionLike()) return false;
  if (String(process.env.NODE_ENV || '').toLowerCase() === 'test') return true;
  return isReporterOtpDevelopmentDelivery() || String(process.env.OTP_DEV_ECHO || '') === '1';
}

function shouldLogReporterOtp() {
  if (isProductionLike()) return false;
  if (String(process.env.REPORTER_OTP_DEBUG || '').trim() === '1') return true;
  return String(process.env.NODE_ENV || '').toLowerCase() !== 'production';
}

function logReporterOtp(payload) {
  if (!shouldLogReporterOtp()) return;
  try {
    console.log('[reporter-otp]', safeSecurityLog(payload));
  } catch (_) {}
}

function buildReporterOtpFailure(reason) {
  if (reason === 'session_missing') {
    return {
      statusCode: 401,
      body: {
        ok: false,
        code: 'SESSION_EXPIRED',
        message: 'Session expired. Request a new verification code.',
      },
    };
  }
  if (reason === 'replaced') {
    return {
      statusCode: 400,
      body: {
        ok: false,
        code: 'OTP_REPLACED',
        message: 'This code was replaced by a newer OTP. Please use the latest code.',
      },
    };
  }
  if (reason === 'expired') {
    return {
      statusCode: 400,
      body: {
        ok: false,
        code: 'OTP_EXPIRED',
        message: 'This code has expired. Please request a new OTP.',
      },
    };
  }
  if (reason === 'consumed') {
    return {
      statusCode: 400,
      body: {
        ok: false,
        code: 'OTP_ALREADY_USED',
        message: 'This code has already been used. Please request a new OTP.',
      },
    };
  }
  return {
    statusCode: 400,
    body: {
      ok: false,
      code: 'INVALID_OTP',
      message: 'Could not verify this code.',
    },
  };
}

async function resolveReporterPendingLoginChallenge(req, email, options = {}) {
  const missing = { ok: false, reason: options.compatRequired ? 'session_missing' : 'missing' };
  if (!isDbReady()) return missing;
  let pending;
  try {
    pending = decodeReporterLoginChallengeToken(req) || req.session?.reporterAuthChallenge;
  } catch (_) { return { ok: false, reason: 'expired' }; }
  if (pending && (!isAccountId(pending.reporterId) || !pending.challengeId || pending.purpose !== REPORTER_PORTAL_OTP_PURPOSE
    || !(new Date(pending.expiresAt).getTime() > Date.now()))) return { ok: false, reason: 'expired' };
  const reporter = pending
    ? await ReporterContact.findById(pending.reporterId, null, { lean: true })
    : await resolveReporterFromEmail(email);
  if (!isPortalAccountEnabled(reporter)) return missing;
  const mailbox = canonicalMailbox(reporter);
  if (!mailbox || (email && mailbox !== normalizeEmail(email))) return missing;
  const challenge = await getReporterOtp(reporter, mailbox, REPORTER_PORTAL_OTP_PURPOSE);
  if (!challenge) return missing;
  if (pending && challenge.challengeId !== pending.challengeId) return { ok: false, reason: 'replaced' };
  const status = resolveOtpChallengeStatus(challenge);
  if (status !== 'active') return { ok: false, reason: status };
  return { ok: true, pending: buildReporterPendingChallenge(challenge), challenge, restoredFromDb: !pending,
    source: !pending ? 'db-email' : 'session-or-cookie' };
}

function serializeError(error) {
  return {
    message: error?.message || String(error),
    ...(error?.code ? { code: error.code } : {}),
    ...(error?.responseCode ? { responseCode: error.responseCode } : {}),
    ...(error?.response ? { response: error.response } : {}),
    ...(error?.command ? { command: error.command } : {}),
    ...(error?.errno ? { errno: error.errno } : {}),
    ...(error?.syscall ? { syscall: error.syscall } : {}),
  };
}

function resolveReporterMailerFailure(error, mailerStatus) {
  const provider = mailerStatus?.provider || error?.provider || null;
  const classified = classifyAndWrapMailerError(error, { provider });
  return {
    provider: classified.provider || provider || 'unknown',
    backendCode: classified.backendCode || 'PROVIDER_UNAVAILABLE',
    error: classified,
  };
}

function createEmailServiceUnavailableError(error, mailerStatus) {
  const failure = resolveReporterMailerFailure(error, mailerStatus);
  const wrapped = new Error(failure.error?.message || error?.message || 'Verification email service unavailable');
  wrapped.code = failure.error?.code || error?.code || 'REPORTER_EMAIL_UNAVAILABLE';
  wrapped.backendCode = failure.backendCode;
  wrapped.provider = failure.provider;
  wrapped.providerErrorCode = failure.error?.code || error?.code || null;
  wrapped.responseCode = failure.error?.responseCode || error?.responseCode;
  wrapped.command = failure.error?.command || error?.command;
  wrapped.errno = failure.error?.errno || error?.errno;
  wrapped.syscall = failure.error?.syscall || error?.syscall;
  wrapped.safeClientCode = 'REPORTER_EMAIL_UNAVAILABLE';
  return wrapped;
}

function getReporterMailerHttpStatus(backendCode) {
  return backendCode === 'PROVIDER_TIMEOUT' ? 504 : 503;
}

function createAcceptedOtpRequestError(error) {
  const wrapped = new Error(error?.message || 'OTP request accepted without deliverable email');
  wrapped.code = error?.code || 'OTP_REQUEST_ACCEPTED';
  wrapped.responseCode = error?.responseCode;
  wrapped.response = error?.response;
  wrapped.command = error?.command;
  wrapped.errno = error?.errno;
  wrapped.syscall = error?.syscall;
  wrapped.safeClientCode = 'OTP_REQUEST_ACCEPTED';
  return wrapped;
}

function isRecipientDeliveryIssue(error) {
  const responseCode = Number(error?.responseCode);
  const command = String(error?.command || '').toUpperCase();
  const code = String(error?.code || '').toUpperCase();

  if (['EMAIL_RECIPIENT_REJECTED', 'EENVELOPE'].includes(code)) return true;
  if (command.includes('RCPT')) return true;
  if ([550, 551, 552, 553, 554].includes(responseCode)) return true;
  return false;
}

function buildOtpAcceptedResponse(email, extra = {}) {
  return {
    ok: true,
    message: 'If a reporter account exists for this email, an OTP has been sent.',
    ...(email ? { emailMasked: maskEmail(email) } : {}),
    ...extra,
  };
}

function buildOtpRequestSuccessResponse(email, traceId, code, mailResult = {}) {
  const delivery = isReporterOtpDevelopmentDelivery() ? 'development' : (mailResult?.delivery || 'email');
  return buildOtpAcceptedResponse(email, {
    traceId,
    delivery,
    ...(shouldExposeDevOtp() ? { developmentCode: code, devCode: code } : {}),
  });
}

function hasReporterVerifiedSession(req) {
  return !!req?.session?.reporter;
}

function hasReporterChallengeSession(req) {
  return !!req?.session?.reporterAuthChallenge;
}

function hasAnyReporterSession(req) {
  return hasReporterVerifiedSession(req) || hasReporterChallengeSession(req);
}

function buildOtpLogContext(req, email, extra = {}) {
  const requestBurstDiagnostics = req?.reporterAuthRequestBurstDiagnostics || null;
  return safeSecurityLog({
    method: req.method,
    traceId: req?.reporterAuthTraceId || null,
    secureRequest: !!req?.secure,
    compatRequest: isReporterAuthCompatRequest(req),
    productionLike: isProductionLike(),
    renderLike: isRenderLike(),
    baseUrlConfigured: !!getReporterPortalBaseUrl(),
    authModel: extra.authModel || req?.reporterPortalAuthModel || 'none',
    sessionPresent: extra.sessionPresent !== undefined ? extra.sessionPresent : hasAnyReporterSession(req),
    challengeSessionPresent: extra.challengeSessionPresent !== undefined ? extra.challengeSessionPresent : hasReporterChallengeSession(req),
    verified: extra.verified !== undefined ? extra.verified : false,
    hasJwtSecret: !!String(process.env.JWT_SECRET || '').trim(),
    requestBurstDuplicate: requestBurstDiagnostics?.requestBurstDuplicate,
    requestBurstCount: requestBurstDiagnostics?.requestBurstCount,
    ...extra,
    // Provider metadata is external; a permitted field name does not make its value safe.
    provider: ['development', 'stub', 'smtp', 'resend'].includes(extra.provider) ? extra.provider : null,
    sendMethod: ['development-response', 'stub', 'smtp', 'resend', 'email'].includes(extra.sendMethod) ? extra.sendMethod : null,
    backendCode: ['COOLDOWN_ACTIVE', 'EMAIL_REQUIRED', 'EMAIL_RECIPIENT_REJECTED', 'MAILER_NOT_CONFIGURED',
      'OTP_CLEANUP_FAILED', 'OTP_REQUEST_FAILED', 'PROVIDER_TIMEOUT', 'PROVIDER_UNAVAILABLE', 'REPORTER_RESOLUTION_FAILED',
      'RESEND_AUTH_FAILED', 'SMTP_AUTH_FAILED', 'SMTP_CONNECT_FAILED'].includes(extra.backendCode) ? extra.backendCode : null,
  });
}

function logReporterAuth(stage, payload) {
  console.log(`[reporter-auth][${stage}]`, safeSecurityLog(payload));
}

function logReporterAuthError(stage, payload) {
  console.error(`[reporter-auth][${stage}]`, safeSecurityLog(payload));
}

function logReporterSubmissions(stage, payload) {
  console.log(`[reporter-submissions][${stage}]`, safeSecurityLog(payload));
}

function logReporterSubmissionsError(stage, payload) {
  console.error(`[reporter-submissions][${stage}]`, safeSecurityLog(payload));
}

function logReporterDashboard(stage, payload) {
  console.log(`[reporter-dashboard][${stage}]`, safeSecurityLog(payload));
}

function logReporterDashboardError(stage, payload) {
  console.error(`[reporter-dashboard][${stage}]`, safeSecurityLog(payload));
}

function logReporterRequestCodeFinal(req, email, statusCode, code, phase, provider = null, extra = {}) {
  console.log('[reporter-auth][request-code][final]', buildOtpLogContext(req, email, {
    returnedStatusCode: statusCode,
    code,
    phase,
    provider,
    ...extra,
  }));
}

function getReporterCollectionsQueried() {
  return ['CommunitySubmission'];
}

function buildReporterDataLogContext(req, extra = {}) {
  const totalRecordsFound = Number(extra.totalRecordsFound || 0);
  return {
    normalizedEmail: normalizeEmail(req?.reporterPortal?.email),
    authModel: extra.authModel || req?.reporterPortalAuthModel || (hasReporterVerifiedSession(req) ? 'session' : (req?.reporterPortalTokenPayload ? 'token' : 'none')),
    sessionPresent: extra.sessionPresent !== undefined ? extra.sessionPresent : hasAnyReporterSession(req),
    challengeSessionPresent: extra.challengeSessionPresent !== undefined ? extra.challengeSessionPresent : hasReporterChallengeSession(req),
    sessionExists: hasAnyReporterSession(req),
    verified: extra.verified !== undefined ? extra.verified : !!req?.reporterPortal,
    collectionsQueried: extra.collectionsQueried || getReporterCollectionsQueried(),
    totalRecordsFound,
    reasonForZero: extra.reasonForZero || (totalRecordsFound === 0 ? 'no-records-found' : null),
    ...extra,
  };
}

function buildReporterSubmissionLogContext(req, extra = {}) {
  return {
    route: '/api/reporter-portal/submissions',
    normalizedEmail: normalizeEmail(req?.reporterPortal?.email),
    sessionPresent: extra.sessionPresent !== undefined ? extra.sessionPresent : hasAnyReporterSession(req),
    challengeSessionPresent: extra.challengeSessionPresent !== undefined ? extra.challengeSessionPresent : hasReporterChallengeSession(req),
    sessionExists: hasAnyReporterSession(req),
    verified: extra.verified !== undefined ? extra.verified : !!req?.reporterPortal,
    reporterProfileFound: !!req?._reporterPortalDoc,
    resultCount: 0,
    authModel: req?.reporterPortalAuthModel || (hasReporterVerifiedSession(req) ? 'session' : (req?.reporterPortalTokenPayload ? 'token' : 'none')),
    collectionsQueried: extra.collectionsQueried || getReporterCollectionsQueried(),
    totalRecordsFound: extra.totalRecordsFound || 0,
    reasonForZero: extra.reasonForZero || null,
    ...extra,
  };
}

function getReporterMailerReadiness() {
  const mailerStatus = getMailerStatus({ scope: REPORTER_PORTAL_MAIL_SCOPE });

  if (isReporterOtpDevelopmentDelivery()) {
    return {
      ...mailerStatus,
      stubMode: true,
      provider: 'stub',
      providerOrder: ['stub'],
      fallbackProvider: null,
      configured: true,
      missing: [],
      transporterReady: true,
      transporterError: null,
      backendCode: null,
    };
  }

  let transporterReady = mailerStatus.stubMode === true;
  let transporterError = null;
  let backendCode = mailerStatus.configured ? null : 'MAILER_NOT_CONFIGURED';

  if (mailerStatus.stubMode && isProductionLike()) {
    transporterReady = false;
    transporterError = 'EMAIL_MODE=stub is not allowed in production-like environments';
    backendCode = 'MAILER_NOT_CONFIGURED';
  } else if (!mailerStatus.stubMode && mailerStatus.configured) {
    try {
      transporterReady = !!getTransporter(undefined, { scope: REPORTER_PORTAL_MAIL_SCOPE });
      if (!transporterReady) {
        transporterError = 'Reporter mail transporter returned null';
        backendCode = 'PROVIDER_UNAVAILABLE';
      }
    } catch (error) {
      const failure = resolveReporterMailerFailure(error, mailerStatus);
      transporterReady = false;
      transporterError = failure.error?.message || error?.message || String(error);
      backendCode = failure.backendCode;
    }
  } else if (!mailerStatus.configured) {
    transporterError = mailerStatus.missing.length
      ? `Missing mailer env: ${mailerStatus.missing.join(', ')}`
      : 'Reporter mailer is not configured';
    backendCode = 'MAILER_NOT_CONFIGURED';
  }

  return {
    ...mailerStatus,
    transporterReady,
    transporterError,
    backendCode,
  };
}

function summarizeReporterMailerStatus(mailerStatus) {
  const activeTransport = mailerStatus?.transport && mailerStatus.provider
    ? mailerStatus.transport[mailerStatus.provider] || null
    : null;
  const backendCode = activeTransport?.backendCode || mailerStatus?.backendCode || null;

  return {
    provider: mailerStatus?.provider || null,
    providerOrder: Array.isArray(mailerStatus?.providerOrder) ? [...mailerStatus.providerOrder] : [],
    scope: mailerStatus?.scope || REPORTER_PORTAL_MAIL_SCOPE,
    secureMode: mailerStatus?.resolved?.secure,
    transportState: activeTransport?.state || null,
    transportInitResult: mailerStatus?.transporterReady ? 'ok' : 'failed',
    connectResult: backendCode === 'SMTP_CONNECT_FAILED' || backendCode === 'PROVIDER_TIMEOUT'
      ? 'failed'
      : (activeTransport?.state === 'ready' ? 'ok' : 'unknown'),
    authResult: backendCode === 'SMTP_AUTH_FAILED' || backendCode === 'RESEND_AUTH_FAILED'
      ? 'failed'
      : (activeTransport?.state === 'ready' ? 'ok' : 'unknown'),
    backendCode,
  };
}

function getRateLimitKey(req, subject) {
  return `${getClientIp(req)}|${String(subject || '').trim().toLowerCase()}`;
}

function consumeRateLimit(store, key, options) {
  const now = Date.now();
  const current = Array.isArray(store.get(key)) ? store.get(key) : [];
  const fresh = current.filter((ts) => now - ts < options.windowMs);
  fresh.push(now);
  store.set(key, fresh);
  return { limited: fresh.length > options.maxAttempts, remaining: Math.max(options.maxAttempts - fresh.length, 0) };
}

function clearRateLimit(store, key) {
  store.delete(key);
}

async function logReporterActivity(type, _email, meta = {}) {
  try {
    if (String(process.env.NODE_ENV || '').toLowerCase() === 'test') return;
    if (!mongoose.connection || mongoose.connection.readyState !== 1) return;
    // Store only the event and its durable account reference, not user-provided
    // mailboxes, forwarded headers, pending addresses or credential material.
    const reporterId = mongoose.isObjectIdOrHexString(meta.reporterId) ? String(meta.reporterId) : undefined;
    await ActivityLog.create({ type, meta: { reporterId, ...safeSecurityLog({ reason: meta.reason }) } });
  } catch (_) {}
}

function mapReporterProfile(reporter) {
  return {
    id: reporter && reporter._id ? String(reporter._id) : null,
    email: normalizeEmail(reporter && (reporter.email || reporter.emailLower)),
    fullName: reporter && reporter.fullName ? reporter.fullName : 'Reporter',
    reporterType: reporter && reporter.reporterType ? reporter.reporterType : 'community',
    verificationLevel: reporter && reporter.verificationLevel ? reporter.verificationLevel : 'community_default',
    portalAccessEnabled: reporter ? reporter.portalAccessEnabled !== false : true,
    status: reporter && reporter.status ? reporter.status : 'active',
    phone: reporter && reporter.phoneFull ? reporter.phoneFull : null,
    country: reporter && reporter.country ? reporter.country : null,
    stateName: reporter && reporter.stateName ? reporter.stateName : null,
    districtName: reporter && reporter.districtName ? reporter.districtName : null,
    cityTownVillage: reporter && reporter.cityTownVillage ? reporter.cityTownVillage : null,
    pendingPortalEmail: reporter && reporter.pendingPortalEmail ? reporter.pendingPortalEmail : null,
    lastPortalLoginAt: reporter && reporter.lastPortalLoginAt ? reporter.lastPortalLoginAt : null,
  };
}

function mapVerificationLevelForSubmission(contact) {
  const verificationLevel = String(contact && contact.verificationLevel || '').toLowerCase();
  if (verificationLevel === 'verified') return 'journalist_verified';
  if (verificationLevel === 'pending') return 'journalist_pending';
  return 'unverified';
}

function toStoredStatusForCreate(action) {
  return normalizeToken(action) === 'draft' ? 'DRAFT' : 'SUBMITTED';
}

function toStoredStatusForUpdate(currentPortalStatus, action) {
  const normalizedAction = normalizeToken(action);
  if (currentPortalStatus === 'DRAFT') {
    return normalizedAction === 'submit' || normalizedAction === 'submitted' ? 'SUBMITTED' : 'DRAFT';
  }
  if (currentPortalStatus === 'NEEDS_REVISION') {
    return normalizedAction === 'submit' || normalizedAction === 'submitted' ? 'SUBMITTED' : 'NEEDS_REVISION';
  }
  return null;
}

function canEditSubmission(doc, evidence) {
  // Correcting a false positive publication must not reopen an editorially handed-off story.
  return ['draft', 'needs-revision', 'revision-requested'].includes(normalizeToken(doc.status))
    && evidence.publicationStatus === 'not_published';
}

function applySubmissionPatch(doc, payload = {}, reporter) {
  const headline = typeof payload.headline === 'string' ? payload.headline.trim() : undefined;
  const story = typeof payload.story === 'string'
    ? payload.story.trim()
    : (typeof payload.body === 'string' ? payload.body.trim() : undefined);
  const category = payload && Object.prototype.hasOwnProperty.call(payload, 'category')
    ? normalizeCommunityReporterCategory(payload.category)
    : undefined;
  const phone = typeof payload.phone === 'string'
    ? payload.phone.trim()
    : (typeof payload.contactPhone === 'string' ? payload.contactPhone.trim() : undefined);
  const whatsapp = typeof payload.whatsapp === 'string'
    ? payload.whatsapp.trim()
    : (typeof payload.whatsappNumber === 'string' ? payload.whatsappNumber.trim() : undefined);
  const location = payload.location;
  const locationText = typeof location === 'string' ? location.trim() : '';
  const locationParts = locationText ? locationText.split(',').map((part) => part.trim()).filter(Boolean) : [];
  const locationObj = location && typeof location === 'object' ? location : null;
  const city = typeof payload.city === 'string'
    ? payload.city.trim()
    : (locationObj && typeof locationObj.city === 'string' ? locationObj.city.trim() : (locationParts[0] || ''));
  const district = typeof payload.district === 'string'
    ? payload.district.trim()
    : (locationObj && typeof locationObj.district === 'string' ? locationObj.district.trim() : '');
  const state = typeof payload.state === 'string'
    ? payload.state.trim()
    : (locationObj && typeof locationObj.state === 'string' ? locationObj.state.trim() : (locationParts[1] || ''));
  const country = typeof payload.country === 'string'
    ? payload.country.trim()
    : (locationObj && typeof locationObj.country === 'string' ? locationObj.country.trim() : (locationParts[2] || ''));
  const area = typeof payload.area === 'string'
    ? payload.area.trim()
    : (locationObj && typeof locationObj.area === 'string' ? locationObj.area.trim() : '');
  const areaType = typeof payload.areaType === 'string' ? payload.areaType.trim() : '';
  const coverageScope = typeof payload.coverageScope === 'string' ? payload.coverageScope.trim() : '';
  const beat = typeof payload.beat === 'string'
    ? payload.beat.trim()
    : (typeof payload.primaryBeat === 'string' ? payload.primaryBeat.trim() : '');
  const organisationName = typeof payload.organisationName === 'string'
    ? payload.organisationName.trim()
    : (typeof payload.organizationName === 'string'
      ? payload.organizationName.trim()
      : (typeof payload.organization === 'string' ? payload.organization.trim() : ''));
  const organisationType = typeof payload.organisationType === 'string'
    ? payload.organisationType.trim()
    : (typeof payload.organizationType === 'string' ? payload.organizationType.trim() : '');
  const reporterName = reporter && (reporter.fullName || reporter.name) ? String(reporter.fullName || reporter.name).trim() : '';
  const reporterEmail = reporter && reporter.email ? String(reporter.email).trim().toLowerCase() : '';
  const portalAccessEnabled = typeof reporter?.portalAccessEnabled === 'boolean'
    ? reporter.portalAccessEnabled
    : undefined;
  const portalAuthVersion = typeof reporter?.portalAuthVersion === 'number'
    ? reporter.portalAuthVersion
    : undefined;

  if (headline !== undefined) doc.headline = headline;
  if (story !== undefined) { doc.body = story; doc.storyBody = story; }
  if (category !== undefined) doc.category = category || null;
  if (locationText || locationObj || city || district || state || country || area) {
    doc.location = {
      city: city || null,
      state: state || null,
      country: country || null,
    };
    doc.locationDetail = {
      city: city || null,
      district: district || null,
      state: state || null,
      country: country || null,
    };
    doc.city = city || undefined;
    doc.district = district || undefined;
    doc.state = state || undefined;
    doc.country = country || undefined;
    doc.area = area || undefined;
    doc.reporterLocation = locationText || city || undefined;
  }
  if (areaType) doc.areaType = areaType;
  if (coverageScope) doc.coverageScope = coverageScope;
  if (beat) doc.beat = beat;
  if (organisationName) doc.organisationName = organisationName;
  if (organisationType) doc.organisationType = organisationType;
  if (phone !== undefined) {
    doc.phone = phone || undefined;
    doc.phoneNumber = phone || undefined;
    doc.contactNumber = phone || undefined;
  }
  if (whatsapp !== undefined) {
    doc.whatsapp = whatsapp || undefined;
    doc.whatsappNumber = whatsapp || undefined;
  }
  if (portalAccessEnabled !== undefined) {
    doc.portalAccessEnabled = portalAccessEnabled;
    doc.portalAuthStatus = portalAccessEnabled ? 'authenticated' : 'disabled';
  }
  if (portalAuthVersion !== undefined) doc.portalAuthVersion = portalAuthVersion;

  doc.contact = doc.contact && typeof doc.contact === 'object' ? doc.contact : {};
  doc.contact.name = reporterName || doc.contact.name || doc.reporterName || doc.name;
  doc.contact.email = reporterEmail || doc.contact.email || doc.reporterEmail || doc.email;
  if (phone !== undefined) doc.contact.phone = phone || undefined;
  if (whatsapp !== undefined) doc.contact.whatsappNumber = whatsapp || undefined;

  const attachments = extractSubmissionAttachments(payload);
  if (attachments.length) {
    doc.attachments = attachments;
    doc.mediaUrl = attachments[0] && attachments[0].url ? attachments[0].url : doc.mediaUrl;
    doc.mediaLink = attachments[0] && attachments[0].url ? attachments[0].url : doc.mediaLink;
  }

  const deskMeta = inferSubmissionDeskMetadata(payload);
  if (deskMeta.desk) doc.desk = deskMeta.desk;
  if (deskMeta.submissionType) doc.submissionType = deskMeta.submissionType;
  if (deskMeta.intakeSource) doc.intakeSource = deskMeta.intakeSource;
  if (deskMeta.track) {
    doc.track = deskMeta.track;
    if (!doc.category) doc.category = deskMeta.track;
  }
}

async function publicationFor(doc) {
  return (await resolveCommunityStoryPublications([doc])).get(String(doc._id));
}

function mapSubmission(doc, evidence) {
  return {
    ...reporterStoryFields(doc),
    ...reporterStoryState(doc, evidence),
    canEdit: canEditSubmission(doc, evidence),
  };
}

async function buildSummary(submissions) {
  const publications = await resolveCommunityStoryPublications(submissions);
  const summary = {
    totalSubmissions: submissions.length,
    received: 0,
    pending: 0,
    approved: 0,
    rejected: 0,
    published: 0,
  };
  const breakdown = {
    DRAFT: 0,
    SUBMITTED: 0,
    UNDER_REVIEW: 0,
    NEEDS_REVISION: 0,
    APPROVED: 0,
    REJECTED: 0,
    WITHDRAWN: 0,
    ARCHIVED: 0,
    DELETED: 0,
    UNKNOWN: 0,
    PUBLISHED: 0,
  };
  const publicationBreakdown = Object.fromEntries(PUBLICATION_STATUSES.map(status => [status, 0]));

  submissions.forEach((submission) => {
    const review = getCommunityReviewStatus(submission);
    const evidence = publications.get(String(submission._id));
    breakdown[review] += 1;
    publicationBreakdown[evidence.publicationStatus] += 1;
    if (review !== 'DRAFT') summary.received += 1;
    if (isPendingReview(review)) summary.pending += 1;
    if (review === 'APPROVED') summary.approved += 1;
    if (review === 'REJECTED') summary.rejected += 1;
    if (evidence.isPublished) summary.published += 1;
  });
  // Compatibility alias for the independent, verified publication count (not a review bucket).
  breakdown.PUBLISHED = summary.published;

  return { summary, breakdown, publicationBreakdown };
}

async function sendReporterOtpEmail(email, code, req) {
  const subject = 'News Pulse Reporter Portal OTP';
  const baseUrl = getReporterPortalBaseUrl();
  const text = [
    `Your News Pulse Reporter Portal OTP is: ${code}. It is valid for 10 minutes.`,
    baseUrl ? `Requested from: ${baseUrl}` : '',
  ].filter(Boolean).join(' ');
  const mailerStatus = getReporterMailerReadiness();
  const stubMode = mailerStatus.stubMode === true;
  const mailerSummary = summarizeReporterMailerStatus(mailerStatus);
  const requestLike = req || {
    originalUrl: '/api/reporter-auth/request-code',
    url: '/api/reporter-auth/request-code',
    method: 'POST',
    get: () => undefined,
    headers: {},
    ip: 'internal',
    socket: null,
  };

  if (isReporterOtpDevelopmentDelivery()) {
    console.log('[reporter-portal][mail][development-delivery]', buildOtpLogContext(requestLike, email, {
      scope: REPORTER_PORTAL_MAIL_SCOPE,
      provider: 'development',
      sendMethod: 'development-response',
      action: 'send-skipped-development',
      backendCode: null,
    }));
    return { method: 'development-response', delivery: 'development' };
  }

  console.log('[reporter-portal][mail][prepare]', buildOtpLogContext(requestLike, email, {
    scope: REPORTER_PORTAL_MAIL_SCOPE,
    mode: stubMode ? 'stub' : mailerStatus.provider,
    provider: mailerStatus.provider,
    providerOrder: mailerSummary.providerOrder,
    action: 'provider-chosen',
    backendCode: mailerStatus.backendCode,
    secureMode: mailerSummary.secureMode,
    transportInitResult: mailerSummary.transportInitResult,
    connectResult: mailerSummary.connectResult,
    authResult: mailerSummary.authResult,
    envPresence: mailerStatus.resolved,
    baseUrl,
  }));

  if (stubMode) {
    if (isProductionLike()) {
      throw createEmailServiceUnavailableError({ message: 'EMAIL_MODE=stub is not allowed in production', code: 'EMAIL_STUB_FORBIDDEN' }, mailerStatus);
    }
    await sendEmailStub({ to: email, subject, text });
    console.log('[reporter-portal][mail][sent]', buildOtpLogContext(requestLike, email, {
      scope: REPORTER_PORTAL_MAIL_SCOPE,
      provider: 'stub',
      sendMethod: 'stub',
      action: 'send-result',
      result: 'accepted',
      backendCode: null,
    }));
    return { method: 'stub' };
  }

  let transporter = null;
  try {
    transporter = getTransporter(undefined, { scope: REPORTER_PORTAL_MAIL_SCOPE });
    console.log('[reporter-portal][mail][transporter-initialized]', buildOtpLogContext(requestLike, email, {
      scope: REPORTER_PORTAL_MAIL_SCOPE,
      provider: mailerStatus.provider,
      providerOrder: mailerSummary.providerOrder,
      hasTransporter: !!transporter,
      action: 'provider-ready',
      secureMode: mailerSummary.secureMode,
      transportInitResult: !!transporter ? 'ok' : 'failed',
      connectResult: mailerSummary.connectResult,
      authResult: mailerSummary.authResult,
      baseUrlConfigured: !!baseUrl,
      envPresence: mailerStatus.resolved,
    }));
  } catch (error) {
    const failure = resolveReporterMailerFailure(error, mailerStatus);
    console.error('[reporter-portal][mail][transporter-failed]', buildOtpLogContext(requestLike, email, {
      provider: failure.provider,
      action: 'provider-failed',
      backendCode: failure.backendCode,
      error: serializeError(failure.error),
    }));
    throw createEmailServiceUnavailableError(failure.error, mailerStatus);
  }
  if (!transporter) {
    throw createEmailServiceUnavailableError({ message: 'Email transporter not configured', code: 'EMAIL_TRANSPORTER_MISSING' }, mailerStatus);
  }

  let info;
  try {
    info = await sendMail({ to: email, subject, text, html: `<p>${text}</p>` }, { scope: REPORTER_PORTAL_MAIL_SCOPE });
  } catch (error) {
    const failure = resolveReporterMailerFailure(error, mailerStatus);
    console.error('[reporter-portal][mail][send-failed]', buildOtpLogContext(requestLike, email, {
      scope: REPORTER_PORTAL_MAIL_SCOPE,
      provider: failure.provider,
      action: 'send-result',
      result: 'failed',
      backendCode: failure.backendCode,
      responseStatus: getReporterMailerHttpStatus(failure.backendCode),
      error: serializeError(failure.error),
    }));
    if (isRecipientDeliveryIssue(error)) {
      throw createAcceptedOtpRequestError(error);
    }
    throw createEmailServiceUnavailableError(failure.error, mailerStatus);
  }
  const accepted = Array.isArray(info && info.accepted) ? info.accepted.map((value) => String(value || '').toLowerCase()) : [];
  if (!accepted.includes(email)) {
    const error = new Error('SMTP did not accept recipient');
    error.code = 'EMAIL_RECIPIENT_REJECTED';
    console.error('[reporter-portal][mail][recipient-rejected]', buildOtpLogContext(requestLike, email, {
      action: 'send-result',
      result: 'recipient-rejected',
      backendCode: 'EMAIL_RECIPIENT_REJECTED',
      accepted,
    }));
    throw createAcceptedOtpRequestError(error);
  }
  console.log('[reporter-portal][mail][sent]', buildOtpLogContext(requestLike, email, {
    scope: REPORTER_PORTAL_MAIL_SCOPE,
    mode: mailerStatus.provider,
    provider: mailerStatus.provider,
    providerOrder: mailerSummary.providerOrder,
    action: 'send-result',
    result: 'accepted',
    backendCode: null,
    acceptedCount: accepted.length,
  }));
  return { method: info?.provider || mailerStatus.provider || 'email', delivery: 'email' };
}

async function updateReporterSubmissionIdentity(reporter, nextEmail, nextName) {
  if (!reporter || !reporter._id) return;
  const email = normalizeEmail(nextEmail || reporter.email || reporter.emailLower);
  const name = String(nextName || reporter.fullName || 'Reporter').trim() || 'Reporter';

  await allowOwnerDrafts(CommunitySubmission.updateMany(
    buildReporterOwnershipFilter({ reporterId: reporter._id }),
    {
      $set: {
        reporterEmail: email,
        reporterEmailNorm: email,
        email,
        submittedByEmail: email,
        contactEmail: email,
        reporterName: name,
        name,
        'contact.email': email,
        'contact.name': name,
      },
    }
  ), { reporterId: reporter._id }).catch(() => { console.warn('[reporter-portal] owner contact snapshot sync deferred'); });
}

async function loadOwnedSubmissions(reporter) {
  const filter = buildReporterOwnershipFilter(reporter);
  return allowOwnerDrafts(CommunitySubmission.find(filter), reporter).sort({ createdAt: -1 }).lean();
}

router.post('/auth/request-login-otp', requireReporterPortalOpen, async (req, res) => {
  let createdOtpRecord = null;
  let email = '';
  try {
    const traceId = ensureReporterAuthTrace(req, res);
    logReporterAuth('request-code', buildOtpLogContext(req, undefined, {
      route: '/api/reporter-auth/request-code',
      action: 'received',
      traceId,
    }));
    email = normalizeEmail(req.body && req.body.email);
    const requestBurstDiagnostics = trackReporterAuthRequestBurst(req, email);
    logReporterAuth('request-code', buildOtpLogContext(req, email, {
      route: '/api/reporter-auth/request-code',
      action: 'normalized-email',
      returnedStatusCode: null,
      traceId,
    }));
    if (requestBurstDiagnostics.requestBurstDuplicate) {
      logReporterAuth('request-code', buildOtpLogContext(req, email, {
        route: '/api/reporter-auth/request-code',
        action: 'duplicate-window-detected',
        returnedStatusCode: null,
        traceId,
      }));
    }
    if (!email) {
      logReporterAuthError('request-code', buildOtpLogContext(req, undefined, {
        route: '/api/reporter-auth/request-code',
        action: 'validation-failed',
        traceId,
        returnedStatusCode: 400,
        backendCode: 'EMAIL_REQUIRED',
        errorMessage: 'Email is required.',
      }));
      logReporterRequestCodeFinal(req, undefined, 400, 'EMAIL_REQUIRED', 'validate-email');
      return res.status(400).json({ ok: false, code: 'EMAIL_REQUIRED', backendCode: 'EMAIL_REQUIRED', traceId, message: 'Email is required.' });
    }

    const mailerStatus = getReporterMailerReadiness();
    logReporterAuth('request-code', buildOtpLogContext(req, email, {
      route: '/api/reporter-auth/request-code',
      action: 'mailer-status',
      returnedStatusCode: null,
      traceId,
      scope: REPORTER_PORTAL_MAIL_SCOPE,
      provider: mailerStatus.provider,
      providerOrder: mailerStatus.providerOrder,
      backendCode: mailerStatus.backendCode,
      mailerConfigured: mailerStatus.configured,
      transporterReady: mailerStatus.transporterReady,
      secureMode: mailerStatus.resolved?.secure,
      transport: mailerStatus.transport,
      missing: mailerStatus.missing,
      resolved: mailerStatus.resolved,
      errorMessage: mailerStatus.transporterError,
    }));
    if (!mailerStatus.configured || !mailerStatus.transporterReady) {
      logReporterAuthError('request-code', buildOtpLogContext(req, email, {
        route: '/api/reporter-auth/request-code',
        action: 'mailer-unavailable',
        traceId,
        returnedStatusCode: 503,
        scope: REPORTER_PORTAL_MAIL_SCOPE,
        provider: mailerStatus.provider,
        backendCode: mailerStatus.backendCode || 'MAILER_NOT_CONFIGURED',
        transporterReady: mailerStatus.transporterReady,
        transport: mailerStatus.transport,
        missing: mailerStatus.missing,
        resolved: mailerStatus.resolved,
        errorMessage: mailerStatus.transporterError,
      }));
      logReporterRequestCodeFinal(req, email, 503, 'REPORTER_EMAIL_UNAVAILABLE', 'mailer-readiness', mailerStatus.provider, {
        backendCode: mailerStatus.backendCode || 'MAILER_NOT_CONFIGURED',
      });
      return res.status(503).json({
        ok: false,
        code: 'REPORTER_EMAIL_UNAVAILABLE',
        backendCode: mailerStatus.backendCode || 'MAILER_NOT_CONFIGURED',
        traceId,
        message: 'Verification email service is temporarily unavailable.',
      });
    }

    const rateLimitKey = getRateLimitKey(req, email);
    const requestLimit = consumeRateLimit(otpRequestAttempts, rateLimitKey, OTP_REQUEST_RATE_LIMIT);
    if (requestLimit.limited) {
      await logReporterActivity('reporter_portal_otp_request_rate_limited', email, { ip: getClientIp(req) });
      logReporterAuthError('request-code', buildOtpLogContext(req, email, {
        route: '/api/reporter-auth/request-code',
        action: 'rate-limited',
        traceId,
        returnedStatusCode: 429,
        backendCode: 'COOLDOWN_ACTIVE',
        errorMessage: 'Too many OTP requests. Please try again later.',
      }));
      logReporterRequestCodeFinal(req, email, 429, 'OTP_REQUEST_RATE_LIMITED', 'rate-limit', mailerStatus.provider, {
        backendCode: 'COOLDOWN_ACTIVE',
      });
      return res.status(429).json({ ok: false, code: 'OTP_REQUEST_RATE_LIMITED', backendCode: 'COOLDOWN_ACTIVE', traceId, message: 'Too many OTP requests. Please try again later.' });
    }

    if (!isDbReady()) return res.status(503).json({ ok: false, code: 'REPORTER_AUTH_UNAVAILABLE' });
    const reporter = await resolveReporterFromEmail(email, { create: true });
    if (!reporter) {
      logReporterAuthError('request-code', buildOtpLogContext(req, email, {
        route: '/api/reporter-auth/request-code',
        action: 'reporter-resolution-failed',
        traceId,
        returnedStatusCode: 200,
        backendCode: 'REPORTER_RESOLUTION_FAILED',
        transporterReady: mailerStatus.transporterReady,
        errorMessage: 'Reporter identity could not be created or resolved',
      }));
      return res.status(200).json(buildOtpAcceptedResponse(undefined, { traceId }));
    }

    const status = String(reporter.status || 'active').toLowerCase();
    if (!isPortalAccountEnabled(reporter)) {
      await logReporterActivity('reporter_portal_otp_request_blocked', email, { ip: getClientIp(req), status, portalAccessEnabled: reporter.portalAccessEnabled !== false });
      logReporterRequestCodeFinal(req, email, 200, 'OTP_REQUEST_ACCEPTED', 'access-blocked', mailerStatus.provider);
      return res.status(200).json(buildOtpAcceptedResponse(undefined, { traceId }));
    }

    const code = generateOtp();
    createdOtpRecord = await issueReporterOtp(reporter, email, REPORTER_PORTAL_OTP_PURPOSE, code);
    const persistence = await restoreReporterPendingChallengePersistence(req, res, createdOtpRecord, {
      route: '/api/reporter-auth/request-code',
      source: 'request-code',
    });
    const pendingChallengeCookie = persistence.cookie;
    const expiresAt = createdOtpRecord.expiresAt;
    logReporterAuth('request-code', buildOtpLogContext(req, email, {
      route: '/api/reporter-auth/request-code',
      action: 'otp-generated',
      returnedStatusCode: null,
      expiresAt: new Date(expiresAt).toISOString(),
      otpLength: code.length,
    }));
    logReporterOtp({
      email,
      action: 'request.challenge-created',
      challengeId: getReporterChallengeSessionId(createdOtpRecord),
      hasActiveChallenge: true,
      reason: 'created',
    });
    logReporterOtp({
      email,
      action: 'request.session-created',
      challengeId: getReporterChallengeSessionId(createdOtpRecord),
      hasActiveChallenge: true,
      reason: 'cookie_set',
      cookie: describeReporterCookieOptions(pendingChallengeCookie?.options),
      sessionCookie: describeReporterCookieOptions(req?.session?.cookie),
    });
    const mailResult = await sendReporterOtpEmail(email, code, req);
    await logReporterActivity('reporter_portal_otp_requested', email, { ip: getClientIp(req), reporterId: reporter && reporter._id ? String(reporter._id) : null });
    logReporterAuth('request-code', buildOtpLogContext(req, email, {
      route: '/api/reporter-auth/request-code',
      traceId,
      returnedStatusCode: 200,
      scope: REPORTER_PORTAL_MAIL_SCOPE,
      provider: mailerStatus.provider,
      backendCode: null,
      transporterReady: mailerStatus.transporterReady,
      sendMethod: mailResult?.method || null,
      action: 'otp-sent',
    }));
    logReporterRequestCodeFinal(req, email, 200, 'OTP_REQUEST_ACCEPTED', 'send-email', mailerStatus.provider, {
      sendMethod: mailResult?.method || null,
    });

    return res.status(200).json({
      ...buildOtpRequestSuccessResponse(email, traceId, code, mailResult),
    });
  } catch (error) {
    if (createdOtpRecord) {
      try {
        await cancelReporterOtp(createdOtpRecord);
      } catch (cleanupError) {
        logReporterAuthError('request-code', buildOtpLogContext(req, email, {
          route: '/api/reporter-auth/request-code',
          action: 'otp-cleanup-failed',
          traceId: req?.reporterAuthTraceId || null,
          returnedStatusCode: 500,
          backendCode: 'OTP_CLEANUP_FAILED',
          transporterReady: false,
          errorMessage: cleanupError?.message || String(cleanupError),
        }));
      }
    }
    const traceId = ensureReporterAuthTrace(req, res);
    const returnedStatusCode = error && error.safeClientCode === 'REPORTER_EMAIL_UNAVAILABLE'
      ? getReporterMailerHttpStatus(error?.backendCode)
      : (error && error.safeClientCode === 'OTP_REQUEST_ACCEPTED' ? 200 : 500);
    logReporterAuthError('request-code', buildOtpLogContext(req, email, {
      route: '/api/reporter-auth/request-code',
      action: 'request-failed',
      traceId,
      returnedStatusCode: error && error.safeClientCode === 'REPORTER_EMAIL_UNAVAILABLE'
        ? getReporterMailerHttpStatus(error?.backendCode)
        : (error && error.safeClientCode === 'OTP_REQUEST_ACCEPTED' ? 200 : 500),
      scope: REPORTER_PORTAL_MAIL_SCOPE,
      provider: error?.provider || null,
      backendCode: error?.backendCode || null,
      transporterReady: false,
      errorMessage: error?.message || String(error),
      error: serializeError(error),
    }));
    if (error && error.safeClientCode === 'REPORTER_EMAIL_UNAVAILABLE') {
      logReporterRequestCodeFinal(req, email, getReporterMailerHttpStatus(error.backendCode), 'REPORTER_EMAIL_UNAVAILABLE', 'send-email', error?.provider || null, {
        backendCode: error.backendCode || 'PROVIDER_UNAVAILABLE',
      });
      return res.status(getReporterMailerHttpStatus(error.backendCode)).json({
        ok: false,
        code: 'REPORTER_EMAIL_UNAVAILABLE',
        backendCode: error.backendCode || 'PROVIDER_UNAVAILABLE',
        traceId,
        message: 'Verification email service is temporarily unavailable.',
      });
    }
    if (error && error.safeClientCode === 'OTP_REQUEST_ACCEPTED') {
      logReporterRequestCodeFinal(req, email, 200, 'OTP_REQUEST_ACCEPTED', 'send-email', error?.provider || null);
      return res.status(200).json(buildOtpAcceptedResponse(email, { traceId }));
    }
    logReporterRequestCodeFinal(req, email, returnedStatusCode, 'OTP_REQUEST_FAILED', 'request-code', error?.provider || null, {
      backendCode: error?.backendCode || 'OTP_REQUEST_FAILED',
    });
    return res.status(returnedStatusCode).json({ ok: false, code: 'OTP_REQUEST_FAILED', backendCode: error?.backendCode || 'OTP_REQUEST_FAILED', traceId, message: 'Failed to request login OTP.' });
  }
});

router.post('/auth/verify-login-otp', requireReporterPortalOpen, async (req, res) => {
  try {
    const email = normalizeEmail(req.body && req.body.email);
    const otp = String(req.body && (req.body.otp || req.body.code) || '').trim();
    const compatPendingRequired = isReporterAuthCompatRequest(req);
    logReporterOtp({ email, action: 'verify.received', challengeId: null, hasActiveChallenge: false, reason: null });
    logReporterAuth('verify', {
      route: '/api/reporter-auth/verify-code',
      normalizedEmail: email,
      authModel: 'mixed',
      sessionPresent: false,
      sessionExists: false,
      verified: false,
      returnedStatusCode: null,
      transporterReady: null,
      action: 'received',
    });
    if (!email || !otp) {
      return res.status(400).json({ ok: false, code: 'OTP_REQUIRED', message: 'Email and OTP are required.' });
    }

    const rateLimitKey = getRateLimitKey(req, email);
    const verifyLimit = consumeRateLimit(otpVerifyAttempts, rateLimitKey, OTP_VERIFY_RATE_LIMIT);
    if (verifyLimit.limited) {
      await logReporterActivity('reporter_portal_otp_verify_rate_limited', email, { ip: getClientIp(req) });
      return res.status(429).json({ ok: false, code: 'OTP_VERIFY_RATE_LIMITED', message: 'Too many verification attempts. Please try again later.' });
    }

    let pendingChallenge = null;
    if (compatPendingRequired || getReporterLoginChallengeToken(req) || req.session?.reporterAuthChallenge) {
      const pendingResult = await resolveReporterPendingLoginChallenge(req, email, {
        compatRequired: true,
        lookupSource: 'verify',
      });
      if (!pendingResult.ok) {
        clearReporterPortalLoginChallengeCookie(res, req);
        await clearReporterLoginChallengeSession(req).catch(() => null);
        logReporterOtp({
          email,
          action: 'verify.session-missing',
          challengeId: pendingResult.pending?.challengeId || null,
          hasActiveChallenge: false,
          reason: pendingResult.reason || 'session_missing',
        });
        const failure = buildReporterOtpFailure(pendingResult.reason || 'session_missing');
        return res.status(failure.statusCode).json(failure.body);
      }
      pendingChallenge = pendingResult.pending;
    }

    const account = await resolveReporterFromEmail(email);
    const verification = isPortalAccountEnabled(account)
      ? await verifyReporterOtpChallenge(account, email, REPORTER_PORTAL_OTP_PURPOSE, otp, pendingChallenge?.challengeId)
      : { ok: false, reason: 'invalid' };
    if (!verification.ok) {
      await logReporterActivity('reporter_portal_otp_verify_failed', email, { ip: getClientIp(req), reason: verification.reason || 'invalid' });
      logReporterOtp({
        email,
        action: 'verify.failed',
        challengeId: verification.challenge?.challengeId || String(verification.challenge?._id || ''),
        hasActiveChallenge: verification.hasActiveChallenge === true,
        reason: verification.reason || 'invalid',
      });
      const failure = buildReporterOtpFailure(verification.reason);
      return res.status(failure.statusCode).json(failure.body);
    }

    const otpRecord = verification.challenge;

    clearRateLimit(otpVerifyAttempts, rateLimitKey);

    clearReporterPortalLoginChallengeCookie(res, req);
    await clearReporterLoginChallengeSession(req).catch(() => null);
    logReporterOtp({
      email,
      action: 'verify.success',
      challengeId: otpRecord.challengeId || String(otpRecord._id || ''),
      hasActiveChallenge: true,
      reason: 'consumed',
    });

    // Look up the canonical mailbox again after verification; never create or
    // transfer an identity if the account/mailbox changed during bcrypt.
    const resolved = await resolveReporterFromEmail(email);
    if (!resolved || String(resolved._id) !== String(otpRecord.reporterId)
      || resolved.portalAuthVersion !== otpRecord.portalAuthVersion || !isPortalAccountEnabled(resolved)) {
      await logReporterActivity('reporter_portal_login_failed', email, { ip: getClientIp(req), reason: 'reporter_not_found' });
      logReporterAuthError('verify-code', {
        route: '/api/reporter-auth/verify-code',
        normalizedEmail: email,
        authModel: 'mixed',
        sessionPresent: false,
        sessionExists: false,
        verified: false,
        returnedStatusCode: 403,
        transporterReady: null,
        errorMessage: 'Reporter account not found after OTP verification',
      });
      return res.status(403).json({ ok: false, code: 'REPORTER_NOT_FOUND', message: 'Reporter account not found.' });
    }

    const loginAt = new Date();
    const current = await ReporterContact.findOneAndUpdate(currentAccountFilter(resolved), { $set: { lastPortalLoginAt: loginAt } }, { new: true });
    if (!current) return res.status(401).json({ ok: false, code: 'REPORTER_SESSION_MISSING' });
    const reporterSession = await createReporterSession(current, { req, now: loginAt });
    const reporter = reporterSession.reporter;
    const token = reporterSession.token;
    const expiresAt = reporterSession.expiresAt;
    const submissions = await loadOwnedSubmissions({ reporterId: reporter._id, email });
    const { summary } = await buildSummary(submissions);
    await logReporterActivity('reporter_portal_login', email, { ip: getClientIp(req), reporterId: String(reporter._id), expiresAt, loginAt });
    await saveReporterSession(req, reporterSession.session).catch((error) => {
      logReporterAuthError('verify', {
        route: '/api/reporter-auth/verify-code',
        normalizedEmail: email,
        authModel: 'mixed',
        sessionPresent: false,
        sessionExists: false,
        verified: false,
        returnedStatusCode: null,
        transporterReady: null,
        errorMessage: error?.message || String(error),
        action: 'session-save-failed',
      });
    });
    const reporterSessionCookie = setReporterPortalSessionCookie(res, req, token, expiresAt);
    logReporterAuth('verify', {
      route: '/api/reporter-auth/verify-code',
      normalizedEmail: email,
      authModel: 'mixed',
      sessionPresent: true,
      sessionExists: true,
      verified: true,
      returnedStatusCode: 200,
      transporterReady: null,
      resultCount: submissions.length,
      action: 'verified',
      cookie: describeReporterCookieOptions(reporterSessionCookie),
    });

    return res.status(200).json({
      ok: true,
      token,
      sessionToken: token,
      tokenType: 'reporter_session',
      expiresAt,
      reporter: {
        id: String(reporter._id),
        email,
        fullName: reporter.fullName || 'Reporter',
        reporterType: reporter.reporterType || 'community',
        verificationLevel: reporter.verificationLevel || 'community_default',
      },
      summary,
    });
  } catch (error) {
    logReporterAuthError('verify', {
      route: '/api/reporter-auth/verify-code',
      normalizedEmail: normalizeEmail(req.body && req.body.email),
      authModel: 'mixed',
      sessionPresent: !!req?.session?.reporter,
      sessionExists: false,
      verified: false,
      returnedStatusCode: 500,
      transporterReady: null,
      errorMessage: error?.message || String(error),
    });
    return res.status(500).json({ ok: false, code: 'OTP_VERIFY_FAILED', message: 'Failed to verify login OTP.' });
  }
});

// Logout only removes authority. A closed portal or stale first credential
// must not keep a different presented credential signed in.
router.post('/auth/logout', async (req, res) => {
  try {
    const revoked = await logoutReporterCredentials([getReporterBearerToken(req), getReporterPortalCookieToken(req)], req.session?.reporter);
    await destroyReporterSession(req);
    res.clearCookie('reporter_portal.sid', getReporterPortalCookieOptions(req));
    clearReporterPortalSessionCookie(res, req);
    clearReporterPortalLoginChallengeCookie(res, req);
    if (revoked) await logReporterActivity('reporter_portal_logout');
    return res.status(200).json({ ok: true, message: 'Logged out successfully.' });
  } catch (error) {
    console.error('[reporter-portal][logout] failed');
    return res.status(500).json({ ok: false, code: 'LOGOUT_FAILED', message: 'Failed to logout.' });
  }
});

router.get('/profile', requireReporterPortalOpen, requireReporterPortalAuth, async (req, res) => {
  try {
    const reporterDoc = req._reporterPortalDoc || await ReporterContact.findById(req.reporterPortal.reporterId);
    if (!reporterDoc) {
      return res.status(404).json({ ok: false, code: 'REPORTER_NOT_FOUND', message: 'Reporter account not found.' });
    }
    return res.status(200).json({ ok: true, profile: mapReporterProfile(reporterDoc) });
  } catch (error) {
    console.error('[reporter-portal][profile] failed');
    return res.status(500).json({ ok: false, code: 'PROFILE_LOAD_FAILED', message: 'Failed to load profile.' });
  }
});

router.patch('/profile', requireReporterPortalOpen, requireReporterPortalAuth, async (req, res) => {
  try {
    const reporterDoc = req._reporterPortalDoc || await ReporterContact.findById(req.reporterPortal.reporterId);
    if (!reporterDoc) {
      return res.status(404).json({ ok: false, code: 'REPORTER_NOT_FOUND', message: 'Reporter account not found.' });
    }

    const requestedEmail = normalizeEmail(req.body && req.body.email);
    if (requestedEmail && requestedEmail !== normalizeEmail(reporterDoc.email || reporterDoc.emailLower)) {
      return res.status(400).json({ ok: false, code: 'EMAIL_REVERIFICATION_REQUIRED', message: 'Use the verified email change flow to change your login email.' });
    }

    const fullName = typeof req.body?.fullName === 'string' ? req.body.fullName.trim() : undefined;
    const phone = typeof req.body?.phone === 'string' ? req.body.phone.trim() : undefined;
    const country = typeof req.body?.country === 'string' ? req.body.country.trim() : undefined;
    const stateName = typeof req.body?.stateName === 'string' ? req.body.stateName.trim() : undefined;
    const districtName = typeof req.body?.districtName === 'string' ? req.body.districtName.trim() : undefined;
    const cityTownVillage = typeof req.body?.cityTownVillage === 'string' ? req.body.cityTownVillage.trim() : undefined;

    const $set = {};
    const $unset = {};
    if (fullName) $set.fullName = fullName;
    if (country) $set.country = country;
    for (const [key, value] of Object.entries({ phoneFull: phone, stateName, districtName, cityTownVillage })) {
      if (value) $set[key] = value;
      else if (value === '') $unset[key] = 1;
    }
    const current = await ReporterContact.findOneAndUpdate(currentAccountFilter(reporterDoc),
      { $set, $unset }, { new: true, runValidators: true });
    if (!current) return res.status(401).json({ ok: false, code: 'REPORTER_SESSION_MISSING' });
    await updateReporterSubmissionIdentity(current, current.email, current.fullName);
    await logReporterActivity('reporter_portal_profile_updated', req.reporterPortal.email, { ip: getClientIp(req), reporterId: String(reporterDoc._id) });

    return res.status(200).json({ ok: true, profile: mapReporterProfile(current) });
  } catch (error) {
    console.error('[reporter-portal][profile-update] failed');
    return res.status(500).json({ ok: false, code: 'PROFILE_UPDATE_FAILED', message: 'Failed to update profile.' });
  }
});

router.post('/profile/email/request-change', requireReporterPortalOpen, requireReporterPortalAuth, async (req, res) => {
  let createdChallenge;
  try {
    const reporterDoc = req._reporterPortalDoc || await ReporterContact.findById(req.reporterPortal.reporterId);
    if (!reporterDoc) {
      return res.status(404).json({ ok: false, code: 'REPORTER_NOT_FOUND', message: 'Reporter account not found.' });
    }

    const nextEmail = normalizeEmail(req.body && req.body.email);
    if (!canonicalMailbox({ email: nextEmail })) {
      return res.status(400).json({ ok: false, code: 'EMAIL_REQUIRED', message: 'Email is required.' });
    }

    const currentEmail = normalizeEmail(reporterDoc.email || reporterDoc.emailLower);
    if (nextEmail === currentEmail) {
      return res.status(400).json({ ok: false, code: 'EMAIL_UNCHANGED', message: 'New email must be different from current email.' });
    }

    const requestLimitKey = getRateLimitKey(req, `email-change:${nextEmail}`);
    const requestLimit = consumeRateLimit(otpRequestAttempts, requestLimitKey, OTP_REQUEST_RATE_LIMIT);
    if (requestLimit.limited) {
      await logReporterActivity('reporter_portal_email_change_rate_limited', currentEmail, { ip: getClientIp(req), nextEmail });
      return res.status(429).json({ ok: false, code: 'OTP_REQUEST_RATE_LIMITED', message: 'Too many OTP requests. Please try again later.' });
    }

    if ((await findMailboxCandidates(nextEmail)).length) {
      return res.status(409).json({ ok: false, code: 'EMAIL_ALREADY_IN_USE', message: 'That email is already linked to another reporter account.' });
    }

    const code = generateOtp();
    createdChallenge = await issueReporterOtp(reporterDoc, nextEmail, REPORTER_PORTAL_EMAIL_CHANGE_OTP_PURPOSE, code);
    logReporterOtp({
      email: nextEmail,
      action: 'email-change.challenge-created',
      challengeId: createdChallenge.challengeId || String(createdChallenge._id || ''),
      hasActiveChallenge: true,
      reason: 'created',
    });

    const current = await ReporterContact.findOneAndUpdate(currentAccountFilter(reporterDoc),
      { $set: { pendingPortalEmail: nextEmail, pendingPortalEmailRequestedAt: createdChallenge.createdAt,
        pendingPortalEmailChallengeId: createdChallenge.challengeId } }, { new: true });
    if (!current) {
      await cancelReporterOtp(createdChallenge);
      return res.status(401).json({ ok: false, code: 'REPORTER_SESSION_MISSING' });
    }
    await sendReporterOtpEmail(nextEmail, code);
    await logReporterActivity('reporter_portal_email_change_requested', currentEmail, { ip: getClientIp(req), nextEmail, reporterId: String(reporterDoc._id) });

    return res.status(200).json({
      ok: true,
      emailMasked: maskEmail(nextEmail),
      message: 'Verification code sent to the new email address.',
      ...(shouldExposeDevOtp() ? { devCode: code } : {}),
    });
  } catch (error) {
    await cancelReporterOtp(createdChallenge).catch(() => {});
    console.error('[reporter-portal][profile-email-request] failed');
    return res.status(500).json({ ok: false, code: 'EMAIL_CHANGE_REQUEST_FAILED', message: 'Failed to start email change verification.' });
  }
});

router.post('/profile/email/confirm-change', requireReporterPortalOpen, requireReporterPortalAuth, async (req, res) => {
  try {
    const reporterDoc = req._reporterPortalDoc || await ReporterContact.findById(req.reporterPortal.reporterId);
    if (!reporterDoc) {
      return res.status(404).json({ ok: false, code: 'REPORTER_NOT_FOUND', message: 'Reporter account not found.' });
    }

    const nextEmail = normalizeEmail(req.body && req.body.email);
    const otp = String(req.body && (req.body.otp || req.body.code) || '').trim();
    if (!nextEmail || !otp) {
      return res.status(400).json({ ok: false, code: 'OTP_REQUIRED', message: 'Email and OTP are required.' });
    }

    if (normalizeEmail(reporterDoc.pendingPortalEmail) !== nextEmail) {
      return res.status(400).json({ ok: false, code: 'EMAIL_CHANGE_NOT_REQUESTED', message: 'No pending email verification exists for that address.' });
    }

    const verifyLimitKey = getRateLimitKey(req, `email-change:${nextEmail}`);
    const verifyLimit = consumeRateLimit(otpVerifyAttempts, verifyLimitKey, OTP_VERIFY_RATE_LIMIT);
    if (verifyLimit.limited) {
      await logReporterActivity('reporter_portal_email_change_verify_rate_limited', req.reporterPortal.email, { ip: getClientIp(req), nextEmail });
      return res.status(429).json({ ok: false, code: 'OTP_VERIFY_RATE_LIMITED', message: 'Too many verification attempts. Please try again later.' });
    }

    const verification = await verifyReporterOtpChallenge(reporterDoc, nextEmail, REPORTER_PORTAL_EMAIL_CHANGE_OTP_PURPOSE, otp);
    if (!verification.ok) {
      logReporterOtp({
        email: nextEmail,
        action: 'email-change.verify-failed',
        challengeId: verification.challenge?.challengeId || String(verification.challenge?._id || ''),
        hasActiveChallenge: verification.hasActiveChallenge === true,
        reason: verification.reason || 'invalid',
      });
      const failure = buildReporterOtpFailure(verification.reason);
      return res.status(failure.statusCode).json(failure.body);
    }

    const otpRecord = verification.challenge;

    clearRateLimit(otpVerifyAttempts, verifyLimitKey);

    logReporterOtp({
      email: nextEmail,
      action: 'email-change.verify-success',
      challengeId: otpRecord.challengeId || String(otpRecord._id || ''),
      hasActiveChallenge: true,
      reason: 'consumed',
    });

    const previousEmail = normalizeEmail(reporterDoc.email || reporterDoc.emailLower);
    if ((await findMailboxCandidates(nextEmail)).length) {
      return res.status(409).json({ ok: false, code: 'EMAIL_ALREADY_IN_USE', message: 'That email is already linked to another reporter account.' });
    }
    const updated = await ReporterContact.findOneAndUpdate({
      ...currentAccountFilter(reporterDoc), pendingPortalEmail: nextEmail, pendingPortalEmailChallengeId: otpRecord.challengeId,
    }, {
      $set: { email: nextEmail, emailLower: nextEmail, reporterKey: nextEmail, pendingPortalEmail: null,
        pendingPortalEmailRequestedAt: null, pendingPortalEmailChallengeId: null }, $inc: { portalAuthVersion: 1 },
    }, { new: true });
    if (!updated) return res.status(409).json({ ok: false, code: 'EMAIL_CHANGE_NOT_REQUESTED' });
    await revokeOlderReporterSessions(updated, 'email_change');
    await destroyReporterSession(req);
    res.clearCookie('reporter_portal.sid', getReporterPortalCookieOptions(req));
    clearReporterPortalSessionCookie(res, req);
    clearReporterPortalLoginChallengeCookie(res, req);

    await updateReporterSubmissionIdentity(updated, nextEmail, updated.fullName);
    await logReporterActivity('reporter_portal_email_change_confirmed', previousEmail, { ip: getClientIp(req), nextEmail, reporterId: String(reporterDoc._id) });

    return res.status(200).json({
      ok: true,
      reverifyRequired: true,
      message: 'Email updated successfully. Please login again with the new email.',
      profile: mapReporterProfile(updated),
    });
  } catch (error) {
    console.error('[reporter-portal][profile-email-confirm] failed');
    return res.status(500).json({ ok: false, code: 'EMAIL_CHANGE_CONFIRM_FAILED', message: 'Failed to confirm email change.' });
  }
});

router.get('/auth/challenge-session', requireReporterPortalOpen, async (req, res) => {
  try {
    const requestedEmail = normalizeEmail(req.query?.email || req.body?.email || '');
    const pendingResult = await resolveReporterPendingLoginChallenge(req, requestedEmail || null, {
      compatRequired: false,
      lookupSource: 'challenge-session',
    });

    logReporterAuth('challenge-session', {
      route: '/api/reporter-auth/challenge-session',
      normalizedEmail: requestedEmail || pendingResult.pending?.email || null,
      authModel: req?.reporterPortalAuthModel || 'none',
      sessionPresent: !!req?.session?.reporter,
      sessionExists: !!req?.session,
      verified: false,
      returnedStatusCode: pendingResult.ok ? 200 : (pendingResult.reason && pendingResult.reason !== 'missing' ? buildReporterOtpFailure(pendingResult.reason).statusCode : 401),
      action: pendingResult.ok ? 'pending-found' : 'pending-missing',
      pendingChallengeId: pendingResult.pending?.challengeId || null,
      reason: pendingResult.reason || null,
      persistenceSource: pendingResult.source || null,
    });

    if (pendingResult.ok) {
      if (pendingResult.restoredFromDb || pendingResult.source === 'db-email') {
        await restoreReporterPendingChallengePersistence(req, res, pendingResult.challenge || pendingResult.pending, {
          route: '/api/reporter-auth/challenge-session',
          source: pendingResult.source || 'db-email',
        });
      }
      return res.status(200).json({
        ok: true,
        authenticated: false,
        challenge: {
          challengeId: pendingResult.pending.challengeId,
          emailMasked: maskEmail(pendingResult.pending.email),
          expiresAt: pendingResult.pending.expiresAt || null,
          status: 'pending',
        },
        session: {
          expiresAt: pendingResult.pending.expiresAt || null,
          status: 'pending',
        },
        portal: req.reporterPortalState || null,
      });
    }

    if (pendingResult.reason && pendingResult.reason !== 'missing') {
      clearReporterPortalLoginChallengeCookie(res, req);
      await clearReporterLoginChallengeSession(req).catch(() => null);
      const failure = buildReporterOtpFailure(pendingResult.reason || 'session_missing');
      return res.status(failure.statusCode).json(failure.body);
    }

    const failure = buildReporterOtpFailure('session_missing');
    return res.status(failure.statusCode).json(failure.body);
  } catch (error) {
    logReporterAuthError('challenge-session', {
      route: '/api/reporter-auth/challenge-session',
      normalizedEmail: normalizeEmail(req.query?.email || req.body?.email || ''),
      authModel: req?.reporterPortalAuthModel || 'none',
      sessionPresent: !!req?.session?.reporter,
      sessionExists: !!req?.session,
      verified: false,
      returnedStatusCode: 500,
      errorMessage: error?.message || String(error),
    });
    return res.status(500).json({ ok: false, code: 'CHALLENGE_SESSION_LOAD_FAILED', message: 'Failed to load reporter challenge session.' });
  }
});

router.get('/auth/session', requireReporterPortalOpen, async (req, res) => {
  const handleVerifiedSession = async () => {
    logReporterAuth('session', buildReporterDataLogContext(req, {
      route: '/api/reporter-auth/session',
      verified: !!req.reporterPortal,
      returnedStatusCode: null,
      action: 'start',
    }));
    const submissions = await loadOwnedSubmissions(req.reporterPortal);
    const { summary } = await buildSummary(submissions);
    const expiresAt = req.reporterPortalSession && req.reporterPortalSession.expiresAt
      ? new Date(req.reporterPortalSession.expiresAt)
      : req.reporterPortalTokenPayload && req.reporterPortalTokenPayload.exp
      ? new Date(req.reporterPortalTokenPayload.exp * 1000)
      : null;

    logReporterAuth('session', buildReporterDataLogContext(req, {
      route: '/api/reporter-auth/session',
      verified: !!req.reporterPortal,
      resultCount: submissions.length,
      totalRecordsFound: submissions.length,
      reasonForZero: submissions.length === 0 ? 'no-records-found' : null,
      returnedStatusCode: 200,
      action: 'success',
    }));

    return res.status(200).json({
      ok: true,
      reporter: {
        id: req.reporterPortal.reporterId,
        email: req.reporterPortal.email,
        fullName: req.reporterPortal.fullName,
        reporterType: req.reporterPortal.reporterType,
        verificationLevel: req.reporterPortal.verificationLevel,
        status: req.reporterPortal.status,
      },
      session: {
        expiresAt,
      },
      portal: req.reporterPortalState || null,
      summary,
    });
  };

  try {
    if (isReporterAuthCompatRequest(req)) {
      const { token } = getReporterPortalTokenDetails(req);
      if (token || req.session?.reporter) {
        return requireReporterPortalAuth(req, res, (authError) => {
          if (authError) {
            logReporterAuthError('session', buildReporterDataLogContext(req, {
              route: '/api/reporter-auth/session',
              verified: !!req.reporterPortal,
              returnedStatusCode: 500,
              errorMessage: authError?.message || String(authError),
            }));
            return res.status(500).json({ ok: false, code: 'SESSION_LOAD_FAILED', message: 'Failed to load reporter session.' });
          }

          return handleVerifiedSession().catch((error) => {
            logReporterAuthError('session', buildReporterDataLogContext(req, {
              route: '/api/reporter-auth/session',
              verified: !!req.reporterPortal,
              returnedStatusCode: 500,
              errorMessage: error?.message || String(error),
            }));
            return res.status(500).json({ ok: false, code: 'SESSION_LOAD_FAILED', message: 'Failed to load reporter session.' });
          });
        });
      }

      const requestedEmail = normalizeEmail(req.query?.email || req.body?.email || '');
      const pendingResult = await resolveReporterPendingLoginChallenge(req, requestedEmail || null, { compatRequired: false });
      if (pendingResult.ok) {
        if (pendingResult.restoredFromDb || pendingResult.source === 'db-email') {
          await restoreReporterPendingChallengePersistence(req, res, pendingResult.challenge || pendingResult.pending, {
            route: '/api/reporter-auth/session',
            source: pendingResult.source || 'db-email',
          });
        }
        return res.status(200).json({
          ok: true,
          authenticated: false,
          reporter: null,
          challenge: {
            challengeId: pendingResult.pending.challengeId,
            emailMasked: maskEmail(pendingResult.pending.email),
            expiresAt: pendingResult.pending.expiresAt || null,
            status: 'pending',
          },
          session: {
            expiresAt: pendingResult.pending.expiresAt || null,
            status: 'pending',
          },
          portal: req.reporterPortalState || null,
        });
      }

      if (pendingResult.reason && pendingResult.reason !== 'missing') {
        clearReporterPortalLoginChallengeCookie(res, req);
        await clearReporterLoginChallengeSession(req).catch(() => null);
        const failure = buildReporterOtpFailure(pendingResult.reason || 'session_missing');
        return res.status(failure.statusCode).json(failure.body);
      }

      const failure = buildReporterOtpFailure('session_missing');
      return res.status(failure.statusCode).json(failure.body);
    }

    return requireReporterPortalAuth(req, res, (authError) => {
      if (authError) {
        logReporterAuthError('session', buildReporterDataLogContext(req, {
          route: '/api/reporter-auth/session',
          verified: !!req.reporterPortal,
          returnedStatusCode: 500,
          errorMessage: authError?.message || String(authError),
        }));
        return res.status(500).json({ ok: false, code: 'SESSION_LOAD_FAILED', message: 'Failed to load reporter session.' });
      }

      return handleVerifiedSession().catch((error) => {
        logReporterAuthError('session', buildReporterDataLogContext(req, {
          route: '/api/reporter-auth/session',
          verified: !!req.reporterPortal,
          returnedStatusCode: 500,
          errorMessage: error?.message || String(error),
        }));
        return res.status(500).json({ ok: false, code: 'SESSION_LOAD_FAILED', message: 'Failed to load reporter session.' });
      });
    });
  } catch (error) {
    logReporterAuthError('session', buildReporterDataLogContext(req, {
      route: '/api/reporter-auth/session',
      verified: !!req.reporterPortal,
      returnedStatusCode: 500,
      errorMessage: error?.message || String(error),
    }));
    return res.status(500).json({ ok: false, code: 'SESSION_LOAD_FAILED', message: 'Failed to load reporter session.' });
  }
});

router.get('/dashboard/summary', requireReporterPortalOpen, requireReporterPortalAuth, async (req, res) => {
  try {
    logReporterDashboard('stats', buildReporterDataLogContext(req, {
      route: '/api/reporter-portal/dashboard/summary',
      returnedStatusCode: null,
      action: 'start',
    }));
    const submissions = await loadOwnedSubmissions(req.reporterPortal);
    const { summary } = await buildSummary(submissions);
    logReporterDashboard('stats', buildReporterDataLogContext(req, {
      route: '/api/reporter-portal/dashboard/summary',
      action: 'success',
      totalRecordsFound: submissions.length,
      resultCount: submissions.length,
      reasonForZero: submissions.length === 0 ? 'no-records-found' : null,
      returnedStatusCode: 200,
    }));
    return res.status(200).json({ ok: true, summary });
  } catch (error) {
    logReporterDashboardError('stats', buildReporterDataLogContext(req, {
      route: '/api/reporter-portal/dashboard/summary',
      returnedStatusCode: 500,
      errorMessage: error?.message || String(error),
    }));
    return res.status(500).json({ ok: false, code: 'DASHBOARD_SUMMARY_FAILED', message: 'Failed to load dashboard summary.' });
  }
});

router.get('/submissions/stats', requireReporterPortalOpen, requireReporterPortalAuth, async (req, res) => {
  try {
    logReporterDashboard('stats', buildReporterDataLogContext(req, {
      route: '/api/reporter-portal/submissions/stats',
      returnedStatusCode: null,
      action: 'start',
    }));
    const submissions = await loadOwnedSubmissions(req.reporterPortal);
    const stats = await buildSummary(submissions);
    logReporterDashboard('stats', buildReporterDataLogContext(req, {
      route: '/api/reporter-portal/submissions/stats',
      action: 'success',
      totalRecordsFound: submissions.length,
      resultCount: submissions.length,
      reasonForZero: submissions.length === 0 ? 'no-records-found' : null,
      returnedStatusCode: 200,
    }));
    return res.status(200).json({ ok: true, ...stats });
  } catch (error) {
    logReporterDashboardError('stats', buildReporterDataLogContext(req, {
      route: '/api/reporter-portal/submissions/stats',
      returnedStatusCode: 500,
      errorMessage: error?.message || String(error),
    }));
    return res.status(500).json({ ok: false, code: 'SUBMISSION_STATS_FAILED', message: 'Failed to load submission stats.' });
  }
});

router.get('/submissions', requireReporterPortalOpen, requireReporterPortalAuth, async (req, res) => {
  try {
    const page = Math.max(parseInt(req.query && req.query.page || '1', 10), 1);
    const limit = Math.min(Math.max(parseInt(req.query && req.query.limit || '20', 10), 1), 100);
    const q = String(req.query && req.query.q || '').trim().toLowerCase();
    logReporterSubmissions('list', buildReporterSubmissionLogContext(req, {
      returnedStatusCode: null,
      action: 'start',
    }));

    const submissions = await loadOwnedSubmissions(req.reporterPortal);
    const publications = await resolveCommunityStoryPublications(submissions);
    const filtered = submissions.filter((submission) => {
      if (!matchesReporterStoryFilters(submission, publications.get(String(submission._id)), req.query)) return false;
      if (!q) return true;
      const haystack = [submission.headline, submission.body, submission.category, submission.desk, submission.track]
        .map((value) => String(value || '').toLowerCase())
        .join(' ');
      return haystack.includes(q);
    });

    const start = (page - 1) * limit;
    const items = filtered.slice(start, start + limit).map(doc => mapSubmission(doc, publications.get(String(doc._id))));
    logReporterSubmissions('list', buildReporterSubmissionLogContext(req, {
      action: 'success',
      resultCount: items.length,
      totalRecordsFound: submissions.length,
      total: filtered.length,
      reasonForZero: submissions.length === 0 ? 'no-records-found' : (filtered.length === 0 ? 'filtered-empty' : null),
      returnedStatusCode: 200,
    }));

    return res.status(200).json({
      ok: true,
      items,
      total: filtered.length,
      meta: {
        total: filtered.length,
        page,
        limit,
      },
    });
  } catch (error) {
    logReporterSubmissionsError('list', buildReporterSubmissionLogContext(req, {
      action: 'error',
      returnedStatusCode: 500,
      errorMessage: error?.message || String(error),
    }));
    return res.status(500).json({ ok: false, code: 'REPORTER_SUBMISSIONS_FETCH_FAILED', message: 'Failed to load submissions.' });
  }
});

router.get('/submissions/:id', requireReporterPortalOpen, requireReporterPortalAuth, async (req, res) => {
  try {
    const id = String(req.params && req.params.id || '').trim();
    if (!mongoose.isValidObjectId(id)) {
      return res.status(400).json({ ok: false, code: 'INVALID_SUBMISSION_ID', message: 'Invalid submission id.' });
    }

    const filter = buildReporterOwnershipFilter(req.reporterPortal);
    const submission = await allowOwnerDrafts(CommunitySubmission.findOne({ _id: id, ...filter }), req.reporterPortal).lean();
    if (!submission) {
      return res.status(404).json({ ok: false, code: 'SUBMISSION_NOT_FOUND', message: 'Submission not found.' });
    }

    return res.status(200).json({ ok: true, item: mapSubmission(submission, await publicationFor(submission)) });
  } catch (error) {
    console.error('[reporter-portal][submission-detail] failed');
    return res.status(500).json({ ok: false, code: 'SUBMISSION_DETAIL_FAILED', message: 'Failed to load submission detail.' });
  }
});

router.post('/submissions', requireReporterPortalOpen, requireReporterPortalAuth, readCommunityStoryLanguage, async (req, res) => {
  try {
    const reporterDoc = req._reporterPortalDoc || await ReporterContact.findById(req.reporterPortal.reporterId);
    if (!reporterDoc) {
      return res.status(403).json({ ok: false, code: 'REPORTER_NOT_FOUND', message: 'Reporter account not found.' });
    }

    draftWrite.validateInput(req.body);
    const status = toStoredStatusForCreate(req.body.action);
    const headline = (req.body.headline || '').trim();
    const story = (req.body.story || req.body.body || '').trim();
    const normalizedCategory = normalizeCommunityReporterCategory(req.body && req.body.category);
    draftWrite.validateContent(status, headline, story, req.body.generalEthicsAccepted);
    if (!normalizedCategory && (status !== 'DRAFT' || Object.hasOwn(req.body, 'category'))) {
      return res.status(400).json({
        ok: false,
        code: 'VALIDATION_FAILED',
        message: `Category must be one of: ${COMMUNITY_REPORTER_CATEGORIES.join(', ')}`,
      });
    }

    const key = req.get('Idempotency-Key');
    const draft = status === 'DRAFT' ? draftWrite.draftIdentity(req.reporterPortal, key, req.body) : null;
    if (key !== undefined && !draft) {
      return res.status(409).json({ ok: false, code: 'DRAFT_KEY_CONFLICT', message: 'To submit a saved draft, update its existing ID.' });
    }
    const contactPayload = {
      name: reporterDoc.fullName,
      email: req.reporterPortal.email,
      phone: req.body && (req.body.phone || req.body.contactPhone),
      whatsapp: req.body && (req.body.whatsapp || req.body.whatsappNumber),
      city: req.body && (req.body.city || (req.body.location && req.body.location.city) || reporterDoc.cityTownVillage),
      district: req.body && (req.body.district || (req.body.location && req.body.location.district) || reporterDoc.districtName),
      state: req.body && (req.body.state || (req.body.location && req.body.location.state) || reporterDoc.stateName),
      country: req.body && (req.body.country || (req.body.location && req.body.location.country) || reporterDoc.country),
      beat: req.body && (req.body.beat || req.body.primaryBeat || reporterDoc.primaryBeat),
      area: req.body && (req.body.area || (req.body.location && req.body.location.area) || reporterDoc.areaName),
      areaType: req.body && (req.body.areaType || reporterDoc.areaType),
      coverageScope: req.body && (req.body.coverageScope || reporterDoc.coverageScope),
      organisationName: req.body && (req.body.organisationName || req.body.organizationName || req.body.organization || reporterDoc.organisationName),
      portalAccessEnabled: reporterDoc.portalAccessEnabled !== false,
      portalAuthVersion: typeof reporterDoc.portalAuthVersion === 'number' ? reporterDoc.portalAuthVersion : 0,
      reporterType: reporterDoc.reporterType || 'community',
    };

    const deskMeta = inferSubmissionDeskMetadata(req.body || {});
    const attachments = extractSubmissionAttachments(req.body || {});
    const record = {
      ...(draft ? { ...draft, portalDraftPrivate: true } : { generalEthicsAccepted: true, generalEthicsAcceptedAt: new Date() }),
      reporterName: reporterDoc.fullName || 'Reporter',
      originalLanguage: req.communityStoryLanguage,
      reporterEmail: req.reporterPortal.email,
      reporterEmailNorm: req.reporterPortal.email,
      name: reporterDoc.fullName || 'Reporter',
      email: req.reporterPortal.email,
      headline,
      body: story,
      category: normalizedCategory,
      desk: deskMeta.desk || null,
      submissionType: deskMeta.submissionType || null,
      intakeSource: deskMeta.intakeSource || 'reporter_portal',
      track: deskMeta.track || null,
      status,
      reporterId: reporterDoc._id,
      ...authenticatedOwnerFields(req.reporterPortal),
      sourceType: reporterDoc.reporterType === 'journalist' ? 'journalist' : 'community',
      reporterVerificationLevel: mapVerificationLevelForSubmission(reporterDoc),
      phone: String(req.body && (req.body.phone || req.body.contactPhone) || '').trim() || undefined,
      phoneNumber: String(req.body && (req.body.phone || req.body.contactPhone) || '').trim() || undefined,
      contactNumber: String(req.body && (req.body.phone || req.body.contactPhone) || '').trim() || undefined,
      whatsapp: String(req.body && (req.body.whatsapp || req.body.whatsappNumber) || '').trim() || undefined,
      whatsappNumber: String(req.body && (req.body.whatsapp || req.body.whatsappNumber) || '').trim() || undefined,
      city: String(req.body && (req.body.city || (req.body.location && req.body.location.city) || reporterDoc.cityTownVillage) || '').trim() || undefined,
      district: String(req.body && (req.body.district || (req.body.location && req.body.location.district) || reporterDoc.districtName) || '').trim() || undefined,
      state: String(req.body && (req.body.state || (req.body.location && req.body.location.state) || reporterDoc.stateName) || '').trim() || undefined,
      country: String(req.body && (req.body.country || (req.body.location && req.body.location.country) || reporterDoc.country) || '').trim() || undefined,
      area: String(req.body && (req.body.area || (req.body.location && req.body.location.area) || reporterDoc.areaName) || '').trim() || undefined,
      areaType: String(req.body && (req.body.areaType || reporterDoc.areaType) || '').trim() || undefined,
      coverageScope: String(req.body && (req.body.coverageScope || reporterDoc.coverageScope) || '').trim() || undefined,
      beat: String(req.body && (req.body.beat || req.body.primaryBeat || reporterDoc.primaryBeat) || '').trim() || undefined,
      organisationName: String(req.body && (req.body.organisationName || req.body.organizationName || req.body.organization || reporterDoc.organisationName) || '').trim() || undefined,
      organisationType: String(req.body && (req.body.organisationType || req.body.organizationType || reporterDoc.organisationType) || '').trim() || undefined,
      portalAccessEnabled: reporterDoc.portalAccessEnabled !== false,
      portalAuthVersion: typeof reporterDoc.portalAuthVersion === 'number' ? reporterDoc.portalAuthVersion : 0,
      portalAuthStatus: reporterDoc.portalAccessEnabled === false ? 'disabled' : 'authenticated',
      contact: {
        name: reporterDoc.fullName || 'Reporter',
        email: req.reporterPortal.email,
        phone: String(req.body && (req.body.phone || req.body.contactPhone) || '').trim() || undefined,
        whatsappNumber: String(req.body && (req.body.whatsapp || req.body.whatsappNumber) || '').trim() || undefined,
      },
      attachments,
      mediaUrl: attachments[0] && attachments[0].url ? attachments[0].url : undefined,
      mediaLink: attachments[0] && attachments[0].url ? attachments[0].url : undefined,
      ipAddress: req.ip ? String(req.ip) : undefined,
      userAgent: req.get('user-agent') ? String(req.get('user-agent')) : undefined,
    };
    applySubmissionPatch(record, req.body, reporterDoc);
    let submission;
    let created = true;
    try {
      submission = await CommunitySubmission.create(record);
    } catch (err) {
      if (!draft || err.code !== 11000 || err.keyPattern?._id !== 1) throw err;
      submission = await allowOwnerDrafts(CommunitySubmission.findOne({
        ...draft, ...buildReporterOwnershipFilter(req.reporterPortal), status: 'DRAFT', portalDraftPrivate: true,
      }), req.reporterPortal);
      if (!submission) return res.status(409).json({ ok: false, code: 'DRAFT_KEY_CONFLICT',
        message: 'The draft request differs or the draft is no longer editable. Reload My Stories.' });
      created = false;
    }
    if (!draft) {
      try {
        await require('../services/reporterContactService').upsertReporterContactFromPayload(contactPayload);
        await require('../services/reporterIdentityResolution.service').resolveAndAttachForSubmission(submission, { req });
      } catch (_) { console.warn('[reporter-portal] submitted story directory sync deferred'); }
    }
    return res.status(created ? 201 : 200).json({ ok: true, ...(draft ? { created } : {}),
      item: mapSubmission(submission, await publicationFor(submission)) });
  } catch (error) {
    if (draftWrite.validationResponse(res, error)) return;
    console.error('[reporter-portal][create-submission] failed');
    return res.status(500).json({ ok: false, code: 'SUBMISSION_CREATE_FAILED', message: 'Failed to create submission.' });
  }
});

router.patch('/submissions/:id', requireReporterPortalOpen, requireReporterPortalAuth, readCommunityStoryLanguage, async (req, res) => {
  try {
    const id = String(req.params && req.params.id || '').trim();
    if (!mongoose.isObjectIdOrHexString(id)) {
      return res.status(400).json({ ok: false, code: 'INVALID_SUBMISSION_ID', message: 'Invalid submission id.' });
    }

    const filter = buildReporterOwnershipFilter(req.reporterPortal);
    const submission = await allowOwnerDrafts(CommunitySubmission.findOne({ _id: id, ...filter }), req.reporterPortal);
    if (!submission) {
      return res.status(404).json({ ok: false, code: 'SUBMISSION_NOT_FOUND', message: 'Submission not found.' });
    }

    draftWrite.validateInput(req.body);
    if (req.body && Object.prototype.hasOwnProperty.call(req.body, 'category') && !normalizeCommunityReporterCategory(req.body.category)) {
      return res.status(400).json({
        ok: false,
        code: 'VALIDATION_FAILED',
        message: `Category must be one of: ${COMMUNITY_REPORTER_CATEGORIES.join(', ')}`,
      });
    }

    const evidence = await publicationFor(submission);
    if (!canEditSubmission(submission, evidence)) {
      return res.status(409).json({ ok: false, code: 'SUBMISSION_NOT_EDITABLE', message: 'This submission can no longer be edited.' });
    }

    const priorStatus = submission.status;
    const nextStatus = toStoredStatusForUpdate(getCommunityReviewStatus(submission), req.body.action);
    if (req.communityStoryLanguage) submission.originalLanguage = req.communityStoryLanguage;
    applySubmissionPatch(submission, req.body || {}, req.reporterPortal);

    draftWrite.validateContent(nextStatus, submission.headline?.trim(), submission.body?.trim(), req.body.generalEthicsAccepted);
    if (nextStatus === 'SUBMITTED') {
      if (!normalizeCommunityReporterCategory(submission.category)) {
        return res.status(400).json({ ok: false, code: 'VALIDATION_FAILED', message: 'A supported story category is required.' });
      }
      submission.generalEthicsAccepted = true;
      submission.generalEthicsAcceptedAt = new Date();
      submission.portalDraftPrivate = false;
    }

    if (nextStatus) submission.status = nextStatus;
    submission.reporterEmailNorm = submission.reporterEmailNorm || req.reporterPortal.email;

    // Mongoose passes document-save conditions directly to the driver; unlike
    // findOne(), it does not cast the session's account ID to a BSON ObjectId.
    const ownerId = new mongoose.Types.ObjectId(filter.submittedByAccountId);
    submission.$where = { ...filter, submittedByAccountId: ownerId, reporterAccountId: ownerId,
      status: priorStatus, linkedArticleId: null, articleId: null, publishedAt: null,
      __v: submission.__v == null ? { $exists: false } : submission.__v };
    submission.increment();
    await submission.save();
    delete submission.$where;

    if (nextStatus !== 'DRAFT') try {
      const { resolveAndAttachForSubmission } = require('../services/reporterIdentityResolution.service');
      await resolveAndAttachForSubmission(submission, { req });
    } catch (_) { console.warn('[reporter-portal] submitted story directory sync deferred'); }

    return res.status(200).json({ ok: true, item: mapSubmission(submission, evidence) });
  } catch (error) {
    if (draftWrite.validationResponse(res, error)) return;
    console.error('[reporter-portal][update-submission] failed');
    return res.status(500).json({ ok: false, code: 'SUBMISSION_UPDATE_FAILED', message: 'Failed to update submission.' });
  }
});

router.resetRateLimitsForTests = function resetRateLimitsForTests() {
  otpRequestAttempts.clear();
  otpVerifyAttempts.clear();
  reporterAuthRequestBursts.clear();
};

module.exports = router;