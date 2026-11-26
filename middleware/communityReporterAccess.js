const { requireAdminModule, requireFounderOnly, requireFounderOrAdmin } = require('./adminAuth');

const moduleKey = 'communityReporterQueue';

module.exports = {
  requireQueueAccess: requireAdminModule(moduleKey),
  requireQueueManagement: requireAdminModule(moduleKey, requireFounderOrAdmin),
  requireQueueFounder: requireAdminModule(moduleKey, requireFounderOnly),
};
