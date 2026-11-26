'use strict';

const { ownedSubmissionFilter } = require('./reporterSubmissionAccess');
const ownerScope = Symbol('authenticated reporter draft scope');
const draftStatus = /^\s*draft\s*$/i;

function privateDraft(doc) {
  return doc.portalDraftPrivate === true || draftStatus.test(doc.status || '')
    || (doc.portalDraftPrivate !== false && draftStatus.test(doc.previousStatus || ''));
}

function allowOwnerDrafts(query, reporter) {
  // Only server-side owner handlers can attach this capability. The enforced
  // predicate comes from the verified session, not from a supplied query.
  query[ownerScope] = ownedSubmissionFilter(reporter);
  return query;
}

function editorialScope() {
  return { $nor: [{ portalDraftPrivate: true }, { status: draftStatus },
    { previousStatus: draftStatus, portalDraftPrivate: { $ne: false } }] };
}

// Legacy CRM rows can outlive a draft. A cached link or log is not evidence
// that the referenced submission was released to the newsroom.
function editorialReferenceStages(collection, reference, activity = false) {
  return [
    { $lookup: { from: collection, let: { sid: { $convert: { input: reference, to: 'objectId', onError: null, onNull: null } } },
      pipeline: [{ $match: { ...editorialScope(), $expr: { $eq: ['$_id', '$$sid'] } } }, { $project: { _id: 1 } }], as: '_visibleStory' } },
    { $match: activity ? { $or: [{ type: { $ne: 'story_linked' }, 'metadata.submissionId': null }, { '_visibleStory.0': { $exists: true } }] }
      : { '_visibleStory.0': { $exists: true } } },
    { $project: { _visibleStory: 0 } },
  ];
}

function installDraftScope(schema) {
  schema.pre(['count', 'countDocuments', 'distinct', 'find', 'findOne', 'findOneAndUpdate',
    'findOneAndDelete', 'findOneAndRemove', 'findOneAndReplace', 'updateOne', 'updateMany',
    'replaceOne', 'deleteOne', 'deleteMany'], function scopeSubmissions() {
    this.and([this[ownerScope] || editorialScope()]);
  });
  schema.pre('aggregate', function scopeDirectoryAndDesk() {
    this.pipeline().unshift({ $match: editorialScope() });
  });
}

module.exports = { allowOwnerDrafts, editorialReferenceStages, editorialScope, installDraftScope, privateDraft };
