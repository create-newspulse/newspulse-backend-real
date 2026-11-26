const assert = require('node:assert/strict');
const { matches } = require('./editorialLifecycleFixture');
const CommunitySubmission = require('../../models/CommunitySubmission');
const News = require('../../models/News');
const Article = require('../../models/Article');
const YouthPulseSubmission = require('../../models/YouthPulseSubmission');
const directory = require('../../services/reporterContactService');
const network = require('../../services/reporterIdentityResolution.service');

// Add raw BSON reads and the submission serialization point to the existing
// transaction fixture. Keep the handoff/translation/creator policies real.
function installCommunityHandoff(t, state, source) {
  state.rows.CommunitySubmission = [source];
  for (const Model of [CommunitySubmission, News, Article, YouthPulseSubmission]) {
    const rows = () => state.rows[Model.modelName];
    t.mock.method(Model.collection, 'findOne', async (filter, { session }) => {
      assert.ok(session);
      return rows().find(row => matches(row, filter)) || null;
    });
    t.mock.method(Model.collection, 'find', (filter, { session }) => {
      assert.ok(session);
      return { limit: limit => ({ toArray: async () => rows().filter(row => matches(row, filter)).slice(0, limit) }) };
    });
  }
  const query = row => ({ lean: async () => row && { ...row }, then: (resolve, reject) => Promise.resolve(row).then(resolve, reject) });
  t.mock.method(CommunitySubmission, 'findById', id => query(state.rows.CommunitySubmission.find(row => String(row._id) === String(id))));
  t.mock.method(CommunitySubmission, 'findOneAndUpdate', (filter, update, { session }) => {
    assert.ok(session);
    const row = state.rows.CommunitySubmission.find(row => matches(row, filter));
    if (row) {
      Object.assign(row, update.$set);
      for (const key of Object.keys(update.$unset || {})) delete row[key];
    }
    return query(row);
  });
  t.mock.method(News.prototype, 'save', async function ({ session }) {
    assert.ok(session);
    assert.ok(this.isNew);
    await this.validate();
    state.rows.News.push(this.toObject());
    return this;
  });
  return {
    directory: t.mock.method(directory, 'upsertReporterContactFromSubmission', async () => null),
    network: t.mock.method(network, 'resolveAndAttachForSubmission', async () => ({ profileId: source.reporterProfileId })),
    stats: t.mock.method(network, 'updateReporterProfileStatsForStatusChange', async () => ({})),
  };
}

module.exports = { installCommunityHandoff };
