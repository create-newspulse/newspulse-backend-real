# News Pulse Backend - Project Brain

This file contains durable repository context for coding agents and developers.

It is not a changelog, release log, implementation-status report, roadmap, or task tracker.

## Repository Identity

Repository:

`newspulse-backend-real-main`

Application:

News Pulse production backend API.

Primary runtime:

- Node.js
- Express
- MongoDB
- Render deployment

Primary entry point:

`server.js`

## Source of Truth

When documentation and implementation disagree, use this order:

1. current backend code
2. current automated tests
3. current route/middleware/service/model implementation
4. environment-safety code and `.env.example`
5. this `BRAIN.md`
6. maintained README/security/deployment documentation
7. Git history

Do not treat historical implementation-complete, deployment-complete, verified, or production-ready statements as proof of current behavior.

## Production Safety

This repository contains the production backend implementation.

Production data, credentials, authentication, email delivery, and external services must be protected.

Never:

- print or expose `.env`
- commit credentials or secret values
- hardcode database credentials
- hardcode JWT/session secrets
- hardcode SMTP/API credentials
- expose private keys or service-account credentials
- copy production secrets into documentation or tests
- silently connect local development to production services

Use `.env.example` to document variable names and safe examples.

The actual `.env` file is private and must not be copied into documentation, logs, prompts, or commits.

## Local / Production Isolation

Local development must remain isolated from production wherever practical.

Before modifying database, authentication, Reporter Portal OTP, email delivery, or destructive maintenance code, inspect the current environment-safety implementation and relevant tests.

Do not silently use:

- production MongoDB
- production email delivery
- production OTP delivery
- production authentication state
- production destructive maintenance operations

from localhost or test code.

## Authentication

The current implementation is authoritative.

Admin authentication currently includes credential-based routes such as `/admin/login`.

Do not revive or assume historical authentication designs merely because older routes or documentation still exist.

Before changing authentication, inspect:

- current auth routes
- auth middleware
- token/session implementation
- Founder protections
- related tests

Do not weaken authentication or Founder-only protections for convenience.

## Founder Protection

Founder authorization is a security boundary.

Routes or actions protected by Founder authentication must remain protected unless an intentional architecture change explicitly requires otherwise.

Never turn Founder-only authorization into a client-side-only check.

Destructive Founder/system actions require special care and current tests should be consulted before modification.

## Reporter Portal and OTP

Reporter Portal authentication and OTP delivery are active backend capabilities.

Relevant implementation includes Reporter authentication routes, OTP challenge persistence, delivery behavior, logging controls, mail configuration, and environment-safety checks.

The codebase currently contains both:

- general mailer/provider infrastructure
- development/stub email behavior

Do not assume the stub is obsolete merely because SMTP or Resend support exists.

Do not assume stub delivery is production-safe.

Inspect the actual route conditions, mail scope, environment checks, and tests before changing Reporter OTP behavior.

OTP codes, credentials, and email-provider secrets must never be exposed in documentation or logs intended for production.

Portal login requires one canonical `ReporterContact` for the verified mailbox.
Authentication reads persisted fields without Mongoose defaults: a missing or
invalid `portalAuthVersion`, `portalAccessEnabled`, or account `status` does
not grant access, even after an OTP request. Historical contacts in this state
need separate identity/standing triage; login and ordinary profile/story sync
must not provision over them. No automatic migration is implied.

Reporter challenges are bound to account, purpose and generation. Pre-existing
unbound challenges and Express bindings without a durable session row require
a fresh OTP. Directory visibility and professional verification do not change
account standing. An explicit standing change invalidates the previous
generation even if marking individual session rows revoked fails.

## Email

Mail functionality is implemented through current mailer/email modules and route-specific behavior.

Supported behavior can depend on:

- environment
- mail scope
- provider selection
- development-delivery mode
- production safety checks

Use the current implementation and tests as the source of truth.

Do not replace scoped mail behavior with a single global assumption without verifying all callers.

## Community Reporter

Community Reporter and Reporter Portal functionality are active backend systems.

Preserve current submission, identity, authentication, review, Founder-governance, and related safety behavior unless the requested change explicitly modifies that architecture.

Migration, normalization, repair, and cleanup scripts can affect stored data.

Never run destructive scripts against production merely to test them.

### Versioned Reporter transport

`npm run build` emits `build/reporter-runtime.json` in the deployable artifact.
At process startup the server compares that receipt with a fresh SHA-256 of
the running source tree: both entry points, both package manifests and locks,
root and nested application code, and the Node version. A missing, malformed
or stale receipt closes the versioned API. The receipt is not a signature,
an OCI image digest, a verification of installed dependencies, or a health or
database-readiness check. Do not regenerate it on startup to make a probe pass.
Do not put secrets or mutable runtime data in application code directories.

On the verified upstream, `GET /api/reporter-runtime/v1/contract` takes no
credentials. Require a fresh HTTP 200, JSON `ok:true`, matching
`contract:"np.community-reporter.v1"`, the complete required capabilities, and
`buildId:"sha256:<64 lowercase hex>"` matching an **independently approved**
artifact pin. The seven capability names and all supported method/path pairs
are defined in [the dispatch table](./middleware/reporterRuntimeContract.js).
The same `X-NP-Reporter-Build` and `X-NP-Reporter-Contract` response headers
identify a verified instance. A probe is not permission to submit or sign in.

For each supported operation, substitute `/api/reporter-runtime/v1/` for the
canonical `/api/` prefix and send the independently pinned `X-NP-Reporter-Build`
on **that request**. Use the existing method, authentication, cookies, ethics
declaration, body and (for first private drafts) `Idempotency-Key`. Query strings
on operations are preserved; object IDs are 24 hex characters. The guard runs
before body parsing and any canonical Reporter handler. Errors are
`428 REPORTER_BUILD_REQUIRED`, `412 REPORTER_BUILD_MISMATCH`,
`503 REPORTER_BUILD_UNVERIFIED` or `404 REPORTER_OPERATION_UNKNOWN`. On failure
or uncertainty, do not try an unversioned route. An uncertain write is not
proof that nothing was committed. Probe and operation traffic must bypass all
HTTP, CDN, service-worker and application caches; never follow a redirect.

**Mandatory deployment gate:** Use an authenticated, TLS-verified upstream
or independently controlled ingress that selects only the reviewed immutable
image **before forwarding any credentials, query, or body**. Bind the trusted
build pin to that image's provenance, installed dependencies and every eligible
replica. Verify routing config, replicas, path preservation, cache bypass, retries,
failover and exclusion of old images out of band; sampling a health endpoint
is not that verification. Keep the code and build receipt read-only until
restart. The current Render install-only recipe does not run the sealing build.
Package the receipt in CI and independently verify the final image before enabling.

Use a same-origin Frontend server proxy and a verified Admin rewrite to the
*versioned path* on that upstream. A same-origin browser path, login, flag,
anonymous `OPTIONS`, health check or previously seen build never proves routing.
Block unversioned Reporter aliases (including direct Backend, legacy and proxy
paths) at every externally reachable ingress. Keep unrelated authorized CMS
traffic intact; send Reporter-related CMS operations through the versioned
contract or the exclusively verified publisher destination. This application
preserves canonical handlers and cannot police an old instance or a different
proxy. While any of those prerequisites are unknown, keep private access, intake
and sensitive editorial operations closed, including during rollback.

For a Reporter-disabled release, keep **Community Reporter**, **Reporter Portal**
and **Youth Pulse Submissions** closed together. Both Backend entry points apply
[the closure check](./middleware/reporterClosure.js) before body parsers. It reads
effective settings per sensitive request and denies access if that read fails.
Intake and Portal paths honor their own availability settings. With all three
closed, Reporter-specific editorial reads/writes, journalist applications and
logout are also denied; a denied logout did **not** revoke a session. The primary
entry point applies the same decision to admitted versioned operations, including
Reporter article actions. Ordinary CMS publishing/saves, Founder controls and
public news are not gated. This does not close another origin, old worker or cache.

## Public Site Settings

Public Site Settings are an active backend capability.

Current implementation includes the model, controller, public route, and admin route.

Use current code and tests as the source of truth for:

- public published settings
- admin draft/published settings
- authentication
- environment separation
- CORS
- route behavior

`DEPLOYMENT_CHECKLIST.md` may contain operational history or feature-specific deployment guidance. Do not treat its historical implementation-status statements as current architecture proof.

## Security and Lockdown

Security/lockdown functionality is active.

Current route mounts include security, alerts, and threat/dashboard functionality.

`SECURITY_LOCKDOWN_ENDPOINTS.md` is supporting documentation, but current routes, middleware, services, and tests are authoritative.

Do not weaken:

- security authorization
- lockdown confirmation requirements
- incident handling
- threat controls
- alert protections

without an explicit requirement.

## News Pulse Engine

News Pulse Engine backend functionality includes system health/diagnostics and related operational checks.

Founder-only diagnostics must preserve their authorization boundary.

Provider health or availability must not be reported as healthy without evidence from the current implementation.

## Publishing and Public Content

Public content APIs must not expose unpublished or draft material unless an endpoint is explicitly designed and authorized to do so.

`GET /api/public/news/translation` matches a literal `translationKey` or
`translationGroupId` and a publicly visible, explicitly labelled edition.
Body text and `originalLang` never establish an edition. A supported locale
must resolve exactly; with no locale, prefer the visible source, then a stable
edition of the same unambiguous story. Invalid-only locales or nonscalar input
are 400, absent/nonpublic editions 404, conflicting identities 409, and
database failures 5xx. The read does not translate, publish or repair records.

When changing article lookups, translations, feeds, scheduling, publishing, or status behavior, inspect the current public-visibility tests and authorization rules.

## Environment Variables

Never infer production configuration from documentation alone.

Use:

- `.env.example`
- environment validation/safety code
- current runtime code
- tests

to determine required variable names and behavior.

Never display actual values from `.env`.

## Deployment

Production deployment is hosted on Render.

`server.js` is the production entry point unless the repository architecture is intentionally changed.

Before deployment-related changes:

- verify startup behavior
- verify environment requirements
- verify database safety
- verify authentication
- verify public/admin route behavior
- run applicable tests

Do not make deployment documentation itself the source of truth over current code.

## Tests and Validation

Current package scripts include:

- `npm run build` for syntax validation
- `npm test` for the Node test suite

For focused changes:

1. inspect `git status`
2. inspect the diff
3. run relevant focused tests
4. run `npm run build`
5. run broader tests when appropriate
6. inspect the final diff again

Do not fix unrelated historical test failures in the same change unless the task explicitly includes them.

## Maintenance Scripts

This repository contains migration, repair, inspection, cleanup, and verification scripts.

Treat scripts that mutate data as potentially destructive.

Before running one:

- inspect its code
- determine which database/environment it uses
- confirm whether it performs writes or deletes
- confirm local/staging versus production target

Never run a production repair, migration, cleanup, or destructive script simply as a development test.

## Documentation Policy

Keep documentation that provides continuing value for:

- architecture
- security
- deployment
- environment safety
- operational procedures

Avoid adding:

- temporary task status
- one-off debugging notes
- duplicate implementation reports
- outdated completion reports
- transient bug notes
- large snapshots of current implementation

Git history should preserve historical implementation details.

## Updating This Brain

Update `BRAIN.md` only when durable repository facts change, such as:

- architecture
- production safety rules
- authentication model
- source-of-truth hierarchy
- deployment architecture
- major subsystem ownership
- durable environment-isolation rules

Do not update it for routine fixes, task progress, temporary bugs, or release notes.
