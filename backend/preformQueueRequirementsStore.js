const { applySheetPackingFlags } = require('./printQueueService');

// Correct outstanding BOM requirements from current sheet notes before review.
// Reserved and historical work keeps the exact quantities it was prepared with.
function createPreformQueueRequirementsStore(db, { now = () => new Date() } = {}) {
  return {
    syncPreformQueueRequirements({ shop, skuMap, notesLoaded = false } = {}) {
      const tenant = String(shop || '').trim();
      if (!tenant || !(skuMap instanceof Map) || notesLoaded !== true) return { updatedCount: 0 };
      return db.transaction(() => {
        const hasTasks = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='preform_tasks'").get();
        if (hasTasks && db.prepare("SELECT 1 FROM preform_tasks WHERE shop=? AND status IN ('queued','running','recovering') LIMIT 1").get(tenant)) {
          return { updatedCount: 0 };
        }
        const hasReservations = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='preform_project_items'").get();
        const rows = db.prepare(`SELECT * FROM print_queue_items q WHERE q.shop=? AND q.queueKey='sls'
          AND q.stageKey='needs_printed' AND q.removedAt IS NULL AND q.putAwayAt IS NULL AND q.sourceType='catalog'
          ${hasReservations ? 'AND NOT EXISTS (SELECT 1 FROM preform_project_items p WHERE p.shop=q.shop AND p.queueItemId=q.id)' : ''}`)
          .all(tenant);
        const update = db.prepare('UPDATE print_queue_items SET childItemsJson=?,updatedAt=? WHERE shop=? AND id=?');
        let updatedCount = 0;
        for (const row of rows) {
          const children = JSON.parse(row.childItemsJson || '[]');
          const [item] = applySheetPackingFlags({ items: [{ ...row, childItems: children }], skuMap, refreshComponentQuantities: true });
          const corrected = children.map((child, index) => {
            const current = item.childItems[index];
            return { ...child, quantity: current.quantity, quantityMultiplier: current.quantityMultiplier, notes: current.notes };
          });
          const encoded = JSON.stringify(corrected);
          if (encoded === JSON.stringify(children)) continue;
          update.run(encoded, new Date(now()).toISOString(), tenant, row.id); updatedCount++;
        }
        return { updatedCount };
      }).immediate();
    },
  };
}

module.exports = { createPreformQueueRequirementsStore };
