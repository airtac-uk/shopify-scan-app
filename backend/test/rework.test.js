const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { createRequire } = require('node:module');
const test = require('node:test');
const Database = require('better-sqlite3');
const queueService = require('../printQueueService');
const { canReworkSheetRow, buildPrintQueueItemsForCatalogSku, applySheetReworkFlags, isPreformQueueItemEligible } = queueService;
const backend = path.join(__dirname, '..');
const row = { sku: 'A', title: 'Part A', pickType: 'RACKED', type: 'SLS', rework: 'Yes', location: 'B3', components: ['B'] };
const skuMap = new Map([['A', row], ['B', { sku: 'B', type: 'SLS', rework: 'No' }]]);

test('REWORK is a sheet flag copied into ordinary print queue requests and their subcomponents', () => {
  for (const value of ['', 'No', '0', '2', 'false']) assert.equal(canReworkSheetRow({ rework: value }), false);
  assert.equal(canReworkSheetRow({ rework: ' yes ' }), true);
  const [item] = buildPrintQueueItemsForCatalogSku({ skuMap, sku: 'a', quantity: 3 });
  assert.equal(item.isRework, true); assert.equal(item.quantity, 3); assert.equal(item.queueKey, 'sls');
  assert.equal(item.childItems.length, 1); assert.equal(item.childItems[0].isRework, false);
  assert.equal(item.childItems[0].quantity, 3); assert.equal(isPreformQueueItemEligible(item), true);
  const changed = new Map([['A', { ...row, rework: 'No' }], ['B', { ...skuMap.get('B'), rework: 'Yes' }]]);
  const [other] = buildPrintQueueItemsForCatalogSku({ skuMap: changed, sku: 'A', quantity: 3 });
  assert.equal(other.isRework, false); assert.equal(other.childItems[0].isRework, true);
  assert.equal(isPreformQueueItemEligible({ ...other, isRework: true }), false);
});

test('current sheet flags override stored flags when an existing queue is reviewed or prepared', () => {
  const old = [{ sku: 'A', isRework: false, childItems: [{ sku: 'B', isRework: true }] }];
  const updated = applySheetReworkFlags({ items: old, skuMap });
  assert.equal(updated[0].isRework, true); assert.equal(updated[0].childItems[0].isRework, false);
  assert.equal(old[0].isRework, false);
});

test('catalogue rework never excludes an uploaded prototype or its legacy file from PreForm', () => {
  const upload = { sku: 'A', isRework: true, customFileName: 'A.stl', customFileUrl: 'drive://original' };
  for (const sourceType of ['custom', 'proto', 'prototype', undefined]) {
    const card = { ...upload, sourceType };
    const [current] = applySheetReworkFlags({ items: [card], skuMap });
    assert.equal(current.sourceType, 'custom');
    assert.equal(current.isRework, false);
    assert.equal(isPreformQueueItemEligible(card), true);
    assert.equal(isPreformQueueItemEligible({ ...card, customFileName: 'A.stp' }), false);
  }
  const [catalog] = applySheetReworkFlags({ items: [{ ...upload, sourceType: 'catalog' }], skuMap });
  assert.equal(catalog.isRework, true);
  assert.equal(isPreformQueueItemEligible(catalog), false);
});

test('flagged rework parts of other types still enter the queue for manual processing', () => {
  const map = new Map([['CNC', { sku: 'CNC', type: 'CNC', rework: 'Yes' }]]);
  const [item] = buildPrintQueueItemsForCatalogSku({ skuMap: map, sku: 'CNC', quantity: 2 });
  assert.equal(item.isRework, true); assert.equal(item.queueKey, 'sls');
  assert.equal(isPreformQueueItemEligible(item), false);
});

test('parent and child flags persist while ordinary stage, quantity and put-away handling remains available', (t) => {
  let db;
  const localRequire = createRequire(path.join(backend, 'sessionsStore.js'));
  const context = vm.createContext({ Buffer, __dirname: backend, console: { log() {} }, module: { exports: {} }, process: { env: {} },
    require: (name) => name === 'better-sqlite3' ? function MemoryDatabase() { db = new Database(':memory:'); return db; } : localRequire(name),
  });
  vm.runInContext(fs.readFileSync(path.join(backend, 'sessionsStore.js'), 'utf8'), context);
  t.after(() => db.close());
  const store = context.module.exports;
  const [proto] = store.addPrintQueueItems({ shop: 'shop-a', items: [{ sourceType: 'custom',
    title: 'A', sku: 'A', customFileName: 'A.stl', customFileUrl: 'drive://A', isRework: true }] });
  assert.equal(db.prepare('SELECT isRework FROM print_queue_items WHERE id=?').get(proto.id).isRework, 0);
  db.prepare('UPDATE print_queue_items SET isRework=1 WHERE id=?').run(proto.id);
  assert.equal(store.getPrintQueueItem({ shop: 'shop-a', id: proto.id }).isRework, false);
  const [item] = buildPrintQueueItemsForCatalogSku({ skuMap, sku: 'A', quantity: 3 });
  item.childItems[0].isRework = true;
  const [saved] = store.addPrintQueueItems({ shop: 'shop-a', items: [item], createdBy: 'operator' });
  assert.equal(saved.isRework, true); assert.equal(saved.childItems[0].isRework, true);
  assert.equal(store.getPrintQueueItem({ shop: 'other-shop', id: saved.id }), null);
  assert.equal(store.updatePrintQueueItemStage({ shop: 'shop-a', id: saved.id, stageKey: 'pre_dye' }).isRework, true);
  const changed = store.updatePrintQueueItemQuantity({ shop: 'shop-a', id: saved.id, quantity: 4 });
  assert.equal(changed.isRework, true); assert.equal(changed.quantity, 4); assert.equal(changed.childItems[0].isRework, true);
  store.updatePrintQueueItemStage({ shop: 'shop-a', id: saved.id, stageKey: 'complete' });
  assert.equal(store.getPrintQueueItem({ shop: 'shop-a', id: saved.id }).isRework, true);
  assert.equal(store.putAwayPrintQueueItem({ shop: 'shop-a', id: saved.id }).item.isRework, true);
});

test('Awaiting Parts uses the usual queue synchronization for REWORK parts and still deduplicates requests', () => {
  const source = fs.readFileSync(path.join(backend, 'routes.js'), 'utf8');
  let created = [];
  const context = vm.createContext({ ...queueService, Map, Set,
    normalizeSku: (s) => String(s || '').trim().toUpperCase(), getPrintQueueLabel: (key) => key,
    collectPrintQueueCardSkus: (items) => items.flatMap((item) => [item.sku, ...(item.childItems || []).map((part) => part.sku)]),
    sessionsStore: { getActivePrintQueueItems: ({ queueKey }) => created.filter((item) => item.queueKey === queueKey),
      addPrintQueueItems: ({ items }) => { created.push(...items); return items; } },
  });
  vm.runInContext(source.slice(source.indexOf('function syncAwaitingPartsToPrintQueue('), source.indexOf('function normalizeTrackerOrderId(')), context);
  context.skuMap = skuMap;
  const first = vm.runInContext('syncAwaitingPartsToPrintQueue({shop:"shop-a",staff:"operator",items:[{sku:"A",quantity:2}],skuMap})', context);
  assert.equal(first.createdCount, 1); assert.equal(created[0].isRework, true);
  assert.equal(created[0].childItems.length, 1);
  const again = vm.runInContext('syncAwaitingPartsToPrintQueue({shop:"shop-a",items:[{sku:"A",quantity:2}],skuMap})', context);
  assert.equal(again.createdCount, 0); assert.equal(again.alreadyQueuedSkus[0], 'A');
});
