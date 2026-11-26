'use strict';

function accountId(value) {
  const id = String(value || '');
  return /^[a-f0-9]{24}$/i.test(id) ? id.toLowerCase() : null;
}

// Only authenticated intake writers call this; never derive an account from form data.
function authenticatedOwnerFields(reporter) {
  const id = accountId(reporter?.reporterId);
  if (!id) throw new Error('Verified submitting account is required');
  return { submittedByAccountId: id, reporterAccountId: id };
}

function ownedSubmissionFilter(reporter) {
  const id = accountId(reporter?.reporterId);
  if (!id) return { _id: null };
  // Historical reporterAccountId can be email-backfilled. Require the independent
  // write-once submission witness; reporterId is mutable directory stewardship.
  return { submittedByAccountId: id, reporterAccountId: id, isDeleted: { $ne: true } };
}

function text(value) { return typeof value === 'string' ? value : null; }
function reporterStoryFields(doc) {
  const location = doc.location || doc.locationDetail;
  return {
    id: String(doc._id),
    headline: text(doc.headline) || '',
    story: text(doc.body) || '',
    category: text(doc.category),
    originalLanguage: ['en', 'hi', 'gu'].includes(doc.originalLanguage) ? doc.originalLanguage : null,
    desk: text(doc.desk),
    track: text(doc.track),
    attachments: (Array.isArray(doc.attachments) ? doc.attachments : [])
      .filter(a => a && typeof a.url === 'string')
      .map(a => ({ url: a.url, name: text(a.name), mimeType: text(a.mimeType),
        size: Number.isFinite(a.size) ? a.size : null, kind: text(a.kind) })),
    location: location ? { city: text(location.city), state: text(location.state), country: text(location.country) } : null,
    reporterFeedback: accountId(doc.reporterFeedbackBy) && doc.reporterFeedbackAt ? text(doc.reporterFeedback) : null,
    createdAt: doc.createdAt || null,
    updatedAt: doc.updatedAt || null,
  };
}

function reporterReceipt(doc) {
  return { id: String(doc._id), status: text(doc.status), headline: text(doc.headline),
    category: text(doc.category), desk: text(doc.desk), track: text(doc.track),
    submissionType: text(doc.submissionType), createdAt: doc.createdAt || null };
}

module.exports = { authenticatedOwnerFields, ownedSubmissionFilter, reporterStoryFields, reporterReceipt };
