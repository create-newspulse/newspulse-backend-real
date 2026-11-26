const express = require('express');

const { requireQueueAccess, requireQueueManagement } = require('../middleware/communityReporterAccess');
const {
  queueUnresolved,
  queueMissingEmail,
  queueMissingPhone,
  queueMissingLocation,
  listInactiveContributors,
  highContributionUnverified,
  topContributors,
  getReporterDirectory,
  profileDebug,
  addNote,
  createTask,
  backfillProfiles,
  runMergeSuggestions,
} = require('../controllers/adminContributorNetworkController');

const router = express.Router();

// Queues
router.get('/queues/unresolved', requireQueueAccess, queueUnresolved);
router.get('/queues/missing-email', requireQueueAccess, queueMissingEmail);
router.get('/queues/missing-phone', requireQueueAccess, queueMissingPhone);
router.get('/queues/missing-location', requireQueueAccess, queueMissingLocation);

// Lists/insights
router.get('/inactive', requireQueueAccess, listInactiveContributors);
router.get('/insights/high-contribution-unverified', requireQueueAccess, highContributionUnverified);
router.get('/insights/top-contributors', requireQueueAccess, topContributors);

// Reporter Contact Directory (unified reporter-centric dataset)
router.get('/directory', requireQueueAccess, getReporterDirectory);

// CRM primitives
router.get('/profiles/:profileId/debug', requireQueueAccess, profileDebug);
router.post('/profiles/:profileId/notes', requireQueueAccess, addNote);
router.post('/profiles/:profileId/tasks', requireQueueAccess, createTask);

// Founder/Admin ops
router.post('/backfill', requireQueueManagement, backfillProfiles);
router.post('/merge/suggestions/run', requireQueueManagement, runMergeSuggestions);

module.exports = router;
