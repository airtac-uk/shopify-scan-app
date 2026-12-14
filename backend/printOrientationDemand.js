function getPrintOrientationDemand({ db, shop, getQueueOrientationKeys, getPendingParts }) {
  const normalizedShop = String(shop || '').trim();
  const skus = new Set();
  const projectIds = new Set();
  const projectRevisions = new Map();
  if (!normalizedShop) return { skus, projectIds, projectRevisions };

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
    SELECT id, revision, manifestJson FROM preform_projects WHERE shop = ? AND status NOT IN ('released', 'returned')
  `).all(normalizedShop)) {
    projectIds.add(String(project.id));
    projectRevisions.set(String(project.id), Number(project.revision));
    const manifest = JSON.parse(project.manifestJson);
    // Queued source cards are covered by the live queue above. An old source
    // snapshot must not keep a deleted job urgent. Missing overstock can still
    // need an orientation before it has its own fitted print-list entry.
    const pendingStock = getPendingParts(manifest).filter(part => part.purpose === 'overstock')
      .map(part => ({ ...part, sourceType: part.sourceType || (part.customFileUrl ? 'custom' : 'catalog') }));
    getQueueOrientationKeys(pendingStock).forEach(sku => skus.add(sku));
  }
  return { skus, projectIds, projectRevisions };
}

module.exports = { getPrintOrientationDemand };
