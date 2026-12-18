const { applySheetPackingFlags } = require('./printQueueService');

// Refresh file eligibility and outstanding BOM requirements before review.
// Reserved and historical work keeps the exact quantities it was prepared with.
function createPreformQueueRequirementsStore(db, { now = () => new Date() } = {}) {
  return {
    syncPreformQueueRequirements({ shop, skuMap, notesLoaded = false } = {}) {
      const tenant = String(shop || '').trim();
      if (!tenant || !(skuMap instanceof Map)) return { updatedCount: 0 };
      return db.transaction(() => {
        const hasTasks = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='preform_tasks'").get();
        if (hasTasks && db.prepare("SELECT 1 FROM preform_tasks WHERE shop=? AND status IN ('queued','running','recovering') LIMIT 1").get(tenant)) {
          return { updatedCount: 0 };
        }
        const hasReservations = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='preform_project_items'").get();
        const rows = db.prepare(`SELECT q.*, ${hasReservations
          ? 'EXISTS (SELECT 1 FROM preform_project_items p WHERE p.shop=q.shop AND p.queueItemId=q.id)' : '0'} AS reserved
          FROM print_queue_items q WHERE q.shop=? AND q.queueKey='sls'
          AND q.stageKey='needs_printed' AND q.removedAt IS NULL AND q.putAwayAt IS NULL AND q.sourceType='catalog'
          `)
          .all(tenant);
        const update = db.prepare('UPDATE print_queue_items SET childItemsJson=?,requiresModelFile=?,updatedAt=? WHERE shop=? AND id=?');
        let updatedCount = 0;
        for (const row of rows) {
          const children = JSON.parse(row.childItemsJson || '[]');
          const refreshQuantities = notesLoaded === true && !row.reserved;
          const [item] = applySheetPackingFlags({ items: [{ ...row, requiresModelFile: row.requiresModelFile !== 0, childItems: children }],
            skuMap, refreshComponentQuantities: refreshQuantities });
          const corrected = children.map((child, index) => {
            const current = item.childItems[index];
            return { ...child, requiresModelFile: current.requiresModelFile !== false,
              ...(refreshQuantities ? { quantity: current.quantity, quantityMultiplier: current.quantityMultiplier, notes: current.notes } : {}) };
          });
          const encoded = JSON.stringify(corrected);
          const required = item.requiresModelFile !== false ? 1 : 0;
          if (encoded === JSON.stringify(children) && required === row.requiresModelFile) continue;
          update.run(encoded, required, new Date(now()).toISOString(), tenant, row.id); updatedCount++;
        }
        return { updatedCount };
      }).immediate();
    },
  };
}

module.exports = { createPreformQueueRequirementsStore };
