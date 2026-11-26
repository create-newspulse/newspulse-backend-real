'use strict';

const { verifiedBuild } = require('../lib/reporterRuntimeBuild');

const ROOT = '/api/reporter-runtime', V1 = `${ROOT}/v1`;
const CONTRACT = 'np.community-reporter.v1';
const BUILD_HEADER = 'X-NP-Reporter-Build';
const capabilities = Object.freeze([
  'immutable-submitting-account', 'revocable-reporter-sessions', 'owner-only-unsubmitted-drafts',
  'idempotent-first-draft', 'explicit-final-ethics', 'idempotent-editorial-handoff',
  'authorized-multilingual-publication',
]);

// Only named method/path pairs may dispatch. This transport boundary is not an ACL.
const operations = new Map();
function allow(methods, prefix, suffixes) {
  for (const method of methods.split(' ')) {
    if (!operations.has(method)) operations.set(method, new Set());
    for (const suffix of suffixes.split(' ')) operations.get(method).add(`${prefix}/${suffix}`);
  }
}
const portal = '/reporter-portal', desk = '/admin/community-reporter';
allow('GET', portal, 'auth/session auth/challenge-session profile dashboard/summary submissions/stats submissions submissions/:id');
allow('POST', portal, 'auth/request-login-otp auth/verify-login-otp auth/logout profile/email/request-change profile/email/confirm-change submissions');
allow('PATCH', portal, 'profile submissions/:id');
allow('POST', '/community', 'submissions');
allow('POST', '/public/community-reporter', ':id/withdraw');
allow('GET', '/public/community', 'settings');
allow('GET', '/community-reporter', 'config');
allow('POST', '/journalists', 'apply');
allow('GET', desk, 'queue submissions submissions/:id contacts contacts/summary contacts/removed contacts/:id contacts/:id/profile contacts/:id/stories journalist-applications');
allow('POST', desk, 'submissions/:id/decision submissions/:id/trash submissions/:id/restore submissions/:id/withdraw contacts/:id/reassign-stories contacts/:id/remove-from-directory contacts/:id/restore contacts/rebuild network/profiles/:id/notes journalist-applications/:id/verify journalist-applications/:id/reject reporters/:id/status');
allow('PATCH', desk, 'contacts/:id submissions/:id/reporter-feedback');
allow('DELETE', desk, 'submissions/:id/permanent contacts/:id/permanent');
allow('GET', '/admin/community', 'stats my-stories contributors reporter-directory/lookup');
allow('GET POST', '/admin/settings', 'community-reporter');
allow('GET', '/articles', ':id :id/translation-status');
allow('PUT', '/articles', ':id');
allow('POST', '/articles', ':id/publish :id/unpublish :id/translations/generate');

function answer(res, status, body) {
  // Do not negotiate a 304 when a consumer needs fresh, complete build evidence.
  return res.status(status).type('application/json').end(JSON.stringify(body));
}

// Runs before CORS, diagnostics and admission control, including on early errors and OPTIONS.
function prepareReporterRuntimeResponse(req, res) {
  if (!/^\/api\/(?:api\/)?reporter-runtime(?:[/?]|$)/.test(req.url)) return false;
  res.set('Cache-Control', 'private, no-store, max-age=0');
  res.set('Surrogate-Control', 'no-store');
  res.set('CDN-Cache-Control', 'no-store');
  res.vary(BUILD_HEADER);
  return true;
}

function createReporterRuntimeContract(root) {
  const buildId = verifiedBuild(root);
  return function reporterRuntimeContract(req, res, next) {
    const q = req.url.indexOf('?');
    const name = q === -1 ? req.url : req.url.slice(0, q);
    if (name !== ROOT && !name.startsWith(`${ROOT}/`)) return next();
    const deny = (status, code) => answer(res, status, { ok: false, code });
    if (req.originalUrl !== req.url || !name.startsWith(`${V1}/`)) return deny(404, 'REPORTER_OPERATION_UNKNOWN');

    const suffix = name.slice(V1.length);
    const probe = req.method === 'GET' && suffix === '/contract' && q === -1;
    if (!probe && (!/^\/[a-zA-Z0-9/-]+$/.test(suffix) ||
        !operations.get(req.method)?.has(suffix.replace(/\/[a-fA-F0-9]{24}(?=\/|$)/g, '/:id')))) {
      return deny(404, 'REPORTER_OPERATION_UNKNOWN');
    }
    if (!buildId) return deny(503, 'REPORTER_BUILD_UNVERIFIED');
    if (!probe) {
      const expected = req.get(BUILD_HEADER);
      if (expected === undefined) return deny(428, 'REPORTER_BUILD_REQUIRED');
      if (expected !== buildId) return deny(412, 'REPORTER_BUILD_MISMATCH');
    }
    res.set(BUILD_HEADER, buildId);
    res.set('X-NP-Reporter-Contract', CONTRACT);
    if (probe) return answer(res, 200, { ok: true, contract: CONTRACT, buildId, capabilities });

    // Continue in this process before body parsing. Existing path-based policy sees the
    // canonical path and the original query. Never redirect or retry upstream.
    req.reporterRuntimeOperation = true;
    req.url = `/api${suffix}${q === -1 ? '' : req.url.slice(q)}`;
    req.originalUrl = req.url;
    return next();
  };
}

module.exports = { createReporterRuntimeContract, prepareReporterRuntimeResponse };
