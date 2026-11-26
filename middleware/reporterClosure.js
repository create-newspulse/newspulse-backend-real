'use strict';

const { getEffectiveCommunityAccessState } = require('../services/communityAccessToggleService');

const REPORTER_PORTAL_COOKIE_NAME = 'reporter_portal_session';
const allClosed = s => s.communityReporterClosed && s.reporterPortalClosed && s.youthPulseSubmissionsClosed;
const intakeClosed = s => !s.allowNewSubmissions;
const portalClosed = { ok: false, code: 'REPORTER_PORTAL_CLOSED', message: 'Reporter Portal is currently closed.' };
const reporterCookie = new RegExp(`(?:^|;)\\s*${REPORTER_PORTAL_COOKIE_NAME}\\s*=`);
const decisionFields = ['communityReporterClosed', 'reporterPortalClosed', 'youthPulseSubmissionsClosed',
  'allowNewSubmissions', 'allowMyStoriesPortal', 'allowJournalistApplications'];

function reject(res, status, body) {
  return res.set('Cache-Control', 'private, no-store, max-age=0').status(status).json(body);
}

function guard(closed, status, body) {
  return async (req, res, next) => {
    if (!req.reporterPortalState) {
      // One read-only decision per request, never reused across requests or workers.
      try {
        const state = await getEffectiveCommunityAccessState();
        if (!decisionFields.every(field => typeof state?.[field] === 'boolean')) throw new Error('Incomplete Reporter settings');
        req.reporterPortalState = state;
      } catch {
        console.error('[reporter-closure] effective access settings unavailable');
        return reject(res, 503, { ok: false, code: 'REPORTER_ACCESS_UNAVAILABLE', message: 'Reporter access settings unavailable.' });
      }
    }
    return closed(req.reporterPortalState) ? reject(res, status, body) : next();
  };
}

const requirePortalOpen = guard(s => !s.allowMyStoriesPortal, 503, portalClosed);
const requireLogoutOpen = guard(allClosed, 503, portalClosed);
const requireCommunityOpen = guard(intakeClosed, 503, {
  ok: false, code: 'COMMUNITY_REPORTER_CLOSED', message: 'Community Reporter is currently closed.',
});
const requireLegacyIntakeOpen = guard(intakeClosed, 503, {
  ok: false, code: 'COMMUNITY_CLOSED', message: 'Community Reporter submissions are currently closed.',
});
const requireYouthOpen = guard(s => s.youthPulseSubmissionsClosed, 403, {
  ok: false, success: false, message: 'Youth Pulse submissions are temporarily closed.',
});
const requireApplicationsOpen = guard(s => allClosed(s) || !s.allowJournalistApplications, 503, {
  ok: false, message: 'Journalist applications are currently closed.',
});
const requireDeskOpen = guard(allClosed, 503, {
  ok: false, code: 'REPORTER_DESK_CLOSED', message: 'Reporter editorial operations are currently closed.',
});

function requirePortalOperationOpen(req, res, next) {
  const logout = req.method === 'POST' && /^\/auth\/logout\/?$/i.test(req.path);
  return (logout ? requireLogoutOpen : requirePortalOpen)(req, res, next);
}

function requireOptionalReporterIntakeOpen(req, res, next) {
  return requireCommunityOpen(req, res, () => {
    // Do not authenticate a Reporter credential, or downgrade it to a guest tip, while the Portal is closed.
    if (/^Bearer /i.test(req.headers.authorization || '') || reporterCookie.test(req.headers.cookie || '') || req.session?.reporter) {
      return requirePortalOpen(req, res, next);
    }
    return next();
  });
}

function verificationUploadUnavailable(_req, res) {
  return reject(res, 404, {
    ok: false, code: 'JOURNALIST_VERIFICATION_NOT_AVAILABLE', message: 'Journalist verification is not currently available.',
  });
}

function reporterClosureAdmission(req, res, next) {
  // Express mounts are case-insensitive and tolerate trailing/adjacent mount slashes.
  // Classify only the pathname; never rewrite the request or inspect its body.
  const path = req.path.toLowerCase().replace(/\/+/g, '/').replace(/\/$/, '')
    .replace(/^\/(?:admin-api(?:\/api)?|api)(?=\/|$)/, '')
    .replace(/^\/public\/community-reporter(?=\/|$)/, '/community-reporter');
  if (/^\/reporter-runtime(?:\/|$)/.test(path)) {
    // A valid operation has already been dispatched by the primary entry point. The legacy entry cannot dispatch one.
    return reject(res, 404, { ok: false, code: 'REPORTER_OPERATION_UNKNOWN' });
  }
  if (req.method === 'POST') {
    if (path === '/community-reporter/upload-id') return verificationUploadUnavailable(req, res);
    if (['/reporter-portal/auth/logout', '/community-reporter/portal/auth/logout', '/reporter-auth/logout'].includes(path)) {
      return requireLogoutOpen(req, res, next);
    }
    if (path === '/community/youth-pulse/submissions' || path === '/community/submissions/youth-pulse') return requireYouthOpen(req, res, next);
    if (path === '/community/submissions' || path === '/community/stories/submit') return requireLegacyIntakeOpen(req, res, next);
    if (path === '/community-reporter/submit' || path === '/community-reporter/submissions') return requireOptionalReporterIntakeOpen(req, res, next);
    if (path === '/journalists/apply') return requireApplicationsOpen(req, res, next);
  }
  if (/^\/(?:reporter-auth|reporter-portal|community-reporter\/portal)(?:\/|$)/.test(path) ||
      /^\/community-reporter\/(?:my-stories|reporter-stories|[^/]+\/withdraw)$/.test(path) || path === '/community/stories/my') {
    return requirePortalOpen(req, res, next);
  }
  if (['/community-reporter/config', '/admin/community/settings', '/admin/community/settings/community-reporter'].includes(path)) return next();
  if (/^\/(?:admin\/(?:community|community-reporter|reporters|journalists)|community-reporter|journalists\/admin\/community)(?:\/|$)/.test(path) ||
      /^\/community\/(?:reporters|stats|submissions|stories\/[^/]+\/withdraw)$/.test(path) || path === '/reporters' ||
      (req.reporterRuntimeOperation && path.startsWith('/articles/'))) {
    return requireDeskOpen(req, res, next);
  }
  return next();
}

module.exports = {
  REPORTER_PORTAL_COOKIE_NAME, reporterClosureAdmission, requirePortalOpen, requirePortalOperationOpen,
  requireOptionalReporterIntakeOpen, requireLegacyIntakeOpen,
  requireApplicationsOpen, requireYouthOpen, verificationUploadUnavailable,
};
