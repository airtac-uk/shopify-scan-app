const test = require('node:test');
const assert = require('node:assert/strict');
const Database = require('better-sqlite3');
const { createFdmDispatchStore } = require('../fdmDispatchStore');
const { createFdmLookaheadStore } = require('../fdmLookaheadStore');
const { createFdmLookaheadService } = require('../fdmLookaheadService');

function fixture(t) {
  const db = new Database(':memory:'); t.after(() => db.close());
  db.exec(`CREATE TABLE print_queue_items(id INTEGER PRIMARY KEY AUTOINCREMENT,shop TEXT,queueKey TEXT,sourceType TEXT,
    sku TEXT,rootSku TEXT,parentSku TEXT,title TEXT,typeRaw TEXT,location TEXT,quantity INTEGER,stageKey TEXT,
    childItemsJson TEXT,customFileName TEXT,customFileUrl TEXT,notes TEXT,createdBy TEXT,createdAt TEXT,updatedAt TEXT,
    completedAt TEXT,putAwayAt TEXT,removedAt TEXT,isRework INTEGER DEFAULT 0)`);
  let clock = Date.parse('2026-12-15T12:00:00Z'), lookahead, orders = [], trackers = [], awaiting = [];
  const now = () => new Date(clock++), shop = 'lookahead-test';
  const dispatch = createFdmDispatchStore(db, { now, getAwaitingParts: () => awaiting,
    getLookaheadDemand: args => lookahead.getFdmLookaheadDemand(args),
    getLookaheadQueueAllowance: args => lookahead.getFdmLookaheadQueueAllowance(args) });
  const create = ({ items, createdBy = 'test' }) => items.map(item => {
    const at = now().toISOString();
    const inserted = db.prepare(`INSERT INTO print_queue_items(shop,queueKey,sourceType,sku,rootSku,title,typeRaw,location,
      quantity,stageKey,childItemsJson,notes,createdBy,createdAt,updatedAt,isRework) VALUES(?,'fdm','catalog',?,?,?,?,?,?,'needs_printed','[]',?,?,?,?,?)`)
      .run(shop, item.sku, item.sku, item.title || item.sku, 'FDM', item.location || '', item.quantity,
        item.notes || '', createdBy, at, at, item.isRework ? 1 : 0);
    return { ...item, id: Number(inserted.lastInsertRowid) };
  });
  lookahead = createFdmLookaheadStore(db, { now, createQueueItems: create });
  const service = createFdmLookaheadService({ store: lookahead, now,
    fetchOrders: async () => ({ complete: true, orders }),
    fetchSheet: async () => ({ skuMap: new Map(['A', 'B'].map(sku => [sku, { sku, type: 'FDM', title: sku, components: [] }])) }),
    getTrackers: async () => trackers, getAwaitingParts: async () => awaiting });
  const order = (id, sku, quantity) => ({ id, name: `#${id}`, createdAt: '2026-12-14T00:00:00Z', tags: ['new_order'],
    lineItems: [{ id: `${id}-line`, sku, quantity, currentQuantity: quantity, unfulfilledQuantity: quantity }] });
  const cards = () => db.prepare("SELECT * FROM print_queue_items WHERE removedAt IS NULL ORDER BY id").all();
  const scan = () => service.refresh({ shop, userId: 'Operator', force: true });
  const printer = (quantityPerPlate = 1) => {
    dispatch.createFdmBridge({ shop, id: 'bridge', name: 'Test bridge' });
    dispatch.saveFdmPrinter({ shop, id: 'printer', name: 'Printer', model: 'H2S', nozzleMm: .4, material: 'PLA', bridgeId: 'bridge', enabled: true });
    dispatch.saveFdmRecipe({ shop, id: 'a', sku: 'A', title: 'A', sourceFileUrl: 'https://drive.google.com/file/d/test-model-file/view',
      sourceFileName: 'A.3mf', quantityPerPlate, compatibleModels: ['H2S'], nozzleMm: .4, material: 'PLA',
      processProfile: '@workshop-default', filamentProfile: '@workshop-default', enabled: true, plateIndex: 1 });
    dispatch.reportFdmPrinter({ shop, printerId: 'printer', status: { state: 'idle', observedAt: now().toISOString(), nozzleMm: .4, material: 'PLA' } });
  };
  return { db, shop, dispatch, lookahead, service, order, create, cards, scan, printer, now,
    setOrders: value => { orders = value; }, setTrackers: value => { trackers = value; }, setAwaiting: value => { awaiting = value; } };
}

test('an unchanged order snapshot reuses existing manual work and one exact lookahead deficit', async t => {
  const f = fixture(t); f.create({ items: [{ sku: 'A', quantity: 2 }] });
  f.setOrders([f.order('one', 'A', 2), f.order('two', 'A', 3)]);
  const first = await f.scan(); assert.equal(first.requiredQuantity, 5); assert.equal(first.addedQuantity, 3);
  assert.deepEqual(f.cards().map(card => card.quantity), [2, 3]);
  const second = await f.scan(); assert.equal(second.addedQuantity, 0); assert.equal(f.cards().length, 2);
  // Existing tracked output assigned to these orders remains covered after put-away.
  f.db.prepare("UPDATE print_queue_items SET stageKey='complete',putAwayAt='2026-12-15' WHERE id=?").run(f.cards()[0].id);
  await f.scan(); assert.deepEqual(f.cards().map(card => card.quantity), [2, 3]);
});

test('an order moving into Awaiting Parts retains just its actual missing FDM requirement', async t => {
  const f = fixture(t); f.setOrders([f.order('one', 'A', 3)]); await f.scan();
  const id = f.cards()[0].id;
  f.setTrackers([{ orderId: 'one', currentStageKey: 'awaiting_parts' }]);
  f.setAwaiting([{ partSku: 'A', orders: [{ orderId: 'one', orderNumber: '#one', quantity: 1, createdAt: '2026-12-14' }] }]);
  await f.scan();
  assert.equal(f.cards().length, 1); assert.equal(f.cards()[0].id, id); assert.equal(f.cards()[0].quantity, 1);
  assert.equal(f.lookahead.getFdmLookaheadDemand({ shop: f.shop }).length, 0);
});

test('cancelling a fully reserved lookahead plate blocks final issue even with zero free excess', async t => {
  const f = fixture(t); f.setOrders([f.order('one', 'A', 1)]); await f.scan(); f.printer();
  const printer = f.dispatch.getFdmDashboard({ shop: f.shop }).printers[0];
  f.dispatch.requestFdmClearAndNext({ shop: f.shop, printerId: printer.id, expectedCycle: printer.cycleId,
    idempotencyKey: 'operator-clear', userId: 'Operator' });
  const command = f.dispatch.claimFdmCommand({ shop: f.shop, bridgeId: 'bridge', workerId: 'worker' });
  assert.ok(command); f.setOrders([]); await f.scan();
  const allowance = f.lookahead.getFdmLookaheadQueueAllowance({ shop: f.shop, id: f.cards()[0].id });
  assert.equal(allowance.excessQuantity, 0); assert.equal(allowance.committedRequiredQuantity, 0);
  assert.throws(() => f.dispatch.validateFdmCommandForStart({ shop: f.shop, bridgeId: 'bridge', id: command.id, workerId: 'worker' }), /Order demand changed/);
  assert.equal(f.cards()[0].quantity, 1, 'reserved print history and original target remain intact');
});

test('printed units consumed by an older order cannot erase a new order’s priority or block its valid plate', async t => {
  const f = fixture(t); f.create({ items: [{ sku: 'B', quantity: 2 }] });
  f.setOrders([f.order('old', 'A', 2), f.order('new', 'A', 2)]); await f.scan(); f.printer(2);
  f.dispatch.saveFdmRecipe({ shop: f.shop, id: 'b', sku: 'B', title: 'B', sourceFileUrl: 'https://drive.google.com/file/d/test-model-file/view',
    sourceFileName: 'B.3mf', quantityPerPlate: 2, compatibleModels: ['H2S'], nozzleMm: .4, material: 'PLA',
    processProfile: '@workshop-default', filamentProfile: '@workshop-default', enabled: true, plateIndex: 1 });
  let printer = f.dispatch.getFdmDashboard({ shop: f.shop }).printers[0];
  f.dispatch.requestFdmClearAndNext({ shop: f.shop, printerId: printer.id, expectedCycle: printer.cycleId,
    idempotencyKey: 'first-clear', userId: 'Operator' });
  const command = f.dispatch.claimFdmCommand({ shop: f.shop, bridgeId: 'bridge', workerId: 'worker' });
  f.dispatch.markFdmCommand({ shop: f.shop, id: command.id, workerId: 'worker', status: 'sent' });
  f.dispatch.reportFdmPrinter({ shop: f.shop, printerId: 'printer', status: { state: 'finished', jobKey: command.jobKey,
    observedAt: f.now().toISOString(), nozzleMm: .4, material: 'PLA' } });
  f.setOrders([f.order('new', 'A', 2)]); await f.scan();
  printer = f.dispatch.getFdmDashboard({ shop: f.shop }).printers[0];
  const next = f.dispatch.requestFdmClearAndNext({ shop: f.shop, printerId: printer.id, expectedCycle: printer.cycleId,
    idempotencyKey: 'second-clear', userId: 'Operator' });
  assert.equal(next.run.recipe.sku, 'A', 'new unpicked demand wins over older stock B despite historical A output');
  const nextCommand = f.dispatch.claimFdmCommand({ shop: f.shop, bridgeId: 'bridge', workerId: 'worker' });
  assert.equal(f.dispatch.validateFdmCommandForStart({ shop: f.shop, bridgeId: 'bridge', id: nextCommand.id, workerId: 'worker' }).canStart, true);
});
