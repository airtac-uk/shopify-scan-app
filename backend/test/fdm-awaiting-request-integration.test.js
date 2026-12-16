const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const Database = require('better-sqlite3');
const { createFdmDispatchStore } = require('../fdmDispatchStore');
const { createFdmLookaheadStore } = require('../fdmLookaheadStore');
const { buildFdmOrderPartVariants } = require('../fdmLookaheadService');
const queueService = require('../printQueueService');

function fixture(t) {
  const db = new Database(':memory:'); t.after(() => db.close());
  db.exec(`CREATE TABLE print_queue_items(id INTEGER PRIMARY KEY AUTOINCREMENT,shop TEXT,queueKey TEXT,sourceType TEXT,
    sku TEXT,rootSku TEXT,parentSku TEXT,title TEXT,typeRaw TEXT,location TEXT,quantity INTEGER,stageKey TEXT,
    childItemsJson TEXT,customFileName TEXT,customFileUrl TEXT,notes TEXT,createdBy TEXT,createdAt TEXT,updatedAt TEXT,
    completedAt TEXT,putAwayAt TEXT,removedAt TEXT,removedBy TEXT,isRework INTEGER DEFAULT 0)`);
  createFdmDispatchStore(db);
  const shop = 'fdm-awaiting-shop'; let clock = Date.parse('2026-12-15T12:00:00Z');
  const create = ({ items }) => items.map(item => {
    const at = new Date(clock).toISOString();
    const result = db.prepare(`INSERT INTO print_queue_items(shop,queueKey,sourceType,sku,rootSku,title,typeRaw,location,
      quantity,stageKey,childItemsJson,notes,createdBy,createdAt,updatedAt,isRework)
      VALUES(?,'fdm','catalog',?,?,?,'FDM','',?,'needs_printed','[]',?,'Operator',?,?,0)`)
      .run(shop, item.sku, item.sku, item.title || item.sku, item.quantity, item.notes || '', at, at);
    return { ...item, id: Number(result.lastInsertRowid) };
  });
  const store = createFdmLookaheadStore(db, { now: () => new Date(clock), createQueueItems: create });
  const skuMap = new Map([['A', { sku: 'A', type: 'FDM', title: 'Part A', rsq: 100 }]]);
  const source = fs.readFileSync(path.join(__dirname, '../routes.js'), 'utf8');
  const context = vm.createContext({ ...queueService, Map, Set, buildFdmOrderPartVariants,
    normalizeSku: value => String(value || '').trim().toUpperCase(),
    getPrintQueueLabel: key => queueService.getPrintQueueConfig(key).label,
    collectPrintQueueCardSkus: items => items.map(item => item.sku),
    sessionsStore: { syncFdmAwaitingPartsRequest: args => store.syncFdmAwaitingPartsRequest(args),
      getActivePrintQueueItems: ({ queueKey }) => db.prepare('SELECT * FROM print_queue_items WHERE shop=? AND queueKey=? AND removedAt IS NULL AND putAwayAt IS NULL').all(shop, queueKey),
      addPrintQueueItems: () => { throw new Error('FDM should not take the generic catalog path'); } },
  });
  vm.runInContext(source.slice(source.indexOf('function syncAwaitingPartsToPrintQueue('), source.indexOf('function normalizeTrackerOrderId(')), context);
  const demand = (orderId, quantity) => ({ orderId, orderNumber: `#${orderId}`, sku: 'A', title: 'Part A', quantity,
    createdAt: '2026-12-14T12:00:00Z' });
  return { db, store, shop, create, demand,
    scan: (demands, extra = {}) => { clock++; return store.reconcileFdmLookahead({ shop, demands, ...extra }); },
    request: (orderId, quantity, lineItems) => context.syncAwaitingPartsToPrintQueue({ shop, orderId, orderNumber: `#${orderId}`,
      staff: 'Operator', items: quantity ? [{ sku: 'A', quantity }] : [], skuMap, lineItems }),
    active: () => db.prepare('SELECT * FROM print_queue_items WHERE removedAt IS NULL AND putAwayAt IS NULL ORDER BY id').all(),
  };
}

test('the actual awaiting helper hands off the same order before a background refresh without duplicating its card', t => {
  const f = fixture(t); f.scan([f.demand('one', 3)]);
  const original = f.active()[0].id;
  const update = f.request('one', 3);
  assert.equal(update.createdCount, 0);
  assert.deepEqual([...update.queues.fdm.existingOrderSkus], ['A']);
  assert.equal(f.active().length, 1);
  assert.equal(f.active()[0].id, original);
  assert.equal(f.active()[0].quantity, 3);
  const repeat = f.request('one', 3);
  assert.equal(repeat.createdCount, 0);
  assert.equal(f.active().length, 1);
  const linked = f.store.getFdmPrintRequestSources({ shop: f.shop })[original];
  assert.equal(linked.length, 1);
  assert.equal(linked[0].type, 'awaiting');
  assert.equal(linked[0].requestedBy, 'Operator');
});

test('a second order requests its own fresh FDM parts even when that SKU is queued or unrelated output exists', t => {
  const f = fixture(t);
  const manual = f.create({ items: [{ sku: 'A', quantity: 20 }] })[0];
  f.db.prepare("UPDATE print_queue_items SET stageKey='complete',putAwayAt='2026-12-15' WHERE id=?").run(manual.id);
  f.scan([f.demand('one', 3)]);
  const update = f.request('two', 2);
  assert.deepEqual([...update.queues.fdm.addedSkus], ['A']);
  assert.equal(update.createdCount, 1);
  assert.deepEqual(f.active().map(card => card.quantity), [3, 2]);
  const sources = f.store.getFdmPrintRequestSources({ shop: f.shop });
  assert.equal(sources[manual.id], undefined);
  assert.deepEqual(f.active().map(card => sources[card.id][0].orderId), ['one', 'two']);
});

test('same-order printed output stays linked after put-away but cannot fulfil the next order', t => {
  const f = fixture(t); f.scan([f.demand('one', 2)]);
  const original = f.active()[0].id;
  f.db.prepare("UPDATE print_queue_items SET stageKey='complete',putAwayAt='2026-12-15' WHERE id=?").run(original);
  const same = f.request('one', 2);
  assert.equal(same.createdCount, 0);
  assert.deepEqual([...same.queues.fdm.existingOrderSkus], ['A']);
  assert.equal(f.active().length, 0);
  const next = f.request('two', 2);
  assert.equal(next.createdCount, 1);
  assert.equal(f.active()[0].quantity, 2);
  assert.notEqual(f.active()[0].id, original);
});

test('an older in-flight lookahead snapshot cannot replace an immediate awaiting-parts selection', t => {
  const f = fixture(t), old = '2026-12-15T11:59:59.000Z';
  f.scan([f.demand('one', 3)], { snapshotStartedAt: old });
  f.request('one', 1);
  assert.throws(() => f.scan([f.demand('one', 3)], { snapshotStartedAt: old }), { code: 'FDM_LOOKAHEAD_STALE' });
  assert.equal(f.active().length, 1);
  assert.equal(f.active()[0].quantity, 1);
  f.request('one', 0);
  assert.equal(f.active().length, 0);
});

test('a fresh Awaiting Parts request carries each ordered variant even when only one unit is missing', t => {
  const f = fixture(t);
  const result = f.request('one', 1, [
    { id: 'tan', sku: 'A', title: 'Part A', quantity: 2, variantId: 'variant-tan', variantTitle: 'Tan' },
    { id: 'black', sku: 'A', title: 'Part A', quantity: 3, variantId: 'variant-black', variantTitle: 'Black' },
  ]);
  assert.equal(result.createdCount, 1); assert.equal(f.active()[0].quantity, 1);
  const source = f.store.getFdmPrintRequestSources({ shop: f.shop })[f.active()[0].id][0];
  assert.equal(source.type, 'awaiting'); assert.equal(source.quantity, 1);
  assert.deepEqual(source.variants.map(variant => [variant.variantTitle, variant.quantity]), [['Black', 3], ['Tan', 2]]);
  assert.equal(f.request('one', 1).createdCount, 0);
});
