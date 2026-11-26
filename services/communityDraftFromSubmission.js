const mongoose = require('mongoose');
const CommunitySubmission = require('../models/CommunitySubmission');
const News = require('../models/News');
const { buildArticleCreatorFields } = require('../lib/articleCreator');
const { normalizeLanguage } = require('../middleware/lang');
const {
  deriveArticleCategoryFromSubmission, deriveArticleSourceFromSubmission, deriveArticleTagsFromSubmission,
  getSubmissionDeskMetadata, normalizeWorkflowStatus,
} = require('./communitySubmissionWorkflow');
const { resolveExistingSource, conflict, isRemoved } = require('./communityHandoffOwnership');

function draftInput(submission, req) {
  const declared = [submission.originalLanguage, submission.originalLang, submission.lang, submission.language]
    .filter(value => value != null && value !== '');
  const languages = new Set(declared.map(value => typeof value === 'string' ? normalizeLanguage(value) : null));
  if (languages.has(null) || languages.size > 1) throw conflict('The submitted language is unsupported or conflicting.');
  const language = [...languages][0] || 'en';
  const title = submission.headline || 'Untitled';
  const content = submission.body || submission.storyBody || (typeof submission.story === 'string' && submission.story) || '';
  const summary = (content || title).replace(/\s+/g, ' ').trim();
  const _id = new mongoose.Types.ObjectId();
  return {
    _id, title, content, description: summary.length > 220 ? `${summary.slice(0, 217)}...` : summary,
    category: deriveArticleCategoryFromSubmission(submission), tags: deriveArticleTagsFromSubmission(submission),
    track: getSubmissionDeskMetadata(submission).track || null,
    status: 'draft', source: deriveArticleSourceFromSubmission(submission), communityReportId: submission._id,
    translationKey: String(_id), translationGroupId: String(_id), sourceArticleId: _id,
    lang: language, language, originalLang: language, sourceLanguage: language,
    ...buildArticleCreatorFields(req),
  };
}

async function handoffInTransaction(submissionId, req, requireApproved, session) {
  // lean(): inspect persisted link values (including invalid legacy BSON);
  // neither schema defaults nor a failed hydration cast can prove ownership.
  let submission = await CommunitySubmission.findById(submissionId, null, { session }).lean();
  if (!submission) throw Object.assign(new Error('Submission not found'), { statusCode: 404 });
  if (isRemoved(submission) || submission.withdrawnAt != null || /^withdrawn$/i.test(String(submission.status).trim())) {
    throw conflict('A deleted or withdrawn submission cannot be approved.');
  }
  const previousStatus = submission.status;
  const status = normalizeWorkflowStatus(previousStatus);
  const published = status === 'PUBLISHED' || /^published_final$/i.test(String(previousStatus).trim());
  const statusChanged = !published && status !== 'APPROVED';
  if (requireApproved && statusChanged) throw conflict('Submission must be APPROVED before publish handoff.');

  let article = await resolveExistingSource(submission, session);
  const created = !article;
  if (created) article = new News(draftInput(submission, req));
  const linkChanged = String(submission.linkedArticleId || '').toLowerCase() !== String(article._id);

  if (linkChanged || statusChanged) {
    const set = {};
    if (linkChanged) set.linkedArticleId = article._id;
    if (statusChanged) Object.assign(set, {
      status: 'APPROVED', decisionBy: req?.admin?.email || req?.admin?.id || 'system', decisionAt: new Date(),
    });
    // The actual change to this one submission is the serialization point.
    // Competing approvals get a write conflict and withTransaction retries
    // the *whole* proof against a new snapshot, not just the News insert.
    submission = await CommunitySubmission.findOneAndUpdate({ _id: submission._id }, {
      $set: set, ...(statusChanged ? { $unset: { rejectReason: 1, rejectReasonCode: 1, rejectReasonNote: 1 } } : {}),
    }, { session, new: true, strict: false }).lean();
    if (!submission) throw conflict('The submission changed. Reload and retry.');
  }
  if (created) await article.save({ session });
  return { submission, article, created, statusChanged, linkChanged, previousStatus };
}

async function syncReporterAfterCommit({ submission, created, statusChanged, linkChanged, previousStatus }, req) {
  if (!created && !statusChanged && !linkChanged) return;
  // Do not save the submission: its legacy post-save hook also syncs stats,
  // and could run those nontransactional side effects on an aborted attempt.
  try {
    const { upsertReporterContactFromSubmission } = require('./reporterContactService');
    const contact = await upsertReporterContactFromSubmission(submission);
    if (contact?.contactId && !submission.reporterId) {
      await CommunitySubmission.updateOne({ _id: submission._id, reporterId: null }, { $set: { reporterId: contact.contactId } });
    }
  } catch (_) { console.warn('[community-handoff] directory sync failed'); }
  try {
    const { resolveAndAttachForSubmission, updateReporterProfileStatsForStatusChange } = require('./reporterIdentityResolution.service');
    const link = await resolveAndAttachForSubmission(submission, { req });
    const profileId = submission.reporterProfileId || link?.profileId;
    if (statusChanged && profileId && !link?.isNewLink) {
      await updateReporterProfileStatsForStatusChange({ profileId, fromStatus: previousStatus, toStatus: submission.status });
    }
  } catch (_) { console.warn('[community-handoff] contributor network sync failed'); }
}

/** Approve or open a CommunitySubmission's CMS source, never publish or edit it. */
async function createDraftArticleFromSubmission(submissionId, { req, requireApproved = false } = {}) {
  if (!mongoose.isObjectIdOrHexString(submissionId)) throw Object.assign(new Error('Invalid submission id'), { statusCode: 400 });
  // The obsolete nested server can register its incompatible News schema first.
  // It would silently strip the owner and source fields on insert.
  if (!News.schema.path('communityReportId') || !CommunitySubmission.schema.path('linkedArticleId')) {
    throw Object.assign(new Error('Use the canonical Community Reporter queue.'), { statusCode: 409, code: 'USE_CANONICAL_COMMUNITY_QUEUE' });
  }
  const session = await mongoose.startSession();
  let result;
  try {
    await session.withTransaction(async () => {
      result = await handoffInTransaction(submissionId, req, requireApproved, session);
    }, { readConcern: { level: 'snapshot' }, writeConcern: { w: 'majority' }, readPreference: 'primary' });
  } finally {
    await session.endSession();
  }
  await syncReporterAfterCommit(result, req);
  const { submission, article, created, statusChanged } = result;
  return { submission, article, created, statusChanged };
}

function publisherRequired(res) {
  return res.status(409).json({ ok: false, success: false, code: 'USE_CANONICAL_PUBLISHER',
    message: 'Use the canonical CMS publisher. A submission decision does not publish an article.' });
}

function handoffError(res, error) {
  const status = error.statusCode || 500;
  // No raw Mongo error/URI/record in either the response or the log.
  if (status >= 500) console.error('[community-handoff] failed', { code: error.code || 'COMMUNITY_HANDOFF_FAILED' });
  return res.status(status).json({ ok: false, success: false, status, code: error.code || 'COMMUNITY_HANDOFF_FAILED',
    message: status < 500 ? error.message : 'Failed to hand off the submission to the CMS.' });
}

module.exports = { createDraftArticleFromSubmission, draftInput, handoffError, publisherRequired };
