const express = require('express');
const { requireQueueAccess, requireQueueManagement } = require('../middleware/communityReporterAccess');
const { requireFounderOnly } = require('../middleware/adminAuth');
const ReporterContact = require('../models/ReporterContact');
const CommunitySubmission = require('../models/CommunitySubmission');
const YouthPulseSubmission = require('../models/YouthPulseSubmission');
const { addStrikeForReporter } = require('../services/reporterSafetyService');
const communityHandoff = require('../services/communityDraftFromSubmission');
const { findReporterContactByIdentifier } = require('../services/reporterLookup.service');
const { updateReporterStanding } = require('../services/reporterPortalSessionService');
const {
  createYouthPulseDraft,
  getYouthPulseSubmissionById,
  normalizeYouthPulseStatus,
  toYouthPulseAdminDto,
} = require('../services/youthPulseSubmission.service');
const {
  listSharedCommunityReporterQueue,
} = require('../services/sharedCommunityReporterQueue.service');
const {
  WORKFLOW_STATUSES,
  YOUTH_PULSE_DESK,
  buildCommunitySubmissionAdminFilter,
  buildSubmissionAdminView,
  getSubmissionDeskMetadata,
  normalizeWorkflowStatus,
} = require('../services/communitySubmissionWorkflow');

const {
  adminListReporterContacts,
  getReporterContactDirectorySummary,
  getReporterContactDirectoryStateIntegrity,
  getReporterContactDetail,
  getReporterContactProfile,
  updateReporterContactDirectoryProfile,
  adminListReporterContactStories,
  backfillReporterContactsFromSubmissions,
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
} = require('../controllers/communityReporterController');

const router = express.Router();

// Publish a contributor-addressed message without replaying the decision or touching the CMS draft.
router.patch('/submissions/:id/reporter-feedback', requireFounderOnly, async (req, res) => {
  const { id } = req.params;
  const value = req.body?.reporterFeedback;
  if (!/^[a-f0-9]{24}$/i.test(id) || (value !== null && (typeof value !== 'string' || !value.trim() || value.trim().length > 2000))) {
    return res.status(400).json({ ok: false, code: 'INVALID_REPORTER_FEEDBACK' });
  }
  try {
    const updated = await CommunitySubmission.updateOne({
      _id: id, isDeleted: { $ne: true },
      status: { $in: ['APPROVED', 'approved', 'REJECTED', 'rejected', 'NEEDS_REVISION', 'needs_revision', 'revision_requested', 'PUBLISHED', 'published'] },
    }, { $set: { reporterFeedback: value === null ? null : value.trim(), reporterFeedbackBy: req.admin.id, reporterFeedbackAt: new Date() } }, { runValidators: true });
    if (!updated.matchedCount) return res.status(404).json({ ok: false, code: 'DECIDED_SUBMISSION_NOT_FOUND' });
    return res.json({ ok: true });
  } catch (_) {
    console.error('[community-reporter] feedback update failed');
    return res.status(500).json({ ok: false, code: 'REPORTER_FEEDBACK_SAVE_FAILED' });
  }
});

// --- Final contract: contacts + stories (ONLY under /api/admin/community-reporter) ---
router.get('/contacts/summary', requireQueueAccess, getReporterContactDirectorySummary);
router.get('/contacts/state-integrity', requireQueueAccess, getReporterContactDirectoryStateIntegrity);
router.get('/contacts', requireQueueAccess, adminListReporterContacts);
router.get('/contacts/removed', requireQueueAccess, listHiddenReporterContacts);
router.get('/contacts/removed-from-directory', requireQueueAccess, listHiddenReporterContacts);
router.get('/contacts/:id', requireQueueAccess, getReporterContactDetail);
router.get('/contacts/:id/profile', requireQueueAccess, getReporterContactProfile);
router.patch('/contacts/:id', requireQueueManagement, updateReporterContactDirectoryProfile);
router.get('/contacts/:id/stories', requireQueueAccess, adminListReporterContactStories);
router.post('/contacts/backfill', requireQueueManagement, backfillReporterContactsFromSubmissions);
router.post('/contacts/rebuild', requireQueueManagement, backfillReporterContactsFromSubmissions);
router.post('/contacts/state-integrity/repair', requireQueueManagement, repairReporterContactDirectoryStateIntegrity);
router.delete('/contacts/:id', requireQueueManagement, deleteReporterContact);
router.post('/contacts/:id/hide', requireQueueManagement, hideReporterContact);
router.put('/contacts/:id/hide', requireQueueManagement, hideReporterContact);
router.patch('/contacts/:id/hide', requireQueueManagement, hideReporterContact);
router.delete('/contacts/:id/hide', requireQueueManagement, hideReporterContact);
router.post('/contacts/:id/remove', requireQueueManagement, hideReporterContact);
router.put('/contacts/:id/remove', requireQueueManagement, hideReporterContact);
router.patch('/contacts/:id/remove', requireQueueManagement, hideReporterContact);
router.delete('/contacts/:id/remove', requireQueueManagement, hideReporterContact);
router.post('/contacts/:id/remove-from-directory', requireQueueManagement, hideReporterContact);
router.put('/contacts/:id/remove-from-directory', requireQueueManagement, hideReporterContact);
router.patch('/contacts/:id/remove-from-directory', requireQueueManagement, hideReporterContact);
router.delete('/contacts/:id/remove-from-directory', requireQueueManagement, hideReporterContact);
router.post('/contacts/:id/deactivate', requireQueueManagement, deactivateReporterContact);
router.post('/contacts/:id/archive', requireQueueManagement, archiveReporterContact);
router.patch('/contacts/:id/archive', requireQueueManagement, archiveReporterContact);
router.delete('/contacts/:id/archive', requireQueueManagement, archiveReporterContact);
router.post('/contacts/:id/restore', requireQueueManagement, restoreReporterContact);
router.patch('/contacts/:id/restore', requireQueueManagement, restoreReporterContact);
router.delete('/contacts/:id/permanent', requireQueueManagement, permanentlyDeleteReporterContact);
router.post('/contacts/:id/permanent-delete', requireQueueManagement, permanentlyDeleteReporterContact);
router.delete('/contacts/:id/permanent-delete', requireQueueManagement, permanentlyDeleteReporterContact);
router.post('/contacts/:id/reassign-stories', requireQueueManagement, reassignReporterContactStories);
router.post('/contacts/bulk-hide', requireQueueManagement, bulkDeleteReporterContacts);
router.post('/contacts/bulk-remove', requireQueueManagement, bulkDeleteReporterContacts);
router.post('/contacts/bulk-remove-from-directory', requireQueueManagement, bulkDeleteReporterContacts);
router.post('/contacts/bulk-restore', requireQueueManagement, bulkRestoreReporterContacts);
router.post('/contacts/bulk-delete', requireQueueManagement, bulkPermanentlyDeleteReporterContacts);
router.post('/contacts/bulk-permanent-delete', requireQueueManagement, bulkPermanentlyDeleteReporterContacts);
router.delete('/contacts/bulk-permanent', requireQueueManagement, bulkPermanentlyDeleteReporterContacts);
// Community stories: two-stage delete model
router.delete('/stories/:storyId', requireQueueManagement, deleteCommunityReporterStory); // soft delete
router.post('/stories/:storyId/restore', requireQueueManagement, restoreCommunityReporterStory);
router.post('/stories/:storyId/withdraw', requireQueueManagement, withdrawCommunityReporterStory);
router.delete('/stories/:storyId/permanent', requireQueueManagement, permanentDeleteCommunityReporterStory);
// Compatibility aliases
router.post('/stories/:storyId/permanent-delete', requireQueueManagement, permanentDeleteCommunityReporterStory);
router.post('/stories/bulk-delete', requireQueueManagement, bulkDeleteCommunityReporterStories);

// Frontend compatibility: some builds treat CommunitySubmission as "submissions" instead of "stories"
router.post('/submissions/:id/soft-delete', requireQueueManagement, deleteCommunityReporterStory);
router.post('/submissions/:id/trash', requireQueueManagement, deleteCommunityReporterStory);
router.post('/submissions/:id/restore', requireQueueManagement, restoreCommunityReporterStory);
router.post('/submissions/:id/withdraw', requireQueueManagement, withdrawCommunityReporterStory);
router.delete('/submissions/:id/permanent', requireQueueManagement, permanentDeleteCommunityReporterStory);
router.post('/submissions/:id/permanent-delete', requireQueueManagement, permanentDeleteCommunityReporterStory);
// These legacy permanent-removal aliases must also require a prior move to Deleted.
router.post('/submissions/:id/delete', requireQueueManagement, permanentDeleteCommunityReporterStory);
router.post('/submissions/:id/hard-delete', requireQueueManagement, permanentDeleteCommunityReporterStory);

async function approveCommunitySubmission(req, res) {
  try {
    const { submission, article, created } = await communityHandoff.createDraftArticleFromSubmission(req.params.id, { req });
    return res.json({ ok: true, success: true, submission, articleId: String(article._id), created });
  } catch (e) {
    return communityHandoff.handoffError(res, e);
  }
}

function buildSubmissionListResponse(items) {
  return items.map(buildSubmissionAdminView);
}

async function listAdminSubmissions(req, res, options = {}) {
  try {
    const result = await listSharedCommunityReporterQueue(
      options.forceDesk ? { ...(req.query || {}), sourceType: 'youth_pulse' } : (req.query || {}),
      options
    );

    return res.json({
      success: true,
      submissions: result.items,
      total: result.total,
      page: result.page,
      limit: result.limit,
      meta: {
        statusFilter: result.statusFilter,
        sourceFilter: result.sourceFilter,
      },
    });
  } catch (err) {
    console.error('[ADMIN_COMMUNITY_REPORTER][submissions] error', err?.message || err);
    return res.status(500).json({ ok: false, message: 'Failed to load submissions' });
  }
}

async function loadSharedSubmissionById(id) {
  if (!id || !/^[a-fA-F0-9]{24}$/.test(String(id))) return null;

  const communitySubmission = await CommunitySubmission.findById(id);
  if (communitySubmission) {
    return { kind: 'community_reporter', submission: communitySubmission };
  }

  const youthSubmission = await getYouthPulseSubmissionById(id);
  if (youthSubmission) {
    return { kind: 'youth_pulse', submission: youthSubmission };
  }

  return null;
}

function mapYouthStatusFromSharedInput(req) {
  const direct = normalizeYouthPulseStatus(
    req.body?.status || req.body?.workflowStatus || req.body?.nextStatus,
    null
  );
  if (direct) return direct;

  const workflowStatus = normalizeWorkflowStatus(
    req.body?.status || req.body?.workflowStatus || req.body?.nextStatus,
    null
  );
  switch (workflowStatus) {
    case 'APPROVED':
      return 'approved';
    case 'REJECTED':
      return 'rejected';
    case 'PUBLISHED':
      return 'published';
    case 'NEW':
      return 'new';
    default:
      return 'under_review';
  }
}

async function updateSubmissionWorkflowStatus(req, res) {
  try {
    const { id } = req.params || {};
    if (!id || !/^[a-fA-F0-9]{24}$/.test(id)) {
      return res.status(400).json({ ok: false, message: 'Invalid submission id' });
    }

    const loaded = await loadSharedSubmissionById(id);
    if (!loaded) return res.status(404).json({ ok: false, message: 'Submission not found' });

    if (loaded.kind === 'youth_pulse') {
      const submission = loaded.submission;
      const nextStatus = mapYouthStatusFromSharedInput(req);
      if (!nextStatus) {
        return res.status(400).json({ ok: false, message: 'Invalid workflow status' });
      }

      submission.status = nextStatus;
      submission.reviewedBy = (req.admin && (req.admin.email || req.admin.id)) || 'system';
      if (nextStatus === 'approved') {
        submission.approvedBy = submission.reviewedBy;
        submission.rejectionReason = null;
      }
      if (nextStatus === 'rejected') {
        const reason = String(req.body?.rejectReason || req.body?.rejectionReason || req.body?.reason || '').trim();
        if (!reason) {
          return res.status(400).json({ ok: false, message: 'rejectionReason is required when rejecting' });
        }
        submission.rejectionReason = reason;
      }
      if (nextStatus === 'published' && !submission.linkedArticleId) {
        return res.status(409).json({ ok: false, message: 'Publish handoff required before marking submission as published' });
      }

      await submission.save();
      return res.json({ ok: true, success: true, submission: toYouthPulseAdminDto(submission.toObject ? submission.toObject() : submission) });
    }

    const rawStatus = req.body?.status || req.body?.workflowStatus || req.body?.nextStatus;
    if (['trash', 'deleted'].includes(String(rawStatus).trim().toLowerCase())) {
      return res.status(400).json({ ok: false, message: 'Use the dedicated trash action to remove a submission.' });
    }
    const workflowStatus = normalizeWorkflowStatus(rawStatus, null);
    if (!workflowStatus || !WORKFLOW_STATUSES.includes(workflowStatus)) {
      return res.status(400).json({ ok: false, message: 'Invalid workflow status' });
    }

    if (workflowStatus === 'PUBLISHED') return communityHandoff.publisherRequired(res);
    if (workflowStatus === 'APPROVED') return approveCommunitySubmission(req, res);
    const submission = loaded.submission;

    submission.status = workflowStatus;
    if (workflowStatus !== 'REJECTED') {
      submission.rejectReason = undefined;
    } else if (req.body?.rejectReason || req.body?.reason) {
      submission.rejectReason = String(req.body.rejectReason || req.body.reason).trim();
    }

    try {
      if ('decisionBy' in submission) submission.decisionBy = (req.admin && (req.admin.email || req.admin.id)) || 'system';
      if ('decisionAt' in submission) submission.decisionAt = new Date();
      if ('updatedAt' in submission) submission.updatedAt = new Date();
    } catch (_) {}

    await submission.save();
    return res.json({ ok: true, success: true, submission });
  } catch (e) {
    console.error('[ADMIN_COMMUNITY_REPORTER][status-update] error', e?.message || e);
    return res.status(500).json({ ok: false, message: 'Failed to update submission status' });
  }
}

async function createSubmissionPublishHandoff(req, res) {
  try {
    const { id } = req.params || {};
    if (!id || !/^[a-fA-F0-9]{24}$/.test(id)) {
      return res.status(400).json({ ok: false, message: 'Invalid submission id' });
    }

    const loaded = await loadSharedSubmissionById(id);
    if (!loaded) return res.status(404).json({ ok: false, message: 'Submission not found' });

    if (loaded.kind === 'youth_pulse') {
      const submission = loaded.submission;
      const currentStatus = normalizeYouthPulseStatus(submission.status, 'new');
      if (!['approved', 'draft_created', 'published'].includes(currentStatus)) {
        return res.status(409).json({ ok: false, message: 'Submission must be approved before publish handoff' });
      }

      const { submission: draftedSubmission, article } = await createYouthPulseDraft(submission, {
        admin: (req.admin && (req.admin.email || req.admin.id)) || 'system',
        req,
      });

      return res.json({
        ok: true,
        success: true,
        handoff: 'draft_created',
        articleId: article && article._id ? String(article._id) : null,
        submissionId: String(draftedSubmission._id),
        submissionStatus: draftedSubmission.status,
        sourceType: 'youth_pulse',
        desk: 'youth-pulse',
      });
    }

    const { submission, article, created } = await communityHandoff.createDraftArticleFromSubmission(id, { req, requireApproved: true });

    return res.json({
      ok: true,
      success: true,
      handoff: created ? 'draft_created' : 'existing_article',
      created,
      articleId: String(article._id),
      submissionId: String(submission._id),
      submissionStatus: submission.status,
      sourceType: 'community_reporter',
      desk: getSubmissionDeskMetadata(submission).desk || null,
    });
  } catch (e) {
    return communityHandoff.handoffError(res, e);
  }
}

// Placeholder admin community-reporter routes to ensure server boots.
// Keep responses minimal; real implementations can extend these.
router.get('/submissions', requireQueueAccess, (req, res) => listAdminSubmissions(req, res));
router.patch('/submissions/:id/status', requireQueueAccess, updateSubmissionWorkflowStatus);
router.post('/submissions/:id/publish-handoff', requireQueueAccess, createSubmissionPublishHandoff);

async function loadYouthPulseQueueSubmission(id) {
  return getYouthPulseSubmissionById(id);
}

async function listYouthPulseQueue(req, res) {
  try {
    const page = Math.max(parseInt(req.query.page || '1', 10), 1);
    const limitRaw = Math.max(parseInt(req.query.limit || '20', 10), 1);
    const limit = Math.min(limitRaw, 100);
    const skip = (page - 1) * limit;
    const filter = { sourceType: 'youth_pulse' };
    const status = normalizeYouthPulseStatus(req.query.status, null);
    const track = String(req.query.track || '').trim();

    if (status) filter.status = status;
    if (track) filter.track = track;

    const [items, total] = await Promise.all([
      YouthPulseSubmission.find(filter).sort({ createdAt: -1 }).skip(skip).limit(limit).lean(),
      YouthPulseSubmission.countDocuments(filter),
    ]);

    return res.json({
      success: true,
      submissions: items.map((item) => toYouthPulseAdminDto(item)),
      total,
      page,
      limit,
    });
  } catch (err) {
    console.error('[ADMIN_COMMUNITY_REPORTER][youth-pulse-list] error', err?.message || err);
    return res.status(500).json({ ok: false, message: 'Failed to load Youth Pulse queue' });
  }
}

async function updateYouthPulseQueueStatus(req, res) {
  try {
    const submission = await loadYouthPulseQueueSubmission(req.params.id);
    if (!submission) return res.status(404).json({ ok: false, message: 'Youth Pulse submission not found' });

    const nextStatus = normalizeYouthPulseStatus(req.body?.status, null);
    if (!nextStatus) return res.status(400).json({ ok: false, message: 'Invalid Youth Pulse status' });

    submission.status = nextStatus;
    if (nextStatus === 'approved') {
      submission.approvedBy = (req.admin && (req.admin.email || req.admin.id)) || 'admin';
      submission.rejectionReason = null;
    }
    if (nextStatus === 'rejected') {
      const reason = String(req.body?.rejectionReason || req.body?.reason || '').trim();
      if (!reason) return res.status(400).json({ ok: false, message: 'rejectionReason is required' });
      submission.rejectionReason = reason;
    }
    submission.reviewedBy = (req.admin && (req.admin.email || req.admin.id)) || 'admin';
    await submission.save();

    return res.json({ ok: true, success: true, submission: toYouthPulseAdminDto(submission.toObject ? submission.toObject() : submission) });
  } catch (err) {
    console.error('[ADMIN_COMMUNITY_REPORTER][youth-pulse-status] error', err?.message || err);
    return res.status(500).json({ ok: false, message: 'Failed to update Youth Pulse submission' });
  }
}

async function createYouthPulseQueueDraft(req, res) {
  try {
    const submission = await loadYouthPulseQueueSubmission(req.params.id);
    if (!submission) return res.status(404).json({ ok: false, message: 'Youth Pulse submission not found' });

    const { submission: draftedSubmission, article } = await createYouthPulseDraft(submission, {
      admin: (req.admin && (req.admin.email || req.admin.id)) || 'admin',
      req,
    });

    return res.json({
      ok: true,
      success: true,
      handoff: 'draft_created',
      submission: toYouthPulseAdminDto(draftedSubmission.toObject ? draftedSubmission.toObject() : draftedSubmission),
      articleId: article && article._id ? String(article._id) : null,
    });
  } catch (err) {
    console.error('[ADMIN_COMMUNITY_REPORTER][youth-pulse-draft] error', err?.message || err);
    return res.status(err?.statusCode || 500).json({ ok: false, message: err?.message || 'Failed to create Youth Pulse draft' });
  }
}

router.get('/youth-pulse', requireQueueAccess, listYouthPulseQueue);
router.get('/youth-pulse/submissions', requireQueueAccess, listYouthPulseQueue);
router.get('/youth-pulse/submissions/:id', requireQueueAccess, async (req, res) => {
  try {
    const submission = await loadYouthPulseQueueSubmission(req.params.id);
    if (!submission) return res.status(404).json({ ok: false, message: 'Youth Pulse submission not found' });
    return res.json({ ok: true, success: true, submission: toYouthPulseAdminDto(submission.toObject ? submission.toObject() : submission) });
  } catch (err) {
    console.error('[ADMIN_COMMUNITY_REPORTER][youth-pulse-detail] error', err?.message || err);
    return res.status(500).json({ ok: false, message: 'Failed to load Youth Pulse submission' });
  }
});
router.patch('/youth-pulse/submissions/:id/status', requireQueueAccess, updateYouthPulseQueueStatus);
router.post('/youth-pulse/submissions/:id/approve', requireQueueAccess, async (req, res) => {
  req.body = { ...(req.body || {}), status: 'approved' };
  return updateYouthPulseQueueStatus(req, res);
});
router.post('/youth-pulse/submissions/:id/reject', requireQueueAccess, async (req, res) => {
  req.body = { ...(req.body || {}), status: 'rejected' };
  return updateYouthPulseQueueStatus(req, res);
});
router.post('/youth-pulse/submissions/:id/create-draft', requireQueueAccess, createYouthPulseQueueDraft);
router.post('/youth-pulse/submissions/:id/publish-handoff', requireQueueAccess, createYouthPulseQueueDraft);

// GET /admin/community/journalist-applications
router.get('/journalist-applications', requireQueueAccess, async (req, res) => {
  try {
    const { status = 'pending' } = req.query || {};
    const page = Math.max(parseInt(req.query.page || '1', 10), 1);
    const limitRaw = Math.max(parseInt(req.query.limit || '20', 10), 1);
    const limit = Math.min(limitRaw, 100);
    const skip = (page - 1) * limit;

    const filter = { reporterType: 'journalist' };
    if (status) filter.verificationLevel = status;

    const [items, total] = await Promise.all([
      ReporterContact.find(filter).sort({ verifiedAt: -1, createdAt: -1 }).skip(skip).limit(limit).lean(),
      ReporterContact.countDocuments(filter),
    ]);

    const enriched = await Promise.all(items.map(async (c) => {
      let storiesCount = 0;
      try { storiesCount = await CommunitySubmission.countDocuments({ reporterId: c._id }); } catch (_) {}
      return {
        _id: c._id,
        id: c._id.toString(),
        name: c.fullName || null,
        email: c.email || null,
        phone: c.phoneFull || null,
        city: c.cityTownVillage || null,
        state: c.stateName || null,
        country: c.country || null,
        reporterType: c.reporterType,
        verificationLevel: c.verificationLevel,
        status: c.status,
        languages: c.languages || [],
        organisationName: c.organisationName || null,
        organisationType: c.organisationType || null,
        positionTitle: c.positionTitle || null,
        beatsProfessional: c.beatsProfessional || [],
        yearsExperience: c.yearsExperience || null,
        ethicsStrikes: c.ethicsStrikes || 0,
        journalistCharterAccepted: c.journalistCharterAccepted || false,
        charterAcceptedAt: c.charterAcceptedAt || null,
        storiesCount,
        verifiedBy: c.verifiedBy || null,
        verifiedAt: c.verifiedAt || null,
        createdAt: c.createdAt,
        updatedAt: c.updatedAt,
      };
    }));

    return res.json({ ok: true, items: enriched, page, limit, total });
  } catch (e) {
    console.error('[ADMIN_COMMUNITY_REPORTER][journalist-applications] error', e?.message || e);
    return res.status(500).json({ ok: false, message: 'Failed to load journalist applications' });
  }
});

// POST /admin/community/journalist-applications/:id/verify
router.post('/journalist-applications/:id/verify', requireQueueManagement, async (req, res) => {
  try {
    const { id } = req.params || {};
    const { contact, kind, identifier } = await findReporterContactByIdentifier(id);
    if (kind !== 'objectId' && kind !== 'email') {
      return res.status(400).json({ ok: false, message: 'Invalid reporter id' });
    }
    if (!contact) return res.status(404).json({ ok: false, message: 'Reporter contact not found' });
    // Verification is not an implicit reactivation of a suspended account.
    const verified = await ReporterContact.findOneAndUpdate({ _id: contact._id }, {
      $set: { reporterType: 'journalist', verificationLevel: 'verified', verifiedAt: new Date(),
        verifiedBy: req.admin?.id || req.admin?._id || null },
    }, { new: true });
    if (!verified) return res.status(404).json({ ok: false, message: 'Reporter contact not found' });
    return res.json({ ok: true, contact: verified, lookup: { kind, identifier } });
  } catch (e) {
    console.error('[ADMIN_COMMUNITY_REPORTER][verify] error', e?.message || e);
    return res.status(500).json({ ok: false, message: 'Failed to verify journalist' });
  }
});

// POST /admin/community/journalist-applications/:id/reject
router.post('/journalist-applications/:id/reject', requireQueueManagement, async (req, res) => {
  try {
    const { id } = req.params || {};
    const { reason } = req.body || {};
    const { contact, kind, identifier } = await findReporterContactByIdentifier(id);
    if (kind !== 'objectId' && kind !== 'email') {
      return res.status(400).json({ ok: false, message: 'Invalid reporter id' });
    }
    if (!contact) return res.status(404).json({ ok: false, message: 'Reporter contact not found' });
    const updated = await ReporterContact.findOneAndUpdate({ _id: contact._id }, {
      $set: { reporterType: 'journalist', verificationLevel: 'revoked' },
      ...(reason ? { $push: { behaviourNotes: { note: String(reason), createdBy: req.admin?.email || req.admin?.id || 'system' } } } : {}),
    }, { new: true });
    if (!updated) return res.status(404).json({ ok: false, message: 'Reporter contact not found' });
    return res.json({ ok: true, lookup: { kind, identifier } });
  } catch (e) {
    console.error('[ADMIN_COMMUNITY_REPORTER][reject] error', e?.message || e);
    return res.status(500).json({ ok: false, message: 'Failed to reject journalist' });
  }
});

// NEW: POST /admin/community/reporters/:id/status
router.post('/reporters/:id/status', requireQueueManagement, async (req, res) => {
  try {
    const { id } = req.params || {};
    const { status, verificationLevel, addStrike, note } = req.body || {};
    const { contact, kind, identifier } = await findReporterContactByIdentifier(id);
    if (kind !== 'objectId' && kind !== 'email') {
      return res.status(400).json({ ok: false, message: 'Invalid reporter id' });
    }
    if (!contact) return res.status(404).json({ ok: false, message: 'Reporter contact not found' });
    const update = {};
    const allowedStatus = ['active','watchlist','suspended','banned'];
    if (status) {
      if (!allowedStatus.includes(status)) return res.status(400).json({ ok: false, message: 'Invalid status' });
      update.$set = { status };
    }
    const allowedVerif = ['community_default','pending','verified','limited','revoked'];
    if (verificationLevel) {
      if (!allowedVerif.includes(verificationLevel)) return res.status(400).json({ ok: false, message: 'Invalid verificationLevel' });
      update.$set = { ...update.$set, verificationLevel };
    }
    if (addStrike === true) {
      update.$inc = { ethicsStrikes: 1 };
    }
    if (note) {
      update.$push = { behaviourNotes: { note: String(note), createdBy: (req.admin && (req.admin.email || req.admin.id)) || 'system' } };
    }
    const updated = status ? await updateReporterStanding(contact._id, update, `standing_${status}`)
      : await ReporterContact.findOneAndUpdate({ _id: contact._id }, update, { new: true });
    if (!updated) return res.status(404).json({ ok: false, message: 'Reporter contact not found' });
    return res.json({ ok: true, contact: updated, lookup: { kind, identifier } });
  } catch (e) {
    console.error('[ADMIN_COMMUNITY_REPORTER][status] error', e?.message || e);
    return res.status(500).json({ ok: false, message: 'Failed to update reporter status' });
  }
});

module.exports = router;

// Detail view alias: GET /api/admin/community-reporter/submissions/:id
// Reuse the same response shape as legacy admin route
router.get('/submissions/:id', requireQueueAccess, async (req, res) => {
  try {
    const { id } = req.params || {};
    if (!id) {
      return res.status(400).json({ success: false, message: 'Missing submission id' });
    }
    const isObjectIdLike = /^[a-fA-F0-9]{24}$/.test(id);
    if (!isObjectIdLike) {
      return res.status(400).json({ success: false, message: 'Invalid submission id format' });
    }
    const submission = await CommunitySubmission.findById(id, '+reporterDocumentId').lean();
    if (!submission) {
      return res.status(404).json({ success: false, message: 'Submission not found' });
    }
    return res.json({ success: true, submission: { ...submission, deskMeta: getSubmissionDeskMetadata(submission) } });
  } catch (err) {
    console.error('[ADMIN_COMMUNITY_REPORTER][submission-detail] error', err?.message || err);
    return res.status(500).json({ success: false, message: 'Failed to load submission' });
  }
});

// An editorial decision never authorizes removal. Refuse the old override
// before loading the story; only the dedicated trash/permanent routes remove it.
function refuseDecisionHardDelete(req, res, next) {
  const flags = [req.query?.hard, req.query?.hardDelete, req.body?.hard, req.body?.hardDelete];
  if (flags.some(flag => flag === true || flag === 1 || flag === '1' || flag === 'true')) {
    return res.status(400).json({ ok: false, success: false, code: 'HARD_DELETE_NOT_SUPPORTED', message: 'Use the dedicated permanent-delete action after moving the story to Deleted.' });
  }
  return next();
}

// POST /api/admin/community-reporter/submissions/:id/decision
// Accepts body { decision: 'approve'|'reject', rejectReason?, status? } and maps to internal status
router.post('/submissions/:id/decision', requireQueueAccess, refuseDecisionHardDelete, async (req, res) => {
  try {
    const { id } = req.params || {};
    if (!id) {
      return res.status(400).json({ ok: false, success: false, status: 400, message: 'Missing submission id' });
    }
    const isObjectIdLike = /^[a-fA-F0-9]{24}$/.test(id);
    if (!isObjectIdLike) {
      return res.status(400).json({ ok: false, success: false, status: 400, message: 'Invalid submission id format' });
    }
    const decision = String(req.body?.decision || req.body?.status || req.body?.action || '').trim().toLowerCase();
    if (['approve', 'approved', 'ok'].includes(decision)) return approveCommunitySubmission(req, res);
    if (['publish', 'published'].includes(decision)) return communityHandoff.publisherRequired(res);
    if (!['reject', 'rejected', 'deny', 'denied'].includes(decision)) {
      return res.status(400).json({ ok: false, success: false, status: 400, message: 'Invalid decision. Use the dedicated trash action to remove a submission.' });
    }
    let submission;
    try {
      submission = await CommunitySubmission.findById(id);
    } catch (findErr) {
      console.error('[ADMIN_COMMUNITY][decision][find-error]', findErr?.message || findErr);
      return res.status(500).json({ ok: false, success: false, status: 500, message: 'Failed to load submission for decision', error: findErr?.message || String(findErr) });
    }
    if (!submission) {
      return res.status(404).json({ ok: false, success: false, status: 404, message: 'Submission not found' });
    }

    const prevStatus = submission.status;

    submission.status = 'REJECTED';
    submission.rejectReason = req.body?.rejectReason || req.body?.reason || 'Not specified';

    // Audit metadata if fields exist
    try {
      if ('decisionBy' in submission) {
        submission.decisionBy = (req.admin && (req.admin.email || req.admin.id)) || 'system';
      }
      if ('decisionAt' in submission) {
        submission.decisionAt = new Date();
      }
      if ('updatedAt' in submission) {
        submission.updatedAt = new Date();
      }
    } catch (_) {}

    try {
      console.log('[ADMIN_COMMUNITY][decision][pre-save]', { status: submission.status });
      if (typeof submission.save === 'function') {
        await submission.save();
      }
      console.log('[ADMIN_COMMUNITY][decision][post-save]', { id: submission._id.toString(), status: submission.status, linkedArticleId: submission.linkedArticleId?.toString?.() });

      // Contributor network stats sync (best-effort)
      try {
        const {
          resolveAndAttachForSubmission,
          updateReporterProfileStatsForStatusChange,
        } = require('../services/reporterIdentityResolution.service');
        const link = await resolveAndAttachForSubmission(submission, { req });
        const profileId = submission.reporterProfileId || link?.profileId;
        if (profileId) {
          await updateReporterProfileStatsForStatusChange({ profileId, fromStatus: prevStatus, toStatus: submission.status });
        }
      } catch (_) {}
    } catch (saveErr) {
      console.error('[community decision][save-error]', saveErr?.message || saveErr);
      // Fallback for legacy docs failing validation: perform direct update without full validation
      try {
        const setObj = { status: 'REJECTED', rejectReason: submission.rejectReason };
        if ('decisionBy' in submission) setObj.decisionBy = (req.admin && (req.admin.email || req.admin.id)) || 'system';
        if ('decisionAt' in submission) setObj.decisionAt = new Date();
        if ('updatedAt' in submission) setObj.updatedAt = new Date();
        const upd = await CommunitySubmission.updateOne({ _id: submission._id }, { $set: setObj });
        console.log('[community decision][fallback-update]', upd);

        // Contributor network stats sync (best-effort)
        try {
          const {
            resolveAndAttachForSubmission,
            updateReporterProfileStatsForStatusChange,
          } = require('../services/reporterIdentityResolution.service');
          const link = await resolveAndAttachForSubmission(submission, { req });
          const profileId = submission.reporterProfileId || link?.profileId;
          if (profileId) {
            await updateReporterProfileStatsForStatusChange({ profileId, fromStatus: prevStatus, toStatus: setObj.status });
          }
        } catch (_) {}

        const fresh = await CommunitySubmission.findById(submission._id).lean();
        return res.json({ ok: true, success: true, submission: fresh, articleId: submission.linkedArticleId || null });
      } catch (updErr) {
        console.error('[community decision][fallback-update-error]', updErr?.message || updErr);
        return res.status(500).json({ ok: false, success: false, status: 500, message: 'Failed to apply decision', error: updErr?.message || String(updErr) });
      }
    }

    return res.json({ ok: true, success: true, submission, articleId: submission.linkedArticleId || null });
  } catch (err) {
    console.error('[community decision][unhandled]', err?.message || err);
    return res.status(500).json({ ok: false, success: false, status: 500, message: 'Failed to apply decision', error: err?.message || String(err) });
  }
});

// Explicit action endpoints used by some admin UI builds
router.post('/submissions/:id/approve', requireQueueAccess, refuseDecisionHardDelete, approveCommunitySubmission);

router.post('/submissions/:id/reject', requireQueueAccess, refuseDecisionHardDelete, async (req, res) => {
  try {
    const { id } = req.params || {};
    const rejectReason = (req.body && (req.body.rejectReason || req.body.reason)) || 'Not specified';
    if (!id || !/^[a-fA-F0-9]{24}$/.test(id)) {
      return res.status(400).json({ ok: false, message: 'Invalid submission id' });
    }
    const submission = await CommunitySubmission.findById(id);
    if (!submission) return res.status(404).json({ ok: false, message: 'Submission not found' });
    const prevStatus = submission.status;
    submission.status = 'REJECTED';
    submission.rejectReason = rejectReason;
    try {
      if ('decisionBy' in submission) submission.decisionBy = (req.admin && (req.admin.email || req.admin.id)) || 'system';
      if ('decisionAt' in submission) submission.decisionAt = new Date();
      if ('updatedAt' in submission) submission.updatedAt = new Date();
    } catch (_) {}
    try {
      await submission.save();

      // Contributor network stats sync (best-effort)
      try {
        const {
          resolveAndAttachForSubmission,
          updateReporterProfileStatsForStatusChange,
        } = require('../services/reporterIdentityResolution.service');
        const link = await resolveAndAttachForSubmission(submission, { req });
        const profileId = submission.reporterProfileId || link?.profileId;
        if (profileId) {
          await updateReporterProfileStatsForStatusChange({ profileId, fromStatus: prevStatus, toStatus: 'REJECTED' });
        }
      } catch (_) {}

      // Safety: ethics strike on reject when reporterId present
      try {
        const reason = rejectReason || submission.rejectReason || 'rejected';
        if (submission.reporterId) {
          await addStrikeForReporter(submission.reporterId.toString(), reason);
        }
      } catch (sErr) { console.warn('[ADMIN_COMMUNITY][reject][strike-failed]', sErr?.message || sErr); }
      return res.json({ ok: true, success: true, submission });
    } catch (e) {
      // Fallback update without validation
      try {
        const setObj = { status: 'REJECTED', rejectReason };
        if ('decisionBy' in submission) setObj.decisionBy = (req.admin && (req.admin.email || req.admin.id)) || 'system';
        if ('decisionAt' in submission) setObj.decisionAt = new Date();
        if ('updatedAt' in submission) setObj.updatedAt = new Date();
        const upd = await CommunitySubmission.updateOne({ _id: submission._id }, { $set: setObj });
        console.log('[ADMIN_COMMUNITY][reject][fallback-update]', upd);

        // Contributor network stats sync (best-effort)
        try {
          const {
            resolveAndAttachForSubmission,
            updateReporterProfileStatsForStatusChange,
          } = require('../services/reporterIdentityResolution.service');
          const link = await resolveAndAttachForSubmission(submission, { req });
          const profileId = submission.reporterProfileId || link?.profileId;
          if (profileId) {
            await updateReporterProfileStatsForStatusChange({ profileId, fromStatus: prevStatus, toStatus: 'REJECTED' });
          }
        } catch (_) {}

        // Strike on fallback path too
        try {
          const reason = rejectReason || 'rejected';
          if (submission.reporterId) {
            await addStrikeForReporter(submission.reporterId.toString(), reason);
          }
        } catch (sErr) { console.warn('[ADMIN_COMMUNITY][reject][fallback-strike-failed]', sErr?.message || sErr); }
        const fresh = await CommunitySubmission.findById(submission._id).lean();
        return res.json({ ok: true, success: true, submission: fresh });
      } catch (ue) {
        console.error('[ADMIN_COMMUNITY][reject][fallback-error]', ue?.message || ue);
        return res.status(500).json({ ok: false, success: false, message: 'Reject failed', error: ue?.message || String(ue) });
      }
    }
  } catch (e) {
    console.error('[ADMIN_COMMUNITY][reject][error]', e?.message || e);
    return res.status(500).json({ ok: false, success: false, message: 'Reject failed' });
  }
});

// Debug route to inspect raw document quickly (admin only)
router.get('/submissions/:id/debug', requireQueueAccess, async (req, res) => {
  try {
    const { id } = req.params || {};
    if (!id || !/^[a-fA-F0-9]{24}$/.test(id)) {
      return res.status(400).json({ ok: false, message: 'Invalid id' });
    }
    let doc;
    try { doc = await CommunitySubmission.findById(id).lean({ virtuals: true }); } catch (e) {
      console.error('[ADMIN_COMMUNITY][debug][find-error]', e?.message || e);
      return res.status(500).json({ ok: false, message: 'Find error', error: e?.message || String(e) });
    }
    if (!doc) return res.status(404).json({ ok: false, message: 'Not found' });
    return res.json({ ok: true, doc });
  } catch (e) {
    console.error('[ADMIN_COMMUNITY][debug][unhandled]', e?.message || e);
    return res.status(500).json({ ok: false, message: 'Unhandled', error: e?.message || String(e) });
  }
});
