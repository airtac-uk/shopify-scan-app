function getPrintOrientationDemand({ db, shop, getQueueOrientationKeys, getPendingParts }) {
  const normalizedShop = String(shop || '').trim();
  const skus = new Set();
  const projectIds = new Set();
  if (!normalizedShop) return { skus, projectIds };

  const queued = db.prepare(`
    SELECT * FROM print_queue_items
    WHERE shop = ? AND queueKey = 'sls' AND stageKey = 'needs_printed'
      AND removedAt IS NULL AND putAwayAt IS NULL
  `).all(normalizedShop).map(row => ({
    ...row,
    isRework: Boolean(row.isRework),
    childItems: JSON.parse(row.childItemsJson || '[]'),
  }));
  getQueueOrientationKeys(queued).forEach(sku => skus.add(sku));

  for (const project of db.prepare(`
    SELECT id, manifestJson FROM preform_projects WHERE shop = ? AND status != 'released'
  `).all(normalizedShop)) {
    projectIds.add(String(project.id));
    const manifest = JSON.parse(project.manifestJson);
    // Queued source cards are covered by the live queue above. An old source
    // snapshot must not keep a deleted job urgent. Missing overstock can still
    // need an orientation before it has its own fitted print-list entry.
    const pendingStock = getPendingParts(manifest).filter(part => part.purpose === 'overstock')
      .map(part => ({ ...part, sourceType: part.sourceType || (part.customFileUrl ? 'custom' : 'catalog') }));
    getQueueOrientationKeys(pendingStock).forEach(sku => skus.add(sku));
  }
  return { skus, projectIds };
}

module.exports = { getPrintOrientationDemand };
