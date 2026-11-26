const { resolveCommunityStoryPublications } = require('./communityStoryPublication');

const batchSize = 100;
const evidenceProjection = {
  _id: 1, linkedArticleId: 1, articleId: 1, articleSlug: 1, status: 1, isDeleted: 1,
  sourceType: 1, originalLanguage: 1, linkedArticleSlug: 1, publishedAt: 1, desk: 1, intakeSource: 1, submissionType: 1,
};

// The calling directory pipeline chooses the reporting bucket, never a private portal owner.
// Count each selected submission once, irrespective of how many editions are public.
async function publicationCounts(model, prefix, group = { $literal: 'all' }) {
  const linked = { $match: {
    isDeleted: { $ne: true }, status: { $nin: ['trash', 'TRASH', 'deleted', 'DELETED'] },
    $or: [{ linkedArticleId: { $ne: null } }, { articleId: { $ne: null } }],
  } };
  const cursor = model.aggregate([linked, ...prefix, { $project: { ...evidenceProjection, bucket: group } }]).cursor({ batchSize });
  const counts = new Map();
  const consume = async batch => {
    const result = await resolveCommunityStoryPublications(batch);
    for (const doc of batch) {
      if (!result.get(String(doc._id))?.isPublished) continue;
      const k = String(doc.bucket);
      counts.set(k, (counts.get(k) || 0) + 1);
    }
  };
  let batch = [];
  try {
    for await (const doc of cursor) {
      batch.push(doc);
      if (batch.length === batchSize) { await consume(batch); batch = []; }
    }
    if (batch.length) await consume(batch);
  } finally {
    await cursor.close();
  }
  return counts;
}

async function applyGroupedPublicationCounts(model, pipeline, rows) {
  if (!rows.length) return rows;
  const i = pipeline.findIndex(s => s.$group);
  const key = pipeline[i].$group._id;
  const prefix = pipeline.slice(0, i).filter(s => !s.$sort);
  prefix.push({ $match: { [key.slice(1)]: { $in: rows.map(row => row._id) } } });
  const counts = await publicationCounts(model, prefix, key);
  for (const row of rows) row.publishedStories = counts.get(String(row._id)) || 0;
  return rows;
}

async function countPublishedSubmissions(model, match) {
  return (await publicationCounts(model, [{ $match: match }])).get('all') || 0;
}

module.exports = { applyGroupedPublicationCounts, countPublishedSubmissions };
