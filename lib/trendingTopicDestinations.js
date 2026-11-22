const DESTINATION_POLICY_VERSION = 1;

// Public display policy, not a classification of who wrote the stored href.
const approved = new Map([
  ['breaking', '/breaking'],
  ['sports', '/sports'],
  ['gold-rates', '/business'],
  ['fuel-prices', '/business'],
  ['weather', '/national'],
  ['gujarat', '/regional/gujarat'],
  ['markets', '/business'],
  ['tech-ai', '/science-technology'],
  ['education', '/youth-pulse'],
]);

function isPublicPath(value) {
  return typeof value === 'string' && value.startsWith('/') && !value.startsWith('//')
    && value === value.trim() && !/[\\\u0000-\u001f\u007f]/u.test(value);
}

function publicShortcut({ _id, key, label, href, colorKey, order, enabled, founderOverrideHref }) {
  const item = { ...(_id == null ? {} : { _id }), key, label, href, colorKey, order, enabled };
  if (founderOverrideHref != null) {
    if (!isPublicPath(founderOverrideHref)) throw new Error('Invalid explicit Trending Topics destination');
    return { ...item, publicHref: founderOverrideHref, destinationSource: 'founder-override' };
  }
  const policyHref = typeof key === 'string' && approved.get(key.trim().toLowerCase());
  if (policyHref) return { ...item, publicHref: policyHref, destinationSource: 'approved-policy' };
  if (isPublicPath(href)) return { ...item, publicHref: href, destinationSource: 'legacy-unclassified' };
  return { ...item, publicHref: `/search?q=${encodeURIComponent(label)}`, destinationSource: 'search-fallback' };
}

module.exports = { DESTINATION_POLICY_VERSION, isPublicPath, publicShortcut };
