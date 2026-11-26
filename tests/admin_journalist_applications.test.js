const test = require('node:test');
const assert = require('node:assert');
const request = require('supertest');

// Ensure server boot skips real Mongo connection
process.env.NODE_ENV = 'test';
process.env.JWT_SECRET = require('node:crypto').randomBytes(32).toString('hex');
test.mock.method(require('dotenv'), 'config', () => ({ parsed: {} }));

const app = require('../server');

// Patch models used by the handler to avoid DB
const ReporterContact = require('../models/ReporterContact');
const CommunitySubmission = require('../models/CommunitySubmission');
const ReporterSession = require('../models/ReporterSession');
const SiteSettings = require('../models/SiteSettings');
const User = require('../models/User');
const mongoose = require('mongoose');
const admin = { _id: '507f1f77bcf86cd799439022', email: 'manager@example.invalid', role: 'admin',
  status: 'active', tokenVersion: 0, moduleAccessStates: { communityReporterQueue: 'enabled' } };
const signed = require('jsonwebtoken').sign({ sub: admin._id, role: admin.role, type: 'access', tokenVersion: 0 }, process.env.JWT_SECRET, { expiresIn: '5m' });
test.beforeEach(t => {
  const state = mongoose.connection.readyState, db = mongoose.connection.db;
  mongoose.connection.db = {}; mongoose.connection.readyState = 1;
  t.after(() => { mongoose.connection.readyState = state; mongoose.connection.db = db; });
  t.mock.method(User, 'findById', id => ({ lean: async () => id === admin._id ? admin : null }));
  t.mock.method(SiteSettings, 'findOne', async () => ({ adminModulePolicy: { version: 1, modulePolicies: { communityReporterQueue: 'available' } } }));
});

// Minimal fake query builder for ReporterContact.find(...).sort().skip().limit().lean()
function makeFindResult(items) {
  return {
    sort() { return this; },
    skip() { return this; },
    limit() { return this; },
    async lean() { return items; },
  };
}

// Provide deterministic data
const fakeContacts = [
  {
    _id: '507f1f77bcf86cd799439011',
    fullName: 'Jane Reporter',
    email: 'jane@example.com',
    phoneFull: '+911234567890',
    cityTownVillage: 'Mumbai',
    stateName: 'MH',
    country: 'India',
    reporterType: 'journalist',
    verificationLevel: 'pending',
    organisationName: 'News Co',
    organisationType: 'digital',
    positionTitle: 'Reporter',
    beatsProfessional: ['politics'],
    yearsExperience: 3,
    languages: ['en'],
    websiteOrPortfolio: null,
    socialLinks: {},
    verifiedBy: null,
    verifiedAt: null,
    createdAt: new Date(),
    updatedAt: new Date(),
  },
];

ReporterContact.find = () => makeFindResult(fakeContacts);
ReporterContact.countDocuments = async () => fakeContacts.length;
CommunitySubmission.countDocuments = async () => 0;

// 401 without auth
test('GET /admin/community/journalist-applications returns 401 when unauthenticated', async () => {
  const res = await request(app)
    .get('/admin/community/journalist-applications?status=pending')
    .send();
  assert.strictEqual(res.statusCode, 401);
});

test('GET /admin/community/journalist-applications returns 200 with a signed cookie for a granted admin', async () => {
  const res = await request(app)
    .get('/admin/community/journalist-applications?status=pending')
    .set('Cookie', 'np_admin_token=' + signed)
    .send();
  assert.strictEqual(res.statusCode, 200);
  assert.ok(res.body.ok === true);
  assert.ok(Array.isArray(res.body.items));
});

test('POST verify records professional verification without reactivating a suspended account', async t => {
  const contactStore = { ...fakeContacts[0], status: 'suspended' };
  t.mock.method(ReporterContact, 'findById', async () => contactStore);
  t.mock.method(ReporterContact, 'findOneAndUpdate', async (filter, update) => {
    assert.equal(filter._id, contactStore._id);
    assert.equal(Object.hasOwn(update.$set, 'status'), false);
    return Object.assign(contactStore, update.$set);
  });
  const res = await request(app)
    .post('/admin/community/journalist-applications/507f1f77bcf86cd799439011/verify')
    .auth(signed, { type: 'bearer' })
    .send();
  assert.strictEqual(res.statusCode, 200);
  assert.ok(res.body.ok === true);
  assert.strictEqual(contactStore.verificationLevel, 'verified');
  assert.strictEqual(contactStore.status, 'suspended');
});

test('POST status can bump ethicsStrikes and change standing in the same write', async t => {
  const contact = { ...fakeContacts[0], ethicsStrikes: 0, status: 'active', portalAuthVersion: 2 };
  t.mock.method(ReporterContact, 'findById', async () => contact);
  const write = t.mock.method(ReporterContact, 'findOneAndUpdate', async (filter, update) => {
    assert.equal(filter._id, contact._id);
    assert.equal(update.$inc.portalAuthVersion, 1);
    assert.equal(update.$inc.ethicsStrikes, 1);
    return { ...contact, ...update.$set, ethicsStrikes: 1, portalAuthVersion: 3, behaviourNotes: [update.$push.behaviourNotes] };
  });
  t.mock.method(ReporterSession, 'updateMany', async () => ({ modifiedCount: 0 }));
  const res = await request(app)
    .post('/admin/community/reporters/507f1f77bcf86cd799439011/status')
    .auth(signed, { type: 'bearer' })
    .send({ status: 'watchlist', addStrike: true, note: 'Test note' });
  assert.strictEqual(res.statusCode, 200);
  assert.ok(res.body.ok === true);
  assert.equal(write.mock.callCount(), 1);
  assert.strictEqual(res.body.contact.status, 'watchlist');
  assert.strictEqual(res.body.contact.ethicsStrikes, 1);
  assert.equal(res.body.contact.behaviourNotes[0].note, 'Test note');
});
