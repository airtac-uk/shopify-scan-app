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
    completedAt TEXT,putAwayAt TEXT,removedAt TEXT,removedBy TEXT,isRework INTEGER DEFAULT 0)`);
  let clock = Date.parse('2026-12-15T12:00:00Z'), lookahead, orders = [], trackers = [], awaiting = [];
  const now = () => new Date(clock++), shop = 'lookahead-test';
  const dispatch = createFdmDispatchStore(db, { now, getAwaitingParts: () => awaiting,
    getPrintRequestSources: args => lookahead.getFdmPrintRequestSources(args),
    getLookaheadQueueAllowances: args => lookahead.getFdmLookaheadQueueAllowances(args),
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
  const skuMap = new Map(['A', 'B'].map(sku => [sku, { sku, type: 'FDM', title: sku, components: [] }]));
  const service = createFdmLookaheadService({ store: lookahead, now,
    fetchOrders: async () => ({ complete: true, orders }),
    fetchSheet: async () => ({ skuMap }),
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
    dispatch.reportFdmPrinter({ shop, printerId: 'printer', status: { state: 'idle', observedAt: now().toISOString(), nozzleMm: .4, material: 'PLA', colourHex: '#000000' } });
  };
  const review = () => {
    const preview = dispatch.getFdmNextJobReview({ shop, printerId: 'printer' });
    return dispatch.saveFdmNextJobReview({ shop, printerId: 'printer', expectedCycle: preview.cycleId,
      expectedFingerprint: preview.fingerprint, queueItemId: preview.target.queueItemId, componentKey: preview.target.componentKey,
      recipeId: preview.recipes[0].id, quantity: preview.recipes[0].quantityPerPlate, colour: 'Black', colourHex: '#000000',
      materialConfirmed: true, userId: 'Operator' });
  };
  return { db, shop, dispatch, lookahead, service, order, create, cards, scan, printer, review, now,
    setSheetRow: (sku, value) => { skuMap.set(sku, { sku, title: sku, components: [], ...value }); },
    setSkipLookahead: (sku, value) => { skuMap.get(sku).skipFdmLookahead = value; },
    setOrders: value => { orders = value; }, setTrackers: value => { trackers = value; }, setAwaiting: value => { awaiting = value; } };
}

test('unchanged orders retain their own fresh FDM requests without adopting unrelated manual work', async t => {
  const f = fixture(t); const manual = f.create({ items: [{ sku: 'A', quantity: 2 }] })[0];
  f.setOrders([f.order('one', 'A', 2), f.order('two', 'A', 3)]);
  const first = await f.scan(); assert.equal(first.requiredQuantity, 5); assert.equal(first.addedQuantity, 5);
  assert.deepEqual(f.cards().map(card => card.quantity), [2, 2, 3]);
  let sources = f.lookahead.getFdmPrintRequestSources({ shop: f.shop });
  assert.equal(sources[manual.id], undefined);
  const orderCard = f.cards().find(card => sources[card.id]?.[0].orderId === 'one');
  assert.equal(orderCard.quantity, 2);
  const second = await f.scan(); assert.equal(second.addedQuantity, 0); assert.equal(f.cards().length, 3);
  // Unrelated output is not stock coverage. This order's own completed output
  // remains linked after putting it away, so its next scan does not reprint it.
  f.db.prepare("UPDATE print_queue_items SET stageKey='complete',putAwayAt='2026-12-15' WHERE id IN (?,?)").run(manual.id, orderCard.id);
  const afterPutAway = await f.scan();
  assert.equal(afterPutAway.addedQuantity, 0);
  assert.equal(afterPutAway.coveredQuantity, 2);
  assert.equal(afterPutAway.queuedQuantity, 3);
  assert.deepEqual(f.cards().map(card => card.quantity), [2, 2, 3]);
  sources = f.lookahead.getFdmPrintRequestSources({ shop: f.shop });
  assert.equal(sources[manual.id], undefined);
  assert.equal(sources[orderCard.id][0].orderId, 'one');
});

test('a new skip flag removes only untouched forecast work and an operator can still request that part', async t => {
  const f = fixture(t), manual = f.create({ items: [{ sku: 'A', quantity: 100 }] })[0];
  f.setOrders([f.order('one', 'A', 2), f.order('two', 'B', 1)]); await f.scan();
  const sources = f.lookahead.getFdmPrintRequestSources({ shop: f.shop });
  const forecast = f.cards().find(card => sources[card.id]?.[0].orderId === 'one');
  f.setSkipLookahead('A', true);
  const skipped = await f.scan();
  assert.equal(skipped.requiredQuantity, 1); assert.equal(skipped.removedQuantity, 2);
  assert.equal(f.cards().some(card => card.id === forecast.id), false);
  assert.equal(f.cards().find(card => card.id === manual.id).quantity, 100);
  assert.deepEqual(f.cards().filter(card => card.id !== manual.id).map(card => [card.sku, card.quantity]), [['B', 1]]);
  const update = f.lookahead.syncFdmAwaitingPartsRequest({ shop: f.shop, orderId: 'one', orderNumber: '#one',
    items: [{ sku: 'A', quantity: 1 }], createdBy: 'Operator' });
  assert.deepEqual(update.addedQuantityBySku, { A: 1 });
  f.setTrackers([{ orderId: 'one', currentStageKey: 'awaiting_parts' }]);
  f.setAwaiting([{ partSku: 'A', orders: [{ orderId: 'one', quantity: 1, reportedBy: 'Operator', createdAt: '2026-12-15' }] }]);
  const again = await f.scan(); assert.equal(again.addedQuantity, 0); assert.equal(again.requiredQuantity, 2);
  const requested = f.lookahead.getFdmPrintRequestSources({ shop: f.shop });
  const explicit = f.cards().filter(card => requested[card.id]?.[0].orderId === 'one');
  assert.equal(explicit.length, 1); assert.equal(explicit[0].quantity, 1);
  assert.equal(requested[explicit[0].id][0].type, 'awaiting');
});

test('skipping a reserved forecast preserves printer history and Awaiting Parts restores the same order request', async t => {
  const f = fixture(t); f.setOrders([f.order('one', 'A', 3)]); await f.scan(); f.printer();
  const printer = f.dispatch.getFdmDashboard({ shop: f.shop }).printers[0];
  f.dispatch.requestFdmClearAndNext({ shop: f.shop, printerId: printer.id, expectedCycle: printer.cycleId,
    idempotencyKey: 'skip-flag-clear', userId: 'Operator', reviewId: f.review().id, bedClear: true });
  const command = f.dispatch.claimFdmCommand({ shop: f.shop, bridgeId: 'bridge', workerId: 'worker' });
  const original = f.cards()[0], runs = f.db.prepare('SELECT * FROM fdm_runs').all(), allocations = f.db.prepare('SELECT * FROM fdm_run_allocations').all();
  f.setSkipLookahead('A', true); await f.scan();
  assert.deepEqual(f.cards()[0], original);
  assert.equal(f.lookahead.getFdmLookaheadQueueAllowance({ shop: f.shop, id: original.id }).remainingAllowed, 0);
  assert.throws(() => f.dispatch.validateFdmCommandForStart({ shop: f.shop, bridgeId: 'bridge', id: command.id, workerId: 'worker' }), /[Oo]rder (?:demand|or its variants) changed/);
  const update = f.lookahead.syncFdmAwaitingPartsRequest({ shop: f.shop, orderId: 'one', orderNumber: '#one',
    items: [{ sku: 'A', quantity: 3 }], createdBy: 'Operator' });
  assert.equal(update.createdCount, 0); assert.equal(f.cards().length, 1); assert.equal(f.cards()[0].id, original.id);
  assert.equal(f.lookahead.getFdmLookaheadQueueAllowance({ shop: f.shop, id: original.id }).remainingAllowed, 2);
  assert.equal(f.lookahead.getFdmPrintRequestSources({ shop: f.shop })[original.id][0].type, 'awaiting');
  assert.deepEqual(f.db.prepare('SELECT * FROM fdm_runs').all(), runs);
  assert.deepEqual(f.db.prepare('SELECT * FROM fdm_run_allocations').all(), allocations);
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
    idempotencyKey: 'operator-clear', userId: 'Operator', reviewId: f.review().id, bedClear: true });
  const command = f.dispatch.claimFdmCommand({ shop: f.shop, bridgeId: 'bridge', workerId: 'worker' });
  assert.ok(command); f.setOrders([]); await f.scan();
  const allowance = f.lookahead.getFdmLookaheadQueueAllowance({ shop: f.shop, id: f.cards()[0].id });
  assert.equal(allowance.excessQuantity, 0); assert.equal(allowance.committedRequiredQuantity, 0);
  assert.throws(() => f.dispatch.validateFdmCommandForStart({ shop: f.shop, bridgeId: 'bridge', id: command.id, workerId: 'worker' }), /[Oo]rder (?:demand|or its variants) changed/);
  assert.equal(f.cards()[0].quantity, 1, 'reserved print history and original target remain intact');
});

test('printed units consumed by an older order cannot erase a new order’s priority or block its valid plate', async t => {
  const f = fixture(t); f.create({ items: [{ sku: 'B', quantity: 2 }] });
  f.setOrders([{ ...f.order('old', 'A', 2), createdAt: '2026-12-13T00:00:00Z' }, f.order('new', 'A', 2)]);
  await f.scan(); f.printer(2);
  const sources = f.lookahead.getFdmPrintRequestSources({ shop: f.shop });
  const oldCard = f.cards().find(card => sources[card.id]?.[0].orderId === 'old');
  const newCard = f.cards().find(card => sources[card.id]?.[0].orderId === 'new');
  assert.ok(oldCard); assert.ok(newCard); assert.notEqual(oldCard.id, newCard.id);
  f.dispatch.saveFdmRecipe({ shop: f.shop, id: 'b', sku: 'B', title: 'B', sourceFileUrl: 'https://drive.google.com/file/d/test-model-file/view',
    sourceFileName: 'B.3mf', quantityPerPlate: 2, compatibleModels: ['H2S'], nozzleMm: .4, material: 'PLA',
    processProfile: '@workshop-default', filamentProfile: '@workshop-default', enabled: true, plateIndex: 1 });
  let printer = f.dispatch.getFdmDashboard({ shop: f.shop }).printers[0];
  const first = f.dispatch.requestFdmClearAndNext({ shop: f.shop, printerId: printer.id, expectedCycle: printer.cycleId,
    idempotencyKey: 'first-clear', userId: 'Operator', reviewId: f.review().id, bedClear: true });
  assert.equal(first.run.recipe.sku, 'A');
  assert.deepEqual(first.run.allocations.map(row => [row.queueItemId, row.quantity]), [[oldCard.id, 2]]);
  const command = f.dispatch.claimFdmCommand({ shop: f.shop, bridgeId: 'bridge', workerId: 'worker' });
  assert.equal(f.dispatch.validateFdmCommandForStart({ shop: f.shop, bridgeId: 'bridge', id: command.id, workerId: 'worker' }).canStart, true);
  f.dispatch.markFdmCommand({ shop: f.shop, id: command.id, workerId: 'worker', status: 'sent' });
  f.dispatch.reportFdmPrinter({ shop: f.shop, printerId: 'printer', status: { state: 'finished', jobKey: command.jobKey,
    observedAt: f.now().toISOString(), nozzleMm: .4, material: 'PLA', colourHex: '#000000' } });
  f.setOrders([f.order('new', 'A', 2)]); await f.scan();
  printer = f.dispatch.getFdmDashboard({ shop: f.shop }).printers[0];
  const next = f.dispatch.requestFdmClearAndNext({ shop: f.shop, printerId: printer.id, expectedCycle: printer.cycleId,
    idempotencyKey: 'second-clear', userId: 'Operator', reviewId: f.review().id, bedClear: true });
  assert.equal(next.run.recipe.sku, 'A', 'new unpicked demand wins over older stock B despite historical A output');
  assert.deepEqual(next.run.allocations.map(row => [row.queueItemId, row.quantity]), [[newCard.id, 2]]);
  assert.equal(f.dispatch.getFdmProgress({ shop: f.shop, id: oldCard.id }).good, 2);
  const nextCommand = f.dispatch.claimFdmCommand({ shop: f.shop, bridgeId: 'bridge', workerId: 'worker' });
  assert.equal(f.dispatch.validateFdmCommandForStart({ shop: f.shop, bridgeId: 'bridge', id: nextCommand.id, workerId: 'worker' }).canStart, true);
});

test('a complete service scan queues separate same-SKU variant cards and Awaiting Parts reuses those exact requests', async t => {
  const f = fixture(t);
  f.setOrders([{ ...f.order('colours', 'A', 6), lineItems: ['Black', 'Tan'].map(variant => ({ id: variant,
    sku: 'A', title: 'Part A', quantity: 3, currentQuantity: 3, unfulfilledQuantity: 3, variantId: variant, variantTitle: variant })) }]);
  const first = await f.scan();
  assert.equal(first.requiredQuantity, 6); assert.equal(first.createdCount, 2);
  const cards = f.cards(), sources = f.lookahead.getFdmPrintRequestSources({ shop: f.shop });
  assert.deepEqual(cards.map(card => [card.quantity, sources[card.id][0].variants[0].variantTitle]), [[3, 'Black'], [3, 'Tan']]);
  assert.equal((await f.scan()).addedQuantity, 0); assert.deepEqual(f.cards(), cards);
  f.setTrackers([{ orderId: 'colours', currentStageKey: 'awaiting_parts' }]);
  f.setAwaiting([{ partSku: 'A', orders: [{ orderId: 'colours', quantity: 6, orderNumber: '#colours' }] }]);
  const handoff = await f.scan(); assert.equal(handoff.createdCount, 0); assert.equal(handoff.addedQuantity, 0);
  assert.deepEqual(f.cards().map(card => card.id), cards.map(card => card.id));
  const after = f.lookahead.getFdmPrintRequestSources({ shop: f.shop });
  assert.ok(cards.every(card => after[card.id][0].type === 'awaiting' && after[card.id][0].variants.length === 1));
});

test('variant sub-SKU cards use multiplied manufacturing quantities and label their ordered parent', async t => {
  const f = fixture(t);
  f.setSheetRow('ASSEMBLY', { type: 'ADAPTER', pickType: 'RACKED', components: ['A'],
    componentItems: [{ sku: 'A', quantityMultiplier: 2, note: '3PCS' }] });
  f.setOrders([{ ...f.order('assembled', 'ASSEMBLY', 2), lineItems: ['Red', 'Green'].map(variant => ({ id: variant,
    sku: 'ASSEMBLY', title: 'Assembly', quantity: 1, currentQuantity: 1, unfulfilledQuantity: 1,
    variantId: variant, variantTitle: variant })) }]);
  const built = await f.scan(); assert.equal(built.requiredQuantity, 12); assert.equal(built.createdCount, 2);
  const sources = f.lookahead.getFdmPrintRequestSources({ shop: f.shop });
  assert.ok(f.cards().every(card => card.sku === 'A' && card.quantity === 6));
  assert.deepEqual(f.cards().map(card => sources[card.id][0].variants.map(variant => [variant.context, variant.sourceSku, variant.quantity])),
    [[['parent', 'ASSEMBLY', 6]], [['parent', 'ASSEMBLY', 6]]]);
});
