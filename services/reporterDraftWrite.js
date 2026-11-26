'use strict';

const crypto = require('node:crypto');
const { authenticatedOwnerFields } = require('./reporterSubmissionAccess');

function invalid(message) {
  return Object.assign(new Error(message), { status: 400, code: 'VALIDATION_FAILED' });
}

function validateInput(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw invalid('A story object is required.');
  if ('action' in input && !(typeof input.action === 'string' && /^(draft|submit|submitted)$/i.test(input.action.trim()))) {
    throw invalid('Use draft or submit for the story action.');
  }
  for (const [field, max] of [['headline', 200], ['story', 50000], ['body', 50000]]) {
    if (field in input && (typeof input[field] !== 'string' || input[field].trim().length > max)) {
      throw invalid(`${field} must be text of at most ${max} characters.`);
    }
  }
  if ('body' in input && 'story' in input && input.body.trim() !== input.story.trim()) throw invalid('Conflicting story text.');
  if ('category' in input && typeof input.category !== 'string') throw invalid('Category must be text.');
  if ('generalEthicsAccepted' in input && typeof input.generalEthicsAccepted !== 'boolean') throw invalid('The ethics declaration must be a boolean.');
}

function validateContent(status, headline, story, consent) {
  if (status === 'DRAFT') {
    if (!headline && !story) throw invalid('Draft must contain a headline or story.');
    return;
  }
  if (!headline || !story) throw invalid('Headline and story are required before submission.');
  if (status === 'SUBMITTED' && consent !== true) throw invalid('Affirm the ethics declaration before submission.');
}

function ordered(value, depth = 0) {
  if (depth > 32) throw invalid('Draft fields are nested too deeply.');
  if (Array.isArray(value)) return value.map(v => ordered(v, depth + 1));
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(Object.keys(value).sort().map(k => [k, ordered(value[k], depth + 1)]));
  }
  return value;
}

function draftIdentity(reporter, key, input) {
  if (typeof key !== 'string' || !/^[a-f\d]{8}-[a-f\d]{4}-[1-8][a-f\d]{3}-[89ab][a-f\d]{3}-[a-f\d]{12}$/i.test(key)) {
    throw invalid('A stable UUID Idempotency-Key is required to create a draft.');
  }
  const owner = authenticatedOwnerFields(reporter).submittedByAccountId;
  const hash = v => crypto.createHash('sha256').update(v).digest('hex');
  // The existing _id uniqueness constraint serializes first writes, including
  // when autoIndex is disabled. A separate full proof prevents collision adoption.
  const address = hash(`reporter-draft-v1\0${owner}\0${key.toLowerCase()}`);
  return { _id: address.slice(0, 24), draftCreateProof: hash(`${address}\0${JSON.stringify(ordered(input))}`) };
}

function validationResponse(res, error) {
  if (error.code === 'VALIDATION_FAILED' || ['ValidationError','CastError'].includes(error.name)) {
    res.status(400).json({ ok: false, code: 'VALIDATION_FAILED',
      message: error.code === 'VALIDATION_FAILED' ? error.message : 'One or more story fields are invalid.' });
    return true;
  }
  if (['VersionError','DocumentNotFoundError'].includes(error.name)) {
    res.status(409).json({ ok: false, code: 'SUBMISSION_CHANGED', message: 'The story changed. Reload it before saving.' });
    return true;
  }
  return false;
}

module.exports = { validateInput, validateContent, draftIdentity, validationResponse };
