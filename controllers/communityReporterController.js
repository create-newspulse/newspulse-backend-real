const mongoose = require('mongoose');
const CommunityReport = require('../models/CommunityReport');
const CommunitySubmission = require('../models/CommunitySubmission');
const ReporterContact = require('../models/ReporterContact');
const ReporterSession = require('../models/ReporterSession');
const ReporterProfile = require('../models/ReporterProfile');
const ReporterContactMethod = require('../models/ReporterContactMethod');
const ReporterBeat = require('../models/ReporterBeat');
const ReporterCoverage = require('../models/ReporterCoverage');
const ReporterStoryLink = require('../models/ReporterStoryLink');
const ReporterTask = require('../models/ReporterTask');
const ReporterActivityLog = require('../models/ReporterActivityLog');
const News = require('../models/News');
const Article = require('../models/Article');
const { logAudit } = require('../lib/audit');
const { normalizeEmail } = require('../lib/normalizeEmail');
let CommunityStory = null;
try { CommunityStory = require('../models/CommunityStory'); } catch (_) { /* optional model */ }
const CommunitySubmissionModel = require('../models/CommunitySubmission');
const { applyGroupedPublicationCounts } = require('../services/communityPublicationCounts');
const { editorialReferenceStages } = require('../services/reporterDraftScope');
const { upsertReporterContact } = require('../services/reporterContactService');
const { updateReporterStanding } = require('../services/reporterPortalSessionService');
const { canonicalMailbox, findMailboxCandidates, isGeneration } = require('../services/reporterPortalAccount');
const {
  findReporterContactByIdentifier,
  deriveReporterDirectoryStats,
} = require('../services/reporterLookup.service');
const {
  buildCommunitySubmissionAdminFilter,
  COMMUNITY_REVIEW_LABELS,
  getSubmissionDeskMetadata,
} = require('../services/communitySubmissionWorkflow');

function _isMongoReady() {
  return !!(mongoose.connection && mongoose.connection.readyState === 1);
}

function _isValidObjectId(id) {
  return !!id && mongoose.isValidObjectId(String(id));
}

function _actorLabel(req) {
  const admin = req && req.admin ? req.admin : null;
  return {
    id: admin && admin.id ? String(admin.id) : null,
    email: admin && admin.email ? String(admin.email) : null,
    role: admin && admin.role ? String(admin.role) : null,
  };
}

function _parseBool(value) {
  const v = String(value ?? '').trim().toLowerCase();
  return v === '1' || v === 'true' || v === 'yes' || v === 'on';
}

function _normalizeEmail(value) {
  const e = normalizeEmail(value);
  return e || null;
}

function _normalizePhone(value) {
  const p = String(value || '').trim();
  return p || null;
}

function _normalizePhoneValue(value) {
  const raw = String(value || '').trim();
  if (!raw) return null;
  const trimmed = raw.replace(/\s+/g, '');
  const digits = trimmed.replace(/\D/g, '');
  if (digits.length < 7) return null;
  if (/^0+$/.test(digits)) return null;
  return trimmed;
}

function _normalizeKnownPhoneValue(value) {
  const normalized = _normalizePhoneValue(value);
  if (normalized) return normalized;
  const raw = String(value || '').trim();
  if (!raw) return null;
  const digits = raw.replace(/\D/g, '');
  const hasMask = /[xX*]/.test(raw);
  if (hasMask && digits.length >= 2) return raw.replace(/\s+/g, '');
  return null;
}

function _firstNonEmptyString(...values) {
  for (const value of values) {
    if (value === null || value === undefined) continue;
    const text = String(value).trim();
    if (text) return text;
  }
  return null;
}

function _toDateOrNull(value) {
  if (!value) return null;
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
}

function _toIsoOrNull(value) {
  const date = _toDateOrNull(value);
  return date ? date.toISOString() : null;
}

function _normalizeStatusToken(value) {
  return String(value || '').trim().toLowerCase().replace(/[\s-]+/g, '_');
}

function _normalizeLocationText(value) {
  const text = _firstNonEmptyString(value);
  if (!text) return null;
  const token = _normalizeStatusToken(text);
  if (['na', 'n_a', 'n/a', 'null', 'undefined', 'unknown'].includes(token)) return null;
  return text;
}

function _normalizeBeatLabel(value) {
  return _firstNonEmptyString(value);
}

function _normalizeAreaType(value) {
  const token = _normalizeStatusToken(value);
  return token || null;
}

function _normalizeVerificationForDirectory(value) {
  const token = _normalizeStatusToken(value);
  if (!token) return null;
  if (['verified', 'verified_journalist', 'journalist_verified'].includes(token)) return 'verified';
  if (['pending', 'journalist_pending'].includes(token)) return 'pending';
  if (token === 'limited') return 'limited';
  if (['revoked', 'restricted'].includes(token)) return 'revoked';
  if (['community_default', 'unverified', 'new', 'contacted', 'active_contributor', 'trusted_local'].includes(token)) return 'community_default';
  return null;
}

function _normalizeVerificationInput(value) {
  const normalized = _normalizeVerificationForDirectory(value);
  return normalized || null;
}

function _normalizeReporterTypeForDirectory(value) {
  const token = _normalizeStatusToken(value);
  if (!token) return null;
  if (['journalist', 'professional'].includes(token)) return 'journalist';
  if (token === 'community') return 'community';
  return null;
}

function _normalizeDirectoryStatus(value) {
  const token = _normalizeStatusToken(value);
  if (!token) return null;
  if (['hidden', 'hide', 'soft_deleted', 'removed_from_view'].includes(token)) return 'removed';
  if (['banned', 'archived', 'deleted', 'removed'].includes(token)) return 'removed';
  if (['blocked', 'suspended', 'watchlist', 'revoked'].includes(token)) return 'blocked';
  if (['active', 'verified', 'approved', 'community_default', 'pending', 'new'].includes(token)) return 'active';
  return null;
}

function _isArchivedLikeReporterStatus(value) {
  return _resolveReporterDirectoryStatusValue(value) === 'removed';
}

function _hasExplicitReporterDirectoryRemoval(source) {
  if (!source || typeof source !== 'object') return false;

  if (_toDateOrNull(source.archivedAt || null) || _toDateOrNull(source.deletedAt || null)) {
    return true;
  }

  if (source.archivedBy !== undefined && source.archivedBy !== null) return true;
  if (source.deletedBy !== undefined && source.deletedBy !== null) return true;

  return false;
}

function _resolveReporterDirectoryStatusValue(source) {
  if (!source || typeof source !== 'object') {
    return _normalizeDirectoryStatus(source) || 'active';
  }

  const explicitDirectoryStatus = _normalizeDirectoryStatus(source.directoryStatus);
  if (explicitDirectoryStatus === 'active' || explicitDirectoryStatus === 'removed') {
    return explicitDirectoryStatus;
  }

  if (_hasExplicitReporterDirectoryRemoval(source)) {
    return 'removed';
  }

  return 'active';
}

function _hasPermanentDeleteConfirmation(req) {
  if (_parseBool(req?.query?.confirmPermanentDelete) === true) return true;
  if (_parseBool(req?.body?.confirmPermanentDelete) === true) return true;
  if (_parseBool(req?.query?.confirm) === true) return true;
  if (_parseBool(req?.body?.confirm) === true) return true;
  if (_parseBool(req?.body?.confirmed) === true) return true;
  const confirmationText = _firstNonEmptyString(req?.body?.confirmation, req?.body?.confirmationText, req?.body?.confirmText);
  return String(confirmationText || '').trim().toUpperCase() === 'DELETE';
}

function _buildReporterContactPermanentDeleteContract() {
  return {
    endpoint: '/api/admin/community-reporter/contacts/bulk-delete',
    method: 'POST',
    requiredPayload: {
      ids: ['contactId'],
      confirmPermanentDelete: true,
    },
    confirmationField: 'confirmPermanentDelete',
    confirmationType: 'boolean',
    confirmationValue: true,
    legacyConfirmationFallbacks: ['confirm=true', 'confirmed=true', 'confirmationText=DELETE'],
    allowedState: 'removed',
  };
}

function _summarizeBulkReporterContactFailures(skipped) {
  const normalizedSkipped = Array.isArray(skipped)
    ? skipped
        .filter((entry) => entry && typeof entry === 'object')
        .map((entry) => ({
          ...entry,
          ...(entry.id !== undefined && entry.id !== null ? { id: String(entry.id) } : {}),
        }))
    : [];

  const failedEntries = normalizedSkipped.filter((entry) => !!entry.id);
  const missingEntries = failedEntries.filter((entry) => entry.code === 'CONTACT_NOT_FOUND');
  const invalidStateEntries = failedEntries.filter((entry) => entry.code === 'CONTACT_NOT_REMOVED');
  const blockedEntries = failedEntries.filter(
    (entry) => entry.code !== 'CONTACT_NOT_FOUND' && entry.code !== 'CONTACT_NOT_REMOVED'
  );

  return {
    skipped: normalizedSkipped,
    failedEntries,
    failedIds: failedEntries.map((entry) => entry.id),
    missingEntries,
    missingIds: missingEntries.map((entry) => entry.id),
    invalidStateEntries,
    invalidStateIds: invalidStateEntries.map((entry) => entry.id),
    blockedEntries,
    blockedIds: blockedEntries.map((entry) => entry.id),
  };
}

function _canPermanentlyDeleteReporterStatus(value, { allowActive = false } = {}) {
  if (allowActive === true) return true;
  return _isArchivedLikeReporterStatus(value);
}

function _buildBulkReporterContactMutationResponse(removedIds, skipped) {
  const normalizedRemovedIds = Array.isArray(removedIds) ? removedIds.filter(Boolean).map((id) => String(id)) : [];
  const normalizedSkipped = Array.isArray(skipped) ? skipped : [];

  return {
    success: true,
    message: 'Bulk remove from directory completed',
    mode: 'soft',
    hidden: true,
    removed: true,
    removedCount: normalizedRemovedIds.length,
    removedIds: normalizedRemovedIds,
    deletedCount: normalizedRemovedIds.length,
    deletedIds: normalizedRemovedIds,
    skipped: normalizedSkipped,
  };
}

function _buildBulkReporterContactRestoreResponse(restoredIds, skipped) {
  const normalizedRestoredIds = Array.isArray(restoredIds) ? restoredIds.filter(Boolean).map((id) => String(id)) : [];
  const failureSummary = _summarizeBulkReporterContactFailures(skipped);

  return {
    success: true,
    message: 'Bulk restore completed',
    mode: 'restore',
    successCount: normalizedRestoredIds.length,
    restoredCount: normalizedRestoredIds.length,
    restoredIds: normalizedRestoredIds,
    failedCount: failureSummary.failedIds.length,
    failedIds: failureSummary.failedIds,
    missingCount: failureSummary.missingIds.length,
    missingIds: failureSummary.missingIds,
    invalidStateCount: failureSummary.invalidStateIds.length,
    invalidStateIds: failureSummary.invalidStateIds,
    blockedCount: failureSummary.blockedIds.length,
    blockedIds: failureSummary.blockedIds,
    failures: failureSummary.failedEntries,
    skipped: failureSummary.skipped,
  };
}

function _buildBulkReporterContactPermanentDeleteResponse(deletedIds, skipped) {
  const normalizedDeletedIds = Array.isArray(deletedIds) ? deletedIds.filter(Boolean).map((id) => String(id)) : [];
  const failureSummary = _summarizeBulkReporterContactFailures(skipped);

  return {
    success: true,
    message: 'Bulk permanent delete completed',
    mode: 'hard',
    successCount: normalizedDeletedIds.length,
    deletedCount: normalizedDeletedIds.length,
    deletedIds: normalizedDeletedIds,
    failedCount: failureSummary.failedIds.length,
    failedIds: failureSummary.failedIds,
    missingCount: failureSummary.missingIds.length,
    missingIds: failureSummary.missingIds,
    invalidStateCount: failureSummary.invalidStateIds.length,
    invalidStateIds: failureSummary.invalidStateIds,
    blockedCount: failureSummary.blockedIds.length,
    blockedIds: failureSummary.blockedIds,
    failures: failureSummary.failedEntries,
    skipped: failureSummary.skipped,
  };
}

function _buildDirectoryVisibilityState(status) {
  const normalizedStatus = _normalizeDirectoryStatus(status) || 'active';
  const isRemovedFromDirectory = normalizedStatus === 'removed';

  return {
    status: normalizedStatus,
    directoryState: isRemovedFromDirectory ? 'removed' : 'active',
    directoryStatus: isRemovedFromDirectory ? 'removed' : 'active',
    isRemovedFromDirectory,
    isVisibleInDirectory: !isRemovedFromDirectory,
  };
}

function _canRemoveReporterContactStatus(value) {
  return _buildDirectoryVisibilityState(_resolveReporterDirectoryStatusValue(value)).directoryStatus === 'active';
}

function _canRestoreReporterContactStatus(value) {
  return _buildDirectoryVisibilityState(_resolveReporterDirectoryStatusValue(value)).directoryStatus === 'removed';
}

function _normalizeBulkReporterContactIds(input) {
  const receivedIds = Array.isArray(input)
    ? input
        .map((value) => {
          if (typeof value === 'string') return value;
          if (value === null || value === undefined) return '';
          if (typeof value === 'number' || typeof value === 'bigint') return String(value);
          if (typeof value === 'object') {
            return _firstNonEmptyString(value.id, value._id, value.reporterContactId, value.contactId);
          }
          return String(value || '');
        })
        .map((value) => String(value || '').trim())
        .filter(Boolean)
    : [];

  const validIds = [];
  const invalidIds = [];
  const seenValid = new Set();
  const seenInvalid = new Set();

  for (const id of receivedIds) {
    if (_isValidObjectId(id)) {
      const normalized = String(id);
      if (!seenValid.has(normalized)) {
        seenValid.add(normalized);
        validIds.push(normalized);
      }
      continue;
    }

    if (!seenInvalid.has(id)) {
      seenInvalid.add(id);
      invalidIds.push(id);
    }
  }

  return {
    receivedIds,
    validIds,
    invalidIds,
    receivedCount: receivedIds.length,
  };
}

function _logReporterBulkHideDiagnostics(payload) {
  console.log('[reporter-bulk-hide]', {
    receivedIds: Array.isArray(payload?.receivedIds) ? payload.receivedIds : [],
    validIds: Array.isArray(payload?.validIds) ? payload.validIds : [],
    invalidIds: Array.isArray(payload?.invalidIds) ? payload.invalidIds : [],
    matchedCount: Number(payload?.matchedCount || 0),
    updatedCount: Number(payload?.updatedCount || 0),
  });
}

function _resolveReporterContactIdFromRequest(req) {
  const candidates = [
    req?.params?.id,
    req?.body?.contactId,
    req?.body?.id,
    req?.body?.reporterContactId,
    req?.query?.contactId,
    req?.query?.id,
  ];
  for (const candidate of candidates) {
    const value = String(candidate || '').trim();
    if (value) {
      return {
        id: value,
        source: candidate === req?.params?.id
          ? 'params.id'
          : candidate === req?.body?.contactId
            ? 'body.contactId'
            : candidate === req?.body?.id
              ? 'body.id'
              : candidate === req?.body?.reporterContactId
                ? 'body.reporterContactId'
                : candidate === req?.query?.contactId
                  ? 'query.contactId'
                  : 'query.id',
      };
    }
  }
  return { id: '', source: null };
}

function _logHideReporterContactDiagnostics(req, payload) {
  if (!_shouldLogAdminProfilePhoneDiagnostics(req)) return;
  console.log('[reporter-contact-hide]', {
    receivedId: payload?.receivedId || null,
    idSource: payload?.idSource || null,
    isValidObjectId: payload?.isValidObjectId === true,
    foundContact: payload?.foundContact === true,
    action: payload?.action || null,
  });
}

function _maskPhoneForDirectory(value) {
  const raw = String(value || '').trim();
  if (!raw) return null;
  const digits = raw.replace(/\D/g, '');
  if (digits.length <= 4) return raw;
  return `xxxxxx${digits.slice(-4)}`;
}

function _firstDirectoryPhoneValue(...values) {
  for (const value of values) {
    const normalized = _normalizePhoneValue(value);
    if (normalized) return normalized;
  }
  return null;
}

function _extractMethodValue(methods, wantedType) {
  const rows = Array.isArray(methods) ? methods : [];
  const normalizedType = _normalizeStatusToken(wantedType || '');
  const matches = rows
    .filter((method) => _normalizeStatusToken(method?.type || '') === normalizedType && _normalizeStatusToken(method?.status || 'active') === 'active')
    .sort((a, b) => Number(b?.isPrimary === true) - Number(a?.isPrimary === true));
  for (const method of matches) {
    const value = _firstNonEmptyString(method?.normalized, method?.value);
    if (value) return value;
  }
  return null;
}

function _buildDirectoryQualityFlags(input) {
  const fullPhone = _normalizePhoneValue(input?.phoneFull || input?.phone || null);
  const missingPhone = !fullPhone;
  const missingLocation = ![
    input?.city,
    input?.district,
    input?.state,
    input?.country,
    input?.area,
  ].some((value) => _firstNonEmptyString(value));
  const verification = _normalizeVerificationForDirectory(input?.verification || input?.verificationLevel || null) || 'community_default';
  const needsVerification = verification !== 'verified' && verification !== 'limited';

  return {
    missingPhone,
    missingLocation,
    needsVerification,
  };
}

function _parseBooleanQuery(value) {
  if (value === undefined || value === null || value === '') return null;
  const token = _normalizeStatusToken(value);
  if (['1', 'true', 'yes', 'y', 'on'].includes(token)) return true;
  if (['0', 'false', 'no', 'n', 'off'].includes(token)) return false;
  return null;
}

function _parsePositiveIntQuery(value, fallback, { min = 1, max = Number.MAX_SAFE_INTEGER } = {}) {
  const parsed = parseInt(String(value ?? ''), 10);
  if (!Number.isFinite(parsed)) return fallback;
  if (parsed < min) return fallback;
  return Math.min(parsed, max);
}

function _normalizeOptionalFilterValue(value) {
  const token = _normalizeStatusToken(value);
  if (!token) return null;
  if (['all', 'any', 'default', 'none', 'null', 'undefined', 'select', 'select_state', 'select_district', 'select_city', 'all_states', 'all_districts', 'all_cities', 'all_countries'].includes(token)) {
    return null;
  }
  return token;
}

function _summarizeManualOverrideState(overrides) {
  if (!overrides || typeof overrides !== 'object') return null;
  const rows = Object.values(overrides).filter((row) => row && row.enabled === true && row.updatedAt);
  if (!rows.length) return null;
  rows.sort((a, b) => new Date(String(b.updatedAt || 0)).getTime() - new Date(String(a.updatedAt || 0)).getTime());
  return {
    updatedAt: _toIsoOrNull(rows[0].updatedAt),
  };
}

function _isLocalDiagnosticsRequest(req) {
  const host = String(req?.headers?.host || req?.get?.('host') || '').toLowerCase();
  const origin = String(req?.headers?.origin || '').toLowerCase();
  const forwardedFor = String(req?.headers?.['x-forwarded-for'] || '').toLowerCase();
  return [host, origin, forwardedFor].some((value) => value.includes('localhost') || value.includes('127.0.0.1'));
}

function _logLocalDirectoryDiagnostics(req, payload) {
  if (!_isLocalDiagnosticsRequest(req)) return;
  const safePayload = {
    routePath: payload?.routePath || null,
    dbName: payload?.dbName || null,
    queryParamsReceived: payload?.queryParamsReceived || {},
    defaultLimit: payload?.defaultLimit ?? null,
    defaultPage: payload?.defaultPage ?? null,
    normalizedPagination: payload?.normalizedPagination || {},
    usedFirstPageFallback: payload?.usedFirstPageFallback === true,
    filtersReceived: payload?.filtersReceived || {},
    effectiveFilters: payload?.effectiveFilters || {},
    totalRowsReturned: payload?.totalRowsReturned ?? null,
    skippedRows: payload?.skippedRows || { total: 0, reasons: {} },
  };
  console.log('[LOCALHOST][reporter-directory]', JSON.stringify(safePayload));
}

function _shouldLogAdminProfilePhoneDiagnostics(req) {
  if (_isLocalDiagnosticsRequest(req)) return true;
  return String(process.env.NODE_ENV || '').toLowerCase() !== 'production'
    && String(process.env.REPORTER_CONTACTS_DEBUG || '').trim() === '1';
}

function _logAdminProfilePhoneDiagnostics(req, payload) {
  if (!_shouldLogAdminProfilePhoneDiagnostics(req)) return;
  console.log('[reporter-contact-backend-phone]', {
    reporterId: payload?.reporterId || null,
    email: payload?.email || null,
    dbPhone: payload?.dbPhone || null,
    dbPhoneNumber: payload?.dbPhoneNumber || null,
    dbMobile: payload?.dbMobile || null,
    dbContactNumber: payload?.dbContactNumber || null,
    dbWhatsapp: payload?.dbWhatsapp || null,
    dbAlternatePhone: payload?.dbAlternatePhone || null,
    dbMethodPhone: payload?.dbMethodPhone || null,
    dbMethodWhatsapp: payload?.dbMethodWhatsapp || null,
    dbPrimaryPhone: payload?.dbPrimaryPhone || null,
    dbMaskedPhone: payload?.dbMaskedPhone || null,
    dbPhonePreview: payload?.dbPhonePreview || null,
    listPhonePreview: payload?.listPhonePreview || null,
    responsePhone: payload?.responsePhone || null,
    responseWhatsapp: payload?.responseWhatsapp || null,
    responseMaskedPhone: payload?.responseMaskedPhone || null,
    responsePhonePreview: payload?.responsePhonePreview || null,
    phoneDropped: payload?.phoneDropped === true,
    whatsappDropped: payload?.whatsappDropped === true,
  });
}

function _logAdminDrawerDiagnostics(req, payload) {
  if (!_shouldLogAdminProfilePhoneDiagnostics(req)) return;
  console.log('[reporter-contact][admin-drawer]', {
    reporterId: payload?.reporterId || null,
    email: payload?.email || null,
    hasPhone: payload?.hasPhone === true,
    hasWhatsapp: payload?.hasWhatsapp === true,
    city: payload?.city || null,
    state: payload?.state || null,
    coverageScope: payload?.coverageScope || null,
    storiesCount: Number(payload?.storiesCount || 0),
    approvedCount: Number(payload?.approvedCount || 0),
    pendingCount: Number(payload?.pendingCount || 0),
    notesCount: Number(payload?.notesCount || 0),
    tasksCount: Number(payload?.tasksCount || 0),
    activityCount: Number(payload?.activityCount || 0),
    fieldPresence: payload?.fieldPresence || {},
  });
}

function _logCompareListVsProfileDiagnostics(req, payload) {
  if (!_shouldLogAdminProfilePhoneDiagnostics(req)) return;
  console.log('[reporter-contact][compare-list-vs-profile]', {
    reporterId: payload?.reporterId || null,
    email: payload?.email || null,
    dbPhone: payload?.dbPhone || null,
    dbMaskedPhone: payload?.dbMaskedPhone || null,
    listPhonePreview: payload?.listPhonePreview || null,
    profilePhone: payload?.profilePhone || null,
    profileMaskedPhone: payload?.profileMaskedPhone || null,
  });
}

function _logReporterContactListShapeDiagnostics(req, rows) {
  if (!_shouldLogAdminProfilePhoneDiagnostics(req)) return;
  for (const row of Array.isArray(rows) ? rows : []) {
    console.log('[reporter-contact-list-shape]', {
      email: row?.email || null,
      reporterContactId: row?.reporterContactId || row?.contactId || row?.id || null,
      responseId: row?.id || null,
      response_id: row?._id || null,
      responseContactId: row?.contactId || null,
    });
  }
}

function _shouldLogReporterContactPipeline() {
  const enabled = String(process.env.REPORTER_CONTACT_PIPELINE_LOG || '').trim() === '1';
  const env = String(process.env.NODE_ENV || '').toLowerCase();
  return enabled || (env && env !== 'production');
}

function _logReporterContactPipeline(payload) {
  if (!_shouldLogReporterContactPipeline()) return;
  try {
    console.log('[reporter-contact-pipeline]', payload);
  } catch (_) {}
}

function _logReporterContactsApi(req, payload) {
  if (!_shouldLogReporterContactPipeline() && !_isLocalDiagnosticsRequest(req)) return;
  try {
    console.log('[reporter-contacts-api]', {
      route: req?.originalUrl || `${req?.baseUrl || ''}${req?.path || ''}` || null,
      method: req?.method || null,
      id: payload?.id || null,
      count: payload?.count ?? null,
      ok: payload?.ok === true,
      error: payload?.error || null,
    });
  } catch (_) {}
}

function _buildEmptyReporterContactsListResponse({ page = 1, limit = 50 } = {}) {
  const summary = _buildReporterDirectorySummaryPayload([]);
  return {
    ok: true,
    success: true,
    items: [],
    total: 0,
    page,
    limit,
    summary,
    stats: _buildReporterDirectoryStatsPayload(summary),
  };
}

function _buildFieldPresenceMap(profileContract) {
  return {
    phone: !!_normalizeKnownPhoneValue(profileContract?.phone || profileContract?.maskedPhone || profileContract?.phonePreview || null),
    whatsapp: !!_normalizePhoneValue(profileContract?.whatsappNumber || null),
    email: !!_normalizeEmail(profileContract?.email || null),
    city: !!_firstNonEmptyString(profileContract?.location?.city),
    state: !!_firstNonEmptyString(profileContract?.location?.state),
    coverageScope: !!_firstNonEmptyString(profileContract?.coverage?.scope),
    coverageAreas: Array.isArray(profileContract?.coverage?.areas) && profileContract.coverage.areas.length > 0,
    beats: Array.isArray(profileContract?.coverage?.beats) && profileContract.coverage.beats.length > 0,
    stories: Number(profileContract?.tabCounts?.stories || 0) > 0,
    notes: Number(profileContract?.tabCounts?.notes || 0) > 0,
    tasks: Number(profileContract?.tabCounts?.tasks || 0) > 0,
    activity: Number(profileContract?.tabCounts?.activity || 0) > 0,
  };
}

function _shouldLogReporterDirectorySourceCounts(req) {
  if (_isLocalDiagnosticsRequest(req)) return true;
  return String(process.env.NODE_ENV || '').toLowerCase() !== 'production'
    && String(process.env.REPORTER_CONTACTS_DEBUG || '').trim() === '1';
}

async function _getReporterDirectorySourceCounts(contactCount, returnedCount) {
  const sourceCounts = {
    reporterContact: Number(contactCount || 0),
    communitySubmission: 0,
    communityReport: 0,
    communityStorySourceCommunity: 0,
    returned: Number(returnedCount || 0),
  };

  try {
    sourceCounts.communitySubmission = await CommunitySubmission.countDocuments({
      isDeleted: { $ne: true },
      $or: [
        { sourceType: { $in: ['community', 'journalist'] } },
        { sourceType: { $exists: false } },
        { sourceType: null },
        { sourceType: '' },
      ],
    });
  } catch (_) {}

  try {
    sourceCounts.communityReport = await CommunityReport.countDocuments({});
  } catch (_) {}

  try {
    const db = mongoose?.connection?.db;
    if (db) {
      const collections = await db.listCollections({ name: 'communityreporterstories' }).toArray();
      if (Array.isArray(collections) && collections.length) {
        sourceCounts.communityStorySourceCommunity = await db.collection('communityreporterstories').countDocuments({ source: 'community' });
      }
    }
  } catch (_) {}

  return sourceCounts;
}

function _buildReporterDirectoryCountsPayload(rows) {
  const seen = new Set();
  const counts = {
    activeCount: 0,
    removedCount: 0,
    totalCount: 0,
  };

  for (const row of Array.isArray(rows) ? rows : []) {
    const identity = _firstNonEmptyString(row?.reporterContactId, row?.contactId, row?.id, row?._id, _normalizeEmail(row?.email || null), _normalizePhoneValue(row?.fullPhone || row?.phone || null));
    if (identity && seen.has(identity)) continue;
    if (identity) seen.add(identity);
    const directoryStatus = _buildDirectoryVisibilityState(_resolveReporterDirectoryStatusValue(row)).directoryStatus;
    if (directoryStatus === 'removed') counts.removedCount += 1;
    else counts.activeCount += 1;
  }

  counts.totalCount = counts.activeCount + counts.removedCount;

  return counts;
}

function _buildReporterDirectoryStatsPayload(summary, counts) {
  const activeCount = Number(counts?.activeCount || 0);
  const removedCount = Number(counts?.removedCount || 0);
  const totalCount = activeCount + removedCount;

  return {
    totalReporters: totalCount,
    totalCount,
    activeCount,
    removedCount,
    verified: Number(summary?.verified || 0),
    verifiedCount: Number(summary?.verified || 0),
    missingPhone: Number(summary?.missingPhone || 0),
    missingPhoneCount: Number(summary?.missingPhone || 0),
    missingLocation: Number(summary?.missingLocation || 0),
    missingLocationCount: Number(summary?.missingLocation || 0),
    activeThisMonth: Number(summary?.activeThisMonth || 0),
    newThisMonth: Number(summary?.newThisMonth || 0),
    lastSubmission: summary?.lastSubmissionAt || null,
  };
}

function _hasRealReporterDirectoryFilters(effectiveFilters) {
  if (!effectiveFilters || typeof effectiveFilters !== 'object') return false;
  const entries = Object.entries(effectiveFilters);
  return entries.some(([key, value]) => {
    if (value === null || value === undefined) return false;
    if (key === 'includeArchived') return value === true;
    return true;
  });
}

function _buildReporterDirectoryCountQuery(req) {
  return {
    ...(req?.query || {}),
    q: undefined,
    search: undefined,
    status: undefined,
    state: undefined,
    directoryState: undefined,
    directoryStatus: undefined,
    lifecycleState: undefined,
    view: undefined,
    verification: undefined,
    reporterType: undefined,
    type: undefined,
    district: undefined,
    city: undefined,
    country: undefined,
    locationState: undefined,
    regionState: undefined,
    geoState: undefined,
    missingPhone: undefined,
    missingLocation: undefined,
    includeArchived: 'true',
    includeHidden: 'true',
    showHidden: 'true',
  };
}

function _deriveApprovalState(statusValue) {
  const s = String(statusValue || '').trim().toLowerCase();
  if (!s) return 'pending';
  if (['approved', 'published'].includes(s)) return 'approved';
  if (['rejected', 'trash', 'deleted'].includes(s)) return 'rejected';
  if (['new', 'pending', 'under_review', 'ai_reviewed', 'pending_founder', 'pendingfounder', 'pending_founder_review'].includes(s)) return 'pending';
  if (s.includes('approve')) return 'approved';
  if (s.includes('reject')) return 'rejected';
  return 'pending';
}

function _buildSubmissionMatchForContact(contact) {
  const contactId = contact && contact._id ? String(contact._id) : null;
  const email = _normalizeEmail(contact && contact.email);
  const phoneFull = _normalizePhone(contact && (contact.phoneFull || contact.phoneNumber));
  const userId = contact && contact.userId ? String(contact.userId) : null;

  const or = [];
  if (contactId && _isValidObjectId(contactId)) {
    or.push({ reporterId: contactId });
  }
  if (userId) {
    or.push({ reporterUserId: userId });
  }
  if (email) {
    or.push({ reporterEmailNorm: email });
    or.push({ reporterEmail: email });
    or.push({ email });
    or.push({ 'contact.email': email });
  }
  if (phoneFull) {
    or.push({ 'contact.phone': phoneFull });
  }
  return or;
}

async function _countLinkedSubmissionsForContact(contact) {
  const or = _buildSubmissionMatchForContact(contact);
  if (!or.length) return 0;
  return CommunitySubmission.countDocuments({ $or: or, isDeleted: { $ne: true } });
}

async function _countLinkedProfilesForContact(contact) {
  const id = contact && contact._id ? String(contact._id) : null;
  if (!id || !_isValidObjectId(id)) return 0;
  try {
    return await ReporterProfile.countDocuments({ reporterContactId: id, mergedIntoProfileId: null });
  } catch (_) {
    return 0;
  }
}

async function _detachReporterContactDependencies(contact) {
  const contactId = contact && contact._id ? String(contact._id) : null;
  if (!contactId || !_isValidObjectId(contactId)) {
    return {
      detachedSubmissionReporterIds: 0,
      detachedSubmissionEmailLinks: 0,
      detachedProfiles: 0,
    };
  }

  const normalizedEmail = _normalizeEmail(contact.email);

  const directSubmissionResult = await CommunitySubmission.updateMany(
    { reporterId: contactId },
    { $set: { reporterId: null } }
  );

  let emailLinkedSubmissionResult = { modifiedCount: 0 };
  if (normalizedEmail) {
    emailLinkedSubmissionResult = await CommunitySubmission.updateMany(
      {
        reporterId: { $in: [contactId, null, undefined] },
        $or: [
          { reporterEmailNorm: normalizedEmail },
          { reporterEmail: normalizedEmail },
          { email: normalizedEmail },
          { 'contact.email': normalizedEmail },
        ],
      },
      { $set: { reporterId: null } }
    );
  }

  const profileDetachResult = await ReporterProfile.updateMany(
    { reporterContactId: contactId },
    { $set: { reporterContactId: null } }
  );

  return {
    detachedSubmissionReporterIds: typeof directSubmissionResult?.modifiedCount === 'number'
      ? directSubmissionResult.modifiedCount
      : (directSubmissionResult?.nModified || 0),
    detachedSubmissionEmailLinks: typeof emailLinkedSubmissionResult?.modifiedCount === 'number'
      ? emailLinkedSubmissionResult.modifiedCount
      : (emailLinkedSubmissionResult?.nModified || 0),
    detachedProfiles: typeof profileDetachResult?.modifiedCount === 'number'
      ? profileDetachResult.modifiedCount
      : (profileDetachResult?.nModified || 0),
  };
}

function _isProtectedContact(contact) {
  const verification = String(contact?.verificationLevel || '').trim().toLowerCase();
  // Treat verified directory entries as protected from hard delete.
  return verification === 'verified';
}

function _jsonError(res, status, { code, message, details, ...extra }) {
  return res.status(status).json({
    success: false,
    ok: false,
    code,
    message,
    ...extra,
    details: details || undefined,
  });
}

function _requireFounderOrAdminRole(req, res) {
  const role = String(req?.admin?.role || '').trim().toLowerCase();
  if (role === 'founder' || role === 'admin') return true;
  _jsonError(res, 403, { code: 'PERMISSION_DENIED', message: 'Permission denied' });
  return false;
}

function _isSubmissionInDeletedState(doc) {
  if (!doc) return false;
  if (doc.isDeleted === true) return true;
  if (doc.deletedAt) return true;
  const s = String(doc.status || '').trim().toLowerCase();
  return ['deleted', 'trash', 'archived', 'deactivated'].includes(s);
}

function _isNewsDocPubliclyVisible(newsDoc, now = new Date()) {
  if (!newsDoc) return false;
  const nowDt = now instanceof Date ? now : new Date(now);
  const status = String(newsDoc.status || '').trim().toLowerCase();
  if (status !== 'published') return false;

  const deletedAt = newsDoc.deletedAt ?? null;
  if (deletedAt) return false;
  if (newsDoc.locked === true) return false;

  const embargoUntil = newsDoc.embargoUntil ?? null;
  if (embargoUntil instanceof Date && embargoUntil.getTime() > nowDt.getTime()) return false;

  const publishAt = newsDoc.publishAt ?? null;
  if (publishAt instanceof Date && publishAt.getTime() > nowDt.getTime()) return false;

  if (newsDoc.workflow && typeof newsDoc.workflow === 'object') {
    if (newsDoc.workflow.locked === true) return false;
    const wEmbargo = newsDoc.workflow.embargoUntil ?? null;
    if (wEmbargo instanceof Date && wEmbargo.getTime() > nowDt.getTime()) return false;
  }

  return true;
}

function _isPublicArticleDocPubliclyVisible(articleDoc, now = new Date()) {
  if (!articleDoc) return false;
  const nowDt = now instanceof Date ? now : new Date(now);
  const status = String(articleDoc.status || '').trim().toLowerCase();
  if (status !== 'published') return false;
  const publishedAt = articleDoc.publishedAt ?? null;
  if (publishedAt instanceof Date && publishedAt.getTime() > nowDt.getTime()) return false;
  return true;
}

async function _aggregateSubmissionStatsByContactKey(contactKeys) {
  if (!Array.isArray(contactKeys) || contactKeys.length === 0) return new Map();

  const keys = contactKeys.map(k => String(k || '').trim()).filter(Boolean);
  if (keys.length === 0) return new Map();

  const { approved: approvedStatuses, pending: pendingStatuses, rejected: rejectedStatuses } = COMMUNITY_REVIEW_LABELS;
  const withdrawnStatuses = ['withdrawn'];

  const pipeline = [
    { $match: { isDeleted: { $ne: true } } },
    {
      $addFields: {
        _emailRaw: { $ifNull: ['$reporterEmailNorm', { $ifNull: ['$reporterEmail', { $ifNull: ['$email', '$contact.email'] }] }] },
      },
    },
    {
      $addFields: {
        _emailNorm: {
          $cond: [
            { $or: [{ $eq: ['$_emailRaw', null] }, { $eq: ['$_emailRaw', ''] }] },
            null,
            { $toLower: { $trim: { input: { $toString: '$_emailRaw' } } } },
          ],
        },
      },
    },
    {
      $addFields: {
        _statusNorm: {
          $cond: [
            { $or: [{ $eq: ['$status', null] }, { $eq: ['$status', ''] }] },
            '',
            { $toLower: { $trim: { input: { $toString: '$status' } } } },
          ],
        },
        contactKey: {
          $cond: [
            { $and: [{ $ne: ['$reporterId', null] }, { $ne: ['$reporterId', ''] }] },
            { $toString: '$reporterId' },
            {
              $cond: [
                { $and: [{ $ne: ['$_emailNorm', null] }, { $ne: ['$_emailNorm', ''] }] },
                '$_emailNorm',
                {
                  $cond: [
                    { $and: [{ $ne: ['$contact.phone', null] }, { $ne: ['$contact.phone', ''] }] },
                    { $toString: '$contact.phone' },
                    null,
                  ],
                },
              ],
            },
          ],
        },
      },
    },
    { $match: { contactKey: { $in: keys } } },
    { $sort: { createdAt: 1, _id: 1 } },
    {
      $group: {
        _id: '$contactKey',
        firstStoryAt: { $min: '$createdAt' },
        lastStoryTitle: { $last: '$headline' },
        totalStories: { $sum: 1 },
        approvedStories: { $sum: { $cond: [{ $in: ['$_statusNorm', approvedStatuses] }, 1, 0] } },
        pendingStories: { $sum: { $cond: [{ $in: ['$_statusNorm', pendingStatuses] }, 1, 0] } },
        rejectedStories: { $sum: { $cond: [{ $in: ['$_statusNorm', rejectedStatuses] }, 1, 0] } },
        withdrawnStories: { $sum: { $cond: [{ $in: ['$_statusNorm', withdrawnStatuses] }, 1, 0] } },
        lastStoryAt: { $max: '$createdAt' },
      },
    },
  ];

  const rows = await CommunitySubmission.aggregate(pipeline);
  await applyGroupedPublicationCounts(CommunitySubmission, pipeline, rows);
  const map = new Map();
  for (const row of Array.isArray(rows) ? rows : []) {
    const k = row && row._id !== undefined && row._id !== null ? String(row._id) : '';
    if (!k) continue;
    map.set(k, {
      firstStoryAt: row.firstStoryAt || null,
      lastStoryTitle: row.lastStoryTitle || null,
      totalStories: Number(row.totalStories || 0),
      approvedStories: Number(row.approvedStories || 0),
      pendingStories: Number(row.pendingStories || 0),
      rejectedStories: Number(row.rejectedStories || 0),
      withdrawnStories: Number(row.withdrawnStories || 0),
      publishedStories: Number(row.publishedStories || 0),
      lastStoryAt: row.lastStoryAt || null,
    });
  }
  return map;
}

// GET /api/community-reporter/queue
// Returns real queue items from CommunitySubmission with status mapping
async function getCommunityReporterQueue(req, res) {
  try {
    // In local/test runs without MongoDB, avoid Mongoose command buffering delays.
    if (!mongoose.connection || mongoose.connection.readyState !== 1) {
      const status = (req.query.status || 'pending').toString();
      return res.status(200).json({
        ok: true,
        success: true,
        status: 200,
        data: [],
        meta: { statusFilter: status, total: 0, page: 1, limit: 0 },
        message: 'Community reporter queue',
      });
    }
    const { listSharedCommunityReporterQueue } = require('../services/sharedCommunityReporterQueue.service');
    const result = await listSharedCommunityReporterQueue(req.query || {});

    return res.status(200).json({
      ok: true,
      success: true,
      status: 200,
      data: result.items,
      meta: {
        statusFilter: result.statusFilter,
        sourceFilter: result.sourceFilter,
        total: result.total,
        page: result.page,
        limit: result.limit,
      },
      message: 'Community reporter queue',
    });
  } catch (err) {
    console.error('Error in GET /api/community-reporter/queue:', err?.message || err);
    return res.status(500).json({ ok: false, success: false, status: 500, message: 'Failed to load community reporter queue' });
  }
}

// DELETE /api/community-reporter/contacts/:id
// Founder/admin default remove flow: soft-hide only.
async function deleteReporterContact(req, res) {
  const actor = _actorLabel(req);
  try {
    const id = String(req.params.id || '').trim();

    if (!_isMongoReady()) {
      return res.status(503).json({ success: false, message: 'Database not connected' });
    }

    if (!_isValidObjectId(id)) {
      return _jsonError(res, 400, { code: 'INVALID_CONTACT_ID', message: 'Invalid contact id' });
    }

    const contact = await ReporterContact.findById(id);
    if (!contact) {
      return _jsonError(res, 404, { code: 'CONTACT_NOT_FOUND', message: 'Reporter contact not found' });
    }

    if (!_canRemoveReporterContactStatus(contact)) {
      return _jsonError(res, 409, {
        code: 'CONTACT_ALREADY_REMOVED',
        message: 'Reporter contact is already removed from the directory.',
        details: { allowedActions: ['restore', 'permanent_delete'] },
      });
    }

    await ReporterContact.updateOne(
      { _id: id },
      {
        $set: {
          directoryStatus: 'removed',
          archivedAt: new Date(),
          archivedBy: actor,
          deletedAt: null,
          deletedBy: null,
        },
      }
    );

    console.log('[ADMIN_DELETE][reporter-contact] archived', { actor, deletedId: id, hard: false });
    await logAudit(req, 'COMMUNITY_REPORTER_CONTACT_DELETE', id, { entity: 'ReporterContact', hard: false, hidden: true, removed: true });

    return res.status(200).json({
      success: true,
      message: 'Reporter contact removed from directory successfully',
      mode: 'soft',
      hidden: true,
      removed: true,
      deletedId: id,
    });
  } catch (e) {
    console.error('[ADMIN_DELETE][reporter-contact] error', { actor, message: e?.message || e });
    return res.status(500).json({ success: false, message: 'Failed to delete reporter contact' });
  }
}

// POST /api/admin/community-reporter/contacts/:id/deactivate
// Safely disables the contact without deleting the record.
async function deactivateReporterContact(req, res) {
  const actor = _actorLabel(req);
  try {
    const id = String(req.params.id || '').trim();
    if (!_isMongoReady()) return _jsonError(res, 503, { code: 'DB_NOT_READY', message: 'Database not connected' });
    if (!_isValidObjectId(id)) return _jsonError(res, 400, { code: 'INVALID_CONTACT_ID', message: 'Invalid contact id' });

    const reason = req.body?.reason ? String(req.body.reason).trim() : null;
    const contact = await updateReporterStanding(id, {
      $set: { status: 'suspended', suspendedAt: new Date(), suspendedBy: actor, ...(reason ? { suspendedReason: reason } : {}) },
    }, 'deactivated');
    if (!contact) return _jsonError(res, 404, { code: 'CONTACT_NOT_FOUND', message: 'Reporter contact not found' });

    await logAudit(req, 'COMMUNITY_REPORTER_CONTACT_DEACTIVATE', id, { entity: 'ReporterContact', reason });
    return res.status(200).json({ success: true, id, status: 'suspended' });
  } catch (e) {
    console.error('[ADMIN][reporter-contact][deactivate] error', { actor, message: e?.message || e });
    return res.status(500).json({ success: false, message: 'Failed to deactivate reporter contact' });
  }
}

async function archiveReporterContact(req, res) {
  const actor = _actorLabel(req);
  try {
    const id = String(req.params.id || '').trim();
    if (!_isMongoReady()) return _jsonError(res, 503, { code: 'DB_NOT_READY', message: 'Database not connected' });
    if (!_isValidObjectId(id)) return _jsonError(res, 400, { code: 'INVALID_CONTACT_ID', message: 'Invalid contact id' });

    const contact = await ReporterContact.findById(id).lean();
    if (!contact) return _jsonError(res, 404, { code: 'CONTACT_NOT_FOUND', message: 'Reporter contact not found' });
    if (!_canRemoveReporterContactStatus(contact)) {
      return _jsonError(res, 409, {
        code: 'CONTACT_ALREADY_REMOVED',
        message: 'Reporter contact is already removed from the directory.',
        details: { allowedActions: ['restore', 'permanent_delete'] },
      });
    }

    const reason = _firstNonEmptyString(req.body?.reason, req.body?.archiveReason);
    await ReporterContact.updateOne(
      { _id: id },
      {
        $set: {
          directoryStatus: 'removed',
          archivedAt: new Date(),
          archivedBy: actor,
          ...(reason ? { archivedReason: reason } : {}),
        },
      }
    );

    await logAudit(req, 'COMMUNITY_REPORTER_CONTACT_ARCHIVE', id, { entity: 'ReporterContact', reason });
    return res.status(200).json({ success: true, id, status: 'removed', directoryStatus: 'removed' });
  } catch (e) {
    console.error('[ADMIN][reporter-contact][archive] error', { actor, message: e?.message || e });
    return res.status(500).json({ success: false, message: 'Failed to archive reporter contact' });
  }
}

async function hideReporterContact(req, res) {
  const actor = _actorLabel(req);
  try {
    _logReporterContactsApi(req, { ok: true });
    const { id, source } = _resolveReporterContactIdFromRequest(req);
    if (!_isMongoReady()) return _jsonError(res, 503, { code: 'DB_NOT_READY', message: 'Database not connected' });
    const isValidObjectId = _isValidObjectId(id);
    if (!isValidObjectId) {
      _logHideReporterContactDiagnostics(req, {
        receivedId: id,
        idSource: source,
        isValidObjectId: false,
        foundContact: false,
        action: 'hide.invalid_id',
      });
      return _jsonError(res, 400, {
        code: 'INVALID_CONTACT_ID',
        message: 'Invalid ReporterContact id',
        details: { receivedId: id || null, idSource: source || null, expected: 'ReporterContact ObjectId' },
      });
    }

    const contact = await ReporterContact.findById(id).lean();
    if (!contact) {
      _logHideReporterContactDiagnostics(req, {
        receivedId: id,
        idSource: source,
        isValidObjectId: true,
        foundContact: false,
        action: 'hide.not_found',
      });
      return _jsonError(res, 404, {
        code: 'CONTACT_NOT_FOUND',
        message: 'ReporterContact not found for provided id',
        details: { receivedId: id, idSource: source || null },
      });
    }
    if (!_canRemoveReporterContactStatus(contact)) {
      _logHideReporterContactDiagnostics(req, {
        receivedId: id,
        idSource: source,
        isValidObjectId: true,
        foundContact: true,
        action: 'hide.already_removed',
      });
      return _jsonError(res, 409, {
        code: 'CONTACT_ALREADY_REMOVED',
        message: 'Reporter contact is already removed from the directory.',
        details: { receivedId: id, idSource: source || null, allowedActions: ['restore', 'permanent_delete'] },
      });
    }

    const reason = _firstNonEmptyString(req.body?.reason, req.body?.hideReason, req.body?.archiveReason);
    await ReporterContact.updateOne(
      { _id: id },
      {
        $set: {
          directoryStatus: 'removed',
          archivedAt: new Date(),
          archivedBy: actor,
          ...(reason ? { archivedReason: reason } : {}),
        },
      }
    );

    _logHideReporterContactDiagnostics(req, {
      receivedId: id,
      idSource: source,
      isValidObjectId: true,
      foundContact: true,
      action: 'hide.success',
    });
    await logAudit(req, 'COMMUNITY_REPORTER_CONTACT_HIDE', id, { entity: 'ReporterContact', reason });
    const removalRequest = /\/remove(?:-from-directory)?(?:\/|$)/i.test(String(req.originalUrl || req.path || ''));
    _logReporterContactsApi(req, { ok: true, id, count: 1 });
    return res.status(200).json({
      success: true,
      id,
      status: 'removed',
      directoryStatus: 'removed',
      hidden: true,
      removed: removalRequest,
      message: removalRequest
        ? 'Reporter contact removed from directory successfully'
        : 'Reporter contact hidden successfully',
    });
  } catch (e) {
    console.error('[ADMIN][reporter-contact][hide] error', { actor, message: e?.message || e });
    _logReporterContactsApi(req, { ok: false, error: e?.message || 'hide_failed' });
    return res.status(500).json({ success: false, message: 'Failed to hide reporter contact' });
  }
}

async function listHiddenReporterContacts(req, res) {
  _logReporterContactsApi(req, { ok: true });
  req.query = {
    ...(req.query || {}),
    state: 'removed',
    includeArchived: 'true',
  };
  return adminListReporterContacts(req, res);
}

async function restoreReporterContact(req, res) {
  const actor = _actorLabel(req);
  try {
    const id = String(req.params.id || '').trim();
    if (!_isMongoReady()) return _jsonError(res, 503, { code: 'DB_NOT_READY', message: 'Database not connected' });
    if (!_isValidObjectId(id)) return _jsonError(res, 400, { code: 'INVALID_CONTACT_ID', message: 'Invalid contact id' });

    const contact = await ReporterContact.findById(id).lean();
    if (!contact) return _jsonError(res, 404, { code: 'CONTACT_NOT_FOUND', message: 'Reporter contact not found' });
    if (!_canRestoreReporterContactStatus(contact)) {
      return _jsonError(res, 409, {
        code: 'CONTACT_NOT_REMOVED',
        message: 'Restore is only allowed for removed contacts.',
        details: { allowedActions: ['remove_from_directory'] },
      });
    }

    await ReporterContact.updateOne(
      { _id: id },
      {
        $set: { directoryStatus: 'active', restoredAt: new Date(), restoredBy: actor },
        $unset: {
          archivedAt: 1,
          archivedBy: 1,
          archivedReason: 1,
          deletedAt: 1,
          deletedBy: 1,
        },
      }
    );

    await logAudit(req, 'COMMUNITY_REPORTER_CONTACT_RESTORE', id, { entity: 'ReporterContact' });
    return res.status(200).json({ success: true, id, status: 'active', directoryStatus: 'active' });
  } catch (e) {
    console.error('[ADMIN][reporter-contact][restore] error', { actor, message: e?.message || e });
    return res.status(500).json({ success: false, message: 'Failed to restore reporter contact' });
  }
}

async function _executePermanentDeleteReporterContact(req, res, { allowActive = false } = {}) {
  const actor = _actorLabel(req);
  try {
    const id = String(req.params.id || '').trim();

    if (!_isMongoReady()) {
      return res.status(503).json({ success: false, message: 'Database not connected' });
    }

    if (!_isValidObjectId(id)) {
      return _jsonError(res, 400, { code: 'INVALID_CONTACT_ID', message: 'Invalid contact id' });
    }

    const contact = await ReporterContact.findById(id);
    if (!contact) {
      return _jsonError(res, 404, { code: 'CONTACT_NOT_FOUND', message: 'Reporter contact not found' });
    }

    if (!_canPermanentlyDeleteReporterStatus(contact, { allowActive })) {
      return _jsonError(res, 409, {
        code: 'CONTACT_NOT_HIDDEN',
        message: allowActive
          ? 'Permanent delete is not allowed for this contact state.'
          : 'Permanent delete is only allowed for hidden/archive contacts.',
        details: allowActive ? { allowedActions: [] } : { allowedActions: ['hide', 'archive'] },
      });
    }

    if (!_hasPermanentDeleteConfirmation(req)) {
      return _jsonError(res, 400, {
        code: 'DELETE_CONFIRMATION_REQUIRED',
        invalidConfirmation: true,
        message: 'Permanent delete requires explicit confirmation via { ids: [...], confirmPermanentDelete: true }.',
        details: _buildReporterContactPermanentDeleteContract(),
      });
    }

    if (_isProtectedContact(contact)) {
      return _jsonError(res, 403, {
        code: 'CONTACT_IS_PROTECTED',
        message: 'This contact is protected and cannot be permanently deleted.',
        details: { allowedActions: ['restore', 'deactivate'] },
      });
    }

    const detached = await _detachReporterContactDependencies(contact);

    await ReporterContact.deleteOne({ _id: id });

    console.log('[ADMIN_DELETE][reporter-contact] permanently deleted', { actor, deletedId: id, hard: true, allowActive });
    await logAudit(req, allowActive ? 'COMMUNITY_REPORTER_CONTACT_FORCE_PERMANENT_DELETE' : 'COMMUNITY_REPORTER_CONTACT_PERMANENT_DELETE', id, {
      entity: 'ReporterContact',
      hard: true,
      confirmed: true,
      allowActive,
      detached,
    });

    return res.status(200).json({
      success: true,
      message: 'Reporter contact permanently deleted successfully',
      mode: 'hard',
      bypassedHiddenRequirement: allowActive === true,
      deletedId: id,
      detached,
    });
  } catch (e) {
    console.error('[ADMIN_DELETE][reporter-contact][permanent] error', { actor, message: e?.message || e });
    return res.status(500).json({ success: false, message: 'Failed to permanently delete reporter contact' });
  }
}

async function permanentlyDeleteReporterContact(req, res) {
  return _executePermanentDeleteReporterContact(req, res, { allowActive: false });
}

async function forcePermanentlyDeleteReporterContact(req, res) {
  return _executePermanentDeleteReporterContact(req, res, { allowActive: true });
}

// POST /api/admin/community-reporter/contacts/:id/reassign-stories
// Moves stories from one ReporterContact to another (safe alternative to delete).
async function reassignReporterContactStories(req, res) {
  const actor = _actorLabel(req);
  try {
    const fromId = String(req.params.id || '').trim();
    const toId = String(req.body?.toContactId || '').trim();
    if (!_isMongoReady()) return _jsonError(res, 503, { code: 'DB_NOT_READY', message: 'Database not connected' });
    if (!_isValidObjectId(fromId)) return _jsonError(res, 400, { code: 'INVALID_FROM_CONTACT_ID', message: 'Invalid from contact id' });
    if (!_isValidObjectId(toId)) return _jsonError(res, 400, { code: 'INVALID_TO_CONTACT_ID', message: 'Invalid to contact id' });
    if (fromId === toId) return _jsonError(res, 400, { code: 'SAME_CONTACT', message: 'from and to contacts must be different' });

    const [from, to] = await Promise.all([
      ReporterContact.findById(fromId).lean(),
      ReporterContact.findById(toId).lean(),
    ]);
    if (!from) return _jsonError(res, 404, { code: 'CONTACT_NOT_FOUND', message: 'From contact not found' });
    if (!to) return _jsonError(res, 404, { code: 'CONTACT_NOT_FOUND', message: 'To contact not found' });

    const fromEmail = _normalizeEmail(from.email);

    // Primary: move direct reporterId links.
    const direct = await CommunitySubmission.updateMany(
      { reporterId: fromId },
      { $set: { reporterId: toId } }
    );

    // Secondary: for older submissions without reporterId, optionally link by email.
    // Only set reporterId when currently null/missing to reduce risk of stealing stories.
    let emailLinked = { modifiedCount: 0 };
    if (fromEmail) {
      emailLinked = await CommunitySubmission.updateMany(
        {
          reporterId: { $in: [null, undefined] },
          $or: [
            { reporterEmailNorm: fromEmail },
            { reporterEmail: fromEmail },
            { email: fromEmail },
            { 'contact.email': fromEmail },
          ],
          isDeleted: { $ne: true },
        },
        { $set: { reporterId: toId } }
      );
    }

    await logAudit(req, 'COMMUNITY_REPORTER_CONTACT_REASSIGN_STORIES', fromId, { entity: 'ReporterContact', toContactId: toId });
    console.log('[ADMIN][reporter-contact][reassign-stories]', { actor, fromId, toId });

    const directModified = typeof direct?.modifiedCount === 'number' ? direct.modifiedCount : (direct?.nModified || 0);
    const emailModified = typeof emailLinked?.modifiedCount === 'number' ? emailLinked.modifiedCount : (emailLinked?.nModified || 0);

    return res.status(200).json({
      success: true,
      fromId,
      toId,
      reassigned: {
        reporterIdMatches: directModified,
        emailMatches: emailModified,
      },
    });
  } catch (e) {
    console.error('[ADMIN][reporter-contact][reassign-stories] error', { actor, message: e?.message || e });
    return res.status(500).json({ success: false, message: 'Failed to reassign stories' });
  }
}

// POST /api/community-reporter/contacts/bulk-delete
// Body: { ids: string[] }
async function bulkDeleteReporterContacts(req, res) {
  const actor = _actorLabel(req);
  try {
    _logReporterContactsApi(req, { ok: true, count: Array.isArray(req.body?.ids) ? req.body.ids.length : 0 });
    if (!_isMongoReady()) {
      return _jsonError(res, 503, { code: 'DB_NOT_READY', message: 'Database not connected' });
    }

    if (!Array.isArray(req.body?.ids)) {
      return _jsonError(res, 400, {
        code: 'INVALID_IDS_PAYLOAD',
        message: 'ids array is required',
        details: {
          expected: '{ ids: ["contactId"] }',
          receivedType: typeof req.body?.ids,
        },
      });
    }

    const { receivedIds, validIds, invalidIds, receivedCount } = _normalizeBulkReporterContactIds(req.body?.ids);

    if (validIds.length === 0) {
      _logReporterBulkHideDiagnostics({ receivedIds, validIds, invalidIds, matchedCount: 0, updatedCount: 0 });
      return _jsonError(res, 400, {
        code: 'NO_VALID_REPORTER_CONTACT_IDS',
        message: 'No valid ReporterContact ids provided',
        details: {
          receivedIds,
          validIds,
          invalidIds,
          receivedCount,
        },
      });
    }

    const hard = _parseBool(req.query?.hard);
    if (hard) {
      return _jsonError(res, 409, {
        code: 'BULK_PERMANENT_DELETE_NOT_SUPPORTED',
        message: 'Bulk permanent delete is not supported. Use the Profile drawer to permanently delete individual contacts.',
        details: { allowedActions: ['bulk_remove', 'restore', 'permanent_delete_individual'] },
      });
    }

    const matchedCount = await ReporterContact.countDocuments({ _id: { $in: validIds } });
    _logReporterBulkHideDiagnostics({ receivedIds, validIds, invalidIds, matchedCount, updatedCount: 0 });

    const deletedIds = [];
    const skipped = [];

    for (const id of validIds) {
      const contact = await ReporterContact.findById(id);
      if (!contact) {
        skipped.push({ id, code: 'CONTACT_NOT_FOUND', message: 'Reporter contact not found' });
        continue;
      }

      if (!_canRemoveReporterContactStatus(contact)) {
        skipped.push({ id, code: 'CONTACT_ALREADY_REMOVED', message: 'Reporter contact is already removed from the directory' });
        continue;
      }

      await ReporterContact.updateOne(
        { _id: id },
        {
          $set: { directoryStatus: 'removed', archivedAt: new Date(), archivedBy: actor, deletedAt: null, deletedBy: null },
        }
      );

      deletedIds.push(id);
    }

    await logAudit(req, 'COMMUNITY_REPORTER_CONTACT_BULK_REMOVE', null, {
      entity: 'ReporterContact',
      receivedCount,
      validCount: validIds.length,
      invalidCount: invalidIds.length,
      removedCount: deletedIds.length,
      skippedCount: skipped.length,
    });

    _logReporterBulkHideDiagnostics({
      receivedIds,
      validIds,
      invalidIds,
      matchedCount,
      updatedCount: deletedIds.length,
    });
    _logReporterContactsApi(req, { ok: true, count: deletedIds.length });
    return res.status(200).json({
      ..._buildBulkReporterContactMutationResponse(deletedIds, skipped),
      receivedCount,
      validCount: validIds.length,
      invalidCount: invalidIds.length,
      invalidIds,
      matchedCount,
      updatedCount: deletedIds.length,
    });
  } catch (e) {
    console.error('[ADMIN_DELETE][reporter-contact][bulk] error', { actor, message: e?.message || e });
    _logReporterContactsApi(req, { ok: false, error: e?.message || 'bulk_hide_failed' });
    return res.status(500).json({ success: false, message: 'Failed to bulk remove reporter contacts' });
  }
}

async function bulkRestoreReporterContacts(req, res) {
  const actor = _actorLabel(req);
  try {
    _logReporterContactsApi(req, { ok: true, count: Array.isArray(req.body?.ids) ? req.body.ids.length : 0 });
    if (!_isMongoReady()) {
      return _jsonError(res, 503, { code: 'DB_NOT_READY', message: 'Database not connected' });
    }

    if (!Array.isArray(req.body?.ids)) {
      return _jsonError(res, 400, {
        code: 'INVALID_IDS_PAYLOAD',
        message: 'ids array is required',
        details: {
          expected: '{ ids: ["contactId"] }',
          receivedType: typeof req.body?.ids,
        },
      });
    }

    const { receivedIds, validIds, invalidIds, receivedCount } = _normalizeBulkReporterContactIds(req.body?.ids);

    if (validIds.length === 0) {
      return _jsonError(res, 400, {
        code: 'NO_VALID_REPORTER_CONTACT_IDS',
        message: 'No valid ReporterContact ids provided',
        details: {
          receivedIds,
          validIds,
          invalidIds,
          receivedCount,
        },
      });
    }

    const matchedCount = await ReporterContact.countDocuments({ _id: { $in: validIds } });

    const restoredIds = [];
    const skipped = [];

    for (const id of validIds) {
      const contact = await ReporterContact.findById(id).lean();
      if (!contact) {
        skipped.push({ id, code: 'CONTACT_NOT_FOUND', message: 'Reporter contact not found' });
        continue;
      }

      if (!_canRestoreReporterContactStatus(contact)) {
        skipped.push({ id, code: 'CONTACT_NOT_REMOVED', message: 'Restore is only allowed for removed contacts' });
        continue;
      }

      await ReporterContact.updateOne(
        { _id: id },
        {
          $set: { directoryStatus: 'active', restoredAt: new Date(), restoredBy: actor },
          $unset: {
            archivedAt: 1,
            archivedBy: 1,
            archivedReason: 1,
            deletedAt: 1,
            deletedBy: 1,
          },
        }
      );

      restoredIds.push(id);
    }

    await logAudit(req, 'COMMUNITY_REPORTER_CONTACT_BULK_RESTORE', null, {
      entity: 'ReporterContact',
      receivedCount,
      validCount: validIds.length,
      invalidCount: invalidIds.length,
      restoredCount: restoredIds.length,
      skippedCount: skipped.length,
    });

    _logReporterContactsApi(req, { ok: true, count: restoredIds.length });
    return res.status(200).json({
      ..._buildBulkReporterContactRestoreResponse(restoredIds, skipped),
      receivedCount,
      validCount: validIds.length,
      invalidCount: invalidIds.length,
      invalidIds,
      matchedCount,
      updatedCount: restoredIds.length,
    });
  } catch (e) {
    console.error('[ADMIN][reporter-contact][bulk-restore] error', { actor, message: e?.message || e });
    _logReporterContactsApi(req, { ok: false, error: e?.message || 'bulk_restore_failed' });
    return res.status(500).json({ success: false, message: 'Failed to bulk restore reporter contacts' });
  }
}

async function bulkPermanentlyDeleteReporterContacts(req, res) {
  const actor = _actorLabel(req);
  try {
    _logReporterContactsApi(req, { ok: true, count: Array.isArray(req.body?.ids) ? req.body.ids.length : 0 });
    if (!_isMongoReady()) {
      return _jsonError(res, 503, { code: 'DB_NOT_READY', message: 'Database not connected' });
    }

    if (!_hasPermanentDeleteConfirmation(req)) {
      return _jsonError(res, 400, {
        code: 'DELETE_CONFIRMATION_REQUIRED',
        invalidConfirmation: true,
        message: 'Permanent delete requires explicit confirmation via { ids: [...], confirmPermanentDelete: true }.',
        details: _buildReporterContactPermanentDeleteContract(),
      });
    }

    if (!Array.isArray(req.body?.ids)) {
      return _jsonError(res, 400, {
        code: 'INVALID_IDS_PAYLOAD',
        message: 'ids array is required',
        details: {
          expected: '{ ids: ["contactId"] }',
          receivedType: typeof req.body?.ids,
        },
      });
    }

    const { receivedIds, validIds, invalidIds, receivedCount } = _normalizeBulkReporterContactIds(req.body?.ids);

    if (validIds.length === 0) {
      return _jsonError(res, 400, {
        code: 'NO_VALID_REPORTER_CONTACT_IDS',
        message: 'No valid ReporterContact ids provided',
        details: {
          receivedIds,
          validIds,
          invalidIds,
          receivedCount,
        },
      });
    }

    const matchedCount = await ReporterContact.countDocuments({ _id: { $in: validIds } });

    const deletedIds = [];
    const skipped = [];

    for (const id of validIds) {
      const contact = await ReporterContact.findById(id);
      if (!contact) {
        skipped.push({ id, code: 'CONTACT_NOT_FOUND', message: 'Reporter contact not found' });
        continue;
      }

      if (!_canRestoreReporterContactStatus(contact)) {
        skipped.push({ id, code: 'CONTACT_NOT_REMOVED', message: 'Permanent delete is only allowed for removed contacts' });
        continue;
      }

      if (_isProtectedContact(contact)) {
        skipped.push({ id, code: 'CONTACT_IS_PROTECTED', message: 'This contact is protected and cannot be permanently deleted' });
        continue;
      }

      const detached = await _detachReporterContactDependencies(contact);

      await ReporterContact.deleteOne({ _id: id });
      deletedIds.push(id);
    }

    await logAudit(req, 'COMMUNITY_REPORTER_CONTACT_BULK_PERMANENT_DELETE', null, {
      entity: 'ReporterContact',
      receivedCount,
      validCount: validIds.length,
      invalidCount: invalidIds.length,
      deletedCount: deletedIds.length,
      skippedCount: skipped.length,
      confirmed: true,
    });

    _logReporterContactsApi(req, { ok: true, count: deletedIds.length });
    return res.status(200).json({
      ..._buildBulkReporterContactPermanentDeleteResponse(deletedIds, skipped),
      requestContract: _buildReporterContactPermanentDeleteContract(),
      receivedCount,
      validCount: validIds.length,
      invalidCount: invalidIds.length,
      invalidIds,
      matchedCount,
      updatedCount: deletedIds.length,
    });
  } catch (e) {
    console.error('[ADMIN_DELETE][reporter-contact][bulk-permanent] error', { actor, message: e?.message || e });
    _logReporterContactsApi(req, { ok: false, error: e?.message || 'bulk_delete_failed' });
    return res.status(500).json({ success: false, message: 'Failed to bulk permanently delete reporter contacts' });
  }
}

function _escapeRegExp(value) {
  return String(value || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function _contactKeyForContact(contact) {
  const contactId = contact && contact._id ? String(contact._id) : null;
  if (contactId && _isValidObjectId(contactId)) return contactId;
  const email = _normalizeEmail(contact && contact.email);
  if (email) return email;
  const phone = _normalizePhone(contact && (contact.phoneFull || contact.phoneNumber));
  if (phone) return phone;
  return null;
}

function _contactKeysForContact(contact) {
  const out = [];
  const contactId = contact && contact._id ? String(contact._id) : null;
  if (contactId && _isValidObjectId(contactId)) out.push(contactId);
  const email = _normalizeEmail(contact && contact.email);
  if (email) out.push(email);
  const phone = _normalizePhone(contact && (contact.phoneFull || contact.phoneNumber));
  if (phone) out.push(phone);
  return Array.from(new Set(out));
}

function _mergeDirectoryStats(contact, aggregatedStats) {
  const stats = contact?.stats && typeof contact.stats === 'object' ? contact.stats : {};
  const merged = {
    totalStories: Number(aggregatedStats?.totalStories ?? stats.totalStories ?? 0),
    approvedStories: Number(aggregatedStats?.approvedStories ?? stats.approvedStories ?? 0),
    pendingStories: Number(aggregatedStats?.pendingStories ?? stats.pendingStories ?? 0),
    rejectedStories: Number(aggregatedStats?.rejectedStories ?? stats.rejectedStories ?? 0),
    withdrawnStories: Number(aggregatedStats?.withdrawnStories ?? stats.withdrawnStories ?? 0),
    publishedStories: Number(aggregatedStats?.publishedStories ?? 0),
    firstStoryAt: _toIsoOrNull(aggregatedStats?.firstStoryAt),
    lastStoryAt: _toIsoOrNull(aggregatedStats?.lastStoryAt),
    lastSubmissionAt: _toIsoOrNull(aggregatedStats?.lastStoryAt),
    lastStoryTitle: _firstNonEmptyString(aggregatedStats?.lastStoryTitle),
  };
  return merged;
}

function _buildCompactDirectoryRow(contact, aggregatedStats) {
  const reporterContactId = contact?._id ? String(contact._id) : null;
  const mergedStats = _mergeDirectoryStats(contact, aggregatedStats);
  const phoneFull = _normalizePhoneValue(contact?.phoneFull || contact?.phoneNumber || null);
  const whatsappNumber = _normalizePhoneValue(contact?.whatsappNumber || null);
  const alternatePhone = _normalizePhoneValue(contact?.alternatePhone || null);
  const city = _normalizeLocationText(contact?.cityTownVillage || contact?.location?.city || null);
  const district = _normalizeLocationText(contact?.districtName || contact?.location?.district || null);
  const state = _normalizeLocationText(contact?.stateName || contact?.location?.state || null);
  const country = _normalizeLocationText(contact?.country || contact?.location?.country || null);
  const area = _normalizeLocationText(contact?.areaName || null);
  const beat = _normalizeBeatLabel(contact?.primaryBeat || contact?.beat || null);
  const verification = _normalizeVerificationForDirectory(contact?.verificationLevel || null) || 'community_default';
  const reporterType = _normalizeReporterTypeForDirectory(contact?.reporterType || null) || 'community';
  const directoryStatus = _resolveReporterDirectoryStatusValue(contact);
  const moderationStatus = _normalizeStatusToken(contact?.status || null) || 'active';
  const flags = _buildDirectoryQualityFlags({
    phoneFull,
    verification,
    city,
    district,
    state,
    country,
    area,
  });
  const lastActivityAt = _toIsoOrNull(contact?.lastActivityAt || mergedStats.lastSubmissionAt || mergedStats.lastStoryAt || contact?.updatedAt || null);
  const manualOverride = _summarizeManualOverrideState(contact?.directoryManualOverrides || null);
  const maskedPhone = _maskPhoneForDirectory(phoneFull);
  const type = reporterType;
  const canArchive = directoryStatus !== 'removed';
  const directoryVisibility = _buildDirectoryVisibilityState(directoryStatus);

  return {
    id: reporterContactId,
    _id: reporterContactId,
    contactId: reporterContactId,
    reporterContactId,
    name: _firstNonEmptyString(contact?.fullName, contact?.name),
    email: _normalizeEmail(contact?.email || null),
    phone: phoneFull,
    maskedPhone,
    fullPhone: phoneFull,
    whatsapp: whatsappNumber,
    whatsappNumber,
    alternatePhone,
    city,
    district,
    state,
    country,
    area,
    areaType: _firstNonEmptyString(contact?.areaType) || null,
    coverageScope: _firstNonEmptyString(contact?.coverageScope) || null,
    organisationName: _firstNonEmptyString(contact?.organisationName) || null,
    primaryBeat: beat,
    reporterType,
    type,
    verification,
    status: directoryVisibility.directoryStatus,
    rawStatus: moderationStatus,
    directoryState: directoryVisibility.directoryState,
    directoryStatus: directoryVisibility.directoryStatus,
    isRemovedFromDirectory: directoryVisibility.isRemovedFromDirectory,
    isVisibleInDirectory: directoryVisibility.isVisibleInDirectory,
    directory: {
      state: directoryVisibility.directoryState,
      status: directoryVisibility.directoryStatus,
      rawStatus: moderationStatus,
      isRemovedFromDirectory: directoryVisibility.isRemovedFromDirectory,
      isVisibleInDirectory: directoryVisibility.isVisibleInDirectory,
      removedAt: _toIsoOrNull(contact?.archivedAt || null),
      removedBy: _firstNonEmptyString(contact?.archivedBy),
    },
    storiesCount: mergedStats.totalStories,
    stories: mergedStats.totalStories,
    totalStories: mergedStats.totalStories,
    approvedCount: mergedStats.approvedStories,
    approved: mergedStats.approvedStories,
    approvedStories: mergedStats.approvedStories,
    pendingCount: mergedStats.pendingStories,
    pending: mergedStats.pendingStories,
    pendingStories: mergedStats.pendingStories,
    rejectedStories: mergedStats.rejectedStories,
    withdrawnStories: mergedStats.withdrawnStories,
    publishedStories: mergedStats.publishedStories,
    firstStoryAt: mergedStats.firstStoryAt,
    lastStoryAt: mergedStats.lastStoryAt,
    lastSubmissionAt: mergedStats.lastSubmissionAt,
    lastSubmission: mergedStats.lastSubmissionAt,
    lastStoryTitle: mergedStats.lastStoryTitle,
    lastActivityAt,
    missingPhone: flags.missingPhone,
    missingLocation: flags.missingLocation,
    needsVerification: flags.needsVerification,
    manualOverrideUpdatedAt: manualOverride?.updatedAt || null,
    actions: {
      email: !!_normalizeEmail(contact?.email || null),
      viewStories: true,
      profile: true,
      archive: false,
    },
    deleteMode: canArchive ? 'bulk_remove_only' : 'bulk_restore_or_permanent_delete_only',
    availableActions: ['email', 'view_stories', 'profile'],
    createdAt: _toIsoOrNull(contact?.createdAt || null),
    updatedAt: _toIsoOrNull(contact?.updatedAt || null),
  };
}

function _buildReporterDirectorySummaryPayload(rows) {
  const now = new Date();
  const monthStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
  const summary = {
    total: 0,
    verified: 0,
    missingPhone: 0,
    missingLocation: 0,
    activeThisMonth: 0,
    newThisMonth: 0,
    lastSubmissionAt: null,
  };

  for (const row of Array.isArray(rows) ? rows : []) {
    summary.total += 1;
    if (row.verification === 'verified') summary.verified += 1;
    if (row.missingPhone) summary.missingPhone += 1;
    if (row.missingLocation) summary.missingLocation += 1;
    const lastActivity = _toDateOrNull(row.lastActivityAt || row.lastSubmissionAt || row.lastStoryAt || null);
    if (lastActivity && lastActivity >= monthStart) summary.activeThisMonth += 1;
    const createdAt = _toDateOrNull(row.createdAt || null);
    if (createdAt && createdAt >= monthStart) summary.newThisMonth += 1;
    const lastSubmission = _toDateOrNull(row.lastSubmissionAt || row.lastStoryAt || row.lastActivityAt || null);
    if (lastSubmission && (!summary.lastSubmissionAt || lastSubmission > new Date(summary.lastSubmissionAt))) {
      summary.lastSubmissionAt = lastSubmission.toISOString();
    }
  }

  summary.totalReporters = Number(summary.total || 0);
  summary.verifiedCount = Number(summary.verified || 0);
  summary.missingPhoneCount = Number(summary.missingPhone || 0);
  summary.missingLocationCount = Number(summary.missingLocation || 0);
  summary.lastSubmission = summary.lastSubmissionAt || null;

  return summary;
}

function _normalizeReporterDirectoryLifecycleState(req) {
  const normalizeLifecycleToken = (value) => {
    const token = _normalizeStatusToken(value);
    if (!token) return null;
    if (['active', 'current', 'visible'].includes(token)) return 'active';
    if (['removed', 'archived', 'hidden', 'deleted', 'remove', 'hide'].includes(token)) return 'removed';
    return null;
  };

  const candidates = [
    req?.query?.directoryState,
    req?.query?.directoryStatus,
    req?.query?.lifecycleState,
    req?.query?.view,
  ];

  const rawState = _normalizeOptionalFilterValue(req?.query?.state || '');
  const normalizedRawState = normalizeLifecycleToken(rawState);
  if (normalizedRawState) return normalizedRawState;

  for (const candidate of candidates) {
    const normalized = normalizeLifecycleToken(_normalizeOptionalFilterValue(candidate || ''));
    if (normalized) return normalized;
  }

  return null;
}

function _resolveReporterDirectoryLocationState(req) {
  const normalizeLifecycleToken = (value) => {
    const token = _normalizeStatusToken(value);
    if (!token) return null;
    if (['active', 'current', 'visible'].includes(token)) return 'active';
    if (['removed', 'archived', 'hidden', 'deleted', 'remove', 'hide'].includes(token)) return 'removed';
    return null;
  };

  const explicitLocationState = _normalizeOptionalFilterValue(
    req?.query?.locationState || req?.query?.regionState || req?.query?.geoState || ''
  );
  if (explicitLocationState) return explicitLocationState;

  const rawState = _normalizeOptionalFilterValue(req?.query?.state || '');
  const normalizedRawState = normalizeLifecycleToken(rawState);
  if (normalizedRawState === 'active' || normalizedRawState === 'removed') return null;
  return rawState;
}

function _buildReporterDirectoryFilters(req) {
  const q = String(req.query.q || '').trim();
  const filter = {};
  if (q) {
    const rx = new RegExp(_escapeRegExp(q), 'i');
    filter.$or = [
      { fullName: rx },
      { email: rx },
      { phoneFull: rx },
      { phoneNumber: rx },
      { whatsappNumber: rx },
      { cityTownVillage: rx },
      { districtName: rx },
      { stateName: rx },
      { country: rx },
      { areaName: rx },
      { primaryBeat: rx },
    ];
  }

  const lifecycleState = _normalizeReporterDirectoryLifecycleState(req);
  const status = _normalizeDirectoryStatus(req.query.status) || (lifecycleState === 'removed' ? 'removed' : lifecycleState);
  if (status === 'removed') {
    filter.$or = [
      { directoryStatus: 'removed' },
      {
        directoryStatus: { $exists: false },
        $or: [
          { archivedAt: { $exists: true, $ne: null } },
          { deletedAt: { $exists: true, $ne: null } },
          { archivedBy: { $exists: true, $ne: null } },
          { deletedBy: { $exists: true, $ne: null } },
        ],
      },
    ];
  } else if (status === 'blocked') {
    filter.status = { $in: ['blocked', 'suspended', 'revoked'] };
  } else if (status === 'active') {
    filter.$or = [
      { directoryStatus: 'active' },
      {
        directoryStatus: { $exists: false },
        archivedAt: { $in: [null, undefined] },
        deletedAt: { $in: [null, undefined] },
        archivedBy: { $in: [null, undefined] },
        deletedBy: { $in: [null, undefined] },
      },
    ];
  }

  const verification = _normalizeVerificationForDirectory(req.query.verification);
  if (verification) filter.verificationLevel = verification;

  const reporterType = _normalizeReporterTypeForDirectory(req.query.reporterType || req.query.type);
  if (reporterType) filter.reporterType = reporterType;

  const includeArchived = _parseBooleanQuery(req.query.includeArchived ?? req.query.includeHidden ?? req.query.showHidden);
  const shouldIncludeArchived = includeArchived === true || lifecycleState === 'removed';
  if (!shouldIncludeArchived && !filter.$or && !filter.status) {
    filter.$or = [
      { directoryStatus: 'active' },
      {
        directoryStatus: { $exists: false },
        archivedAt: { $in: [null, undefined] },
        deletedAt: { $in: [null, undefined] },
        archivedBy: { $in: [null, undefined] },
        deletedBy: { $in: [null, undefined] },
      },
    ];
  }

  return filter;
}

function _mapSubmissionVerificationToDirectory(value, reporterType) {
  const token = _normalizeStatusToken(value);
  if (!token) return reporterType === 'journalist' ? 'pending' : 'community_default';
  if (['journalist_verified', 'verified_journalist', 'verified'].includes(token)) return 'verified';
  if (['journalist_pending', 'pending'].includes(token)) return 'pending';
  if (['unverified', 'community_default', 'new'].includes(token)) return 'community_default';
  return _normalizeVerificationForDirectory(token) || (reporterType === 'journalist' ? 'pending' : 'community_default');
}

async function _aggregateReporterDirectorySubmissionSources() {
  const pipeline = [
    {
      $match: {
        isDeleted: { $ne: true },
        $or: [
          { sourceType: { $in: ['community', 'journalist'] } },
          { sourceType: { $exists: false } },
          { sourceType: null },
          { sourceType: '' },
        ],
      },
    },
    { $sort: { createdAt: 1 } },
    {
      $addFields: {
        _reporterId: {
          $cond: [
            { $and: [{ $ne: ['$reporterId', null] }, { $ne: ['$reporterId', ''] }] },
            { $toString: '$reporterId' },
            null,
          ],
        },
        _profileId: {
          $cond: [
            { $and: [{ $ne: ['$reporterProfileId', null] }, { $ne: ['$reporterProfileId', ''] }] },
            { $toString: '$reporterProfileId' },
            null,
          ],
        },
        _emailRaw: { $ifNull: ['$reporterEmailNorm', { $ifNull: ['$reporterEmail', { $ifNull: ['$email', '$contact.email'] }] }] },
        _nameRaw: { $ifNull: ['$reporterName', { $ifNull: ['$name', '$contact.name'] }] },
        _phoneRaw: {
          $ifNull: [
            '$contact.phone',
            { $ifNull: ['$phone', { $ifNull: ['$mobile', { $ifNull: ['$mobileNumber', { $ifNull: ['$contactNumber', { $ifNull: ['$reporterPhone', '$reporterMobile'] }] }] }] }] },
          ],
        },
        _whatsappRaw: { $ifNull: ['$contact.whatsappNumber', { $ifNull: ['$whatsappNumber', '$whatsapp'] }] },
        _cityRaw: { $ifNull: ['$location.city', { $ifNull: ['$locationDetail.city', '$city'] }] },
        _districtRaw: { $ifNull: ['$locationDetail.district', '$district'] },
        _stateRaw: { $ifNull: ['$location.state', { $ifNull: ['$locationDetail.state', '$state'] }] },
        _countryRaw: { $ifNull: ['$location.country', { $ifNull: ['$locationDetail.country', '$country'] }] },
        _areaRaw: { $ifNull: ['$area', '$location.area'] },
        _areaTypeRaw: '$areaType',
        _coverageScopeRaw: '$coverageScope',
        _beatRaw: { $ifNull: ['$beat', '$primaryBeat'] },
        _organisationRaw: '$organisationName',
        _portalAccessEnabledRaw: '$portalAccessEnabled',
        _portalAuthVersionRaw: '$portalAuthVersion',
        _statusNorm: {
          $cond: [
            { $or: [{ $eq: ['$status', null] }, { $eq: ['$status', ''] }] },
            '',
            { $toLower: { $trim: { input: { $toString: '$status' } } } },
          ],
        },
      },
    },
    {
      $addFields: {
        _emailNorm: {
          $cond: [
            { $or: [{ $eq: ['$_emailRaw', null] }, { $eq: ['$_emailRaw', ''] }] },
            null,
            { $toLower: { $trim: { input: { $toString: '$_emailRaw' } } } },
          ],
        },
        _groupKey: {
          $ifNull: [
            '$_reporterId',
            { $ifNull: ['$_emailNorm', { $ifNull: ['$_phoneRaw', { $ifNull: ['$_profileId', { $toString: '$_id' }] }] }] },
          ],
        },
      },
    },
    { $match: { _groupKey: { $exists: true, $ne: null, $ne: '' } } },
    {
      $group: {
        _id: '$_groupKey',
        reporterId: { $last: '$_reporterId' },
        reporterProfileId: { $last: '$_profileId' },
        email: { $last: '$_emailNorm' },
        name: { $last: '$_nameRaw' },
        phone: { $last: '$_phoneRaw' },
        whatsappNumber: { $last: '$_whatsappRaw' },
        city: { $last: '$_cityRaw' },
        district: { $last: '$_districtRaw' },
        state: { $last: '$_stateRaw' },
        country: { $last: '$_countryRaw' },
        area: { $last: '$_areaRaw' },
        areaType: { $last: '$_areaTypeRaw' },
        coverageScope: { $last: '$_coverageScopeRaw' },
        beat: { $last: '$_beatRaw' },
        organisationName: { $last: '$_organisationRaw' },
        portalAccessEnabled: { $last: '$_portalAccessEnabledRaw' },
        portalAuthVersion: { $last: '$_portalAuthVersionRaw' },
        reporterType: { $last: '$sourceType' },
        verificationLevel: { $last: '$reporterVerificationLevel' },
        totalStories: { $sum: 1 },
        approvedStories: { $sum: { $cond: [{ $in: ['$_statusNorm', COMMUNITY_REVIEW_LABELS.approved] }, 1, 0] } },
        pendingStories: { $sum: { $cond: [{ $in: ['$_statusNorm', COMMUNITY_REVIEW_LABELS.pending] }, 1, 0] } },
        rejectedStories: { $sum: { $cond: [{ $in: ['$_statusNorm', COMMUNITY_REVIEW_LABELS.rejected] }, 1, 0] } },
        withdrawnStories: { $sum: { $cond: [{ $eq: ['$_statusNorm', 'withdrawn'] }, 1, 0] } },
        firstStoryAt: { $min: '$createdAt' },
        lastStoryAt: { $max: '$createdAt' },
        lastStoryTitle: { $last: '$headline' },
      },
    },
  ];
  const rows = await CommunitySubmission.aggregate(pipeline);
  return applyGroupedPublicationCounts(CommunitySubmission, pipeline, rows);
}

function _buildInferredDirectoryContact(sourceRow) {
  const reporterType = _normalizeReporterTypeForDirectory(sourceRow?.reporterType || null) || 'community';
  return {
    _id: sourceRow?.reporterId || sourceRow?._id,
    fullName: _firstNonEmptyString(sourceRow?.name, 'Unknown'),
    email: _normalizeEmail(sourceRow?.email || null),
    emailLower: _normalizeEmail(sourceRow?.email || null),
    phoneFull: _normalizePhoneValue(sourceRow?.phone || null),
    phoneNumber: _normalizePhoneValue(sourceRow?.phone || null),
    whatsappNumber: _normalizePhoneValue(sourceRow?.whatsappNumber || null),
    cityTownVillage: _normalizeLocationText(sourceRow?.city || null),
    districtName: _normalizeLocationText(sourceRow?.district || null),
    stateName: _normalizeLocationText(sourceRow?.state || null),
    country: _normalizeLocationText(sourceRow?.country || null),
    areaName: _normalizeLocationText(sourceRow?.area || null),
    areaType: _firstNonEmptyString(sourceRow?.areaType) || null,
    coverageScope: _firstNonEmptyString(sourceRow?.coverageScope) || null,
    primaryBeat: _normalizeBeatLabel(sourceRow?.beat || null),
    organisationName: _firstNonEmptyString(sourceRow?.organisationName) || null,
    portalAccessEnabled: typeof sourceRow?.portalAccessEnabled === 'boolean' ? sourceRow.portalAccessEnabled : true,
    portalAuthVersion: typeof sourceRow?.portalAuthVersion === 'number' ? sourceRow.portalAuthVersion : 0,
    reporterType,
    verificationLevel: _mapSubmissionVerificationToDirectory(sourceRow?.verificationLevel || null, reporterType),
    status: 'active',
    directoryStatus: 'active',
    stats: {
      totalStories: Number(sourceRow?.totalStories || 0),
      approvedStories: Number(sourceRow?.approvedStories || 0),
      pendingStories: Number(sourceRow?.pendingStories || 0),
      rejectedStories: Number(sourceRow?.rejectedStories || 0),
      withdrawnStories: Number(sourceRow?.withdrawnStories || 0),
      publishedStories: Number(sourceRow?.publishedStories || 0),
      firstStoryAt: sourceRow?.firstStoryAt || null,
      lastStoryAt: sourceRow?.lastStoryAt || null,
      lastStoryTitle: _firstNonEmptyString(sourceRow?.lastStoryTitle),
    },
    createdAt: sourceRow?.firstStoryAt || sourceRow?.lastStoryAt || null,
    updatedAt: sourceRow?.lastStoryAt || null,
    _inferred: true,
    _inferredFrom: ['community_submissions', 'reporter_portal_submissions', 'published_community_linked_stories'],
  };
}

function _filterReporterDirectoryRows(rows, req, diagnostics) {
  const q = _normalizeOptionalFilterValue(req.query.q || req.query.search || '');
  const lifecycleState = _normalizeReporterDirectoryLifecycleState(req);
  const wantedStatus = _normalizeDirectoryStatus(_normalizeOptionalFilterValue(req.query.status)) || (lifecycleState === 'removed' ? 'removed' : lifecycleState);
  const wantedVerification = _normalizeVerificationForDirectory(_normalizeOptionalFilterValue(req.query.verification));
  const wantedType = _normalizeReporterTypeForDirectory(_normalizeOptionalFilterValue(req.query.reporterType || req.query.type));
  const includeArchived = _parseBooleanQuery(req.query.includeArchived ?? req.query.includeHidden ?? req.query.showHidden) === true || lifecycleState === 'removed';
  const wantedState = _resolveReporterDirectoryLocationState(req);
  const wantedDistrict = _normalizeOptionalFilterValue(req.query.district || '');
  const wantedCity = _normalizeOptionalFilterValue(req.query.city || '');
  const wantedCountry = _normalizeOptionalFilterValue(req.query.country || '');
  const missingPhone = _parseBooleanQuery(req.query.missingPhone);
  const missingLocation = _parseBooleanQuery(req.query.missingLocation);

  if (diagnostics) {
    diagnostics.effectiveFilters = {
      q,
      status: wantedStatus,
      lifecycleState,
      verification: wantedVerification,
      reporterType: wantedType,
      state: wantedState,
      district: wantedDistrict,
      city: wantedCity,
      country: wantedCountry,
      includeArchived,
      missingPhone,
      missingLocation,
    };
  }

  return (Array.isArray(rows) ? rows : []).filter((row) => {
    const rowStatus = _resolveReporterDirectoryStatusValue(row);
    const rawStatus = _normalizeStatusToken(row.rawStatus || row.directory?.rawStatus || row.status || '');
    const markSkipped = (reason) => {
      if (!diagnostics) return false;
      diagnostics.skipped.total += 1;
      diagnostics.skipped.reasons[reason] = Number(diagnostics.skipped.reasons[reason] || 0) + 1;
      return false;
    };
    if (!includeArchived && rowStatus === 'removed') return markSkipped('archived_hidden_by_default');
    if (wantedStatus === 'active' && rowStatus !== 'active') return markSkipped('status_active_excludes_archived');
    if (wantedStatus === 'removed' && rowStatus !== 'removed') return markSkipped('status_archived_only');
    if (wantedStatus === 'blocked' && !['blocked', 'suspended', 'revoked', 'watchlist'].includes(rawStatus)) return markSkipped('status_blocked_only');
    if (wantedVerification && row.verification !== wantedVerification) return markSkipped('verification_filter');
    if (wantedType && row.type !== wantedType && row.reporterType !== wantedType) return markSkipped('type_filter');
    if (wantedState && _normalizeStatusToken(row.state || '') !== wantedState) return markSkipped('state_filter');
    if (wantedDistrict && _normalizeStatusToken(row.district || '') !== wantedDistrict) return markSkipped('district_filter');
    if (wantedCity && _normalizeStatusToken(row.city || '') !== wantedCity) return markSkipped('city_filter');
    if (wantedCountry && _normalizeStatusToken(row.country || '') !== wantedCountry) return markSkipped('country_filter');
    if (missingPhone === true && row.missingPhone !== true) return markSkipped('missing_phone_filter');
    if (missingPhone === false && row.missingPhone === true) return markSkipped('has_phone_filter');
    if (missingLocation === true && row.missingLocation !== true) return markSkipped('missing_location_filter');
    if (missingLocation === false && row.missingLocation === true) return markSkipped('has_location_filter');
    if (q) {
      const haystack = [row.name, row.email, row.fullPhone, row.city, row.district, row.state, row.country, row.area, row.primaryBeat]
        .map((value) => _normalizeStatusToken(value || ''))
        .join(' ');
      if (!haystack.includes(q)) return markSkipped('search_filter');
    }
    return true;
  });
}

function _sortReporterDirectoryRows(rows) {
  return [...(Array.isArray(rows) ? rows : [])].sort((a, b) => {
    const aLast = _toDateOrNull(a.lastActivityAt || a.lastStoryAt || a.lastSubmissionAt || a.updatedAt || null);
    const bLast = _toDateOrNull(b.lastActivityAt || b.lastStoryAt || b.lastSubmissionAt || b.updatedAt || null);
    const aTime = aLast ? aLast.getTime() : 0;
    const bTime = bLast ? bLast.getTime() : 0;
    if (bTime !== aTime) return bTime - aTime;
    return String(a.name || '').localeCompare(String(b.name || ''));
  });
}

function _getReporterDirectoryRowIdentity(row) {
  return _firstNonEmptyString(
    row?.reporterContactId,
    row?.contactId,
    row?.id,
    row?._id,
    _normalizeEmail(row?.email || null),
    _normalizePhoneValue(row?.fullPhone || row?.phone || null)
  );
}

function _getReporterDirectoryContactIdentity(contact) {
  return _firstNonEmptyString(
    contact?.emailLower,
    _normalizeEmail(contact?.email || null),
    contact?.reporterKey,
    _normalizePhoneValue(contact?.phoneFull || contact?.phoneNumber || null),
    contact?._id ? String(contact._id) : null
  );
}

function _normalizePersistedReporterDirectoryStatus(contact) {
  const resolved = _resolveReporterDirectoryStatusValue(contact);
  return resolved === 'removed' ? 'removed' : 'active';
}

function _scoreReporterDirectoryRow(row) {
  let score = 0;
  if (row?._inferred !== true) score += 10;
  if (_firstNonEmptyString(row?.reporterContactId, row?.contactId, row?.id, row?._id)) score += 5;
  if (row?.directoryStatus === 'removed' || row?.directoryStatus === 'active') score += 2;
  if (row?.updatedAt) score += 1;
  return score;
}

function _dedupeReporterDirectoryRows(rows, diagnostics) {
  const deduped = new Map();
  let duplicateCount = 0;

  for (const row of Array.isArray(rows) ? rows : []) {
    const identity = _getReporterDirectoryRowIdentity(row);
    if (!identity) continue;

    if (!deduped.has(identity)) {
      deduped.set(identity, row);
      continue;
    }

    duplicateCount += 1;
    const existing = deduped.get(identity);
    const existingScore = _scoreReporterDirectoryRow(existing);
    const nextScore = _scoreReporterDirectoryRow(row);
    if (nextScore > existingScore) {
      deduped.set(identity, row);
      continue;
    }
    if (nextScore === existingScore) {
      const existingUpdatedAt = _toDateOrNull(existing?.updatedAt || existing?.lastActivityAt || null)?.getTime() || 0;
      const nextUpdatedAt = _toDateOrNull(row?.updatedAt || row?.lastActivityAt || null)?.getTime() || 0;
      if (nextUpdatedAt > existingUpdatedAt) deduped.set(identity, row);
    }
  }

  if (diagnostics && duplicateCount > 0) {
    diagnostics.duplicateIdentityRows = duplicateCount;
  }

  return Array.from(deduped.values());
}

function _buildReporterDirectoryStateIntegrityReport(contacts) {
  const rows = Array.isArray(contacts) ? contacts : [];
  const byIdentity = new Map();
  const invalidContacts = [];

  const report = {
    scannedCount: rows.length,
    activeCount: 0,
    removedCount: 0,
    totalCount: 0,
    invalidDirectoryStatusCount: 0,
    duplicateIdentityCount: 0,
    duplicateIdentityGroups: [],
    totalEqualsStateSum: true,
    valid: true,
  };

  for (const contact of rows) {
    const rawDirectoryStatus = _normalizeStatusToken(contact?.directoryStatus || '');
    if (!['active', 'removed'].includes(rawDirectoryStatus)) {
      report.invalidDirectoryStatusCount += 1;
      invalidContacts.push(contact);
    }

    const normalizedDirectoryStatus = _normalizePersistedReporterDirectoryStatus(contact);
    if (normalizedDirectoryStatus === 'removed') report.removedCount += 1;
    else report.activeCount += 1;

    const identity = _getReporterDirectoryContactIdentity(contact);
    if (!identity) continue;
    if (!byIdentity.has(identity)) byIdentity.set(identity, []);
    byIdentity.get(identity).push({
      id: contact?._id ? String(contact._id) : null,
      directoryStatus: normalizedDirectoryStatus,
      rawDirectoryStatus: rawDirectoryStatus || null,
    });
  }

  report.totalCount = report.activeCount + report.removedCount;
  report.totalEqualsStateSum = report.totalCount === report.activeCount + report.removedCount;

  for (const [identity, items] of byIdentity.entries()) {
    if (items.length <= 1) continue;
    report.duplicateIdentityCount += items.length - 1;
    report.duplicateIdentityGroups.push({ identity, items });
  }

  report.valid = report.invalidDirectoryStatusCount === 0 && report.duplicateIdentityGroups.length === 0 && report.totalEqualsStateSum === true;
  report.invalidContacts = invalidContacts.slice(0, 25).map((contact) => ({
    id: contact?._id ? String(contact._id) : null,
    email: _normalizeEmail(contact?.email || null),
    directoryStatus: contact?.directoryStatus ?? null,
    inferredDirectoryStatus: _normalizePersistedReporterDirectoryStatus(contact),
  }));

  return report;
}

async function _repairReporterDirectoryStateIntegrity({ dryRun = true } = {}) {
  const contacts = await ReporterContact.find({}).select({
    _id: 1,
    email: 1,
    emailLower: 1,
    reporterKey: 1,
    phoneFull: 1,
    phoneNumber: 1,
    status: 1,
    directoryStatus: 1,
    archivedAt: 1,
    deletedAt: 1,
    restoredAt: 1,
  }).lean();

  const pendingUpdates = [];
  for (const contact of contacts) {
    const normalizedDirectoryStatus = _normalizePersistedReporterDirectoryStatus(contact);
    const currentDirectoryStatus = _normalizeStatusToken(contact?.directoryStatus || '');
    if (currentDirectoryStatus !== normalizedDirectoryStatus) {
      pendingUpdates.push({
        id: String(contact._id),
        email: _normalizeEmail(contact?.email || null),
        from: currentDirectoryStatus || null,
        to: normalizedDirectoryStatus,
      });
    }
  }

  if (!dryRun && pendingUpdates.length) {
    await ReporterContact.bulkWrite(
      pendingUpdates.map((item) => ({
        updateOne: {
          filter: { _id: item.id },
          update: { $set: { directoryStatus: item.to } },
        },
      }))
    );
  }

  const integrityContacts = !dryRun && pendingUpdates.length
    ? await ReporterContact.find({}).select({
      _id: 1,
      email: 1,
      emailLower: 1,
      reporterKey: 1,
      phoneFull: 1,
      phoneNumber: 1,
      status: 1,
      directoryStatus: 1,
      archivedAt: 1,
      deletedAt: 1,
      restoredAt: 1,
    }).lean()
    : contacts;

  return {
    dryRun,
    repairedCount: dryRun ? 0 : pendingUpdates.length,
    pendingRepairCount: pendingUpdates.length,
    repairedContacts: pendingUpdates.slice(0, 100),
    integrity: _buildReporterDirectoryStateIntegrityReport(integrityContacts),
  };
}

async function _loadReporterDirectoryRows(req) {
  const diagnostics = {
    skipped: { total: 0, reasons: {} },
    effectiveFilters: {},
    inferredRows: { included: 0, omitted: 0 },
  };
  const contacts = await ReporterContact.find({}).lean();
  const allKeys = contacts.flatMap(_contactKeysForContact).filter(Boolean);
  const statsMap = await _aggregateSubmissionStatsByContactKey(allKeys);
  const contactRows = contacts.map((contact) => {
    const keys = _contactKeysForContact(contact);
    const mergedStats = keys.reduce((acc, key) => {
      if (!key || !statsMap.has(key)) return acc;
      const row = statsMap.get(key);
      acc.totalStories += Number(row.totalStories || 0);
      acc.approvedStories += Number(row.approvedStories || 0);
      acc.pendingStories += Number(row.pendingStories || 0);
      acc.rejectedStories += Number(row.rejectedStories || 0);
      acc.withdrawnStories += Number(row.withdrawnStories || 0);
      acc.publishedStories += Number(row.publishedStories || 0);
      const last = _toDateOrNull(row.lastStoryAt || null);
      const current = _toDateOrNull(acc.lastStoryAt || null);
      if (last && (!current || last > current)) {
        acc.lastStoryAt = last.toISOString();
        acc.lastStoryTitle = row.lastStoryTitle;
      }
      const first = _toDateOrNull(row.firstStoryAt);
      if (first && (!acc.firstStoryAt || first < acc.firstStoryAt)) acc.firstStoryAt = first;
      return acc;
    }, { totalStories: 0, approvedStories: 0, pendingStories: 0, rejectedStories: 0, withdrawnStories: 0, publishedStories: 0, lastStoryAt: null });
    return _buildCompactDirectoryRow(contact, mergedStats);
  });

  const existingKeys = new Set();
  for (const contact of contacts) {
    for (const key of _contactKeysForContact(contact)) existingKeys.add(String(key));
  }

  const inferredSources = await _aggregateReporterDirectorySubmissionSources();
  const inferredRows = inferredSources
    .filter((row) => {
      const rowKeys = [row?._id, row?.reporterId, _normalizeEmail(row?.email || null), _normalizePhoneValue(row?.phone || null)]
        .filter(Boolean)
        .map((value) => String(value));
      return rowKeys.every((key) => !existingKeys.has(key));
    })
    .map((row) => _buildCompactDirectoryRow(_buildInferredDirectoryContact(row), row));

  // The admin directory contract must expose stable ReporterContact ids in both active and removed views.
  // Do not mix inferred submission-only rows into the default active payload.
  const includeInferredRows = _parseBooleanQuery(req?.query?.includeInferred) === true;
  diagnostics.inferredRows.included = includeInferredRows ? inferredRows.length : 0;
  diagnostics.inferredRows.omitted = includeInferredRows ? 0 : inferredRows.length;

  const reporterContactRows = _dedupeReporterDirectoryRows(contactRows, diagnostics);
  const sourceRows = includeInferredRows ? _dedupeReporterDirectoryRows([...reporterContactRows, ...inferredRows], diagnostics) : reporterContactRows;
  const countRows = _sortReporterDirectoryRows(_filterReporterDirectoryRows(reporterContactRows, { ...req, query: _buildReporterDirectoryCountQuery(req) }));
  const counts = _buildReporterDirectoryCountsPayload(countRows);
  const summary = _buildReporterDirectorySummaryPayload(countRows);
  const mergedRows = _sortReporterDirectoryRows(_filterReporterDirectoryRows(sourceRows, req, diagnostics));
  diagnostics.integrity = _buildReporterDirectoryStateIntegrityReport(contacts);
  return {
    sourceContactCount: contacts.length,
    rows: mergedRows,
    summary,
    counts,
    diagnostics,
  };
}

// GET /api/admin/community-reporter/contacts
async function adminListReporterContacts(req, res) {
  try {
    _logReporterContactsApi(req, { ok: true });
    const page = _parsePositiveIntQuery(req.query.page, 1, { min: 1 });
    const limit = _parsePositiveIntQuery(req.query.limit, 50, { min: 1, max: 200 });
    if (!_isMongoReady()) {
      const payload = _buildEmptyReporterContactsListResponse({ page, limit });
      _logReporterContactsApi(req, { ok: true, count: 0, error: 'db_not_ready_degraded_empty_list' });
      return res.status(200).json(payload);
    }
    const skip = (page - 1) * limit;

    const { rows, summary, counts, diagnostics, sourceContactCount } = await _loadReporterDirectoryRows(req);
    const total = rows.length;
    const hasRealFilters = _hasRealReporterDirectoryFilters(diagnostics?.effectiveFilters);
    const shouldFallbackToFirstPage = !hasRealFilters && total > 0 && skip >= total;
    const effectivePage = shouldFallbackToFirstPage ? 1 : page;
    const effectiveSkip = shouldFallbackToFirstPage ? 0 : skip;
    const items = rows.slice(effectiveSkip, effectiveSkip + limit);
    const stats = _buildReporterDirectoryStatsPayload(summary, counts);

    _logReporterContactPipeline({
      stage: 'directory.list.payload',
      total,
      sample: (items || []).slice(0, 5).map((item) => ({
        email: item?.email || null,
        storedPhone: item?.fullPhone || item?.phone || null,
        storedWhatsapp: item?.whatsappNumber || item?.whatsapp || null,
        listPayloadPhone: item?.phone || null,
        listPayloadWhatsapp: item?.whatsapp || item?.whatsappNumber || null,
        reporterContactId: item?.reporterContactId || item?.id || null,
      })),
    });

    _logReporterContactListShapeDiagnostics(req, items);

    if (_shouldLogReporterDirectorySourceCounts(req)) {
      const sourceCounts = await _getReporterDirectorySourceCounts(sourceContactCount, total);
      console.log('[reporter-contacts] source counts', sourceCounts);
    }

    _logLocalDirectoryDiagnostics(req, {
      routePath: req.originalUrl || `${req.baseUrl || ''}${req.path || ''}` || '/api/admin/community-reporter/contacts',
      dbName: mongoose?.connection?.name || null,
      queryParamsReceived: req.query || {},
      defaultLimit: 50,
      defaultPage: 1,
      normalizedPagination: {
        page,
        limit,
        effectivePage,
        effectiveSkip,
      },
      usedFirstPageFallback: shouldFallbackToFirstPage,
      filtersReceived: {
        q: req.query?.q || req.query?.search || null,
        status: req.query?.status || null,
        verification: req.query?.verification || null,
        reporterType: req.query?.reporterType || req.query?.type || null,
        state: req.query?.state || null,
        district: req.query?.district || null,
        city: req.query?.city || null,
        country: req.query?.country || null,
        includeArchived: req.query?.includeArchived || null,
        missingPhone: req.query?.missingPhone || null,
        missingLocation: req.query?.missingLocation || null,
      },
      effectiveFilters: diagnostics?.effectiveFilters,
      totalRowsReturned: total,
      skippedRows: diagnostics?.skipped,
    });
    _logReporterContactsApi(req, { ok: true, count: items.length });
    return res.status(200).json({
      ok: true,
      success: true,
      items,
      total,
      viewCount: total,
      totalReporters: counts.totalCount,
      activeCount: counts.activeCount,
      removedCount: counts.removedCount,
      totalCount: counts.totalCount,
      verifiedCount: Number(summary?.verified || 0),
      missingPhoneCount: Number(summary?.missingPhone || 0),
      missingLocationCount: Number(summary?.missingLocation || 0),
      activeThisMonth: Number(summary?.activeThisMonth || 0),
      newThisMonth: Number(summary?.newThisMonth || 0),
      lastSubmission: summary?.lastSubmissionAt || null,
      integrity: diagnostics?.integrity || null,
      page: effectivePage,
      limit,
      summary,
      stats,
    });
  } catch (err) {
    console.error('[ADMIN_COMMUNITY_REPORTER][contacts] error', err?.message || err);
    _logReporterContactsApi(req, { ok: false, error: err?.message || 'contacts_list_failed' });
    return res.status(500).json({ success: false, message: 'Failed to load reporter contacts' });
  }
}

async function getReporterContactDirectorySummary(req, res) {
  try {
    if (!_isMongoReady()) {
      return res.status(503).json({ success: false, message: 'Database not connected' });
    }

    const { summary, counts, diagnostics } = await _loadReporterDirectoryRows(req);
    const stats = _buildReporterDirectoryStatsPayload(summary, counts);
    return res.status(200).json({
      ok: true,
      success: true,
      totalReporters: counts.totalCount,
      activeCount: counts.activeCount,
      removedCount: counts.removedCount,
      totalCount: counts.totalCount,
      verifiedCount: Number(summary?.verified || 0),
      missingPhoneCount: Number(summary?.missingPhone || 0),
      missingLocationCount: Number(summary?.missingLocation || 0),
      activeThisMonth: Number(summary?.activeThisMonth || 0),
      newThisMonth: Number(summary?.newThisMonth || 0),
      lastSubmission: summary?.lastSubmissionAt || null,
      integrity: diagnostics?.integrity || null,
      summary,
      stats,
    });
  } catch (err) {
    console.error('[ADMIN_COMMUNITY_REPORTER][contacts-summary] error', err?.message || err);
    return res.status(500).json({ success: false, message: 'Failed to load reporter contact summary' });
  }
}

async function getReporterContactDirectoryStateIntegrity(req, res) {
  try {
    if (!_isMongoReady()) {
      return _jsonError(res, 503, { code: 'DB_NOT_READY', message: 'Database not connected' });
    }

    const report = await _repairReporterDirectoryStateIntegrity({ dryRun: true });
    return res.status(200).json({ ok: true, success: true, ...report });
  } catch (err) {
    console.error('[ADMIN_COMMUNITY_REPORTER][contacts-integrity] error', err?.message || err);
    return res.status(500).json({ success: false, message: 'Failed to inspect reporter contact directory integrity' });
  }
}

async function repairReporterContactDirectoryStateIntegrity(req, res) {
  const actor = _actorLabel(req);
  try {
    if (!_isMongoReady()) {
      return _jsonError(res, 503, { code: 'DB_NOT_READY', message: 'Database not connected' });
    }

    const dryRun = _parseBool(req?.query?.dryRun) !== false && _parseBool(req?.body?.dryRun) !== false;
    const report = await _repairReporterDirectoryStateIntegrity({ dryRun });

    await logAudit(req, 'COMMUNITY_REPORTER_CONTACT_DIRECTORY_STATE_INTEGRITY_REPAIR', null, {
      actor,
      dryRun,
      repairedCount: report.repairedCount,
      pendingRepairCount: report.pendingRepairCount,
      integrity: report.integrity,
    });

    return res.status(200).json({ ok: true, success: true, actor, ...report });
  } catch (err) {
    console.error('[ADMIN_COMMUNITY_REPORTER][contacts-integrity-repair] error', err?.message || err);
    return res.status(500).json({ success: false, message: 'Failed to repair reporter contact directory integrity' });
  }
}

async function _loadReporterDirectoryContact(identifier) {
  if (!_isMongoReady()) return null;
  const lookup = await findReporterContactByIdentifier(identifier);
  if (lookup?.contact) {
    return lookup.contact.toObject ? lookup.contact.toObject() : lookup.contact;
  }
  if (_isValidObjectId(identifier)) {
    return ReporterContact.findById(identifier).lean();
  }
  return null;
}

function _buildReporterProfileContract(contact, profile, methods, tasks, activity, row, submissionStats, coverageAreas, beats) {
  const location = {
    city: _normalizeLocationText(contact?.cityTownVillage || profile?.location?.city || null),
    district: _normalizeLocationText(contact?.districtName || profile?.location?.districtCounty || null),
    state: _normalizeLocationText(contact?.stateName || profile?.location?.stateProvince || null),
    country: _normalizeLocationText(contact?.country || profile?.location?.country || null),
    area: _normalizeLocationText(contact?.areaName || profile?.location?.areaLocality || null),
  };
  const methodPhone = _extractMethodValue(methods, 'phone');
  const methodWhatsapp = _extractMethodValue(methods, 'whatsapp');
  const fullPhone = _firstDirectoryPhoneValue(contact?.phoneFull, contact?.phoneNumber, profile?.primaryPhone, methodPhone);
  const maskedPreview = _firstNonEmptyString(row?.phonePreview, row?.maskedPhone, _maskPhoneForDirectory(fullPhone));
  const phonePreview = _firstNonEmptyString(fullPhone, maskedPreview);
  const maskedPhone = fullPhone ? null : phonePreview;
  const resolvedPhone = _firstNonEmptyString(fullPhone, maskedPhone);
  const whatsappNumber = _firstDirectoryPhoneValue(contact?.whatsappNumber, methodWhatsapp);
  const alternatePhone = _normalizePhoneValue(contact?.alternatePhone || null);
  const verification = _normalizeVerificationForDirectory(contact?.verificationLevel || profile?.verificationTier || null) || 'community_default';
  const reporterType = _normalizeReporterTypeForDirectory(contact?.reporterType || null) || 'community';
  const directoryStatus = _resolveReporterDirectoryStatusValue(contact || row || profile || null);
  const moderationStatus = _normalizeStatusToken(contact?.status || profile?.status || null) || 'active';
  const directoryVisibility = _buildDirectoryVisibilityState(directoryStatus);
  const flags = _buildDirectoryQualityFlags({
    phoneFull: fullPhone,
    verification,
    city: location.city,
    district: location.district,
    state: location.state,
    country: location.country,
    area: location.area,
  });
  const taskItems = Array.isArray(tasks) ? tasks.map((task) => ({
    id: String(task._id),
    title: _firstNonEmptyString(task.title),
    description: _firstNonEmptyString(task.description),
    status: _normalizeStatusToken(task.status) || 'open',
    dueAt: _toIsoOrNull(task.dueAt || null),
    nextFollowUpAt: _toIsoOrNull(task.nextFollowUpAt || null),
    assignedTo: _firstNonEmptyString(task.assignedTo),
    labels: Array.isArray(task.labels) ? task.labels.filter(Boolean) : [],
    archived: task.archived === true,
    createdAt: _toIsoOrNull(task.createdAt || null),
    updatedAt: _toIsoOrNull(task.updatedAt || null),
  })) : [];
  const activityItems = Array.isArray(activity) ? activity.map((item) => ({
    id: String(item._id),
    type: _normalizeStatusToken(item.type) || 'note',
    message: _firstNonEmptyString(item.message),
    actor: {
      kind: _firstNonEmptyString(item.actor?.kind) || 'system',
      email: _normalizeEmail(item.actor?.email || null),
      role: _firstNonEmptyString(item.actor?.role),
    },
    createdAt: _toIsoOrNull(item.createdAt || null),
  })) : [];
  const contactMethods = Array.isArray(methods) ? methods.map((method) => ({
    id: String(method._id),
    type: _normalizeStatusToken(method.type) || 'phone',
    value: _firstNonEmptyString(method.value),
    normalized: _firstNonEmptyString(method.normalized),
    isPrimary: method.isPrimary === true,
    status: _normalizeStatusToken(method.status) || 'active',
    source: _normalizeStatusToken(method.source) || 'system',
    verifiedAt: _toIsoOrNull(method.verifiedAt || null),
  })) : [];
  const coverageItems = Array.isArray(coverageAreas) ? coverageAreas.map((area) => ({
    id: area?._id ? String(area._id) : null,
    scope: _firstNonEmptyString(area?.coverageScope) || null,
    country: _normalizeLocationText(area?.country || null),
    state: _normalizeLocationText(area?.stateProvince || null),
    district: _normalizeLocationText(area?.districtCounty || null),
    city: _normalizeLocationText(area?.city || null),
    area: _normalizeLocationText(area?.areaLocality || null),
    isPrimary: area?.isPrimary === true,
    updatedAt: _toIsoOrNull(area?.updatedAt || null),
  })) : [];
  const beatItems = Array.isArray(beats)
    ? Array.from(new Set(beats.map((beat) => _normalizeBeatLabel(beat?.beat || beat)).filter(Boolean)))
    : [];
  const noteItems = activityItems.filter((item) => item.type === 'note');
  const profileStats = submissionStats?.stats || profile?.stats || {};
  const lastActivityAt = _toIsoOrNull(
    row?.lastActivityAt ||
    taskItems[0]?.updatedAt ||
    activityItems[0]?.createdAt ||
    profileStats.lastStoryAt ||
    contact?.updatedAt ||
    null
  );
  const resolvedCoverageScope = _firstNonEmptyString(contact?.coverageScope, profile?.coverageScope, coverageItems.find((area) => area && area.isPrimary)?.scope) || null;
  const primaryCoverage = coverageItems.find((area) => area && area.isPrimary) || {
    scope: resolvedCoverageScope,
    country: location.country,
    state: location.state,
    district: location.district,
    city: location.city,
    area: location.area,
    isPrimary: true,
  };
  const portal = {
    accessEnabled: contact?.portalAccessEnabled !== false,
    authVersion: typeof contact?.portalAuthVersion === 'number' ? contact.portalAuthVersion : 0,
    lastLoginAt: _toIsoOrNull(contact?.lastPortalLoginAt || null),
    pendingEmail: _normalizeEmail(contact?.pendingPortalEmail || null),
    pendingEmailRequestedAt: _toIsoOrNull(contact?.pendingPortalEmailRequestedAt || null),
  };
  const tabCounts = {
    stories: Number(row?.totalStories ?? profileStats.totalStories ?? 0),
    notes: noteItems.length + (_firstNonEmptyString(contact?.notes) ? 1 : 0),
    tasks: taskItems.length,
    activity: activityItems.length,
  };
  const overview = {
    reporterKey: _firstNonEmptyString(contact?.reporterKey, _normalizeEmail(contact?.email || profile?.primaryEmail || null)),
    reporterType,
    verification,
    status: directoryVisibility.directoryStatus,
    rawStatus: moderationStatus,
    directoryState: directoryVisibility.directoryState,
    directoryStatus: directoryVisibility.directoryStatus,
    isRemovedFromDirectory: directoryVisibility.isRemovedFromDirectory,
    isVisibleInDirectory: directoryVisibility.isVisibleInDirectory,
    portalAccessEnabled: portal.accessEnabled,
    primaryLocation: {
      city: location.city,
      district: location.district,
      state: location.state,
      country: location.country,
      area: location.area,
    },
    storyCounts: {
      total: Number(row?.totalStories ?? profileStats.totalStories ?? 0),
      approved: Number(row?.approvedStories ?? profileStats.approvedStories ?? 0),
      pending: Number(row?.pendingStories ?? profileStats.pendingStories ?? 0),
      rejected: Number(row?.rejectedStories ?? profileStats.rejectedStories ?? 0),
      withdrawn: Number(row?.withdrawnStories ?? profileStats.withdrawnStories ?? 0),
      published: Number(row?.publishedStories ?? profileStats.publishedStories ?? 0),
    },
    latestStoryAt: _toIsoOrNull(row?.lastStoryAt || profileStats.lastStoryAt || null),
    lastActivityAt,
  };
  const contactBlock = {
    name: _firstNonEmptyString(contact?.fullName, profile?.displayName, contact?.name),
    email: _normalizeEmail(contact?.email || profile?.primaryEmail || null),
    phone: resolvedPhone,
    fullPhone,
    maskedPhone,
    phonePreview,
    whatsapp: whatsappNumber,
    whatsappNumber,
    alternatePhone,
    notes: _firstNonEmptyString(contact?.notes),
    portal,
    portalAuth: portal.accessEnabled,
    authProvider: portal.authVersion > 0 ? 'reporter_portal' : null,
    lastPortalLogin: portal.lastLoginAt,
  };
  const coverage = {
    scope: resolvedCoverageScope,
    coverageScope: resolvedCoverageScope,
    coverageLanguage: Array.isArray(contact?.languages) && contact.languages.length ? contact.languages[0] : null,
    coverageLanguages: Array.isArray(contact?.languages) ? contact.languages.filter(Boolean) : [],
    areaType: _firstNonEmptyString(contact?.areaType) || null,
    primaryBeat: _normalizeBeatLabel(contact?.primaryBeat || null),
    beats: beatItems,
    primary: primaryCoverage,
    areas: coverageItems,
    organization: _firstNonEmptyString(contact?.organisationName),
    organisationName: _firstNonEmptyString(contact?.organisationName),
    position: _firstNonEmptyString(contact?.positionTitle, contact?.roleOrTitle),
    positionTitle: _firstNonEmptyString(contact?.positionTitle),
    specialization: Array.isArray(contact?.interests) ? contact.interests.filter(Boolean) : [],
    assignments: Array.isArray(profile?.labels) ? profile.labels.filter(Boolean) : [],
  };

  return {
    id: String(contact?._id),
    displayName: _firstNonEmptyString(contact?.fullName, profile?.displayName, contact?.name),
    name: _firstNonEmptyString(contact?.fullName, profile?.displayName, contact?.name),
    email: _normalizeEmail(contact?.email || profile?.primaryEmail || null),
    reporterKey: _firstNonEmptyString(contact?.reporterKey, _normalizeEmail(contact?.email || profile?.primaryEmail || null)),
    phone: resolvedPhone,
    maskedPhone,
    phonePreview,
    fullPhone,
    whatsapp: whatsappNumber,
    whatsappNumber,
    alternatePhone,
    contact: contactBlock,
    city: location.city,
    district: location.district,
    state: location.state,
    country: location.country,
    location,
    area: location.area,
    areaType: _firstNonEmptyString(contact?.areaType) || null,
    primaryBeat: _normalizeBeatLabel(contact?.primaryBeat || null),
    beats: beatItems,
    reporterType,
    verification,
    status: directoryVisibility.directoryStatus,
    rawStatus: moderationStatus,
    directoryState: directoryVisibility.directoryState,
    directoryStatus: directoryVisibility.directoryStatus,
    isRemovedFromDirectory: directoryVisibility.isRemovedFromDirectory,
    isVisibleInDirectory: directoryVisibility.isVisibleInDirectory,
    directory: {
      state: directoryVisibility.directoryState,
      status: directoryVisibility.directoryStatus,
      rawStatus: moderationStatus,
      isRemovedFromDirectory: directoryVisibility.isRemovedFromDirectory,
      isVisibleInDirectory: directoryVisibility.isVisibleInDirectory,
      removedAt: _toIsoOrNull(contact?.archivedAt || null),
      removedBy: _firstNonEmptyString(contact?.archivedBy),
    },
    portal,
    organisationName: _firstNonEmptyString(contact?.organisationName),
    organisationType: _firstNonEmptyString(contact?.organisationType),
    positionTitle: _firstNonEmptyString(contact?.positionTitle),
    roleOrTitle: _firstNonEmptyString(contact?.roleOrTitle),
    languages: Array.isArray(contact?.languages) ? contact.languages.filter(Boolean) : [],
    interests: Array.isArray(contact?.interests) ? contact.interests.filter(Boolean) : [],
    websiteOrPortfolio: _firstNonEmptyString(contact?.websiteOrPortfolio),
    overview,
    coverage,
    flags: {
      missingPhone: flags.missingPhone,
      missingLocation: flags.missingLocation,
      needsVerification: flags.needsVerification,
    },
    stats: {
      stories: Number(row?.totalStories ?? profileStats.totalStories ?? 0),
      totalStories: Number(row?.totalStories ?? profileStats.totalStories ?? 0),
      approved: Number(row?.approvedStories ?? profileStats.approvedStories ?? 0),
      approvedStories: Number(row?.approvedStories ?? profileStats.approvedStories ?? 0),
      pending: Number(row?.pendingStories ?? profileStats.pendingStories ?? 0),
      pendingStories: Number(row?.pendingStories ?? profileStats.pendingStories ?? 0),
      rejectedStories: Number(row?.rejectedStories ?? profileStats.rejectedStories ?? 0),
      withdrawnStories: Number(row?.withdrawnStories ?? profileStats.withdrawnStories ?? 0),
      publishedStories: Number(row?.publishedStories ?? profileStats.publishedStories ?? 0),
      firstStoryAt: _toIsoOrNull(row?.firstStoryAt || submissionStats?.stats?.firstStoryAt || null),
      lastStoryAt: _toIsoOrNull(row?.lastStoryAt || profileStats.lastStoryAt || null),
      lastSubmissionAt: _toIsoOrNull(row?.lastSubmissionAt || profileStats.lastStoryAt || null),
      lastSubmission: _toIsoOrNull(row?.lastSubmissionAt || profileStats.lastStoryAt || null),
      lastStoryTitle: _firstNonEmptyString(row?.lastStoryTitle, submissionStats?.stats?.lastStoryTitle),
    },
    stories: Number(row?.totalStories ?? profileStats.totalStories ?? 0),
    approved: Number(row?.approvedStories ?? profileStats.approvedStories ?? 0),
    pending: Number(row?.pendingStories ?? profileStats.pendingStories ?? 0),
    lastSubmission: _toIsoOrNull(row?.lastSubmissionAt || profileStats.lastStoryAt || null),
    profile: profile ? {
      id: String(profile._id),
      status: _normalizeStatusToken(profile.status) || 'active',
      verificationTier: _normalizeStatusToken(profile.verificationTier) || null,
      coverageScope: _normalizeStatusToken(profile.coverageScope) || null,
      labels: Array.isArray(profile.labels) ? profile.labels.filter(Boolean) : [],
      flags: Array.isArray(profile.flags) ? profile.flags.filter(Boolean) : [],
      mergedIntoProfileId: profile.mergedIntoProfileId ? String(profile.mergedIntoProfileId) : null,
      createdAt: _toIsoOrNull(profile.createdAt || null),
      updatedAt: _toIsoOrNull(profile.updatedAt || null),
    } : null,
    contactMethods,
    noteItems,
    tasks: taskItems,
    activity: activityItems,
    tabCounts,
    tabs: {
      overview: true,
      contact: true,
      coverage: true,
      stories: true,
      notes: true,
      tasks: true,
      activity: true,
    },
    links: {
      stories: contact?._id ? `/api/admin/community-reporter/contacts/${String(contact._id)}/stories` : null,
    },
    lastActivityAt,
    manualOverrideUpdatedAt: _summarizeManualOverrideState(contact?.directoryManualOverrides || null)?.updatedAt || null,
    createdAt: _toIsoOrNull(contact?.createdAt || null),
    updatedAt: _toIsoOrNull(contact?.updatedAt || null),
  };
}

async function _buildReporterDrawerPayload(contact) {
  const profileQuery = ReporterProfile.findOne({ $or: [{ reporterContactId: contact._id }, { primaryEmail: _normalizeEmail(contact.email || null) }] }).lean();
  const submissionStatsPromise = deriveReporterDirectoryStats(contact.email, contact._id);
  const profile = await profileQuery;

  const [methods, tasks, activity, submissionStats, coverageAreas, beats] = await Promise.all([
    profile ? ReporterContactMethod.find({ profileId: profile._id }).sort({ isPrimary: -1, createdAt: -1 }).lean() : Promise.resolve([]),
    profile ? ReporterTask.find({ profileId: profile._id, archived: { $ne: true } }).sort({ updatedAt: -1 }).limit(20).lean() : Promise.resolve([]),
    profile ? ReporterActivityLog.aggregate([
      { $match: { profileId: profile._id } }, { $sort: { createdAt: -1 } },
      ...editorialReferenceStages(CommunitySubmission.collection.name, '$metadata.submissionId', true), { $limit: 20 },
    ]) : Promise.resolve([]),
    submissionStatsPromise,
    profile ? ReporterCoverage.find({ profileId: profile._id }).sort({ isPrimary: -1, updatedAt: -1 }).lean() : Promise.resolve([]),
    profile ? ReporterBeat.find({ profileId: profile._id }).sort({ createdAt: -1 }).lean() : Promise.resolve([]),
  ]);

  const row = _buildCompactDirectoryRow(contact, submissionStats?.stats || null);
  if (row) {
    row.id = row.id || (contact?._id ? String(contact._id) : null);
    row._id = row._id || row.id || null;
    row.contactId = row.contactId || row.id || null;
    row.reporterContactId = row.reporterContactId || row.id || null;
    row.phone = row.fullPhone || null;
    row.phonePreview = row.fullPhone || row.maskedPhone || _maskPhoneForDirectory(row.fullPhone || null);
    row.maskedPhone = row.fullPhone ? null : (row.maskedPhone || _maskPhoneForDirectory(row.fullPhone || null));
  }
  const profileContract = _buildReporterProfileContract(contact, profile, methods, tasks, activity, row, submissionStats, coverageAreas, beats);
  return { row, profile: profileContract };
}

async function getReporterContactDetail(req, res) {
  try {
    _logReporterContactsApi(req, { ok: true, id: String(req.params.id || '').trim() });
    if (!_isMongoReady()) {
      return res.status(503).json({ success: false, message: 'Database not connected' });
    }

    const contact = await _loadReporterDirectoryContact(String(req.params.id || '').trim());
    if (!contact) {
      return _jsonError(res, 404, { code: 'CONTACT_NOT_FOUND', message: 'Reporter contact not found' });
    }

    const payload = await _buildReporterDrawerPayload(contact);
    _logReporterContactPipeline({
      stage: 'directory.detail.payload',
      email: payload?.row?.email || _normalizeEmail(contact?.email || null),
      storedPhone: _normalizePhoneValue(contact?.phoneFull || contact?.phoneNumber || null),
      storedWhatsapp: _normalizePhoneValue(contact?.whatsappNumber || null),
      reporterContactId: payload?.row?.id || String(contact?._id || ''),
      listPayloadPhone: payload?.row?.phone || null,
      detailPayloadPhone: payload?.profile?.phone || payload?.profile?.contact?.phone || null,
      detailPayloadWhatsapp: payload?.profile?.whatsapp || payload?.profile?.contact?.whatsapp || null,
    });
    const methodPhone = _extractMethodValue(payload?.profile?.contactMethods, 'phone');
    const methodWhatsapp = _extractMethodValue(payload?.profile?.contactMethods, 'whatsapp');
    _logAdminProfilePhoneDiagnostics(req, {
      reporterId: payload?.row?.id || String(contact?._id || ''),
      email: payload?.row?.email || _normalizeEmail(contact?.email || null),
      dbPhone: _normalizePhoneValue(contact?.phoneFull || null),
      dbPhoneNumber: _normalizePhoneValue(contact?.phoneNumber || null),
      dbMobile: _normalizePhoneValue(contact?.mobile || contact?.mobileNumber || contact?.contactNumber || contact?.reporterPhone || contact?.reporterMobile || null),
      dbContactNumber: _normalizePhoneValue(contact?.contactNumber || null),
      dbWhatsapp: _normalizePhoneValue(contact?.whatsapp || contact?.whatsappNumber || null),
      dbAlternatePhone: _normalizePhoneValue(contact?.alternatePhone || null),
      dbMethodPhone: _normalizePhoneValue(methodPhone || null),
      dbMethodWhatsapp: _normalizePhoneValue(methodWhatsapp || null),
      dbPrimaryPhone: _normalizePhoneValue(payload?.profile?.profile?.primaryPhone || null),
      dbMaskedPhone: _maskPhoneForDirectory(contact?.phoneFull || contact?.phoneNumber || null),
      dbPhonePreview: _firstNonEmptyString(payload?.row?.phonePreview, payload?.row?.maskedPhone, _maskPhoneForDirectory(contact?.phoneFull || contact?.phoneNumber || null)),
      listPhonePreview: _firstNonEmptyString(payload?.row?.phonePreview, payload?.row?.maskedPhone),
      responsePhone: _normalizeKnownPhoneValue(payload?.profile?.contact?.phone || payload?.profile?.phone || payload?.row?.phone || null),
      responseWhatsapp: _normalizePhoneValue(payload?.profile?.contact?.whatsapp || payload?.profile?.whatsapp || payload?.profile?.whatsappNumber || null),
      responseMaskedPhone: _firstNonEmptyString(payload?.profile?.contact?.maskedPhone, payload?.profile?.maskedPhone, payload?.row?.maskedPhone),
      responsePhonePreview: _firstNonEmptyString(payload?.profile?.contact?.phonePreview, payload?.profile?.phonePreview, payload?.profile?.contact?.maskedPhone, payload?.profile?.maskedPhone),
      phoneDropped: !!_firstNonEmptyString(_firstDirectoryPhoneValue(contact?.phoneFull, contact?.phoneNumber, contact?.mobile, contact?.mobileNumber, contact?.contactNumber, contact?.reporterPhone, contact?.reporterMobile, payload?.profile?.profile?.primaryPhone, methodPhone), _maskPhoneForDirectory(contact?.phoneFull || contact?.phoneNumber || null), payload?.row?.maskedPhone, payload?.row?.phone) && !_normalizeKnownPhoneValue(payload?.profile?.contact?.phone || payload?.profile?.phone || payload?.profile?.contact?.maskedPhone || payload?.profile?.maskedPhone || payload?.profile?.contact?.phonePreview || payload?.profile?.phonePreview || null),
      whatsappDropped: !!_firstDirectoryPhoneValue(contact?.whatsapp, contact?.whatsappNumber, methodWhatsapp) && !_normalizePhoneValue(payload?.profile?.contact?.whatsapp || payload?.profile?.whatsapp || payload?.profile?.whatsappNumber || null),
    });
    _logCompareListVsProfileDiagnostics(req, {
      reporterId: payload?.row?.id || payload?.profile?.id || String(contact?._id || ''),
      email: payload?.profile?.email || payload?.row?.email || _normalizeEmail(contact?.email || null),
      dbPhone: _normalizePhoneValue(contact?.phoneFull || contact?.phoneNumber || null),
      dbMaskedPhone: _maskPhoneForDirectory(contact?.phoneFull || contact?.phoneNumber || null),
      listPhonePreview: _firstNonEmptyString(payload?.row?.maskedPhone, payload?.row?.phone),
      profilePhone: _firstNonEmptyString(payload?.profile?.contact?.phone, payload?.profile?.phone),
      profileMaskedPhone: _firstNonEmptyString(payload?.profile?.contact?.maskedPhone, payload?.profile?.maskedPhone),
    });
    _logAdminDrawerDiagnostics(req, {
      reporterId: payload?.profile?.id || payload?.row?.id || String(contact?._id || ''),
      email: payload?.profile?.email || payload?.row?.email || _normalizeEmail(contact?.email || null),
      hasPhone: !!_normalizeKnownPhoneValue(payload?.profile?.contact?.phone || payload?.profile?.phone || payload?.profile?.contact?.maskedPhone || payload?.profile?.maskedPhone || payload?.profile?.contact?.phonePreview || payload?.profile?.phonePreview || null),
      hasWhatsapp: !!_normalizePhoneValue(payload?.profile?.contact?.whatsapp || payload?.profile?.whatsappNumber || null),
      city: payload?.profile?.location?.city || null,
      state: payload?.profile?.location?.state || null,
      coverageScope: payload?.profile?.coverage?.scope || null,
      storiesCount: payload?.profile?.tabCounts?.stories || 0,
      approvedCount: payload?.profile?.overview?.storyCounts?.approved || payload?.profile?.stats?.approvedStories || 0,
      pendingCount: payload?.profile?.overview?.storyCounts?.pending || payload?.profile?.stats?.pendingStories || 0,
      notesCount: payload?.profile?.tabCounts?.notes || 0,
      tasksCount: payload?.profile?.tabCounts?.tasks || 0,
      activityCount: payload?.profile?.tabCounts?.activity || 0,
      fieldPresence: _buildFieldPresenceMap(payload?.profile),
    });
    _logReporterContactsApi(req, { ok: true, id: payload?.row?.id || String(contact?._id || ''), count: 1 });
    return res.status(200).json({ success: true, item: payload.row, profile: payload.profile });
  } catch (err) {
    console.error('[ADMIN_COMMUNITY_REPORTER][contact-detail] error', err?.message || err);
    _logReporterContactsApi(req, { ok: false, id: String(req.params.id || '').trim(), error: err?.message || 'contact_detail_failed' });
    return res.status(500).json({ success: false, message: 'Failed to load reporter contact detail' });
  }
}

async function getReporterContactProfile(req, res) {
  try {
    if (!_isMongoReady()) {
      return res.status(503).json({ success: false, message: 'Database not connected' });
    }

    const contact = await _loadReporterDirectoryContact(String(req.params.id || '').trim());
    if (!contact) {
      return _jsonError(res, 404, { code: 'CONTACT_NOT_FOUND', message: 'Reporter contact not found' });
    }

    const payload = await _buildReporterDrawerPayload(contact);
    _logReporterContactPipeline({
      stage: 'directory.profile.payload',
      email: payload?.row?.email || _normalizeEmail(contact?.email || null),
      storedPhone: _normalizePhoneValue(contact?.phoneFull || contact?.phoneNumber || null),
      storedWhatsapp: _normalizePhoneValue(contact?.whatsappNumber || null),
      reporterContactId: payload?.profile?.id || String(contact?._id || ''),
      listPayloadPhone: payload?.row?.phone || null,
      detailPayloadPhone: payload?.profile?.phone || payload?.profile?.contact?.phone || null,
      detailPayloadWhatsapp: payload?.profile?.whatsapp || payload?.profile?.contact?.whatsapp || null,
    });
    const methodPhone = _extractMethodValue(payload?.profile?.contactMethods, 'phone');
    const methodWhatsapp = _extractMethodValue(payload?.profile?.contactMethods, 'whatsapp');
    _logAdminProfilePhoneDiagnostics(req, {
      reporterId: payload?.profile?.id || String(contact?._id || ''),
      email: payload?.profile?.email || _normalizeEmail(contact?.email || null),
      dbPhone: _normalizePhoneValue(contact?.phoneFull || null),
      dbPhoneNumber: _normalizePhoneValue(contact?.phoneNumber || null),
      dbMobile: _normalizePhoneValue(contact?.mobile || contact?.mobileNumber || contact?.contactNumber || contact?.reporterPhone || contact?.reporterMobile || null),
      dbContactNumber: _normalizePhoneValue(contact?.contactNumber || null),
      dbWhatsapp: _normalizePhoneValue(contact?.whatsapp || contact?.whatsappNumber || null),
      dbAlternatePhone: _normalizePhoneValue(contact?.alternatePhone || null),
      dbMethodPhone: _normalizePhoneValue(methodPhone || null),
      dbMethodWhatsapp: _normalizePhoneValue(methodWhatsapp || null),
      dbPrimaryPhone: _normalizePhoneValue(payload?.profile?.profile?.primaryPhone || null),
      dbMaskedPhone: _maskPhoneForDirectory(contact?.phoneFull || contact?.phoneNumber || null),
      dbPhonePreview: _firstNonEmptyString(payload?.row?.phonePreview, payload?.row?.maskedPhone, _maskPhoneForDirectory(contact?.phoneFull || contact?.phoneNumber || null)),
      listPhonePreview: _firstNonEmptyString(payload?.row?.phonePreview, payload?.row?.maskedPhone),
      responsePhone: _normalizeKnownPhoneValue(payload?.profile?.contact?.phone || payload?.profile?.phone || null),
      responseWhatsapp: _normalizePhoneValue(payload?.profile?.contact?.whatsapp || payload?.profile?.whatsapp || payload?.profile?.whatsappNumber || null),
      responseMaskedPhone: _firstNonEmptyString(payload?.profile?.contact?.maskedPhone, payload?.profile?.maskedPhone),
      responsePhonePreview: _firstNonEmptyString(payload?.profile?.contact?.phonePreview, payload?.profile?.phonePreview, payload?.profile?.contact?.maskedPhone, payload?.profile?.maskedPhone),
      phoneDropped: !!_firstNonEmptyString(_firstDirectoryPhoneValue(contact?.phoneFull, contact?.phoneNumber, contact?.mobile, contact?.mobileNumber, contact?.contactNumber, contact?.reporterPhone, contact?.reporterMobile, payload?.profile?.profile?.primaryPhone, methodPhone), _maskPhoneForDirectory(contact?.phoneFull || contact?.phoneNumber || null), payload?.row?.maskedPhone, payload?.row?.phone) && !_normalizeKnownPhoneValue(payload?.profile?.contact?.phone || payload?.profile?.phone || payload?.profile?.contact?.maskedPhone || payload?.profile?.maskedPhone || payload?.profile?.contact?.phonePreview || payload?.profile?.phonePreview || null),
      whatsappDropped: !!_firstDirectoryPhoneValue(contact?.whatsapp, contact?.whatsappNumber, methodWhatsapp) && !_normalizePhoneValue(payload?.profile?.contact?.whatsapp || payload?.profile?.whatsapp || payload?.profile?.whatsappNumber || null),
    });
    _logCompareListVsProfileDiagnostics(req, {
      reporterId: payload?.row?.id || payload?.profile?.id || String(contact?._id || ''),
      email: payload?.profile?.email || payload?.row?.email || _normalizeEmail(contact?.email || null),
      dbPhone: _normalizePhoneValue(contact?.phoneFull || contact?.phoneNumber || null),
      dbMaskedPhone: _maskPhoneForDirectory(contact?.phoneFull || contact?.phoneNumber || null),
      listPhonePreview: _firstNonEmptyString(payload?.row?.maskedPhone, payload?.row?.phone),
      profilePhone: _firstNonEmptyString(payload?.profile?.contact?.phone, payload?.profile?.phone),
      profileMaskedPhone: _firstNonEmptyString(payload?.profile?.contact?.maskedPhone, payload?.profile?.maskedPhone),
    });
    _logAdminDrawerDiagnostics(req, {
      reporterId: payload?.profile?.id || String(contact?._id || ''),
      email: payload?.profile?.email || _normalizeEmail(contact?.email || null),
      hasPhone: !!_normalizeKnownPhoneValue(payload?.profile?.contact?.phone || payload?.profile?.phone || payload?.profile?.contact?.maskedPhone || payload?.profile?.maskedPhone || payload?.profile?.contact?.phonePreview || payload?.profile?.phonePreview || null),
      hasWhatsapp: !!_normalizePhoneValue(payload?.profile?.contact?.whatsapp || payload?.profile?.whatsappNumber || null),
      city: payload?.profile?.location?.city || null,
      state: payload?.profile?.location?.state || null,
      coverageScope: payload?.profile?.coverage?.scope || null,
      storiesCount: payload?.profile?.tabCounts?.stories || 0,
      approvedCount: payload?.profile?.overview?.storyCounts?.approved || payload?.profile?.stats?.approvedStories || 0,
      pendingCount: payload?.profile?.overview?.storyCounts?.pending || payload?.profile?.stats?.pendingStories || 0,
      notesCount: payload?.profile?.tabCounts?.notes || 0,
      tasksCount: payload?.profile?.tabCounts?.tasks || 0,
      activityCount: payload?.profile?.tabCounts?.activity || 0,
      fieldPresence: _buildFieldPresenceMap(payload?.profile),
    });
    return res.status(200).json({ success: true, profile: payload.profile });
  } catch (err) {
    console.error('[ADMIN_COMMUNITY_REPORTER][contact-profile] error', err?.message || err);
    return res.status(500).json({ success: false, message: 'Failed to load reporter contact profile' });
  }
}

function _applyDirectoryManualUpdateToContact(contact, payload, actor) {
  const body = payload && typeof payload === 'object' ? payload : {};
  const overrideReason = _firstNonEmptyString(body.overrideReason, body.reason, 'admin_update');
  const now = new Date();
  const next = contact || {};
  const nextOverrides = next.directoryManualOverrides && typeof next.directoryManualOverrides === 'object'
    ? { ...next.directoryManualOverrides }
    : {};

  const specs = [
    { keys: ['name', 'fullName'], target: 'fullName', normalize: _firstNonEmptyString, overrideKey: 'fullName' },
    { keys: ['email'], target: 'email', normalize: _normalizeEmail, after: (target, value) => { target.emailLower = value; }, overrideKey: 'email' },
    { keys: ['phone', 'fullPhone', 'phoneFull'], target: 'phoneFull', normalize: _normalizePhoneValue, after: (target, value) => { target.phoneNumber = value; }, overrideKey: 'phoneFull' },
    { keys: ['whatsapp', 'whatsappNumber'], target: 'whatsappNumber', normalize: _normalizePhoneValue, overrideKey: 'whatsappNumber' },
    { keys: ['alternatePhone'], target: 'alternatePhone', normalize: _normalizePhoneValue, overrideKey: 'alternatePhone' },
    { keys: ['city'], target: 'cityTownVillage', normalize: _normalizeLocationText, overrideKey: 'cityTownVillage' },
    { keys: ['district'], target: 'districtName', normalize: _normalizeLocationText, overrideKey: 'districtName' },
    { keys: ['state'], target: 'stateName', normalize: _normalizeLocationText, overrideKey: 'stateName' },
    { keys: ['country'], target: 'country', normalize: _normalizeLocationText, overrideKey: 'country' },
    { keys: ['area', 'areaName'], target: 'areaName', normalize: _normalizeLocationText, overrideKey: 'areaName' },
    { keys: ['beat', 'primaryBeat'], target: 'primaryBeat', normalize: _normalizeBeatLabel, overrideKey: 'primaryBeat' },
    { keys: ['verification', 'verificationLevel'], target: 'verificationLevel', normalize: _normalizeVerificationInput, overrideKey: 'verificationLevel' },
    { keys: ['reporterType', 'type'], target: 'reporterType', normalize: _normalizeReporterTypeForDirectory, overrideKey: 'reporterType' },
    { keys: ['status', 'directoryStatus'], target: 'directoryStatus', normalize: _normalizeDirectoryStatus, overrideKey: 'directoryStatus' },
    { keys: ['notes'], target: 'notes', normalize: _firstNonEmptyString, overrideKey: 'notes' },
  ];

  for (const spec of specs) {
    const raw = spec.keys.map((key) => body[key]).find((value) => value !== undefined);
    if (raw === undefined) continue;
    const normalized = spec.normalize(raw);
    next[spec.target] = normalized;
    if (typeof spec.after === 'function') spec.after(next, normalized);
    nextOverrides[spec.overrideKey] = {
      enabled: true,
      source: 'admin',
      reason: overrideReason,
      updatedAt: now,
      updatedBy: _firstNonEmptyString(actor?.email, actor?.id, actor?.name, 'admin'),
    };
  }

  next.directoryManualOverrides = nextOverrides;
  return next;
}

async function updateReporterContactDirectoryProfile(req, res) {
  const actor = _actorLabel(req);
  try {
    if (!_isMongoReady()) {
      return res.status(503).json({ success: false, message: 'Database not connected' });
    }

    const id = String(req.params.id || '').trim();
    if (!_isValidObjectId(id)) {
      return _jsonError(res, 400, { code: 'INVALID_CONTACT_ID', message: 'Invalid contact id' });
    }

    const contact = await ReporterContact.findById(id).lean();
    if (!contact) {
      return _jsonError(res, 404, { code: 'CONTACT_NOT_FOUND', message: 'Reporter contact not found' });
    }

    // A directory PATCH must not write back a stale account/mailbox/standing snapshot.
    const { directoryManualOverrides, ...set } = _applyDirectoryManualUpdateToContact({}, req.body, req.admin || { email: actor });
    if (!Object.keys(set).length) {
      return _jsonError(res, 400, { code: 'NO_UPDATES', message: 'No supported fields supplied for update' });
    }
    const filter = { _id: id };
    const update = { $set: set };
    if (Object.hasOwn(set, 'email')) {
      if (typeof req.body.email !== 'string' || !canonicalMailbox({ email: set.email })) return _jsonError(res, 400, { code: 'INVALID_CONTACT_EMAIL', message: 'Invalid contact email.' });
      if (set.email === _normalizeEmail(contact.email)) {
        delete set.email;
        delete set.emailLower;
      } else {
        const refuse = () => _jsonError(res, 409, { code: 'VERIFIED_EMAIL_CHANGE_REQUIRED', message: 'Use the verified reporter email-change flow or request identity reconciliation.' });
        const oldMailbox = canonicalMailbox(contact);
        if (contact.lastPortalLoginAt !== null || !isGeneration(contact.portalAuthVersion)
          || contact.userId != null || contact.pendingPortalEmail || !oldMailbox
          || (contact.reporterKey != null && typeof contact.reporterKey !== 'string')) return refuse();
        const [previous, destination, session, story] = await Promise.all([
          findMailboxCandidates(oldMailbox), findMailboxCandidates(set.email),
          ReporterSession.exists({ reporterId: id }),
          CommunitySubmission.collection.findOne({ $or: [{ submittedByAccountId: contact._id }, { reporterAccountId: contact._id }] }, { projection: { _id: 1 } }),
        ]);
        if (previous.length !== 1 || String(previous[0]._id) !== id || session || story) return refuse();
        if (destination.length) return _jsonError(res, 409, { code: 'EMAIL_ALREADY_IN_USE', message: 'The destination is already associated with a contact.' });
        // Once a first login wins its conditional write, a directory correction cannot follow it.
        Object.assign(filter, { email: contact.email, emailLower: contact.emailLower ?? null,
          reporterKey: contact.reporterKey ?? null, portalAuthVersion: contact.portalAuthVersion,
          lastPortalLoginAt: { $type: 10 }, pendingPortalEmail: null, userId: null });
        if (!contact.reporterKey || contact.reporterKey.includes('@')) set.reporterKey = set.email;
        update.$inc = { portalAuthVersion: 1 };
      }
    }
    for (const [field, override] of Object.entries(directoryManualOverrides)) {
      set[`directoryManualOverrides.${field}`] = override;
    }
    const applied = await ReporterContact.updateOne(filter, update, { runValidators: true });
    if (!applied.matchedCount) return _jsonError(res, 409, { code: 'CONTACT_CHANGED', message: 'Contact changed; refresh and retry.' });
    await logAudit(req, 'COMMUNITY_REPORTER_CONTACT_DIRECTORY_UPDATE', id, { entity: 'ReporterContact', fields: Object.keys(set), overrideReason: _firstNonEmptyString(req.body?.overrideReason, req.body?.reason, 'admin_update') });

    const fresh = await ReporterContact.findById(id).lean();
    const payload = await _buildReporterDrawerPayload(fresh);
    return res.status(200).json({ success: true, item: payload.row, profile: payload.profile });
  } catch (err) {
    if (err?.code === 11000) return _jsonError(res, 409, { code: 'EMAIL_ALREADY_IN_USE', message: 'The destination is already associated with a contact.' });
    console.error('[ADMIN_COMMUNITY_REPORTER][contact-update] failed');
    return res.status(500).json({ success: false, message: 'Failed to update reporter contact' });
  }
}

// GET /api/admin/community-reporter/contacts/:id/stories
async function adminListReporterContactStories(req, res) {
  try {
    _logReporterContactsApi(req, { ok: true, id: String(req.params.id || '').trim() });
    if (!_isMongoReady()) {
      return res.status(503).json({ success: false, message: 'Database not connected' });
    }

    const id = String(req.params.id || '').trim();
    if (!_isValidObjectId(id)) {
      return res.status(400).json({ success: false, message: 'Invalid contact id' });
    }

    const contact = await ReporterContact.findById(id).lean();
    if (!contact) {
      return res.status(404).json({ success: false, message: 'Reporter contact not found' });
    }

    const page = Math.max(parseInt(req.query.page || '1', 10), 1);
    const limitRaw = Math.max(parseInt(req.query.limit || '50', 10), 1);
    const limit = Math.min(limitRaw, 200);
    const skip = (page - 1) * limit;

    const or = _buildSubmissionMatchForContact(contact);
    if (!or.length) {
      _logReporterContactsApi(req, { ok: true, id, count: 0 });
      return res.status(200).json({ success: true, items: [], total: 0, page, limit });
    }

    const safetyFilter = {
      $or: [
        { sourceType: { $in: ['community', 'journalist'] } },
        { sourceType: { $exists: false } },
        { sourceType: null },
        { sourceType: '' },
      ],
    };

    const filter = { $and: [{ $or: or }, { isDeleted: { $ne: true } }, safetyFilter] };

    const [docs, total] = await Promise.all([
      CommunitySubmission.find(filter).sort({ createdAt: -1 }).skip(skip).limit(limit).lean(),
      CommunitySubmission.countDocuments(filter),
    ]);

    const items = docs.map(d => ({
      id: String(d._id),
      referenceId: d.referenceId || null,
      headline: d.headline || '',
      category: d.category || null,
      status: d.status || null,
      approvalState: _deriveApprovalState(d.status),
      location: d.location || d.locationDetail || null,
      createdAt: d.createdAt || null,
      updatedAt: d.updatedAt || null,
      reporterId: d.reporterId ? String(d.reporterId) : null,
      reporterEmail: d.reporterEmailNorm || d.reporterEmail || d.email || (d.contact && d.contact.email) || null,
      reporterName: d.reporterName || d.name || (d.contact && d.contact.name) || null,
    }));

    _logReporterContactsApi(req, { ok: true, id, count: items.length });
    return res.status(200).json({ success: true, items, total, page, limit });
  } catch (err) {
    console.error('[ADMIN_COMMUNITY_REPORTER][contact-stories] error', err?.message || err);
    _logReporterContactsApi(req, { ok: false, id: String(req.params.id || '').trim(), error: err?.message || 'contact_stories_failed' });
    return res.status(500).json({ success: false, message: 'Failed to load stories' });
  }
}

// POST /api/admin/community-reporter/contacts/backfill
// Founder/Admin only: backfill ReporterContact directory from existing CommunitySubmission docs.
async function backfillReporterContactsFromSubmissions(req, res) {
  const actor = _actorLabel(req);
  try {
    if (!_isMongoReady()) {
      return res.status(503).json({ success: false, message: 'Database not connected' });
    }

    const limitRaw = parseInt((req.body && req.body.limit) || req.query.limit || '5000', 10);
    const limit = Number.isFinite(limitRaw) ? Math.min(Math.max(limitRaw, 1), 50000) : 5000;
    const dryRun = _parseBool((req.body && req.body.dryRun) || req.query.dryRun);

    // Match community submissions (older docs may not have sourceType)
    const matchCommunity = {
      isDeleted: { $ne: true },
      $or: [
        { sourceType: 'community' },
        { source: 'community' },
        { sourceType: { $exists: false } },
        { sourceType: null },
        { sourceType: '' },
      ],
    };

    const approvedNorm = ['approved', 'published', 'approve', 'approved_final', 'approved_founder', 'approved_by_founder', 'approved_by_admin', 'app', 'approvedok'];
    const pendingNorm = ['new', 'pending', 'under_review', 'underreview', 'ai_reviewed', 'pending_founder', 'pending_founder_review', 'pendingfounder', 'under-review'];

    // One aggregation to get scan counts + reporter groups
    const epoch = new Date(0);
    const facetPipeline = [
      { $match: matchCommunity },
      {
        $addFields: {
          _emailRaw: { $ifNull: ['$reporterEmailNorm', { $ifNull: ['$reporterEmail', { $ifNull: ['$email', '$contact.email'] }] }] },
          _nameRaw: { $ifNull: ['$reporterName', { $ifNull: ['$name', '$contact.name'] }] },
          _headlineRaw: { $ifNull: ['$headline', ''] },
          _phoneRaw: {
            $ifNull: [
              '$contact.phone',
              { $ifNull: ['$phone', { $ifNull: ['$phoneNumber', { $ifNull: ['$mobile', { $ifNull: ['$mobileNumber', { $ifNull: ['$contactNumber', { $ifNull: ['$reporterPhone', '$reporterMobile'] }] }] }] }] }] },
            ],
          },
          _mobileRaw: { $ifNull: ['$mobile', { $ifNull: ['$mobileNumber', { $ifNull: ['$reporterMobile', '$contactNumber'] }] }] },
          _whatsappRaw: { $ifNull: ['$contact.whatsappNumber', { $ifNull: ['$whatsappNumber', '$whatsapp'] }] },
          _cityRaw: { $ifNull: ['$location.city', { $ifNull: ['$locationDetail.city', '$city'] }] },
          _districtRaw: { $ifNull: ['$locationDetail.district', '$district'] },
          _stateRaw: { $ifNull: ['$location.state', { $ifNull: ['$locationDetail.state', '$state'] }] },
          _countryRaw: { $ifNull: ['$location.country', { $ifNull: ['$locationDetail.country', '$country'] }] },
          _areaRaw: '$area',
          _areaTypeRaw: '$areaType',
          _coverageScopeRaw: '$coverageScope',
          _beatRaw: { $ifNull: ['$beat', '$primaryBeat'] },
          _organisationRaw: '$organisationName',
          _portalAccessEnabledRaw: '$portalAccessEnabled',
          _portalAuthVersionRaw: '$portalAuthVersion',
          _statusRaw: { $ifNull: ['$status', ''] },
        },
      },
      {
        $addFields: {
          emailNorm: {
            $cond: [
              { $or: [{ $eq: ['$_emailRaw', null] }, { $eq: ['$_emailRaw', ''] }] },
              null,
              { $toLower: { $trim: { input: { $toString: '$_emailRaw' } } } },
            ],
          },
          nameNorm: {
            $cond: [
              { $or: [{ $eq: ['$_nameRaw', null] }, { $eq: [{ $trim: { input: { $toString: '$_nameRaw' } } }, ''] }] },
              null,
              { $trim: { input: { $toString: '$_nameRaw' } } },
            ],
          },
          headlineNorm: {
            $cond: [
              { $or: [{ $eq: ['$_headlineRaw', null] }, { $eq: [{ $trim: { input: { $toString: '$_headlineRaw' } } }, ''] }] },
              null,
              { $trim: { input: { $toString: '$_headlineRaw' } } },
            ],
          },
          phoneNorm: {
            $cond: [
              { $or: [{ $eq: ['$_phoneRaw', null] }, { $eq: [{ $trim: { input: { $toString: '$_phoneRaw' } } }, ''] }] },
              null,
              { $trim: { input: { $toString: '$_phoneRaw' } } },
            ],
          },
          cityNorm: {
            $cond: [
              { $or: [{ $eq: ['$_cityRaw', null] }, { $eq: [{ $trim: { input: { $toString: '$_cityRaw' } } }, ''] }] },
              null,
              { $trim: { input: { $toString: '$_cityRaw' } } },
            ],
          },
          districtNorm: {
            $cond: [
              { $or: [{ $eq: ['$_districtRaw', null] }, { $eq: [{ $trim: { input: { $toString: '$_districtRaw' } } }, ''] }] },
              null,
              { $trim: { input: { $toString: '$_districtRaw' } } },
            ],
          },
          stateNorm: {
            $cond: [
              { $or: [{ $eq: ['$_stateRaw', null] }, { $eq: [{ $trim: { input: { $toString: '$_stateRaw' } } }, ''] }] },
              null,
              { $trim: { input: { $toString: '$_stateRaw' } } },
            ],
          },
          countryNorm: {
            $cond: [
              { $or: [{ $eq: ['$_countryRaw', null] }, { $eq: [{ $trim: { input: { $toString: '$_countryRaw' } } }, ''] }] },
              null,
              { $trim: { input: { $toString: '$_countryRaw' } } },
            ],
          },
          statusNorm: { $toLower: { $trim: { input: { $toString: '$_statusRaw' } } } },
        },
      },
      {
        $facet: {
          scanned: [{ $count: 'scannedSubmissions' }],
          skippedNoEmail: [
            { $match: { emailNorm: null } },
            { $count: 'skippedNoEmail' },
          ],
          reporters: [
            { $match: { emailNorm: { $ne: null } } },
            {
              $group: {
                _id: '$emailNorm',
                totalStories: { $sum: 1 },
                approvedStories: { $sum: { $cond: [{ $in: ['$statusNorm', approvedNorm] }, 1, 0] } },
                pendingStories: { $sum: { $cond: [{ $in: ['$statusNorm', pendingNorm] }, 1, 0] } },
                lastStoryAt: { $max: '$createdAt' },

                // Latest non-empty values
                namePick: {
                  $max: {
                    $cond: [
                      { $ne: ['$nameNorm', null] },
                      { ts: '$createdAt', v: '$nameNorm' },
                      { ts: epoch, v: null },
                    ],
                  },
                },
                phonePick: {
                  $max: {
                    $cond: [
                      { $ne: ['$phoneNorm', null] },
                      { ts: '$createdAt', v: '$phoneNorm' },
                      { ts: epoch, v: null },
                    ],
                  },
                },
                mobilePick: {
                  $max: {
                    $cond: [
                      { $ne: ['$_mobileRaw', null] },
                      { ts: '$createdAt', v: '$_mobileRaw' },
                      { ts: epoch, v: null },
                    ],
                  },
                },
                whatsappPick: {
                  $max: {
                    $cond: [
                      { $ne: ['$_whatsappRaw', null] },
                      { ts: '$createdAt', v: '$_whatsappRaw' },
                      { ts: epoch, v: null },
                    ],
                  },
                },
                cityPick: {
                  $max: {
                    $cond: [
                      { $ne: ['$cityNorm', null] },
                      { ts: '$createdAt', v: '$cityNorm' },
                      { ts: epoch, v: null },
                    ],
                  },
                },
                districtPick: {
                  $max: {
                    $cond: [
                      { $ne: ['$districtNorm', null] },
                      { ts: '$createdAt', v: '$districtNorm' },
                      { ts: epoch, v: null },
                    ],
                  },
                },
                statePick: {
                  $max: {
                    $cond: [
                      { $ne: ['$stateNorm', null] },
                      { ts: '$createdAt', v: '$stateNorm' },
                      { ts: epoch, v: null },
                    ],
                  },
                },
                countryPick: {
                  $max: {
                    $cond: [
                      { $ne: ['$countryNorm', null] },
                      { ts: '$createdAt', v: '$countryNorm' },
                      { ts: epoch, v: null },
                    ],
                  },
                },
                areaPick: {
                  $max: {
                    $cond: [
                      { $ne: ['$_areaRaw', null] },
                      { ts: '$createdAt', v: '$_areaRaw' },
                      { ts: epoch, v: null },
                    ],
                  },
                },
                areaTypePick: {
                  $max: {
                    $cond: [
                      { $ne: ['$_areaTypeRaw', null] },
                      { ts: '$createdAt', v: '$_areaTypeRaw' },
                      { ts: epoch, v: null },
                    ],
                  },
                },
                coverageScopePick: {
                  $max: {
                    $cond: [
                      { $ne: ['$_coverageScopeRaw', null] },
                      { ts: '$createdAt', v: '$_coverageScopeRaw' },
                      { ts: epoch, v: null },
                    ],
                  },
                },
                beatPick: {
                  $max: {
                    $cond: [
                      { $ne: ['$_beatRaw', null] },
                      { ts: '$createdAt', v: '$_beatRaw' },
                      { ts: epoch, v: null },
                    ],
                  },
                },
                organisationPick: {
                  $max: {
                    $cond: [
                      { $ne: ['$_organisationRaw', null] },
                      { ts: '$createdAt', v: '$_organisationRaw' },
                      { ts: epoch, v: null },
                    ],
                  },
                },
                portalAccessPick: {
                  $max: {
                    $cond: [
                      { $ne: ['$_portalAccessEnabledRaw', null] },
                      { ts: '$createdAt', v: '$_portalAccessEnabledRaw' },
                      { ts: epoch, v: null },
                    ],
                  },
                },
                portalAuthVersionPick: {
                  $max: {
                    $cond: [
                      { $ne: ['$_portalAuthVersionRaw', null] },
                      { ts: '$createdAt', v: '$_portalAuthVersionRaw' },
                      { ts: epoch, v: null },
                    ],
                  },
                },
                headlinePick: {
                  $max: {
                    $cond: [
                      { $ne: ['$headlineNorm', null] },
                      { ts: '$createdAt', v: '$headlineNorm' },
                      { ts: epoch, v: null },
                    ],
                  },
                },
              },
            },
            { $sort: { totalStories: -1 } },
            { $limit: limit },
          ],
        },
      },
    ];

    const facetResArr = await CommunitySubmissionModel.aggregate(facetPipeline);
    const facetRes = Array.isArray(facetResArr) && facetResArr.length ? facetResArr[0] : {};
    const scannedSubmissions = Number(facetRes?.scanned?.[0]?.scannedSubmissions || 0);
    const skippedNoEmail = Number(facetRes?.skippedNoEmail?.[0]?.skippedNoEmail || 0);
    const reporters = Array.isArray(facetRes?.reporters) ? facetRes.reporters : [];
    const uniqueReporters = reporters.length;

    let upserted = 0;
    if (!dryRun && reporters.length) {
      for (const r of reporters) {
        const email = String(r._id || '').trim().toLowerCase();
        const headline = r.headlinePick && r.headlinePick.v ? String(r.headlinePick.v).trim() : '';
        const name = r.namePick && r.namePick.v ? String(r.namePick.v).trim() : '';
        const phone = r.phonePick && r.phonePick.v ? String(r.phonePick.v).trim() : '';
        const mobile = r.mobilePick && r.mobilePick.v ? String(r.mobilePick.v).trim() : '';
        const whatsapp = r.whatsappPick && r.whatsappPick.v ? String(r.whatsappPick.v).trim() : '';
        const city = r.cityPick && r.cityPick.v ? String(r.cityPick.v).trim() : '';
        const district = r.districtPick && r.districtPick.v ? String(r.districtPick.v).trim() : '';
        let state = r.statePick && r.statePick.v ? String(r.statePick.v).trim() : '';
        let country = r.countryPick && r.countryPick.v ? String(r.countryPick.v).trim() : '';
        const area = r.areaPick && r.areaPick.v ? String(r.areaPick.v).trim() : '';
        const areaType = r.areaTypePick && r.areaTypePick.v ? String(r.areaTypePick.v).trim() : '';
        const coverageScope = r.coverageScopePick && r.coverageScopePick.v ? String(r.coverageScopePick.v).trim() : '';
        const beat = r.beatPick && r.beatPick.v ? String(r.beatPick.v).trim() : '';
        const organisationName = r.organisationPick && r.organisationPick.v ? String(r.organisationPick.v).trim() : '';
        const portalAccessEnabled = r.portalAccessPick ? r.portalAccessPick.v : undefined;
        const portalAuthVersion = r.portalAuthVersionPick ? r.portalAuthVersionPick.v : undefined;

        // If older docs stored "City, State" into city, split it.
        let cityOut = city;
        if (cityOut && cityOut.includes(',') && !state) {
          const parts = cityOut.split(',').map(s => s.trim()).filter(Boolean);
          cityOut = parts[0] || cityOut;
          state = parts[1] || state;
          if (!country) country = parts[2] || country;
        }

        await upsertReporterContact({
          name: name || 'Unknown',
          email,
          phone: phone || mobile || null,
          whatsapp: whatsapp || null,
          city: cityOut || null,
          district: district || null,
          state: state || null,
          country: country || null,
          area: area || null,
          areaType: areaType || null,
          coverageScope: coverageScope || null,
          beat: beat || null,
          organisationName: organisationName || null,
          portalAccessEnabled,
          portalAuthVersion,
          reporterType: 'community',
          verificationLevel: 'community_default',
          stats: {
            totalStories: Number(r.totalStories || 0),
            approvedStories: Number(r.approvedStories || 0),
            pendingStories: Number(r.pendingStories || 0),
            lastStoryAt: r.lastStoryAt || null,
            lastStoryTitle: headline || null,
          },
        });
        upserted += 1;
      }
    }

    const profileDocs = await ReporterProfile.find({
      mergedIntoProfileId: null,
      $or: [
        { primaryEmail: { $exists: true, $ne: null } },
        { reporterContactId: { $exists: true, $ne: null } },
      ],
    })
      .sort({ updatedAt: -1 })
      .limit(limit)
      .lean();

    let profileEnriched = 0;
    if (!dryRun && profileDocs.length) {
      for (const profile of profileDocs) {
        const email = _normalizeEmail(profile.primaryEmail || null);
        const existingContact = profile.reporterContactId ? await ReporterContact.findById(profile.reporterContactId).lean() : null;
        const sourceContact = existingContact || (email ? await ReporterContact.findOne({ $or: [{ emailLower: email }, { email }] }).lean() : null);

        if (!email && !sourceContact) continue;

        await upsertReporterContact({
          name: _firstNonEmptyString(sourceContact?.fullName, profile.displayName),
          email: email || sourceContact?.email || null,
          phone: sourceContact?.phoneFull || sourceContact?.phoneNumber || profile.primaryPhone || null,
          whatsapp: sourceContact?.whatsappNumber || null,
          alternatePhone: sourceContact?.alternatePhone || null,
          city: _firstNonEmptyString(sourceContact?.cityTownVillage, profile.location?.city),
          district: _firstNonEmptyString(sourceContact?.districtName, profile.location?.districtCounty),
          state: _firstNonEmptyString(sourceContact?.stateName, profile.location?.stateProvince),
          country: _firstNonEmptyString(sourceContact?.country, profile.location?.country),
          area: _firstNonEmptyString(sourceContact?.areaName, profile.location?.areaLocality),
          beat: sourceContact?.primaryBeat || null,
          reporterType: _normalizeReporterTypeForDirectory(sourceContact?.reporterType || null) || 'community',
          verificationLevel: _normalizeVerificationInput(sourceContact?.verificationLevel || profile.verificationTier || null) || undefined,
          stats: {
            totalStories: Number(sourceContact?.stats?.totalStories ?? profile.stats?.totalStories ?? 0),
            approvedStories: Number(sourceContact?.stats?.approvedStories ?? profile.stats?.approvedStories ?? 0),
            pendingStories: Number(sourceContact?.stats?.pendingStories ?? profile.stats?.pendingStories ?? 0),
            rejectedStories: Number(sourceContact?.stats?.rejectedStories ?? profile.stats?.rejectedStories ?? 0),
            withdrawnStories: Number(sourceContact?.stats?.withdrawnStories ?? profile.stats?.withdrawnStories ?? 0),
            publishedStories: Number(sourceContact?.stats?.publishedStories ?? profile.stats?.publishedStories ?? 0),
            lastStoryAt: sourceContact?.stats?.lastStoryAt || profile.stats?.lastStoryAt || null,
            lastStoryTitle: _firstNonEmptyString(sourceContact?.stats?.lastStoryTitle, profile.stats?.lastStoryTitle),
          },
        });
        profileEnriched += 1;
      }
    }

    const summaryDocs = await ReporterContact.find({
      $or: [
        { directoryStatus: 'active' },
        { directoryStatus: { $exists: false }, status: { $nin: ['archived', 'banned', 'deleted'] } },
      ],
    })
      .select({
        fullName: 1,
        email: 1,
        phoneFull: 1,
        phoneNumber: 1,
        cityTownVillage: 1,
        districtName: 1,
        stateName: 1,
        country: 1,
        areaName: 1,
        primaryBeat: 1,
        reporterType: 1,
        verificationLevel: 1,
        status: 1,
        directoryStatus: 1,
        stats: 1,
        createdAt: 1,
        updatedAt: 1,
      })
      .lean();
    const summaryRows = summaryDocs.map((contact) => _buildCompactDirectoryRow(contact, null));
    const summary = _buildReporterDirectorySummaryPayload(summaryRows);

    await logAudit(req, 'COMMUNITY_REPORTER_CONTACT_BACKFILL', null, {
      actor,
      limit,
      dryRun,
      scannedSubmissions,
      uniqueReporters,
      upserted,
      profileEnriched,
      skippedNoEmail,
    });

    return res.status(200).json({
      success: true,
      message: 'Backfill completed',
      processed: uniqueReporters,
      contactsCreatedOrUpdated: upserted,
      scannedSubmissions,
      uniqueReporters,
      upserted,
      profileEnriched,
      skippedNoEmail,
      summary,
      mergePriority: ['manual_override', 'reporter_profile', 'latest_valid_submission', 'older_fallback'],
    });
  } catch (e) {
    console.error('[ADMIN][backfillReporterContactsFromSubmissions] failed', { actor, message: e?.message || e });
    return res.status(500).json({ success: false, message: 'Failed to backfill reporter contacts' });
  }
}

// DELETE /api/admin/community-reporter/stories/:storyId
async function deleteCommunityReporterStory(req, res) {
  const actor = _actorLabel(req);
  try {
    if (!_isMongoReady()) {
      return _jsonError(res, 503, { code: 'DB_NOT_READY', message: 'Database not connected' });
    }

    if (!_requireFounderOrAdminRole(req, res)) return;

    const id = String(req.params.storyId || req.params.id || '').trim();
    if (!_isValidObjectId(id)) {
      return _jsonError(res, 400, { code: 'INVALID_STORY_ID', message: 'Invalid story id' });
    }

    const doc = await CommunitySubmission.findById(id).lean();
    if (!doc) {
      return _jsonError(res, 404, { code: 'STORY_NOT_FOUND', message: 'Story not found' });
    }

    // Safety: only allow deletes for community reporter submissions (sourceType community|journalist, or missing for legacy).
    const st = doc && doc.sourceType ? String(doc.sourceType).toLowerCase() : '';
    if (st && st !== 'community' && st !== 'journalist') {
      return _jsonError(res, 400, { code: 'INVALID_STORY_TYPE', message: 'Not a community reporter story' });
    }

    if (_isSubmissionInDeletedState(doc)) {
      return res.status(200).json({
        ok: true,
        success: true,
        action: 'soft_delete',
        message: 'Story is already in Deleted',
        id,
        alreadyDeleted: true,
        isDeleted: true,
        affectsLiveSite: false,
        linkedArticleId: doc.linkedArticleId ? String(doc.linkedArticleId) : null,
        row: {
          id,
          isDeleted: true,
          canSoftDelete: false,
          canRestore: true,
          canPermanentDelete: true,
        },
      });
    }

    const now = new Date();
    const prev = doc.previousStatus || (doc.status && String(doc.status).trim().toLowerCase() !== 'deleted' && String(doc.status).trim().toLowerCase() !== 'trash' ? String(doc.status) : null);
    await CommunitySubmission.updateOne(
      { _id: id },
      {
        $set: {
          isDeleted: true,
          deletedAt: now,
          deletedBy: actor,
          restoredAt: null,
          restoredBy: null,
          status: 'DELETED',
          ...(prev ? { previousStatus: prev } : {}),
        },
      }
    );

    console.log('[ADMIN_DELETE][community-story] soft-deleted', { actor, id, reporterId: doc.reporterId ? String(doc.reporterId) : null, email: doc.reporterEmailNorm || doc.reporterEmail || doc.email || null });
    await logAudit(req, 'COMMUNITY_REPORTER_STORY_SOFT_DELETE', id, { entity: 'CommunitySubmission' });

    return res.status(200).json({
      ok: true,
      success: true,
      action: 'soft_delete',
      message: 'Story moved to Deleted',
      id,
      isDeleted: true,
      deletedAt: now.toISOString(),
      affectsLiveSite: false,
      linkedArticleId: doc.linkedArticleId ? String(doc.linkedArticleId) : null,
      row: {
        id,
        isDeleted: true,
        canSoftDelete: false,
        canRestore: true,
        canPermanentDelete: true,
      },
    });
  } catch (e) {
    console.error('[ADMIN_DELETE][community-story] error', { actor, message: e?.message || e });
    return _jsonError(res, 500, { code: 'SOFT_DELETE_FAILED', message: 'Failed to move story to Deleted' });
  }
}

// POST /api/admin/community-reporter/stories/:storyId/restore
async function restoreCommunityReporterStory(req, res) {
  const actor = _actorLabel(req);
  try {
    if (!_isMongoReady()) return _jsonError(res, 503, { code: 'DB_NOT_READY', message: 'Database not connected' });
    if (!_requireFounderOrAdminRole(req, res)) return;

    const id = String(req.params.storyId || req.params.id || '').trim();
    if (!_isValidObjectId(id)) {
      return _jsonError(res, 400, { code: 'INVALID_STORY_ID', message: 'Invalid story id' });
    }

    const doc = await CommunitySubmission.findById(id).lean();
    if (!doc) return _jsonError(res, 404, { code: 'STORY_NOT_FOUND', message: 'Story not found' });

    const st = doc && doc.sourceType ? String(doc.sourceType).toLowerCase() : '';
    if (st && st !== 'community' && st !== 'journalist') {
      return _jsonError(res, 400, { code: 'INVALID_STORY_TYPE', message: 'Not a community reporter story' });
    }

    if (!_isSubmissionInDeletedState(doc)) {
      return _jsonError(res, 409, { code: 'STORY_NOT_DELETED_YET', message: 'Story must be deleted before it can be restored' });
    }

    const now = new Date();
    const prev = doc.previousStatus && String(doc.previousStatus).trim() ? String(doc.previousStatus).trim() : null;
    const restoreStatus = prev && prev.toLowerCase() !== 'deleted' && prev.toLowerCase() !== 'trash' ? prev : 'NEW';

    await CommunitySubmission.updateOne(
      { _id: id },
      {
        $set: {
          isDeleted: false,
          deletedAt: null,
          deletedBy: null,
          restoredAt: now,
          restoredBy: actor,
          status: restoreStatus,
        },
        $unset: { previousStatus: 1 },
      }
    );

    await logAudit(req, 'COMMUNITY_REPORTER_STORY_RESTORE', id, { entity: 'CommunitySubmission', restoredStatus: restoreStatus });
    return res.status(200).json({
      ok: true,
      success: true,
      action: 'restore',
      message: 'Story restored',
      id,
      isDeleted: false,
      restoredAt: now.toISOString(),
      status: restoreStatus,
      affectsLiveSite: false,
      linkedArticleId: doc.linkedArticleId ? String(doc.linkedArticleId) : null,
      row: {
        id,
        isDeleted: false,
        canSoftDelete: true,
        canRestore: false,
        canPermanentDelete: false,
      },
    });
  } catch (e) {
    console.error('[ADMIN][community-story][restore] error', { actor, message: e?.message || e });
    return _jsonError(res, 500, { code: 'RESTORE_FAILED', message: 'Failed to restore story' });
  }
}

// POST /api/admin/community-reporter/stories/:storyId/withdraw
// Withdraw is a workflow action (not delete): it removes a story from the active review flow
// without setting isDeleted=true. Soft delete/restore/permanent-delete remain separate.
async function withdrawCommunityReporterStory(req, res) {
  const actor = _actorLabel(req);
  try {
    if (!_isMongoReady()) return _jsonError(res, 503, { code: 'DB_NOT_READY', message: 'Database not connected' });
    if (!_requireFounderOrAdminRole(req, res)) return;

    const id = String(req.params.storyId || req.params.id || '').trim();
    if (!_isValidObjectId(id)) {
      return _jsonError(res, 400, { code: 'INVALID_STORY_ID', message: 'Invalid story id' });
    }

    const doc = await CommunitySubmission.findById(id).lean();
    if (!doc) return _jsonError(res, 404, { code: 'STORY_NOT_FOUND', message: 'Story not found' });

    const st = doc && doc.sourceType ? String(doc.sourceType).toLowerCase() : '';
    if (st && st !== 'community' && st !== 'journalist') {
      return _jsonError(res, 400, { code: 'INVALID_STORY_TYPE', message: 'Not a community reporter story' });
    }

    if (_isSubmissionInDeletedState(doc)) {
      return _jsonError(res, 409, { code: 'STORY_DELETED', message: 'Withdraw is not allowed for deleted stories (restore or permanent delete instead)' });
    }

    const current = String(doc.status || '').trim();
    if (current && current.toLowerCase() === 'withdrawn') {
      return res.status(200).json({ ok: true, success: true, action: 'withdraw', id, alreadyWithdrawn: true, isDeleted: false, status: 'WITHDRAWN', withdrawnAt: doc.withdrawnAt ? new Date(doc.withdrawnAt).toISOString() : null, affectsLiveSite: false });
    }

    const now = new Date();
    const prev = doc.previousStatus || (current && !['deleted', 'trash', 'withdrawn'].includes(current.toLowerCase()) ? current : null);
    await CommunitySubmission.updateOne(
      { _id: id },
      {
        $set: {
          status: 'WITHDRAWN',
          withdrawnAt: now,
          decisionBy: actor,
          ...(prev ? { previousStatus: prev } : {}),
        },
      }
    );

    await logAudit(req, 'COMMUNITY_REPORTER_STORY_WITHDRAW', id, { entity: 'CommunitySubmission', previousStatus: prev || null });
    return res.status(200).json({ ok: true, success: true, action: 'withdraw', id, isDeleted: false, status: 'WITHDRAWN', withdrawnAt: now.toISOString(), previousStatus: prev || null, affectsLiveSite: false });
  } catch (e) {
    console.error('[ADMIN][community-story][withdraw] error', { actor, message: e?.message || e });
    return _jsonError(res, 500, { code: 'WITHDRAW_FAILED', message: 'Failed to withdraw story' });
  }
}

// DELETE /api/admin/community-reporter/stories/:storyId/permanent
async function permanentDeleteCommunityReporterStory(req, res) {
  const actor = _actorLabel(req);
  try {
    if (!_isMongoReady()) return _jsonError(res, 503, { code: 'DB_NOT_READY', message: 'Database not connected' });
    if (!_requireFounderOrAdminRole(req, res)) return;

    const id = String(req.params.storyId || req.params.id || '').trim();
    if (!_isValidObjectId(id)) {
      return _jsonError(res, 400, { code: 'INVALID_STORY_ID', message: 'Invalid story id' });
    }

    const doc = await CommunitySubmission.findById(id).lean();
    if (!doc) return _jsonError(res, 404, { code: 'STORY_NOT_FOUND', message: 'Story not found' });

    const st = doc && doc.sourceType ? String(doc.sourceType).toLowerCase() : '';
    if (st && st !== 'community' && st !== 'journalist') {
      return _jsonError(res, 400, { code: 'INVALID_STORY_TYPE', message: 'Not a community reporter story' });
    }

    if (!_isSubmissionInDeletedState(doc)) {
      return _jsonError(res, 409, { code: 'STORY_NOT_DELETED_YET', message: 'Story must be deleted before permanent delete' });
    }

    // Strict separation rule:
    // Community Story Desk permanent delete MUST delete only the CommunitySubmission record.
    // It must NOT unpublish/archive/delete any linked News/Article (Manage News controls live site).
    const linkedNewsId = doc.linkedArticleId ? String(doc.linkedArticleId) : null;
    const linkedArticleId = doc.articleId ? String(doc.articleId) : null;

    // Best-effort cleanup: avoid leaving News.communityReportId pointing at a deleted submission.
    // This does not affect live visibility (no status changes).
    let newsDoc = null;
    if (linkedNewsId && _isValidObjectId(linkedNewsId)) {
      try {
        newsDoc = await News.findById(linkedNewsId)
          .select('communityReportId')
          .lean();
      } catch (_) {
        newsDoc = null;
      }
    }

    // Cleanup: avoid leaving broken references.
    if (linkedNewsId && newsDoc && newsDoc.communityReportId && String(newsDoc.communityReportId) === String(doc._id)) {
      await News.updateOne({ _id: linkedNewsId }, { $set: { communityReportId: null } });
    }

    await ReporterStoryLink.deleteMany({ submissionId: id });
    await CommunitySubmission.deleteOne({ _id: id });

    await logAudit(req, 'COMMUNITY_REPORTER_STORY_PERMANENT_DELETE', id, {
      entity: 'CommunitySubmission',
      linkedNewsId,
      linkedArticleId,
      affectsLiveSite: false,
    });
    return res.status(200).json({
      ok: true,
      success: true,
      action: 'permanent_delete',
      message: 'Story permanently deleted',
      id,
      isDeleted: true,
      linkedArticleId: linkedNewsId,
      articleId: linkedArticleId,
      affectsLiveSite: false,
      row: null,
    });
  } catch (e) {
    console.error('[ADMIN][community-story][permanent-delete] error', { actor, message: e?.message || e });
    return _jsonError(res, 500, { code: 'PERMANENT_DELETE_FAILED', message: 'Failed to permanently delete story' });
  }
}

// POST /api/community-reporter/stories/bulk-delete
// Body: { ids: string[] }
async function bulkDeleteCommunityReporterStories(req, res) {
  const actor = _actorLabel(req);
  try {
    if (!_isMongoReady()) {
      return res.status(503).json({ success: false, message: 'Database not connected' });
    }

    if (!_requireFounderOrAdminRole(req, res)) return;

    const ids = req.body && Array.isArray(req.body.ids) ? req.body.ids : null;
    if (!ids || ids.length === 0) {
      return res.status(400).json({ success: false, message: 'ids array is required' });
    }
    if (ids.length > 5000) {
      return res.status(400).json({ success: false, message: 'Too many ids (max 5000)' });
    }

    const normalizedIds = ids.map(x => String(x || '').trim()).filter(Boolean);
    const invalidIds = normalizedIds.filter(x => !_isValidObjectId(x));
    if (invalidIds.length) {
      return res.status(400).json({ success: false, message: 'Invalid story id(s)', invalidIds });
    }

    // Safety filter: restrict to community reporter submissions.
    const filter = {
      _id: { $in: normalizedIds },
      $or: [
        { sourceType: { $in: ['community', 'journalist'] } },
        { sourceType: { $exists: false } },
        { sourceType: null },
        { sourceType: '' },
      ],
    };

    // Soft-delete in bulk (permanent delete is intentionally NOT supported in bulk).
    const now = new Date();
    let modifiedCount = 0;
    try {
      // Prefer update pipeline to preserve previousStatus where absent.
      const resUpd = await CommunitySubmission.updateMany(
        filter,
        [
          {
            $set: {
              isDeleted: true,
              deletedAt: now,
              deletedBy: actor,
              restoredAt: null,
              restoredBy: null,
              previousStatus: { $ifNull: ['$previousStatus', '$status'] },
              status: 'DELETED',
            },
          },
        ]
      );
      modifiedCount = typeof resUpd?.modifiedCount === 'number' ? resUpd.modifiedCount : (resUpd?.nModified || 0);
    } catch (e) {
      const resUpd = await CommunitySubmission.updateMany(
        filter,
        {
          $set: {
            isDeleted: true,
            deletedAt: now,
            deletedBy: actor,
            restoredAt: null,
            restoredBy: null,
            status: 'DELETED',
          },
        }
      );
      modifiedCount = typeof resUpd?.modifiedCount === 'number' ? resUpd.modifiedCount : (resUpd?.nModified || 0);
    }

    console.log('[ADMIN_DELETE][community-story][bulk] soft-deleted', { actor, requested: normalizedIds.length, modifiedCount, ids: normalizedIds });
    await logAudit(req, 'COMMUNITY_REPORTER_STORY_BULK_SOFT_DELETE', null, { entity: 'CommunitySubmission', requested: normalizedIds.length, modifiedCount, ids: normalizedIds });

    return res.status(200).json({ ok: true, success: true, action: 'bulk_soft_delete', modifiedCount, ids: normalizedIds });
  } catch (e) {
    console.error('[ADMIN_DELETE][community-story][bulk] error', { actor, message: e?.message || e });
    return res.status(500).json({ success: false, message: 'Failed to bulk delete stories' });
  }
}

// GET /api/community-reporter/contacts
async function listReporterContacts(req, res) {
  try {
    const q = req.query || {};
    const filter = {};
    if (q.country) filter.country = String(q.country);
    if (q.state) filter.stateName = String(q.state);
    if (q.district) filter.districtName = String(q.district);
    if (q.city) filter.cityTownVillage = String(q.city);
    if (q.type) filter.reporterType = String(q.type);
    if (q.status) filter.status = String(q.status);

    const contacts = await ReporterContact.find(filter).sort({ fullName: 1 }).lean();
    const items = contacts.map(c => ({
      id: c._id.toString(),
      name: c.fullName,
      email: c.email,
      phone: _maskPhoneForDirectory(c.phoneFull || c.phoneNumber || null),
      maskedPhone: _maskPhoneForDirectory(c.phoneFull || c.phoneNumber || null),
      city: c.cityTownVillage,
      state: c.stateName,
      country: c.country,
      district: c.districtName,
      type: c.reporterType,
      verification: c.verificationLevel,
      status: c.status,
      stats: c.stats || {},
      lastStoryAt: c.stats && c.stats.lastStoryAt ? c.stats.lastStoryAt : null,
    }));
    return res.status(200).json({ ok: true, success: true, status: 200, items, total: items.length, message: 'Reporter contacts directory' });
  } catch (err) {
    console.error('Error in listReporterContacts:', err?.message || err);
    return res.status(500).json({ ok: false, success: false, status: 500, message: 'Failed to load reporter contacts' });
  }
}

// Admin: Reporter Directory list
async function listReporters(req, res) {
  try {
    // Accept common admin panel filters; default to 'all' and ignore when 'all'
    const {
      district = 'all',
      areaType = 'all',
      beat = 'all',
      activity = 'all',
    } = req.query || {};

    const page = Math.max(parseInt(req.query.page || '1', 10), 1);
    const limitRaw = Math.max(parseInt(req.query.limit || '20', 10), 1);
    const limit = Math.min(limitRaw, 200);
    const skip = (page - 1) * limit;

    const q = {};
    if (district && String(district).toLowerCase() !== 'all') {
      q.districtName = new RegExp(String(district).trim(), 'i');
    }
    if (areaType && String(areaType).toLowerCase() !== 'all') {
      q.areaType = String(areaType).trim().toUpperCase();
    }
    if (beat && String(beat).toLowerCase() !== 'all') {
      // beats is an array; match by value equality
      q.beats = String(beat).trim().toUpperCase();
    }
    if (activity && String(activity).toLowerCase() !== 'all') {
      // Map activity to status field if present
      q.status = String(activity).trim().toUpperCase();
    }

    const sort = { fullName: 1 };
    const [itemsRaw, total] = await Promise.all([
      ReporterContact.find(q).sort(sort).skip(skip).limit(limit).lean(),
      ReporterContact.countDocuments(q),
    ]);

    const items = itemsRaw.map(c => ({
      id: c._id.toString(),
      name: c.fullName,
      email: c.email,
      phone: c.phoneFull || c.phoneNumber || null,
      city: c.cityTownVillage,
      state: c.stateName,
      country: c.country,
      district: c.districtName,
      type: c.reporterType,
      status: c.status,
    }));

    return res.json({ ok: true, items, total, page, limit });
  } catch (e) {
    console.error('[ADMIN][listReporters] failed', e?.message || e);
    return res.status(500).json({ ok: false, message: 'Failed to load reporter directory' });
  }
}

// Admin: Community summary stats
async function getCommunityStats(req, res) {
  try {
    const pendingStatuses = ['pending', 'under_review', 'PENDING_FOUNDER', 'UNDER_REVIEW', 'NEW'];
    const [pendingStories, totalReporters, verifiedJournalists] = await Promise.all([
      CommunitySubmission.countDocuments({ status: { $in: pendingStatuses } }),
      ReporterContact.countDocuments({}),
      ReporterContact.countDocuments({ $or: [ { verificationLevel: 'verified' }, { status: 'verified' } ] }),
    ]);
    return res.json({
      pendingStories,
      totalReporters,
      verifiedJournalists,
    });
  } catch (e) {
    console.error('[ADMIN][getCommunityStats] failed', e?.message || e);
    return res.status(500).json({ ok: false, message: 'Failed to load community stats' });
  }
}

// Admin: Community Reporter Analytics
// GET /api/admin/community/reporters
async function getCommunityReporterAnalytics(req, res, next) {
  try {
    const page = Math.max(parseInt(req.query.page || '1', 10), 1);
    const limitRaw = Math.max(parseInt(req.query.limit || '50', 10), 1);
    const limit = Math.min(limitRaw, 200);
    const skip = (page - 1) * limit;

    const { approved: approvedStatuses, pending: pendingStatuses, rejected: rejectedStatuses } = COMMUNITY_REVIEW_LABELS;
    const withdrawnStatuses = ['withdrawn'];

    const pipeline = [
      { $match: { sourceType: 'community', isDeleted: { $ne: true } } },
      {
        $addFields: {
          _emailRaw: { $ifNull: ['$reporterEmailNorm', { $ifNull: ['$reporterEmail', { $ifNull: ['$email', '$contact.email'] }] }] },
          _nameRaw: { $ifNull: ['$reporterName', { $ifNull: ['$name', '$contact.name'] }] },
        },
      },
      {
        $addFields: {
          _emailNorm: {
            $cond: [
              { $or: [{ $eq: ['$_emailRaw', null] }, { $eq: ['$_emailRaw', ''] }] },
              null,
              { $toLower: { $trim: { input: { $toString: '$_emailRaw' } } } },
            ],
          },
          _statusNorm: {
            $cond: [
              { $or: [{ $eq: ['$status', null] }, { $eq: ['$status', ''] }] },
              '',
              { $toLower: { $trim: { input: { $toString: '$status' } } } },
            ],
          },
          reporterKey: {
            $cond: [
              { $and: [{ $ne: ['$reporterProfileId', null] }, { $ne: ['$reporterProfileId', ''] }] },
              { $toString: '$reporterProfileId' },
              {
                $cond: [
                  { $and: [{ $ne: ['$reporterId', null] }, { $ne: ['$reporterId', ''] }] },
                  { $toString: '$reporterId' },
                  {
                    $cond: [
                      { $and: [{ $ne: ['$_emailNorm', null] }, { $ne: ['$_emailNorm', ''] }] },
                      '$_emailNorm',
                      {
                        $cond: [
                          { $and: [{ $ne: ['$contact.phone', null] }, { $ne: ['$contact.phone', ''] }] },
                          { $toString: '$contact.phone' },
                          null,
                        ],
                      },
                    ],
                  },
                ],
              },
            ],
          },
        },
      },
      { $match: { reporterKey: { $ne: null } } },
      {
        $group: {
          _id: '$reporterKey',
          name: { $first: '$_nameRaw' },
          email: { $first: '$_emailNorm' },
          totalStories: { $sum: 1 },
          approvedStories: { $sum: { $cond: [{ $in: ['$_statusNorm', approvedStatuses] }, 1, 0] } },
          pendingStories: { $sum: { $cond: [{ $in: ['$_statusNorm', pendingStatuses] }, 1, 0] } },
          rejectedStories: { $sum: { $cond: [{ $in: ['$_statusNorm', rejectedStatuses] }, 1, 0] } },
          withdrawnStories: { $sum: { $cond: [{ $in: ['$_statusNorm', withdrawnStatuses] }, 1, 0] } },
          lastStoryAt: { $max: '$createdAt' },
        },
      },
      { $sort: { totalStories: -1, lastStoryAt: -1 } },
      { $skip: skip },
      { $limit: limit },
    ];

    const items = await CommunitySubmissionModel.aggregate(pipeline);
    await applyGroupedPublicationCounts(CommunitySubmissionModel, pipeline, items);
    return res.json({ items, page, limit });
  } catch (err) {
    return next ? next(err) : res.status(500).json({ ok: false, message: 'Failed to load reporter analytics' });
  }
}

// POST /api/community-reporter/submit
async function submitCommunityReport(req, res) {
  try {
    const body = req.body || {};
    if (process.env.COMMUNITY_REPORTER_DEBUG_SUBMIT === '1') {
      console.log('[COMMUNITY_REPORTER][submit] incoming body', body);
    }

    // Support both nested payload ({ reporter, story }) and flat Phase-1 fields
    const reporter = body.reporter || {};
    const story = body.story || {};

    const name = String(
      body.name ||
      reporter.fullName ||
      reporter.name ||
      body.fullName ||
      body.reporterName ||
      ''
    ).trim();

    const email = String(
      body.email ||
      reporter.email ||
      body.reporterEmail ||
      ''
    ).trim().toLowerCase();

    const location = body.location ?? reporter.location ?? undefined;

    const headline = String(
      body.headline ||
      story.headline ||
      ''
    ).trim();

    const storyText = String(
      body.story ||
      body.storyText ||
      story.body ||
      story.storyText ||
      ''
    ).trim();

    const ageGroup = String(body.ageGroup || story.ageGroup || '').trim();

    if (!name || !email || !headline || !storyText || !ageGroup) {
      return res.status(400).json({ message: 'Missing required fields' });
    }

    const locationObj = (location && typeof location === 'object') ? location : null;
    const locationText = (typeof location === 'string') ? location.trim() : undefined;

    const submission = await CommunitySubmissionModel.create({
      name,
      email,
      reporterName: name,
      reporterEmail: email,
      reporterLocation: locationText,
      location: locationObj ? {
        city: locationObj.city ?? null,
        state: locationObj.state ?? null,
        country: locationObj.country ?? null,
      } : { city: null, state: null, country: null },
      headline,
      body: storyText,
      ageGroup,
      status: 'NEW',
      sourceType: 'community',
      reporterVerificationLevel: 'unverified',
      ipAddress: req.ip ? String(req.ip) : undefined,
      userAgent: req.get('user-agent') ? String(req.get('user-agent')) : undefined,
    });

    // Auto-upsert into Reporter Contact Directory (email is primary key)
    try {
      _logReporterContactPipeline({
        stage: 'controller.submit.incoming',
        email,
        incomingPhone: body.phone || body.phoneNumber || body.mobile || body.mobileNumber || body.contactNumber || body.contact?.phone || null,
        incomingWhatsapp: body.whatsapp || body.whatsappNumber || body.contact?.whatsappNumber || null,
        incomingCity: locationObj ? (locationObj.city ?? null) : null,
        incomingDistrict: locationObj ? (locationObj.district ?? null) : (body.district ?? null),
        incomingState: locationObj ? (locationObj.state ?? null) : null,
        incomingCountry: locationObj ? (locationObj.country ?? null) : null,
        incomingBeat: body.beat || body.primaryBeat || null,
        incomingArea: locationObj ? (locationObj.area ?? null) : (body.area ?? null),
        incomingAreaType: body.areaType ?? null,
        incomingCoverageScope: body.coverageScope ?? null,
        incomingOrganisation: body.organisationName || body.organizationName || body.organization || null,
        reporterContactId: submission?.reporterId ? String(submission.reporterId) : null,
      });
      const phone = String(
        body.phone ||
        body.phoneNumber ||
        body.mobile ||
        body.mobileNumber ||
        body.contactNumber ||
        (body.contact && body.contact.phone) ||
        (body.contact && body.contact.whatsappNumber) ||
        (reporter && (reporter.phone || reporter.phoneNumber || reporter.mobile || reporter.mobileNumber || reporter.contactNumber)) ||
        ''
      ).trim();
      const whatsapp = String(
        body.whatsapp ||
        body.whatsappNumber ||
        (body.contact && body.contact.whatsappNumber) ||
        (reporter && (reporter.whatsapp || reporter.whatsappNumber)) ||
        ''
      ).trim();

      const city = locationObj ? (locationObj.city ?? null) : null;
      const district = locationObj ? (locationObj.district ?? null) : (body.district ?? null);
      const state = locationObj ? (locationObj.state ?? null) : null;
      const country = locationObj ? (locationObj.country ?? null) : null;
      const area = locationObj ? (locationObj.area ?? null) : (body.area ?? null);
      const areaType = body.areaType ?? null;
      const coverageScope = body.coverageScope ?? null;
      const beat = body.beat || body.primaryBeat || null;
      const organisationName = body.organisationName || body.organizationName || body.organization || null;
      const portalAccessEnabled = typeof req?.reporterPortal?.portalAccessEnabled === 'boolean' ? req.reporterPortal.portalAccessEnabled : true;
      const portalAuthVersion = typeof req?.reporterPortal?.portalAuthVersion === 'number' ? req.reporterPortal.portalAuthVersion : 0;

      const { contactId } = await upsertReporterContact({
        name,
        email,
        phone: phone || undefined,
        whatsapp: whatsapp || undefined,
        city: city || undefined,
        district: district || undefined,
        state: state || undefined,
        country: country || undefined,
        area: area || undefined,
        areaType: areaType || undefined,
        coverageScope: coverageScope || undefined,
        beat: beat || undefined,
        organisationName: organisationName || undefined,
        portalAccessEnabled,
        portalAuthVersion,
        reporterType: 'community',
        stats: {
          lastStoryAt: submission.createdAt || new Date(),
          lastStoryTitle: headline,
        },
      });

      if (contactId && !submission.reporterId) {
        await CommunitySubmissionModel.updateOne(
          { _id: submission._id },
          { $set: { reporterId: contactId } }
        ).catch(() => {});
      }

      _logReporterContactPipeline({
        stage: 'controller.submit.stored-submission',
        email: submission.reporterEmailNorm || submission.reporterEmail || submission.email || null,
        incomingPhone: body.phone || body.phoneNumber || body.mobile || body.mobileNumber || body.contactNumber || body.contact?.phone || null,
        incomingWhatsapp: body.whatsapp || body.whatsappNumber || body.contact?.whatsappNumber || null,
        storedPhone: submission.phone || submission.phoneNumber || submission.mobile || submission.mobileNumber || submission.contactNumber || submission.contact?.phone || null,
        storedWhatsapp: submission.whatsapp || submission.whatsappNumber || submission.contact?.whatsappNumber || null,
        storedCity: submission.city || submission.location?.city || submission.locationDetail?.city || null,
        storedDistrict: submission.district || submission.locationDetail?.district || null,
        storedState: submission.state || submission.location?.state || submission.locationDetail?.state || null,
        storedCountry: submission.country || submission.location?.country || submission.locationDetail?.country || null,
        storedArea: submission.area || null,
        storedAreaType: submission.areaType || null,
        storedCoverageScope: submission.coverageScope || null,
        storedBeat: submission.beat || null,
        storedOrganisation: submission.organisationName || null,
        reporterContactId: contactId ? String(contactId) : (submission.reporterId ? String(submission.reporterId) : null),
      });
    } catch (e) {
      console.error('[COMMUNITY_REPORTER][submit] contact upsert failed', e?.message || e);
    }

    return res.status(201).json({ success: true, id: submission._id });
  } catch (e) {
    console.error('CommunityReporterSubmit error:', e && e.stack ? e.stack : e);
    return res.status(500).json({ message: 'Internal error in Community Reporter submit' });
  }
}

// GET /api/community-reporter/my-stories?email=...
async function listMyCommunityReports(req, res) {
  try {
    const email = String(req.query.email || req.body?.email || '').trim().toLowerCase();
    // Log email used to search my stories
    console.log('[COMMUNITY_REPORT][my-stories] lookup email:', email);
    if (!email) return res.status(400).json({ success: false, message: 'Email is required' });

    // Case-insensitive match on reporterEmail in CommunitySubmission
    const emailRegex = new RegExp(`^${email}$`, 'i');
    const submissions = await CommunitySubmissionModel.find({ reporterEmail: emailRegex })
      .sort({ createdAt: -1 })
      .lean();

    // Also include legacy CommunityReport docs for completeness
    const legacyReports = await CommunityReport.find({ reporterEmail: emailRegex })
      .sort({ createdAt: -1 })
      .lean();

    const mappedSubs = submissions.map(i => ({
      id: i._id.toString(),
      referenceId: i.referenceId || null,
      headline: i.headline,
      category: i.category,
      status: (function () {
        const s = String(i.status || '').toLowerCase();
        if (['approved', 'rejected', 'withdrawn'].includes(s)) return s;
        return 'under_review';
      })(),
      createdAt: i.createdAt,
    }));

    const mappedLegacy = legacyReports.map(i => ({
      id: i._id.toString(),
      referenceId: i.referenceId || null,
      headline: i.headline,
      category: i.category,
      status: i.status || 'under_review',
      createdAt: i.createdAt,
    }));

    const items = [...mappedSubs, ...mappedLegacy].sort((a, b) => (new Date(b.createdAt)) - (new Date(a.createdAt)));
    return res.json({ success: true, items, total: items.length });
  } catch (e) {
    console.error('[COMMUNITY_REPORT][list-error]', e?.message || e);
    return res.status(500).json({ success: false, message: 'Failed to load stories' });
  }
}

module.exports = {
  submitCommunityReport,
  listMyCommunityReports,
  getCommunityReporterQueue,
  adminListReporterContacts,
  getReporterContactDirectorySummary,
  getReporterContactDirectoryStateIntegrity,
  getReporterContactDetail,
  getReporterContactProfile,
  updateReporterContactDirectoryProfile,
  adminListReporterContactStories,
  backfillReporterContactsFromSubmissions,
  listReporterContacts,
  listReporters,
  getCommunityStats,
  getCommunityReporterAnalytics,
  deleteReporterContact,
  deactivateReporterContact,
  hideReporterContact,
  listHiddenReporterContacts,
  archiveReporterContact,
  restoreReporterContact,
  repairReporterContactDirectoryStateIntegrity,
  permanentlyDeleteReporterContact,
  reassignReporterContactStories,
  bulkDeleteReporterContacts,
  bulkRestoreReporterContacts,
  bulkPermanentlyDeleteReporterContacts,
  deleteCommunityReporterStory,
  restoreCommunityReporterStory,
  withdrawCommunityReporterStory,
  permanentDeleteCommunityReporterStory,
  bulkDeleteCommunityReporterStories,
  __test: {
    _applyDirectoryManualUpdateToContact,
    _buildBulkReporterContactMutationResponse,
    _buildBulkReporterContactRestoreResponse,
    _buildBulkReporterContactPermanentDeleteResponse,
    _buildCompactDirectoryRow,
    _buildReporterDirectoryCountsPayload,
    _buildReporterDirectoryStateIntegrityReport,
    _buildReporterDirectoryFilters,
    _buildReporterDirectorySummaryPayload,
    _buildReporterProfileContract,
    _filterReporterDirectoryRows,
    _buildDirectoryVisibilityState,
    _hasPermanentDeleteConfirmation,
    _canPermanentlyDeleteReporterStatus,
    _canRemoveReporterContactStatus,
    _canRestoreReporterContactStatus,
    _isArchivedLikeReporterStatus,
    _resolveReporterContactIdFromRequest,
    _normalizeBulkReporterContactIds,
    _buildReporterContactPermanentDeleteContract,
  },
};
