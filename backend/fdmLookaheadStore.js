const upper = value => String(value || '').trim().toUpperCase();
const text = (value, limit = 240) => String(value || '').trim().slice(0, limit);
const whole = value => Number.isSafeInteger(value) && value >= 0;
const fail = (message, code = 'FDM_LOOKAHEAD_INVALID', status = 400) => Object.assign(new Error(message), { code, status });
const key = (orderId, sku) => JSON.stringify([orderId, sku]);
const resourceKey = (id, componentKey) => JSON.stringify([Number(id), componentKey]);
function required(value, label) {
  const result = String(value || '').trim();
  if (!result || result.length > 200 || /[\x00-\x1f\x7f]/.test(result)) throw fail(`A valid ${label} is required.`);
  return result;
}
function parse(value) { try { return JSON.parse(value || '[]'); } catch (_) { return []; } }

function createFdmLookaheadStore(db, { createQueueItems, now = () => new Date() } = {}) {
  db.exec(`CREATE TABLE IF NOT EXISTS fdm_lookahead_demands (
    shop TEXT NOT NULL,orderId TEXT NOT NULL,sku TEXT NOT NULL,orderNumber TEXT NOT NULL,
    quantity INTEGER NOT NULL CHECK(quantity > 0),demandType TEXT NOT NULL,title TEXT NOT NULL,
    location TEXT NOT NULL,isRework INTEGER NOT NULL,orderCreatedAt TEXT NOT NULL,
    active INTEGER NOT NULL,firstSeenAt TEXT NOT NULL,lastSeenAt TEXT NOT NULL,inactiveAt TEXT,
    PRIMARY KEY(shop,orderId,sku)
  );
  CREATE TABLE IF NOT EXISTS fdm_lookahead_cards (
    shop TEXT NOT NULL,queueItemId INTEGER NOT NULL,sku TEXT NOT NULL,createdAt TEXT NOT NULL,
    PRIMARY KEY(shop,queueItemId)
  );
  CREATE TABLE IF NOT EXISTS fdm_lookahead_allocations (
    shop TEXT NOT NULL,orderId TEXT NOT NULL,sku TEXT NOT NULL,queueItemId INTEGER NOT NULL,
    componentKey TEXT NOT NULL,quantity INTEGER NOT NULL CHECK(quantity > 0),createdAt TEXT NOT NULL,updatedAt TEXT NOT NULL,
    PRIMARY KEY(shop,orderId,sku,queueItemId,componentKey)
  );
  CREATE TABLE IF NOT EXISTS fdm_lookahead_state (
    shop TEXT PRIMARY KEY,lastScannedAt TEXT,lastAttemptAt TEXT,snapshotStartedAt TEXT,lastError TEXT,summaryJson TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS fdm_lookahead_remainder_closures (
    shop TEXT NOT NULL,queueItemId INTEGER NOT NULL,previousQuantity INTEGER NOT NULL,quantity INTEGER NOT NULL,
    completedBy TEXT NOT NULL,completedAt TEXT NOT NULL,PRIMARY KEY(shop,queueItemId)
  );
  CREATE INDEX IF NOT EXISTS fdm_lookahead_active ON fdm_lookahead_demands(shop,active,sku);
  CREATE INDEX IF NOT EXISTS fdm_lookahead_card_allocations ON fdm_lookahead_allocations(shop,queueItemId);`);
  const timestamp = () => new Date(now()).toISOString();
  const rows = shop => db.prepare('SELECT * FROM fdm_lookahead_demands WHERE shop=? ORDER BY orderCreatedAt,orderId,sku').all(shop);
  const allocations = shop => db.prepare('SELECT * FROM fdm_lookahead_allocations WHERE shop=? ORDER BY createdAt,orderId,queueItemId,componentKey').all(shop);
  const ownedCards = shop => new Set(db.prepare('SELECT queueItemId FROM fdm_lookahead_cards WHERE shop=?').all(shop).map(row => row.queueItemId));
  function resources(shop) {
    const owned = ownedCards(shop);
    const cards = db.prepare(`SELECT * FROM print_queue_items WHERE shop=? AND queueKey='fdm' AND sourceType != 'custom'
      AND ((removedAt IS NULL AND putAwayAt IS NULL) OR id IN
        (SELECT queueItemId FROM fdm_lookahead_allocations WHERE shop=?)) ORDER BY createdAt,id`).all(shop, shop);
    const result = new Map();
    const printed = db.prepare(`SELECT a.componentKey,SUM(a.goodQuantity) AS good,
      SUM(CASE WHEN r.state != 'cleared' THEN a.quantity ELSE 0 END) AS reserved
      FROM fdm_run_allocations a JOIN fdm_runs r ON r.shop=a.shop AND r.id=a.runId
      WHERE a.shop=? AND a.queueItemId=? GROUP BY a.componentKey`);
    const manual = db.prepare('SELECT componentKey,quantity FROM fdm_manual_rework_completions WHERE shop=? AND queueItemId=?');
    for (const card of cards) {
      const output = new Map(printed.all(shop, card.id).map(row => [row.componentKey, row]));
      const rework = new Map(manual.all(shop, card.id).map(row => [row.componentKey, row.quantity]));
      const manualPrinting = card.stageKey === 'in_build'
        && ![...output.values()].some(row => Number(row.good) > 0 || Number(row.reserved) > 0)
        && ![...rework.values()].some(quantity => quantity > 0);
      const children = parse(card.childItemsJson);
      const parts = [{ componentKey: 'root', sku: upper(card.sku), quantity: Number(card.quantity) },
        ...(Array.isArray(children) ? children : []).map((part, index) => ({ componentKey: `child:${index}:${upper(part.sku)}`,
          sku: upper(part.sku), quantity: Number(part.quantity) }))];
      for (const part of parts) {
        if (!part.sku || !whole(part.quantity) || !part.quantity) continue;
        const ledger = output.get(part.componentKey);
        let good = Math.max(0, Number(ledger?.good) || 0) + (Number(rework.get(part.componentKey)) || 0);
        const reserved = manualPrinting ? part.quantity : Math.max(0, Number(ledger?.reserved) || 0);
        // Legacy manually completed cards have no automatic printer ledger.
        if (card.stageKey === 'complete' || card.putAwayAt) good = Math.max(good, part.quantity);
        // Removed targets are not future supply. Only their already produced
        // or irrevocably reserved units can retain old order coverage.
        const capacity = card.removedAt ? Math.min(part.quantity, good + reserved) : part.quantity;
        const modifiable = owned.has(card.id) && part.componentKey === 'root' && parts.length === 1
          && card.stageKey === 'needs_printed' && !card.removedAt && !card.putAwayAt && good === 0 && reserved === 0;
        result.set(resourceKey(card.id, part.componentKey), { ...part, card, capacity, good: Math.min(good, part.quantity),
          reserved, manualPrinting, owned: owned.has(card.id), modifiable,
          reusable: !card.removedAt && !card.putAwayAt && ['needs_printed', 'in_build', 'complete'].includes(card.stageKey) });
      }
    }
    return result;
  }
  function demandInput(input, fallback) {
    if (!Array.isArray(input) || input.length > 100000) throw fail('A complete, bounded FDM demand snapshot is required.');
    const merged = new Map();
    for (const entry of input) {
      const orderId = required(entry?.orderId, 'order ID'), sku = upper(required(entry?.sku, 'part SKU'));
      const quantity = Number(entry.quantity);
      if (!whole(quantity) || quantity < 1 || quantity > 1000000) throw fail('Demand quantities must be positive whole numbers.');
      const demandType = entry.demandType || 'unpicked';
      if (!['unpicked', 'awaiting'].includes(demandType)) throw fail('Demand must be unpicked or awaiting parts.');
      const created = new Date(entry.createdAt || entry.orderCreatedAt || fallback);
      if (!Number.isFinite(created.getTime())) throw fail('A valid order creation time is required.');
      const value = { orderId, sku, quantity, demandType, orderNumber: text(entry.orderNumber || orderId),
        title: text(entry.title || sku), location: text(entry.location), isRework: entry.isRework === true,
        orderCreatedAt: created.toISOString() };
      const id = key(orderId, sku), previous = merged.get(id);
      if (!previous) merged.set(id, value);
      else if (previous.demandType === demandType) {
        previous.quantity += quantity;
        if (previous.quantity > 1000000) throw fail('The combined demand quantity is too large.');
      } else if (demandType === 'awaiting') merged.set(id, value);
    }
    return [...merged.values()].sort((a, b) => a.orderCreatedAt.localeCompare(b.orderCreatedAt)
      || a.orderId.localeCompare(b.orderId) || a.sku.localeCompare(b.sku));
  }
  function notes(demandRows) {
    return `FDM order lookahead: ${demandRows.map(row => `${row.orderNumber} ×${row.quantity}`).join(', ')}`.slice(0, 4000);
  }
  function allowanceMap(shop, resourceMap = resources(shop)) {
    const demands = new Map(rows(shop).map(row => [key(row.orderId, row.sku), row]));
    const totals = new Map();
    for (const allocation of allocations(shop)) {
      const id = resourceKey(allocation.queueItemId, allocation.componentKey), total = totals.get(id) || { active: 0, historical: 0 };
      if (demands.get(key(allocation.orderId, allocation.sku))?.active) total.active += allocation.quantity;
      else total.historical += allocation.quantity;
      totals.set(id, total);
    }
    const result = {};
    for (const part of resourceMap.values()) {
      if (!part.owned) continue;
      const total = totals.get(resourceKey(part.card.id, part.componentKey)) || { active: 0, historical: 0 };
      const available = Math.max(0, part.capacity - part.good - part.reserved);
      const activeCommitted = Math.max(0, part.good + part.reserved - total.historical);
      const remainingAllowed = Math.min(available, Math.max(0, total.active - activeCommitted));
      const committedRequiredQuantity = total.active + Math.min(total.historical, part.good);
      const canCloseRemainder = part.componentKey === 'root' && !part.card.removedAt && !part.card.putAwayAt
        && ['needs_printed', 'in_build'].includes(part.card.stageKey) && part.reserved === 0
        && part.good > 0 && part.capacity > part.good && total.active <= part.good && remainingAllowed === 0;
      result[part.card.id] = { managed: true, lookahead: true, activeRequiredQuantity: total.active,
        committedRequiredQuantity,
        remainingAllowed, excessQuantity: Math.max(0, available - remainingAllowed), redundant: total.active === 0,
        printedQuantity: part.good, canCloseRemainder };
    }
    return result;
  }
  function status(shop) {
    const state = db.prepare('SELECT * FROM fdm_lookahead_state WHERE shop=?').get(shop);
    const summary = state ? JSON.parse(state.summaryJson) : {};
    return { lastScannedAt: state?.lastScannedAt || null, lastAttemptAt: state?.lastAttemptAt || null,
      snapshotStartedAt: state?.snapshotStartedAt || null, error: state?.lastError || null,
      orderCount: 0, requiredQuantity: 0, coveredQuantity: 0, queuedQuantity: 0, uncoveredQuantity: 0,
      addedQuantity: 0, removedQuantity: 0, createdCount: 0, historyScope: null, historyWarning: null, parts: [], ...summary };
  }
  return {
    reconcileFdmLookahead({ shop, demands, scannedAt, snapshotStartedAt, orderCount, createdBy = 'FDM lookahead',
      historyScope = null, historyWarning = null }) {
      const tenant = required(shop, 'shop'), at = new Date(scannedAt || timestamp()).toISOString();
      const started = new Date(snapshotStartedAt || at).toISOString(), normalized = demandInput(demands, at);
      if (typeof createQueueItems !== 'function') throw fail('FDM lookahead queue creation is not configured.', 'FDM_LOOKAHEAD_UNAVAILABLE', 503);
      if (orderCount != null && (!whole(orderCount) || orderCount > 1000000)) throw fail('A valid scanned order count is required.');
      if (historyScope !== null && !['all', 'last_60_days'].includes(historyScope)) throw fail('The Shopify order-history scope is invalid.');
      return db.transaction(() => {
        const oldState = db.prepare('SELECT snapshotStartedAt FROM fdm_lookahead_state WHERE shop=?').get(tenant);
        if (oldState?.snapshotStartedAt && started < oldState.snapshotStartedAt) throw fail('A newer FDM demand snapshot has already been saved.', 'FDM_LOOKAHEAD_STALE', 409);
        db.prepare('UPDATE fdm_lookahead_demands SET active=0,inactiveAt=COALESCE(inactiveAt,?) WHERE shop=?').run(at, tenant);
        const saveDemand = db.prepare(`INSERT INTO fdm_lookahead_demands
          (shop,orderId,sku,orderNumber,quantity,demandType,title,location,isRework,orderCreatedAt,active,firstSeenAt,lastSeenAt,inactiveAt)
          VALUES (?,?,?,?,?,?,?,?,?,?,1,?,?,NULL) ON CONFLICT(shop,orderId,sku) DO UPDATE SET orderNumber=excluded.orderNumber,
          quantity=excluded.quantity,demandType=excluded.demandType,title=excluded.title,location=excluded.location,isRework=excluded.isRework,
          orderCreatedAt=excluded.orderCreatedAt,active=1,lastSeenAt=excluded.lastSeenAt,inactiveAt=NULL`);
        for (const entry of normalized) saveDemand.run(tenant, entry.orderId, entry.sku, entry.orderNumber, entry.quantity,
          entry.demandType, entry.title, entry.location, entry.isRework ? 1 : 0, entry.orderCreatedAt, at, at);
        const allDemands = new Map(rows(tenant).map(row => [key(row.orderId, row.sku), row]));
        const previous = allocations(tenant), resourceMap = resources(tenant), used = new Map(), covered = new Map(), next = new Map();
        let addedQuantity = 0, removedQuantity = 0, createdCount = 0;
        function assign(demand, resource, requested, createdAt = at) {
          if (demand.sku !== resource.sku) return;
          const rk = resourceKey(resource.card.id, resource.componentKey), dk = key(demand.orderId, demand.sku);
          const capacity = Math.max(0, resource.capacity - (used.get(rk) || 0));
          const remaining = demand.active ? Math.max(0, demand.quantity - (covered.get(dk) || 0)) : requested;
          const quantity = Math.min(requested, capacity, remaining);
          if (!quantity) return;
          const ak = JSON.stringify([demand.orderId, demand.sku, resource.card.id, resource.componentKey]);
          const existing = next.get(ak);
          next.set(ak, { orderId: demand.orderId, sku: demand.sku, queueItemId: resource.card.id,
            componentKey: resource.componentKey, quantity: (existing?.quantity || 0) + quantity,
            createdAt: existing?.createdAt || createdAt });
          used.set(rk, (used.get(rk) || 0) + quantity);
          if (demand.active) covered.set(dk, (covered.get(dk) || 0) + quantity);
        }
        // Retired orders consume only physically committed supply, not every
        // unit of an old manual stock target. Its unprinted remainder can
        // cover new orders without adding another batch alongside it.
        const retiredUsed = new Map();
        for (const allocation of previous) {
          const demand = allDemands.get(key(allocation.orderId, allocation.sku));
          const resource = resourceMap.get(resourceKey(allocation.queueItemId, allocation.componentKey));
          if (demand && !demand.active && resource && !resource.modifiable) {
            const rk = resourceKey(resource.card.id, resource.componentKey);
            const budget = Math.max(0, Math.min(resource.capacity, resource.good + resource.reserved) - (retiredUsed.get(rk) || 0));
            const before = used.get(rk) || 0;
            assign(demand, resource, Math.min(allocation.quantity, budget), allocation.createdAt);
            retiredUsed.set(rk, (retiredUsed.get(rk) || 0) + (used.get(rk) || 0) - before);
          }
        }
        for (const allocation of previous) {
          const demand = allDemands.get(key(allocation.orderId, allocation.sku));
          const resource = resourceMap.get(resourceKey(allocation.queueItemId, allocation.componentKey));
          if (demand?.active && resource) assign(demand, resource, allocation.quantity, allocation.createdAt);
        }
        for (const entry of normalized) {
          const demand = allDemands.get(key(entry.orderId, entry.sku));
          for (const resource of resourceMap.values()) {
            if (resource.sku === demand.sku && resource.reusable) assign(demand, resource, demand.quantity);
          }
        }
        const gaps = new Map();
        for (const entry of normalized) {
          const missing = entry.quantity - (covered.get(key(entry.orderId, entry.sku)) || 0);
          if (missing) {
            const group = gaps.get(entry.sku) || { quantity: 0, entries: [] };
            group.quantity += missing; group.entries.push({ ...entry, missing }); gaps.set(entry.sku, group);
          }
        }
        for (const [sku, group] of gaps) {
          let resource = [...resourceMap.values()].find(part => part.sku === sku && part.modifiable);
          if (resource) {
            resource.capacity += group.quantity;
            db.prepare('UPDATE print_queue_items SET quantity=?,updatedAt=? WHERE shop=? AND id=?')
              .run(resource.capacity, at, tenant, resource.card.id);
            resource.card.quantity = resource.capacity;
          } else {
            const first = group.entries[0];
            const created = createQueueItems({ shop: tenant, createdBy, items: [{ queueKey: 'fdm', sourceType: 'catalog',
              sku, rootSku: sku, title: first.title || sku, typeRaw: 'FDM', quantity: group.quantity,
              location: first.location || '', isRework: first.isRework, childItems: [], stageKey: 'needs_printed', notes: notes(group.entries) }] });
            if (!Array.isArray(created) || created.length !== 1 || !whole(Number(created[0]?.id))) throw fail('The FDM lookahead card could not be created.', 'FDM_LOOKAHEAD_CREATE_FAILED', 500);
            const id = Number(created[0].id), card = db.prepare('SELECT * FROM print_queue_items WHERE shop=? AND id=?').get(tenant, id);
            if (!card || card.queueKey !== 'fdm' || upper(card.sku) !== sku || Number(card.quantity) !== group.quantity
              || card.sourceType === 'custom' || card.stageKey !== 'needs_printed' || parse(card.childItemsJson).length) {
              throw fail('The created FDM lookahead card does not match its demand.', 'FDM_LOOKAHEAD_CREATE_FAILED', 500);
            }
            db.prepare('INSERT INTO fdm_lookahead_cards(shop,queueItemId,sku,createdAt) VALUES(?,?,?,?)').run(tenant, id, sku, at);
            resource = { sku, card, componentKey: 'root', quantity: group.quantity, capacity: group.quantity, good: 0,
              reserved: 0, owned: true, modifiable: true, reusable: true };
            resourceMap.set(resourceKey(id, 'root'), resource); createdCount++;
          }
          addedQuantity += group.quantity;
          for (const entry of group.entries) assign(allDemands.get(key(entry.orderId, entry.sku)), resource, entry.missing);
        }
        for (const resource of resourceMap.values()) {
          if (!resource.modifiable) continue;
          const requiredQuantity = used.get(resourceKey(resource.card.id, resource.componentKey)) || 0;
          if (requiredQuantity > 0) {
            const currentOrders = [...next.values()].filter(allocation => allocation.queueItemId === resource.card.id
              && allocation.componentKey === resource.componentKey
              && allDemands.get(key(allocation.orderId, allocation.sku))?.active)
              .map(allocation => ({ ...allDemands.get(key(allocation.orderId, allocation.sku)), quantity: allocation.quantity }))
              .sort((a, b) => a.orderCreatedAt.localeCompare(b.orderCreatedAt) || a.orderId.localeCompare(b.orderId));
            const currentNotes = notes(currentOrders);
            if (currentNotes !== resource.card.notes) {
              db.prepare('UPDATE print_queue_items SET notes=?,updatedAt=? WHERE shop=? AND id=?')
                .run(currentNotes, at, tenant, resource.card.id);
              resource.card.notes = currentNotes;
            }
          }
          const difference = resource.capacity - requiredQuantity;
          if (!difference) continue;
          removedQuantity += difference;
          if (!requiredQuantity) {
            db.prepare('UPDATE print_queue_items SET removedAt=?,removedBy=?,updatedAt=? WHERE shop=? AND id=?')
              .run(at, 'FDM lookahead: demand no longer required', at, tenant, resource.card.id);
            resource.card.removedAt = at; resource.capacity = 0;
          } else {
            db.prepare('UPDATE print_queue_items SET quantity=?,updatedAt=? WHERE shop=? AND id=?')
              .run(requiredQuantity, at, tenant, resource.card.id);
            resource.card.quantity = requiredQuantity; resource.capacity = requiredQuantity;
          }
        }
        db.prepare('DELETE FROM fdm_lookahead_allocations WHERE shop=?').run(tenant);
        const saveAllocation = db.prepare(`INSERT INTO fdm_lookahead_allocations
          (shop,orderId,sku,queueItemId,componentKey,quantity,createdAt,updatedAt) VALUES(?,?,?,?,?,?,?,?)`);
        for (const allocation of next.values()) saveAllocation.run(tenant, allocation.orderId, allocation.sku,
          allocation.queueItemId, allocation.componentKey, allocation.quantity, allocation.createdAt, at);
        const parts = new Map();
        for (const entry of normalized) {
          const part = parts.get(entry.sku) || { sku: entry.sku, title: entry.title, requiredQuantity: 0,
            coveredQuantity: 0, queuedQuantity: 0, uncoveredQuantity: 0, orders: [] };
          part.requiredQuantity += entry.quantity;
          part.orders.push({ orderId: entry.orderId, orderNumber: entry.orderNumber, quantity: entry.quantity, demandType: entry.demandType });
          parts.set(entry.sku, part);
        }
        const ownActive = new Map(), ownHistory = new Map();
        for (const allocation of next.values()) {
          const resource = resourceMap.get(resourceKey(allocation.queueItemId, allocation.componentKey));
          if (!resource?.owned) continue;
          const id = resourceKey(resource.card.id, resource.componentKey), active = allDemands.get(key(allocation.orderId, allocation.sku))?.active;
          const target = active ? ownActive : ownHistory;
          target.set(id, (target.get(id) || 0) + allocation.quantity);
        }
        for (const [id, quantity] of ownActive) {
          const resource = resourceMap.get(id), part = parts.get(resource.sku);
          const confirmed = Math.min(quantity, Math.max(0, resource.good - (ownHistory.get(id) || 0)));
          part.queuedQuantity += quantity - confirmed;
        }
        for (const part of parts.values()) part.coveredQuantity = part.requiredQuantity - part.queuedQuantity;
        const summary = { orderCount: orderCount ?? new Set(normalized.map(row => row.orderId)).size,
          requiredQuantity: normalized.reduce((sum, row) => sum + row.quantity, 0),
          queuedQuantity: [...parts.values()].reduce((sum, row) => sum + row.queuedQuantity, 0),
          coveredQuantity: [...parts.values()].reduce((sum, row) => sum + row.coveredQuantity, 0), uncoveredQuantity: 0,
          addedQuantity, removedQuantity, createdCount, historyScope, historyWarning: historyWarning ? text(historyWarning, 500) : null,
          skuCount: parts.size, parts: [...parts.values()] };
        db.prepare(`INSERT INTO fdm_lookahead_state(shop,lastScannedAt,lastAttemptAt,snapshotStartedAt,lastError,summaryJson)
          VALUES(?,?,?,?,NULL,?) ON CONFLICT(shop) DO UPDATE SET lastScannedAt=excluded.lastScannedAt,lastAttemptAt=excluded.lastAttemptAt,
          snapshotStartedAt=excluded.snapshotStartedAt,lastError=NULL,summaryJson=excluded.summaryJson`)
          .run(tenant, at, at, started, JSON.stringify(summary));
        return { ...summary, lastScannedAt: at, lastAttemptAt: at, snapshotStartedAt: started, error: null };
      }).immediate();
    },
    getFdmLookaheadStatus({ shop }) { return status(required(shop, 'shop')); },
    recordFdmLookaheadFailure({ shop, error: message }) {
      const tenant = required(shop, 'shop'), at = timestamp();
      const safeMessage = text(message || 'The FDM lookahead scan could not be completed.', 500)
        .replace(/fdmb_[A-Za-z0-9_-]{43}/g, '[redacted]').replace(/Bearer\s+\S+/gi, 'Bearer [redacted]');
      db.prepare(`INSERT INTO fdm_lookahead_state(shop,lastAttemptAt,lastError,summaryJson) VALUES(?,?,?,'{}')
        ON CONFLICT(shop) DO UPDATE SET lastAttemptAt=excluded.lastAttemptAt,lastError=excluded.lastError`).run(tenant, at, safeMessage);
      return status(tenant);
    },
    getFdmLookaheadDemand({ shop }) {
      const tenant = required(shop, 'shop'), result = new Map(), demandRows = rows(tenant);
      const demandMap = new Map(demandRows.map(row => [key(row.orderId, row.sku), row]));
      const outstanding = new Map(demandRows.filter(row => row.active).map(row => [key(row.orderId, row.sku), row.quantity]));
      const byResource = new Map();
      for (const allocation of allocations(tenant)) {
        const id = resourceKey(allocation.queueItemId, allocation.componentKey), entries = byResource.get(id) || [];
        entries.push(allocation); byResource.set(id, entries);
      }
      for (const [id, resource] of resources(tenant)) {
        let budget = Math.min(resource.capacity, resource.good + resource.reserved);
        const entries = byResource.get(id) || [];
        const inactive = entries.filter(allocation => !demandMap.get(key(allocation.orderId, allocation.sku))?.active);
        budget = Math.max(0, budget - inactive.reduce((sum, allocation) => sum + allocation.quantity, 0));
        const active = entries.filter(allocation => demandMap.get(key(allocation.orderId, allocation.sku))?.active)
          .sort((a, b) => {
            const left = demandMap.get(key(a.orderId, a.sku)), right = demandMap.get(key(b.orderId, b.sku));
            return Number(left.demandType !== 'awaiting') - Number(right.demandType !== 'awaiting')
              || left.orderCreatedAt.localeCompare(right.orderCreatedAt) || left.orderId.localeCompare(right.orderId);
          });
        for (const allocation of active) {
          if (allocation.sku !== resource.sku) continue;
          const dk = key(allocation.orderId, allocation.sku);
          const covered = Math.min(budget, allocation.quantity, outstanding.get(dk) || 0);
          budget -= covered; outstanding.set(dk, (outstanding.get(dk) || 0) - covered);
        }
      }
      for (const row of demandRows.filter(row => row.active && row.demandType === 'unpicked')) {
        const part = result.get(row.sku) || { sku: row.sku, partSku: row.sku, totalQuantity: 0,
          priorityQuantity: 0, oldestOpenAt: row.orderCreatedAt, orders: [] };
        part.totalQuantity += row.quantity;
        part.priorityQuantity += outstanding.get(key(row.orderId, row.sku)) || 0;
        if (row.orderCreatedAt < part.oldestOpenAt) part.oldestOpenAt = row.orderCreatedAt;
        part.orders.push({ orderId: row.orderId, orderNumber: row.orderNumber, quantity: row.quantity,
          priorityQuantity: outstanding.get(key(row.orderId, row.sku)) || 0 }); result.set(row.sku, part);
      }
      return [...result.values()];
    },
    getFdmLookaheadQueueAllowances({ shop }) { return allowanceMap(required(shop, 'shop')); },
    isFdmLookaheadQueueItem({ shop, id }) {
      return Boolean(db.prepare('SELECT 1 FROM fdm_lookahead_cards WHERE shop=? AND queueItemId=?').get(required(shop, 'shop'), Number(id)));
    },
    getFdmLookaheadQueueAllowance({ shop, id }) {
      const tenant = required(shop, 'shop');
      if (!db.prepare('SELECT 1 FROM fdm_lookahead_cards WHERE shop=? AND queueItemId=?').get(tenant, Number(id))) return null;
      return allowanceMap(tenant)[Number(id)] || null;
    },
    closeFdmLookaheadRemainder({ shop, id, userId }) {
      const tenant = required(shop, 'shop'), operator = required(userId, 'operator'), queueItemId = Number(id);
      if (!Number.isSafeInteger(queueItemId) || queueItemId < 1) throw fail('Choose a valid FDM lookahead card.');
      return db.transaction(() => {
        const existing = db.prepare('SELECT * FROM fdm_lookahead_remainder_closures WHERE shop=? AND queueItemId=?').get(tenant, queueItemId);
        if (existing) return { queueItemId, previousQuantity: existing.previousQuantity, quantity: existing.quantity,
          completedBy: existing.completedBy, completedAt: existing.completedAt, replayed: true,
          allowance: allowanceMap(tenant)[queueItemId] || null };
        const resourceMap = resources(tenant), part = resourceMap.get(resourceKey(queueItemId, 'root'));
        const allowance = allowanceMap(tenant, resourceMap)[queueItemId];
        if (!part?.owned || !allowance?.canCloseRemainder) throw fail('Only a stopped lookahead card with confirmed printed parts and no remaining order demand can close its unprinted remainder.', 'FDM_LOOKAHEAD_REMAINDER_BLOCKED', 409);
        const nativeAllocations = db.prepare(`SELECT 1 FROM fdm_run_allocations a JOIN fdm_runs r ON r.shop=a.shop AND r.id=a.runId
          WHERE a.shop=? AND a.queueItemId=? AND r.state != 'cleared' LIMIT 1`).get(tenant, queueItemId);
        if (nativeAllocations) throw fail('Finish or reconcile this printer allocation before closing the remainder.', 'FDM_LOOKAHEAD_REMAINDER_BLOCKED', 409);
        const at = timestamp(), quantity = part.good, previousQuantity = part.capacity;
        db.prepare(`INSERT INTO fdm_lookahead_remainder_closures
          (shop,queueItemId,previousQuantity,quantity,completedBy,completedAt) VALUES(?,?,?,?,?,?)`)
          .run(tenant, queueItemId, previousQuantity, quantity, operator, at);
        db.prepare("UPDATE print_queue_items SET quantity=?,stageKey='complete',completedAt=?,updatedAt=? WHERE shop=? AND id=?")
          .run(quantity, at, at, tenant, queueItemId);
        return { queueItemId, previousQuantity, quantity, completedBy: operator, completedAt: at, replayed: false,
          allowance: allowanceMap(tenant)[queueItemId] || null };
      }).immediate();
    },
  };
}

module.exports = { createFdmLookaheadStore };
