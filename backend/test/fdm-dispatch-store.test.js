const test = require('node:test');
const assert = require('node:assert/strict');
const Database = require('better-sqlite3');
const { createFdmDispatchStore } = require('../fdmDispatchStore');

const shop = 'fdm-shop';
test('a status-only local bridge cannot consume bed clearance or start work', t => {
  const f = fixture(t); f.printer(); f.recipe(); f.card();
  f.report('idle', { dispatchEnabled: false });
  assert.equal(f.getPrinter().canClearAndNext, false);
  assert.throws(() => f.clear(), /status-only/);
  assert.equal(f.claim(), null);
  f.report('idle', { dispatchEnabled: true });
  assert.ok(f.clear().command);
});
function fixture(t) {
  const db = new Database(':memory:'); t.after(() => db.close());
  db.exec(`CREATE TABLE print_queue_items (
    id INTEGER PRIMARY KEY AUTOINCREMENT, shop TEXT, queueKey TEXT DEFAULT 'fdm', sourceType TEXT DEFAULT 'catalog',
    sku TEXT,rootSku TEXT,parentSku TEXT,title TEXT,typeRaw TEXT DEFAULT 'FDM',location TEXT,quantity INTEGER,
    stageKey TEXT DEFAULT 'needs_printed',childItemsJson TEXT DEFAULT '[]',customFileName TEXT,customFileUrl TEXT,
    notes TEXT,createdBy TEXT,createdAt TEXT,updatedAt TEXT,completedAt TEXT,putAwayAt TEXT,removedAt TEXT,isRework INTEGER DEFAULT 0
  );`);
  let timestamp = Date.parse('2026-12-15T12:00:00Z'), sequence = 0, awaiting = [], lookahead = [];
  const allowances = new Map();
  const sources = {};
  const options = { now: () => new Date(timestamp), createId: () => `id-${++sequence}`, getAwaitingParts: () => awaiting,
    getLookaheadDemand: () => lookahead, getPrintRequestSources: () => sources,
    getLookaheadQueueAllowance: ({ id }) => allowances.get(Number(id)) || null };
  const store = createFdmDispatchStore(db, options);
  const card = (sku = 'A', quantity = 4, extra = {}) => {
    const value = { sku, quantity, title: `Part ${sku}`, createdAt: new Date(timestamp).toISOString(), ...extra };
    const inserted = db.prepare(`INSERT INTO print_queue_items
      (shop,queueKey,sourceType,sku,rootSku,title,quantity,childItemsJson,isRework,createdAt,updatedAt,stageKey)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`).run(value.shop || shop, value.queueKey || 'fdm', value.sourceType || 'catalog',
        sku, sku, value.title, quantity, JSON.stringify(value.childItems || []), value.isRework ? 1 : 0,
        value.createdAt, value.createdAt, value.stageKey || 'needs_printed');
    return Number(inserted.lastInsertRowid);
  };
  const printer = (id = 'p1', extra = {}) => store.saveFdmPrinter({ shop, id, name: id, model: 'X1C', nozzleMm: .4,
    material: 'PLA', bridgeId: 'bridge-1', enabled: true, ...extra });
  const recipe = (id = 'recipe-a', extra = {}) => store.saveFdmRecipe({ shop, id, sku: 'A', title: 'Part A',
    sourceFileUrl: 'https://drive.google.com/file/d/example/view', sourceFileName: 'A.3mf', quantityPerPlate: 2,
    compatibleModels: ['X1C'], nozzleMm: .4, material: 'PLA', processProfile: '0.2mm Standard',
    filamentProfile: 'Generic PLA', plateIndex: 1, enabled: true, ...extra });
  const dashboard = () => store.getFdmDashboard({ shop });
  const getPrinter = id => dashboard().printers.find(entry => entry.id === (id || 'p1'));
  const report = (state = 'idle', extra = {}, printerId = 'p1') => {
    timestamp++;
    return store.reportFdmPrinter({ shop, printerId, status: { state, observedAt: new Date(timestamp).toISOString(),
      nozzleMm: .4, material: 'PLA', ...extra } });
  };
  const clear = (extra = {}, printerId = 'p1') => store.requestFdmClearAndNext({ shop, printerId,
    expectedCycle: getPrinter(printerId).cycleId, idempotencyKey: `click-${++sequence}`, userId: 'Operator', ...extra });
  const claim = (workerId = 'worker-1', bridgeId = 'bridge-1') => store.claimFdmCommand({ shop, bridgeId, workerId });
  const mark = (command, status, extra = {}) => store.markFdmCommand({ shop, id: command.id,
    workerId: command.workerId, status, ...extra });
  const complete = (command, outcome = 'finished', printerId = command.printerId) => {
    mark(command, 'sent'); report('printing', { jobKey: command.jobKey }, printerId);
    return report(outcome, { jobKey: command.jobKey }, printerId);
  };
  return { db, store, options, card, printer, recipe, report, clear, claim, mark, complete, dashboard, getPrinter,
    bridge: (id = 'bridge-1', name = 'Workshop') => store.createFdmBridge({ shop, id, name }),
    row: id => db.prepare('SELECT * FROM print_queue_items WHERE id=?').get(id),
    progress: id => store.getFdmProgress({ shop, id }),
    advance: ms => { timestamp += ms; }, setAwaiting: rows => { awaiting = rows; },
    setLookahead: rows => { lookahead = rows; }, setAllowance: (id, value) => allowances.set(id, value),
    setSources: (id, entries) => { const row = db.prepare('SELECT * FROM print_queue_items WHERE id=?').get(id);
      sources[id] = entries.map((entry, index) => ({ type: 'awaiting', orderId: `order-${id}-${index}`,
        sku: row.sku, componentKey: 'root', quantity: row.quantity, active: true, createdAt: row.createdAt, ...entry })); } };
}

test('shared controller availability blocks new requests until this queue owns the printer', t => {
  const f = fixture(t); f.printer(); f.recipe(); f.card();
  f.report('idle', { controllerAvailable: false, controllerOwner: 'Production' });
  assert.equal(f.getPrinter().status.controllerAvailable, false);
  assert.equal(f.getPrinter().status.controllerOwner, 'Production');
  assert.equal(f.getPrinter().canClearAndNext, false);
  assert.match(f.getPrinter().blockReason, /Production currently controls/);
  assert.throws(() => f.clear(), { code: 'FDM_PRINTER_UNAVAILABLE' });
  assert.equal(f.db.prepare('SELECT COUNT(*) AS n FROM fdm_commands').get().n, 0);
  f.report('idle');
  assert.equal(f.getPrinter().status.controllerAvailable, false, 'a partial status cannot erase an established interlock');
  assert.equal(f.getPrinter().status.controllerOwner, 'Production');
  f.report('idle', { controllerAvailable: true, controllerOwner: 'Development' });
  assert.equal(f.getPrinter().canClearAndNext, true);
  assert.ok(f.clear().command);
});

test('shared controller status rejects malformed flags and redacts private owner text', t => {
  const f = fixture(t); f.printer();
  for (const status of [{ controllerAvailable: 'false' }, { controllerOwner: { name: 'Production' } }]) {
    assert.throws(() => f.report('idle', status), { code: 'FDM_INVALID' });
  }
  assert.equal(f.getPrinter().status.observedAt, null);
  f.report('idle', { controllerAvailable: false, controllerOwner: 'Production accessCode=12345678' });
  assert.match(f.getPrinter().status.controllerOwner, /Production/);
  assert.doesNotMatch(JSON.stringify(f.dashboard()), /12345678/);
});

test('foreign controller telemetry preserves a queued allocation and cannot claim it', t => {
  const f = fixture(t); f.printer(); f.recipe(); const id = f.card(); f.report('idle');
  const queued = f.clear(), before = f.getPrinter().activeRun;
  f.report('printing', { controllerAvailable: false, controllerOwner: 'Production', jobKey: 'production-job' });
  assert.deepEqual(f.getPrinter().activeRun, before, 'another queue printing does not fail or rewrite this queue\'s run');
  assert.equal(f.claim(), null);
  f.report('idle', { controllerAvailable: false, controllerOwner: 'Production' });
  assert.equal(f.claim(), null, 'even fresh idle telemetry remains unavailable to this queue');
  assert.equal(f.db.prepare('SELECT status FROM fdm_commands WHERE id=?').get(queued.command.id).status, 'pending');
  assert.equal(f.progress(id).reserved, 2); assert.equal(f.progress(id).good, 0);
  f.report('idle', { controllerAvailable: true, controllerOwner: 'Development' });
  assert.equal(f.claim().runId, queued.run.id, 'unchanged bed proof is still required when ownership returns');
});

test('returning hardware ownership never reuses clearance from before another queue printed', t => {
  const f = fixture(t); f.printer(); f.recipe(); f.card(); f.report('idle');
  const queued = f.clear();
  f.report('printing', { controllerAvailable: false, controllerOwner: 'Production', jobKey: 'production-job' });
  assert.equal(f.claim(), null);
  f.report('finished', { controllerAvailable: false, controllerOwner: 'Production', jobKey: 'production-job' });
  assert.equal(f.getPrinter().activeRun.state, 'queued');
  f.report('finished', { controllerAvailable: true, controllerOwner: 'Development', jobKey: 'production-job' });
  assert.equal(f.claim(), null);
  assert.equal(f.getPrinter().activeRun.state, 'failed');
  assert.match(f.getPrinter().activeRun.error, /different|changed/);
  assert.equal(f.db.prepare('SELECT workerId FROM fdm_commands WHERE id=?').get(queued.command.id).workerId, null);
});

test('the final start guard checks controller ownership without changing claimed run history', t => {
  const f = fixture(t); f.bridge(); f.printer(); f.recipe(); f.card(); f.report('idle'); f.clear();
  const command = f.claim(), args = { shop, bridgeId: 'bridge-1', id: command.id, workerId: command.workerId };
  assert.equal(f.store.validateFdmCommandForStart(args).canStart, true);
  const before = f.getPrinter().activeRun;
  f.report('idle', { controllerAvailable: false, controllerOwner: 'Production' });
  assert.throws(() => f.store.validateFdmCommandForStart(args), err => err.code === 'FDM_START_BLOCKED' && /Production/.test(err.message));
  assert.equal(f.store.getFdmBridgeCommand(args).canStart, false);
  assert.deepEqual(f.getPrinter().activeRun, before);
  f.report('idle', { controllerAvailable: true, controllerOwner: 'Development' });
  assert.equal(f.store.validateFdmCommandForStart(args).canStart, true);
});

test('legacy single-app telemetry dispatches without shared controller fields', t => {
  const f = fixture(t); f.printer(); f.recipe(); f.card(); f.report('idle');
  assert.equal(Object.hasOwn(f.getPrinter().status, 'controllerAvailable'), false);
  assert.equal(Object.hasOwn(f.getPrinter().status, 'controllerOwner'), false);
  assert.equal(f.getPrinter().canClearAndNext, true);
  assert.ok(f.clear().command); assert.ok(f.claim());
});

test('uncertain run reconciliation waits while another environment controls the printer', t => {
  const f = fixture(t); f.printer(); f.recipe(); f.card(); f.report('idle'); f.clear();
  const command = f.claim(); f.mark(command, 'unknown');
  const before = f.getPrinter().activeRun;
  f.report('idle', { controllerAvailable: false, controllerOwner: 'Production' });
  const args = { shop, printerId: 'p1', runId: command.runId, resolution: 'not_started', userId: 'Operator' };
  assert.throws(() => f.store.resolveFdmUnknownRun(args), err => err.code === 'FDM_PRINTER_UNAVAILABLE' && /Production/.test(err.message));
  assert.deepEqual(f.getPrinter().activeRun, before);
  f.report('idle', { controllerAvailable: true, controllerOwner: 'Development' });
  assert.equal(f.store.resolveFdmUnknownRun(args).run.state, 'failed');
});

test('waiting orders outrank unpicked lookahead, which outranks ordinary stock', t => {
  const f = fixture(t);
  f.card('A', 2); const b = f.card('B', 2), c = f.card('C', 2);
  ['A', 'B', 'C'].forEach(sku => f.recipe(`recipe-${sku}`, { sku }));
  ['p1', 'p2', 'p3'].forEach(id => { f.printer(id); f.report('idle', {}, id); });
  f.setSources(b, [{ quantity: 2, createdAt: '2026-12-14' }]);
  f.setSources(c, [{ type: 'unpicked', quantity: 2, createdAt: '2026-12-13' }]);
  assert.deepEqual(['p1', 'p2', 'p3'].map(id => f.clear({}, id).run.recipe.sku), ['B', 'C', 'A']);
});

test('manually moving a card to Printing keeps other idle printers from selecting it automatically', t => {
  const f = fixture(t); f.printer(); f.recipe(); f.recipe('b', { sku: 'B' });
  f.card('A', 2, { stageKey: 'in_build' }); f.card('B', 2);
  f.setLookahead([{ sku: 'A', quantity: 2, priorityQuantity: 0 }]); f.report('idle');
  assert.equal(f.clear().run.recipe.sku, 'B');
});

test('order-linked awaited and unpicked allocations consume their own card coverage once', t => {
  const f = fixture(t); const a = f.card('A', 6), b = f.card('B', 2);
  f.recipe(); f.recipe('b', { sku: 'B' });
  ['p1', 'p2', 'p3', 'p4'].forEach(id => { f.printer(id); f.report('idle', {}, id); });
  f.setSources(a, [{ quantity: 2, createdAt: '2026-12-11' }, { type: 'unpicked', quantity: 4, createdAt: '2026-12-12' }]);
  f.setSources(b, [{ type: 'unpicked', quantity: 2, createdAt: '2026-12-13' }]);
  assert.deepEqual(['p1', 'p2', 'p3', 'p4'].map(id => f.clear({}, id).run.recipe.sku), ['A', 'A', 'A', 'B']);
});

test('a fresh order card outranks older unlinked stock of the same SKU', t => {
  const f = fixture(t); f.printer(); f.recipe();
  const stock = f.card('A', 50, { createdAt: '2026-12-01T12:00:00Z' }), order = f.card('A', 2);
  f.setAllowance(order, { requestOrderId: 'new-order', demandType: 'unpicked', remainingAllowed: 2 });
  f.setAwaiting([{ sku: 'A', quantity: 100, createdAt: '2026-12-01' }]);
  f.report('idle');
  assert.deepEqual(f.clear().run.allocations.map(row => [row.queueItemId, row.quantity]), [[order, 2]]);
  assert.equal(f.progress(stock).reserved, 0, 'shared SKU never transfers request priority');
});

test('own awaiting requests outrank own unpicked requests and unrelated catalogue stock', t => {
  const f = fixture(t); const stock = f.card('A', 2), future = f.card('B', 2), waiting = f.card('C', 2);
  ['A', 'B', 'C'].forEach(sku => f.recipe(`recipe-${sku}`, { sku }));
  ['p1', 'p2', 'p3'].forEach(id => { f.printer(id); f.report('idle', {}, id); });
  f.setAllowance(future, { requestOrderId: 'future', demandType: 'unpicked', remainingAllowed: 2 });
  f.setAllowance(waiting, { requestOrderId: 'waiting', demandType: 'awaiting', remainingAllowed: 2 });
  assert.deepEqual(['p1', 'p2', 'p3'].map(id => f.clear({}, id).run.allocations[0].queueItemId), [waiting, future, stock]);
});

test('request priority uses the order age rather than when its queue allocation was created', t => {
  const f = fixture(t); f.printer(); f.recipe(); f.recipe('b', { sku: 'B' });
  const recent = f.card('A', 2), older = f.card('B', 2);
  f.setSources(recent, [{ type: 'unpicked', createdAt: '2026-12-01', orderCreatedAt: '2026-12-14' }]);
  f.setSources(older, [{ type: 'unpicked', createdAt: '2026-12-15', orderCreatedAt: '2026-12-13' }]);
  f.setAllowance(older, { requestOrderId: `order-${older}-0`, demandType: 'unpicked', remainingAllowed: 2 });
  f.report('idle'); assert.equal(f.clear().run.allocations[0].queueItemId, older);
});

test('matching native plates allocate actual order requests before unrelated stock and credit them first', t => {
  const f = fixture(t); f.printer(); f.recipe('triple', { quantityPerPlate: 3 });
  const stock = f.card('A', 50), order = f.card('A', 1);
  f.setSources(order, [{ type: 'unpicked', quantity: 1 }]); f.report('idle');
  const first = f.clear();
  assert.deepEqual(first.run.allocations.map(row => [row.queueItemId, row.quantity]), [[order, 1], [stock, 2]]);
  f.complete(f.claim()); f.clear({ goodQuantity: 1 });
  assert.equal(f.progress(order).good, 1); assert.equal(f.progress(stock).good, 0);
});

test('completed goods from another order do not erase a new same-SKU request priority', t => {
  const f = fixture(t); f.printer(); f.recipe(); f.recipe('b', { sku: 'B' });
  const completed = f.card('A', 2); f.setSources(completed, [{ orderId: 'old' }]); f.report('idle');
  f.clear(); f.complete(f.claim()); f.clear();
  assert.equal(f.progress(completed).good, 2);
  const stock = f.card('B', 2), order = f.card('A', 2);
  f.setSources(order, [{ orderId: 'new', type: 'unpicked' }]);
  assert.equal(f.clear().run.allocations[0].queueItemId, order);
  assert.equal(f.progress(stock).reserved, 0);
});

test('source component identity promotes only the linked child even when root has the same SKU', t => {
  const f = fixture(t); f.printer(); f.recipe();
  const id = f.card('A', 2, { childItems: [{ sku: 'A', quantity: 2 }] });
  f.setSources(id, [{ componentKey: 'child:0:A', quantity: 2 }]); f.report('idle');
  assert.equal(f.clear().run.allocations[0].componentKey, 'child:0:A');
});

test('inactive source history never promotes an unprinted manual card', t => {
  const f = fixture(t); f.printer(); f.recipe(); f.recipe('b', { sku: 'B' });
  const unrelated = f.card('B', 2), inactive = f.card('A', 2);
  f.setSources(inactive, [{ active: false, createdAt: '2026-01-01' }]);
  f.setLookahead([{ sku: 'A', quantity: 2, priorityQuantity: 2 }]); f.report('idle');
  assert.equal(f.clear().run.allocations[0].queueItemId, unrelated);
});

test('cancelled lookahead work is excluded from selection and from a claimed plate before LAN issue', t => {
  const f = fixture(t); f.printer(); f.recipe();
  f.store.createFdmBridge({ shop, id: 'bridge-1', name: 'Test bridge' });
  const id = f.card('A', 10);
  f.setAllowance(id, { activeRequiredQuantity: 0, remainingAllowed: 0, excessQuantity: 10 });
  f.report('idle'); assert.equal(f.clear().run, null);
  f.setAllowance(id, { activeRequiredQuantity: 2, remainingAllowed: 2, excessQuantity: 8 });
  f.clear(); const command = f.claim(); assert.ok(command);
  f.setAllowance(id, { activeRequiredQuantity: 0, remainingAllowed: 0, excessQuantity: 0 });
  assert.throws(() => f.store.validateFdmCommandForStart({ shop, bridgeId: 'bridge-1', id: command.id, workerId: command.workerId }), /Order demand changed/);
});

test('configuration requires explicit model, nozzle and material and stores only public recipe fields', t => {
  const f = fixture(t);
  for (const extra of [{ model: 'UNKNOWN' }, { nozzleMm: undefined }, { material: undefined }]) {
    assert.throws(() => f.printer('invalid', extra), { code: 'FDM_INVALID' });
  }
  const printer = f.printer('p1', { password: 'must-not-be-stored' });
  assert.equal(printer.status.state, 'offline'); assert.equal(printer.canClearAndNext, false);
  const recipe = f.recipe('recipe-a', { model: 'ignored', accessCode: 'must-not-be-stored',
    compatibleModels: ['H2D', 'H2S', 'X1C'], filamentSlots: [{ amsId: 0, slotId: 3 }], extruderMapping: [0, 1] });
  assert.equal(recipe.revision, 1); assert.deepEqual(recipe.filamentSlots, [{ amsId: 0, slotId: 3 }]);
  assert.deepEqual(recipe.extruderMapping, [0, 1]);
  assert.doesNotMatch(JSON.stringify(f.dashboard()), /must-not-be-stored|accessCode|password/);
  assert.throws(() => f.recipe('bad', { sourceFileUrl: 'https://user:password@example.com/a.3mf' }), { code: 'FDM_INVALID' });
  assert.throws(() => f.recipe('bad', { sourceFileUrl: 'https://example.com/a.3mf?access_token=secret' }), { code: 'FDM_INVALID' });
  assert.throws(() => f.recipe('bad', { sourceFileName: 'native.form' }), { code: 'FDM_INVALID' });
});

test('request needs fresh compatible idle telemetry and does not dispatch on recipe or queue arrival', t => {
  const f = fixture(t); f.printer(); f.recipe(); f.card();
  assert.equal(f.claim(), null);
  assert.throws(() => f.clear(), { code: 'FDM_PRINTER_UNAVAILABLE' });
  f.report('idle');
  const queued = f.clear(); assert.ok(queued.run); assert.equal(queued.run.state, 'queued');
  assert.equal(queued.run.allocations[0].quantity, 2);
  assert.equal(f.row(queued.run.allocations[0].queueItemId).stageKey, 'in_build');
  assert.equal(f.clear().run.id, queued.run.id, 'another click on the consumed cycle returns the existing request');
  const command = f.claim(); assert.equal(command.status, 'claimed');
  assert.equal(f.claim('worker-2'), null, 'commands are claimed once, never automatically retried');
});

test('the dashboard explains missing or mismatched verified nozzle and filament before clearance', t => {
  const f = fixture(t); f.printer(); f.recipe(); f.card();
  f.report('idle', { nozzleMm: undefined, material: undefined });
  assert.equal(f.getPrinter().canClearAndNext, false);
  assert.match(f.getPrinter().blockReason, /verified nozzle/);
  assert.throws(() => f.clear(), { code: 'FDM_PRINTER_UNAVAILABLE' });
  f.report('idle', { nozzleMm: .6 });
  assert.equal(f.getPrinter().canClearAndNext, false);
  assert.match(f.getPrinter().blockReason, /does not match/);
  f.report('idle', { material: 'PETG' });
  assert.equal(f.getPrinter().canClearAndNext, false);
  f.report('idle', { material: 'PLA Basic' });
  assert.equal(f.getPrinter().canClearAndNext, true);
});

test('double taps and two iPads consuming the same clearance cycle create one run and one command', t => {
  const f = fixture(t); f.printer(); f.recipe(); f.card(); f.report('idle');
  const cycle = f.getPrinter().cycleId;
  const first = f.clear({ expectedCycle: cycle, idempotencyKey: 'tap-one' });
  const sameKey = f.clear({ expectedCycle: cycle, idempotencyKey: 'tap-one' });
  const otherKey = f.clear({ expectedCycle: cycle, idempotencyKey: 'another-ipad' });
  assert.equal(first.run.id, sameKey.run.id); assert.equal(first.run.id, otherKey.run.id);
  assert.equal(otherKey.replayed, true);
  assert.equal(f.dashboard().runs.length, 1);
  assert.equal(f.db.prepare('SELECT COUNT(*) AS n FROM fdm_commands').get().n, 1);
  assert.throws(() => f.clear({ expectedCycle: 'old-cycle' }), { code: 'FDM_STALE_CYCLE' });
});

test('an empty clearance cannot start work that arrives later without another operator click', t => {
  const f = fixture(t); f.printer(); f.recipe(); f.report('idle');
  const cycle = f.getPrinter().cycleId;
  const empty = f.clear({ expectedCycle: cycle }); assert.equal(empty.run, null);
  assert.notEqual(empty.printer.cycleId, cycle);
  f.card(); assert.equal(f.claim(), null);
  assert.equal(f.clear({ expectedCycle: cycle }).run, null, 'a replay of the old click stays empty');
  assert.ok(f.clear().run);
});

test('parallel printers reserve exact plate quantities without allocating the same required units twice', t => {
  const f = fixture(t); f.printer('p1'); f.printer('p2'); f.recipe(); const id = f.card('A', 2);
  f.report('idle'); f.report('idle', {}, 'p2');
  assert.equal(f.clear({}, 'p1').run.allocations[0].quantity, 2);
  assert.equal(f.clear({}, 'p2').run, null);
  assert.equal(f.progress(id).reserved, 2); assert.equal(f.progress(id).remaining, 0);
  assert.equal(f.progress(id).good, 0);
});

test('full-plate recipes skip insufficient demand unless catalogue overstock is explicitly allowed', t => {
  const f = fixture(t); f.printer(); f.recipe(); const id = f.card('A', 1); f.report('idle');
  assert.equal(f.clear().run, null);
  f.recipe('recipe-a', { allowOverstock: true });
  const request = f.clear(); assert.equal(request.run.allocations[0].quantity, 1);
  const command = f.claim(); f.complete(command);
  const cleared = f.clear(); assert.equal(cleared.run, null);
  const done = f.dashboard().runs.find(run => run.id === request.run.id);
  assert.equal(done.goodQuantity, 2); assert.equal(done.surplusQuantity, 1);
  const surplus = f.row(done.surplusQueueItemId);
  assert.equal(surplus.quantity, 1); assert.equal(surplus.stageKey, 'complete'); assert.equal(surplus.queueKey, 'fdm');
  assert.match(surplus.notes, new RegExp(request.run.id));
  assert.equal(f.progress(id).good, 1);
  f.clear({ expectedCycle: cleared.cycleId });
  assert.equal(f.db.prepare('SELECT COUNT(*) AS n FROM print_queue_items').get().n, 2);
});

test('partial plate runs credit only their output and finish a card only once the target is fulfilled', t => {
  const f = fixture(t); f.printer(); f.recipe(); const id = f.card('A', 5); f.report('idle');
  f.clear(); let command = f.claim(); f.complete(command);
  assert.equal(f.progress(id).good, 0, 'printer completion alone does not confirm recovered good parts');
  assert.equal(f.claim(), null, 'completion never automatically starts another print');
  f.clear();
  assert.equal(f.progress(id).good, 2); assert.equal(f.progress(id).reserved, 2); assert.equal(f.progress(id).remaining, 1);
  command = f.claim(); f.complete(command); assert.equal(f.clear().run, null);
  assert.equal(f.progress(id).good, 4); assert.equal(f.row(id).stageKey, 'needs_printed');
  f.recipe('single', { quantityPerPlate: 1 });
  f.clear(); command = f.claim(); f.complete(command); f.clear();
  assert.equal(f.progress(id).good, 5); assert.equal(f.row(id).stageKey, 'complete'); assert.ok(f.row(id).completedAt);
  assert.equal(f.row(id).quantity, 5, 'the original demand is never reduced to a remaining counter');
});

test('root and child sub-SKU quantities are allocated and completed independently', t => {
  const f = fixture(t); f.printer(); f.recipe(); f.recipe('child', { sku: 'CHILD' });
  const id = f.card('A', 2, { childItems: [{ sku: 'CHILD', quantity: 4 }] }); f.report('idle');
  f.clear(); let command = f.claim(); assert.equal(command.recipe.sku, 'A'); f.complete(command); f.clear();
  assert.equal(f.row(id).stageKey, 'in_build');
  command = f.claim(); assert.equal(command.recipe.sku, 'CHILD'); f.complete(command); f.clear();
  assert.equal(f.progress(id).components.find(part => part.sku === 'CHILD').good, 2);
  assert.notEqual(f.row(id).stageKey, 'complete');
  command = f.claim(); f.complete(command); f.clear();
  assert.equal(f.row(id).stageKey, 'complete'); assert.equal(f.progress(id).good, 6);
});

test('failed prints require an explicit good quantity and requeue only the actual shortage', t => {
  const f = fixture(t); f.printer(); f.recipe('triple', { quantityPerPlate: 3 }); const id = f.card('A', 6); f.report('idle');
  f.clear(); const command = f.claim(); f.complete(command, 'failed');
  const cycle = f.getPrinter().cycleId;
  assert.throws(() => f.clear(), { code: 'FDM_GOOD_QUANTITY_REQUIRED' });
  assert.equal(f.progress(id).good, 0);
  assert.throws(() => f.clear({ goodQuantity: 4 }), { code: 'FDM_INVALID' });
  const next = f.clear({ expectedCycle: cycle, goodQuantity: 1 });
  assert.ok(next.run); assert.equal(f.progress(id).good, 1); assert.equal(f.progress(id).reserved, 3);
  f.clear({ expectedCycle: cycle, goodQuantity: 3 });
  assert.equal(f.progress(id).good, 1, 'repeated clearance never credits a failed plate twice');
});

test('only matching fresh printer-job telemetry establishes running and terminal outcomes', t => {
  const f = fixture(t); f.printer(); f.recipe(); f.card(); f.report('idle');
  f.clear(); const command = f.claim(); f.mark(command, 'sent');
  assert.equal(f.getPrinter().activeRun.state, 'sent');
  assert.equal(f.getPrinter().activeRun.startedAt, null);
  f.report('finished', { jobKey: 'unrelated' });
  assert.equal(f.getPrinter().activeRun.state, 'unknown');
  const stale = f.store.reportFdmPrinter({ shop, printerId: 'p1', status: { state: 'finished', jobKey: command.jobKey,
    observedAt: '2026-12-15T11:00:00Z' } });
  assert.equal(stale.accepted, false); assert.equal(f.getPrinter().activeRun.state, 'unknown');
  f.report('printing', { jobKey: command.jobKey, progress: 200, remainingSeconds: -1 });
  assert.equal(f.getPrinter().activeRun.state, 'running'); assert.equal(f.getPrinter().status.progress, 100);
  assert.equal(f.getPrinter().status.remainingSeconds, 0);
  f.report('finished', { jobKey: command.jobKey }); const cycle = f.getPrinter().cycleId;
  f.report('finished', { jobKey: command.jobKey }); assert.equal(f.getPrinter().cycleId, cycle);
  f.report('printing', { jobKey: command.jobKey }); assert.equal(f.getPrinter().activeRun.state, 'finished');
});

test('uncertain starts survive reconstruction and are never claimed or automatically resent', t => {
  const f = fixture(t); f.printer(); f.recipe(); f.card(); f.report('idle');
  f.clear(); const command = f.claim(); f.mark(command, 'unknown', { error: 'Connection ended after sending start' });
  const reopened = createFdmDispatchStore(f.db, f.options);
  assert.equal(reopened.claimFdmCommand({ shop, bridgeId: 'bridge-1', workerId: 'worker-2' }), null);
  assert.equal(f.getPrinter().activeRun.state, 'unknown');
  assert.equal(f.clear().replayed, true);
  assert.equal(f.dashboard().runs.length, 1, 'an uncertain start cannot produce a second request');
  f.mark(command, 'sent', { jobKey: 'actual-filename' });
  assert.equal(f.getPrinter().activeRun.state, 'unknown', 'a late acknowledgement is not a running confirmation');
  f.report('printing', { jobKey: 'actual-filename' }); assert.equal(f.getPrinter().activeRun.state, 'running');
  f.report('finished', { jobKey: 'actual-filename' }); f.clear();
});

test('foreign printer activity makes an already claimed request uncertain instead of starting it later', t => {
  const f = fixture(t); f.printer(); f.recipe(); f.card(); f.report('idle'); f.clear();
  f.claim();
  f.report('printing', { jobKey: 'manually-started-job' });
  assert.equal(f.getPrinter().activeRun.state, 'unknown'); assert.equal(f.claim(), null);
  f.report('idle'); assert.equal(f.clear().replayed, true);
  assert.equal(f.dashboard().runs.length, 1);
});

test('configuration and bed activity are rechecked before a command is first claimed', t => {
  for (const report of [{ state: 'idle', material: 'PETG' }, { state: 'idle', nozzleMm: .6 },
    { state: 'idle', jobKey: 'another-completed-job' }, { state: 'finished', jobKey: 'another-completed-job' }]) {
    const f = fixture(t); f.printer(); f.recipe(); f.card(); f.report('idle'); f.clear();
    f.report(report.state, report);
    assert.equal(f.claim(), null);
    assert.equal(f.getPrinter().activeRun.state, 'failed');
    assert.equal(f.db.prepare('SELECT claimedAt FROM fdm_commands').get().claimedAt, null);
  }
});

test('claimed commands belong to one worker and unattempted requests expire without sending', t => {
  const f = fixture(t); f.printer(); f.recipe(); f.card(); f.report('idle'); f.clear();
  const command = f.claim();
  assert.throws(() => f.store.markFdmCommand({ shop, id: command.id, workerId: 'other', status: 'sent' }), { code: 'FDM_COMMAND_OWNER' });
  assert.equal(f.store.claimFdmCommand({ shop: 'another-shop', bridgeId: 'bridge-1', workerId: 'worker-1' }), null);
  assert.equal(f.store.getFdmDashboard({ shop: 'another-shop' }).runs.length, 0);
  const g = fixture(t); g.printer(); g.recipe(); g.card(); g.report('idle'); g.clear(); g.advance(121000);
  assert.equal(g.claim(), null); assert.equal(g.getPrinter().activeRun.state, 'failed');
  assert.equal(g.db.prepare('SELECT claimedAt FROM fdm_commands').get().claimedAt, null);
});

test('printer and recipe compatibility includes configured material, nozzle and prepared profiles', t => {
  const f = fixture(t); f.printer(); f.card(); f.report('idle');
  for (const extra of [{ compatibleModels: ['H2D'] }, { nozzleMm: .6 }, { material: 'PETG' }, { processProfile: '' }, { filamentProfile: '' }]) {
    f.recipe('recipe-a', extra); assert.equal(f.clear().run, null);
  }
  f.recipe(); assert.ok(f.clear().run);
  assert.throws(() => f.printer('p1', { nozzleMm: .6 }), /active print/);
  f.recipe('recipe-a', { quantityPerPlate: 3 });
  assert.equal(f.getPrinter().activeRun.recipe.quantityPerPlate, 2, 'active runs retain their immutable recipe revision');
});

test('custom uploads need explicit queue-item association and outrank awaited catalogue work', t => {
  const f = fixture(t); f.printer(); f.recipe();
  const ordinary = f.card('A', 2), custom = f.card('', 2, { sourceType: 'custom', title: 'Prototype' });
  f.setSources(ordinary, [{ createdAt: '2026-12-14T12:00:00Z' }]); f.report('idle');
  assert.ok(f.dashboard().unconfiguredItems.some(card => card.id === custom));
  f.recipe('prototype', { sku: '', queueItemId: custom });
  const next = f.clear(); assert.equal(next.run.allocations[0].queueItemId, custom);
  assert.equal(f.progress(ordinary).reserved, 0);
  assert.throws(() => f.recipe('invalid-custom', { sku: '', queueItemId: custom, allowOverstock: true }), { code: 'FDM_INVALID' });
  assert.throws(() => f.store.saveFdmRecipe({ ...f.recipe(), shop: 'other-shop', id: 'foreign', queueItemId: custom }), { code: 'FDM_INVALID' });
});

test('a completed run retains its recipe while the operator changes material for the next plate', t => {
  const f = fixture(t); f.printer(); f.recipe(); f.recipe('petg', { sku: 'B', material: 'PETG' });
  f.card('A', 2); f.card('B', 2); f.report('idle'); f.clear(); const command = f.claim(); f.complete(command);
  f.printer('p1', { material: 'PETG' });
  f.report('finished', { jobKey: command.jobKey, material: 'PETG' });
  const next = f.clear(); assert.equal(next.run.recipe.material, 'PETG');
  assert.equal(f.dashboard().runs.find(run => run.id === command.runId).recipe.material, 'PLA');
});

test('rework, SLS cards and disabled recipes remain outside automated dispatch', t => {
  const f = fixture(t); f.printer(); f.recipe(); f.card('A', 2, { isRework: true });
  f.card('A', 2, { queueKey: 'sls' }); f.report('idle'); assert.equal(f.clear().run, null);
  const id = f.card('A', 2); f.recipe('recipe-a', { enabled: false }); assert.equal(f.clear().run, null);
  assert.ok(f.dashboard().unconfiguredItems.some(card => card.id === id));
});

test('allocated and already credited FDM quantities protect queue targets from edits', t => {
  const f = fixture(t); f.printer(); f.recipe(); const id = f.card('A', 2); f.report('idle');
  f.store.assertFdmQueueItemUnallocated({ shop, id }); f.clear();
  assert.throws(() => f.store.assertFdmQueueItemUnallocated({ shop, id }), { code: 'FDM_QUEUE_ALLOCATED' });
  assert.ok(f.store.getFdmReservations({ shop })[id].managed);
  const command = f.claim(); f.complete(command); f.clear();
  assert.equal(f.store.getFdmReservations({ shop })[id], undefined);
  assert.throws(() => f.store.assertFdmQueueItemUnallocated({ shop, id }), { code: 'FDM_QUEUE_ALLOCATED' });
});

test('a failed atomic dispatch leaves no claimed quantities, consumed clearance or partial command', t => {
  const f = fixture(t); f.printer(); f.recipe(); const id = f.card(); f.report('idle');
  const before = f.getPrinter().cycleId;
  f.db.exec("CREATE TRIGGER reject_command BEFORE INSERT ON fdm_commands BEGIN SELECT RAISE(ABORT,'command failed'); END;");
  assert.throws(() => f.clear(), /command failed/);
  assert.equal(f.getPrinter().cycleId, before); assert.equal(f.progress(id).reserved, 0);
  assert.equal(f.dashboard().runs.length, 0);
  assert.equal(f.db.prepare('SELECT COUNT(*) AS n FROM fdm_clearance_requests').get().n, 0);
});

test('bridge tokens are strong, tenant scoped, returned once and stored only as hashes', t => {
  const f = fixture(t), first = f.bridge();
  assert.match(first.token, /^fdmb_[A-Za-z0-9_-]{43}$/);
  assert.equal(first.bridge.id, 'bridge-1');
  const second = f.store.createFdmBridge({ shop: 'other-shop', id: 'bridge-1', name: 'Other workshop' });
  assert.notEqual(first.token, second.token);
  assert.deepEqual(f.store.authenticateFdmBridge(first.token), { shop, bridgeId: 'bridge-1' });
  assert.deepEqual(f.store.authenticateFdmBridge(second.token), { shop: 'other-shop', bridgeId: 'bridge-1' });
  assert.equal(f.store.authenticateFdmBridge(`${first.token.slice(0, -1)}x`), null);
  assert.equal(f.store.authenticateFdmBridge('invalid'), null);
  const stored = f.db.prepare('SELECT * FROM fdm_bridges WHERE shop=?').get(shop);
  assert.match(stored.tokenHash, /^[0-9a-f]{64}$/);
  assert.doesNotMatch(JSON.stringify(stored), new RegExp(first.token));
  assert.doesNotMatch(JSON.stringify(f.store.listFdmBridges({ shop })), /token|Hash/);
  assert.doesNotMatch(JSON.stringify(f.dashboard()), new RegExp(first.token));
  assert.equal(f.store.listFdmBridges({ shop }).length, 1);
  assert.throws(() => f.bridge(), { code: 'FDM_BRIDGE_EXISTS' });
});

test('revoking a scoped bridge invalidates its token and explicit rotation never revives the old token', t => {
  const f = fixture(t), first = f.bridge();
  const other = f.store.createFdmBridge({ shop: 'other-shop', id: 'bridge-1', name: 'Other workshop' });
  const revoked = f.store.revokeFdmBridge({ shop, id: 'bridge-1' });
  assert.ok(revoked.revokedAt); assert.equal(f.store.authenticateFdmBridge(first.token), null);
  assert.ok(f.store.authenticateFdmBridge(other.token));
  const paired = f.bridge(); assert.notEqual(paired.token, first.token);
  assert.equal(f.store.authenticateFdmBridge(first.token), null); assert.ok(f.store.authenticateFdmBridge(paired.token));
  assert.throws(() => f.store.revokeFdmBridge({ shop: 'absent-shop', id: 'bridge-1' }), { code: 'FDM_NOT_FOUND' });
});

test('bridge revocation never resends a pending or uncertain print start', t => {
  for (const claim of [false, true]) {
    const f = fixture(t); f.bridge(); f.printer(); f.recipe(); f.card(); f.report('idle'); f.clear();
    if (claim) f.claim();
    f.store.revokeFdmBridge({ shop, id: 'bridge-1' });
    assert.equal(f.claim(), null);
    assert.equal(f.getPrinter().activeRun.state, claim ? 'unknown' : 'failed');
    assert.equal(f.getPrinter().canClearAndNext, false);
  }
});

test('command errors cannot expose bridge tokens or labelled LAN credentials in the dashboard', t => {
  const f = fixture(t), bridge = f.bridge(); f.printer(); f.recipe(); f.card(); f.report('idle'); f.clear();
  const command = f.claim(); f.mark(command, 'unknown', { error: `Authorization=${bridge.token} accessCode=12345678 mqtts://bblp:12345678@printer` });
  const output = JSON.stringify(f.dashboard());
  assert.doesNotMatch(output, new RegExp(bridge.token)); assert.doesNotMatch(output, /12345678/);
});

test('owned bridge command details remain readable after send while start validation is once-only', t => {
  const f = fixture(t); f.bridge(); f.printer(); f.recipe(); f.card(); f.report('idle'); f.clear(); const command = f.claim();
  const args = { shop, bridgeId: 'bridge-1', id: command.id, workerId: command.workerId };
  const ready = f.store.validateFdmCommandForStart(args);
  assert.equal(ready.canStart, true); assert.equal(ready.run.id, command.runId); assert.equal(ready.clearanceJobKey, null);
  assert.throws(() => f.store.getFdmBridgeCommand({ ...args, workerId: 'other-worker' }), { code: 'FDM_NOT_FOUND' });
  const otherBridge = f.bridge('bridge-2'); assert.ok(otherBridge.token);
  assert.throws(() => f.store.getFdmBridgeCommand({ ...args, bridgeId: 'bridge-2' }), { code: 'FDM_NOT_FOUND' });
  assert.throws(() => f.store.getFdmBridgeCommand({ ...args, shop: 'other-shop' }), { code: 'FDM_BRIDGE_UNAUTHORIZED' });
  f.mark(command, 'sent');
  assert.equal(f.store.getFdmBridgeCommand(args).canStart, false);
  assert.throws(() => f.store.validateFdmCommandForStart(args), { code: 'FDM_START_BLOCKED' });
  f.report('finished', { jobKey: command.jobKey }); f.clear();
  assert.equal(f.store.getFdmBridgeCommand(args).run.state, 'cleared');
});

test('bridge reconstruction can find a stranded claimed command without ever claiming it again', t => {
  const f = fixture(t); f.bridge(); f.printer(); f.recipe(); f.card(); f.report('idle'); f.clear();
  const command = f.claim('durable-worker-id');
  const reopened = createFdmDispatchStore(f.db, f.options);
  const args = { shop, bridgeId: 'bridge-1', workerId: 'durable-worker-id' };
  const stranded = reopened.listFdmBridgeCommands(args);
  assert.equal(stranded.length, 1); assert.equal(stranded[0].id, command.id); assert.equal(stranded[0].status, 'claimed');
  assert.equal(reopened.claimFdmCommand(args), null);
  assert.deepEqual(reopened.listFdmBridgeCommands({ ...args, workerId: 'another-worker' }), []);
  f.bridge('another-bridge'); assert.deepEqual(reopened.listFdmBridgeCommands({ ...args, bridgeId: 'another-bridge' }), []);
  reopened.markFdmCommand({ shop, id: command.id, workerId: args.workerId, status: 'unknown', error: 'Restart before local start journal was saved' });
  assert.equal(reopened.listFdmBridgeCommands(args)[0].status, 'unknown');
  assert.equal(f.getPrinter().activeRun.state, 'unknown');
  assert.equal(reopened.claimFdmCommand(args), null);
});

test('bridge restart invalidates unclaimed clearance commands and needs a fresh explicit zero-output clearance', t => {
  const f = fixture(t); f.bridge(); f.printer(); f.recipe(); const id = f.card('A', 2); f.report('idle');
  const queued = f.clear(), oldCycle = f.getPrinter().cycleId;
  const reopened = createFdmDispatchStore(f.db, f.options);
  const args = { shop, bridgeId: 'bridge-1', workerId: 'durable-worker-id' };
  const result = reopened.failFdmBridgePendingCommands(args);
  assert.deepEqual(result, { failedCount: 1, commandIds: [queued.command.id], printerIds: ['p1'] });
  assert.equal(reopened.claimFdmCommand(args), null);
  assert.equal(f.getPrinter().activeRun.state, 'failed');
  assert.match(f.getPrinter().activeRun.error, /Bridge restarted/);
  assert.notEqual(f.getPrinter().cycleId, oldCycle);
  assert.equal(f.progress(id).good, 0); assert.equal(f.progress(id).reserved, 2);
  assert.equal(f.row(id).stageKey, 'in_build');
  const newCycle = f.getPrinter().cycleId;
  assert.equal(reopened.failFdmBridgePendingCommands(args).failedCount, 0);
  assert.equal(f.getPrinter().cycleId, newCycle, 'recovery is idempotent once old pending requests are failed');
  f.report('idle'); assert.equal(reopened.claimFdmCommand(args), null, 'fresh telemetry cannot revive the old request');
  assert.throws(() => f.clear(), { code: 'FDM_GOOD_QUANTITY_REQUIRED' });
  const replacement = f.clear({ goodQuantity: 0 });
  assert.notEqual(replacement.run.id, queued.run.id); assert.equal(f.progress(id).good, 0);
  assert.equal(f.progress(id).reserved, 2, 'only the new plate owns the released quantities');
  assert.equal(f.claim('durable-worker-id').runId, replacement.run.id);
});

test('pending restart invalidation is scoped, authorized and leaves already issued requests untouched', t => {
  const f = fixture(t); f.bridge(); f.bridge('bridge-2'); f.printer('p1'); f.printer('p2');
  f.printer('p3', { bridgeId: 'bridge-2' }); f.recipe(); f.card('A', 6);
  for (const id of ['p1', 'p2', 'p3']) { f.report('idle', {}, id); f.clear({}, id); }
  const claimed = f.claim(), args = { shop, bridgeId: 'bridge-1', workerId: 'durable-worker-id' };
  const result = f.store.failFdmBridgePendingCommands(args);
  assert.equal(result.failedCount, 1); assert.deepEqual(result.printerIds, ['p2']);
  assert.equal(f.getPrinter('p1').activeRun.state, 'claimed');
  assert.equal(f.getPrinter('p3').activeRun.state, 'queued');
  assert.equal(f.store.getFdmBridgeCommand({ ...args, id: claimed.id, workerId: claimed.workerId }).canStart, true);
  assert.throws(() => f.store.failFdmBridgePendingCommands({ ...args, shop: 'other-shop' }), { code: 'FDM_BRIDGE_UNAUTHORIZED' });
  f.store.revokeFdmBridge({ shop, id: 'bridge-2' });
  assert.throws(() => f.store.failFdmBridgePendingCommands({ ...args, bridgeId: 'bridge-2' }), { code: 'FDM_BRIDGE_UNAUTHORIZED' });
});

test('the final pre-send guard rejects stale, changed, uncertain and revoked commands after local preparation', t => {
  for (const change of [f => f.advance(91000), f => f.report('idle', { material: 'PETG' }),
    f => f.report('idle', { nozzleMm: .6 }), f => f.report('printing', { jobKey: 'external-job' }),
    f => f.store.revokeFdmBridge({ shop, id: 'bridge-1' })]) {
    const f = fixture(t); f.bridge(); f.printer(); f.recipe(); f.card(); f.report('idle'); f.clear(); const command = f.claim();
    change(f);
    assert.throws(() => f.store.validateFdmCommandForStart({ shop, bridgeId: 'bridge-1', id: command.id,
      workerId: command.workerId }), err => ['FDM_START_BLOCKED', 'FDM_BRIDGE_UNAUTHORIZED'].includes(err.code));
    assert.equal(f.claim(), null);
  }
});

test('unknown print reconciliation requires a named operator and fresh stopped printer proof', t => {
  const f = fixture(t); f.printer(); f.recipe(); f.card(); f.report('idle'); f.clear(); const command = f.claim();
  f.mark(command, 'unknown');
  const args = { shop, printerId: 'p1', runId: command.runId, resolution: 'not_started', userId: 'Operator' };
  assert.throws(() => f.store.resolveFdmUnknownRun({ ...args, userId: '' }), { code: 'FDM_INVALID' });
  assert.throws(() => f.store.resolveFdmUnknownRun({ ...args, printerId: 'other-printer' }), { code: 'FDM_NOT_FOUND' });
  assert.throws(() => f.store.resolveFdmUnknownRun({ ...args, shop: 'other-shop' }), { code: 'FDM_NOT_FOUND' });
  f.report('printing', { jobKey: 'external' });
  assert.throws(() => f.store.resolveFdmUnknownRun(args), { code: 'FDM_PRINTER_UNAVAILABLE' });
  f.report('finished', { jobKey: 'external' });
  assert.throws(() => f.store.resolveFdmUnknownRun(args), { code: 'FDM_PRINTER_UNAVAILABLE' });
  f.report('idle'); f.advance(91000);
  assert.throws(() => f.store.resolveFdmUnknownRun(args), { code: 'FDM_PRINTER_UNAVAILABLE' });
  f.report('idle'); const cycle = f.getPrinter().cycleId;
  const result = f.store.resolveFdmUnknownRun(args);
  assert.equal(result.run.state, 'failed'); assert.equal(result.run.reconciliation.goodQuantity, 0);
  assert.equal(result.run.reconciliation.by, 'Operator'); assert.notEqual(result.printer.cycleId, cycle);
  assert.equal(f.claim(), null, 'reconciliation cannot dispatch or resend anything');
  assert.equal(f.store.resolveFdmUnknownRun(args).replayed, true);
  const next = f.clear(); assert.ok(next.run); assert.notEqual(next.run.id, command.runId);
});

test('printed reconciliation records an explicit good quantity and credits it only on a later bed clearance', t => {
  const f = fixture(t); f.printer(); f.recipe('four', { quantityPerPlate: 4 }); const id = f.card('A', 8);
  f.report('idle'); f.clear(); const command = f.claim(); f.mark(command, 'unknown');
  const args = { shop, printerId: 'p1', runId: command.runId, resolution: 'printed', userId: 'Operator' };
  assert.throws(() => f.store.resolveFdmUnknownRun(args), { code: 'FDM_GOOD_QUANTITY_REQUIRED' });
  assert.throws(() => f.store.resolveFdmUnknownRun({ ...args, goodQuantity: 5 }), { code: 'FDM_GOOD_QUANTITY_REQUIRED' });
  const result = f.store.resolveFdmUnknownRun({ ...args, goodQuantity: 2 });
  assert.equal(result.run.state, 'finished'); assert.equal(f.progress(id).good, 0);
  assert.throws(() => f.store.resolveFdmUnknownRun({ ...args, goodQuantity: 3 }), /already been reconciled/);
  f.clear(); assert.equal(f.progress(id).good, 2, 'the recorded partial good quantity supersedes the full-plate default');
  f.store.resolveFdmUnknownRun({ ...args, goodQuantity: 2 }); assert.equal(f.progress(id).good, 2);
});

test('PLA Basic aliases match verified PLA telemetry but missing capability telemetry cannot dispatch', t => {
  const f = fixture(t); f.printer('p1', { material: 'PLA Basic' }); f.recipe('recipe-a', { material: 'PLA-Basic' }); f.card();
  f.report('idle', { nozzleMm: undefined, material: undefined });
  assert.equal(f.getPrinter().canClearAndNext, false);
  assert.throws(() => f.clear(), { code: 'FDM_PRINTER_UNAVAILABLE' });
  f.report('idle', { material: 'PLA Basic' }); const request = f.clear(); assert.ok(request.run);
  assert.equal(request.run.recipe.material, 'PLA'); assert.equal(f.getPrinter().material, 'PLA');
});

test('explicit awaiting-order sources promote only the linked queue card', t => {
  const f = fixture(t); f.printer(); f.recipe('a', { sku: 'A' }); f.recipe('b', { sku: 'B' });
  const a = f.card('A', 2), b = f.card('B', 2);
  f.setSources(b, [{ quantity: 1, createdAt: '2026-12-14T12:00:00Z' }]);
  f.report('idle'); const next = f.clear(); assert.equal(next.run.allocations[0].queueItemId, b);
  assert.equal(f.progress(a).reserved, 0);
});

test('awaiting priority covers its quantity once instead of printing a large stock card before another awaited SKU', t => {
  const f = fixture(t); f.printer('p1'); f.printer('p2');
  f.recipe('a', { sku: 'A' }); f.recipe('b', { sku: 'B' });
  const a = f.card('A', 100), b = f.card('B', 20);
  f.setSources(a, [{ quantity: 1, createdAt: '2026-12-13T12:00:00Z' }]);
  f.setSources(b, [{ quantity: 20, createdAt: '2026-12-14T12:00:00Z' }]);
  f.report('idle', {}, 'p1'); f.report('idle', {}, 'p2');
  const first = f.clear({}, 'p1'); assert.equal(first.run.recipe.sku, 'A');
  assert.equal(f.progress(a).reserved, 2, 'a fixed plate may cover more than the one awaited unit');
  const second = f.clear({}, 'p2'); assert.equal(second.run.recipe.sku, 'B');
  assert.equal(f.progress(b).reserved, 2);
  const firstCommand = f.claim(); f.complete(firstCommand);
  const next = f.clear({}, 'p1');
  assert.equal(f.progress(a).good, 2); assert.equal(f.progress(a).reserved, 0);
  assert.equal(next.run.recipe.sku, 'B', 'confirmed good units also keep the old A demand covered');
  assert.equal(f.progress(b).reserved, 4);
});

test('a small linked request is covered once and prototypes remain ahead of uncovered awaited work', t => {
  const f = fixture(t); f.printer('p1'); f.printer('p2'); f.printer('p3');
  f.recipe('a', { sku: 'A' }); f.recipe('b', { sku: 'B' }); const a = f.card('A', 100), b = f.card('B', 20);
  f.setSources(a, [{ quantity: 1, createdAt: '2026-12-13' }]);
  f.setSources(b, [{ quantity: 20, createdAt: '2026-12-14' }]);
  f.report('idle', {}, 'p1'); f.report('idle', {}, 'p2'); f.report('idle', {}, 'p3');
  assert.equal(f.clear({}, 'p1').run.recipe.sku, 'A');
  const prototype = f.card('', 2, { sourceType: 'custom', title: 'Urgent prototype' });
  f.recipe('prototype', { sku: '', queueItemId: prototype });
  assert.equal(f.clear({}, 'p2').run.allocations[0].queueItemId, prototype);
  assert.equal(f.clear({}, 'p3').run.recipe.sku, 'B');
});

test('putting away a completed order card never promotes unrelated stock for that same order', t => {
  const f = fixture(t); f.printer('p1'); f.printer('p2');
  f.recipe('a', { sku: 'A' }); f.recipe('b', { sku: 'B' });
  const readyA = f.card('A', 2), stockA = f.card('A', 98), b = f.card('B', 20);
  f.setSources(readyA, [{ quantity: 1, createdAt: '2026-12-13' }]);
  f.setSources(b, [{ quantity: 20, createdAt: '2026-12-14' }]);
  f.report('idle', {}, 'p1'); f.report('idle', {}, 'p2');
  const first = f.clear({}, 'p1'); assert.equal(first.run.allocations[0].queueItemId, readyA);
  f.complete(f.claim());
  const next = f.clear({}, 'p1');
  assert.equal(f.row(readyA).stageKey, 'complete'); assert.equal(f.progress(readyA).good, 2);
  assert.equal(next.run.allocations[0].queueItemId, b, 'completed A still covers its one awaited unit');
  assert.equal(f.progress(stockA).reserved, 0); assert.equal(f.progress(readyA).reserved, 0);
  f.db.prepare('UPDATE print_queue_items SET putAwayAt=? WHERE id=?').run('2026-12-15T12:00:01Z', readyA);
  const newlyUncovered = f.clear({}, 'p2');
  assert.equal(newlyUncovered.run.allocations[0].queueItemId, b, 'put-away cannot transfer request urgency to unrelated A stock');
  assert.equal(f.progress(readyA).reserved, 0, 'completed cards never become fresh allocation targets');
});

test('current sheet rework flags refresh root and child dispatch eligibility without changing targets', t => {
  const f = fixture(t); f.printer(); f.recipe(); f.recipe('child', { sku: 'CHILD' });
  const id = f.card('A', 2, { childItems: [{ sku: 'CHILD', quantity: 4 }] });
  const map = new Map([['A', { rework: 'Yes' }], ['CHILD', { rework: 'Yes' }]]);
  assert.equal(f.store.syncFdmReworkFlags({ shop, skuMap: map }).updatedCount, 1);
  assert.equal(f.row(id).quantity, 2); assert.equal(JSON.parse(f.row(id).childItemsJson)[0].quantity, 4);
  f.report('idle'); assert.equal(f.clear().run, null);
  assert.equal(f.store.syncFdmReworkFlags({ shop, skuMap: map }).updatedCount, 0);
  assert.throws(() => f.store.syncFdmReworkFlags({ shop, skuMap: null }), { code: 'FDM_SHEET_UNAVAILABLE' });
  f.store.syncFdmReworkFlags({ shop, skuMap: new Map([['A', { rework: 'No' }]]) });
  assert.ok(f.clear().run); assert.equal(JSON.parse(f.row(id).childItemsJson)[0].isRework, true,
    'missing sheet rows keep their saved flag rather than silently becoming printable');
});

test('a late sheet rework flag blocks a claimed print at the final start guard', t => {
  const f = fixture(t); f.bridge(); f.printer(); f.recipe(); f.card(); f.report('idle'); f.clear(); const command = f.claim();
  f.store.syncFdmReworkFlags({ shop, skuMap: new Map([['A', { rework: 'Yes' }]]) });
  assert.throws(() => f.store.validateFdmCommandForStart({ shop, bridgeId: 'bridge-1', id: command.id,
    workerId: command.workerId }), error => error.code === 'FDM_START_BLOCKED' && /rework/.test(error.message));
  assert.equal(f.getPrinter().activeRun.state, 'claimed', 'the guard cannot send or silently restart anything');
});

test('mixed printer and rework cards complete only through an explicit audited manual confirmation', t => {
  const f = fixture(t); f.printer(); f.recipe();
  const id = f.card('A', 2, { childItems: [{ sku: 'REWORK-CHILD', quantity: 4, isRework: true }] });
  f.report('idle'); f.clear();
  assert.equal(f.progress(id).manualReworkCompletionAllowed, false);
  assert.throws(() => f.store.completeFdmManualRework({ shop, id, userId: 'Operator' }), { code: 'FDM_REWORK_NOT_READY' });
  const command = f.claim(); f.complete(command);
  assert.equal(f.progress(id).manualReworkCompletionAllowed, false, 'finished plates still reserve quantities until bed clearance');
  f.clear();
  assert.equal(f.progress(id).good, 2); assert.equal(f.progress(id).manualReworkCompletionAllowed, true);
  assert.equal(f.row(id).stageKey, 'needs_printed');
  assert.throws(() => f.store.assertFdmQueueItemUnallocated({ shop, id }), { code: 'FDM_QUEUE_ALLOCATED' });
  assert.throws(() => f.store.completeFdmManualRework({ shop, id, userId: '' }), { code: 'FDM_INVALID' });
  const result = f.store.completeFdmManualRework({ shop, id, userId: 'Rework Operator' });
  assert.equal(result.replayed, false); assert.equal(result.progress.complete, true);
  assert.equal(result.progress.good, 6); assert.equal(result.progress.reserved, 0);
  assert.equal(result.progress.manualReworkCompletionAllowed, false);
  assert.equal(result.progress.components[1].manualGood, 4);
  assert.equal(result.progress.components[1].manualReworkCompletedBy, 'Rework Operator');
  assert.equal(f.row(id).stageKey, 'complete'); assert.ok(f.row(id).completedAt);
  assert.equal(f.dashboard().activeRuns.length, 0, 'manual completion cannot start another printer job');
  const replay = f.store.completeFdmManualRework({ shop, id, userId: 'Another Operator' });
  assert.equal(replay.replayed, true); assert.equal(replay.progress.good, 6);
  assert.equal(f.db.prepare('SELECT COUNT(*) AS n FROM fdm_manual_rework_completions').get().n, 1);
  assert.equal(createFdmDispatchStore(f.db, f.options).getFdmProgress({ shop, id }).good, 6, 'manual credits survive reconstruction');
  assert.throws(() => f.store.completeFdmManualRework({ shop: 'other-shop', id, userId: 'Operator' }), { code: 'FDM_NOT_FOUND' });
});

test('manual rework confirmation never credits an ordinary shortage or bypasses active and failed allocations', t => {
  const f = fixture(t); f.printer(); f.recipe();
  const id = f.card('A', 2, { childItems: [{ sku: 'REWORK', quantity: 2, isRework: true }, { sku: 'ORDINARY', quantity: 1 }] });
  f.report('idle'); f.clear(); const command = f.claim(); f.complete(command); f.clear();
  assert.equal(f.progress(id).manualReworkCompletionAllowed, false);
  assert.throws(() => f.store.completeFdmManualRework({ shop, id, userId: 'Operator' }), { code: 'FDM_REWORK_NOT_READY' });
  f.store.syncFdmReworkFlags({ shop, skuMap: new Map([['ORDINARY', { rework: 'Yes' }]]) });
  assert.equal(f.progress(id).manualReworkCompletionAllowed, true);
  f.store.syncFdmReworkFlags({ shop, skuMap: new Map([['ORDINARY', { rework: 'No' }]]) });
  assert.equal(f.progress(id).manualReworkCompletionAllowed, false, 'latest sheet flag is authoritative for manual completion too');
  const untouched = f.card('ALL-REWORK', 1, { isRework: true });
  assert.equal(f.progress(untouched).manualReworkCompletionAllowed, false, 'all-manual unallocated cards retain their normal queue workflow');
});

test('manual rework credits and Complete stage are committed atomically', t => {
  const f = fixture(t); f.printer(); f.recipe();
  const id = f.card('A', 2, { childItems: [{ sku: 'REWORK', quantity: 3, isRework: true }] });
  f.report('idle'); f.clear(); f.complete(f.claim()); f.clear();
  f.db.exec("CREATE TRIGGER reject_manual_completion BEFORE UPDATE ON print_queue_items WHEN NEW.stageKey='complete' BEGIN SELECT RAISE(ABORT,'completion interrupted'); END;");
  assert.throws(() => f.store.completeFdmManualRework({ shop, id, userId: 'Operator' }), /completion interrupted/);
  assert.equal(f.progress(id).good, 2); assert.equal(f.progress(id).manualReworkCompletionAllowed, true);
  assert.equal(f.row(id).stageKey, 'needs_printed');
  assert.equal(f.db.prepare('SELECT COUNT(*) AS n FROM fdm_manual_rework_completions').get().n, 0);
});
