const crypto = require('node:crypto');
const upper = value => String(value || '').trim().toUpperCase();
const text = (value, limit = 240) => String(value || '').trim().slice(0, limit);
const whole = value => Number.isSafeInteger(value) && value >= 0;
const fail = (message, code = 'FDM_LOOKAHEAD_INVALID', status = 400) => Object.assign(new Error(message), { code, status });
const key = (orderId, sku) => JSON.stringify([orderId, sku]);
const resourceKey = (id, componentKey) => JSON.stringify([Number(id), componentKey]);
const groupKey = (orderId, sku, variant) => JSON.stringify([orderId, sku, variant]);
function required(value, label) {
  const result = String(value || '').trim();
  if (!result || result.length > 200 || /[\x00-\x1f\x7f]/.test(result)) throw fail(`A valid ${label} is required.`);
  return result;
}
function parse(value) { try { return JSON.parse(value || '[]'); } catch (_) { return []; } }
function variantInput(input) {
  if (input === undefined) return undefined;
  if (!Array.isArray(input) || input.length > 10000) throw fail('A bounded order-variant list is required.');
  const result = new Map();
  for (const entry of input) {
    const variantTitle = text(entry?.variantTitle, 500);
    if (!variantTitle || /^default\s*title$/i.test(variantTitle)) continue;
    const quantity = Number(entry.quantity);
    if (!whole(quantity) || quantity < 1 || quantity > 1000000) throw fail('Variant quantities must be positive whole numbers.');
    const value = { variantId: text(entry.variantId, 200), variantTitle, quantity,
      context: entry.context === 'parent' ? 'parent' : 'part', sourceSku: upper(text(entry.sourceSku, 200)),
      sourceTitle: text(entry.sourceTitle, 500) };
    const id = JSON.stringify([value.variantId, value.variantTitle, value.context, value.sourceSku]);
    const previous = result.get(id);
    if (previous) {
      previous.quantity += quantity;
      if (previous.quantity > 1000000) throw fail('The combined variant quantity is too large.');
    } else result.set(id, value);
  }
  return [...result.values()];
}
function variantKey(orderId, sku, variant) {
  return crypto.createHash('sha256').update(JSON.stringify([orderId, sku, variant.variantId || '', variant.variantTitle || '',
    variant.context || '', upper(variant.sourceSku)])).digest('hex');
}
function demandVariants(demand) { return parse(demand?.variantsJson); }
function ambiguousDemand(demand) {
  const variants = demandVariants(demand);
  return variants.length > 1 && variants.reduce((sum, variant) => sum + variant.quantity, 0) > demand.quantity;
}
function variantActive(demand, resource) {
  return Boolean(demand?.active && (!resource.requestVariantKey || ambiguousDemand(demand)
    || demandVariants(demand).some(variant => variantKey(demand.orderId, demand.sku, variant) === resource.requestVariantKey)));
}
function currentVariant(demand, resource) {
  return demandVariants(demand).find(variant => variantKey(demand.orderId, demand.sku, variant) === resource.requestVariantKey)
    || resource.requestVariant || null;
}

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
  CREATE TABLE IF NOT EXISTS fdm_lookahead_dismissals (
    shop TEXT NOT NULL,queueItemId INTEGER NOT NULL,orderId TEXT NOT NULL,sku TEXT NOT NULL,
    componentKey TEXT NOT NULL,variantKey TEXT NOT NULL,quantity INTEGER NOT NULL CHECK(quantity > 0),
    dismissedBy TEXT NOT NULL,dismissedAt TEXT NOT NULL,
    PRIMARY KEY(shop,queueItemId,orderId,sku,componentKey,variantKey)
  );
  CREATE INDEX IF NOT EXISTS fdm_lookahead_active ON fdm_lookahead_demands(shop,active,sku);
  CREATE INDEX IF NOT EXISTS fdm_lookahead_card_allocations ON fdm_lookahead_allocations(shop,queueItemId);`);
  if (!db.prepare('PRAGMA table_info(fdm_lookahead_demands)').all().some(column => column.name === 'requestedBy')) {
    db.exec("ALTER TABLE fdm_lookahead_demands ADD COLUMN requestedBy TEXT NOT NULL DEFAULT ''");
  }
  if (!db.prepare('PRAGMA table_info(fdm_lookahead_cards)').all().some(column => column.name === 'orderId')) {
    db.exec("ALTER TABLE fdm_lookahead_cards ADD COLUMN orderId TEXT NOT NULL DEFAULT ''");
  }
  if (!db.prepare('PRAGMA table_info(fdm_lookahead_demands)').all().some(column => column.name === 'variantsJson')) {
    db.exec("ALTER TABLE fdm_lookahead_demands ADD COLUMN variantsJson TEXT NOT NULL DEFAULT '[]'");
  }
  for (const [name, fallback] of [['variantKey', "''"], ['variantJson', "'null'"]]) {
    if (!db.prepare('PRAGMA table_info(fdm_lookahead_cards)').all().some(column => column.name === name)) {
      db.exec(`ALTER TABLE fdm_lookahead_cards ADD COLUMN ${name} TEXT NOT NULL DEFAULT ${fallback}`);
    }
  }
  if (!db.prepare('PRAGMA table_info(fdm_lookahead_cards)').all().some(column => column.name === 'variantPartitioned')) {
    db.exec('ALTER TABLE fdm_lookahead_cards ADD COLUMN variantPartitioned INTEGER NOT NULL DEFAULT 0');
  }
  const timestamp = () => new Date(now()).toISOString();
  const rows = shop => db.prepare('SELECT * FROM fdm_lookahead_demands WHERE shop=? ORDER BY orderCreatedAt,orderId,sku').all(shop);
  const allocations = shop => db.prepare('SELECT * FROM fdm_lookahead_allocations WHERE shop=? ORDER BY createdAt,orderId,queueItemId,componentKey').all(shop);
  const ownedCards = shop => new Set(db.prepare('SELECT queueItemId FROM fdm_lookahead_cards WHERE shop=?').all(shop).map(row => row.queueItemId));
  function demandGroups(demands, resourceMap, previous) {
    const groups = new Map();
    for (const demand of demands.values()) {
      const variants = demandVariants(demand), total = variants.reduce((sum, variant) => sum + variant.quantity, 0);
      const legacyPhysical = variants.length > 0 && [...resourceMap.values()].some(resource => !resource.requestVariantKey
        && resource.good + resource.reserved > 0 && resource.sku === demand.sku
        && (resource.requestOrderId === demand.orderId || previous.some(link => link.orderId === demand.orderId
          && link.sku === demand.sku && link.queueItemId === resource.card.id)));
      const ambiguous = ambiguousDemand(demand) || legacyPhysical;
      const entries = !variants.length || ambiguous ? [{ variantKey: '', variant: null, quantity: demand.quantity }]
        : variants.map(variant => ({ variantKey: variantKey(demand.orderId, demand.sku, variant), variant,
          quantity: variants.length === 1 ? Math.min(variant.quantity, demand.quantity) : variant.quantity }));
      if (variants.length && !ambiguous && total < demand.quantity) entries.push({ variantKey: '', variant: null, quantity: demand.quantity - total });
      groups.set(key(demand.orderId, demand.sku), { entries, ambiguous });
    }
    return groups;
  }
  function dismissalCredits(shop, demands, groups) {
    const saved = db.prepare('SELECT orderId,sku,variantKey,SUM(quantity) quantity FROM fdm_lookahead_dismissals WHERE shop=? GROUP BY orderId,sku,variantKey').all(shop);
    const savedByDemand = new Map();
    for (const row of saved) {
      const id = key(row.orderId, row.sku), entries = savedByDemand.get(id) || [];
      entries.push(row); savedByDemand.set(id, entries);
    }
    const byGroup = new Map(), byDemand = new Map();
    for (const demand of demands.values()) {
      if (!demand.active) continue;
      const split = groups.get(key(demand.orderId, demand.sku));
      const variants = new Set(demandVariants(demand).map(variant => variantKey(demand.orderId, demand.sku, variant)));
      for (const group of split.entries) {
        const ignored = Math.min(group.quantity, (savedByDemand.get(key(demand.orderId, demand.sku)) || [])
          .filter(row => row.variantKey === group.variantKey || split.ambiguous && variants.has(row.variantKey))
          .reduce((sum, row) => sum + row.quantity, 0));
        if (!ignored) continue;
        byGroup.set(groupKey(demand.orderId, demand.sku, group.variantKey), ignored);
        const id = key(demand.orderId, demand.sku);
        byDemand.set(id, (byDemand.get(id) || 0) + ignored);
      }
    }
    return { byGroup, byDemand };
  }
  function resources(shop) {
    const owned = ownedCards(shop);
    const owners = new Map(db.prepare('SELECT queueItemId,orderId,variantKey,variantJson,variantPartitioned FROM fdm_lookahead_cards WHERE shop=?').all(shop)
      .map(row => [row.queueItemId, row]));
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
          reserved, manualPrinting, owned: owned.has(card.id), requestOrderId: owners.get(card.id)?.orderId || '',
          requestVariantKey: owners.get(card.id)?.variantKey || '', requestVariant: parse(owners.get(card.id)?.variantJson || 'null'), modifiable,
          variantPartitioned: Boolean(owners.get(card.id)?.variantPartitioned),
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
        orderCreatedAt: created.toISOString(), requestedBy: text(entry.requestedBy), variants: variantInput(entry.variants) };
      const id = key(orderId, sku), previous = merged.get(id);
      if (!previous) merged.set(id, value);
      else if (previous.demandType === demandType) {
        previous.quantity += quantity;
        if (value.variants !== undefined) previous.variants = variantInput([...(previous.variants || []), ...value.variants]);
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
      const resource = resourceMap.get(id);
      if (variantActive(demands.get(key(allocation.orderId, allocation.sku)), resource || {})) total.active += allocation.quantity;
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
      const demandType = part.requestOrderId ? demands.get(key(part.requestOrderId, part.sku))?.demandType || null : null;
      const demand = demands.get(key(part.requestOrderId, part.sku));
      const variant = currentVariant(demand, part);
      const variantAmbiguous = Boolean(demandVariants(demand).length && (!variant && !part.variantPartitioned || ambiguousDemand(demand)));
      result[part.card.id] = { managed: true, lookahead: true, activeRequiredQuantity: total.active,
        requestOrderId: part.requestOrderId || null, demandType,
        variantKey: part.requestVariantKey || null, variant: variant ? { key: part.requestVariantKey, ...variant } : null,
        variantAmbiguous,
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
      orderCount: 0, requiredQuantity: 0, dismissedQuantity: 0, coveredQuantity: 0, queuedQuantity: 0, uncoveredQuantity: 0,
      addedQuantity: 0, removedQuantity: 0, createdCount: 0, historyScope: null, historyWarning: null, parts: [], ...summary };
  }
  const api = {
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
          (shop,orderId,sku,orderNumber,quantity,demandType,title,location,isRework,orderCreatedAt,active,firstSeenAt,lastSeenAt,inactiveAt,requestedBy,variantsJson)
          VALUES (?,?,?,?,?,?,?,?,?,?,1,?,?,NULL,?,?) ON CONFLICT(shop,orderId,sku) DO UPDATE SET orderNumber=excluded.orderNumber,
          quantity=excluded.quantity,demandType=excluded.demandType,title=excluded.title,location=excluded.location,isRework=excluded.isRework,
          orderCreatedAt=excluded.orderCreatedAt,active=1,lastSeenAt=excluded.lastSeenAt,inactiveAt=NULL,
          requestedBy=CASE WHEN excluded.requestedBy != '' THEN excluded.requestedBy ELSE fdm_lookahead_demands.requestedBy END,
          variantsJson=CASE WHEN ? THEN excluded.variantsJson ELSE fdm_lookahead_demands.variantsJson END`);
        for (const entry of normalized) saveDemand.run(tenant, entry.orderId, entry.sku, entry.orderNumber, entry.quantity,
          entry.demandType, entry.title, entry.location, entry.isRework ? 1 : 0, entry.orderCreatedAt, at, at, entry.requestedBy,
          JSON.stringify(entry.variants || []), entry.variants !== undefined ? 1 : 0);
        const allDemands = new Map(rows(tenant).map(row => [key(row.orderId, row.sku), row]));
        const previous = allocations(tenant), resourceMap = resources(tenant), used = new Map(), covered = new Map(), next = new Map();
        const previousCreation = new Map(previous.map(row => [JSON.stringify([row.orderId, row.sku, row.queueItemId, row.componentKey]), row.createdAt]));
        let addedQuantity = 0, removedQuantity = 0, createdCount = 0;
        // Earlier versions grouped fresh orders into a single SKU target.
        // Split only untouched targets; physical output and running work keep
        // their existing links and immutable printer records.
        for (const resource of resourceMap.values()) {
          if (!resource.owned || resource.requestOrderId) continue;
          const owners = [...new Set(previous.filter(row => row.queueItemId === resource.card.id).map(row => row.orderId))];
          if (owners.length === 1) {
            resource.requestOrderId = owners[0];
            db.prepare('UPDATE fdm_lookahead_cards SET orderId=? WHERE shop=? AND queueItemId=?').run(owners[0], tenant, resource.card.id);
          } else if (resource.modifiable) {
            db.prepare('UPDATE print_queue_items SET removedAt=?,removedBy=?,updatedAt=? WHERE shop=? AND id=?')
              .run(at, 'FDM requests split by order', at, tenant, resource.card.id);
            removedQuantity += resource.capacity;
            resource.capacity = 0; resource.modifiable = false; resource.card.removedAt = at;
          }
        }
        const groups = demandGroups(allDemands, resourceMap, previous), dismissed = dismissalCredits(tenant, allDemands, groups);
        const groupUsed = new Map(dismissed.byGroup);
        for (const [id, quantity] of dismissed.byDemand) covered.set(id, quantity);
        const groupId = (demand, variant) => groupKey(demand.orderId, demand.sku, variant);
        // Upgrade only untouched mixed targets. Existing physical output keeps
        // its original target and requires explicit variant reconciliation.
        for (const resource of resourceMap.values()) {
          if (!resource.owned || !resource.requestOrderId) continue;
          const demand = allDemands.get(key(resource.requestOrderId, resource.sku));
          const split = demand && groups.get(key(demand.orderId, demand.sku));
          if (!split || !demand.active) continue;
          if (split.ambiguous && !resource.requestVariantKey && resource.good + resource.reserved > 0) {
            resource.variantPartitioned = false;
            db.prepare('UPDATE fdm_lookahead_cards SET variantPartitioned=0 WHERE shop=? AND queueItemId=?').run(tenant, resource.card.id);
          }
          if (!resource.requestVariantKey && split.entries.length === 1 && split.entries[0].variant) {
            const entry = split.entries[0]; resource.requestVariantKey = entry.variantKey; resource.requestVariant = entry.variant;
            resource.variantPartitioned = true;
            db.prepare('UPDATE fdm_lookahead_cards SET variantKey=?,variantJson=?,variantPartitioned=1 WHERE shop=? AND queueItemId=?')
              .run(entry.variantKey, JSON.stringify(entry.variant), tenant, resource.card.id);
          } else if (resource.modifiable && (!split.entries.some(entry => entry.variantKey === resource.requestVariantKey)
            || !resource.requestVariantKey && !resource.variantPartitioned && split.entries.length > 1)) {
            db.prepare('UPDATE print_queue_items SET removedAt=?,removedBy=?,updatedAt=? WHERE shop=? AND id=?')
              .run(at, 'FDM requests split by ordered variant', at, tenant, resource.card.id);
            removedQuantity += resource.capacity; resource.capacity = 0; resource.modifiable = false; resource.card.removedAt = at;
          }
        }
        function assign(demand, resource, requested, createdAt, historical = false) {
          if (demand.sku !== resource.sku) return;
          if (resource.requestOrderId && resource.requestOrderId !== demand.orderId) return;
          const active = variantActive(demand, resource);
          if (!active && !historical) return;
          const split = groups.get(key(demand.orderId, demand.sku));
          const variant = split?.ambiguous ? '' : resource.requestVariantKey || '';
          const group = split?.entries.find(entry => entry.variantKey === variant);
          if (active && !group) return;
          const rk = resourceKey(resource.card.id, resource.componentKey), dk = key(demand.orderId, demand.sku);
          const capacity = Math.max(0, resource.capacity - (used.get(rk) || 0));
          const remaining = active ? Math.max(0, Math.min(demand.quantity - (covered.get(dk) || 0),
            group.quantity - (groupUsed.get(groupId(demand, variant)) || 0))) : requested;
          const quantity = Math.min(requested, capacity, remaining);
          if (!quantity) return;
          const ak = JSON.stringify([demand.orderId, demand.sku, resource.card.id, resource.componentKey]);
          const existing = next.get(ak);
          next.set(ak, { orderId: demand.orderId, sku: demand.sku, queueItemId: resource.card.id,
            componentKey: resource.componentKey, quantity: (existing?.quantity || 0) + quantity,
            createdAt: existing?.createdAt || previousCreation.get(ak) || createdAt || at });
          used.set(rk, (used.get(rk) || 0) + quantity);
          if (active) {
            covered.set(dk, (covered.get(dk) || 0) + quantity);
            groupUsed.set(groupId(demand, variant), (groupUsed.get(groupId(demand, variant)) || 0) + quantity);
          }
        }
        // Retired orders retain only their physically committed units.
        // Unprinted remainders never become supply for a different order.
        const retiredUsed = new Map();
        for (const allocation of previous) {
          const demand = allDemands.get(key(allocation.orderId, allocation.sku));
          const resource = resourceMap.get(resourceKey(allocation.queueItemId, allocation.componentKey));
          if (demand && resource && !variantActive(demand, resource) && !resource.modifiable) {
            const rk = resourceKey(resource.card.id, resource.componentKey);
            const budget = Math.max(0, Math.min(resource.capacity, resource.good + resource.reserved) - (retiredUsed.get(rk) || 0));
            const before = used.get(rk) || 0;
            assign(demand, resource, Math.min(allocation.quantity, budget), allocation.createdAt, true);
            retiredUsed.set(rk, (retiredUsed.get(rk) || 0) + (used.get(rk) || 0) - before);
          }
        }
        // Several cards can belong to the same order after quantity changes.
        // Count all of that order's physical work before retaining its
        // unprinted targets; otherwise a decrease/re-increase could print
        // again while completed or reserved units sit on a second card.
        for (const entry of normalized) {
          const demand = allDemands.get(key(entry.orderId, entry.sku));
          for (const resource of resourceMap.values()) {
            if (resource.requestOrderId === entry.orderId && resource.sku === entry.sku) {
              assign(demand, resource, Math.min(resource.capacity, resource.good + resource.reserved));
            }
          }
        }
        for (const allocation of previous) {
          const demand = allDemands.get(key(allocation.orderId, allocation.sku));
          const resource = resourceMap.get(resourceKey(allocation.queueItemId, allocation.componentKey));
          if (demand && resource && variantActive(demand, resource)) assign(demand, resource, allocation.quantity, allocation.createdAt);
        }
        // A quantity can fall and rise again while the same order's work is
        // printing or already complete. Restore its own assigned capacity
        // before requesting a delta, so its existing output is counted once.
        for (const entry of normalized) {
          const demand = allDemands.get(key(entry.orderId, entry.sku));
          for (const resource of resourceMap.values()) {
            if (resource.requestOrderId === entry.orderId && resource.sku === entry.sku) assign(demand, resource, entry.quantity);
          }
        }
        // FDM is made to order. Preserve this order's existing assignments,
        // but never adopt unrelated catalogue batches, old output or another
        // order's committed parts as stock. Only the same order's untouched
        // card may grow when its required quantity increases.
        const gaps = new Map();
        for (const entry of normalized) {
          const demand = allDemands.get(key(entry.orderId, entry.sku));
          for (const group of groups.get(key(entry.orderId, entry.sku)).entries) {
            const missing = group.quantity - (groupUsed.get(groupId(demand, group.variantKey)) || 0);
            if (missing) gaps.set(groupId(demand, group.variantKey), { ...entry, ...group, missing,
              variantPartitioned: !groups.get(key(entry.orderId, entry.sku)).ambiguous });
          }
        }
        for (const entry of gaps.values()) {
          const { sku, missing } = entry;
          let resource = [...resourceMap.values()].find(part => part.sku === sku && part.modifiable && part.requestOrderId === entry.orderId
            && (part.requestVariantKey || '') === entry.variantKey);
          if (resource) {
            resource.capacity += missing;
            db.prepare('UPDATE print_queue_items SET quantity=?,updatedAt=? WHERE shop=? AND id=?')
              .run(resource.capacity, at, tenant, resource.card.id);
            resource.card.quantity = resource.capacity;
          } else {
            const created = createQueueItems({ shop: tenant, createdBy, items: [{ queueKey: 'fdm', sourceType: 'catalog',
              sku, rootSku: sku, title: entry.title || sku, typeRaw: 'FDM', quantity: missing,
              location: entry.location || '', isRework: entry.isRework, childItems: [], stageKey: 'needs_printed', notes: notes([{ ...entry, quantity: missing }]) }] });
            if (!Array.isArray(created) || created.length !== 1 || !whole(Number(created[0]?.id))) throw fail('The FDM lookahead card could not be created.', 'FDM_LOOKAHEAD_CREATE_FAILED', 500);
            const id = Number(created[0].id), card = db.prepare('SELECT * FROM print_queue_items WHERE shop=? AND id=?').get(tenant, id);
            if (!card || card.queueKey !== 'fdm' || upper(card.sku) !== sku || Number(card.quantity) !== missing
              || card.sourceType === 'custom' || card.stageKey !== 'needs_printed' || parse(card.childItemsJson).length) {
              throw fail('The created FDM lookahead card does not match its demand.', 'FDM_LOOKAHEAD_CREATE_FAILED', 500);
            }
            db.prepare('INSERT INTO fdm_lookahead_cards(shop,queueItemId,sku,createdAt,orderId,variantKey,variantJson,variantPartitioned) VALUES(?,?,?,?,?,?,?,?)')
              .run(tenant, id, sku, at, entry.orderId, entry.variantKey, JSON.stringify(entry.variant), entry.variantPartitioned ? 1 : 0);
            resource = { sku, card, componentKey: 'root', quantity: missing, capacity: missing, good: 0,
              reserved: 0, owned: true, requestOrderId: entry.orderId, requestVariantKey: entry.variantKey,
              requestVariant: entry.variant, modifiable: true, reusable: true };
            resource.variantPartitioned = entry.variantPartitioned;
            resourceMap.set(resourceKey(id, 'root'), resource); createdCount++;
          }
          addedQuantity += missing;
          assign(allDemands.get(key(entry.orderId, entry.sku)), resource, missing);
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
          const ignored = dismissed.byDemand.get(key(entry.orderId, entry.sku)) || 0;
          part.requiredQuantity += entry.quantity - ignored;
          if (entry.quantity > ignored) part.orders.push({ orderId: entry.orderId, orderNumber: entry.orderNumber,
            quantity: entry.quantity - ignored, demandType: entry.demandType });
          parts.set(entry.sku, part);
        }
        const ownActive = new Map(), ownHistory = new Map();
        for (const allocation of next.values()) {
          const resource = resourceMap.get(resourceKey(allocation.queueItemId, allocation.componentKey));
          if (!resource?.owned) continue;
          const id = resourceKey(resource.card.id, resource.componentKey), active = variantActive(allDemands.get(key(allocation.orderId, allocation.sku)), resource);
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
          unpickedOrderCount: new Set(normalized.filter(row => row.demandType === 'unpicked').map(row => row.orderId)).size,
          awaitingOrderCount: new Set(normalized.filter(row => row.demandType === 'awaiting').map(row => row.orderId)).size,
          requiredQuantity: [...parts.values()].reduce((sum, row) => sum + row.requiredQuantity, 0),
          dismissedQuantity: [...dismissed.byDemand.values()].reduce((sum, quantity) => sum + quantity, 0),
          queuedQuantity: [...parts.values()].reduce((sum, row) => sum + row.queuedQuantity, 0),
          coveredQuantity: [...parts.values()].reduce((sum, row) => sum + row.coveredQuantity, 0), uncoveredQuantity: 0,
          addedQuantity, removedQuantity, createdCount, historyScope, historyWarning: historyWarning ? text(historyWarning, 500) : null,
          skuCount: [...parts.values()].filter(part => part.requiredQuantity > 0).length,
          parts: [...parts.values()].filter(part => part.requiredQuantity > 0) };
        db.prepare(`INSERT INTO fdm_lookahead_state(shop,lastScannedAt,lastAttemptAt,snapshotStartedAt,lastError,summaryJson)
          VALUES(?,?,?,?,NULL,?) ON CONFLICT(shop) DO UPDATE SET lastScannedAt=excluded.lastScannedAt,lastAttemptAt=excluded.lastAttemptAt,
          snapshotStartedAt=excluded.snapshotStartedAt,lastError=NULL,summaryJson=excluded.summaryJson`)
          .run(tenant, at, at, started, JSON.stringify(summary));
        return { ...summary, lastScannedAt: at, lastAttemptAt: at, snapshotStartedAt: started, error: null };
      }).immediate();
    },
    getFdmLookaheadStatus({ shop }) { return status(required(shop, 'shop')); },
    dismissFdmLookaheadQueueItem({ shop, id, userId, dismissedAt }) {
      const tenant = required(shop, 'shop'), queueItemId = Number(id);
      const operator = required(userId || 'Operator', 'operator');
      if (!Number.isSafeInteger(queueItemId) || queueItemId < 1) throw fail('Choose a valid FDM queue card.');
      return db.transaction(() => {
        const saved = db.prepare('SELECT quantity FROM fdm_lookahead_dismissals WHERE shop=? AND queueItemId=?').all(tenant, queueItemId);
        if (saved.length) return { queueItemId, dismissedQuantity: saved.reduce((sum, row) => sum + row.quantity, 0), replayed: true };
        const linked = allocations(tenant).filter(row => row.queueItemId === queueItemId);
        if (!linked.length) return { queueItemId, dismissedQuantity: 0, replayed: false };
        const resourceMap = resources(tenant), demandRows = rows(tenant);
        const demands = new Map(demandRows.map(row => [key(row.orderId, row.sku), row]));
        const groups = demandGroups(demands, resourceMap, allocations(tenant));
        const credits = dismissalCredits(tenant, demands, groups), recorded = new Map(credits.byGroup);
        const at = new Date(dismissedAt || timestamp()).toISOString();
        const save = db.prepare(`INSERT INTO fdm_lookahead_dismissals
          (shop,queueItemId,orderId,sku,componentKey,variantKey,quantity,dismissedBy,dismissedAt) VALUES(?,?,?,?,?,?,?,?,?)`);
        let dismissedQuantity = 0;
        for (const link of linked) {
          const resource = resourceMap.get(resourceKey(queueItemId, link.componentKey));
          if (!resource) continue;
          if (resource.good || resource.reserved || resource.card.putAwayAt || resource.card.stageKey === 'complete') {
            throw fail('Printed or allocated FDM work cannot be deleted. Finish or reconcile its printer run first.', 'FDM_QUEUE_ITEM_ALLOCATED', 409);
          }
          const demand = demands.get(key(link.orderId, link.sku));
          if (!demand?.active) continue;
          const split = groups.get(key(link.orderId, link.sku));
          const targets = resource.requestVariantKey && !split.ambiguous
            ? split.entries.filter(group => group.variantKey === resource.requestVariantKey) : split.entries;
          let remaining = link.quantity;
          for (const group of targets) {
            const identity = groupKey(link.orderId, link.sku, group.variantKey);
            const quantity = Math.min(remaining, Math.max(0, group.quantity - (recorded.get(identity) || 0)));
            if (!quantity) continue;
            save.run(tenant, queueItemId, link.orderId, link.sku, link.componentKey, group.variantKey, quantity, operator, at);
            recorded.set(identity, (recorded.get(identity) || 0) + quantity);
            dismissedQuantity += quantity; remaining -= quantity;
            if (!remaining) break;
          }
        }
        if (dismissedQuantity) {
          const previousStatus = status(tenant);
          // Invalidate snapshots read before this deletion. Keep the raw order
          // demand intact; dismissal credits apply only to these linked units.
          const boundary = Math.max(new Date(now()).getTime(), (Date.parse(previousStatus.snapshotStartedAt) || 0) + 1);
          const refreshedAt = new Date(boundary).toISOString();
          api.reconcileFdmLookahead({ shop: tenant, demands: demandRows.filter(row => row.active)
            .map(row => ({ ...row, isRework: Boolean(row.isRework), createdAt: row.orderCreatedAt })), scannedAt: refreshedAt, snapshotStartedAt: refreshedAt,
          createdBy: operator, historyScope: previousStatus.historyScope, historyWarning: previousStatus.historyWarning });
          db.prepare('UPDATE fdm_lookahead_state SET lastScannedAt=? WHERE shop=?').run(previousStatus.lastScannedAt, tenant);
        }
        return { queueItemId, dismissedQuantity, replayed: false };
      }).immediate();
    },
    syncFdmAwaitingPartsRequest({ shop, orderId, orderNumber, items, createdBy = '', createdAt }) {
      const tenant = required(shop, 'shop'), order = required(orderId, 'order ID');
      if (!Array.isArray(items)) throw fail('A complete awaiting-parts selection is required.');
      return db.transaction(() => {
        const previousStatus = status(tenant), existing = rows(tenant), resourceMap = resources(tenant);
        // Advance the snapshot boundary even within the same millisecond, so
        // an in-flight Shopify scan cannot overwrite this operator action.
        const boundary = Math.max(new Date(now()).getTime(), (Date.parse(previousStatus.snapshotStartedAt) || 0) + 1);
        const at = new Date(boundary).toISOString();
        const oldOrder = existing.find(row => row.orderId === order);
        const selected = demandInput(items.map(item => ({ ...item, orderId: order, orderNumber: orderNumber || oldOrder?.orderNumber || order,
          createdAt: oldOrder?.orderCreatedAt || createdAt || at, demandType: 'awaiting', requestedBy: createdBy })), at);
        const priorCoverage = new Map();
        for (const allocation of allocations(tenant).filter(row => row.orderId === order)) {
          const resource = resourceMap.get(resourceKey(allocation.queueItemId, allocation.componentKey));
          if (!resource) continue;
          const quantity = Math.min(allocation.quantity, resource.capacity);
          priorCoverage.set(allocation.sku, (priorCoverage.get(allocation.sku) || 0) + quantity);
        }
        for (const part of selected) {
          const physical = [...resourceMap.values()].filter(resource => resource.requestOrderId === order && resource.sku === part.sku)
            .reduce((sum, resource) => sum + Math.min(resource.capacity, resource.good + resource.reserved), 0);
          priorCoverage.set(part.sku, Math.max(priorCoverage.get(part.sku) || 0, physical));
        }
        const other = existing.filter(row => row.active && row.orderId !== order)
          .map(row => ({ ...row, isRework: Boolean(row.isRework), createdAt: row.orderCreatedAt }));
        api.reconcileFdmLookahead({ shop: tenant, demands: [...other, ...selected], scannedAt: at,
          snapshotStartedAt: at, createdBy, historyScope: previousStatus.historyScope, historyWarning: previousStatus.historyWarning });
        // This is an immediate update for one order, not a full Shopify scan.
        // Frequent operator requests must not keep resetting its cooldown.
        db.prepare('UPDATE fdm_lookahead_state SET lastScannedAt=? WHERE shop=?').run(previousStatus.lastScannedAt, tenant);
        const currentDemands = new Map(rows(tenant).map(row => [key(row.orderId, row.sku), row]));
        const currentResources = resources(tenant), currentLinks = allocations(tenant);
        const ignored = dismissalCredits(tenant, currentDemands, demandGroups(currentDemands, currentResources, currentLinks));
        const addedSkus = [], alreadyQueuedSkus = [], existingOrderSkus = [], dismissedSkus = [], addedQuantityBySku = {};
        for (const part of selected) {
          const previous = priorCoverage.get(part.sku) || 0;
          const quantity = part.quantity - (ignored.byDemand.get(key(order, part.sku)) || 0);
          const added = Math.max(0, quantity - previous);
          if (previous) existingOrderSkus.push(part.sku);
          if (added) { addedSkus.push(part.sku); addedQuantityBySku[part.sku] = added; }
          else if (quantity) alreadyQueuedSkus.push(part.sku);
          else dismissedSkus.push(part.sku);
        }
        const createdCount = db.prepare('SELECT COUNT(*) AS count FROM fdm_lookahead_cards WHERE shop=? AND orderId=? AND createdAt=?')
          .get(tenant, order, at).count;
        return { addedSkus, alreadyQueuedSkus, existingOrderSkus, ...(dismissedSkus.length ? { dismissedSkus } : {}), addedQuantityBySku,
          createdCount, createdPartCount: createdCount };
      }).immediate();
    },
    getFdmPrintRequestSources({ shop }) {
      const tenant = required(shop, 'shop'), result = {};
      const demands = new Map(rows(tenant).map(row => [key(row.orderId, row.sku), row]));
      const resourcesByKey = resources(tenant);
      for (const allocation of allocations(tenant)) {
        const demand = demands.get(key(allocation.orderId, allocation.sku));
        if (!demand) continue;
        const resource = resourcesByKey.get(resourceKey(allocation.queueItemId, allocation.componentKey)) || {};
        const variant = currentVariant(demand, resource), ambiguous = Boolean(demandVariants(demand).length > 0
          && (!variant && !resource.variantPartitioned || ambiguousDemand(demand)));
        const variants = variant && !ambiguous ? [variant] : resource.variantPartitioned && !ambiguous ? [] : demandVariants(demand);
        (result[allocation.queueItemId] ||= []).push({ type: demand.demandType, orderId: demand.orderId,
          orderNumber: demand.orderNumber, sku: demand.sku, componentKey: allocation.componentKey,
          quantity: allocation.quantity, active: variantActive(demand, resource),
          requestedBy: demand.requestedBy || '', createdAt: allocation.createdAt, orderCreatedAt: demand.orderCreatedAt,
          ...(variants.length ? { variants } : {}),
          ...(resource.requestVariantKey ? { variantKey: resource.requestVariantKey } : {}),
          ...(ambiguous ? { variantAmbiguous: true } : {}) });
      }
      return result;
    },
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
      const resourceMap = resources(tenant), links = allocations(tenant);
      const ignored = dismissalCredits(tenant, demandMap, demandGroups(demandMap, resourceMap, links));
      const effective = row => row.quantity - (ignored.byDemand.get(key(row.orderId, row.sku)) || 0);
      const outstanding = new Map(demandRows.filter(row => row.active).map(row => [key(row.orderId, row.sku), effective(row)]));
      const byResource = new Map();
      for (const allocation of links) {
        const id = resourceKey(allocation.queueItemId, allocation.componentKey), entries = byResource.get(id) || [];
        entries.push(allocation); byResource.set(id, entries);
      }
      for (const [id, resource] of resourceMap) {
        let budget = Math.min(resource.capacity, resource.good + resource.reserved);
        const entries = byResource.get(id) || [];
        const inactive = entries.filter(allocation => !variantActive(demandMap.get(key(allocation.orderId, allocation.sku)), resource));
        budget = Math.max(0, budget - inactive.reduce((sum, allocation) => sum + allocation.quantity, 0));
        const active = entries.filter(allocation => variantActive(demandMap.get(key(allocation.orderId, allocation.sku)), resource))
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
        const quantity = effective(row);
        if (!quantity) continue;
        const part = result.get(row.sku) || { sku: row.sku, partSku: row.sku, totalQuantity: 0,
          priorityQuantity: 0, oldestOpenAt: row.orderCreatedAt, orders: [] };
        part.totalQuantity += quantity;
        part.priorityQuantity += outstanding.get(key(row.orderId, row.sku)) || 0;
        if (row.orderCreatedAt < part.oldestOpenAt) part.oldestOpenAt = row.orderCreatedAt;
        part.orders.push({ orderId: row.orderId, orderNumber: row.orderNumber, quantity,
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
  return api;
}

module.exports = { createFdmLookaheadStore };
