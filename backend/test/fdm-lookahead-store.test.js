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
  return { db, store, dispatch, demand, scan, active, card, credit,
    row: id => db.prepare('SELECT * FROM print_queue_items WHERE id=?').get(id),
    failCreate: () => { throwCreate = true; } };
}

test('lookahead creates exact flat demand quantities rather than RSQ batches and repeated scans do not duplicate them', t => {
  const f = fixture(t), demands = [f.demand('one', 'A', 2), f.demand('two', 'A', 3)];
  const first = f.scan(demands);
  assert.equal(first.requiredQuantity, 5); assert.equal(first.queuedQuantity, 5); assert.equal(first.coveredQuantity, 0);
  assert.equal(first.addedQuantity, 5); assert.equal(first.createdCount, 1);
  assert.equal(f.active().length, 1); assert.equal(f.active()[0].quantity, 5);
  assert.equal(f.active()[0].sourceType, 'catalog'); assert.equal(f.active()[0].childItemsJson, '[]');
  const again = f.scan(demands);
  assert.equal(again.addedQuantity, 0); assert.equal(again.queuedQuantity, 5); assert.equal(f.active().length, 1);
  const restored = createFdmLookaheadStore(f.db, { createQueueItems() { throw new Error('Must not recreate'); } });
  assert.equal(restored.reconcileFdmLookahead({ shop, demands }).addedQuantity, 0);
});

test('existing queued, printing and completed root/sub-SKU capacity is used once without changing manual cards', t => {
  const f = fixture(t);
  const manual = f.card('PARENT', 2, { childItems: [{ sku: 'A', quantity: 4 }], notes: 'operator stock batch' });
  f.credit(manual, { componentKey: 'child:0:A', reserved: 2 });
  const before = f.row(manual);
  const result = f.scan([f.demand('one', 'A', 6)]);
  assert.equal(result.coveredQuantity, 4); assert.equal(result.queuedQuantity, 2); assert.equal(result.addedQuantity, 2);
  assert.deepEqual(f.row(manual), before);
  assert.equal(f.active().length, 2); assert.equal(f.active()[1].quantity, 2);
  assert.equal(f.scan([f.demand('one', 'A', 6)]).addedQuantity, 0);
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

test('manual batch capacity linked before put-away remains durable, but unused shelf stock is not assumed', t => {
  const f = fixture(t), id = f.card('A', 10, { stageKey: 'complete' });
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
    printedQuantity: 2, canCloseRemainder: true });
});

test('decreased demand on a partially printed card caps dispatch and new demand can reuse the unprinted remainder', t => {
  const f = fixture(t); f.scan([f.demand('one', 'A', 5)]); const id = f.active()[0].id;
  f.credit(id, { good: 2 }); f.db.prepare("UPDATE print_queue_items SET stageKey='in_build' WHERE id=?").run(id);
  f.scan([f.demand('one', 'A', 2)]);
  assert.equal(f.row(id).quantity, 5); assert.equal(f.store.getFdmLookaheadQueueAllowance({ shop, id }).remainingAllowed, 0);
  const result = f.scan([f.demand('one', 'A', 2), f.demand('two', 'A', 3)]);
  assert.equal(result.addedQuantity, 0); assert.equal(f.store.getFdmLookaheadQueueAllowance({ shop, id }).remainingAllowed, 3);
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
  const allowed = f.store.getFdmLookaheadQueueAllowance({ shop, id });
  assert.equal(allowed.activeRequiredQuantity, 2); assert.equal(allowed.printedQuantity, 2);
  assert.equal(allowed.remainingAllowed, 2); assert.equal(allowed.canCloseRemainder, false);
  assert.throws(() => f.store.closeFdmLookaheadRemainder({ shop, id, userId: 'Operator' }), { code: 'FDM_LOOKAHEAD_REMAINDER_BLOCKED' });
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
  f.credit(id, { reserved: 2 });
  let allowance = f.store.getFdmLookaheadQueueAllowance({ shop, id });
  assert.equal(allowance.activeRequiredQuantity, 2); assert.equal(allowance.committedRequiredQuantity, 4);
  f.scan([]); allowance = f.store.getFdmLookaheadQueueAllowance({ shop, id });
  assert.equal(allowance.activeRequiredQuantity, 0); assert.equal(allowance.committedRequiredQuantity, 2);
  const other = fixture(t); other.scan([other.demand('one', 'B', 4)]); const b = other.active()[0].id;
  other.credit(b, { reserved: 4, sku: 'B' }); other.scan([]);
  const fullyReserved = other.store.getFdmLookaheadQueueAllowance({ shop, id: b });
  assert.equal(fullyReserved.excessQuantity, 0); assert.equal(fullyReserved.committedRequiredQuantity, 0);
});

test('retired demand releases unprinted manual stock capacity instead of duplicating it in a new forecast batch', t => {
  const f = fixture(t), id = f.card('A', 10);
  assert.equal(f.scan([f.demand('old', 'A', 10)]).addedQuantity, 0);
  const result = f.scan([f.demand('new', 'A', 10)]);
  assert.equal(result.addedQuantity, 0); assert.equal(result.coveredQuantity, 10);
  assert.equal(f.active().length, 1); assert.equal(f.active()[0].id, id); assert.equal(f.row(id).quantity, 10);
});

test('all retired orders share a single physical-commitment budget, leaving only the real printed units consumed', t => {
  const f = fixture(t), id = f.card('A', 10);
  f.scan([f.demand('old-one', 'A', 2), f.demand('old-two', 'A', 2)]);
  f.credit(id, { good: 2 });
  const result = f.scan([f.demand('new', 'A', 8)]);
  assert.equal(result.addedQuantity, 0); assert.equal(f.active().length, 1);
  const old = f.db.prepare("SELECT SUM(quantity) AS quantity FROM fdm_lookahead_allocations WHERE orderId LIKE 'old-%'").get();
  assert.equal(old.quantity, 2);
  assert.equal(f.db.prepare("SELECT quantity FROM fdm_lookahead_allocations WHERE orderId='new'").get().quantity, 8);
});

test('removing a partially printed target retains only actual goods and recreates only its uncovered shortage', t => {
  const f = fixture(t), id = f.card('A', 10);
  f.scan([f.demand('one', 'A', 10)]); f.credit(id, { good: 2 });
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
  f.credit(id, { reserved: 2 }); demand = f.store.getFdmLookaheadDemand({ shop })[0];
  assert.equal(demand.totalQuantity, 2); assert.equal(demand.priorityQuantity, 0);
});

test('active awaiting parts receive a resource’s physical coverage before forecast demand', t => {
  const f = fixture(t), id = f.card('A', 4);
  f.scan([f.demand('forecast', 'A', 2)]); f.credit(id, { good: 2 });
  f.scan([f.demand('forecast', 'A', 2), f.demand('awaiting', 'A', 2, { demandType: 'awaiting' })]);
  const demand = f.store.getFdmLookaheadDemand({ shop })[0];
  assert.equal(demand.totalQuantity, 2); assert.equal(demand.priorityQuantity, 2);
});

test('manual Printing cards count as committed work even with a historical failed-zero ledger', t => {
  const f = fixture(t), id = f.card('A', 3, { stageKey: 'in_build' });
  f.credit(id, { good: 0 });
  assert.equal(f.scan([f.demand('one', 'A', 3)]).addedQuantity, 0);
  const demand = f.store.getFdmLookaheadDemand({ shop })[0];
  assert.equal(demand.totalQuantity, 3); assert.equal(demand.priorityQuantity, 0);
});

test('reused untouched lookahead cards describe their current orders while manual and printed notes stay intact', t => {
  const f = fixture(t); f.scan([f.demand('old', 'A', 2, { orderNumber: '#OLD' })]); const id = f.active()[0].id;
  assert.match(f.row(id).notes, /#OLD/);
  f.scan([f.demand('new', 'A', 2, { orderNumber: '#NEW' })]);
  assert.equal(f.active()[0].id, id); assert.match(f.row(id).notes, /#NEW/); assert.doesNotMatch(f.row(id).notes, /#OLD/);
  f.credit(id, { good: 1 }); f.db.prepare("UPDATE print_queue_items SET stageKey='in_build' WHERE id=?").run(id);
  const protectedNotes = f.row(id).notes;
  const manual = f.card('B', 2, { notes: 'Operator instructions' });
  f.scan([f.demand('new', 'A', 2, { orderNumber: '#UPDATED' }), f.demand('manual', 'B', 2)]);
  assert.equal(f.row(id).notes, protectedNotes); assert.equal(f.row(manual).notes, 'Operator instructions');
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
