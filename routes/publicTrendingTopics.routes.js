
const express = require('express');
const mongoose = require('mongoose');
const { createJsonCacheMiddleware, buildTrendingCacheKey, normalizeCacheLang } = require('../lib/cache');

const TrendingTopic = require('../models/TrendingTopic');
const { DEFAULT_TRENDING_TOPICS } = require('../lib/trendingTopics');
const { DESTINATION_POLICY_VERSION, publicShortcut } = require('../lib/trendingTopicDestinations');

const router = express.Router();

function isDbReady() {
  return mongoose.connection && mongoose.connection.readyState === 1;
}

function getDefaultItems() {
  return (DEFAULT_TRENDING_TOPICS || []).map((t, idx) => ({
    key: String(t.key || '').trim().toLowerCase(),
    label: String(t.label || '').trim(),
    href: String(t.href || '').trim(),
    colorKey: String(t.colorKey || '').trim(),
    order: idx,
    enabled: true,
  }));
}

// GET /api/public/trending-topics
router.get('/', createJsonCacheMiddleware({
  ttlSeconds: 45,
  buildKey: (req) => {
    if (!isDbReady()) return null;
    const key = buildTrendingCacheKey(normalizeCacheLang(req.query.lang || req.headers['x-lang'] || req.lang || 'en'));
    return `${key}:destinations-v${DESTINATION_POLICY_VERSION}`;
  },
  shouldCache: ({ statusCode, body }) => statusCode === 200 && body?.success === true && body.data?.source === 'db',
}), async (_req, res) => {
  try {
    res.set('Cache-Control', 'public, max-age=60, stale-while-revalidate=300');

    let items;
    let source = 'default';
    if (isDbReady()) {
      const rows = await TrendingTopic.find({ enabled: true })
        .select('key label href founderOverrideHref colorKey order enabled').sort({ order: 1 }).lean();
      // An empty collection gets in-memory defaults; an intentionally disabled list stays empty.
      if (rows.length || await TrendingTopic.exists({})) {
        items = rows;
        source = 'db';
      }
    }

    return res.status(200).json({
      success: true,
      data: { items: (items ?? getDefaultItems()).map(publicShortcut), source, destinationPolicyVersion: DESTINATION_POLICY_VERSION },
    });
  } catch (e) {
    return res.status(500).json({ success: false, message: e?.message || String(e) });
  }
});

module.exports = router;
