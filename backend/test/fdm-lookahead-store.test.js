const test = require('node:test');
const assert = require('node:assert/strict');
const Database = require('better-sqlite3');
const { createFdmDispatchStore } = require('../fdmDispatchStore');
const { createFdmLookaheadStore } = require('../fdmLookaheadStore');

const shop = 'lookahead-shop';
function fixture(t) {
  const db = new Database(':memory:'); t.after(() => db.close());
  db.exec(`CREATE TABLE print_queue_items (
    id INTEGER PRIMARY KEY AUTOINCREMENT,shop TEXT NOT NULL,queueKey TEXT NOT NULL,sourceType TEXT NOT NULL,
    sku TEXT,rootSku TEXT,parentSku TEXT,title TEXT NOT NULL,typeRaw TEXT,location TEXT,quantity INTEGER NOT NULL,rsq INTEGER,
    stageKey TEXT NOT NULL,childItemsJson TEXT,customFileName TEXT,customFileUrl TEXT,notes TEXT,createdBy TEXT,createdAt TEXT NOT NULL,
    updatedAt TEXT NOT NULL,completedAt TEXT,putAwayAt TEXT,removedAt TEXT,removedBy TEXT,isRework INTEGER DEFAULT 0
  );`);
  const dispatch = createFdmDispatchStore(db);
  let clock = Date.parse('2026-12-15T08:00:00Z'), throwCreate = false;
  const queue = ({ shop: tenant = shop, items }) => items.map(item => {
    const timestamp = new Date(clock).toISOString();
    const result = db.prepare(`INSERT INTO print_queue_items
      (shop,queueKey,sourceType,sku,rootSku,title,typeRaw,location,quantity,stageKey,childItemsJson,notes,createdAt,updatedAt,isRework)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(tenant, item.queueKey || 'fdm', item.sourceType || 'catalog', item.sku,
        item.rootSku || item.sku, item.title || item.sku, item.typeRaw || 'FDM', item.location || '', item.quantity,
        item.stageKey || 'needs_printed', JSON.stringify(item.childItems || []), item.notes || '', timestamp, timestamp,
        item.isRework ? 1 : 0);
    if (throwCreate) throw new Error('Injected create failure');
    return { ...item, id: Number(result.lastInsertRowid) };
  });
  const store = createFdmLookaheadStore(db, { createQueueItems: queue, now: () => new Date(clock) });
  const demand = (orderId = 'order-1', sku = 'A', quantity = 2, extra = {}) => ({ orderId, orderNumber: `#${orderId}`,
    sku, quantity, title: `Part ${sku}`, createdAt: '2026-12-14T10:00:00Z', ...extra });
  const scan = (demands = [demand()], extra = {}) => { clock++; return store.reconcileFdmLookahead({ shop, demands, ...extra }); };
  const active = () => db.prepare("SELECT * FROM print_queue_items WHERE shop=? AND queueKey='fdm' AND removedAt IS NULL AND putAwayAt IS NULL ORDER BY id").all(shop);
  const card = (sku = 'A', quantity = 2, extra = {}) => queue({ shop, items: [{ sku, quantity, ...extra }] })[0].id;
  let sequence = 0;
  const credit = (id, { good = 0, reserved = 0, componentKey = 'root', sku = 'A' } = {}) => {
    const timestamp = new Date(clock).toISOString(), runId = `run-${++sequence}`, state = reserved ? 'running' : 'cleared';
    db.prepare(`INSERT INTO fdm_runs(shop,id,printerId,recipeId,recipeJson,state,jobKey,createdAt)
      VALUES (?,?,?,?,?,?,?,?)`).run(shop, runId, runId, 'test-recipe', '{}', state, runId, timestamp);
    db.prepare(`INSERT INTO fdm_run_allocations(shop,runId,queueItemId,componentKey,sku,quantity,goodQuantity)
      VALUES (?,?,?,?,?,?,?)`).run(shop, runId, id, componentKey, sku, reserved || good, good);
    if (reserved) db.prepare("UPDATE print_queue_items SET stageKey='in_build' WHERE id=?").run(id);
  };
  const orderCard = (orderId, sku = 'A') => db.prepare(`SELECT q.* FROM print_queue_items q
    JOIN fdm_lookahead_cards c ON c.shop=q.shop AND c.queueItemId=q.id
    WHERE c.shop=? AND c.orderId=? AND c.sku=? AND q.removedAt IS NULL AND q.putAwayAt IS NULL ORDER BY q.id DESC`).get(shop, orderId, sku);
  const legacyLinks = (id, { owned = false } = {}) => {
    const previous = db.prepare('SELECT queueItemId FROM fdm_lookahead_cards WHERE shop=?').all(shop);
    db.prepare('UPDATE fdm_lookahead_allocations SET queueItemId=? WHERE shop=?').run(id, shop);
    for (const row of previous) {
      if (row.queueItemId === id) continue;
      db.prepare('DELETE FROM fdm_lookahead_cards WHERE shop=? AND queueItemId=?').run(shop, row.queueItemId);
      db.prepare('DELETE FROM print_queue_items WHERE shop=? AND id=?').run(shop, row.queueItemId);
    }
    if (owned) db.prepare('INSERT OR REPLACE INTO fdm_lookahead_cards(shop,queueItemId,sku,createdAt,orderId) VALUES(?,?,?,?,?)')
      .run(shop, id, 'A', new Date(clock).toISOString(), '');
  };
  const dismiss = (id, userId = 'Casey', tenant = shop) => db.transaction(() => {
    const at = new Date(++clock).toISOString();
    db.prepare('UPDATE print_queue_items SET removedAt=?,removedBy=?,updatedAt=? WHERE shop=? AND id=?')
      .run(at, userId, at, tenant, id);
    return store.dismissFdmLookaheadQueueItem({ shop: tenant, id, userId, dismissedAt: at });
  }).immediate();
  return { db, store, dispatch, demand, scan, active, card, credit, orderCard, legacyLinks, dismiss,
    tick: (milliseconds = 1) => { clock += milliseconds; return new Date(clock).toISOString(); },
    row: id => db.prepare('SELECT * FROM print_queue_items WHERE id=?').get(id),
    failCreate: () => { throwCreate = true; } };
}

test('lookahead creates a fresh exact flat card per order and SKU, with stable cards across repeated scans and restart', t => {
  const f = fixture(t), demands = [f.demand('one', 'A', 2), f.demand('two', 'A', 3)];
  const first = f.scan(demands);
  assert.equal(first.requiredQuantity, 5); assert.equal(first.queuedQuantity, 5); assert.equal(first.coveredQuantity, 0);
  assert.equal(first.addedQuantity, 5); assert.equal(first.createdCount, 2);
  assert.equal(f.active().length, 2); assert.equal(f.orderCard('one').quantity, 2); assert.equal(f.orderCard('two').quantity, 3);
  assert.notEqual(f.orderCard('one').id, f.orderCard('two').id);
  assert.ok(f.active().every(row => row.sourceType === 'catalog' && row.childItemsJson === '[]'));
  const cards = f.active();
  const again = f.scan(demands);
  assert.equal(again.addedQuantity, 0); assert.equal(again.queuedQuantity, 5); assert.deepEqual(f.active(), cards);
  const restored = createFdmLookaheadStore(f.db, { createQueueItems() { throw new Error('Must not recreate'); } });
  assert.equal(restored.reconcileFdmLookahead({ shop, demands }).addedQuantity, 0);
});

test('deleting a linked request persists audited dismissal without counting printed units or recreating it after restart', t => {
  const f = fixture(t); f.scan(); const id = f.active()[0].id;
  const before = f.store.getFdmLookaheadStatus({ shop });
  assert.equal(f.dismiss(id).dismissedQuantity, 2);
  const saved = f.db.prepare('SELECT * FROM fdm_lookahead_dismissals WHERE shop=?').all(shop);
  assert.equal(saved.length, 1); assert.equal(saved[0].queueItemId, id); assert.equal(saved[0].orderId, 'order-1');
  assert.equal(saved[0].sku, 'A'); assert.equal(saved[0].quantity, 2); assert.equal(saved[0].dismissedBy, 'Casey');
  assert.equal(saved[0].dismissedAt, f.row(id).removedAt);
  assert.equal(f.db.prepare('SELECT quantity FROM fdm_lookahead_demands WHERE shop=?').get(shop).quantity, 2, 'raw order demand remains unchanged');
  const status = f.store.getFdmLookaheadStatus({ shop });
  assert.equal(status.requiredQuantity, 0); assert.equal(status.queuedQuantity, 0); assert.equal(status.coveredQuantity, 0);
  assert.equal(status.dismissedQuantity, 2); assert.equal(status.lastScannedAt, before.lastScannedAt);
  assert.deepEqual(f.store.getFdmLookaheadDemand({ shop }), []); assert.deepEqual(f.store.getFdmPrintRequestSources({ shop }), {});
  assert.equal(f.store.getFdmLookaheadQueueAllowance({ shop, id }), null);
  const restored = createFdmLookaheadStore(f.db, { createQueueItems() { throw new Error('Deleted request must not be recreated'); } });
  const repeated = restored.reconcileFdmLookahead({ shop, demands: [f.demand()], scannedAt: f.tick(1000) });
  assert.equal(repeated.addedQuantity, 0); assert.equal(repeated.dismissedQuantity, 2); assert.equal(f.active().length, 0);
  assert.equal(restored.dismissFdmLookaheadQueueItem({ shop, id, userId: 'Someone else' }).replayed, true);
  assert.deepEqual(f.db.prepare('SELECT * FROM fdm_lookahead_dismissals WHERE shop=?').all(shop), saved, 'repeat deletion cannot multiply dismissal credit or rewrite its audit');
});

test('dismissal affects only existing order units while increases and other orders create fresh demand', t => {
  const f = fixture(t); f.scan(); f.dismiss(f.active()[0].id);
  const changed = f.scan([f.demand('order-1', 'A', 5), f.demand('another', 'A', 2)]);
  assert.equal(changed.requiredQuantity, 5); assert.equal(changed.dismissedQuantity, 2);
  assert.equal(changed.queuedQuantity, 5); assert.equal(changed.coveredQuantity, 0); assert.equal(changed.addedQuantity, 5);
  assert.equal(f.orderCard('order-1').quantity, 3); assert.equal(f.orderCard('another').quantity, 2);
  assert.equal(f.store.getFdmLookaheadDemand({ shop })[0].totalQuantity, 5);
  assert.equal(f.store.getFdmLookaheadDemand({ shop })[0].priorityQuantity, 5);
  f.scan([]);
  assert.equal(f.scan([f.demand()]).addedQuantity, 0, 'unchanged retired request remains dismissed when found again');
});

test('unchanged Awaiting Parts handoff cannot resurrect dismissed work or claim it was added', t => {
  const f = fixture(t); f.scan(); f.dismiss(f.active()[0].id);
  const submit = quantity => f.store.syncFdmAwaitingPartsRequest({ shop, orderId: 'order-1',
    items: [{ sku: 'A', quantity }], createdBy: 'Taylor' });
  const handoff = submit(2);
  assert.deepEqual(handoff.addedSkus, []); assert.deepEqual(handoff.alreadyQueuedSkus, []);
  assert.deepEqual(handoff.dismissedSkus, ['A']); assert.deepEqual(handoff.addedQuantityBySku, {});
  assert.equal(f.active().length, 0); assert.equal(submit(2).createdCount, 0);
  assert.deepEqual(submit(3).addedQuantityBySku, { A: 1 });
  assert.equal(f.active()[0].quantity, 1); assert.deepEqual(submit(3).alreadyQueuedSkus, ['A']);
  f.tick(1000);
  assert.equal(f.scan([f.demand('order-1', 'A', 3, { demandType: 'awaiting' })]).addedQuantity, 0);
});

test('deleting one colour preserves the other colour and new colours of the same SKU', t => {
  const f = fixture(t), variant = (colour, quantity) => ({ variantTitle: colour, quantity, sourceSku: 'A' });
  f.scan([f.demand('one', 'A', 5, { variants: [variant('Black', 2), variant('Tan', 3)] })]);
  const sources = f.store.getFdmPrintRequestSources({ shop });
  const black = f.active().find(card => sources[card.id][0].variants[0].variantTitle === 'Black');
  const tan = f.active().find(card => sources[card.id][0].variants[0].variantTitle === 'Tan');
  f.dismiss(black.id);
  assert.deepEqual(f.active().map(card => card.id), [tan.id]);
  const changed = f.scan([f.demand('one', 'A', 9, { variants: [variant('Black', 3), variant('Tan', 3), variant('Red', 3)] })]);
  assert.equal(changed.requiredQuantity, 7); assert.equal(changed.dismissedQuantity, 2); assert.equal(changed.addedQuantity, 4);
  const current = f.store.getFdmPrintRequestSources({ shop });
  assert.deepEqual(f.active().map(card => [current[card.id][0].variants[0].variantTitle, card.quantity]), [['Tan', 3], ['Black', 1], ['Red', 3]]);
  const changedColour = f.scan([f.demand('one', 'A', 2, { variants: [variant('Blue', 2)] })]);
  assert.equal(changedColour.dismissedQuantity, 0); assert.equal(changedColour.addedQuantity, 2);
});

test('deleting a legacy manual catalogue card also dismisses only its linked order units', t => {
  const f = fixture(t), id = f.card('A', 10);
  f.scan(); f.legacyLinks(id);
  assert.equal(f.store.isFdmLookaheadQueueItem({ shop, id }), false);
  assert.equal(f.dismiss(id).dismissedQuantity, 2);
  assert.equal(f.scan().addedQuantity, 0); assert.equal(f.active().length, 0);
  assert.equal(f.scan([f.demand(), f.demand('new-order', 'A', 2)]).addedQuantity, 2);
  assert.equal(f.orderCard('new-order').quantity, 2);
});

test('deleting a linked manual parent dismisses each linked child demand without suppressing spare batch quantity', t => {
  const f = fixture(t), id = f.card('PARENT', 4, { childItems: [{ sku: 'A', quantity: 8 }] });
  f.scan([f.demand('one', 'A', 2)]);
  const old = f.active().find(card => card.id !== id);
  f.db.prepare('UPDATE fdm_lookahead_allocations SET queueItemId=?,componentKey=? WHERE shop=? AND queueItemId=?')
    .run(id, 'child:0:A', shop, old.id);
  f.db.prepare('DELETE FROM fdm_lookahead_cards WHERE shop=? AND queueItemId=?').run(shop, old.id);
  f.db.prepare('DELETE FROM print_queue_items WHERE shop=? AND id=?').run(shop, old.id);
  assert.equal(f.dismiss(id).dismissedQuantity, 2);
  const result = f.scan([f.demand('one', 'A', 4), f.demand('two', 'A', 1)]);
  assert.equal(result.dismissedQuantity, 2); assert.equal(result.requiredQuantity, 3); assert.equal(result.addedQuantity, 3);
  assert.equal(f.orderCard('one').quantity, 2); assert.equal(f.orderCard('two').quantity, 1);
});

test('unlinked catalogue and prototype deletion adds no demand dismissal', t => {
  const f = fixture(t), manual = f.card('A', 10), prototype = f.card('A', 4, { sourceType: 'custom' });
  assert.equal(f.dismiss(manual).dismissedQuantity, 0); assert.equal(f.dismiss(prototype).dismissedQuantity, 0);
  assert.equal(f.db.prepare('SELECT COUNT(*) count FROM fdm_lookahead_dismissals').get().count, 0);
  assert.equal(f.scan().addedQuantity, 2);
});

test('deletion advances the stale-snapshot boundary and cannot dismiss another tenant’s matching order', t => {
  const f = fixture(t); f.scan(); const id = f.active()[0].id, started = f.store.getFdmLookaheadStatus({ shop }).snapshotStartedAt;
  assert.equal(f.dismiss(id, 'Casey', 'other-shop').dismissedQuantity, 0); assert.equal(f.active().length, 1);
  f.dismiss(id);
  assert.throws(() => f.scan([f.demand()], { snapshotStartedAt: started }), { code: 'FDM_LOOKAHEAD_STALE' });
  assert.equal(f.store.reconcileFdmLookahead({ shop: 'other-shop', demands: [f.demand()], scannedAt: f.tick() }).addedQuantity, 2);
  assert.equal(f.db.prepare('SELECT COUNT(*) count FROM fdm_lookahead_dismissals WHERE shop=?').get('other-shop').count, 0);
});

test('linked physical work cannot be dismissed and a failed deletion rolls back its soft removal', t => {
  for (const type of ['printed', 'reserved', 'manual printing']) {
    const f = fixture(t); f.scan(); const id = f.active()[0].id;
    if (type === 'printed') f.credit(id, { good: 1 });
    if (type === 'reserved') f.credit(id, { reserved: 1 });
    if (type === 'manual printing') f.db.prepare("UPDATE print_queue_items SET stageKey='in_build' WHERE id=?").run(id);
    const before = f.row(id);
    assert.throws(() => f.dismiss(id), { code: 'FDM_QUEUE_ITEM_ALLOCATED' }, type);
    assert.deepEqual(f.row(id), before); assert.equal(f.db.prepare('SELECT COUNT(*) count FROM fdm_lookahead_dismissals').get().count, 0);
  }
});

test('deletion and Awaiting Parts handoff preserve unrelated rework demand metadata', t => {
  const f = fixture(t);
  f.scan([f.demand('one'), f.demand('rework', 'B', 3, { isRework: true })]);
  const rework = f.orderCard('rework', 'B');
  f.dismiss(f.orderCard('one').id);
  const read = () => f.db.prepare('SELECT isRework FROM fdm_lookahead_demands WHERE shop=? AND orderId=?').get(shop, 'rework').isRework;
  assert.equal(read(), 1); assert.equal(f.row(rework.id).isRework, 1);
  f.store.syncFdmAwaitingPartsRequest({ shop, orderId: 'one', items: [{ sku: 'A', quantity: 2 }], createdBy: 'Taylor' });
  assert.equal(read(), 1); assert.equal(f.row(rework.id).isRework, 1);
});

test('unrelated queued, printing and completed root/sub-SKU work never substitutes for a fresh order request', t => {
  const f = fixture(t);
  const manual = f.card('PARENT', 2, { childItems: [{ sku: 'A', quantity: 4 }], notes: 'operator stock batch' });
  f.credit(manual, { componentKey: 'child:0:A', reserved: 2 });
  const before = f.row(manual);
  const result = f.scan([f.demand('one', 'A', 6)]);
  assert.equal(result.coveredQuantity, 0); assert.equal(result.queuedQuantity, 6); assert.equal(result.addedQuantity, 6);
  assert.deepEqual(f.row(manual), before);
  assert.equal(f.active().length, 2); assert.equal(f.orderCard('one').quantity, 6);
  assert.equal(f.scan([f.demand('one', 'A', 6)]).addedQuantity, 0);
  const completed = f.card('A', 20, { stageKey: 'complete' });
  assert.equal(f.scan([f.demand('one', 'A', 6), f.demand('two', 'A', 3)]).addedQuantity, 3);
  assert.equal(f.orderCard('two').quantity, 3); assert.equal(f.row(completed).quantity, 20);
});

test('prototype uploads never cover catalogue order demand', t => {
  const f = fixture(t); f.card('A', 100, { sourceType: 'custom' });
  assert.equal(f.scan().addedQuantity, 2); assert.equal(f.active().length, 2);
});

test('confirmed output remains tied to the same order after put-away and cannot cover a second order again', t => {
  const f = fixture(t); f.scan(); const id = f.active()[0].id;
  f.credit(id, { good: 2 });
  f.db.prepare("UPDATE print_queue_items SET stageKey='complete',putAwayAt='2026-12-15T08:00:01Z' WHERE id=?").run(id);
  const after = f.scan(); assert.equal(after.addedQuantity, 0); assert.equal(after.coveredQuantity, 2); assert.equal(after.queuedQuantity, 0);
  f.scan([]);
  const next = f.scan([f.demand('new-order', 'A', 2)]);
  assert.equal(next.addedQuantity, 2); assert.equal(f.active().length, 1);
  assert.notEqual(f.active()[0].id, id);
});

test('legacy manual batch links remain durable for that same order after put-away, without assuming spare shelf stock', t => {
  const f = fixture(t), id = f.card('A', 10, { stageKey: 'complete' });
  f.scan(); f.legacyLinks(id);
  assert.equal(f.scan().coveredQuantity, 2);
  f.db.prepare("UPDATE print_queue_items SET putAwayAt='2026-12-15T08:00:01Z' WHERE id=?").run(id);
  assert.equal(f.scan().addedQuantity, 0);
  assert.equal(f.scan([f.demand(), f.demand('another', 'A', 1)]).addedQuantity, 1);
});

test('quantity increases grow only untouched lookahead cards, and decreases retire only their unstarted excess', t => {
  const f = fixture(t); f.scan(); const id = f.active()[0].id;
  assert.equal(f.scan([f.demand('order-1', 'A', 5)]).addedQuantity, 3);
  assert.equal(f.active().length, 1); assert.equal(f.row(id).quantity, 5);
  assert.equal(f.scan([f.demand('order-1', 'A', 1)]).removedQuantity, 4); assert.equal(f.row(id).quantity, 1);
  assert.equal(f.scan([]).removedQuantity, 1); assert.ok(f.row(id).removedAt); assert.equal(f.active().length, 0);
});

test('cancelled demand cannot dispatch unprinted leftovers from a protected partial card', t => {
  const f = fixture(t); f.scan([f.demand('order-1', 'A', 5)]); const id = f.active()[0].id;
  f.credit(id, { good: 2 }); f.db.prepare("UPDATE print_queue_items SET stageKey='in_build' WHERE id=?").run(id);
  const before = f.row(id);
  f.scan([]);
  assert.deepEqual(f.row(id), before, 'printing/history card must not be resized or removed');
  assert.deepEqual(f.store.getFdmLookaheadQueueAllowance({ shop, id }), {
    managed: true, lookahead: true, activeRequiredQuantity: 0, committedRequiredQuantity: 2, remainingAllowed: 0, excessQuantity: 3, redundant: true,
    printedQuantity: 2, canCloseRemainder: true, requestOrderId: 'order-1', demandType: 'unpicked',
    variantKey: null, variant: null, variantAmbiguous: false });
});

test('decreased demand caps a partial card and a different order gets fresh work instead of its unprinted remainder', t => {
  const f = fixture(t); f.scan([f.demand('one', 'A', 5)]); const id = f.active()[0].id;
  f.credit(id, { good: 2 }); f.db.prepare("UPDATE print_queue_items SET stageKey='in_build' WHERE id=?").run(id);
  f.scan([f.demand('one', 'A', 2)]);
  assert.equal(f.row(id).quantity, 5); assert.equal(f.store.getFdmLookaheadQueueAllowance({ shop, id }).remainingAllowed, 0);
  const result = f.scan([f.demand('one', 'A', 2), f.demand('two', 'A', 3)]);
  assert.equal(result.addedQuantity, 3); assert.equal(f.store.getFdmLookaheadQueueAllowance({ shop, id }).remainingAllowed, 0);
  assert.equal(f.orderCard('two').quantity, 3); assert.notEqual(f.orderCard('two').id, id);
  assert.equal(f.store.getFdmLookaheadQueueAllowance({ shop, id: f.orderCard('two').id }).remainingAllowed, 3);
});

test('active printer reservations are never resized or removed by cancelled order reconciliation', t => {
  const f = fixture(t); f.scan([f.demand('one', 'A', 5)]); const id = f.active()[0].id;
  f.credit(id, { reserved: 2 }); const before = f.row(id);
  f.scan([]); assert.deepEqual(f.row(id), before);
  assert.equal(f.store.getFdmLookaheadQueueAllowance({ shop, id }).remainingAllowed, 0);
  assert.equal(f.store.getFdmLookaheadQueueAllowance({ shop, id }).excessQuantity, 3);
});

test('new-order to awaiting-parts handoff keeps its card and only unpicked demand affects forecast priority', t => {
  const f = fixture(t); f.scan(); const id = f.active()[0].id;
  assert.equal(f.store.getFdmLookaheadDemand({ shop })[0].totalQuantity, 2);
  const result = f.scan([f.demand('order-1', 'A', 2, { demandType: 'awaiting' })]);
  assert.equal(result.addedQuantity, 0); assert.equal(f.active()[0].id, id);
  assert.deepEqual(f.store.getFdmLookaheadDemand({ shop }), []);
  assert.equal(f.store.getFdmLookaheadQueueAllowance({ shop, id }).remainingAllowed, 2);
  const both = f.scan([f.demand('order-1', 'A', 5), f.demand('order-1', 'A', 2, { demandType: 'awaiting' })]);
  assert.equal(both.requiredQuantity, 2, 'explicit awaiting selection supersedes the same unpicked order part');
});

test('queue creation failure rolls back demand, allocation changes and partial inserted cards together', t => {
  const f = fixture(t); f.scan(); const previousStatus = f.store.getFdmLookaheadStatus({ shop });
  f.failCreate();
  assert.throws(() => f.scan([f.demand(), f.demand('two', 'B', 3)]), /Injected create failure/);
  assert.equal(f.active().length, 1); assert.equal(f.active()[0].sku, 'A');
  assert.deepEqual(f.store.getFdmLookaheadStatus({ shop }), previousStatus);
  assert.equal(f.store.getFdmLookaheadDemand({ shop }).length, 1);
});

test('older snapshots and malformed demands cannot retire newer valid work', t => {
  const f = fixture(t); f.scan([f.demand()], { snapshotStartedAt: '2026-12-15T08:00:00Z' });
  assert.throws(() => f.scan([], { snapshotStartedAt: '2026-12-15T07:59:00Z' }), { code: 'FDM_LOOKAHEAD_STALE' });
  for (const value of [0, -1, .5, 1000001, NaN]) assert.throws(() => f.scan([f.demand('one', 'A', value)]));
  assert.throws(() => f.scan([f.demand('one', 'A'.repeat(201), 2)]), /valid part SKU/);
  assert.equal(f.active()[0].quantity, 2);
  const failed = f.store.recordFdmLookaheadFailure({ shop, error: 'Fetch failed Bearer private-token' });
  assert.equal(failed.requiredQuantity, 2); assert.match(failed.error, /\[redacted\]/); assert.doesNotMatch(failed.error, /private-token/);
});

test('different shops cannot consume each other’s cards or persisted demand', t => {
  const f = fixture(t); f.card('A', 20);
  const other = f.store.reconcileFdmLookahead({ shop: 'other-shop', demands: [f.demand()] });
  assert.equal(other.addedQuantity, 2); assert.equal(other.coveredQuantity, 0);
  assert.equal(f.store.getFdmLookaheadStatus({ shop }).lastScannedAt, null);
  assert.deepEqual(f.store.getFdmLookaheadDemand({ shop }), []);
  assert.equal(f.store.getFdmLookaheadQueueAllowance({ shop, id: 2 }), null);
});

test('explicit closing of a cancelled partial card puts away only actual output and preserves every printer record', t => {
  const f = fixture(t); f.scan([f.demand('one', 'A', 5)]); const id = f.active()[0].id;
  f.credit(id, { good: 2 }); f.db.prepare("UPDATE print_queue_items SET stageKey='in_build' WHERE id=?").run(id);
  f.scan([]);
  const runs = f.db.prepare('SELECT * FROM fdm_runs').all(), allocations = f.db.prepare('SELECT * FROM fdm_run_allocations').all();
  const result = f.store.closeFdmLookaheadRemainder({ shop, id, userId: 'Operator' });
  assert.equal(result.previousQuantity, 5); assert.equal(result.quantity, 2); assert.equal(result.replayed, false);
  assert.equal(f.row(id).quantity, 2); assert.equal(f.row(id).stageKey, 'complete');
  assert.deepEqual(f.db.prepare('SELECT * FROM fdm_runs').all(), runs);
  assert.deepEqual(f.db.prepare('SELECT * FROM fdm_run_allocations').all(), allocations);
  const audit = f.db.prepare('SELECT * FROM fdm_lookahead_remainder_closures').get();
  assert.equal(audit.completedBy, 'Operator'); assert.equal(audit.previousQuantity, 5); assert.equal(audit.quantity, 2);
  const again = f.store.closeFdmLookaheadRemainder({ shop, id, userId: 'Another operator' });
  assert.equal(again.replayed, true); assert.equal(again.completedBy, 'Operator');
  assert.equal(again.allowance.canCloseRemainder, false);
});

test('closing a remainder is blocked during printing, without output, for ordinary cards or when demand is uncovered', t => {
  const f = fixture(t); f.scan([f.demand('one', 'A', 5)]); const id = f.active()[0].id;
  assert.throws(() => f.store.closeFdmLookaheadRemainder({ shop, id, userId: 'Operator' }), { code: 'FDM_LOOKAHEAD_REMAINDER_BLOCKED' });
  f.credit(id, { good: 2 }); f.db.prepare("UPDATE print_queue_items SET stageKey='in_build' WHERE id=?").run(id);
  assert.throws(() => f.store.closeFdmLookaheadRemainder({ shop, id, userId: 'Operator' }), { code: 'FDM_LOOKAHEAD_REMAINDER_BLOCKED' });
  f.scan([]); f.credit(id, { reserved: 1 });
  assert.throws(() => f.store.closeFdmLookaheadRemainder({ shop, id, userId: 'Operator' }), { code: 'FDM_LOOKAHEAD_REMAINDER_BLOCKED' });
  const manual = f.card('MANUAL', 3); f.credit(manual, { good: 1, sku: 'MANUAL' });
  assert.throws(() => f.store.closeFdmLookaheadRemainder({ shop, id: manual, userId: 'Operator' }), { code: 'FDM_LOOKAHEAD_REMAINDER_BLOCKED' });
  assert.equal(f.db.prepare('SELECT COUNT(*) AS count FROM fdm_lookahead_remainder_closures').get().count, 0);
});

test('historically consumed parts cannot be reused to close a different active order’s required remainder', t => {
  const f = fixture(t); f.scan([f.demand('one', 'A', 5)]); const id = f.active()[0].id;
  f.credit(id, { good: 2 }); f.db.prepare("UPDATE print_queue_items SET stageKey='in_build' WHERE id=?").run(id);
  f.scan([f.demand('one', 'A', 2), f.demand('two', 'A', 2)]);
  f.scan([f.demand('two', 'A', 2)]);
  const secondId = f.orderCard('two').id;
  assert.notEqual(secondId, id);
  const historical = f.store.getFdmLookaheadQueueAllowance({ shop, id });
  assert.equal(historical.activeRequiredQuantity, 0); assert.equal(historical.printedQuantity, 2);
  assert.equal(historical.remainingAllowed, 0); assert.equal(historical.canCloseRemainder, true);
  const allowed = f.store.getFdmLookaheadQueueAllowance({ shop, id: secondId });
  assert.equal(allowed.activeRequiredQuantity, 2); assert.equal(allowed.printedQuantity, 0);
  assert.equal(allowed.remainingAllowed, 2); assert.equal(allowed.canCloseRemainder, false);
  assert.throws(() => f.store.closeFdmLookaheadRemainder({ shop, id: secondId, userId: 'Operator' }), { code: 'FDM_LOOKAHEAD_REMAINDER_BLOCKED' });
});

test('a failed target update rolls back the explicit remainder audit too', t => {
  const f = fixture(t); f.scan([f.demand('one', 'A', 5)]); const id = f.active()[0].id;
  f.credit(id, { good: 2 }); f.db.prepare("UPDATE print_queue_items SET stageKey='in_build' WHERE id=?").run(id); f.scan([]);
  f.db.exec("CREATE TRIGGER reject_remainder BEFORE UPDATE OF quantity ON print_queue_items BEGIN SELECT RAISE(ABORT,'injected target failure'); END;");
  assert.throws(() => f.store.closeFdmLookaheadRemainder({ shop, id, userId: 'Operator' }), /injected target failure/);
  assert.equal(f.row(id).quantity, 5); assert.equal(f.row(id).stageKey, 'in_build');
  assert.equal(f.db.prepare('SELECT COUNT(*) AS count FROM fdm_lookahead_remainder_closures').get().count, 0);
});

test('final start commitment includes consumed printed history but excludes cancelled unprinted reservations', t => {
  const f = fixture(t); f.scan([f.demand('one', 'A', 5)]); const id = f.active()[0].id;
  f.credit(id, { good: 2 }); f.db.prepare("UPDATE print_queue_items SET stageKey='in_build' WHERE id=?").run(id);
  f.scan([f.demand('one', 'A', 2), f.demand('two', 'A', 2)]); f.scan([f.demand('two', 'A', 2)]);
  const secondId = f.orderCard('two').id; f.credit(secondId, { reserved: 2 });
  const history = f.store.getFdmLookaheadQueueAllowance({ shop, id });
  assert.equal(history.activeRequiredQuantity, 0); assert.equal(history.committedRequiredQuantity, 2);
  let allowance = f.store.getFdmLookaheadQueueAllowance({ shop, id: secondId });
  assert.equal(allowance.activeRequiredQuantity, 2); assert.equal(allowance.committedRequiredQuantity, 2);
  f.scan([]); allowance = f.store.getFdmLookaheadQueueAllowance({ shop, id: secondId });
  assert.equal(allowance.activeRequiredQuantity, 0); assert.equal(allowance.committedRequiredQuantity, 0);
  assert.equal(f.store.getFdmLookaheadQueueAllowance({ shop, id }).committedRequiredQuantity, 2);
  const other = fixture(t); other.scan([other.demand('one', 'B', 4)]); const b = other.active()[0].id;
  other.credit(b, { reserved: 4, sku: 'B' }); other.scan([]);
  const fullyReserved = other.store.getFdmLookaheadQueueAllowance({ shop, id: b });
  assert.equal(fullyReserved.excessQuantity, 0); assert.equal(fullyReserved.committedRequiredQuantity, 0);
});

test('retiring one order never donates its unprinted work or a manual batch to the next order', t => {
  const f = fixture(t), id = f.card('A', 10);
  assert.equal(f.scan([f.demand('old', 'A', 10)]).addedQuantity, 10);
  const oldId = f.orderCard('old').id;
  const result = f.scan([f.demand('new', 'A', 10)]);
  assert.equal(result.addedQuantity, 10); assert.equal(result.coveredQuantity, 0); assert.equal(result.queuedQuantity, 10);
  assert.equal(f.active().length, 2); assert.ok(f.row(oldId).removedAt); assert.equal(f.row(id).quantity, 10);
  assert.notEqual(f.orderCard('new').id, oldId); assert.notEqual(f.orderCard('new').id, id);
});

test('legacy shared history retains a single physical commitment budget while a new order gets fresh work', t => {
  const f = fixture(t), id = f.card('A', 10);
  f.scan([f.demand('old-one', 'A', 2), f.demand('old-two', 'A', 2)]);
  f.legacyLinks(id);
  f.credit(id, { good: 2 });
  const result = f.scan([f.demand('new', 'A', 8)]);
  assert.equal(result.addedQuantity, 8); assert.equal(f.active().length, 2);
  const old = f.db.prepare("SELECT SUM(quantity) AS quantity FROM fdm_lookahead_allocations WHERE orderId LIKE 'old-%'").get();
  assert.equal(old.quantity, 2);
  const next = f.db.prepare("SELECT quantity,queueItemId FROM fdm_lookahead_allocations WHERE orderId='new'").get();
  assert.equal(next.quantity, 8); assert.notEqual(next.queueItemId, id);
});

test('removing a partially printed target retains only actual goods and recreates only its uncovered shortage', t => {
  const f = fixture(t); f.scan([f.demand('one', 'A', 10)]); const id = f.orderCard('one').id;
  f.credit(id, { good: 2 });
  f.db.prepare("UPDATE print_queue_items SET removedAt='2026-12-15T08:01:00Z' WHERE id=?").run(id);
  const result = f.scan([f.demand('one', 'A', 10)]);
  assert.equal(result.addedQuantity, 8); assert.equal(result.coveredQuantity, 2); assert.equal(result.queuedQuantity, 8);
  assert.equal(f.active().length, 1); assert.equal(f.active()[0].quantity, 8);
});

test('forecast priority excludes goods consumed by retired orders and drops only when new units are actually reserved', t => {
  const f = fixture(t); f.scan([f.demand('old', 'A', 5)]); const id = f.active()[0].id;
  f.credit(id, { good: 2 }); f.db.prepare("UPDATE print_queue_items SET stageKey='in_build' WHERE id=?").run(id);
  f.scan([f.demand('old', 'A', 2), f.demand('new', 'A', 2)]); f.scan([f.demand('new', 'A', 2)]);
  let demand = f.store.getFdmLookaheadDemand({ shop })[0];
  assert.equal(demand.totalQuantity, 2); assert.equal(demand.priorityQuantity, 2);
  f.credit(f.orderCard('new').id, { reserved: 2 }); demand = f.store.getFdmLookaheadDemand({ shop })[0];
  assert.equal(demand.totalQuantity, 2); assert.equal(demand.priorityQuantity, 0);
});

test('output for an awaiting order cannot mask the separate forecast order’s priority', t => {
  const f = fixture(t);
  f.scan([f.demand('forecast', 'A', 2), f.demand('awaiting', 'A', 2, { demandType: 'awaiting' })]);
  f.credit(f.orderCard('awaiting').id, { good: 2 });
  const demand = f.store.getFdmLookaheadDemand({ shop })[0];
  assert.equal(demand.totalQuantity, 2); assert.equal(demand.priorityQuantity, 2);
});

test('manual Printing cards count as committed work even with a historical failed-zero ledger', t => {
  const f = fixture(t); f.scan([f.demand('one', 'A', 3)]); const id = f.orderCard('one').id;
  f.db.prepare("UPDATE print_queue_items SET stageKey='in_build' WHERE id=?").run(id);
  f.credit(id, { good: 0 });
  assert.equal(f.scan([f.demand('one', 'A', 3)]).addedQuantity, 0);
  const demand = f.store.getFdmLookaheadDemand({ shop })[0];
  assert.equal(demand.totalQuantity, 3); assert.equal(demand.priorityQuantity, 0);
});

test('new order cards describe their own source while old, manual and physically printed notes stay intact', t => {
  const f = fixture(t); f.scan([f.demand('old', 'A', 2, { orderNumber: '#OLD' })]); const id = f.active()[0].id;
  assert.match(f.row(id).notes, /#OLD/);
  f.scan([f.demand('new', 'A', 2, { orderNumber: '#NEW' })]);
  const newId = f.orderCard('new').id;
  assert.notEqual(newId, id); assert.ok(f.row(id).removedAt); assert.match(f.row(id).notes, /#OLD/);
  assert.match(f.row(newId).notes, /#NEW/); assert.doesNotMatch(f.row(newId).notes, /#OLD/);
  f.credit(newId, { good: 1 }); f.db.prepare("UPDATE print_queue_items SET stageKey='in_build' WHERE id=?").run(newId);
  const protectedNotes = f.row(newId).notes;
  const manual = f.card('B', 2, { notes: 'Operator instructions' });
  f.scan([f.demand('new', 'A', 2, { orderNumber: '#UPDATED' }), f.demand('manual', 'B', 2)]);
  assert.equal(f.row(newId).notes, protectedNotes); assert.equal(f.row(manual).notes, 'Operator instructions');
  assert.notEqual(f.orderCard('manual', 'B').id, manual);
});

test('Shopify history-scope metadata survives reconstruction and failures without changing demand coverage', t => {
  const f = fixture(t);
  f.scan([f.demand()], { historyScope: 'last_60_days', historyWarning: 'Only the last 60 days are currently visible.' });
  const restored = createFdmLookaheadStore(f.db);
  assert.equal(restored.getFdmLookaheadStatus({ shop }).historyScope, 'last_60_days');
  assert.equal(restored.getFdmLookaheadStatus({ shop }).historyWarning, 'Only the last 60 days are currently visible.');
  restored.recordFdmLookaheadFailure({ shop, error: 'Temporary provider error' });
  assert.equal(restored.getFdmLookaheadStatus({ shop }).historyScope, 'last_60_days');
  assert.equal(f.scan([f.demand()], { historyScope: 'all' }).historyWarning, null);
  assert.equal(restored.getFdmLookaheadStatus({ shop }).historyScope, 'all');
  assert.equal(f.active().length, 1);
});

test('migration splits a legacy untouched shared SKU card into separate exact order requests', t => {
  const f = fixture(t), legacy = f.card('A', 5);
  const demands = [f.demand('one', 'A', 2), f.demand('two', 'A', 3)];
  f.scan(demands); f.legacyLinks(legacy, { owned: true });
  const result = f.scan(demands);
  assert.equal(result.addedQuantity, 5); assert.equal(result.removedQuantity, 5); assert.equal(result.createdCount, 2);
  assert.ok(f.row(legacy).removedAt); assert.equal(f.row(legacy).removedBy, 'FDM requests split by order');
  assert.equal(f.active().length, 2); assert.equal(f.orderCard('one').quantity, 2); assert.equal(f.orderCard('two').quantity, 3);
  assert.notEqual(f.orderCard('one').id, f.orderCard('two').id);
  assert.equal(f.db.prepare('SELECT COUNT(*) AS count FROM fdm_lookahead_allocations WHERE queueItemId=?').get(legacy).count, 0);
  assert.equal(f.scan(demands).addedQuantity, 0);
});

test('migration adopts a legacy single-order card without queueing that order a second time', t => {
  const f = fixture(t), legacy = f.card('A', 2);
  f.scan(); f.legacyLinks(legacy, { owned: true });
  const result = f.scan();
  assert.equal(result.addedQuantity, 0); assert.equal(result.createdCount, 0); assert.equal(f.active().length, 1);
  assert.equal(f.orderCard('order-1').id, legacy); assert.equal(f.row(legacy).quantity, 2);
  assert.equal(f.store.getFdmLookaheadQueueAllowance({ shop, id: legacy }).requestOrderId, 'order-1');
});

test('legacy shared cards with real printing retain links and printer records while new orders get separate work', t => {
  const f = fixture(t), legacy = f.card('A', 5);
  const demands = [f.demand('one', 'A', 2), f.demand('two', 'A', 3)];
  f.scan(demands); f.legacyLinks(legacy, { owned: true }); f.credit(legacy, { reserved: 2 });
  const before = f.row(legacy), runs = f.db.prepare('SELECT * FROM fdm_runs').all(), allocations = f.db.prepare('SELECT * FROM fdm_run_allocations').all();
  const result = f.scan([...demands, f.demand('three', 'A', 1)]);
  assert.equal(result.addedQuantity, 1); assert.equal(result.removedQuantity, 0);
  assert.deepEqual(f.row(legacy), before); assert.deepEqual(f.db.prepare('SELECT * FROM fdm_runs').all(), runs);
  assert.deepEqual(f.db.prepare('SELECT * FROM fdm_run_allocations').all(), allocations);
  const sources = f.store.getFdmPrintRequestSources({ shop });
  assert.deepEqual(sources[legacy].map(source => [source.orderId, source.quantity]), [['one', 2], ['two', 3]]);
  assert.notEqual(f.orderCard('three').id, legacy); assert.equal(f.orderCard('three').quantity, 1);
});

test('Awaiting Parts reuses the same order request immediately and repeated submissions never add quantities twice', t => {
  const f = fixture(t); f.scan(); const id = f.orderCard('order-1').id;
  const submit = () => f.store.syncFdmAwaitingPartsRequest({ shop, orderId: 'order-1', orderNumber: 'AT123',
    items: [{ sku: 'A', quantity: 2, title: 'Part A' }], createdBy: 'Casey' });
  const result = submit();
  assert.deepEqual(result, { addedSkus: [], alreadyQueuedSkus: ['A'], existingOrderSkus: ['A'], addedQuantityBySku: {}, createdCount: 0, createdPartCount: 0 });
  assert.equal(f.active().length, 1); assert.equal(f.orderCard('order-1').id, id); assert.equal(f.row(id).quantity, 2);
  assert.deepEqual(f.store.getFdmLookaheadDemand({ shop }), []);
  assert.equal(submit().createdCount, 0); assert.equal(f.row(id).quantity, 2);
  const sources = f.store.getFdmPrintRequestSources({ shop })[id];
  assert.equal(sources.length, 1); assert.equal(sources[0].orderId, 'order-1'); assert.equal(sources[0].orderNumber, 'AT123');
  assert.equal(sources[0].type, 'awaiting'); assert.equal(sources[0].quantity, 2); assert.equal(sources[0].requestedBy, 'Casey');
  assert.equal(sources[0].active, true);
});

test('Awaiting Parts quantity increases add only the order’s delta and other orders always receive fresh exact units', t => {
  const f = fixture(t); f.scan(); const id = f.orderCard('order-1').id;
  const increased = f.store.syncFdmAwaitingPartsRequest({ shop, orderId: 'order-1', items: [{ sku: 'A', quantity: 5 }], createdBy: 'Casey' });
  assert.deepEqual(increased.addedSkus, ['A']); assert.deepEqual(increased.existingOrderSkus, ['A']);
  assert.deepEqual(increased.addedQuantityBySku, { A: 3 }); assert.equal(increased.createdCount, 0);
  assert.equal(f.row(id).quantity, 5);
  const separate = f.store.syncFdmAwaitingPartsRequest({ shop, orderId: 'another', orderNumber: 'AT124',
    items: [{ sku: 'A', quantity: 2, rsq: 20 }], createdBy: 'Taylor' });
  assert.deepEqual(separate.addedQuantityBySku, { A: 2 }); assert.equal(separate.createdCount, 1);
  const otherId = f.orderCard('another').id;
  assert.notEqual(otherId, id); assert.equal(f.row(otherId).quantity, 2); assert.equal(f.row(id).quantity, 5);
  assert.deepEqual(f.store.getFdmPrintRequestSources({ shop })[otherId].map(source => [source.orderId, source.quantity]), [['another', 2]]);
});

test('clearing an Awaiting Parts selection retires only that order’s untouched work', t => {
  const f = fixture(t); f.scan([f.demand('one', 'A', 2), f.demand('two', 'A', 3)]);
  const first = f.orderCard('one').id, second = f.orderCard('two').id;
  const result = f.store.syncFdmAwaitingPartsRequest({ shop, orderId: 'one', items: [], createdBy: 'Casey' });
  assert.deepEqual(result.addedSkus, []); assert.equal(result.createdCount, 0);
  assert.ok(f.row(first).removedAt); assert.equal(f.row(second).removedAt, null); assert.equal(f.row(second).quantity, 3);
  assert.equal(f.store.getFdmLookaheadStatus({ shop }).requiredQuantity, 3);
  assert.deepEqual(f.store.getFdmLookaheadDemand({ shop }).flatMap(part => part.orders.map(order => order.orderId)), ['two']);
});

test('an in-flight older lookahead snapshot cannot overwrite a synchronous Awaiting Parts selection', t => {
  const f = fixture(t); f.scan(); const startedBeforeClick = f.store.getFdmLookaheadStatus({ shop }).snapshotStartedAt;
  f.store.syncFdmAwaitingPartsRequest({ shop, orderId: 'order-1', items: [{ sku: 'A', quantity: 3 }], createdBy: 'Casey' });
  const before = f.store.getFdmLookaheadStatus({ shop }), sources = f.store.getFdmPrintRequestSources({ shop });
  assert.ok(before.snapshotStartedAt > startedBeforeClick);
  assert.throws(() => f.scan([f.demand()], { snapshotStartedAt: startedBeforeClick }), { code: 'FDM_LOOKAHEAD_STALE' });
  assert.deepEqual(f.store.getFdmLookaheadStatus({ shop }), before); assert.deepEqual(f.store.getFdmPrintRequestSources({ shop }), sources);
  assert.equal(f.active().length, 1); assert.equal(f.orderCard('order-1').quantity, 3);
});

test('request provenance survives store reconstruction, put-away and a later order without reusing its output', t => {
  const f = fixture(t); f.scan(); const id = f.orderCard('order-1').id;
  f.store.syncFdmAwaitingPartsRequest({ shop, orderId: 'order-1', orderNumber: 'AT123', items: [{ sku: 'A', quantity: 2 }], createdBy: 'Casey' });
  const original = f.store.getFdmPrintRequestSources({ shop })[id];
  f.credit(id, { good: 2 }); f.db.prepare("UPDATE print_queue_items SET stageKey='complete',putAwayAt='2026-12-15T08:01:00Z' WHERE id=?").run(id);
  f.scan([f.demand('order-1', 'A', 2, { demandType: 'awaiting', orderNumber: 'AT123' }), f.demand('new', 'A', 2)]);
  const restored = createFdmLookaheadStore(f.db);
  assert.deepEqual(restored.getFdmPrintRequestSources({ shop })[id], original);
  assert.equal(f.orderCard('new').quantity, 2); assert.notEqual(f.orderCard('new').id, id);
  f.scan([f.demand('new', 'A', 2)]);
  const retired = restored.getFdmPrintRequestSources({ shop })[id][0];
  assert.equal(retired.active, false); assert.equal(retired.quantity, 2); assert.equal(retired.requestedBy, 'Casey');
  assert.equal(retired.createdAt, original[0].createdAt); assert.equal(retired.orderNumber, 'AT123');
});

test('failed synchronous Awaiting Parts creation rolls back source changes, demand, cards and snapshot boundary', t => {
  const f = fixture(t); f.scan();
  const before = { cards: f.active(), sources: f.store.getFdmPrintRequestSources({ shop }), status: f.store.getFdmLookaheadStatus({ shop }) };
  f.failCreate();
  assert.throws(() => f.store.syncFdmAwaitingPartsRequest({ shop, orderId: 'order-1', orderNumber: 'AT123',
    items: [{ sku: 'A', quantity: 2 }, { sku: 'B', quantity: 3 }], createdBy: 'Casey' }), /Injected create failure/);
  assert.deepEqual(f.active(), before.cards); assert.deepEqual(f.store.getFdmPrintRequestSources({ shop }), before.sources);
  assert.deepEqual(f.store.getFdmLookaheadStatus({ shop }), before.status);
  assert.equal(f.store.getFdmLookaheadDemand({ shop })[0].orders[0].orderId, 'order-1');
});

test('decreasing then restoring the same partially printed order reuses its own good units and target capacity once', t => {
  const f = fixture(t); f.scan([f.demand('one', 'A', 5)]); const id = f.orderCard('one').id;
  f.credit(id, { good: 2 });
  f.scan([f.demand('one', 'A', 1)]);
  const restored = f.scan([f.demand('one', 'A', 3)]);
  assert.equal(restored.addedQuantity, 0); assert.equal(restored.createdCount, 0);
  assert.equal(restored.coveredQuantity, 2); assert.equal(restored.queuedQuantity, 1);
  assert.equal(f.active().length, 1); assert.equal(f.row(id).quantity, 5);
  const allowance = f.store.getFdmLookaheadQueueAllowance({ shop, id });
  assert.equal(allowance.activeRequiredQuantity, 3); assert.equal(allowance.printedQuantity, 2); assert.equal(allowance.remainingAllowed, 1);
  assert.deepEqual(f.store.getFdmPrintRequestSources({ shop })[id].map(source => [source.orderId, source.quantity]), [['one', 3]]);
  assert.equal(f.scan([f.demand('one', 'A', 3)]).addedQuantity, 0);
});

test('Awaiting Parts restoration reports only units still needed after counting the same order’s printed output', t => {
  const f = fixture(t); f.scan([f.demand('one', 'A', 5)]); const id = f.orderCard('one').id;
  f.credit(id, { good: 2 });
  const submit = quantity => f.store.syncFdmAwaitingPartsRequest({ shop, orderId: 'one',
    items: [{ sku: 'A', quantity }], createdBy: 'Casey' });
  submit(1); const restored = submit(3);
  assert.deepEqual(restored.addedQuantityBySku, { A: 1 }); assert.deepEqual(restored.existingOrderSkus, ['A']);
  assert.equal(restored.createdCount, 0); assert.equal(f.active().length, 1); assert.equal(f.orderCard('one').id, id);
  assert.equal(f.store.getFdmLookaheadStatus({ shop }).queuedQuantity, 1);
  assert.equal(f.store.getFdmLookaheadQueueAllowance({ shop, id }).remainingAllowed, 1);
  const repeated = submit(3);
  assert.deepEqual(repeated.addedQuantityBySku, {}); assert.deepEqual(repeated.alreadyQueuedSkus, ['A']);
  assert.equal(f.row(id).quantity, 5);
});

for (const commitment of ['good', 'reserved']) {
  test(`restoring an order counts physical ${commitment} units across its multiple cards before allocating unprinted capacity`, t => {
    const f = fixture(t); f.scan([f.demand('one', 'A', 5)]); const originalId = f.orderCard('one').id;
    f.credit(originalId, { good: 2 });
    assert.equal(f.scan([f.demand('one', 'A', 7)]).addedQuantity, 2);
    const secondId = f.orderCard('one').id; assert.notEqual(secondId, originalId);
    f.credit(secondId, commitment === 'good' ? { good: 2 } : { reserved: 2 });
    const runs = f.db.prepare('SELECT * FROM fdm_runs').all(), allocations = f.db.prepare('SELECT * FROM fdm_run_allocations').all();
    f.scan([f.demand('one', 'A', 1)]);
    const restored = f.scan([f.demand('one', 'A', 3)]);
    assert.equal(restored.addedQuantity, 0); assert.equal(restored.createdCount, 0); assert.equal(f.active().length, 2);
    assert.equal(restored.coveredQuantity, commitment === 'good' ? 3 : 2);
    assert.equal(restored.queuedQuantity, commitment === 'good' ? 0 : 1);
    const allowances = f.store.getFdmLookaheadQueueAllowances({ shop });
    assert.equal(allowances[originalId].remainingAllowed, 0); assert.equal(allowances[secondId].remainingAllowed, 0);
    assert.equal(allowances[originalId].activeRequiredQuantity + allowances[secondId].activeRequiredQuantity, 3);
    assert.equal(f.store.getFdmLookaheadDemand({ shop })[0].priorityQuantity, 0);
    const sync = f.store.syncFdmAwaitingPartsRequest({ shop, orderId: 'one', items: [{ sku: 'A', quantity: 3 }], createdBy: 'Casey' });
    assert.deepEqual(sync.addedQuantityBySku, {}); assert.deepEqual(sync.alreadyQueuedSkus, ['A']); assert.equal(sync.createdCount, 0);
    assert.deepEqual(f.db.prepare('SELECT * FROM fdm_runs').all(), runs);
    assert.deepEqual(f.db.prepare('SELECT * FROM fdm_run_allocations').all(), allocations);
    const other = f.store.syncFdmAwaitingPartsRequest({ shop, orderId: 'two', items: [{ sku: 'A', quantity: 1 }], createdBy: 'Taylor' });
    assert.deepEqual(other.addedQuantityBySku, { A: 1 }); assert.equal(other.createdCount, 1);
    assert.equal(f.orderCard('two').quantity, 1); assert.ok(![originalId, secondId].includes(f.orderCard('two').id));
  });
}

test('immediate operator requests advance the stale-scan boundary without postponing the full Shopify scan', t => {
  const f = fixture(t); f.scan([f.demand('one', 'A', 2)]);
  const scanned = f.store.getFdmLookaheadStatus({ shop });
  for (let index = 0; index < 3; index++) {
    f.store.syncFdmAwaitingPartsRequest({ shop, orderId: 'one', items: [{ sku: 'A', quantity: 2 }], createdBy: 'Operator' });
    const updated = f.store.getFdmLookaheadStatus({ shop });
    assert.equal(updated.lastScannedAt, scanned.lastScannedAt);
    assert.ok(updated.snapshotStartedAt > scanned.snapshotStartedAt);
  }
  const empty = fixture(t);
  empty.store.syncFdmAwaitingPartsRequest({ shop, orderId: 'new', items: [{ sku: 'A', quantity: 1 }], createdBy: 'Operator' });
  assert.equal(empty.store.getFdmLookaheadStatus({ shop }).lastScannedAt, null);
});

test('separate variant cards survive restart and same-quantity Awaiting Parts without duplication', t => {
  const f = fixture(t), variants = [
    { variantId: 'tan', variantTitle: 'Tan', quantity: 2, context: 'part', sourceSku: 'A', sourceTitle: 'Part A' },
    { variantId: 'black', variantTitle: 'Black', quantity: 3, context: 'part', sourceSku: 'A', sourceTitle: 'Part A' },
  ];
  f.scan([f.demand('one', 'A', 5, { variants })]);
  const cards = f.active(); assert.equal(cards.length, 2);
  const sources = f.store.getFdmPrintRequestSources({ shop });
  assert.deepEqual(cards.map(card => [sources[card.id][0].variants[0].variantTitle, card.quantity]), [['Tan', 2], ['Black', 3]]);
  const restored = createFdmLookaheadStore(f.db, { now: () => new Date('2026-12-15T08:00:00.001Z'),
    createQueueItems() { throw new Error('Must reuse the existing request'); } });
  assert.deepEqual(restored.getFdmPrintRequestSources({ shop }), sources);
  const result = restored.syncFdmAwaitingPartsRequest({ shop, orderId: 'one', items: [{ sku: 'A', quantity: 5 }], createdBy: 'Operator' });
  assert.equal(result.createdCount, 0); assert.deepEqual(f.active().map(card => card.id), cards.map(card => card.id));
  assert.ok(Object.values(restored.getFdmPrintRequestSources({ shop })).every(entries => entries[0].type === 'awaiting'));
});

test('changing an untouched variant replaces its target without reassigning an old colour identity', t => {
  const f = fixture(t);
  const variants = [{ variantTitle: 'Tan', quantity: 2, sourceSku: 'A' }];
  f.scan([f.demand('one', 'A', 2, { variants })]); const id = f.active()[0].id;
  const changed = f.scan([f.demand('one', 'A', 2, { variants: [{ variantTitle: 'Black', quantity: 2, sourceSku: 'A' }] })]);
  assert.equal(changed.addedQuantity, 2); assert.equal(changed.removedQuantity, 2);
  assert.equal(f.active().length, 1); assert.notEqual(f.active()[0].id, id); assert.ok(f.row(id).removedAt);
  const blackId = f.active()[0].id;
  assert.equal(f.store.getFdmPrintRequestSources({ shop })[blackId][0].variants[0].variantTitle, 'Black');
  f.scan([f.demand('one', 'A', 2, { variants: [] })]);
  assert.equal(f.active().length, 1); assert.notEqual(f.active()[0].id, blackId);
  assert.equal(f.store.getFdmPrintRequestSources({ shop })[f.active()[0].id][0].variants, undefined);
});

test('invalid variant quantities cannot alter the existing demand, queue target or source metadata', t => {
  const f = fixture(t); f.scan([f.demand()]);
  const cards = f.active(), sources = f.store.getFdmPrintRequestSources({ shop });
  for (const quantity of [-1, 0, .5, 1000001, NaN]) {
    assert.throws(() => f.scan([f.demand('order-1', 'A', 2, { variants: [{ variantTitle: 'Tan', quantity }] })]), /Variant quantities/);
  }
  assert.deepEqual(f.active(), cards); assert.deepEqual(f.store.getFdmPrintRequestSources({ shop }), sources);
});

test('an untouched mixed request is safely split into one exact card per variant and repeated scans keep their IDs', t => {
  const f = fixture(t); f.scan([f.demand('one', 'A', 9)]); const old = f.active()[0].id;
  const variants = ['Green', 'Purple', 'Red'].map(colour => ({ variantId: colour, variantTitle: colour,
    quantity: 3, context: 'parent', sourceSku: 'DIAL-SAVER', sourceTitle: 'Dial saver' }));
  const changed = f.scan([f.demand('one', 'A', 9, { variants })]);
  assert.equal(changed.createdCount, 3); assert.equal(changed.addedQuantity, 9); assert.equal(changed.removedQuantity, 9);
  assert.ok(f.row(old).removedAt);
  const cards = f.active(), source = f.store.getFdmPrintRequestSources({ shop });
  assert.deepEqual(cards.map(card => [source[card.id][0].variants[0].variantTitle, card.quantity]), [['Green', 3], ['Purple', 3], ['Red', 3]]);
  assert.ok(cards.every(card => source[card.id][0].variants.length === 1));
  for (const card of cards) {
    const allowance = f.store.getFdmLookaheadQueueAllowance({ shop, id: card.id });
    assert.equal(allowance.variant.variantTitle, source[card.id][0].variants[0].variantTitle);
    assert.equal(allowance.variant.key, source[card.id][0].variantKey);
    assert.equal(allowance.variantAmbiguous, false);
  }
  assert.equal(f.scan([f.demand('one', 'A', 9, { variants })]).createdCount, 0);
  assert.deepEqual(f.active(), cards);
});

test('variant quantity changes count only that variant’s physical work instead of treating another colour as stock', t => {
  const f = fixture(t), make = (red, blue) => [
    { variantTitle: 'Red', quantity: red, context: 'part', sourceSku: 'A' },
    { variantTitle: 'Blue', quantity: blue, context: 'part', sourceSku: 'A' },
  ];
  f.scan([f.demand('one', 'A', 5, { variants: make(2, 3) })]);
  const sources = f.store.getFdmPrintRequestSources({ shop });
  const red = f.active().find(card => sources[card.id][0].variants[0].variantTitle === 'Red');
  const blue = f.active().find(card => sources[card.id][0].variants[0].variantTitle === 'Blue');
  f.credit(red.id, { good: 2 });
  const changed = f.scan([f.demand('one', 'A', 5, { variants: make(1, 4) })]);
  assert.equal(changed.addedQuantity, 1); assert.equal(changed.coveredQuantity, 1); assert.equal(changed.queuedQuantity, 4);
  assert.equal(f.row(red.id).quantity, 2); assert.equal(f.row(blue.id).quantity, 4);
  assert.equal(f.store.getFdmLookaheadQueueAllowance({ shop, id: blue.id }).remainingAllowed, 4);
});

test('changing a physically committed variant preserves its history as inactive and creates fresh work for the new variant', t => {
  const f = fixture(t); f.scan([f.demand('one', 'A', 2, { variants: [{ variantTitle: 'Red', quantity: 2, sourceSku: 'A' }] })]);
  const old = f.active()[0].id; f.credit(old, { reserved: 2 });
  const before = f.row(old), runs = f.db.prepare('SELECT * FROM fdm_runs').all(), native = f.db.prepare('SELECT * FROM fdm_run_allocations').all();
  const changed = f.scan([f.demand('one', 'A', 2, { variants: [{ variantTitle: 'Green', quantity: 2, sourceSku: 'A' }] })]);
  assert.equal(changed.addedQuantity, 2); assert.deepEqual(f.row(old), before);
  assert.deepEqual(f.db.prepare('SELECT * FROM fdm_runs').all(), runs); assert.deepEqual(f.db.prepare('SELECT * FROM fdm_run_allocations').all(), native);
  const source = f.store.getFdmPrintRequestSources({ shop });
  assert.equal(source[old][0].active, false); assert.equal(source[old][0].variants[0].variantTitle, 'Red');
  const green = f.active().find(card => card.id !== old); assert.equal(green.quantity, 2);
  assert.equal(source[green.id][0].variants[0].variantTitle, 'Green');
});

test('legacy mixed physical output is never split or assigned invented variant quantities', t => {
  const f = fixture(t); f.scan([f.demand('one', 'A', 5)]); const id = f.active()[0].id; f.credit(id, { good: 2 });
  const before = f.row(id), allocations = f.db.prepare('SELECT * FROM fdm_run_allocations').all();
  const result = f.scan([f.demand('one', 'A', 5, { variants: [
    { variantTitle: 'Black', quantity: 2, sourceSku: 'A' }, { variantTitle: 'Tan', quantity: 3, sourceSku: 'A' },
  ] })]);
  assert.equal(result.createdCount, 0); assert.equal(result.addedQuantity, 0); assert.deepEqual(f.row(id), before);
  assert.deepEqual(f.db.prepare('SELECT * FROM fdm_run_allocations').all(), allocations);
  const source = f.store.getFdmPrintRequestSources({ shop })[id][0];
  assert.equal(source.variantAmbiguous, true); assert.equal(source.variants.length, 2);
  assert.equal(f.store.getFdmLookaheadQueueAllowance({ shop, id }).variantAmbiguous, true);
});

test('a SKU-only partial Awaiting Parts selection stays explicitly ambiguous instead of picking an arbitrary colour', t => {
  const f = fixture(t), variants = [
    { variantTitle: 'Black', quantity: 2, sourceSku: 'A' }, { variantTitle: 'Tan', quantity: 3, sourceSku: 'A' },
  ];
  f.scan([f.demand('one', 'A', 5, { variants })]); const old = f.active().map(card => card.id);
  const update = f.store.syncFdmAwaitingPartsRequest({ shop, orderId: 'one', items: [{ sku: 'A', quantity: 1 }], createdBy: 'Operator' });
  assert.equal(f.active().length, 1); const card = f.active()[0]; assert.equal(card.quantity, 1); assert.ok(!old.includes(card.id));
  assert.equal(update.createdCount, 1); assert.deepEqual(update.addedSkus, []); assert.deepEqual(update.existingOrderSkus, ['A']);
  const source = f.store.getFdmPrintRequestSources({ shop })[card.id][0];
  assert.equal(source.variantAmbiguous, true); assert.equal(source.variants.length, 2);
  assert.equal(f.store.getFdmLookaheadQueueAllowance({ shop, id: card.id }).variant, null);
  assert.equal(f.store.syncFdmAwaitingPartsRequest({ shop, orderId: 'one', items: [{ sku: 'A', quantity: 1 }] }).createdCount, 0);
  assert.equal(f.active()[0].id, card.id);
});

test('unlabelled default units get their own card without borrowing another variant’s label', t => {
  const f = fixture(t); f.scan([f.demand('one', 'A', 5, { variants: [{ variantTitle: 'Black', quantity: 2, sourceSku: 'A' }] })]);
  const sources = f.store.getFdmPrintRequestSources({ shop });
  assert.equal(f.active().length, 2);
  const plain = f.active().find(card => !sources[card.id][0].variants);
  assert.equal(plain.quantity, 3);
  assert.equal(f.store.getFdmLookaheadQueueAllowance({ shop, id: plain.id }).variant, null);
});
