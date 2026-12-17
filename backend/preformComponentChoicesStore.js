const { getPreformComponentSourceSignature, resolvePreformComponentQuantities } = require('./preformComponentSelection');
const skuKey = value => String(value || '').trim().toUpperCase();
const stale = () => Object.assign(new Error('A print queue card changed. Review its current sub-SKU quantities again.'),
  { status: 409, code: 'PREFORM_COMPONENT_SELECTION_STALE' });

function createPreformComponentChoicesStore(db, { now = () => new Date() } = {}) {
  db.exec(`CREATE TABLE IF NOT EXISTS preform_component_choices (
    shop TEXT NOT NULL,queueItemId INTEGER NOT NULL,sourceSignature TEXT NOT NULL,choicesJson TEXT NOT NULL,
    confirmedBy TEXT,confirmedAt TEXT NOT NULL,PRIMARY KEY(shop,queueItemId)
  )`);
  const rowItem = row => ({ id: row.id, sku: row.sku, rootSku: row.rootSku, parentSku: row.parentSku,
    sourceType: row.sourceType, customFileName: row.customFileName, customFileUrl: row.customFileUrl,
    quantity: row.quantity, childItems: JSON.parse(row.childItemsJson || '[]') });
  const readCard = (shop, id) => db.prepare('SELECT * FROM print_queue_items WHERE shop=? AND id=? AND removedAt IS NULL').get(shop, id);
  return {
    getPreformComponentChoices({ shop, items = [] }) {
      const wanted = new Map(items.map(item => [Number(item.id), item])), result = {};
      if (!wanted.size) return result;
      const saved = db.prepare(`SELECT c.*,q.*
        FROM preform_component_choices c JOIN print_queue_items q ON q.shop=c.shop AND q.id=c.queueItemId
        WHERE c.shop=? AND q.removedAt IS NULL`).all(shop);
      for (const row of saved) {
        const item = wanted.get(Number(row.queueItemId));
        if (!item || getPreformComponentSourceSignature(item) !== row.sourceSignature
          || getPreformComponentSourceSignature(rowItem(row)) !== row.sourceSignature) continue;
        for (const choice of JSON.parse(row.choicesJson)) {
          const child = item.childItems?.[choice.index];
          if (!child || skuKey(child.sku) !== choice.sku || !Number.isSafeInteger(choice.quantity)
            || choice.quantity < 0 || choice.quantity > Number(child.quantity)) continue;
          result[JSON.stringify([Number(item.id), choice.index, choice.sku])] = choice.quantity;
        }
      }
      return result;
    },
    savePreformComponentChoices({ shop, items = [], review, selection, userId }) {
      const chosen = resolvePreformComponentQuantities({ review, selection });
      const candidates = new Map((review.groups || []).flatMap(group => group.parts || []).map(part => [part.key, part]));
      return db.transaction(() => {
        const confirmedAt = new Date(now()).toISOString();
        let savedItemCount = 0, savedComponentCount = 0;
        const hasReservations = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='preform_project_items'").get();
        const reservation = hasReservations ? db.prepare('SELECT 1 FROM preform_project_items WHERE shop=? AND queueItemId=?') : null;
        const save = db.prepare(`INSERT INTO preform_component_choices
          (shop,queueItemId,sourceSignature,choicesJson,confirmedBy,confirmedAt) VALUES(?,?,?,?,?,?)
          ON CONFLICT(shop,queueItemId) DO UPDATE SET sourceSignature=excluded.sourceSignature,
          choicesJson=excluded.choicesJson,confirmedBy=excluded.confirmedBy,confirmedAt=excluded.confirmedAt`);
        for (const item of items) {
          const choices = (item.childItems || []).flatMap((child, index) => {
            const key = JSON.stringify([Number(item.id), index, skuKey(child.sku)]);
            return candidates.has(key) ? [{ index, sku: skuKey(child.sku), quantity: chosen.get(key) }] : [];
          });
          if (!choices.length) continue;
          const row = readCard(shop, Number(item.id));
          const signature = getPreformComponentSourceSignature(item);
          if (!row || row.stageKey !== 'needs_printed' || reservation?.get(shop, Number(item.id))
            || getPreformComponentSourceSignature(rowItem(row)) !== signature) throw stale();
          save.run(shop, Number(item.id), signature, JSON.stringify(choices), userId == null ? null : String(userId), confirmedAt);
          savedItemCount++; savedComponentCount += choices.length;
        }
        return { savedItemCount, savedComponentCount, confirmedAt };
      }).immediate();
    },
  };
}

module.exports = { createPreformComponentChoicesStore };
