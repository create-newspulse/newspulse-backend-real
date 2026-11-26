const test = require('node:test');
const assert = require('node:assert');
const request = require('supertest');
const mongoose = require('mongoose');
const axios = require('axios');

process.env.NODE_ENV = 'test';
test.mock.method(require('dotenv'), 'config', () => ({ parsed: {} }));
process.env.NEWSPULSE_ENABLE_TOGGLE_QUERY_IN_TESTS = '1';
process.env.JWT_SECRET = require('node:crypto').randomBytes(32).toString('hex');
process.env.EMAIL_MODE = 'stub';
process.env.REPORTER_OTP_RESEND_COOLDOWN_MS = '0';

const FounderFeatureToggles = require('../models/FounderFeatureToggles');
const FeatureToggles = require('../models/FeatureToggles');
const CommunityFeatureSettings = require('../models/CommunityFeatureSettings');
const CommunitySettings = require('../models/CommunitySettings');
const SystemSettings = require('../models/SystemSettings');
const ReporterContact = require('../models/ReporterContact');
const ReporterSession = require('../models/ReporterSession');
const CommunitySubmission = require('../models/CommunitySubmission');
const News = require('../models/News');
const Article = require('../models/Article');
const YouthPulseSubmission = require('../models/YouthPulseSubmission');
const OtpToken = require('../models/OtpToken');
const reporterPortalRouter = require('../routes/reporterPortal');

let founderDoc;
let legacyFeatureDoc;
let communityFeatureDoc;
let communitySettingsDoc;
let systemSettingsDoc;
let reporterDoc;
let reporterSessionStore;
let otpStore;
let submissionStore;
let newsStore;
let copyStore;
let submissionSeq;

function makeLeanResult(value) {
  return {
    lean: async () => value,
  };
}

function clone(value) {
  if (value === null || value === undefined) return value;
  return JSON.parse(JSON.stringify(value));
}

function normalizeEmail(value) {
  return String(value || '').trim().toLowerCase();
}

function buildReporterDoc(data) {
  return {
    ...clone(data),
    save: async function save() {
      const next = clone(this);
      delete next.save;
      reporterDoc = next;
      return this;
    },
  };
}

function buildReporterSessionDoc(data) {
  return {
    ...clone(data),
    save: async function save() {
      const next = clone(this);
      delete next.save;
      const index = reporterSessionStore.findIndex((item) => item.tokenHash === next.tokenHash);
      if (index >= 0) reporterSessionStore[index] = next;
      return this;
    },
  };
}

function buildSubmissionDoc(data) {
  return {
    ...clone(data),
    increment() { this.__v = (this.__v || 0) + 1; },
    save: async function save() {
      const next = clone(this);
      delete next.save;
      delete next.$where;
      const index = submissionStore.findIndex((item) => String(item._id) === String(next._id));
      if (index >= 0) {
        submissionStore[index] = next;
      }
      return this;
    },
  };
}

function getPathValue(doc, path) {
  return String(path || '').split('.').reduce((value, part) => (value == null ? undefined : value[part]), doc);
}

function matchesFilter(doc, filter) {
  if (!filter) return true;

  return Object.entries(filter).every(([key, expected]) => {
    if (key === '$expr') {
      assert.deepStrictEqual(expected, { $gt: ['$expiresAt', '$$NOW'] });
      return new Date(doc.expiresAt).getTime() > Date.now();
    }
    if (key === '$or') {
      return Array.isArray(expected) && expected.some((entry) => matchesFilter(doc, entry));
    }
    if (key === '$and') {
      return Array.isArray(expected) && expected.every((entry) => matchesFilter(doc, entry));
    }

    const actual = getPathValue(doc, key);

    if (expected instanceof RegExp) {
      return expected.test(String(actual || ''));
    }

    if (expected && typeof expected === 'object' && !Array.isArray(expected)) {
      if (Object.prototype.hasOwnProperty.call(expected, '$ne')) {
        return actual !== expected.$ne;
      }
      if (Object.prototype.hasOwnProperty.call(expected, '$exists')) {
        return expected.$exists ? actual !== undefined : actual === undefined;
      }
      if (Object.prototype.hasOwnProperty.call(expected, '$lte')) {
        return actual !== undefined && new Date(actual).getTime() <= new Date(expected.$lte).getTime();
      }
      if (Object.prototype.hasOwnProperty.call(expected, '$lt')) {
        return actual !== undefined && new Date(actual).getTime() < new Date(expected.$lt).getTime();
      }
      if (Object.prototype.hasOwnProperty.call(expected, '$gte')) {
        return actual !== undefined && new Date(actual).getTime() >= new Date(expected.$gte).getTime();
      }
      if (Object.prototype.hasOwnProperty.call(expected, '$gt')) {
        return actual !== undefined && new Date(actual).getTime() > new Date(expected.$gt).getTime();
      }
      if (Object.prototype.hasOwnProperty.call(expected, '$in')) {
        return Array.isArray(expected.$in) && expected.$in.some((value) =>
          value instanceof RegExp ? value.test(String(actual || '')) : String(actual || '') === String(value || ''));
      }
    }

    return String(actual || '') === String(expected || '');
  });
}

function makeQuery(value) {
  const state = {
    value: Array.isArray(value) ? value.map((item) => clone(item)) : clone(value),
    skip: 0,
    limit: null,
  };

  return {
    sort(sortSpec) {
      if (!Array.isArray(state.value)) return this;
      const [[field, direction]] = Object.entries(sortSpec || { createdAt: -1 });
      state.value.sort((left, right) => {
        const leftVal = left && left[field] ? new Date(left[field]).getTime() : 0;
        const rightVal = right && right[field] ? new Date(right[field]).getTime() : 0;
        return direction < 0 ? rightVal - leftVal : leftVal - rightVal;
      });
      return this;
    },
    skip(amount) {
      state.skip = amount;
      return this;
    },
    limit(amount) {
      state.limit = amount;
      return this;
    },
    lean: async function lean() {
      if (!Array.isArray(state.value)) return clone(state.value);
      const slice = state.value.slice(state.skip, state.limit == null ? undefined : state.skip + state.limit);
      return slice.map((item) => clone(item));
    },
    then(resolve, reject) {
      try {
        if (!Array.isArray(state.value)) {
          return Promise.resolve(state.value ? buildSubmissionDoc(state.value) : null).then(resolve, reject);
        }
        const slice = state.value.slice(state.skip, state.limit == null ? undefined : state.skip + state.limit);
        return Promise.resolve(slice.map((item) => buildSubmissionDoc(item))).then(resolve, reject);
      } catch (error) {
        return Promise.reject(error).then(resolve, reject);
      }
    },
  };
}

FounderFeatureToggles.findOne = () => makeLeanResult(founderDoc);
FounderFeatureToggles.findOneAndUpdate = async (_filter, update) => {
  const patch = {
    ...(update && update.$setOnInsert ? update.$setOnInsert : {}),
    ...(update && update.$set ? update.$set : {}),
  };
  founderDoc = {
    key: 'community_feature_toggles',
    communityReporterClosed: false,
    reporterPortalClosed: false,
    updatedAt: new Date('2026-04-05T10:00:00.000Z'),
    ...founderDoc,
    ...patch,
  };
  return founderDoc;
};
FeatureToggles.findOne = () => makeLeanResult(legacyFeatureDoc);
CommunityFeatureSettings.findOne = () => makeLeanResult(communityFeatureDoc);
CommunitySettings.findOne = () => makeLeanResult(communitySettingsDoc);
SystemSettings.findOne = () => makeLeanResult(systemSettingsDoc);

ReporterContact.findOne = async (filter) => {
  if (!reporterDoc) return null;
  const email = normalizeEmail(reporterDoc.email || reporterDoc.emailLower);
  const candidates = [];
  if (filter && Array.isArray(filter.$or)) {
    filter.$or.forEach((entry) => {
      if (entry.email) candidates.push(normalizeEmail(entry.email));
      if (entry.emailLower) candidates.push(normalizeEmail(entry.emailLower));
    });
  }
  if (candidates.length && !candidates.includes(email)) return null;
  return buildReporterDoc(reporterDoc);
};

ReporterContact.findById = async (id) => {
  if (!reporterDoc || String(reporterDoc._id) !== String(id)) return null;
  return buildReporterDoc(reporterDoc);
};

ReporterContact.find = (filter) => ({
  limit: async () => reporterDoc && matchesFilter(reporterDoc, filter) ? [buildReporterDoc(reporterDoc)] : [],
});

ReporterContact.findOneAndUpdate = async (filter, update, options = {}) => {
  if (!reporterDoc) {
    if (!options.upsert) return null;
    const email = normalizeEmail(
      (filter && filter.email)
      || (update && update.$setOnInsert && update.$setOnInsert.email)
      || (update && update.$set && update.$set.emailLower)
      || ''
    );
    reporterDoc = {
      _id: '507f191e810c19729de860cc',
      fullName: 'Reporter',
      email,
      emailLower: email,
      reporterType: 'community',
      verificationLevel: 'community_default',
      portalAccessEnabled: true,
      portalAuthVersion: 0,
      status: 'active',
      lastPortalLoginAt: null,
    };
  }
  if (!matchesFilter(reporterDoc, filter)) return null;
  Object.assign(reporterDoc, clone(update.$set || {}));
  for (const [key, delta] of Object.entries(update.$inc || {})) reporterDoc[key] = (reporterDoc[key] || 0) + delta;
  for (const key of Object.keys(update.$unset || {})) delete reporterDoc[key];
  return buildReporterDoc(reporterDoc);
};

ReporterSession.create = async (payload) => {
  const doc = {
    _id: new mongoose.Types.ObjectId().toString(),
    createdAt: new Date(),
    updatedAt: new Date(),
    revokedAt: null,
    ...clone(payload),
  };
  reporterSessionStore.push(clone(doc));
  return buildReporterSessionDoc(doc);
};

ReporterSession.findOne = async (filter) => {
  const match = reporterSessionStore.find((item) => matchesFilter(item, filter)) || null;
  return match ? buildReporterSessionDoc(match) : null;
};

ReporterSession.findOneAndUpdate = async (filter, update) => {
  const row = reporterSessionStore.find(item => matchesFilter(item, filter));
  if (!row) return null;
  if (update.$max?.lastSeenAt > new Date(row.lastSeenAt)) row.lastSeenAt = update.$max.lastSeenAt;
  return buildReporterSessionDoc(row);
};

ReporterSession.updateMany = async (filter, update) => {
  let modifiedCount = 0;
  reporterSessionStore = reporterSessionStore.map((item) => {
    if (!matchesFilter(item, filter)) return item;
    modifiedCount += 1;
    return { ...item, ...(update && update.$set ? clone(update.$set) : {}) };
  });
  return { acknowledged: true, modifiedCount };
};

OtpToken.updateOne = async (filter, update) => {
  const row = otpStore.find(item => matchesFilter(item, filter));
  if (row) Object.assign(row, clone(update.$set));
  return { acknowledged: true, matchedCount: row ? 1 : 0 };
};

OtpToken.create = async (payload) => {
  const row = { _id: new mongoose.Types.ObjectId().toString(), ...clone(payload) };
  otpStore.push(row);
  return clone(row);
};

OtpToken.findOne = async filter => clone(otpStore.find(item => matchesFilter(item, filter)) || null);
OtpToken.findOneAndUpdate = async (filter, update, options) => {
  const row = otpStore.find(item => matchesFilter(item, filter));
  const previous = clone(row || null);
  if (!row && !options.upsert) return null;
  const current = row || { _id: filter._id };
  Object.assign(current, clone(update.$set));
  if (!row) otpStore.push(current);
  return options.new ? clone(current) : previous;
};

OtpToken.find = filter => makeQuery(otpStore.filter(item => matchesFilter(item, filter)));

CommunitySubmission.find = (filter) => {
  const matches = submissionStore.filter((item) => matchesFilter(item, filter));
  return makeQuery(matches);
};

CommunitySubmission.findOne = (filter) => {
  const match = submissionStore.find((item) => matchesFilter(item, filter)) || null;
  return makeQuery(match);
};

for (const [model, rows] of [[News, () => newsStore], [Article, () => copyStore],
  [CommunitySubmission, () => submissionStore], [YouthPulseSubmission, () => []]]) {
  model.collection.find = filter => ({ toArray: async () => rows().filter(row => matchesFilter(row, filter)) });
}

CommunitySubmission.updateMany = async (filter, update) => {
  submissionStore = submissionStore.map((item) => {
    if (!matchesFilter(item, filter)) return item;
    return { ...item, ...(update && update.$set ? clone(update.$set) : {}) };
  });
  return { acknowledged: true };
};

CommunitySubmission.create = async (payload) => {
  const id = `507f1f77bcf86cd7994390${String(submissionSeq).padStart(2, '0')}`;
  submissionSeq += 1;
  const now = new Date(`2026-04-05T10:${String(submissionSeq).padStart(2, '0')}:00.000Z`);
  const doc = {
    _id: id,
    createdAt: now,
    updatedAt: now,
    isDeleted: false,
    ...clone(payload),
  };
  submissionStore.unshift(doc);
  return buildSubmissionDoc(doc);
};

const reporterContactService = require('../services/reporterContactService');
reporterContactService.upsertReporterContactFromPayload = async () => ({ contact: buildReporterDoc(reporterDoc), contactId: reporterDoc._id });
reporterContactService.upsertReporterContactFromSubmission = async () => ({ contact: buildReporterDoc(reporterDoc), contactId: reporterDoc._id });

const reporterIdentityResolutionService = require('../services/reporterIdentityResolution.service');
reporterIdentityResolutionService.resolveAndAttachForSubmission = async () => ({ profileId: null });

const app = require('../server');

test.beforeEach(() => {
  if (typeof reporterPortalRouter.resetRateLimitsForTests === 'function') {
    reporterPortalRouter.resetRateLimitsForTests();
  }
  try {
    mongoose.connection.readyState = 1;
    mongoose.connection.name = 'newspulse-test';
  } catch (_) {}
  founderDoc = {
    key: 'community_feature_toggles',
    communityReporterClosed: false,
    reporterPortalClosed: false,
    updatedAt: new Date('2026-04-05T10:00:00.000Z'),
  };
  legacyFeatureDoc = {
    communityReporterClosed: false,
    reporterPortalClosed: false,
    updatedAt: new Date('2026-04-04T10:00:00.000Z'),
  };
  communityFeatureDoc = {
    key: 'community',
    communityReporterEnabled: true,
    reporterPortalEnabled: true,
    allowNewSubmissions: true,
    allowMyStoriesPortal: true,
    allowJournalistApplications: true,
    safeModeManualReviewOnly: false,
  };
  communitySettingsDoc = {
    communityReporterEnabled: true,
    allowNewSubmissions: true,
    allowMyStoriesPortal: true,
    allowJournalistApplications: true,
    safeModeManualReviewOnly: false,
  };
  systemSettingsDoc = {
    communityMyStoriesEnabled: true,
    communityReporterEnabled: true,
    reporterPortalEnabled: true,
    allowNewSubmissions: true,
    allowJournalistApplications: true,
    safeModeManualReviewOnly: false,
  };
  reporterDoc = {
    _id: '507f191e810c19729de860aa',
    fullName: 'Reporter One',
    email: 'reporter@example.com',
    emailLower: 'reporter@example.com',
    reporterType: 'community',
    verificationLevel: 'community_default',
    portalAccessEnabled: true,
    portalAuthVersion: 0,
    status: 'active',
    lastPortalLoginAt: null,
  };
  reporterSessionStore = [];
  newsStore = [];
  copyStore = [];
  otpStore = [];
  submissionSeq = 10;
  submissionStore = [
    {
      _id: '507f1f77bcf86cd799439011',
      submittedByAccountId: reporterDoc._id,
      reporterAccountId: reporterDoc._id,
      reporterId: reporterDoc._id,
      reporterEmail: 'reporter@example.com',
      reporterEmailNorm: 'reporter@example.com',
      email: 'reporter@example.com',
      headline: 'Existing Draft',
      body: 'Draft body',
      category: 'local',
      status: 'DRAFT',
      createdAt: new Date('2026-04-05T09:00:00.000Z'),
      updatedAt: new Date('2026-04-05T09:00:00.000Z'),
      isDeleted: false,
      contact: { email: 'reporter@example.com', name: 'Reporter One' },
      attachments: [],
    },
    {
      _id: '507f1f77bcf86cd799439012',
      submittedByAccountId: reporterDoc._id,
      reporterAccountId: reporterDoc._id,
      reporterId: reporterDoc._id,
      reporterEmail: 'reporter@example.com',
      reporterEmailNorm: 'reporter@example.com',
      email: 'reporter@example.com',
      headline: 'Approved Story',
      body: 'Approved body',
      category: 'city',
      status: 'APPROVED',
      createdAt: new Date('2026-04-04T09:00:00.000Z'),
      updatedAt: new Date('2026-04-04T09:00:00.000Z'),
      isDeleted: false,
      contact: { email: 'reporter@example.com', name: 'Reporter One' },
      attachments: [],
    },
    {
      _id: '507f1f77bcf86cd799439013',
      submittedByAccountId: '507f191e810c19729de860bb',
      reporterAccountId: '507f191e810c19729de860bb',
      reporterId: '507f191e810c19729de860bb',
      reporterEmail: 'other@example.com',
      reporterEmailNorm: 'other@example.com',
      email: 'other@example.com',
      headline: 'Other Reporter Story',
      body: 'Other body',
      category: 'world',
      status: 'REJECTED',
      createdAt: new Date('2026-04-03T09:00:00.000Z'),
      updatedAt: new Date('2026-04-03T09:00:00.000Z'),
      isDeleted: false,
      contact: { email: 'other@example.com', name: 'Other Reporter' },
      attachments: [],
    },
  ];
});

test('reporter portal OTP login, session, and own submissions are scoped to reporter identity', async () => {
  const otpRes = await request(app)
    .post('/api/reporter-portal/auth/request-login-otp')
    .send({ email: 'reporter@example.com' });

  assert.strictEqual(otpRes.statusCode, 200);
  assert.strictEqual(otpRes.body.ok, true);
  assert.ok(otpRes.body.devCode);

  const verifyRes = await request(app)
    .post('/api/reporter-portal/auth/verify-login-otp')
    .send({ email: 'reporter@example.com', otp: otpRes.body.devCode });

  assert.strictEqual(verifyRes.statusCode, 200);
  assert.strictEqual(verifyRes.body.ok, true);
  assert.ok(verifyRes.body.token);
  assert.strictEqual(verifyRes.body.sessionToken, verifyRes.body.token);
  assert.strictEqual(verifyRes.body.tokenType, 'reporter_session');
  assert.strictEqual(reporterSessionStore.length, 1);
  assert.strictEqual(reporterSessionStore[0].email, 'reporter@example.com');
  assert.strictEqual(typeof reporterSessionStore[0].tokenHash, 'string');
  assert.strictEqual(Object.prototype.hasOwnProperty.call(reporterSessionStore[0], 'token'), false);
  assert.deepStrictEqual(verifyRes.body.summary, {
    totalSubmissions: 2,
    received: 1,
    pending: 0,
    approved: 1,
    rejected: 0,
    published: 0,
  });

  const sessionRes = await request(app)
    .get('/api/reporter-portal/auth/session')
    .set('Authorization', `Bearer ${verifyRes.body.token}`);

  assert.strictEqual(sessionRes.statusCode, 200);
  assert.strictEqual(sessionRes.body.reporter.email, 'reporter@example.com');
  assert.strictEqual(sessionRes.body.summary.totalSubmissions, 2);
  assert.ok(sessionRes.body.session.expiresAt);

  const submissionsRes = await request(app)
    .get('/api/reporter-portal/submissions')
    .set('Authorization', `Bearer ${verifyRes.body.token}`);

  assert.strictEqual(submissionsRes.statusCode, 200);
  assert.strictEqual(submissionsRes.body.items.length, 2);
  assert.ok(submissionsRes.body.items.every((item) => item.id !== '507f1f77bcf86cd799439013'));

  const dashboardRes = await request(app)
    .get('/api/reporter-portal/dashboard/summary')
    .set('Authorization', `Bearer ${verifyRes.body.token}`);

  assert.strictEqual(dashboardRes.statusCode, 200);
  assert.deepStrictEqual(dashboardRes.body.summary, {
    totalSubmissions: 2,
    received: 1,
    pending: 0,
    approved: 1,
    rejected: 0,
    published: 0,
  });
});

test('reporter B cannot see reporter A submissions', async () => {
  reporterDoc = {
    _id: '507f191e810c19729de860bb',
    fullName: 'Other Reporter',
    email: 'other@example.com',
    emailLower: 'other@example.com',
    reporterType: 'community',
    verificationLevel: 'community_default',
    portalAccessEnabled: true,
    portalAuthVersion: 0,
    status: 'active',
    lastPortalLoginAt: null,
  };

  const otpRes = await request(app)
    .post('/api/reporter-portal/auth/request-login-otp')
    .send({ email: 'other@example.com' });
  const verifyRes = await request(app)
    .post('/api/reporter-portal/auth/verify-login-otp')
    .send({ email: 'other@example.com', otp: otpRes.body.devCode });

  const submissionsRes = await request(app)
    .get('/api/reporter-portal/submissions')
    .set('Authorization', `Bearer ${verifyRes.body.token}`);

  assert.strictEqual(submissionsRes.statusCode, 200);
  assert.strictEqual(submissionsRes.body.total, 1);
  assert.deepStrictEqual(submissionsRes.body.items.map((item) => item.id), ['507f1f77bcf86cd799439013']);

  const reporterADetailRes = await request(app)
    .get('/api/reporter-portal/submissions/507f1f77bcf86cd799439011')
    .set('Authorization', `Bearer ${verifyRes.body.token}`);

  assert.strictEqual(reporterADetailRes.statusCode, 404);
  assert.strictEqual(reporterADetailRes.body.code, 'SUBMISSION_NOT_FOUND');
});

test('reporter portal rejects expired opaque reporter sessions', async () => {
  const otpRes = await request(app)
    .post('/api/reporter-portal/auth/request-login-otp')
    .send({ email: 'reporter@example.com' });
  const verifyRes = await request(app)
    .post('/api/reporter-portal/auth/verify-login-otp')
    .send({ email: 'reporter@example.com', otp: otpRes.body.devCode });

  assert.strictEqual(verifyRes.statusCode, 200);
  assert.strictEqual(reporterSessionStore.length, 1);
  reporterSessionStore[0].expiresAt = new Date(Date.now() - 1000).toISOString();

  const sessionRes = await request(app)
    .get('/api/reporter-portal/auth/session')
    .set('Authorization', `Bearer ${verifyRes.body.sessionToken}`);

  assert.strictEqual(sessionRes.statusCode, 401);
  assert.strictEqual(sessionRes.body.code, 'SESSION_EXPIRED');
});

test('reporter portal rejects invalid opaque reporter sessions', async () => {
  const sessionRes = await request(app)
    .get('/api/reporter-portal/auth/session')
    .set('Authorization', 'Bearer rps_invalid-session-token');

  assert.strictEqual(sessionRes.statusCode, 401);
  assert.strictEqual(sessionRes.body.code, 'REPORTER_SESSION_MISSING');
});

test('reporter portal auth session and submissions work with localhost cookie auth', async () => {
  const agent = request.agent(app);

  const otpRes = await agent
    .post('/api/reporter-portal/auth/request-login-otp')
    .send({ email: 'reporter@example.com' });

  assert.strictEqual(otpRes.statusCode, 200);

  const verifyRes = await agent
    .post('/api/reporter-portal/auth/verify-login-otp')
    .set('Origin', 'http://localhost:5173')
    .send({ email: 'reporter@example.com', otp: otpRes.body.devCode });

  assert.strictEqual(verifyRes.statusCode, 200);
  assert.ok(Array.isArray(verifyRes.headers['set-cookie']));
  assert.ok(verifyRes.headers['set-cookie'].some((value) => value.includes('reporter_portal_session=')));
  assert.ok(verifyRes.headers['set-cookie'].some((value) => value.includes('HttpOnly')));
  assert.ok(verifyRes.headers['set-cookie'].some((value) => value.includes('SameSite=Lax')));
  assert.ok(!verifyRes.headers['set-cookie'].some((value) => value.includes('Secure')));

  const sessionRes = await agent
    .get('/api/reporter-portal/auth/session')
    .set('Origin', 'http://localhost:5173');

  assert.strictEqual(sessionRes.statusCode, 200);
  assert.strictEqual(sessionRes.body.reporter.email, 'reporter@example.com');

  const submissionsRes = await agent
    .get('/api/reporter-portal/submissions')
    .set('Origin', 'http://localhost:5173');

  assert.strictEqual(submissionsRes.statusCode, 200);
  assert.strictEqual(submissionsRes.body.total, 2);
});

test('reporter auth compatibility routes keep cookie auth stable when host is 127.0.0.1 and origin is localhost', async () => {
  const agent = request.agent(app);

  const otpRes = await agent
    .post('/api/reporter-auth/request-code')
    .set('Host', '127.0.0.1:5000')
    .set('Origin', 'http://localhost:5173')
    .send({ email: 'reporter@example.com' });

  assert.strictEqual(otpRes.statusCode, 200);

  const verifyRes = await agent
    .post('/api/reporter-auth/verify-code')
    .set('Host', '127.0.0.1:5000')
    .set('Origin', 'http://localhost:5173')
    .send({ email: 'reporter@example.com', code: otpRes.body.devCode });

  assert.strictEqual(verifyRes.statusCode, 200);
  assert.ok(Array.isArray(verifyRes.headers['set-cookie']));
  assert.ok(verifyRes.headers['set-cookie'].some((value) => value.includes('reporter_portal_session=')));
  assert.ok(verifyRes.headers['set-cookie'].some((value) => value.includes('reporter_portal.sid=')));

  const sessionRes = await agent
    .get('/api/reporter-auth/session')
    .set('Host', '127.0.0.1:5000')
    .set('Origin', 'http://localhost:5173');

  assert.strictEqual(sessionRes.statusCode, 200);
  assert.strictEqual(sessionRes.body.reporter.email, 'reporter@example.com');

  const dashboardRes = await agent
    .get('/api/reporter-auth/dashboard/summary')
    .set('Host', '127.0.0.1:5000')
    .set('Origin', 'http://localhost:5173');

  assert.strictEqual(dashboardRes.statusCode, 200);

  const submissionsRes = await agent
    .get('/api/reporter-auth/submissions')
    .set('Host', '127.0.0.1:5000')
    .set('Origin', 'http://localhost:5173');

  assert.strictEqual(submissionsRes.statusCode, 200);
  assert.strictEqual(submissionsRes.body.total, 2);
});

test('reporter auth compatibility routes map to the secure reporter portal flow', async () => {
  const agent = request.agent(app);

  const otpRes = await agent
    .post('/api/reporter-auth/request-code')
    .send({ email: 'reporter@example.com' });

  assert.strictEqual(otpRes.statusCode, 200);
  assert.strictEqual(otpRes.body.ok, true);
  assert.ok(otpRes.body.devCode);
  assert.ok(otpRes.body.emailMasked);

  const verifyRes = await agent
    .post('/api/reporter-auth/verify-code')
    .send({ email: 'reporter@example.com', code: otpRes.body.devCode });

  assert.strictEqual(verifyRes.statusCode, 200);
  assert.strictEqual(verifyRes.body.ok, true);
  assert.ok(verifyRes.body.token);

  const sessionRes = await agent
    .get('/api/reporter-auth/session')
    .set('Authorization', `Bearer ${verifyRes.body.token}`);

  assert.strictEqual(sessionRes.statusCode, 200);
  assert.strictEqual(sessionRes.body.ok, true);
  assert.strictEqual(sessionRes.body.reporter.email, 'reporter@example.com');

  const compatDashboardRes = await request(app)
    .get('/api/reporter-auth/dashboard/summary')
    .set('Authorization', `Bearer ${verifyRes.body.token}`);

  assert.strictEqual(compatDashboardRes.statusCode, 200);
  assert.deepStrictEqual(compatDashboardRes.body.summary, {
    totalSubmissions: 2,
    received: 1,
    pending: 0,
    approved: 1,
    rejected: 0,
    published: 0,
  });

  const compatSubmissionsRes = await request(app)
    .get('/api/reporter-auth/submissions')
    .set('Authorization', `Bearer ${verifyRes.body.token}`);

  assert.strictEqual(compatSubmissionsRes.statusCode, 200);
  assert.strictEqual(compatSubmissionsRes.body.items.length, 2);
  assert.ok(compatSubmissionsRes.body.items.every((item) => item.id !== '507f1f77bcf86cd799439013'));

  const logoutRes = await request(app)
    .post('/api/reporter-auth/logout')
    .set('Authorization', `Bearer ${verifyRes.body.token}`);

  assert.strictEqual(logoutRes.statusCode, 200);
  assert.strictEqual(logoutRes.body.ok, true);

  const expiredSessionRes = await request(app)
    .get('/api/reporter-auth/session')
    .set('Authorization', `Bearer ${verifyRes.body.token}`);

  assert.strictEqual(expiredSessionRes.statusCode, 401);
  assert.strictEqual(expiredSessionRes.body.code, 'REPORTER_SESSION_MISSING');
});

test('reporter-auth session accepts valid session credential even when an old challenge cookie is still present', async () => {
  reporterDoc.email = 'compat.stale.challenge@example.com';
  reporterDoc.emailLower = 'compat.stale.challenge@example.com';

  const otpRes = await request(app)
    .post('/api/reporter-auth/request-code')
    .send({ email: 'compat.stale.challenge@example.com' });

  assert.strictEqual(otpRes.statusCode, 200);
  const staleChallengeCookie = otpRes.headers['set-cookie']
    .filter((value) => value.includes('reporter_portal_login_challenge='))
    .map((value) => value.split(';')[0])
    .join('; ');
  assert.ok(staleChallengeCookie.includes('reporter_portal_login_challenge='));

  const verifyRes = await request(app)
    .post('/api/reporter-auth/verify-code')
    .set('Cookie', staleChallengeCookie)
    .send({ email: 'compat.stale.challenge@example.com', code: otpRes.body.devCode });

  assert.strictEqual(verifyRes.statusCode, 200);
  assert.ok(verifyRes.body.sessionToken);

  const sessionRes = await request(app)
    .get('/api/reporter-auth/session')
    .set('Cookie', `${staleChallengeCookie}; reporter_portal_session=${verifyRes.body.sessionToken}`);

  assert.strictEqual(sessionRes.statusCode, 200);
  assert.strictEqual(sessionRes.body.ok, true);
  assert.strictEqual(sessionRes.body.reporter.email, 'compat.stale.challenge@example.com');
});

test('reporter portal can create and edit only allowed submissions on shared CommunitySubmission records', async () => {
  const otpRes = await request(app)
    .post('/api/reporter-portal/auth/request-login-otp')
    .send({ email: 'reporter@example.com' });
  const verifyRes = await request(app)
    .post('/api/reporter-portal/auth/verify-login-otp')
    .send({ email: 'reporter@example.com', otp: otpRes.body.devCode });
  const token = verifyRes.body.token;

  const createRes = await request(app)
    .post('/api/reporter-portal/submissions')
    .set('Authorization', `Bearer ${token}`)
    .set('Idempotency-Key', require('node:crypto').randomUUID())
    .send({
      action: 'draft',
      headline: 'Portal Draft',
      story: 'Draft story body',
      category: 'Regional',
      reporterId: '507f191e810c19729de860ff',
      reporterAccountId: '507f191e810c19729de860ff',
    });

  assert.strictEqual(createRes.statusCode, 201);
  assert.strictEqual(createRes.body.item.portalStatus, 'DRAFT');
  assert.strictEqual(createRes.body.item.rawStatus, 'DRAFT');

  const createdId = createRes.body.item.id;
  const storedCreated = submissionStore.find((item) => String(item._id) === String(createdId));
  assert.strictEqual(String(storedCreated.reporterId), reporterDoc._id);
  assert.strictEqual(String(storedCreated.reporterAccountId), reporterDoc._id);
  assert.strictEqual(storedCreated.reporterEmailNorm, 'reporter@example.com');

  const patchRes = await request(app)
    .patch(`/api/reporter-portal/submissions/${createdId}`)
    .set('Authorization', `Bearer ${token}`)
    .send({
      action: 'submit',
      generalEthicsAccepted: true,
      headline: 'Portal Draft Final',
      story: 'Ready for review',
    });

  assert.strictEqual(patchRes.statusCode, 200);
  assert.strictEqual(patchRes.body.item.portalStatus, 'SUBMITTED');
  assert.strictEqual(patchRes.body.item.rawStatus, 'SUBMITTED');

  const forbiddenEditRes = await request(app)
    .patch('/api/reporter-portal/submissions/507f1f77bcf86cd799439012')
    .set('Authorization', `Bearer ${token}`)
    .send({ headline: 'Should fail' });

  assert.strictEqual(forbiddenEditRes.statusCode, 409);
  assert.strictEqual(forbiddenEditRes.body.code, 'SUBMISSION_NOT_EDITABLE');
});

test('reporter portal submission detail stays scoped to the verified reporter identity', async () => {
  const otpRes = await request(app)
    .post('/api/reporter-portal/auth/request-login-otp')
    .send({ email: 'reporter@example.com' });
  const verifyRes = await request(app)
    .post('/api/reporter-portal/auth/verify-login-otp')
    .send({ email: 'reporter@example.com', otp: otpRes.body.devCode });
  const token = verifyRes.body.token;

  const ownDetailRes = await request(app)
    .get('/api/reporter-portal/submissions/507f1f77bcf86cd799439011')
    .set('Authorization', `Bearer ${token}`);

  assert.strictEqual(ownDetailRes.statusCode, 200);
  assert.strictEqual(ownDetailRes.body.ok, true);
  assert.strictEqual(ownDetailRes.body.item.id, '507f1f77bcf86cd799439011');

  const otherDetailRes = await request(app)
    .get('/api/reporter-portal/submissions/507f1f77bcf86cd799439013')
    .set('Authorization', `Bearer ${token}`);

  assert.strictEqual(otherDetailRes.statusCode, 404);
  assert.strictEqual(otherDetailRes.body.code, 'SUBMISSION_NOT_FOUND');
});

test('reporter portal rejects unsupported submission categories on create', async () => {
  const otpRes = await request(app)
    .post('/api/reporter-portal/auth/request-login-otp')
    .send({ email: 'reporter@example.com' });
  const verifyRes = await request(app)
    .post('/api/reporter-portal/auth/verify-login-otp')
    .send({ email: 'reporter@example.com', otp: otpRes.body.devCode });

  const createRes = await request(app)
    .post('/api/reporter-portal/submissions')
    .set('Authorization', `Bearer ${verifyRes.body.token}`)
    .send({
      action: 'draft',
      headline: 'Bad Category Draft',
      story: 'Draft story body',
      category: 'district',
    });

  assert.strictEqual(createRes.statusCode, 400);
  assert.strictEqual(createRes.body.code, 'VALIDATION_FAILED');
});

test('reporter profile update allows safe fields only and blocks direct email change without reverification', async () => {
  const otpRes = await request(app)
    .post('/api/reporter-portal/auth/request-login-otp')
    .send({ email: 'reporter@example.com' });
  const verifyRes = await request(app)
    .post('/api/reporter-portal/auth/verify-login-otp')
    .send({ email: 'reporter@example.com', otp: otpRes.body.devCode });
  const token = verifyRes.body.token;

  const updateRes = await request(app)
    .patch('/api/reporter-portal/profile')
    .set('Authorization', `Bearer ${token}`)
    .send({
      fullName: 'Reporter One Updated',
      phone: '+91-9000000000',
      country: 'India',
      stateName: 'Gujarat',
      districtName: 'Rajkot',
      cityTownVillage: 'Rajkot',
    });

  assert.strictEqual(updateRes.statusCode, 200);
  assert.strictEqual(updateRes.body.ok, true);
  assert.strictEqual(updateRes.body.profile.fullName, 'Reporter One Updated');
  assert.strictEqual(updateRes.body.profile.phone, '+91-9000000000');
  assert.strictEqual(reporterDoc.fullName, 'Reporter One Updated');
  assert.strictEqual(reporterDoc.phoneFull, '+91-9000000000');

  const blockedEmailChangeRes = await request(app)
    .patch('/api/reporter-portal/profile')
    .set('Authorization', `Bearer ${token}`)
    .send({ email: 'blocked-change@example.com' });

  assert.strictEqual(blockedEmailChangeRes.statusCode, 400);
  assert.strictEqual(blockedEmailChangeRes.body.code, 'EMAIL_REVERIFICATION_REQUIRED');
  assert.strictEqual(reporterDoc.email, 'reporter@example.com');
});

test('reporter portal routes are denied when the reporter portal toggle is closed', async () => {
  founderDoc.reporterPortalClosed = true;

  const closedRes = await request(app)
    .post('/api/reporter-portal/auth/request-login-otp')
    .send({ email: 'reporter@example.com' });

  assert.strictEqual(closedRes.statusCode, 503);
  assert.strictEqual(closedRes.body.code, 'REPORTER_PORTAL_CLOSED');
});

test('legacy reporter story endpoints no longer allow unauthenticated email-based portal access', async () => {
  const res = await request(app)
    .get('/api/community-reporter/my-stories')
    .query({ email: 'reporter@example.com' });

  assert.strictEqual(res.statusCode, 401);
  assert.strictEqual(res.body.code, 'REPORTER_SESSION_REQUIRED');
});

test('community reporter my-stories returns 200 with an empty list for an authenticated reporter with no linked stories', async () => {
  submissionStore = [];

  const otpRes = await request(app)
    .post('/api/reporter-portal/auth/request-login-otp')
    .send({ email: 'reporter@example.com' });
  const verifyRes = await request(app)
    .post('/api/reporter-portal/auth/verify-login-otp')
    .send({ email: 'reporter@example.com', otp: otpRes.body.devCode });

  const res = await request(app)
    .get('/api/community-reporter/my-stories')
    .set('Authorization', `Bearer ${verifyRes.body.token}`);

  assert.strictEqual(res.statusCode, 200);
  assert.deepStrictEqual(res.body.submissions, []);
  assert.deepStrictEqual(res.body.stories, []);
});

test('authenticated community reporter submissions store server-derived owner and ignore query email scoping', async () => {
  const otpRes = await request(app)
    .post('/api/reporter-portal/auth/request-login-otp')
    .send({ email: 'reporter@example.com' });
  const verifyRes = await request(app)
    .post('/api/reporter-portal/auth/verify-login-otp')
    .send({ email: 'reporter@example.com', otp: otpRes.body.devCode });
  const token = verifyRes.body.token;

  const createRes = await request(app)
    .post('/api/community-reporter/submissions')
    .set('Authorization', `Bearer ${token}`)
    .send({
      name: 'Spoofed Metadata Reporter',
      email: 'spoofed@example.com',
      location: 'Ahmedabad, Gujarat, India',
      category: 'Regional',
      headline: 'Authenticated Community Submission',
      story: 'Authenticated community submission body',
      reporterId: '507f191e810c19729de860ff',
      reporterAccountId: '507f191e810c19729de860ff',
    });

  assert.strictEqual(createRes.statusCode, 201);
  const storedCreated = submissionStore.find((item) => item.headline === 'Authenticated Community Submission');
  assert.ok(storedCreated);
  assert.strictEqual(String(storedCreated.reporterId), reporterDoc._id);
  assert.strictEqual(String(storedCreated.reporterAccountId), reporterDoc._id);

  const myStoriesRes = await request(app)
    .get('/api/community-reporter/my-stories')
    .query({ email: 'spoofed@example.com' })
    .set('Authorization', `Bearer ${token}`);

  assert.strictEqual(myStoriesRes.statusCode, 200);
  assert.ok(myStoriesRes.body.submissions.some((item) => item.headline === 'Authenticated Community Submission'));
  assert.ok(myStoriesRes.body.submissions.every((item) => item.id !== '507f1f77bcf86cd799439013'));
});

test('reporter logout invalidates the active portal token', async () => {
  const otpRes = await request(app)
    .post('/api/reporter-portal/auth/request-login-otp')
    .send({ email: 'reporter@example.com' });
  const verifyRes = await request(app)
    .post('/api/reporter-portal/auth/verify-login-otp')
    .send({ email: 'reporter@example.com', otp: otpRes.body.devCode });
  const token = verifyRes.body.token;

  const logoutRes = await request(app)
    .post('/api/reporter-portal/auth/logout')
    .set('Authorization', `Bearer ${token}`);

  assert.strictEqual(logoutRes.statusCode, 200);
  assert.strictEqual(logoutRes.body.ok, true);
  assert.strictEqual(reporterDoc.portalAuthVersion, 0);
  assert.ok(reporterSessionStore[0].revokedAt);
  assert.strictEqual(reporterSessionStore[0].revokedReason, 'logout');

  const sessionRes = await request(app)
    .get('/api/reporter-portal/auth/session')
    .set('Authorization', `Bearer ${verifyRes.body.sessionToken}`);

  assert.strictEqual(sessionRes.statusCode, 401);
  assert.strictEqual(sessionRes.body.code, 'REPORTER_SESSION_MISSING');
});

test('reporter OTP request and verification attempts are rate limited', async () => {
  reporterDoc.email = 'ratelimit@example.com';
  reporterDoc.emailLower = 'ratelimit@example.com';

  let lastRequestRes = null;
  for (let index = 0; index < 9; index += 1) {
    lastRequestRes = await request(app)
      .post('/api/reporter-portal/auth/request-login-otp')
      .send({ email: 'ratelimit@example.com' });
  }

  assert.strictEqual(lastRequestRes.statusCode, 429);
  assert.strictEqual(lastRequestRes.body.code, 'OTP_REQUEST_RATE_LIMITED');

  reporterDoc.email = 'verifylimit@example.com';
  reporterDoc.emailLower = 'verifylimit@example.com';

  const otpRes = await request(app)
    .post('/api/reporter-portal/auth/request-login-otp')
    .send({ email: 'verifylimit@example.com' });

  assert.strictEqual(otpRes.statusCode, 200);

  let lastVerifyRes = null;
  for (let index = 0; index < 11; index += 1) {
    lastVerifyRes = await request(app)
      .post('/api/reporter-portal/auth/verify-login-otp')
      .send({ email: 'verifylimit@example.com', otp: '000000' });
  }

  assert.strictEqual(lastVerifyRes.statusCode, 429);
  assert.strictEqual(lastVerifyRes.body.code, 'OTP_VERIFY_RATE_LIMITED');
});

test('reporter OTP resend immediately replaces the prior active challenge', async () => {
  reporterDoc.email = 'cooldown@example.com';
  reporterDoc.emailLower = 'cooldown@example.com';

  const firstRes = await request(app)
    .post('/api/reporter-portal/auth/request-login-otp')
    .send({ email: 'cooldown@example.com' });

  assert.strictEqual(firstRes.statusCode, 200);
  assert.ok(firstRes.body.devCode);

  const secondRes = await request(app)
    .post('/api/reporter-portal/auth/request-login-otp')
    .send({ email: 'cooldown@example.com' });

  assert.strictEqual(secondRes.statusCode, 200);
  assert.ok(secondRes.body.devCode);
  assert.notStrictEqual(firstRes.body.devCode, secondRes.body.devCode);

  const oldVerifyRes = await request(app)
    .post('/api/reporter-portal/auth/verify-login-otp')
    .send({ email: 'cooldown@example.com', otp: firstRes.body.devCode });

  assert.strictEqual(oldVerifyRes.statusCode, 400);
  assert.strictEqual(oldVerifyRes.body.code, 'OTP_REPLACED');

  const newVerifyRes = await request(app)
    .post('/api/reporter-portal/auth/verify-login-otp')
    .send({ email: 'cooldown@example.com', otp: secondRes.body.devCode });

  assert.strictEqual(newVerifyRes.statusCode, 200);
  assert.strictEqual(newVerifyRes.body.ok, true);
});

test('reporter OTP resend replaces the older challenge and returns a clear replaced-code failure', async () => {
  reporterDoc.email = 'replace@example.com';
  reporterDoc.emailLower = 'replace@example.com';

  const firstRes = await request(app)
    .post('/api/reporter-portal/auth/request-login-otp')
    .send({ email: 'replace@example.com' });

  assert.strictEqual(firstRes.statusCode, 200);
  assert.ok(firstRes.body.devCode);

  const secondRes = await request(app)
    .post('/api/reporter-portal/auth/request-login-otp')
    .send({ email: 'replace@example.com' });

  assert.strictEqual(secondRes.statusCode, 200);
  assert.ok(secondRes.body.devCode);
  assert.notStrictEqual(firstRes.body.devCode, secondRes.body.devCode);

  const oldVerifyRes = await request(app)
    .post('/api/reporter-portal/auth/verify-login-otp')
    .send({ email: 'replace@example.com', otp: firstRes.body.devCode });

  assert.strictEqual(oldVerifyRes.statusCode, 400);
  assert.strictEqual(oldVerifyRes.body.code, 'OTP_REPLACED');

  const newVerifyRes = await request(app)
    .post('/api/reporter-portal/auth/verify-login-otp')
    .send({ email: 'replace@example.com', otp: secondRes.body.devCode });

  assert.strictEqual(newVerifyRes.statusCode, 200);
  assert.strictEqual(newVerifyRes.body.ok, true);
});

test('reporter OTP keeps the latest challenge active after a failed verification attempt', async () => {
  reporterDoc.email = 'retry@example.com';
  reporterDoc.emailLower = 'retry@example.com';

  const otpRes = await request(app)
    .post('/api/reporter-portal/auth/request-login-otp')
    .send({ email: 'retry@example.com' });

  const badVerifyRes = await request(app)
    .post('/api/reporter-portal/auth/verify-login-otp')
    .send({ email: 'retry@example.com', otp: '000000' });

  assert.strictEqual(badVerifyRes.statusCode, 400);
  assert.strictEqual(badVerifyRes.body.code, 'INVALID_OTP');

  const goodVerifyRes = await request(app)
    .post('/api/reporter-portal/auth/verify-login-otp')
    .send({ email: 'retry@example.com', otp: otpRes.body.devCode });

  assert.strictEqual(goodVerifyRes.statusCode, 200);
  assert.strictEqual(goodVerifyRes.body.ok, true);
});

test('reporter OTP verify succeeds even when a legacy reporter document save would fail validation', async () => {
  reporterDoc.email = 'legacysave@example.com';
  reporterDoc.emailLower = 'legacysave@example.com';

  const otpRes = await request(app)
    .post('/api/reporter-portal/auth/request-login-otp')
    .send({ email: 'legacysave@example.com' });

  assert.strictEqual(otpRes.statusCode, 200);
  assert.ok(otpRes.body.devCode);

  const originalFindById = ReporterContact.findById;
  try {
    ReporterContact.findById = async (id) => {
      const doc = await originalFindById(id);
      if (!doc) return null;
      doc.save = async () => {
        throw new Error('legacy validation failure');
      };
      return doc;
    };

    const verifyRes = await request(app)
      .post('/api/reporter-portal/auth/verify-login-otp')
      .send({ email: 'legacysave@example.com', otp: otpRes.body.devCode });

    assert.strictEqual(verifyRes.statusCode, 200);
    assert.strictEqual(verifyRes.body.ok, true);
    assert.strictEqual(reporterDoc.email, 'legacysave@example.com');
    assert.ok(reporterDoc.lastPortalLoginAt);
  } finally {
    ReporterContact.findById = originalFindById;
  }
});

test('reporter OTP verification survives in-memory reset because the challenge is stored in the database model', async () => {
  reporterDoc.email = 'restartsafe@example.com';
  reporterDoc.emailLower = 'restartsafe@example.com';

  const otpRes = await request(app)
    .post('/api/reporter-portal/auth/request-login-otp')
    .send({ email: 'restartsafe@example.com' });

  assert.strictEqual(otpRes.statusCode, 200);
  assert.ok(otpRes.body.devCode);

  if (typeof reporterPortalRouter.resetRateLimitsForTests === 'function') {
    reporterPortalRouter.resetRateLimitsForTests();
  }

  const verifyRes = await request(app)
    .post('/api/reporter-portal/auth/verify-login-otp')
    .send({ email: 'restartsafe@example.com', otp: otpRes.body.devCode });

  assert.strictEqual(verifyRes.statusCode, 200);
  assert.strictEqual(verifyRes.body.ok, true);
});

test('reporter-auth compat session returns pending challenge state during the OTP window', async () => {
  const agent = request.agent(app);
  reporterDoc.email = 'compat.pending@example.com';
  reporterDoc.emailLower = 'compat.pending@example.com';

  const otpRes = await agent
    .post('/api/reporter-auth/request-code')
    .send({ email: 'compat.pending@example.com' });

  assert.strictEqual(otpRes.statusCode, 200);

  const sessionRes = await agent
    .get('/api/reporter-auth/session');

  assert.strictEqual(sessionRes.statusCode, 200);
  assert.strictEqual(sessionRes.body.ok, true);
  assert.strictEqual(sessionRes.body.authenticated, false);
  assert.strictEqual(sessionRes.body.challenge.email, undefined);
  assert.strictEqual(sessionRes.body.challenge.emailMasked, 'co***@example.com');
  assert.strictEqual(sessionRes.body.challenge.status, 'pending');
});

test('reporter-auth compat challenge-session returns pending challenge state during the OTP window', async () => {
  const agent = request.agent(app);
  reporterDoc.email = 'compat.challenge@example.com';
  reporterDoc.emailLower = 'compat.challenge@example.com';

  const otpRes = await agent
    .post('/api/reporter-auth/request-code')
    .send({ email: 'compat.challenge@example.com' });

  assert.strictEqual(otpRes.statusCode, 200);

  const challengeSessionRes = await agent
    .get('/api/reporter-auth/challenge-session');

  assert.strictEqual(challengeSessionRes.statusCode, 200);
  assert.strictEqual(challengeSessionRes.body.ok, true);
  assert.strictEqual(challengeSessionRes.body.authenticated, false);
  assert.strictEqual(challengeSessionRes.body.challenge.emailMasked, 'co***@example.com');
  assert.strictEqual(challengeSessionRes.body.challenge.status, 'pending');
});

test('reporter-auth challenge-session returns missing-session when no pending challenge exists', async () => {
  const res = await request(app)
    .get('/api/reporter-auth/challenge-session');

  assert.strictEqual(res.statusCode, 401);
  assert.strictEqual(res.body.code, 'SESSION_EXPIRED');
});

test('reporter-auth compat request-code issues a pending challenge cookie for the OTP session window', async () => {
  reporterDoc.email = 'compat.cookie@example.com';
  reporterDoc.emailLower = 'compat.cookie@example.com';

  const otpRes = await request(app)
    .post('/api/reporter-auth/request-code')
    .send({ email: 'compat.cookie@example.com' });

  assert.strictEqual(otpRes.statusCode, 200);
  assert.ok(Array.isArray(otpRes.headers['set-cookie']));
  assert.ok(otpRes.headers['set-cookie'].some((value) => value.includes('reporter_portal_login_challenge=')));
  assert.ok(otpRes.headers['set-cookie'].some((value) => value.includes('HttpOnly')));
});

test('reporter-auth compat verify-code can recover from DB-backed challenge state when pre-auth cookie/session is missing', async () => {
  reporterDoc.email = 'compat.expired@example.com';
  reporterDoc.emailLower = 'compat.expired@example.com';

  const otpRes = await request(app)
    .post('/api/reporter-auth/request-code')
    .send({ email: 'compat.expired@example.com' });

  assert.strictEqual(otpRes.statusCode, 200);

  const verifyRes = await request(app)
    .post('/api/reporter-auth/verify-code')
    .send({ email: 'compat.expired@example.com', otp: otpRes.body.devCode });

  assert.strictEqual(verifyRes.statusCode, 200);
  assert.strictEqual(verifyRes.body.ok, true);
  assert.strictEqual(verifyRes.body.reporter.email, 'compat.expired@example.com');
});

test('reporter-auth compat verify-code succeeds with the latest OTP and active challenge session', async () => {
  const agent = request.agent(app);
  reporterDoc.email = 'compat.success@example.com';
  reporterDoc.emailLower = 'compat.success@example.com';

  const otpRes = await agent
    .post('/api/reporter-auth/request-code')
    .send({ email: 'compat.success@example.com' });

  assert.strictEqual(otpRes.statusCode, 200);

  const verifyRes = await agent
    .post('/api/reporter-auth/verify-code')
    .send({ email: 'compat.success@example.com', otp: otpRes.body.devCode });

  assert.strictEqual(verifyRes.statusCode, 200);
  assert.strictEqual(verifyRes.body.ok, true);
  assert.strictEqual(verifyRes.body.reporter.email, 'compat.success@example.com');
});

test('reporter-auth compat challenge and verify flow works with only the persistent challenge cookie', async () => {
  reporterDoc.email = 'compat.cookieonly@example.com';
  reporterDoc.emailLower = 'compat.cookieonly@example.com';

  const otpRes = await request(app)
    .post('/api/reporter-auth/request-code')
    .send({ email: 'compat.cookieonly@example.com' });

  assert.strictEqual(otpRes.statusCode, 200);
  assert.ok(Array.isArray(otpRes.headers['set-cookie']));

  const challengeCookieHeader = otpRes.headers['set-cookie']
    .filter((value) => value.includes('reporter_portal_login_challenge='))
    .map((value) => value.split(';')[0])
    .join('; ');

  assert.ok(challengeCookieHeader.includes('reporter_portal_login_challenge='));

  const challengeSessionRes = await request(app)
    .get('/api/reporter-auth/challenge-session')
    .set('Cookie', challengeCookieHeader);

  assert.strictEqual(challengeSessionRes.statusCode, 200);
  assert.strictEqual(challengeSessionRes.body.ok, true);
  assert.strictEqual(challengeSessionRes.body.challenge.emailMasked, 'co***@example.com');
  assert.strictEqual(challengeSessionRes.body.challenge.status, 'pending');

  const verifyRes = await request(app)
    .post('/api/reporter-auth/verify-code')
    .set('Cookie', challengeCookieHeader)
    .send({ email: 'compat.cookieonly@example.com', otp: otpRes.body.devCode });

  assert.strictEqual(verifyRes.statusCode, 200);
  assert.strictEqual(verifyRes.body.ok, true);
  assert.strictEqual(verifyRes.body.reporter.email, 'compat.cookieonly@example.com');
});

test('reporter-auth compat challenge-session restores pending state from DB when cookie state is missing but email is provided', async () => {
  reporterDoc.email = 'compat.dbfallback.challenge@example.com';
  reporterDoc.emailLower = 'compat.dbfallback.challenge@example.com';

  const otpRes = await request(app)
    .post('/api/reporter-auth/request-code')
    .send({ email: 'compat.dbfallback.challenge@example.com' });

  assert.strictEqual(otpRes.statusCode, 200);

  const challengeSessionRes = await request(app)
    .get('/api/reporter-auth/challenge-session')
    .query({ email: 'compat.dbfallback.challenge@example.com' });

  assert.strictEqual(challengeSessionRes.statusCode, 200);
  assert.strictEqual(challengeSessionRes.body.ok, true);
  assert.strictEqual(challengeSessionRes.body.challenge.emailMasked, 'co***@example.com');
  assert.strictEqual(challengeSessionRes.body.challenge.status, 'pending');
  assert.ok(Array.isArray(challengeSessionRes.headers['set-cookie']));
  assert.ok(challengeSessionRes.headers['set-cookie'].some((value) => value.includes('reporter_portal_login_challenge=')));
});

test('reporter-auth compat session restores pending state from DB when cookie state is missing but email is provided', async () => {
  reporterDoc.email = 'compat.dbfallback.session@example.com';
  reporterDoc.emailLower = 'compat.dbfallback.session@example.com';

  const otpRes = await request(app)
    .post('/api/reporter-auth/request-code')
    .send({ email: 'compat.dbfallback.session@example.com' });

  assert.strictEqual(otpRes.statusCode, 200);

  const sessionRes = await request(app)
    .get('/api/reporter-auth/session')
    .query({ email: 'compat.dbfallback.session@example.com' });

  assert.strictEqual(sessionRes.statusCode, 200);
  assert.strictEqual(sessionRes.body.ok, true);
  assert.strictEqual(sessionRes.body.authenticated, false);
  assert.strictEqual(sessionRes.body.challenge.emailMasked, 'co***@example.com');
  assert.strictEqual(sessionRes.body.challenge.status, 'pending');
  assert.ok(Array.isArray(sessionRes.headers['set-cookie']));
  assert.ok(sessionRes.headers['set-cookie'].some((value) => value.includes('reporter_portal_login_challenge=')));
});

test('reporter-auth compat request-code issues both pending challenge and session cookies for the OTP window', async () => {
  reporterDoc.email = 'compat.cookie@example.com';
  reporterDoc.emailLower = 'compat.cookie@example.com';

  const otpRes = await request(app)
    .post('/api/reporter-auth/request-code')
    .send({ email: 'compat.cookie@example.com' });

  assert.strictEqual(otpRes.statusCode, 200);
  assert.ok(otpRes.body.traceId);
  assert.strictEqual(otpRes.headers['x-reporter-auth-trace'], otpRes.body.traceId);
  assert.ok(Array.isArray(otpRes.headers['set-cookie']));
  assert.ok(otpRes.headers['set-cookie'].some((value) => value.includes('reporter_portal_login_challenge=')));
  assert.ok(otpRes.headers['set-cookie'].some((value) => value.includes('reporter_portal.sid=')));
  assert.ok(otpRes.headers['set-cookie'].some((value) => value.includes('HttpOnly')));
});

test('reporter-auth compat request-code sets secure shared-domain cookies on newspulse production hosts', async () => {
  reporterDoc.email = 'compat.prod@example.com';
  reporterDoc.emailLower = 'compat.prod@example.com';

  const otpRes = await request(app)
    .post('/api/reporter-auth/request-code')
    .set('Host', 'api.newspulse.co.in')
    .set('Origin', 'https://www.newspulse.co.in')
    .set('x-forwarded-proto', 'https')
    .send({ email: 'compat.prod@example.com' });

  assert.strictEqual(otpRes.statusCode, 200);
  assert.ok(Array.isArray(otpRes.headers['set-cookie']));
  assert.ok(otpRes.headers['set-cookie'].some((value) => value.includes('reporter_portal_login_challenge=')));
  assert.ok(otpRes.headers['set-cookie'].some((value) => value.includes('reporter_portal.sid=')));
  assert.ok(otpRes.headers['set-cookie'].every((value) => value.includes('SameSite=None')));
  assert.ok(otpRes.headers['set-cookie'].every((value) => value.includes('Secure')));
  assert.ok(otpRes.headers['set-cookie'].every((value) => value.includes('Domain=.newspulse.co.in')));

  const cookieHeader = otpRes.headers['set-cookie'].map((value) => value.split(';')[0]).join('; ');

  const sessionRes = await request(app)
    .get('/api/reporter-auth/session')
    .set('Host', 'api.newspulse.co.in')
    .set('Origin', 'https://www.newspulse.co.in')
    .set('Cookie', cookieHeader)
    .set('x-forwarded-proto', 'https');

  assert.strictEqual(sessionRes.statusCode, 200);
  assert.strictEqual(sessionRes.body.authenticated, false);
  assert.strictEqual(sessionRes.body.challenge.status, 'pending');
  assert.strictEqual(sessionRes.body.challenge.emailMasked, 'co***@example.com');

  const challengeSessionRes = await request(app)
    .get('/api/reporter-auth/challenge-session')
    .set('Host', 'api.newspulse.co.in')
    .set('Origin', 'https://www.newspulse.co.in')
    .set('Cookie', cookieHeader)
    .set('x-forwarded-proto', 'https');

  assert.strictEqual(challengeSessionRes.statusCode, 200);
  assert.strictEqual(challengeSessionRes.body.challenge.emailMasked, 'co***@example.com');
  assert.strictEqual(challengeSessionRes.body.challenge.status, 'pending');
});

test('reporter-auth compat request-code infers secure shared-domain cookies from an HTTPS frontend origin', async () => {
  reporterDoc.email = 'compat.originhttps@example.com';
  reporterDoc.emailLower = 'compat.originhttps@example.com';

  const otpRes = await request(app)
    .post('/api/reporter-auth/request-code')
    .set('Host', 'api.newspulse.co.in')
    .set('Origin', 'https://www.newspulse.co.in')
    .send({ email: 'compat.originhttps@example.com' });

  assert.strictEqual(otpRes.statusCode, 200);
  assert.ok(Array.isArray(otpRes.headers['set-cookie']));
  assert.ok(otpRes.headers['set-cookie'].some((value) => value.includes('reporter_portal_login_challenge=')));
  assert.ok(otpRes.headers['set-cookie'].some((value) => value.includes('reporter_portal.sid=')));
  assert.ok(otpRes.headers['set-cookie'].every((value) => value.includes('SameSite=None')));
  assert.ok(otpRes.headers['set-cookie'].every((value) => value.includes('Secure')));
  assert.ok(otpRes.headers['set-cookie'].every((value) => value.includes('Domain=.newspulse.co.in')));
});

test('reporter-auth compat request-code keeps cookies host-only on non-newspulse HTTPS hosts', async () => {
  reporterDoc.email = 'compat.render@example.com';
  reporterDoc.emailLower = 'compat.render@example.com';

  const otpRes = await request(app)
    .post('/api/reporter-auth/request-code')
    .set('Host', 'newspulse-backend.onrender.com')
    .set('Origin', 'https://www.newspulse.co.in')
    .set('x-forwarded-proto', 'https')
    .send({ email: 'compat.render@example.com' });

  assert.strictEqual(otpRes.statusCode, 200);
  assert.ok(Array.isArray(otpRes.headers['set-cookie']));
  assert.ok(otpRes.headers['set-cookie'].some((value) => value.includes('reporter_portal_login_challenge=')));
  assert.ok(otpRes.headers['set-cookie'].some((value) => value.includes('reporter_portal.sid=')));
  assert.ok(otpRes.headers['set-cookie'].every((value) => value.includes('SameSite=None')));
  assert.ok(otpRes.headers['set-cookie'].every((value) => value.includes('Secure')));
  assert.ok(otpRes.headers['set-cookie'].every((value) => !value.includes('Domain=')));

  const cookieHeader = otpRes.headers['set-cookie'].map((value) => value.split(';')[0]).join('; ');

  const sessionRes = await request(app)
    .get('/api/reporter-auth/session')
    .set('Host', 'newspulse-backend.onrender.com')
    .set('Origin', 'https://www.newspulse.co.in')
    .set('Cookie', cookieHeader)
    .set('x-forwarded-proto', 'https');

  assert.strictEqual(sessionRes.statusCode, 200);
  assert.strictEqual(sessionRes.body.authenticated, false);
  assert.strictEqual(sessionRes.body.challenge.status, 'pending');
  assert.strictEqual(sessionRes.body.challenge.emailMasked, 'co***@example.com');
});

test('reporter portal email change requires re-login after verification', async () => {
  process.env.REPORTER_OTP_RESEND_COOLDOWN_MS = '0';
  try {
    reporterDoc.email = 'emailchange@example.com';
    reporterDoc.emailLower = 'emailchange@example.com';

    const otpRes = await request(app)
      .post('/api/reporter-portal/auth/request-login-otp')
      .send({ email: 'emailchange@example.com' });
    const verifyRes = await request(app)
      .post('/api/reporter-portal/auth/verify-login-otp')
      .send({ email: 'emailchange@example.com', otp: otpRes.body.devCode });

    assert.strictEqual(verifyRes.statusCode, 200);
    const token = verifyRes.body.token;

    const requestChangeRes = await request(app)
      .post('/api/reporter-portal/profile/email/request-change')
      .set('Authorization', `Bearer ${token}`)
      .send({ email: 'reporter.new@example.com' });

    assert.strictEqual(requestChangeRes.statusCode, 200);
    assert.strictEqual(requestChangeRes.body.ok, true);
    assert.strictEqual(reporterDoc.pendingPortalEmail, 'reporter.new@example.com');
    assert.ok(requestChangeRes.body.devCode);

    const confirmRes = await request(app)
      .post('/api/reporter-portal/profile/email/confirm-change')
      .set('Authorization', `Bearer ${token}`)
      .send({ email: 'reporter.new@example.com', otp: requestChangeRes.body.devCode });

    assert.strictEqual(confirmRes.statusCode, 200);
    assert.strictEqual(confirmRes.body.ok, true);
    assert.strictEqual(confirmRes.body.reverifyRequired, true);
    assert.strictEqual(reporterDoc.email, 'reporter.new@example.com');
    assert.strictEqual(reporterDoc.emailLower, 'reporter.new@example.com');
    assert.strictEqual(reporterDoc.pendingPortalEmail, null);
    assert.strictEqual(reporterDoc.portalAuthVersion, 1);

    const oldSessionRes = await request(app)
      .get('/api/reporter-portal/auth/session')
      .set('Authorization', `Bearer ${token}`);

    assert.strictEqual(oldSessionRes.body.code, 'REPORTER_SESSION_MISSING');

    const newOtpRes = await request(app)
      .post('/api/reporter-portal/auth/request-login-otp')
      .send({ email: 'reporter.new@example.com' });

    assert.strictEqual(newOtpRes.statusCode, 200);
    const newVerifyRes = await request(app)
      .post('/api/reporter-portal/auth/verify-login-otp')
      .send({ email: 'reporter.new@example.com', otp: newOtpRes.body.devCode });

    assert.strictEqual(newVerifyRes.statusCode, 200);
    assert.strictEqual(newVerifyRes.body.reporter.email, 'reporter.new@example.com');
  } finally {
    process.env.REPORTER_OTP_RESEND_COOLDOWN_MS = '0';
  }
});

test('reporter portal login normalizes mixed-case email and still loads reporter submissions', async () => {
  reporterDoc.email = 'mixed@example.com';
  reporterDoc.emailLower = 'mixed@example.com';
  submissionStore = [
    {
      ...submissionStore[0],
      reporterId: reporterDoc._id,
      reporterEmail: 'mixed@example.com',
      reporterEmailNorm: 'mixed@example.com',
      email: 'mixed@example.com',
      submittedByEmail: 'mixed@example.com',
      contact: { email: 'mixed@example.com', name: 'Reporter One' },
    },
    {
      ...submissionStore[1],
      reporterId: reporterDoc._id,
      reporterEmail: 'mixed@example.com',
      reporterEmailNorm: 'mixed@example.com',
      email: 'mixed@example.com',
      contactEmail: 'mixed@example.com',
      contact: { email: 'mixed@example.com', name: 'Reporter One' },
    },
  ];

  const otpRes = await request(app)
    .post('/api/reporter-portal/auth/request-login-otp')
    .send({ email: ' Mixed@Example.com ' });

  assert.strictEqual(otpRes.statusCode, 200);
  assert.strictEqual(otpRes.body.ok, true);

  const verifyRes = await request(app)
    .post('/api/reporter-portal/auth/verify-login-otp')
    .send({ email: ' Mixed@Example.com ', otp: otpRes.body.devCode });

  assert.strictEqual(verifyRes.statusCode, 200);
  assert.strictEqual(verifyRes.body.reporter.email, 'mixed@example.com');

  const submissionsRes = await request(app)
    .get('/api/reporter-portal/submissions')
    .set('Authorization', `Bearer ${verifyRes.body.token}`);

  assert.strictEqual(submissionsRes.statusCode, 200);
  assert.strictEqual(submissionsRes.body.total, 2);
  assert.strictEqual(submissionsRes.body.items.length, 2);
});

test('reporter portal submissions returns 200 with empty items for verified reporter with zero records', async () => {
  reporterDoc.email = 'empty@example.com';
  reporterDoc.emailLower = 'empty@example.com';
  submissionStore = [];

  const otpRes = await request(app)
    .post('/api/reporter-portal/auth/request-login-otp')
    .send({ email: 'empty@example.com' });

  const verifyRes = await request(app)
    .post('/api/reporter-portal/auth/verify-login-otp')
    .send({ email: 'empty@example.com', otp: otpRes.body.devCode });

  const submissionsRes = await request(app)
    .get('/api/reporter-portal/submissions')
    .set('Authorization', `Bearer ${verifyRes.body.token}`);

  assert.strictEqual(submissionsRes.statusCode, 200);
  assert.deepStrictEqual(submissionsRes.body.items, []);
  assert.strictEqual(submissionsRes.body.total, 0);
  assert.strictEqual(submissionsRes.body.meta.total, 0);
});

test('reporter portal requires a persisted account even after verification', async () => {
  const otpRes = await request(app)
    .post('/api/reporter-portal/auth/request-login-otp')
    .send({ email: 'reporter@example.com' });

  const verifyRes = await request(app)
    .post('/api/reporter-portal/auth/verify-login-otp')
    .send({ email: 'reporter@example.com', otp: otpRes.body.devCode });

  reporterDoc = null;

  const submissionsRes = await request(app)
    .get('/api/reporter-portal/submissions')
    .set('Authorization', `Bearer ${verifyRes.body.token}`);

  assert.strictEqual(submissionsRes.statusCode, 401);
  assert.strictEqual(submissionsRes.body.code, 'REPORTER_SESSION_MISSING');
  assert.strictEqual(submissionsRes.body.items, undefined);
});

test('reporter portal request-code returns stable unavailable code when transporter is not configured', async () => {
  const originalEmailMode = process.env.EMAIL_MODE;
  const originalRender = process.env.RENDER;

  reporterDoc.email = 'unavailable@example.com';
  reporterDoc.emailLower = 'unavailable@example.com';

  process.env.EMAIL_MODE = 'stub';
  process.env.RENDER = '1';

  try {
    const otpRes = await request(app)
      .post('/api/reporter-portal/auth/request-login-otp')
      .send({ email: 'unavailable@example.com' });

    assert.strictEqual(otpRes.statusCode, 503);
    assert.strictEqual(otpRes.body.code, 'REPORTER_EMAIL_UNAVAILABLE');
    assert.strictEqual(otpRes.body.backendCode, 'MAILER_NOT_CONFIGURED');
    assert.strictEqual(Object.prototype.hasOwnProperty.call(otpRes.body, 'developmentCode'), false);
    assert.strictEqual(Object.prototype.hasOwnProperty.call(otpRes.body, 'devCode'), false);
    assert.ok(otpRes.body.traceId);
    assert.strictEqual(otpRes.headers['x-reporter-auth-trace'], otpRes.body.traceId);
  } finally {
    if (originalEmailMode === undefined) delete process.env.EMAIL_MODE;
    else process.env.EMAIL_MODE = originalEmailMode;
    if (originalRender === undefined) delete process.env.RENDER;
    else process.env.RENDER = originalRender;
  }
});

test('local reporter OTP uses response-only development delivery even when SMTP env is present', async () => {
  reporterDoc.email = 'local-stub@example.com';
  reporterDoc.emailLower = 'local-stub@example.com';

  const envKeys = ['EMAIL_MODE', 'SMTP_SERVICE', 'SMTP_USER', 'SMTP_PASS', 'EMAIL_FROM'];
  const previousEnv = Object.fromEntries(envKeys.map((key) => [key, process.env[key]]));
  const originalConsoleLog = console.log;
  const logs = [];

  delete process.env.EMAIL_MODE;
  process.env.SMTP_SERVICE = 'gmail';
  process.env.SMTP_USER = 'production-mailbox@example.com';
  process.env.SMTP_PASS = 'production-password-placeholder';
  process.env.EMAIL_FROM = 'NewsPulse <production-mailbox@example.com>';

  console.log = (...args) => {
    logs.push(args);
    if (args[0] === '[reporter-auth][request-code][final]') return;
    if (args[0] === '[EMAIL][transporter-init]') return;
  };

  try {
    const otpRes = await request(app)
      .post('/api/reporter-portal/auth/request-login-otp')
      .send({ email: 'local-stub@example.com' });

    assert.strictEqual(otpRes.statusCode, 200);
    assert.strictEqual(otpRes.body.ok, true);
    assert.strictEqual(otpRes.body.delivery, 'development');
    assert.match(otpRes.body.developmentCode, /^\d{6}$/);
    assert.ok(otpRes.body.devCode);
    assert.strictEqual(otpRes.body.devCode, otpRes.body.developmentCode);
    assert.equal(logs.some((entry) => entry[0] === '[EMAIL][stub-send]'), false);
    assert.equal(logs.some((entry) => entry[0] === '[EMAIL][transporter-init]'), false);

    const verifyRes = await request(app)
      .post('/api/reporter-portal/auth/verify-login-otp')
      .send({ email: 'local-stub@example.com', otp: otpRes.body.developmentCode });

    assert.strictEqual(verifyRes.statusCode, 200);
    assert.strictEqual(verifyRes.body.ok, true);

    const finalLog = logs.find((entry) => entry[0] === '[reporter-auth][request-code][final]')?.[1];
    assert.ok(finalLog);
    assert.strictEqual(finalLog.sendMethod, 'development-response');
  } finally {
    console.log = originalConsoleLog;
    for (const key of envKeys) {
      if (previousEnv[key] === undefined) delete process.env[key];
      else process.env[key] = previousEnv[key];
    }
  }
});

test('production reporter OTP invokes real delivery path and never exposes development code', async () => {
  reporterDoc.email = 'prod-delivery@example.com';
  reporterDoc.emailLower = 'prod-delivery@example.com';

  const envKeys = [
    'RENDER',
    'EMAIL_MODE',
    'REPORTER_OTP_EMAIL_PROVIDER',
    'REPORTER_OTP_RESEND_API_KEY',
    'REPORTER_OTP_RESEND_FROM',
  ];
  const previousEnv = Object.fromEntries(envKeys.map((key) => [key, process.env[key]]));
  const originalConsoleLog = console.log;
  const originalConsoleError = console.error;
  const originalAxiosPost = axios.post;
  const logs = [];
  let resendPayload = null;

  process.env.RENDER = '1';
  delete process.env.EMAIL_MODE;
  process.env.REPORTER_OTP_EMAIL_PROVIDER = 'resend';
  process.env.REPORTER_OTP_RESEND_API_KEY = 're_test_reporter_scope';
  process.env.REPORTER_OTP_RESEND_FROM = 'NewsPulse Reporter <reporter@example.com>';

  console.log = (...args) => { logs.push(args); };
  console.error = (...args) => { logs.push(args); };
  axios.post = async (_url, payload) => {
    resendPayload = payload;
    return { status: 200, statusText: 'OK', data: { id: 'email-test-1' } };
  };

  try {
    const otpRes = await request(app)
      .post('/api/reporter-portal/auth/request-login-otp')
      .send({ email: 'prod-delivery@example.com' });

    assert.strictEqual(otpRes.statusCode, 200);
    assert.strictEqual(otpRes.body.ok, true);
    assert.strictEqual(otpRes.body.delivery, 'email');
    assert.strictEqual(Object.prototype.hasOwnProperty.call(otpRes.body, 'developmentCode'), false);
    assert.strictEqual(Object.prototype.hasOwnProperty.call(otpRes.body, 'devCode'), false);
    assert.ok(resendPayload);
    assert.deepStrictEqual(resendPayload.to, ['prod-delivery@example.com']);

    const otpMatch = String(resendPayload.text || '').match(/\b\d{6}\b/);
    assert.ok(otpMatch);
    const sentOtp = otpMatch[0];
    const serializedLogs = logs.map((entry) => entry.map((value) => typeof value === 'string' ? value : JSON.stringify(value)).join(' ')).join('\n');
    assert.strictEqual(serializedLogs.includes(sentOtp), false);
  } finally {
    console.log = originalConsoleLog;
    console.error = originalConsoleError;
    axios.post = originalAxiosPost;
    for (const key of envKeys) {
      if (previousEnv[key] === undefined) delete process.env[key];
      else process.env[key] = previousEnv[key];
    }
  }
});

test('reporter-auth compat request-code returns traceable validation failures on proxy-shaped requests', async () => {
  const res = await request(app)
    .post('/api/reporter-auth/request-code')
    .set('Host', 'newspulse-backend.onrender.com')
    .set('Origin', 'https://www.newspulse.co.in')
    .set('x-forwarded-host', 'www.newspulse.co.in')
    .set('x-forwarded-proto', 'https')
    .set('x-vercel-id', 'iad1::debug-trace-123')
    .send({ email: '' });

  assert.strictEqual(res.statusCode, 400);
  assert.strictEqual(res.body.code, 'EMAIL_REQUIRED');
  assert.strictEqual(res.body.backendCode, 'EMAIL_REQUIRED');
  assert.ok(res.body.traceId);
  assert.strictEqual(res.headers['x-reporter-auth-trace'], res.body.traceId);
});

test('reporter portal request-code success returns traceId without regressing localhost flow', async () => {
  reporterDoc.email = 'trace-success@example.com';
  reporterDoc.emailLower = 'trace-success@example.com';

  const originalConsoleLog = console.log;
  const finalLogs = [];

  console.log = (...args) => {
    if (args[0] === '[reporter-auth][request-code][final]' && args[1] && typeof args[1] === 'object') {
      finalLogs.push(args[1]);
    }
  };

  try {
    const otpRes = await request(app)
      .post('/api/reporter-portal/auth/request-login-otp')
      .send({ email: 'trace-success@example.com' });

    assert.strictEqual(otpRes.statusCode, 200);
    assert.strictEqual(otpRes.body.ok, true);
    assert.ok(otpRes.body.traceId);
    assert.strictEqual(otpRes.headers['x-reporter-auth-trace'], otpRes.body.traceId);
    assert.ok(otpRes.body.devCode);

    const finalLog = finalLogs[0];
    assert.ok(finalLog);
    assert.strictEqual(finalLog.returnedStatusCode, 200);
    assert.strictEqual(finalLog.code, 'OTP_REQUEST_ACCEPTED');
    assert.strictEqual(finalLog.phase, 'send-email');
    assert.strictEqual(finalLog.sendMethod, 'development-response');
  } finally {
    console.log = originalConsoleLog;
  }
});

test('reporter-auth request-code logs duplicate arrivals without changing stable success response', async () => {
  reporterDoc.email = 'duplicate-window@example.com';
  reporterDoc.emailLower = 'duplicate-window@example.com';

  const originalConsoleLog = console.log;
  const requestCodeLogs = [];

  console.log = (...args) => {
    if (args[0] === '[reporter-auth][request-code]' && args[1] && typeof args[1] === 'object') {
      requestCodeLogs.push(args[1]);
    }
  };

  try {
    const firstRes = await request(app)
      .post('/api/reporter-auth/request-code')
      .set('Host', 'newspulse-backend.onrender.com')
      .set('Origin', 'https://www.newspulse.co.in')
      .set('x-forwarded-host', 'www.newspulse.co.in')
      .set('x-forwarded-proto', 'https')
      .send({ email: 'duplicate-window@example.com' });

    const secondRes = await request(app)
      .post('/api/reporter-auth/request-code')
      .set('Host', 'newspulse-backend.onrender.com')
      .set('Origin', 'https://www.newspulse.co.in')
      .set('x-forwarded-host', 'www.newspulse.co.in')
      .set('x-forwarded-proto', 'https')
      .send({ email: 'duplicate-window@example.com' });

    assert.strictEqual(firstRes.statusCode, 200);
    assert.strictEqual(secondRes.statusCode, 200);
    assert.ok(firstRes.body.traceId);
    assert.ok(secondRes.body.traceId);

    const duplicateLog = requestCodeLogs.find((entry) => entry.action === 'duplicate-window-detected');
    assert.ok(duplicateLog);
    assert.strictEqual(duplicateLog.requestBurstDuplicate, true);
    assert.strictEqual(duplicateLog.requestBurstCount, 2);
    assert.strictEqual(duplicateLog.returnedStatusCode, null);
  } finally {
    console.log = originalConsoleLog;
  }
});

test('reporter portal request-code creates a reporter profile when email is valid but no prior profile exists', async () => {
  reporterDoc = null;
  submissionStore = [];

  const otpRes = await request(app)
    .post('/api/reporter-portal/auth/request-login-otp')
    .send({ email: 'new.reporter@example.com' });

  assert.strictEqual(otpRes.statusCode, 200);
  assert.strictEqual(otpRes.body.ok, true);
  assert.ok(reporterDoc);
  assert.strictEqual(reporterDoc.email, 'new.reporter@example.com');

  const verifyRes = await request(app)
    .post('/api/reporter-portal/auth/verify-login-otp')
    .send({ email: 'new.reporter@example.com', otp: otpRes.body.devCode });

  assert.strictEqual(verifyRes.statusCode, 200);
  assert.strictEqual(verifyRes.body.reporter.email, 'new.reporter@example.com');
});

test('reporter session endpoint returns stable missing-session code when auth is absent', async () => {
  const res = await request(app)
    .get('/api/reporter-auth/session');

  assert.strictEqual(res.statusCode, 401);
  assert.strictEqual(res.body.code, 'SESSION_EXPIRED');
});

test('reporter reads separate approval, CMS handoff, and verified publication without exposing editorial IDs', async () => {
  const owner = submissionStore[1];
  const sourceId = '507f1f77bcf86cd7994390aa';
  Object.assign(owner, { linkedArticleId: sourceId, articleId: sourceId, publishedAt: new Date(), editorialNotes: 'staff-only' });
  const source = { _id: sourceId, sourceArticleId: sourceId, communityReportId: owner._id, translationKey: 'report',
    language: 'en', originalLang: 'en', status: 'draft', source: 'community', slug: 'private-cms-slug' };
  newsStore.push(source);

  const otpRes = await request(app)
    .post('/api/reporter-portal/auth/request-login-otp')
    .send({ email: 'reporter@example.com' });

  const verifyRes = await request(app)
    .post('/api/reporter-portal/auth/verify-login-otp')
    .send({ email: 'reporter@example.com', otp: otpRes.body.devCode });

  assert.strictEqual(verifyRes.statusCode, 200);
  const get = url => request(app).get(url).set('Authorization', `Bearer ${verifyRes.body.token}`);
  const dashboardRes = await get('/api/reporter-portal/dashboard/summary');

  assert.strictEqual(dashboardRes.statusCode, 200);
  assert.deepStrictEqual(dashboardRes.body.summary, {
    totalSubmissions: 2,
    received: 1,
    pending: 0,
    approved: 1,
    rejected: 0,
    published: 0,
  });

  const publishedRes = await get('/api/reporter-portal/submissions?status=published');
  assert.strictEqual(publishedRes.statusCode, 200);
  assert.strictEqual(publishedRes.body.total, 0);
  for (const url of ['/api/reporter-portal/submissions?status=approved&publicationStatus=draft',
    '/api/reporter-auth/submissions?status=approved&publicationStatus=draft',
    '/api/community-reporter/my-stories?publicationStatus=draft', '/api/community-reporter/reporter-stories?publicationStatus=draft',
    `/api/reporter-portal/submissions/${owner._id}`, `/api/reporter-auth/submissions/${owner._id}`]) {
    const res = await get(url);
    assert.strictEqual(res.statusCode, 200, url);
    const dto = res.body.item || (res.body.items || res.body.stories)[0];
    assert.strictEqual(dto.id, owner._id);
    assert.strictEqual(dto.reviewStatus, 'APPROVED');
    assert.strictEqual(dto.portalStatus, 'APPROVED');
    assert.strictEqual(dto.publicationStatus, 'draft');
    assert.strictEqual(dto.isPublished, false);
    assert.strictEqual(dto.publicUrl, null);
    assert.deepStrictEqual(dto.editions, []);
    assert.doesNotMatch(JSON.stringify(res.body), /articleId|private-cms-slug|editorialNotes|staff-only|507f1f77bcf86cd7994390aa/i);
  }

  source.status = 'published';
  assert.strictEqual((await get('/api/reporter-auth/submissions?status=published')).body.total, 0); // CMS alone
  copyStore.push({ _id: '507f1f77bcf86cd7994390bb', sourceNewsId: sourceId, sourceArticleId: sourceId,
    language: 'en', translationKey: 'report', status: 'published' });
  const publicList = await get('/api/reporter-auth/submissions?status=approved&publicationStatus=published');
  assert.strictEqual(publicList.body.total, 1);
  assert.strictEqual(publicList.body.items[0].portalStatus, 'PUBLISHED');
  assert.strictEqual(publicList.body.items[0].reviewStatus, 'APPROVED');
  assert.strictEqual(publicList.body.items[0].publicUrl, `/api/public/news/${sourceId}?lang=en`);
  for (const internal of ['publicArticleId', 'publicSlug', 'publicSlugs', 'publishedAt', 'articleId', 'linkedArticleId']) {
    assert.strictEqual(Object.hasOwn(publicList.body.items[0], internal), false);
  }
  const stats = await get('/api/reporter-portal/submissions/stats');
  assert.strictEqual(stats.body.summary.approved, 1);
  assert.strictEqual(stats.body.summary.published, 1);
  assert.strictEqual(stats.body.publicationBreakdown.published, 1);
  source.status = 'deleted';
  assert.strictEqual((await get('/api/reporter-portal/submissions?status=published')).body.total, 0);

  // Legacy handoff markers still lock a reporter's edit even when they are not publication proof.
  owner.status = 'NEEDS_REVISION';
  newsStore.length = 0;
  const hidden = await get(`/api/reporter-portal/submissions/${owner._id}`);
  assert.strictEqual(hidden.body.item.publicationStatus, 'unverified');
  assert.strictEqual(hidden.body.item.canEdit, false);
  assert.strictEqual((await request(app).patch(`/api/reporter-portal/submissions/${owner._id}`)
    .set('Authorization', `Bearer ${verifyRes.body.token}`).send({ headline: 'Not editable' })).statusCode, 409);
  assert.strictEqual(owner.headline, 'Approved Story');
});

test('reporter portal ownership lookup ignores email-only records and uses account ids', async () => {
  submissionStore.push({
    _id: '507f1f77bcf86cd799439099',
    reporterId: null,
    reporterEmail: 'Reporter@Example.com',
    reporterEmailNorm: undefined,
    email: 'Reporter@Example.com',
    headline: 'Legacy Mixed Case',
    body: 'Legacy body',
    category: 'district',
    status: 'APPROVED',
    createdAt: new Date('2026-04-05T09:30:00.000Z'),
    updatedAt: new Date('2026-04-05T09:30:00.000Z'),
    isDeleted: false,
    contact: { email: 'Reporter@Example.com', name: 'Reporter One' },
    attachments: [],
  });
  submissionStore.push({
    _id: '507f1f77bcf86cd799439098',
    submittedByAccountId: reporterDoc._id,
    reporterAccountId: reporterDoc._id,
    reporterId: '507f191e810c19729de860ff',
    reporterEmail: 'other-email@example.com',
    reporterEmailNorm: 'other-email@example.com',
    email: 'other-email@example.com',
    headline: 'Account Linked Story',
    body: 'Account linked body',
    category: 'district',
    status: 'APPROVED',
    createdAt: new Date('2026-04-05T09:45:00.000Z'),
    updatedAt: new Date('2026-04-05T09:45:00.000Z'),
    isDeleted: false,
    contact: { email: 'other-email@example.com', name: 'Reporter One' },
    attachments: [],
  });

  const otpRes = await request(app)
    .post('/api/reporter-portal/auth/request-login-otp')
    .send({ email: 'reporter@example.com' });

  const verifyRes = await request(app)
    .post('/api/reporter-portal/auth/verify-login-otp')
    .send({ email: 'reporter@example.com', otp: otpRes.body.devCode });

  const submissionsRes = await request(app)
    .get('/api/reporter-portal/submissions')
    .set('Authorization', `Bearer ${verifyRes.body.token}`);

  assert.strictEqual(submissionsRes.statusCode, 200);
  assert.strictEqual(submissionsRes.body.total, 3);
  assert.ok(submissionsRes.body.items.some((item) => item.id === '507f1f77bcf86cd799439098'));
  assert.ok(!submissionsRes.body.items.some((item) => item.id === '507f1f77bcf86cd799439099'));
});