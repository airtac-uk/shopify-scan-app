const test = require('node:test');
const assert = require('node:assert/strict');
const Database = require('better-sqlite3');
const { createFdmDispatchStore } = require('../fdmDispatchStore');

const shop = 'fdm-shop';
function inspectedForSend(f, id = 'recipe-a') {
  const recipe = f.dashboard().recipes.find(entry => entry.id === id);
  return f.store.saveFdmRecipeInspection({ shop, recipeId: id, recipeRevision: recipe.revision,
    sourceFileUrl: recipe.sourceFileUrl, plateIndex: recipe.plateIndex, sourceSha256: 'a'.repeat(64),
    filamentDefinitions: [{ filamentIndex: 1, material: 'PLA', colourHex: '#FF0000', used: true }] });
}
function preparedInspection(f, id = 'recipe-a', extra = {}) {
  const recipe = f.dashboard().recipes.find(entry => entry.id === id);
  return f.store.saveFdmRecipeInspection({ shop, recipeId: id, recipeRevision: recipe.revision,
    sourceFileUrl: recipe.sourceFileUrl, plateIndex: recipe.plateIndex, sourceSha256: 'b'.repeat(64), hasGcode: true,
    preparedFile: { sourceFileUrl: 'https://drive.google.com/file/d/prepared-file-123/view',
      sourceFileName: 'A-X1Cx2.gcode.3mf', quantityPerPlate: recipe.quantityPerPlate, plateIndex: recipe.plateIndex },
    filamentDefinitions: [{ filamentIndex: 1, material: 'PLA', colourHex: '#000000', used: true }], ...extra });
}
function sendNext(f, extra = {}, printerId = 'p1') {
  return f.store.requestFdmSendNext({ shop, printerId, expectedCycle: f.getPrinter(printerId).cycleId,
    idempotencyKey: `send-${f.options.createId()}`, userId: 'Operator', ...extra });
}
function uploaded(f, command, extra = {}) {
  return f.store.markFdmCommand({ shop, id: command.id, workerId: command.workerId, status: 'uploaded', jobKey: command.runId,
    fileName: `airtac-A--${command.runId}.gcode.3mf`, ...extra });
}
function uploadStatus(f, state = 'idle', extra = {}, printerId = 'p1') {
  return f.report(state, { dispatchEnabled: false, uploadEnabled: true, material: undefined, nozzleMm: undefined,
    colourHex: undefined, filamentFeeds: undefined, ...extra }, printerId);
}

function automaticFixture(t, { definitions, feeds, quantity = 4, model = 'X1C', recipeOptions = {} } = {}) {
  const f = fixture(t); f.bridge(); f.printer('p1', { model });
  const recipe = f.recipe('recipe-a', { compatibleModels: [model], ...recipeOptions }); const id = f.card('A', quantity);
  f.store.saveFdmRecipeInspection({ shop, recipeId: recipe.id, recipeRevision: recipe.revision,
    sourceFileUrl: recipe.sourceFileUrl, plateIndex: recipe.plateIndex, sourceSha256: 'a'.repeat(64),
    filamentDefinitions: definitions || [{ filamentIndex: 1, material: 'PLA', colourHex: '#000000', used: true },
      { filamentIndex: 2, material: 'PLA', colourHex: '#800080', used: false },
      { filamentIndex: 3, material: 'PLA', colourHex: '#00AE42', used: false }] });
  const reportAuto = (extra = {}) => f.report('idle', { dispatchEnabled: true, uploadEnabled: true,
    filamentFeeds: feeds || [{ amsId: 0, slotId: 3, material: 'PLA', colourHex: '#000000', verified: true,
      observedAt: f.options.now().toISOString() }], ...extra });
  reportAuto();
  return { ...f, id, reportAuto };
}

function stoppedFailureFixture(t, { quantity = 4, sources, definitions, feeds, model, recipeOptions, filamentRouting } = {}) {
  const f = automaticFixture(t, { quantity, definitions, feeds, model, recipeOptions });
  if (sources) f.setSources(f.id, sources);
  const variant = f.store.getFdmNextJobReview({ shop, printerId: 'p1' }).target?.variantChoices[0];
  const sent = sendNext(f, { startAutomatically: true, ...(variant ? { variantKey: variant.key } : {}),
    ...(filamentRouting ? { filamentRouting } : {}) });
  const command = f.claim();
  f.complete(command);
  f.reportAuto({ state: 'finished', jobKey: sent.run.jobKey });
  const request = extra => ({ shop, printerId: 'p1', runId: sent.run.id,
    expectedCycle: f.getPrinter().cycleId, idempotencyKey: 'failure-request', userId: 'Operator',
    action: 'requeue', goodQuantity: 0, bedClear: true, ...extra });
  return { ...f, sent, command, failureRequest: request };
}

function beforeStartFailureFixture(t) {
  const f = automaticFixture(t, { quantity: 1, recipeOptions: { quantityPerPlate: 1 } });
  const old = sendNext(f, { startAutomatically: true }), oldCommand = f.claim(); f.complete(oldCommand);
  f.reportAuto({ state: 'finished', jobKey: old.run.jobKey });
  f.recipe('recipe-b', { sku: 'B', quantityPerPlate: 2 }); const nextCard = f.card('B', 2);
  preparedInspection(f, 'recipe-b');
  const sent = sendNext(f, { startAutomatically: true }), command = f.claim();
  f.mark(command, 'failed', { error: 'This printer is controlled by Development. Clear its existing run before starting another.' });
  f.reportAuto({ state: 'finished', jobKey: old.run.jobKey });
  const failureRequest = extra => ({ shop, printerId: 'p1', runId: sent.run.id,
    expectedCycle: f.getPrinter().cycleId, idempotencyKey: 'before-start-recovery', userId: 'Operator',
    action: 'requeue', goodQuantity: 0, bedClear: true, ...extra });
  return { ...f, old, oldCommand, nextCard, sent, command, failureRequest };
}

function surplusVariantFixture(t) {
  const f = automaticFixture(t, { quantity: 6, recipeOptions: { quantityPerPlate: 4, allowOverstock: true } });
  f.setSources(f.id, [{ orderId: 'surplus-order', variants: [
    { variantId: 'black', variantTitle: 'Black', quantity: 3, context: 'part' },
    { variantId: 'red', variantTitle: 'Red', quantity: 3, context: 'part' },
  ] }]);
  const preview = f.store.getFdmNextJobReview({ shop, printerId: 'p1' });
  const black = preview.target.variantChoices.find(variant => variant.variantId === 'black');
  const sent = sendNext(f, { startAutomatically: true, recipeId: 'recipe-a', variantKey: black.key });
  const command = f.claim();
  const failureRequest = extra => ({ shop, printerId: 'p1', runId: sent.run.id,
    expectedCycle: f.getPrinter().cycleId, idempotencyKey: 'surplus-failure', userId: 'Operator',
    action: 'requeue', goodQuantity: 0, bedClear: true, ...extra });
  return { ...f, sent, command, black, failureRequest };
}

test('an approved four-part plate reserves only three units of the selected variant and puts its extra into separate stock once', t => {
  const f = surplusVariantFixture(t);
  assert.equal(f.sent.run.recipe.quantityPerPlate, 4); assert.equal(f.sent.run.recipe.approvedSurplusQuantity, 1);
  assert.equal(f.sent.run.recipe.selectedVariant.variantId, 'black');
  assert.deepEqual(f.sent.run.allocations.map(part => [part.queueItemId, part.componentKey, part.quantity]), [[f.id, 'root', 3]]);
  let variants = f.store.getFdmNextJobReview({ shop, printerId: 'p1' }).target.variantChoices;
  assert.equal(variants.find(part => part.variantId === 'black').reserved, 3);
  assert.equal(variants.find(part => part.variantId === 'red').reserved, 0);
  assert.equal(variants.find(part => part.variantId === 'red').remaining, 3);
  f.complete(f.command); f.reportAuto({ state: 'finished', jobKey: f.sent.run.jobKey });
  const cleared = f.clear({ clearOnly: true, bedClear: true });
  const run = f.dashboard().runs.find(run => run.id === f.sent.run.id), stock = f.row(run.surplusQueueItemId);
  assert.equal(run.goodQuantity, 4); assert.equal(run.surplusQuantity, 1);
  assert.equal(run.allocations[0].goodQuantity, 3); assert.equal(f.progress(f.id).good, 3);
  assert.equal(stock.quantity, 1); assert.equal(stock.sku, 'A'); assert.equal(stock.stageKey, 'complete');
  assert.match(stock.title, /Black/i); assert.match(stock.notes, /Black/i); assert.match(stock.notes, /#000000/i);
  assert.match(stock.notes, new RegExp(f.sent.run.id));
  assert.equal(f.progress(stock.id).good, 1); assert.equal(f.progress(stock.id).remaining, 0); assert.equal(f.progress(stock.id).complete, true);
  variants = f.store.getFdmNextJobReview({ shop, printerId: 'p1' }).target.variantChoices;
  assert.equal(variants.find(part => part.variantId === 'black').good, 3);
  assert.equal(variants.find(part => part.variantId === 'red').good, 0);
  f.clear({ clearOnly: true, bedClear: true, expectedCycle: cleared.cycleId });
  f.mark(f.command, 'running');
  assert.equal(f.db.prepare('SELECT COUNT(*) n FROM print_queue_items').get().n, 2, 'replayed clearance and late telemetry cannot create duplicate stock');
  const newRequest = f.card('A', 3); f.setSources(newRequest, [{ orderId: 'another-order', variants: [
    { variantId: 'black', variantTitle: 'Black', quantity: 3, context: 'part' },
  ] }]);
  assert.equal(f.progress(newRequest).good, 0); assert.equal(f.progress(newRequest).remaining, 3,
    'the completed overstock card never credits a future order automatically');
});

test('legacy reviewed printing keeps physical plate size separate from its capped selected-variant allocation', t => {
  const f = fixture(t); f.printer(); f.recipe('recipe-a', { quantityPerPlate: 4, allowOverstock: true });
  const id = f.card('A', 6);
  f.setSources(id, [{ orderId: 'legacy-surplus-order', variants: [
    { variantId: 'black', variantTitle: 'Black', quantity: 3, context: 'part' },
    { variantId: 'red', variantTitle: 'Red', quantity: 3, context: 'part' },
  ] }]);
  f.report('idle');
  const black = f.store.getFdmNextJobReview({ shop, printerId: 'p1' }).target.variantChoices.find(variant => variant.variantId === 'black');
  const reviewed = f.review({ variantKey: black.key });
  assert.equal(reviewed.quantity, 4); assert.equal(reviewed.allocationQuantity, 3);
  const queued = f.clear({ reviewId: reviewed.id, bedClear: true });
  assert.equal(queued.run.recipe.quantityPerPlate, 4); assert.equal(queued.run.recipe.approvedSurplusQuantity, 1);
  assert.equal(queued.run.recipe.selectedVariant.key, black.key); assert.equal(queued.run.allocations[0].quantity, 3);
  const variants = f.store.getFdmNextJobReview({ shop, printerId: 'p1' }).target.variantChoices;
  assert.equal(variants.find(variant => variant.variantId === 'black').reserved, 3);
  assert.equal(variants.find(variant => variant.variantId === 'red').reserved, 0);
});

test('repeated smaller plates allocate their full targets until the final approved plate needs only one extra stock part', t => {
  const f = automaticFixture(t, { quantity: 5, recipeOptions: { quantityPerPlate: 2, allowOverstock: true } });
  const planned = [];
  for (const quantity of [2, 2, 1]) {
    const sent = sendNext(f, { startAutomatically: true }), command = f.claim(); planned.push(sent.run);
    assert.equal(sent.run.recipe.quantityPerPlate, 2); assert.equal(sent.run.allocations[0].quantity, quantity);
    assert.equal(sent.run.recipe.approvedSurplusQuantity || 0, 2 - quantity);
    f.complete(command); f.reportAuto({ state: 'finished', jobKey: sent.run.jobKey });
  }
  f.clear({ clearOnly: true, bedClear: true });
  assert.equal(f.progress(f.id).good, 5); assert.equal(f.progress(f.id).reserved, 0);
  const stocks = f.db.prepare('SELECT * FROM print_queue_items WHERE id != ?').all(f.id);
  assert.equal(stocks.length, 1); assert.equal(stocks[0].quantity, 1); assert.equal(stocks[0].stageKey, 'complete');
  assert.equal(f.db.prepare('SELECT COUNT(*) n FROM fdm_commands').get().n, 3);
  assert.deepEqual(f.dashboard().runs.filter(run => planned.some(part => part.id === run.id)).map(run => run.surplusQuantity).sort(), [0, 0, 1]);
});

test('zero-output failure requeues only the selected three variant units and a retry preserves the already approved surplus once', t => {
  for (const action of ['requeue', 'retry']) {
    const f = surplusVariantFixture(t); f.mark(f.command, 'failed'); f.reportAuto();
    const request = f.failureRequest({ action }), result = f.store.reportFdmRunFailure(request);
    assert.equal(result.failedRun.goodQuantity, 0); assert.equal(result.failedRun.surplusQuantity, 0);
    assert.equal(f.progress(f.id).good, 0); assert.equal(f.db.prepare('SELECT COUNT(*) n FROM print_queue_items').get().n, 1);
    if (action === 'requeue') {
      assert.equal(result.run, null); assert.equal(result.command, null);
      assert.equal(f.progress(f.id).reserved, 0); assert.equal(f.progress(f.id).remaining, 6);
      assert.equal(f.db.prepare('SELECT COUNT(*) n FROM fdm_commands').get().n, 1);
    } else {
      assert.equal(result.run.recipe.quantityPerPlate, 4); assert.equal(result.run.recipe.approvedSurplusQuantity, 1);
      assert.equal(result.run.recipe.selectedVariant.key, f.black.key); assert.equal(result.run.allocations[0].quantity, 3);
      assert.deepEqual(result.run.recipe.filamentRouting, f.sent.run.recipe.filamentRouting);
      assert.equal(f.progress(f.id).reserved, 3);
      assert.equal(f.store.reportFdmRunFailure(request).run.id, result.run.id);
      assert.equal(f.db.prepare('SELECT COUNT(*) n FROM fdm_commands').get().n, 2);
      const next = f.claim(); f.complete(next); f.reportAuto({ state: 'finished', jobKey: result.run.jobKey });
      f.clear({ clearOnly: true, bedClear: true });
      assert.equal(f.progress(f.id).good, 3);
      const stock = f.db.prepare('SELECT * FROM print_queue_items WHERE id != ?').get(f.id);
      assert.equal(stock.quantity, 1); assert.match(stock.title, /Black/i);
    }
    const variants = f.store.getFdmNextJobReview({ shop, printerId: 'p1' }).target.variantChoices;
    assert.equal(variants.find(part => part.variantId === 'red').good, 0);
    assert.equal(variants.find(part => part.variantId === 'red').reserved, 0);
  }
});

test('partial retry requires fresh approval when its stock quantity exceeds the original surplus allowance', t => {
  const f = surplusVariantFixture(t); f.complete(f.command); f.reportAuto({ state: 'finished', jobKey: f.sent.run.jobKey });
  const request = f.failureRequest({ action: 'retry', goodQuantity: 1 });
  assert.throws(() => f.store.reportFdmRunFailure(request), { code: 'FDM_RETRY_SURPLUS_REQUIRED' });
  assert.equal(f.progress(f.id).good, 0); assert.equal(f.progress(f.id).reserved, 3, 'rejected approval rolls back credits and reservation changes');
  const result = f.store.reportFdmRunFailure({ ...request, allowSurplus: true });
  assert.equal(result.failedRun.goodQuantity, 1); assert.equal(result.failedRun.surplusQuantity, 0);
  assert.equal(result.run.recipe.quantityPerPlate, 4); assert.equal(result.run.allocations[0].quantity, 2);
  assert.equal(result.run.recipe.approvedSurplusQuantity, 2); assert.equal(result.run.recipe.selectedVariant.key, f.black.key);
  const next = f.claim(); f.complete(next); f.reportAuto({ state: 'finished', jobKey: result.run.jobKey });
  f.clear({ clearOnly: true, bedClear: true });
  assert.equal(f.progress(f.id).good, 3);
  const stock = f.db.prepare('SELECT * FROM print_queue_items WHERE id != ?').get(f.id);
  assert.equal(stock.quantity, 2); assert.equal(f.progress(stock.id).good, 2);
  const variants = f.store.getFdmNextJobReview({ shop, printerId: 'p1' }).target.variantChoices;
  assert.equal(variants.find(part => part.variantId === 'red').good, 0);
});

test('oversized compact plates remain unavailable without catalogue permission and never overprint custom uploads', t => {
  const f = automaticFixture(t, { quantity: 3, recipeOptions: { quantityPerPlate: 4, allowOverstock: false } });
  let preview = f.store.getFdmNextJobReview({ shop, printerId: 'p1' });
  assert.equal(preview.startNext.recipes.length, 0); assert.equal(preview.sendNext.recipes.length, 0);
  assert.throws(() => sendNext(f, { startAutomatically: true }));
  assert.equal(f.db.prepare('SELECT COUNT(*) n FROM fdm_commands').get().n, 0);
  const custom = f.card(null, 3, { sourceType: 'custom', title: 'Prototype' });
  assert.throws(() => f.recipe('custom-recipe', { sku: null, queueItemId: custom, quantityPerPlate: 4, allowOverstock: true }), { code: 'FDM_INVALID', status: 400 });
  f.recipe('custom-recipe', { sku: null, queueItemId: custom, quantityPerPlate: 4, allowOverstock: false });
  const stored = f.db.prepare('SELECT recipeJson FROM fdm_recipes WHERE shop=? AND id=?').get(shop, 'custom-recipe');
  f.db.prepare('UPDATE fdm_recipes SET recipeJson=? WHERE shop=? AND id=?')
    .run(JSON.stringify({ ...JSON.parse(stored.recipeJson), allowOverstock: true }), shop, 'custom-recipe');
  preview = f.store.getFdmNextJobReview({ shop, printerId: 'p1' });
  assert.equal(preview.target.queueItemId, custom); assert.equal(preview.startNext.recipes.length, 0);
  assert.throws(() => sendNext(f, { startAutomatically: true, recipeId: 'custom-recipe' }));
  assert.equal(f.db.prepare('SELECT COUNT(*) n FROM fdm_commands').get().n, 0);
});

test('a proven pre-start failure can return its two unprinted parts without recounting the previous finished plate', t => {
  const f = beforeStartFailureFixture(t);
  const oldBefore = f.db.prepare('SELECT * FROM fdm_runs WHERE shop=? AND id=?').get(shop, f.old.run.id);
  const oldAllocation = f.db.prepare('SELECT * FROM fdm_run_allocations WHERE shop=? AND runId=?').get(shop, f.old.run.id);
  assert.equal(oldBefore.state, 'cleared'); assert.equal(oldBefore.goodQuantity, 1);
  assert.equal(f.getPrinter().failureBeforeStart, true); assert.equal(f.getPrinter().canReportFailure, true);
  assert.equal(f.progress(f.nextCard).reserved, 2);
  const result = f.store.reportFdmRunFailure(f.failureRequest());
  assert.equal(result.run, null); assert.equal(result.command, null); assert.equal(result.failedRun.goodQuantity, 0);
  assert.equal(result.failedRun.failureAction, 'requeue'); assert.equal(result.failedRun.state, 'cleared');
  assert.deepEqual(f.db.prepare('SELECT * FROM fdm_runs WHERE shop=? AND id=?').get(shop, f.old.run.id), oldBefore);
  assert.deepEqual(f.db.prepare('SELECT * FROM fdm_run_allocations WHERE shop=? AND runId=?').get(shop, f.old.run.id), oldAllocation);
  assert.equal(f.progress(f.id).good, 1); assert.equal(f.progress(f.id).remaining, 0);
  assert.equal(f.progress(f.nextCard).good, 0); assert.equal(f.progress(f.nextCard).reserved, 0);
  assert.equal(f.progress(f.nextCard).remaining, 2); assert.equal(f.row(f.nextCard).stageKey, 'needs_printed');
  assert.equal(f.db.prepare('SELECT COUNT(*) n FROM fdm_commands').get().n, 2, 'requeue creates no command');
  assert.equal(f.getPrinter().failureBeforeStart, undefined);
});

test('an explicit pre-start retry queues exactly the same two parts once and preserves the old printed credit', t => {
  const f = beforeStartFailureFixture(t), request = f.failureRequest({ action: 'retry' });
  const result = f.store.reportFdmRunFailure(request);
  assert.notEqual(result.command.id, f.command.id); assert.notEqual(result.run.id, f.sent.run.id);
  assert.equal(result.run.retryOfRunId, f.sent.run.id); assert.equal(result.run.recipeId, f.sent.run.recipeId);
  assert.equal(result.run.recipe.quantityPerPlate, 2); assert.equal(result.command.status, 'pending');
  assert.deepEqual(result.run.allocations.map(part => [part.queueItemId, part.quantity, part.goodQuantity]), [[f.nextCard, 2, 0]]);
  assert.deepEqual(result.run.recipe.filamentSlots, f.sent.run.recipe.filamentSlots);
  assert.equal(f.progress(f.id).good, 1); assert.equal(f.progress(f.nextCard).reserved, 2);
  assert.equal(f.store.reportFdmRunFailure(request).replayed, true);
  assert.equal(f.db.prepare('SELECT COUNT(*) n FROM fdm_commands').get().n, 3, 'an explicit retry creates one new command');
  assert.equal(f.db.prepare('SELECT status FROM fdm_commands WHERE id=?').get(f.command.id).status, 'failed');
});

test('pre-start recovery cannot claim positive output from the already-cleared physical job', t => {
  for (const action of ['requeue', 'retry']) {
    const f = beforeStartFailureFixture(t);
    assert.throws(() => f.store.reportFdmRunFailure(f.failureRequest({ action, goodQuantity: 1 })), { code: 'FDM_GOOD_QUANTITY_REQUIRED', status: 400 });
    assert.equal(f.getPrinter().activeRun.id, f.sent.run.id); assert.equal(f.getPrinter().activeRun.state, 'failed');
    assert.equal(f.progress(f.id).good, 1); assert.equal(f.progress(f.nextCard).good, 0); assert.equal(f.progress(f.nextCard).reserved, 2);
    assert.equal(f.db.prepare('SELECT COUNT(*) n FROM fdm_failure_requests').get().n, 0);
    assert.equal(f.db.prepare('SELECT COUNT(*) n FROM fdm_commands').get().n, 2);
  }
});

test('old stopped telemetry cannot recover a different, uncertain, started or unproven failed request', t => {
  const cases = {
    'stale telemetry': f => f.advance(121000),
    'different physical job': f => f.reportAuto({ state: 'finished', jobKey: 'unrelated-job' }),
    'busy physical printer': f => f.reportAuto({ state: 'printing', jobKey: f.old.run.jobKey }),
    'foreign controller': f => f.reportAuto({ state: 'finished', jobKey: f.old.run.jobKey, controllerAvailable: false, controllerOwner: 'Production' }),
    'no cleared prior job': f => f.db.prepare('UPDATE fdm_runs SET jobKey=? WHERE shop=? AND id=?').run('not-the-physical-job', shop, f.old.run.id),
    'prior run not cleared': f => { f.db.exec('DROP INDEX fdm_one_active_printer'); f.db.prepare("UPDATE fdm_runs SET state='finished' WHERE shop=? AND id=?").run(shop, f.old.run.id); },
    'prior clearance is later': f => f.db.prepare('UPDATE fdm_runs SET clearedAt=? WHERE shop=? AND id=?').run('2099-01-01T00:00:00Z', shop, f.old.run.id),
    'prior clearance missing': f => f.db.prepare('UPDATE fdm_runs SET clearedAt=NULL WHERE shop=? AND id=?').run(shop, f.old.run.id),
    'prior run belongs to another printer': f => f.db.prepare('UPDATE fdm_runs SET printerId=? WHERE shop=? AND id=?').run('another-printer', shop, f.old.run.id),
    'prior run belongs to another shop': f => f.db.prepare('UPDATE fdm_runs SET shop=? WHERE shop=? AND id=?').run('another-shop', shop, f.old.run.id),
    'no claimed worker proof': f => f.db.prepare('UPDATE fdm_commands SET workerId=NULL WHERE shop=? AND id=?').run(shop, f.command.id),
    'no claim time proof': f => f.db.prepare('UPDATE fdm_commands SET claimedAt=NULL WHERE shop=? AND id=?').run(shop, f.command.id),
    'worker command not failed': f => f.db.prepare("UPDATE fdm_commands SET status='unknown' WHERE shop=? AND id=?").run(shop, f.command.id),
    'run started': f => f.db.prepare('UPDATE fdm_runs SET startedAt=? WHERE shop=? AND id=?').run(f.options.now().toISOString(), shop, f.sent.run.id),
    'file uploaded': f => f.db.prepare('UPDATE fdm_runs SET uploadedAt=? WHERE shop=? AND id=?').run(f.options.now().toISOString(), shop, f.sent.run.id),
    'start confirmation began': f => f.db.prepare('UPDATE fdm_runs SET confirmationStartedAt=? WHERE shop=? AND id=?').run(f.options.now().toISOString(), shop, f.sent.run.id),
    'start confirmation deadline exists': f => f.db.prepare('UPDATE fdm_runs SET confirmationDeadlineAt=? WHERE shop=? AND id=?').run(f.options.now().toISOString(), shop, f.sent.run.id),
    'run uncertain': f => f.db.prepare("UPDATE fdm_runs SET state='unknown' WHERE shop=? AND id=?").run(shop, f.sent.run.id),
    'run sent': f => f.db.prepare("UPDATE fdm_runs SET state='sent' WHERE shop=? AND id=?").run(shop, f.sent.run.id),
  };
  for (const [name, alter] of Object.entries(cases)) {
    const f = beforeStartFailureFixture(t); alter(f);
    const previousGood = f.progress(f.id).good;
    assert.notEqual(f.getPrinter().failureBeforeStart, true, name);
    assert.throws(() => f.store.reportFdmRunFailure(f.failureRequest()), { code: 'FDM_FAILURE_BLOCKED' }, name);
    assert.equal(f.db.prepare('SELECT COUNT(*) n FROM fdm_failure_requests').get().n, 0, name);
    assert.equal(f.db.prepare('SELECT COUNT(*) n FROM fdm_commands').get().n, 2, name);
    assert.equal(f.progress(f.id).good, previousGood, name);
  }
});

test('operator failure returns only missing output to the existing queue and preserves failed history', t => {
  const f = stoppedFailureFixture(t), cycle = f.getPrinter().cycleId;
  assert.equal(f.getPrinter().canReportFailure, true);
  const request = f.failureRequest({ goodQuantity: 1, reason: 'Layer separation' });
  const result = f.store.reportFdmRunFailure(request);
  assert.equal(result.run, null); assert.equal(result.command, null);
  assert.equal(result.failedRun.state, 'cleared'); assert.equal(result.failedRun.failureAction, 'requeue');
  assert.equal(result.failedRun.failedBy, 'Operator'); assert.ok(result.failedRun.failedAt);
  assert.equal(result.failedRun.failureReason, 'Layer separation'); assert.equal(result.failedRun.goodQuantity, 1);
  assert.equal(f.progress(f.id).good, 1); assert.equal(f.progress(f.id).reserved, 0); assert.equal(f.progress(f.id).remaining, 3);
  assert.equal(f.row(f.id).stageKey, 'needs_printed');
  assert.equal(f.db.prepare('SELECT COUNT(*) AS n FROM print_queue_items').get().n, 1, 'reuse the request rather than duplicate its parts');
  assert.equal(f.db.prepare('SELECT COUNT(*) AS n FROM fdm_commands').get().n, 1, 'return-to-queue never starts a job');
  assert.equal(f.db.prepare('SELECT status FROM fdm_commands WHERE id=?').get(f.command.id).status, 'failed');
  assert.notEqual(f.getPrinter().cycleId, cycle); assert.equal(f.getPrinter().activeRun, null);
  assert.equal(f.getPrinter().canReportFailure, false);
  f.mark(f.command, 'running');
  assert.equal(f.dashboard().runs[0].state, 'cleared', 'late bridge results cannot resurrect the failed job');
});

test('failure receipts survive retries and process reconstruction without crediting or printing twice', t => {
  const f = stoppedFailureFixture(t), request = f.failureRequest({ goodQuantity: 1 });
  const first = f.store.reportFdmRunFailure(request);
  const rebuilt = createFdmDispatchStore(f.db, f.options);
  const replay = rebuilt.reportFdmRunFailure({ ...request, userId: 'Second operator' });
  assert.equal(replay.replayed, true); assert.equal(replay.requestId, first.requestId);
  assert.equal(rebuilt.getFdmFailureReceipt(request).requestId, first.requestId);
  assert.equal(f.progress(f.id).good, 1);
  assert.equal(rebuilt.reportFdmRunFailure({ ...request, idempotencyKey: 'another-browser-key' }).replayed, true);
  for (const changed of [{ goodQuantity: 0 }, { action: 'retry' }, { reason: 'Changed reason' }, { allowSurplus: true },
    { expectedCycle: 'different-cycle' }, { printerId: 'different-printer' }, { runId: 'different-run' }]) {
    assert.throws(() => rebuilt.getFdmFailureReceipt({ ...request, ...changed }), { code: 'FDM_FAILURE_CONFLICT' });
  }
  assert.equal(f.db.prepare('SELECT COUNT(*) AS n FROM fdm_failure_requests').get().n, 1);
  assert.equal(f.db.prepare('SELECT COUNT(*) AS n FROM fdm_runs').get().n, 1);
});

test('same-machine retry creates a new exact job despite a higher priority request arriving', t => {
  const f = stoppedFailureFixture(t, { sources: [{ type: 'unpicked' }] });
  f.recipe('recipe-b', { sku: 'B' }); const other = f.card('B', 2); f.setSources(other, [{ type: 'awaiting' }]);
  assert.equal(f.store.getFdmNextJobReview({ shop, printerId: 'p1' }).target.queueItemId, other);
  const request = f.failureRequest({ action: 'retry' });
  const result = f.store.reportFdmRunFailure(request);
  assert.notEqual(result.run.id, f.sent.run.id); assert.notEqual(result.command.id, f.command.id);
  assert.equal(result.run.printerId, 'p1'); assert.equal(result.run.recipeId, f.sent.run.recipeId);
  assert.equal(result.run.retryOfRunId, f.sent.run.id); assert.equal(result.failedRun.failureAction, 'retry');
  assert.equal(result.run.state, 'queued'); assert.equal(result.command.status, 'pending');
  assert.equal(result.run.recipe.sourceSha256, f.sent.run.recipe.sourceSha256);
  assert.deepEqual(result.run.allocations.map(entry => [entry.queueItemId, entry.componentKey, entry.quantity]), [[f.id, 'root', 2]]);
  assert.deepEqual(result.run.recipe.filamentSlots, f.sent.run.recipe.filamentSlots);
  assert.equal(f.progress(f.id).reserved, 2); assert.equal(f.progress(other).reserved, 0);
  const replay = f.store.reportFdmRunFailure(request);
  assert.equal(replay.replayed, true); assert.equal(replay.run.id, result.run.id);
  assert.equal(f.db.prepare('SELECT COUNT(*) AS n FROM fdm_commands').get().n, 2);
  const next = f.claim(); assert.equal(next.runId, result.run.id);
  assert.equal(f.store.validateFdmCommandForStart({ shop, bridgeId: 'bridge-1', id: next.id, workerId: 'worker-1' }).canStart, true);
});

test('retry preserves the same ordered colour rather than consuming a different variant', t => {
  const f = stoppedFailureFixture(t, { sources: [{ variants: [
    { variantId: 'black', variantTitle: 'Black', quantity: 2, context: 'part' },
    { variantId: 'red', variantTitle: 'Red', quantity: 2, context: 'part' },
  ] }] });
  const result = f.store.reportFdmRunFailure(f.failureRequest({ action: 'retry' }));
  assert.equal(result.run.recipe.selectedVariant.key, f.sent.run.recipe.selectedVariant.key);
  assert.equal(result.run.recipe.selectedVariant.variantId, 'black');
  assert.equal(result.run.recipe.colourHex, '#000000');
  const variants = f.store.getFdmNextJobReview({ shop, printerId: 'p1' }).target.variantChoices;
  assert.equal(variants.find(entry => entry.variantId === 'black').reserved, 2);
  assert.equal(variants.find(entry => entry.variantId === 'red').reserved, 0);
});

test('partial recovery requires explicit approval to retry a full plate and records future surplus separately', t => {
  const f = stoppedFailureFixture(t, { quantity: 2 });
  const request = f.failureRequest({ action: 'retry', goodQuantity: 1 });
  assert.throws(() => f.store.reportFdmRunFailure(request), { code: 'FDM_RETRY_SURPLUS_REQUIRED' });
  assert.equal(f.progress(f.id).good, 0); assert.equal(f.progress(f.id).reserved, 2);
  assert.equal(f.getPrinter().activeRun.state, 'finished');
  assert.equal(f.db.prepare('SELECT COUNT(*) AS n FROM fdm_failure_requests').get().n, 0);
  const result = f.store.reportFdmRunFailure({ ...request, allowSurplus: true });
  assert.equal(result.failedRun.goodQuantity, 1); assert.equal(result.run.recipe.quantityPerPlate, 2);
  assert.equal(result.run.recipe.retrySurplusApproved, true);
  assert.equal(result.run.allocations[0].quantity, 1);
  const next = f.claim(); f.complete(next);
  f.reportAuto({ state: 'finished', jobKey: result.run.jobKey });
  f.clear({ clearOnly: true, bedClear: true });
  assert.equal(f.progress(f.id).good, 2);
  const stock = f.db.prepare('SELECT * FROM print_queue_items WHERE id != ?').get(f.id);
  assert.equal(stock.quantity, 1); assert.equal(stock.stageKey, 'complete');
});

test('partial recovery can fill a repeated plate from outstanding units on the same original request without surplus', t => {
  const f = stoppedFailureFixture(t, { quantity: 4 });
  const result = f.store.reportFdmRunFailure(f.failureRequest({ action: 'retry', goodQuantity: 1 }));
  assert.equal(result.run.allocations[0].queueItemId, f.id);
  assert.equal(result.run.allocations[0].quantity, 2);
  assert.equal(result.run.recipe.retrySurplusApproved, undefined);
  assert.equal(f.progress(f.id).good, 1); assert.equal(f.progress(f.id).reserved, 2); assert.equal(f.progress(f.id).remaining, 1);
});

test('H2D multicolour retry retains the checked file colours, physical extruders and exact AMS routes', t => {
  const feeds = [
    { amsId: 0, slotId: 3, material: 'PLA', colourHex: '#000000', verified: true, observedAt: '2026-12-15T12:00:00.001Z' },
    { amsId: 1, slotId: 2, material: 'PLA', colourHex: '#00AE42', verified: true, observedAt: '2026-12-15T12:00:00.001Z' },
  ];
  const f = stoppedFailureFixture(t, { model: 'H2D', recipeOptions: { extruderMapping: [0, 1] },
    definitions: [
      { filamentIndex: 1, material: 'PLA', colourHex: '#000000', used: true, extruder: 0 },
      { filamentIndex: 2, material: 'PLA', colourHex: '#00AE42', used: true, extruder: 1 },
    ], feeds, filamentRouting: [{ filamentIndex: 1, amsId: 0, slotId: 3 }, { filamentIndex: 2, amsId: 1, slotId: 2 }] });
  const result = f.store.reportFdmRunFailure(f.failureRequest({ action: 'retry' }));
  assert.equal(result.run.recipe.mode, 'multi_colour');
  assert.deepEqual(result.run.recipe.extruderMapping, [0, 1]);
  assert.deepEqual(result.run.recipe.filamentRouting, f.sent.run.recipe.filamentRouting);
  assert.deepEqual(result.run.recipe.filamentDefinitions, f.sent.run.recipe.filamentDefinitions);
  assert.equal(result.run.printerId, 'p1');
  const next = f.claim();
  assert.equal(next.runId, result.run.id);
  assert.equal(f.store.validateFdmCommandForStart({ shop, bridgeId: 'bridge-1', id: next.id, workerId: 'worker-1' }).canStart, true);
});

test('failure recovery blocks busy, stale, mismatched and other-app printer states without changing reservations', t => {
  for (const change of [{ state: 'printing' }, { state: 'paused' }, { state: 'offline' },
    { state: 'finished', jobKey: 'some-other-job' }, { controllerAvailable: false, controllerOwner: 'Production' },
    { stale: true }]) {
    const f = stoppedFailureFixture(t);
    if (change.stale) f.advance(100000);
    else f.reportAuto({ state: 'finished', jobKey: f.sent.run.jobKey, ...change });
    assert.equal(f.getPrinter().canReportFailure, false);
    assert.ok(f.getPrinter().failureBlockReason);
    assert.throws(() => f.store.reportFdmRunFailure(f.failureRequest()), { code: 'FDM_FAILURE_BLOCKED' });
    assert.equal(f.progress(f.id).good, 0); assert.equal(f.progress(f.id).reserved, 2);
    assert.equal(f.db.prepare('SELECT COUNT(*) AS n FROM fdm_failure_requests').get().n, 0);
  }
});

test('failure recovery validates explicit outcomes, printer cycles and shop ownership', t => {
  const f = stoppedFailureFixture(t), request = f.failureRequest();
  for (const changes of [{ goodQuantity: undefined }, { goodQuantity: '0' }, { goodQuantity: -1 }, { goodQuantity: 3 },
    { goodQuantity: .5 }, { bedClear: false }, { action: 'different' }, { allowSurplus: 'true' }, { userId: '' }]) {
    assert.throws(() => f.store.reportFdmRunFailure({ ...request, ...changes }));
  }
  assert.throws(() => f.store.reportFdmRunFailure({ ...request, expectedCycle: 'old-cycle' }), { code: 'FDM_STALE_CYCLE' });
  assert.throws(() => f.store.reportFdmRunFailure({ ...request, shop: 'other-shop' }), { code: 'FDM_NOT_FOUND' });
  assert.equal(f.progress(f.id).reserved, 2); assert.equal(f.dashboard().runs.length, 1);
});

test('retry rejects changed recipes, source requests, lookahead demand and filament while queue return remains available', t => {
  const scenarios = [
    f => f.recipe('recipe-a', { title: 'Changed recipe' }),
    f => f.store.saveFdmRecipeInspection({ shop, recipeId: f.sent.run.recipeId, recipeRevision: f.sent.run.recipe.revision,
      sourceFileUrl: f.sent.run.recipe.sourceFileUrl, plateIndex: f.sent.run.recipe.plateIndex, sourceSha256: 'b'.repeat(64),
      filamentDefinitions: [{ filamentIndex: 1, material: 'PLA', colourHex: '#000000', used: true }] }),
    f => f.setSources(f.id, [{ variants: [{ variantId: 'green', variantTitle: 'Green', quantity: 4 }] }]),
    f => f.setAllowance(f.id, { remainingAllowed: 0, committedRequiredQuantity: 0 }),
    f => f.reportAuto({ state: 'finished', jobKey: f.sent.run.jobKey, filamentFeeds: [{ amsId: 0, slotId: 3,
      material: 'PLA', colourHex: '#FF0000', verified: true, observedAt: f.options.now().toISOString() }] }),
    f => f.reportAuto({ state: 'finished', jobKey: f.sent.run.jobKey, dispatchEnabled: false }),
  ];
  for (const change of scenarios) {
    const f = stoppedFailureFixture(t, { sources: [{}] }); change(f);
    assert.throws(() => f.store.reportFdmRunFailure(f.failureRequest({ action: 'retry' })));
    assert.equal(f.progress(f.id).good, 0); assert.equal(f.progress(f.id).reserved, 2);
    assert.equal(f.dashboard().runs.length, 1);
    const returned = f.store.reportFdmRunFailure(f.failureRequest());
    assert.equal(returned.run, null); assert.equal(f.progress(f.id).reserved, 0);
  }
});

test('compact automatic printing defaults the sole fresh black feed without operator checkbox claims or unused-colour questions', t => {
  const f = automaticFixture(t); f.setSources(f.id, [{}]);
  const preview = f.store.getFdmNextJobReview({ shop, printerId: 'p1' });
  assert.equal(preview.startNext.canStart, true);
  const option = preview.startNext.filamentOptions[0];
  assert.equal(option.requiresMapping, false); assert.equal(option.requiredFilaments.length, 1);
  assert.equal(option.usageKnown, true);
  assert.equal(option.requiredFilaments[0].material, 'PLA');
  assert.equal(option.requiredFilaments[0].colourHex, '#000000');
  assert.deepEqual(option.requiredFilaments[0].automaticSlot, { amsId: 0, slotId: 3 });
  assert.equal(option.requestedColourHex, '#000000');
  assert.equal(option.requiredFilaments[0].fileLabel, 'File filament 1');
  assert.deepEqual(option.requiredFilaments[0].suggestedSlot, { amsId: 0, slotId: 3 });
  const sent = sendNext(f, { startAutomatically: true, expectedFingerprint: preview.startNext.fingerprint });
  assert.equal(sent.dispatchMode, 'lan_start'); assert.equal(sent.run.recipe.routingSource, 'reported');
  assert.equal(sent.run.recipe.mode, 'single_colour');
  assert.deepEqual(sent.run.recipe.filamentSlots, Array(3).fill({ amsId: 0, slotId: 3 }));
  assert.deepEqual(sent.run.recipe.filamentDefinitions.map(entry => entry.colourHex), ['#000000', '#800080', '#00AE42']);
  assert.equal(sent.run.recipe.filamentSlotVerified, undefined); assert.equal(sent.run.recipe.singleColourPlateConfirmed, undefined);
  assert.equal(f.db.prepare('SELECT count(*) AS n FROM fdm_next_job_reviews').get().n, 0);
  const command = f.claim(); assert.ok(command);
  assert.equal(f.store.validateFdmCommandForStart({ shop, bridgeId: 'bridge-1', id: command.id, workerId: 'worker-1' }).canStart, true);
  assert.equal(f.progress(f.id).good, 0); assert.equal(f.progress(f.id).reserved, 2);
});

test('Purple after Green on the same SKU requires an explicit new spool choice even with one perfect Purple match', t => {
  const feeds = [
    { amsId: 0, slotId: 0, material: 'PLA', colourHex: '#00AE42', verified: true, observedAt: '2026-12-15T12:00:00.001Z' },
    { amsId: 0, slotId: 2, material: 'PLA', colourHex: '#9030C0', verified: true, observedAt: '2026-12-15T12:00:00.001Z' },
  ];
  const f = automaticFixture(t, { quantity: 4, definitions: [{ filamentIndex: 1, material: 'PLA', colourHex: '#000000', used: true }],
    feeds, recipeOptions: { colour: 'AIRTAC Green', colourHex: '#00AE42' } });
  f.setSources(f.id, [{ orderId: 'colour-switch-order', variants: [
    { variantId: 'green', variantTitle: 'AIRTAC Green', quantity: 2, context: 'part' },
    { variantId: 'purple', variantTitle: 'Purple', quantity: 2, context: 'part' },
  ] }]);
  const first = f.store.getFdmNextJobReview({ shop, printerId: 'p1' });
  const green = first.target.variantChoices.find(variant => variant.variantId === 'green');
  const purple = first.target.variantChoices.find(variant => variant.variantId === 'purple');
  const sent = sendNext(f, { startAutomatically: true, variantKey: green.key,
    filamentRouting: [{ filamentIndex: 1, amsId: 0, slotId: 0 }] });
  const command = f.claim(); f.complete(command); f.reportAuto({ state: 'finished', jobKey: sent.run.jobKey });
  for (let refresh = 0; refresh < 2; refresh++) {
    const current = f.store.getFdmNextJobReview({ shop, printerId: 'p1' });
    const option = current.startNext.filamentOptions.find(option => option.variantKey === purple.key);
    assert.equal(option.mode, 'single_colour'); assert.equal(option.requiresMapping, true);
    assert.equal(option.requestedColour, 'Purple'); assert.equal(option.requestedColourHex, '#9030C0');
    assert.equal(option.requiredFilaments[0].colourHex, '#000000', 'source palette keeps its own Black swatch');
    assert.equal(option.requiredFilaments[0].fileLabel, 'File filament 1');
    assert.equal(option.requiredFilaments[0].automaticSlot, undefined, 'one coloured suggestion never becomes a selected slot');
    assert.deepEqual(option.requiredFilaments[0].suggestedSlot, { amsId: 0, slotId: 2 });
  }
  assert.throws(() => sendNext(f, { startAutomatically: true, variantKey: purple.key }), { code: 'FDM_MAPPING_REQUIRED', status: 400 });
  assert.equal(f.db.prepare('SELECT COUNT(*) n FROM fdm_commands').get().n, 1, 'refresh and omitted routing never start another job');
  const next = sendNext(f, { startAutomatically: true, variantKey: purple.key,
    filamentRouting: [{ filamentIndex: 1, amsId: 0, slotId: 2 }] });
  assert.equal(next.run.recipe.selectedVariant.variantId, 'purple'); assert.equal(next.run.recipe.colourHex, '#9030C0');
  assert.deepEqual(next.run.recipe.filamentRouting.map(row => [row.filamentIndex, row.slotId, row.colourHex]), [[1, 2, '#9030C0']]);
  const old = f.dashboard().runs.find(run => run.id === sent.run.id);
  assert.equal(old.recipe.colourHex, '#00AE42'); assert.equal(old.recipe.filamentRouting[0].slotId, 0,
    'the old Green job keeps its frozen route instead of leaking it into Purple');
});

test('a Black request cannot automatically use the only charcoal spool merely because the colour matcher suggests it', t => {
  const f = automaticFixture(t, { feeds: [{ amsId: 0, slotId: 2, material: 'PLA', colourHex: '#202020', verified: true,
    observedAt: '2026-12-15T12:00:00.001Z' }] });
  const option = f.store.getFdmNextJobReview({ shop, printerId: 'p1' }).startNext.filamentOptions[0];
  assert.equal(option.mode, 'single_colour'); assert.equal(option.requestedColourHex, '#000000');
  assert.equal(option.requiresMapping, true); assert.equal(option.requiredFilaments[0].automaticSlot, undefined);
  assert.deepEqual(option.requiredFilaments[0].suggestedSlot, { amsId: 0, slotId: 2 });
  assert.throws(() => sendNext(f, { startAutomatically: true }), { code: 'FDM_MAPPING_REQUIRED', status: 400 });
  assert.equal(f.db.prepare('SELECT COUNT(*) n FROM fdm_commands').get().n, 0);
});

test('an existing single-part H2S recipe fulfils a five-part order across five explicit plate clearances', t => {
  const f = automaticFixture(t, { quantity: 5, model: 'H2S', recipeOptions: { quantityPerPlate: 1,
    sourceFileName: 'A-H2Sx1.gcode.3mf' } });
  f.setSources(f.id, [{ variants: [{ variantTitle: 'Black', quantity: 5, context: 'part' }] }]);
  const runs = new Set();
  for (let plate = 0; plate < 5; plate++) {
    const preview = f.store.getFdmNextJobReview({ shop, printerId: 'p1' });
    assert.equal(preview.target.remaining, 5 - plate);
    assert.equal(preview.startNext.recipes[0].quantityPerPlate, 1);
    const sent = sendNext(f, { startAutomatically: true, recipeId: 'recipe-a',
      variantKey: preview.startNext.variantChoices[0].key, expectedFingerprint: preview.startNext.fingerprint });
    assert.equal(sent.run.recipe.quantityPerPlate, 1);
    assert.equal(sent.run.recipe.compatibleModels[0], 'H2S');
    assert.equal(sent.run.allocations[0].quantity, 1);
    assert.equal(f.progress(f.id).good, plate);
    assert.equal(f.progress(f.id).reserved, 1);
    runs.add(sent.run.id);
    const command = f.claim(); f.complete(command);
    f.reportAuto({ state: 'finished', jobKey: sent.run.jobKey });
    assert.equal(f.claim(), null, 'the next plate waits for the operator to clear the physical bed');
    assert.equal(f.db.prepare('SELECT count(*) AS n FROM fdm_commands').get().n, plate + 1);
  }
  const cleared = f.clear({ clearOnly: true, bedClear: true });
  assert.equal(cleared.run, null); assert.equal(runs.size, 5);
  assert.equal(f.progress(f.id).good, 5); assert.equal(f.progress(f.id).reserved, 0);
  assert.equal(f.progress(f.id).remaining, 0); assert.equal(f.row(f.id).stageKey, 'complete');
  assert.equal(f.db.prepare('SELECT count(*) AS n FROM print_queue_items').get().n, 1);
  assert.equal(f.db.prepare('SELECT count(*) AS n FROM fdm_recipes').get().n, 1,
    'a smaller prepared recipe is reused instead of creating a five-part recipe');
});

test('ambiguous fresh feeds need one explicit choice and changing a spool invalidates its displayed start fingerprint', t => {
  const feeds = [0, 1].map(slotId => ({ amsId: 0, slotId, material: 'PLA', colourHex: '#000000', verified: true,
    observedAt: '2026-12-15T12:00:00.001Z' }));
  const f = automaticFixture(t, { feeds });
  const preview = f.store.getFdmNextJobReview({ shop, printerId: 'p1' });
  assert.equal(preview.startNext.canStart, true); assert.equal(preview.startNext.filamentOptions[0].requiresMapping, true);
  assert.throws(() => sendNext(f, { startAutomatically: true }), { code: 'FDM_MAPPING_REQUIRED' });
  f.reportAuto({ filamentFeeds: feeds.map(feed => ({ ...feed, colourHex: '#FF0000' })) });
  assert.throws(() => sendNext(f, { startAutomatically: true, expectedFingerprint: preview.startNext.fingerprint,
    filamentRouting: [{ filamentIndex: 1, amsId: 0, slotId: 1 }] }), { code: 'FDM_SEND_STALE' });
  assert.equal(f.dashboard().runs.length, 0);
  f.reportAuto({ filamentFeeds: feeds });
  const selected = sendNext(f, { startAutomatically: true, filamentRouting: [{ filamentIndex: 1, amsId: 0, slotId: 1 }] });
  assert.equal(selected.run.recipe.routingSource, 'operator');
  assert.ok(selected.run.recipe.filamentSlots.every(slot => slot.slotId === 1));
});

test('automatic starts require the local printing flag and fresh usable filament evidence', t => {
  const f = automaticFixture(t);
  f.reportAuto({ dispatchEnabled: false });
  assert.equal(f.store.getFdmNextJobReview({ shop, printerId: 'p1' }).startNext.canStart, false);
  assert.throws(() => sendNext(f, { startAutomatically: true }), { code: 'FDM_PRINTER_UNAVAILABLE' });
  f.reportAuto({ filamentFeeds: [{ amsId: 0, slotId: 3, material: 'PLA', colourHex: '#000000', verified: true,
    observedAt: new Date(f.options.now().getTime() - 31000).toISOString() }] });
  assert.throws(() => sendNext(f, { startAutomatically: true }), { code: 'FDM_MAPPING_REQUIRED' });
  assert.equal(f.dashboard().runs.length, 0);
});

test('multicolour automatic jobs preserve file colours and require only their used filament mappings', t => {
  const f = automaticFixture(t, { definitions: [
    { filamentIndex: 1, material: 'PLA', colourHex: '#000000', used: true },
    { filamentIndex: 2, material: 'PLA', colourHex: '#00AE42', used: true },
    { filamentIndex: 3, material: 'PLA', colourHex: '#800080', used: false },
  ], feeds: [
    { amsId: 0, slotId: 3, material: 'PLA', colourHex: '#000000', verified: true, observedAt: '2026-12-15T12:00:00.001Z' },
    { amsId: 0, slotId: 2, material: 'PLA', colourHex: '#00AE42', verified: true, observedAt: '2026-12-15T12:00:00.001Z' },
  ] });
  const preview = f.store.getFdmNextJobReview({ shop, printerId: 'p1' });
  assert.equal(preview.startNext.filamentOptions[0].requiredFilaments.length, 2);
  assert.equal(preview.startNext.filamentOptions[0].usageKnown, true);
  assert.deepEqual(preview.startNext.filamentOptions[0].requiredFilaments.map(row => row.colourHex), ['#000000', '#00AE42']);
  assert.throws(() => sendNext(f, { startAutomatically: true }), { code: 'FDM_MAPPING_REQUIRED' });
  const result = sendNext(f, { startAutomatically: true, filamentRouting: [
    { filamentIndex: 1, amsId: 0, slotId: 3 }, { filamentIndex: 2, amsId: 0, slotId: 2 },
  ] });
  assert.equal(result.run.recipe.mode, 'multi_colour'); assert.equal(result.run.recipe.routingSource, 'operator');
  assert.deepEqual(result.run.recipe.filamentRouting.map(route => route.slotId), [3, 2, 3]);
  assert.deepEqual(result.run.recipe.filamentDefinitions.map(definition => definition.colourHex), ['#000000', '#00AE42', '#800080']);
});

test('unknown file palette usage stays explicit and exposes colours separately from compatible spool choices', t => {
  const f = automaticFixture(t, { definitions: [
    { filamentIndex: 1, material: 'PLA', colourHex: '#000000', used: null },
    { filamentIndex: 2, material: 'PLA', colourHex: '#F4EE2A', used: null },
  ] });
  const option = f.store.getFdmNextJobReview({ shop, printerId: 'p1' }).startNext.filamentOptions[0];
  assert.equal(option.usageKnown, false);
  assert.equal(option.requiresMapping, true);
  assert.deepEqual(option.requiredFilaments.map(row => [row.material, row.colourHex]),
    [['PLA', '#000000'], ['PLA', '#F4EE2A']]);
  assert.ok(option.requiredFilaments.every(row => row.choices.length === 1 && row.choices[0].colourHex === '#000000'));
  assert.throws(() => sendNext(f, { startAutomatically: true }), { code: 'FDM_MAPPING_REQUIRED' });
  const sent = sendNext(f, { startAutomatically: true, filamentRouting: [
    { filamentIndex: 1, amsId: 0, slotId: 3 }, { filamentIndex: 2, amsId: 0, slotId: 3 },
  ] });
  assert.equal(sent.run.recipe.routingSource, 'operator');
  assert.deepEqual(sent.run.recipe.filamentDefinitions.map(row => row.colourHex), ['#000000', '#F4EE2A']);
  assert.deepEqual(sent.run.recipe.filamentRouting.map(row => row.colourHex), ['#000000', '#000000']);
});

test('an explicitly started existing upload keeps the same command, reservation and file and is idempotent after hours', t => {
  const f = automaticFixture(t); uploadStatus(f); const sent = sendNext(f), command = f.claim(); uploaded(f, command);
  f.advance(3 * 60 * 60 * 1000); f.reportAuto();
  assert.equal(f.claim(), null, 'enabling printing alone never starts an uploaded file');
  const before = f.progress(f.id), preview = f.store.getFdmNextJobReview({ shop, printerId: 'p1' }).startUploaded;
  assert.equal(preview.runId, sent.run.id); assert.equal(preview.canStart, true);
  const request = { shop, printerId: 'p1', runId: sent.run.id, expectedCycle: f.getPrinter().cycleId,
    expectedFingerprint: preview.fingerprint, idempotencyKey: 'start-uploaded-once', userId: 'Operator' };
  const result = f.store.requestFdmStartUploaded(request);
  assert.equal(result.run.id, sent.run.id); assert.equal(result.command.id, command.id);
  assert.equal(result.command.fileName, preview.fileName); assert.equal(result.command.startUploaded, true);
  assert.equal(result.command.recipe.dispatchMode, 'lan_start'); assert.equal(result.command.recipe.startUploaded, true);
  assert.equal(f.progress(f.id).reserved, before.reserved); assert.equal(f.progress(f.id).good, before.good);
  assert.equal(f.db.prepare('SELECT count(*) AS n FROM fdm_commands').get().n, 1);
  f.reportAuto({ dispatchEnabled: false });
  assert.equal(f.store.requestFdmStartUploaded(request).replayed, true);
  assert.equal(f.store.getFdmStartUploadedReceipt(request).replayed, true);
  f.reportAuto(); const claimed = f.claim(); assert.equal(claimed.id, command.id);
  assert.equal(f.store.validateFdmCommandForStart({ shop, bridgeId: 'bridge-1', id: claimed.id, workerId: 'worker-1' }).canStart, true);
});

test('uploaded starts reject changed filament snapshots and unrelated printer activity without queuing anything', t => {
  const f = automaticFixture(t); uploadStatus(f); sendNext(f); const command = f.claim(); uploaded(f, command); f.reportAuto();
  const preview = f.store.getFdmNextJobReview({ shop, printerId: 'p1' }).startUploaded;
  f.reportAuto({ filamentFeeds: [{ amsId: 0, slotId: 3, material: 'PLA', colourHex: '#00AE42', verified: true,
    observedAt: f.options.now().toISOString() }] });
  const request = { shop, printerId: 'p1', runId: command.runId, expectedCycle: f.getPrinter().cycleId,
    expectedFingerprint: preview.fingerprint, idempotencyKey: 'stale-start' };
  assert.throws(() => f.store.requestFdmStartUploaded(request), { code: 'FDM_SEND_STALE' });
  assert.equal(f.getPrinter().activeRun.state, 'awaiting_start');
  assert.equal(f.db.prepare('SELECT count(*) AS n FROM fdm_start_requests').get().n, 0);
});

test('Send Next freezes one inspected file request without requiring LAN-start, bed or filament verification flags', t => {
  const f = fixture(t); f.bridge(); f.printer(); f.recipe(); const id = f.card('A', 2); f.setSources(id, [{}]);
  inspectedForSend(f); uploadStatus(f);
  const preview = f.store.getFdmNextJobReview({ shop, printerId: 'p1' });
  assert.equal(preview.sendNext.canSend, true); assert.equal(f.getPrinter().canClearAndNext, false);
  const sent = sendNext(f, { expectedFingerprint: preview.sendNext.fingerprint });
  assert.equal(sent.dispatchMode, 'printer_screen'); assert.equal(sent.run.dispatchMode, 'printer_screen');
  assert.equal(sent.command.recipe.dispatchMode, 'printer_screen'); assert.equal(sent.run.recipe.sourceSha256, 'a'.repeat(64));
  assert.equal(sent.run.recipe.colourHex, undefined); assert.equal(sent.run.recipe.filamentSlots, undefined);
  assert.equal(f.progress(id).good, 0); assert.equal(f.progress(id).reserved, 2);
  assert.match(sent.message, /Choose the filament and start it on the printer screen/);
  const command = f.claim(); assert.ok(command);
  assert.equal(f.store.validateFdmCommandForStart({ shop, bridgeId: 'bridge-1', id: command.id, workerId: 'worker-1' }).canStart, true);
});

test('an uploaded file remains awaiting manual start for hours without credits, expiration or duplicate requests', t => {
  const f = fixture(t); f.bridge(); f.printer(); f.recipe(); const id = f.card('A', 4); inspectedForSend(f); uploadStatus(f);
  const sent = sendNext(f), command = f.claim();
  const ack = uploaded(f, command); assert.equal(ack.status, 'uploaded');
  const run = f.getPrinter().activeRun;
  assert.equal(run.state, 'awaiting_start'); assert.equal(run.uploadedFileName, `airtac-A--${command.runId}.gcode.3mf`);
  assert.equal(f.progress(id).good, 0); assert.equal(f.progress(id).reserved, 2);
  f.advance(3 * 60 * 60 * 1000); uploadStatus(f);
  assert.equal(uploaded(f, command).status, 'uploaded'); assert.equal(f.getPrinter().activeRun.uploadedAt, run.uploadedAt);
  assert.equal(f.claim(), null);
  assert.equal(f.store.listFdmBridgeCommands({ shop, bridgeId: 'bridge-1', workerId: 'worker-1' })[0].run.state, 'awaiting_start');
  const repeat = f.store.requestFdmSendNext({ shop, printerId: 'p1', expectedCycle: sent.cycleId,
    idempotencyKey: 'another-ipad-click', userId: 'Other operator' });
  assert.equal(repeat.replayed, true); assert.equal(repeat.run.id, sent.run.id); assert.equal(f.dashboard().runs.length, 1);
});

test('only matching manual printer telemetry establishes a started run and late upload acknowledgements cannot regress it', t => {
  const f = fixture(t); f.bridge(); f.printer(); f.recipe(); const id = f.card('A', 2); inspectedForSend(f); uploadStatus(f);
  sendNext(f); const command = f.claim();
  assert.throws(() => f.mark(command, 'sent'), { code: 'FDM_PRINTER_SCREEN_ONLY' });
  assert.throws(() => f.mark(command, 'running'), { code: 'FDM_PRINTER_SCREEN_ONLY' });
  uploadStatus(f, 'printing', { jobKey: command.runId });
  assert.equal(f.getPrinter().activeRun.state, 'running');
  uploaded(f, command); assert.equal(f.getPrinter().activeRun.state, 'running');
  uploadStatus(f, 'finished', { jobKey: command.runId });
  uploaded(f, command); assert.equal(f.getPrinter().activeRun.state, 'finished');
  assert.equal(f.progress(id).good, 0); assert.equal(f.progress(id).reserved, 2);
  assert.ok(f.getPrinter().activeRun.uploadedAt);
});

test('an unrelated manual print and uncertain transfer keep the handoff unknown despite a repeated upload acknowledgement', t => {
  const f = fixture(t); f.bridge(); f.printer(); f.recipe(); f.card(); inspectedForSend(f); uploadStatus(f);
  sendNext(f); const command = f.claim(); uploaded(f, command);
  uploadStatus(f, 'printing', { jobKey: 'some-other-usb-job' });
  assert.equal(f.getPrinter().activeRun.state, 'unknown');
  assert.equal(uploaded(f, command).status, 'unknown'); assert.equal(f.getPrinter().activeRun.state, 'unknown');
  assert.throws(() => uploaded(f, command, { fileName: '../unrelated.gcode.3mf' }), { code: 'FDM_UPLOAD_INVALID' });
  assert.throws(() => uploaded(f, command, { fileName: 'airtac-A--another-run.gcode.3mf' }), { code: 'FDM_UPLOAD_INVALID' });
  assert.throws(() => uploaded(f, command, { fileName: `airtac-B--${command.runId}.gcode.3mf` }), { code: 'FDM_UPLOAD_INVALID' });
});

test('sole recipe and variant choices are automatic, while ambiguous choices remain explicitly bound', t => {
  const f = fixture(t); f.printer(); f.recipe(); const id = f.card('A', 4);
  f.setSources(id, [{ variants: [{ variantTitle: 'Red', quantity: 2, context: 'part' }, { variantTitle: 'Green', quantity: 2, context: 'part' }] }]);
  inspectedForSend(f); uploadStatus(f);
  assert.throws(() => sendNext(f), { code: 'FDM_SEND_VARIANT' });
  f.recipe('another'); inspectedForSend(f, 'another');
  assert.throws(() => sendNext(f), { code: 'FDM_SEND_RECIPE' });
  const preview = f.store.getFdmNextJobReview({ shop, printerId: 'p1' });
  const selected = preview.target.variantChoices.find(variant => variant.variantTitle === 'Green');
  const result = sendNext(f, { recipeId: 'another', variantKey: selected.key, expectedFingerprint: preview.sendNext.fingerprint });
  assert.equal(result.run.recipe.id, 'another'); assert.equal(result.run.recipe.selectedVariant.variantTitle, 'Green');
  assert.equal(result.run.allocations.length, 1); assert.equal(result.run.allocations[0].quantity, 2);
});

test('normal clear-and-send credits only the completed matching run and queues the next file once', t => {
  const f = fixture(t); f.bridge(); f.printer(); f.recipe(); const id = f.card('A', 4); inspectedForSend(f); uploadStatus(f);
  sendNext(f); const first = f.claim(); uploaded(f, first); uploadStatus(f, 'finished', { jobKey: first.runId });
  const preview = f.store.getFdmNextJobReview({ shop, printerId: 'p1' });
  const request = { expectedFingerprint: preview.sendNext.fingerprint, idempotencyKey: 'clear-and-send' };
  const next = sendNext(f, request);
  assert.equal(f.progress(id).good, 2); assert.equal(f.progress(id).reserved, 2);
  assert.notEqual(next.run.id, first.runId); assert.equal(f.dashboard().runs.find(run => run.id === first.runId).state, 'cleared');
  assert.equal(sendNext(f, { ...request, expectedCycle: next.cycleId }).replayed, true);
  assert.equal(f.progress(id).good, 2); assert.equal(f.dashboard().runs.length, 2);
});

test('a failed handoff needs only the recovered-good count before atomically clearing and sending fresh remaining work', t => {
  const f = fixture(t); f.bridge(); f.printer(); f.recipe(); const id = f.card('A', 4); inspectedForSend(f); uploadStatus(f);
  sendNext(f); const command = f.claim(); uploaded(f, command); uploadStatus(f, 'failed', { jobKey: command.runId });
  assert.throws(() => sendNext(f), { code: 'FDM_GOOD_QUANTITY_REQUIRED' });
  const result = sendNext(f, { goodQuantity: 1 });
  assert.ok(result.command); assert.equal(f.progress(id).good, 1); assert.equal(f.progress(id).reserved, 2);
  assert.equal(f.progress(id).remaining, 1);
});

test('failed-plate inspection errors identify the exact revealed recipe and roll back its clearance', t => {
  const f = fixture(t); f.bridge(); f.printer(); f.recipe(); const id = f.card('A', 2); inspectedForSend(f); uploadStatus(f);
  sendNext(f); const command = f.claim(); uploaded(f, command); uploadStatus(f, 'failed', { jobKey: command.runId });
  f.recipe('recipe-a', { title: 'Updated prepared plate' });
  const preview = f.store.getFdmNextJobReview({ shop, printerId: 'p1' });
  assert.equal(preview.target, null);
  let missing;
  assert.throws(() => sendNext(f, { goodQuantity: 0, expectedFingerprint: preview.sendNext.fingerprint }), error => {
    missing = error;
    return error.code === 'FDM_INSPECTION_REQUIRED' && error.recipeId === 'recipe-a' && error.recipeRevision === 2
      && /^[a-f0-9]{64}$/.test(error.uploadFingerprint);
  });
  assert.equal(f.getPrinter().activeRun.state, 'failed'); assert.equal(f.progress(id).good, 0); assert.equal(f.progress(id).reserved, 2);
  assert.equal(f.dashboard().runs.length, 1);
  inspectedForSend(f);
  const result = sendNext(f, { goodQuantity: 0, expectedFingerprint: preview.sendNext.fingerprint,
    expectedUploadFingerprint: missing.uploadFingerprint });
  assert.equal(result.run.recipe.revision, 2); assert.equal(f.dashboard().runs.length, 2); assert.equal(f.progress(id).good, 0);
});

test('upload-only permission, immutable source context and fresh shared idle ownership still gate file claims', t => {
  for (const change of [
    f => uploadStatus(f, 'idle', { uploadEnabled: false }),
    f => uploadStatus(f, 'idle', { controllerAvailable: false, controllerOwner: 'Another app' }),
    (f, id) => f.setSources(id, [{ variants: [{ variantTitle: 'Changed', quantity: 4, context: 'part' }] }]),
  ]) {
    const f = fixture(t); f.bridge(); f.printer(); f.recipe(); const id = f.card(); f.setSources(id, [{}]);
    inspectedForSend(f); uploadStatus(f); sendNext(f); change(f, id);
    assert.equal(f.claim(), null); assert.equal(f.progress(id).good, 0);
  }
});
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
      nozzleMm: .4, material: 'PLA', colourHex: '#000000', ...extra } });
  };
  const review = (extra = {}, printerId = 'p1') => {
    const preview = store.getFdmNextJobReview({ shop, printerId });
    return store.saveFdmNextJobReview({ shop, printerId, expectedCycle: preview.cycleId, expectedFingerprint: preview.fingerprint,
      queueItemId: preview.target?.queueItemId, componentKey: preview.target?.componentKey,
      recipeId: preview.recipes[0]?.id, colour: 'Black', colourHex: '#000000',
      quantity: preview.recipes[0]?.quantityPerPlate, variantKey: preview.target?.variantChoices[0]?.key,
      materialConfirmed: true, userId: 'Operator', ...extra });
  };
  const clear = (extra = {}, printerId = 'p1') => {
    // Tests of order-linked scheduling model the operator's explicit review.
    // Independent stock/prototype legacy paths remain exercised separately.
    const preview = store.getFdmNextJobReview({ shop, printerId });
    const linked = preview.target?.requestSources.some(source => source.active !== false && source.orderId);
    const selected = linked && extra.reviewId === undefined && extra.clearOnly !== true
      ? { reviewId: review({}, printerId).id, bedClear: true } : {};
    return store.requestFdmClearAndNext({ shop, printerId,
      expectedCycle: getPrinter(printerId).cycleId, idempotencyKey: `click-${++sequence}`, userId: 'Operator', ...selected, ...extra });
  };
  const claim = (workerId = 'worker-1', bridgeId = 'bridge-1') => store.claimFdmCommand({ shop, bridgeId, workerId });
  const mark = (command, status, extra = {}) => store.markFdmCommand({ shop, id: command.id,
    workerId: command.workerId, status, ...extra });
  const complete = (command, outcome = 'finished', printerId = command.printerId) => {
    mark(command, 'sent'); report('printing', { jobKey: command.jobKey }, printerId);
    return report(outcome, { jobKey: command.jobKey }, printerId);
  };
  return { db, store, options, card, printer, recipe, report, clear, review, claim, mark, complete, dashboard, getPrinter,
    bridge: (id = 'bridge-1', name = 'Workshop') => store.createFdmBridge({ shop, id, name }),
    row: id => db.prepare('SELECT * FROM print_queue_items WHERE id=?').get(id),
    progress: id => store.getFdmProgress({ shop, id }),
    advance: ms => { timestamp += ms; }, setAwaiting: rows => { awaiting = rows; },
    setLookahead: rows => { lookahead = rows; }, setAllowance: (id, value) => allowances.set(id, value),
    setSources: (id, entries) => { const row = db.prepare('SELECT * FROM print_queue_items WHERE id=?').get(id);
      sources[id] = entries.map((entry, index) => ({ type: 'awaiting', orderId: `order-${id}-${index}`,
        sku: row.sku, componentKey: 'root', quantity: row.quantity, active: true, createdAt: row.createdAt, ...entry })); } };
}

test('LAN and developer capabilities retain unknowns, explicit booleans and partial-frame evidence', t => {
  const f = fixture(t); f.printer();
  f.report('idle');
  for (const field of ['lanConnected', 'developerModeConfirmed', 'printingEnabled']) {
    assert.equal(Object.hasOwn(f.getPrinter().status, field), false);
  }
  f.report('idle', { lanConnected: true, developerModeConfirmed: true, printingEnabled: false, dispatchEnabled: false });
  let status = f.getPrinter().status;
  assert.equal(status.lanConnected, true);
  assert.equal(status.developerModeConfirmed, true);
  assert.equal(status.printingEnabled, false);
  assert.equal(status.dispatchEnabled, false);
  f.report('idle');
  status = f.getPrinter().status;
  assert.equal(status.lanConnected, true);
  assert.equal(status.developerModeConfirmed, true);
  assert.equal(status.printingEnabled, false);
  f.report('idle', { lanConnected: false, developerModeConfirmed: false, printingEnabled: true });
  status = f.getPrinter().status;
  assert.equal(status.lanConnected, false);
  assert.equal(status.developerModeConfirmed, false);
  assert.equal(status.printingEnabled, true);
});

test('malformed connection capabilities cannot replace a valid printer observation', t => {
  const f = fixture(t); f.printer(); f.report('idle', { lanConnected: true, developerModeConfirmed: true, printingEnabled: true });
  const original = f.getPrinter().status;
  for (const field of ['lanConnected', 'developerModeConfirmed', 'printingEnabled']) {
    for (const value of ['false', 0, null, {}, []]) {
      assert.throws(() => f.report('idle', { [field]: value }), { code: 'FDM_INVALID' });
      assert.deepEqual(f.getPrinter().status, original);
    }
  }
});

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

test('reviewed order plates require a matching quantity and cannot piggyback unrelated same-SKU stock', t => {
  const f = fixture(t); f.printer(); f.recipe('triple', { quantityPerPlate: 3 });
  const stock = f.card('A', 50), order = f.card('A', 1);
  f.setSources(order, [{ type: 'unpicked', quantity: 1 }]); f.report('idle');
  assert.throws(() => f.clear(), { code: 'FDM_REVIEW_QUANTITY' });
  f.recipe('triple', { quantityPerPlate: 1 });
  const first = f.clear();
  assert.deepEqual(first.run.allocations.map(row => [row.queueItemId, row.quantity]), [[order, 1]]);
  f.complete(f.claim()); f.clear({ goodQuantity: 1, clearOnly: true, bedClear: true });
  assert.equal(f.progress(order).good, 1); assert.equal(f.progress(stock).good, 0);
  assert.equal(f.progress(stock).reserved, 0);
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
    compatibleModels: ['H2D'], filamentSlots: [{ amsId: 0, slotId: 3 }], extruderMapping: [0, 1] });
  assert.equal(recipe.revision, 1); assert.deepEqual(recipe.filamentSlots, [{ amsId: 0, slotId: 3 }]);
  assert.deepEqual(recipe.extruderMapping, [0, 1]);
  assert.doesNotMatch(JSON.stringify(f.dashboard()), /must-not-be-stored|accessCode|password/);
  assert.throws(() => f.recipe('bad', { sourceFileUrl: 'https://user:password@example.com/a.3mf' }), { code: 'FDM_INVALID' });
  assert.throws(() => f.recipe('bad', { sourceFileUrl: 'https://example.com/a.3mf?access_token=secret' }), { code: 'FDM_INVALID' });
  assert.throws(() => f.recipe('bad', { sourceFileName: 'native.form' }), { code: 'FDM_INVALID' });
});

test('recipes require exactly one printer type and keep their selected SKU immutable', t => {
  const f = fixture(t), initial = f.recipe();
  for (const compatibleModels of [undefined, [], ['X1C', 'H2S'], ['X1C', 'X1C'], ['UNKNOWN']]) {
    assert.throws(() => f.recipe('bad-model', { compatibleModels }), { code: 'FDM_INVALID' });
  }
  assert.throws(() => f.recipe('blank-part', { sku: '' }), { code: 'FDM_INVALID' });
  assert.throws(() => f.recipe(initial.id, { sku: 'OTHER-PART' }), { code: 'FDM_RECIPE_IDENTITY_LOCKED' });
  assert.equal(f.dashboard().recipes.find(recipe => recipe.id === initial.id).revision, initial.revision);
  const edited = f.recipe(initial.id, { sku: 'a', title: 'Updated settings', compatibleModels: ['H2S'] });
  assert.equal(edited.sku, 'A'); assert.deepEqual(edited.compatibleModels, ['H2S']);
  assert.equal(edited.revision, initial.revision + 1);
});

test('uploaded prototypes retain their selected queue identity and cannot become another SKU or job', t => {
  const f = fixture(t), first = f.card('', 2, { sourceType: 'custom', title: 'Prototype A' }),
    second = f.card('', 2, { sourceType: 'custom', title: 'Prototype B' });
  const initial = f.recipe('prototype', { sku: '', queueItemId: first });
  assert.throws(() => f.recipe(initial.id, { sku: '', queueItemId: second }), { code: 'FDM_RECIPE_IDENTITY_LOCKED' });
  assert.throws(() => f.recipe(initial.id, { sku: 'A', queueItemId: null }), { code: 'FDM_RECIPE_IDENTITY_LOCKED' });
  const catalogue = f.recipe();
  assert.throws(() => f.recipe(catalogue.id, { sku: 'A', queueItemId: first }), { code: 'FDM_RECIPE_IDENTITY_LOCKED' });
  const edited = f.recipe(initial.id, { sku: '', queueItemId: first, title: 'New prototype settings' });
  assert.equal(edited.queueItemId, first); assert.equal(edited.sku, ''); assert.equal(edited.revision, 2);
});

test('existing multi-printer recipes remain readable but editing requires choosing one printer type', t => {
  const f = fixture(t), initial = f.recipe();
  const legacy = { ...initial, compatibleModels: ['X1C', 'H2S'] };
  f.db.prepare('UPDATE fdm_recipes SET recipeJson=? WHERE shop=? AND id=?').run(JSON.stringify(legacy), shop, initial.id);
  assert.deepEqual(f.dashboard().recipes[0].compatibleModels, ['X1C', 'H2S']);
  assert.throws(() => f.store.saveFdmRecipe({ shop, ...legacy }), { code: 'FDM_INVALID' });
  assert.deepEqual(f.recipe(initial.id, { compatibleModels: ['X1C'] }).compatibleModels, ['X1C']);
});

test('recipes default to saved plate layout and retain explicit oriented-copy counts', t => {
  const f = fixture(t);
  assert.equal(f.recipe().layoutMode, 'saved_plate');
  assert.equal(f.recipe('legacy-stl', { sourceFileName: 'A.stl' }).layoutMode, 'saved_plate');
  const repeat = f.recipe('oriented-copies', { layoutMode: 'repeat_oriented', sourceFileName: 'oriented.3mf', quantityPerPlate: 9 });
  assert.equal(repeat.layoutMode, 'repeat_oriented'); assert.equal(repeat.quantityPerPlate, 9);
  assert.equal(f.dashboard().recipes.find(recipe => recipe.id === repeat.id).layoutMode, 'repeat_oriented');
});

test('repeated oriented layouts reject sliced files, unsupported extensions and other plates before saving', t => {
  const f = fixture(t);
  for (const layoutMode of [null, true, 1, '', 'automatic', 'REPEAT_ORIENTED']) {
    assert.throws(() => f.recipe('invalid-layout', { layoutMode }), { code: 'FDM_INVALID' });
  }
  for (const extra of [{ sourceFileName: 'oriented.stl' }, { sourceFileName: 'sliced.gcode.3mf' },
    { sourceFileName: 'SLICED.GCODE.3MF' }, { plateIndex: 2 }]) {
    assert.throws(() => f.recipe('invalid-repeat', { layoutMode: 'repeat_oriented', ...extra }), { code: 'FDM_INVALID' });
  }
  assert.equal(f.dashboard().recipes.length, 0);
  const existing = f.recipe('saved-settings');
  assert.throws(() => f.recipe(existing.id, { layoutMode: 'repeat_oriented', plateIndex: 2 }), { code: 'FDM_INVALID' });
  assert.equal(f.dashboard().recipes[0].revision, existing.revision);
  assert.equal(f.dashboard().recipes[0].layoutMode, 'saved_plate');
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

test('sent confirmation deadlines are durable and repeated acknowledgements cannot extend the window', t => {
  const f = fixture(t); f.printer(); f.recipe(); const id = f.card(); f.report('idle'); f.clear();
  const command = f.claim(); f.mark(command, 'sent');
  const started = f.getPrinter().activeRun;
  assert.equal(Date.parse(started.confirmationDeadlineAt) - Date.parse(started.confirmationStartedAt), 180000);
  f.advance(45000); f.mark(command, 'sent', { confirmationTimeoutMs: 600000 });
  assert.equal(f.getPrinter().activeRun.confirmationDeadlineAt, started.confirmationDeadlineAt);
  const rebuilt = createFdmDispatchStore(f.db, f.options);
  assert.equal(rebuilt.getFdmDashboard({ shop }).printers[0].activeRun.confirmationStartedAt, started.confirmationStartedAt);
  assert.equal(rebuilt.getFdmDashboard({ shop }).printers[0].activeRun.confirmationDeadlineAt, started.confirmationDeadlineAt);
  assert.equal(rebuilt.claimFdmCommand({ shop, bridgeId: 'bridge-1', workerId: 'another-worker' }), null);
  assert.equal(f.progress(id).good, 0); assert.equal(f.progress(id).reserved, 2);
});

test('early preparation reports with missing, previous or generic job identity remain unconfirmed during the grace window', t => {
  for (const key of [null, 'previous-job', '/data/Metadata/plate_1.gcode', 'plate_2.gcode']) {
    const f = fixture(t); f.printer(); f.recipe(); f.card(); f.report('idle', { jobKey: 'previous-job' }); f.clear();
    const command = f.claim(); f.mark(command, 'sent');
    f.advance(15000); f.report('printing', { jobKey: key });
    assert.equal(f.getPrinter().activeRun.state, 'sent');
    assert.equal(f.getPrinter().activeRun.error, null);
    assert.equal(f.getPrinter().activeRun.startedAt, null, 'PREPARE without this job identity cannot confirm printing');
    f.advance(30000); f.report('printing', { jobKey: command.jobKey });
    assert.equal(f.getPrinter().activeRun.state, 'running');
    assert.equal(f.getPrinter().activeRun.error, null);
  }
});

test('unidentifiable activity becomes uncertain after the deadline and genuine late confirmation resolves it', t => {
  const f = fixture(t); f.printer(); f.recipe(); f.card(); f.report('idle'); f.clear();
  const command = f.claim(); f.mark(command, 'sent');
  f.advance(180000); f.report('printing', { jobKey: '/data/Metadata/plate_1.gcode' });
  assert.equal(f.getPrinter().activeRun.state, 'unknown');
  assert.match(f.getPrinter().activeRun.error, /unidentifiable/);
  assert.equal(f.claim(), null);
  f.report('printing', { jobKey: command.jobKey });
  assert.equal(f.getPrinter().activeRun.state, 'running');
  assert.equal(f.getPrinter().activeRun.error, null);
});

test('an explicit different job never receives the unconfirmed-start grace period', t => {
  for (const jobKey of ['another-print', '7bf89ccd-6f97-4c78-a24c-9e7c1dcb91f9']) {
    const f = fixture(t); f.printer(); f.recipe(); f.card(); f.report('idle'); f.clear();
    const command = f.claim(); f.mark(command, 'sent');
    f.report('printing', { jobKey });
    assert.equal(f.getPrinter().activeRun.state, 'unknown');
    assert.equal(f.claim(), null);
  }
});

test('a late uncertain acknowledgement cannot replace fresh confirmation of the exact printing job', t => {
  for (const state of ['printing', 'paused']) {
    const f = fixture(t); f.printer(); f.recipe(); f.card(); f.report('idle'); f.clear();
    const command = f.claim(); f.mark(command, 'sent'); f.report(state, { jobKey: command.jobKey });
    const confirmed = f.getPrinter().activeRun.state;
    f.mark(command, 'unknown', { error: 'A delayed confirmation request timed out' });
    assert.equal(f.getPrinter().activeRun.state, confirmed);
    assert.equal(f.getPrinter().activeRun.error, null);
    f.advance(100000);
    f.mark(command, 'unknown', { error: 'Confirmation is no longer fresh' });
    assert.equal(f.getPrinter().activeRun.state, 'unknown', 'stale telemetry cannot suppress a real uncertainty');
  }
});

test('confirmation timeout overrides are bounded and cannot mutate the run when invalid', t => {
  const f = fixture(t); f.printer(); f.recipe(); f.card(); f.report('idle'); f.clear();
  const command = f.claim();
  for (const timeout of [9999, 600001, -1, 10000.5, '180000', NaN]) {
    assert.throws(() => f.mark(command, 'sent', { confirmationTimeoutMs: timeout }), { code: 'FDM_INVALID' });
    assert.equal(f.getPrinter().activeRun.state, 'claimed');
    assert.equal(f.getPrinter().activeRun.confirmationDeadlineAt, null);
  }
  f.mark(command, 'sent', { confirmationTimeoutMs: 10000 });
  const run = f.getPrinter().activeRun;
  assert.equal(Date.parse(run.confirmationDeadlineAt) - Date.parse(run.confirmationStartedAt), 10000);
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

test('next-job review is read-only and exposes the priority target and variant context even before printer or recipe setup', t => {
  const f = fixture(t); f.printer('p1', { enabled: false }); const id = f.card('A', 3);
  f.setSources(id, [{ variants: [{ variantTitle: 'Red', quantity: 3, context: 'part' }] }]);
  const preview = f.store.getFdmNextJobReview({ shop, printerId: 'p1' });
  assert.equal(preview.target.queueItemId, id);
  assert.equal(preview.target.remaining, 3);
  assert.equal(preview.target.requestSources[0].variants[0].variantTitle, 'Red');
  assert.deepEqual(preview.recipes, []); assert.deepEqual(preview.colours, []);
  assert.match(preview.printerBlockReason, /disabled/);
  for (const table of ['fdm_next_job_reviews', 'fdm_runs', 'fdm_commands']) assert.equal(f.db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n, 0);
});

test('order-linked work cannot use the legacy black default without an explicit recipe and colour review', t => {
  const f = fixture(t); f.printer(); f.recipe(); const id = f.card(); f.setSources(id, [{}]); f.report('idle');
  assert.throws(() => f.clear({ reviewId: null }), { code: 'FDM_REVIEW_REQUIRED' });
  assert.throws(() => f.review({ materialConfirmed: false }), { code: 'FDM_REVIEW_CONFIRMATION_REQUIRED' });
  assert.throws(() => f.review({ colour: 'Red', colourHex: '#FF0000' }), { code: 'FDM_REVIEW_COLOUR' });
  assert.throws(() => f.review({ colour: '' }), { code: 'FDM_INVALID' });
  assert.equal(f.dashboard().runs.length, 0);
  const reviewed = f.review();
  assert.throws(() => f.clear({ reviewId: reviewed.id, bedClear: false }), { code: 'FDM_REVIEW_CONFIRMATION_REQUIRED' });
  assert.equal(f.clear({ reviewId: reviewed.id, bedClear: true }).run.recipe.colourHex, '#000000');
});

test('review choices persist, remain scoped to printer/shop/cycle and produce one immutable single-colour allocation', t => {
  const f = fixture(t); f.printer(); f.printer('p2'); f.recipe();
  const first = f.card('A', 4), otherColour = f.card('A', 4);
  f.setSources(first, [{ variants: [{ variantTitle: 'Black', quantity: 4, context: 'part' }] }]);
  f.setSources(otherColour, [{ variants: [{ variantTitle: 'Red', quantity: 4, context: 'part' }] }]);
  f.report('idle'); f.report('idle', {}, 'p2');
  const reviewed = f.review();
  const restarted = createFdmDispatchStore(f.db, f.options);
  assert.throws(() => restarted.requestFdmClearAndNext({ shop, printerId: 'p2', expectedCycle: f.getPrinter('p2').cycleId,
    idempotencyKey: 'wrong-printer', userId: 'Operator', reviewId: reviewed.id, bedClear: true }), { code: 'FDM_REVIEW_STALE' });
  const request = restarted.requestFdmClearAndNext({ shop, printerId: 'p1', expectedCycle: reviewed.cycleId,
    idempotencyKey: 'reviewed-start', userId: 'Operator', reviewId: reviewed.id, bedClear: true });
  assert.deepEqual(request.run.allocations.map(row => [row.queueItemId, row.quantity]), [[first, 2]]);
  assert.equal(request.run.recipe.reviewId, reviewed.id);
  assert.equal(request.run.recipe.colour, 'Black');
  assert.equal(f.progress(otherColour).reserved, 0);
  const repeated = restarted.requestFdmClearAndNext({ shop, printerId: 'p1', expectedCycle: reviewed.cycleId,
    idempotencyKey: 'reviewed-start', userId: 'Operator', reviewId: reviewed.id, bedClear: true });
  assert.equal(repeated.replayed, true); assert.equal(repeated.run.id, request.run.id);
  assert.equal(f.db.prepare('SELECT runId FROM fdm_next_job_reviews WHERE id=?').get(reviewed.id).runId, request.run.id);
});

test('queue, recipe, source variant or loaded-colour changes invalidate an already reviewed job', t => {
  for (const change of [
    f => f.db.prepare('UPDATE print_queue_items SET quantity=quantity+1').run(),
    f => f.recipe('recipe-a', { quantityPerPlate: 1 }),
    (f, id) => f.setSources(id, [{ variants: [{ variantTitle: 'Tan', quantity: 4 }] }]),
    f => f.report('idle', { colourHex: '#FF0000' }),
  ]) {
    const f = fixture(t); f.printer(); f.recipe(); const id = f.card(); f.setSources(id, [{}]); f.report('idle');
    const reviewed = f.review(); change(f, id);
    assert.throws(() => f.clear({ reviewId: reviewed.id, bedClear: true }), { code: 'FDM_REVIEW_STALE' });
    assert.equal(f.dashboard().runs.length, 0);
  }
});

test('wrong or missing fresh filament colour blocks a reviewed command immediately before native start', t => {
  const f = fixture(t); f.bridge(); f.printer(); f.recipe(); const id = f.card(); f.setSources(id, [{}]); f.report('idle');
  f.clear(); const command = f.claim();
  for (const status of [{ colourHex: '#FF0000' }, { colourHex: undefined }]) {
    f.report('idle', status);
    assert.throws(() => f.store.validateFdmCommandForStart({ shop, bridgeId: 'bridge-1', id: command.id, workerId: 'worker-1' }), /material or nozzle/);
  }
  f.report('idle', { colourHex: '#161616FF' });
  assert.equal(f.store.validateFdmCommandForStart({ shop, bridgeId: 'bridge-1', id: command.id, workerId: 'worker-1' }).canStart, true);
});

test('explicit recipe feed mappings require that exact observed feed and cannot borrow another slot’s colour', t => {
  const f = fixture(t); f.printer(); f.recipe('recipe-a', { filamentSlots: [{ amsId: 0, slotId: 2 }] }); f.card();
  f.report('idle', { filamentFeeds: [{ amsId: 0, slotId: 1, material: 'PLA', colourHex: '#000000' }] });
  assert.throws(() => f.review(), { code: 'FDM_REVIEW_COLOUR' });
  f.report('idle', { filamentFeeds: [{ amsId: 0, slotId: 2, material: 'PLA', colourHex: '#161616FF' }] });
  const reviewed = f.review(); assert.equal(reviewed.colourHex, '#000000');
  f.report('idle', { filamentFeeds: [{ amsId: 0, slotId: 2, material: 'PLA', colourHex: '#FF0000' }] });
  assert.throws(() => f.clear({ reviewId: reviewed.id, bedClear: true }), { code: 'FDM_REVIEW_STALE' });
});

test('clear-only credits the final finished plate, rotates its cycle and never starts a newly arrived next request', t => {
  const f = fixture(t); f.printer(); f.recipe(); const id = f.card('A', 2); f.setSources(id, [{}]); f.report('idle');
  f.clear(); f.complete(f.claim());
  const before = f.getPrinter().cycleId;
  const emptyPreview = f.store.getFdmNextJobReview({ shop, printerId: 'p1' });
  assert.equal(emptyPreview.target, null); assert.equal(emptyPreview.canClearOnly, true);
  const waiting = f.card('A', 2); f.setSources(waiting, [{}]);
  const cleared = f.clear({ clearOnly: true, bedClear: true });
  assert.equal(cleared.run, null); assert.equal(cleared.command, null); assert.equal(cleared.clearedOnly, true);
  assert.notEqual(cleared.printer.cycleId, before);
  assert.equal(f.progress(id).good, 2); assert.equal(f.progress(waiting).reserved, 0);
  assert.equal(f.dashboard().runs.length, 1);
});

test('failed-print clear-only requires recovered-good quantity and refreshes the remaining colour review afterwards', t => {
  const f = fixture(t); f.printer(); f.recipe(); const id = f.card('A', 2); f.setSources(id, [{}]); f.report('idle');
  f.clear(); f.complete(f.claim(), 'failed');
  assert.throws(() => f.clear({ clearOnly: true, bedClear: true }), { code: 'FDM_GOOD_QUANTITY_REQUIRED' });
  const cleared = f.clear({ clearOnly: true, bedClear: true, goodQuantity: 0 });
  assert.equal(cleared.run, null); assert.equal(f.progress(id).remaining, 2);
  const preview = f.store.getFdmNextJobReview({ shop, printerId: 'p1' });
  assert.equal(preview.target.remaining, 2); assert.equal(preview.target.colourProgress[0].good, 0);
  assert.equal(preview.target.colourProgress[0].reserved, 0);
});

test('same-SKU same-quantity variant changes are rejected both before claim and at final native start validation', t => {
  for (const beforeClaim of [true, false]) {
    const f = fixture(t); f.bridge(); f.printer(); f.recipe(); const id = f.card('A', 2);
    f.setSources(id, [{ variants: [{ variantId: 'colour', variantTitle: 'Black', quantity: 2, context: 'part' }] }]);
    f.report('idle'); f.clear();
    const command = beforeClaim ? null : f.claim();
    f.setSources(id, [{ variants: [{ variantId: 'colour', variantTitle: 'Green', quantity: 2, context: 'part' }] }]);
    if (beforeClaim) {
      assert.equal(f.claim(), null);
      assert.match(f.dashboard().runs[0].error, /variants changed/);
    } else {
      assert.throws(() => f.store.validateFdmCommandForStart({ shop, bridgeId: 'bridge-1', id: command.id, workerId: 'worker-1' }), /variants changed/);
    }
  }
});

test('native reservation or request-priority changes do not invalidate the frozen order variant context', t => {
  const f = fixture(t); f.bridge(); f.printer(); f.recipe(); const id = f.card('A', 4);
  const variants = [{ variantId: 'black', variantTitle: 'Black', quantity: 4, context: 'part' }];
  f.setSources(id, [{ type: 'unpicked', variants, priorityQuantity: 4 }]); f.report('idle'); f.clear();
  f.setSources(id, [{ type: 'awaiting', variants, priorityQuantity: 2 }]);
  const command = f.claim(); assert.ok(command);
  assert.equal(f.store.validateFdmCommandForStart({ shop, bridgeId: 'bridge-1', id: command.id, workerId: 'worker-1' }).canStart, true);
});

test('mixed variants require an explicit choice and cannot consume another colour’s quantity or repeat its reserved units', t => {
  const f = fixture(t); f.printer(); f.printer('p2'); f.recipe('recipe-a', { quantityPerPlate: 9 }); const id = f.card('A', 9);
  const variants = ['Green', 'Purple', 'Red'].map(name => ({ variantId: name, variantTitle: name, quantity: 3, context: 'parent', sourceSku: 'COLOURED-PARENT' }));
  f.setSources(id, [{ orderId: 'colour-order', variants }]);
  f.report('idle', { colourHex: '#800080' }); f.report('idle', { colourHex: '#800080' }, 'p2');
  const preview = f.store.getFdmNextJobReview({ shop, printerId: 'p1' });
  const purple = preview.target.variantChoices.find(choice => choice.variantTitle === 'Purple');
  assert.equal(purple.required, 3); assert.equal(purple.remaining, 3);
  assert.throws(() => f.review({ variantKey: null, colour: '#800080', colourHex: '#800080' }), { code: 'FDM_REVIEW_VARIANT' });
  assert.throws(() => f.review({ variantKey: purple.key, colour: '#800080', colourHex: '#800080' }), { code: 'FDM_REVIEW_VARIANT' });
  f.recipe('recipe-a', { quantityPerPlate: 3 });
  const reviewed = f.review({ variantKey: purple.key, colour: '#800080', colourHex: '#800080' });
  const queued = f.clear({ reviewId: reviewed.id, bedClear: true });
  assert.equal(queued.run.recipe.selectedVariant.variantTitle, 'Purple');
  assert.equal(queued.run.allocations[0].quantity, 3);
  const next = f.store.getFdmNextJobReview({ shop, printerId: 'p2' });
  assert.equal(next.target.variantChoices.find(choice => choice.key === purple.key).remaining, 0);
  assert.equal(next.target.variantChoices.find(choice => choice.variantTitle === 'Green').remaining, 3);
  assert.throws(() => f.review({ variantKey: purple.key, colour: '#800080', colourHex: '#800080' }, 'p2'), { code: 'FDM_REVIEW_VARIANT' });
});

test('variant reservations follow the same order across separate cards rather than resetting per print request', t => {
  const f = fixture(t); f.printer(); f.printer('p2'); f.recipe('recipe-a', { quantityPerPlate: 3 });
  const first = f.card('A', 3), second = f.card('A', 6);
  const variants = ['Black', 'Red', 'Green'].map(name => ({ variantTitle: name, quantity: 3, context: 'part' }));
  for (const id of [first, second]) f.setSources(id, [{ orderId: 'same-order', variants }]);
  f.report('idle'); f.report('idle', {}, 'p2');
  const key = f.store.getFdmNextJobReview({ shop, printerId: 'p1' }).target.variantChoices.find(choice => choice.variantTitle === 'Black').key;
  const reviewed = f.review({ variantKey: key }); f.clear({ reviewId: reviewed.id, bedClear: true });
  const next = f.store.getFdmNextJobReview({ shop, printerId: 'p2' });
  assert.equal(next.target.queueItemId, second);
  assert.equal(next.target.variantChoices.find(choice => choice.key === key).reserved, 3);
  assert.equal(next.target.variantChoices.find(choice => choice.key === key).remaining, 0);
  assert.throws(() => f.review({ variantKey: key }, 'p2'), { code: 'FDM_REVIEW_VARIANT' });
});

test('unattributed historical output blocks guessing which ordered variant remains to print', t => {
  const f = fixture(t); f.printer(); f.recipe(); const id = f.card('A', 4); f.report('idle');
  f.clear(); f.complete(f.claim()); f.clear({ clearOnly: true, bedClear: true });
  f.setSources(id, [{ variants: [{ variantTitle: 'Black', quantity: 4, context: 'part' }] }]);
  const preview = f.store.getFdmNextJobReview({ shop, printerId: 'p1' });
  assert.match(preview.target.variantBlockReason, /no matching variant attribution/);
  assert.throws(() => f.review(), { code: 'FDM_REVIEW_VARIANT' });
});

test('older saved reviews missing a request snapshot or required variant choice are rejected before creating a run', t => {
  for (const missing of ['reviewedRequest', 'selectedVariant']) {
    const f = fixture(t); f.printer(); f.recipe(); const id = f.card();
    f.setSources(id, [{ variants: [{ variantTitle: 'Black', quantity: 4, context: 'part' }] }]); f.report('idle');
    const reviewed = f.review();
    const value = JSON.parse(f.db.prepare('SELECT reviewJson FROM fdm_next_job_reviews WHERE id=?').get(reviewed.id).reviewJson);
    delete value.recipe[missing];
    f.db.prepare('UPDATE fdm_next_job_reviews SET reviewJson=? WHERE id=?').run(JSON.stringify(value), reviewed.id);
    assert.throws(() => f.clear({ reviewId: reviewed.id, bedClear: true }), { code: 'FDM_REVIEW_STALE' });
    assert.equal(f.dashboard().runs.length, 0);
    assert.equal(f.db.prepare('SELECT COUNT(*) AS n FROM fdm_commands').get().n, 0);
  }
});

test('recipe inspection retains verified sliced-file state and leaves older inspections unknown', t => {
  const f = fixture(t); f.printer(); const recipe = f.recipe();
  const request = { shop, recipeId: recipe.id, recipeRevision: recipe.revision,
    sourceFileUrl: recipe.sourceFileUrl, plateIndex: recipe.plateIndex, sourceSha256: 'a'.repeat(64),
    filamentDefinitions: [{ filamentIndex: 1, material: 'PLA', colourHex: '#000000', used: true }] };
  for (const hasGcode of [true, false]) {
    const saved = f.store.saveFdmRecipeInspection({ ...request, hasGcode });
    assert.equal(saved.hasGcode, hasGcode);
    assert.equal(f.dashboard().recipes.find(entry => entry.id === recipe.id).inspection.hasGcode, hasGcode);
  }
  const legacy = f.store.saveFdmRecipeInspection(request);
  assert.equal(Object.hasOwn(legacy, 'hasGcode'), false);
  assert.equal(Object.hasOwn(f.dashboard().recipes.find(entry => entry.id === recipe.id).inspection, 'hasGcode'), false,
    'an older inspection is not guessed from its recipe filename');
  for (const hasGcode of [null, 'true', 'false', 1, 0, {}, []]) {
    assert.throws(() => f.store.saveFdmRecipeInspection({ ...request, hasGcode }),
      { code: 'FDM_INSPECTION_INVALID', status: 422 });
    assert.equal(f.dashboard().recipes.find(entry => entry.id === recipe.id).inspection.id, legacy.id,
      'malformed metadata cannot replace an earlier inspection');
  }
});

test('older unknown palette inspections refresh for future jobs without changing a running recipe', t => {
  const f = automaticFixture(t, { definitions: [
    { filamentIndex: 1, material: 'PLA', colourHex: '#000000', used: null },
    { filamentIndex: 2, material: 'PLA', colourHex: '#F4EE2A', used: null },
  ] });
  const sent = sendNext(f, { startAutomatically: true, filamentRouting: [
    { filamentIndex: 1, amsId: 0, slotId: 3 }, { filamentIndex: 2, amsId: 0, slotId: 3 },
  ] });
  const command = f.claim(); f.complete(command);
  f.reportAuto({ state: 'printing', jobKey: sent.run.jobKey });
  const before = f.db.prepare('SELECT recipeJson FROM fdm_runs WHERE id=?').get(sent.run.id).recipeJson;
  const cached = f.db.prepare('SELECT inspectionJson FROM fdm_recipe_inspections WHERE recipeId=?').get('recipe-a');
  const legacy = JSON.parse(cached.inspectionJson); delete legacy.filamentUsageVersion;
  f.db.prepare('UPDATE fdm_recipe_inspections SET inspectionJson=? WHERE recipeId=?').run(JSON.stringify(legacy), 'recipe-a');
  const futureRecipe = f.dashboard().recipes.find(recipe => recipe.id === 'recipe-a');
  assert.equal(futureRecipe.inspection, undefined);
  assert.equal(futureRecipe.inspectionNeedsRefresh, true);
  assert.equal(f.db.prepare('SELECT recipeJson FROM fdm_runs WHERE id=?').get(sent.run.id).recipeJson, before);
  const refreshed = f.store.saveFdmRecipeInspection({ shop, recipeId: futureRecipe.id, recipeRevision: futureRecipe.revision,
    sourceFileUrl: futureRecipe.sourceFileUrl, plateIndex: futureRecipe.plateIndex, ...legacy });
  assert.equal(refreshed.filamentUsageVersion, 2);
  assert.equal(f.dashboard().recipes.find(recipe => recipe.id === 'recipe-a').inspection.id, refreshed.id);
  assert.equal(f.dashboard().recipes.find(recipe => recipe.id === 'recipe-a').inspectionNeedsRefresh, undefined);
  assert.equal(f.db.prepare('SELECT recipeJson FROM fdm_runs WHERE id=?').get(sent.run.id).recipeJson, before);
});

test('older proven filament usage stays valid while invalid inspection versions cannot overwrite it', t => {
  const f = automaticFixture(t);
  const row = f.db.prepare('SELECT inspectionJson FROM fdm_recipe_inspections WHERE recipeId=?').get('recipe-a');
  const legacy = JSON.parse(row.inspectionJson); delete legacy.filamentUsageVersion;
  f.db.prepare('UPDATE fdm_recipe_inspections SET inspectionJson=? WHERE recipeId=?').run(JSON.stringify(legacy), 'recipe-a');
  const recipe = f.dashboard().recipes.find(entry => entry.id === 'recipe-a');
  assert.ok(recipe.inspection);
  for (const filamentUsageVersion of [0, 1, 3, null, '2']) {
    assert.throws(() => f.store.saveFdmRecipeInspection({ shop, recipeId: recipe.id, recipeRevision: recipe.revision,
      sourceFileUrl: recipe.sourceFileUrl, plateIndex: recipe.plateIndex, ...legacy, filamentUsageVersion }),
    { code: 'FDM_INSPECTION_INVALID', status: 422 });
  }
  assert.equal(f.store.getFdmNextJobReview({ shop, printerId: 'p1' }).startNext.filamentOptions[0].requiresMapping, false);
});

test('inspected prepared references require verified G-code and the exact recipe plate quantity', t => {
  const f = fixture(t); f.printer(); f.recipe();
  const saved = preparedInspection(f), current = () => f.dashboard().recipes[0].inspection;
  assert.deepEqual(current().preparedFile, saved.preparedFile);
  const bad = [null, [], {}, { ...saved.preparedFile, sourceFileUrl: 'https://example.com/file/d/prepared-file-123/view' },
    { ...saved.preparedFile, sourceFileUrl: 'https://user:password@drive.google.com/file/d/prepared-file-123/view' },
    { ...saved.preparedFile, sourceFileUrl: `${saved.preparedFile.sourceFileUrl}?access_token=private` },
    { ...saved.preparedFile, sourceFileUrl: 'https://drive.google.com/drive/folders/prepared-file-123' },
    { ...saved.preparedFile, sourceFileName: '../A.gcode.3mf' }, { ...saved.preparedFile, sourceFileName: 'A.3mf' },
    { ...saved.preparedFile, quantityPerPlate: 1 }, { ...saved.preparedFile, plateIndex: 2 },
    { ...saved.preparedFile, quantityPerPlate: '2' }];
  for (const preparedFile of bad) {
    assert.throws(() => preparedInspection(f, 'recipe-a', { preparedFile }), { code: 'FDM_INSPECTION_INVALID', status: 422 });
    assert.equal(current().id, saved.id);
  }
  for (const hasGcode of [undefined, false]) {
    assert.throws(() => preparedInspection(f, 'recipe-a', { hasGcode }), { code: 'FDM_INSPECTION_INVALID', status: 422 });
    assert.equal(current().id, saved.id);
  }
});

test('every dispatch path snapshots the inspected prepared file instead of its oriented fallback', t => {
  for (const path of ['send', 'automatic', 'review', 'legacy']) {
    const f = fixture(t); f.bridge(); f.printer();
    const recipe = f.recipe('recipe-a', { layoutMode: 'repeat_oriented' }); f.card('A', 4);
    const inspected = preparedInspection(f);
    let result;
    if (path === 'send') { uploadStatus(f); result = sendNext(f); }
    else if (path === 'automatic') {
      f.report('idle', { dispatchEnabled: true, uploadEnabled: true,
        filamentFeeds: [{ amsId: 0, slotId: 3, material: 'PLA', colourHex: '#000000', verified: true,
          observedAt: f.options.now().toISOString() }] });
      result = sendNext(f, { startAutomatically: true });
    } else {
      f.report('idle');
      result = path === 'review' ? f.clear({ reviewId: f.review().id, bedClear: true }) : f.clear();
    }
    const selected = result.run.recipe;
    assert.equal(selected.sourceFileUrl, inspected.preparedFile.sourceFileUrl, path);
    assert.equal(selected.sourceFileName, inspected.preparedFile.sourceFileName, path);
    assert.equal(selected.layoutMode, 'saved_plate', path);
    assert.equal(selected.sourceSha256, inspected.sourceSha256, path);
    assert.deepEqual(selected.filamentDefinitions, inspected.filamentDefinitions, path);
    assert.equal(selected.quantityPerPlate, recipe.quantityPerPlate, path);
    assert.equal(selected.id, recipe.id, path); assert.equal(selected.revision, recipe.revision, path);
    assert.equal(f.dashboard().recipes[0].sourceFileUrl, recipe.sourceFileUrl, 'configured source stays unchanged');
    assert.equal(f.dashboard().recipes[0].layoutMode, 'repeat_oriented', 'fallback layout stays unchanged');
    assert.equal(result.command.recipe.sourceFileUrl, selected.sourceFileUrl, 'bridge receives the same selected source');
  }
});

test('recipe edits invalidate prepared-file inspection and prior review approval', t => {
  const f = fixture(t); f.bridge(); f.printer(); const recipe = f.recipe('recipe-a', { layoutMode: 'repeat_oriented' });
  f.card(); f.report('idle'); const inspected = preparedInspection(f), review = f.review();
  assert.equal(review.recipe.sourceFileUrl, inspected.preparedFile.sourceFileUrl);
  f.recipe('recipe-a', { layoutMode: 'repeat_oriented', title: 'Changed process' });
  assert.equal(f.dashboard().recipes[0].inspection, undefined);
  assert.throws(() => f.clear({ reviewId: review.id, bedClear: true }), { code: 'FDM_REVIEW_STALE' });
  assert.throws(() => f.store.saveFdmRecipeInspection({ shop, recipeId: recipe.id, recipeRevision: recipe.revision,
    sourceFileUrl: recipe.sourceFileUrl, plateIndex: recipe.plateIndex, ...inspected }), { code: 'FDM_INSPECTION_STALE' });
  assert.equal(f.dashboard().runs.length, 0);
});

test('failed-build retries preserve the effective prepared source and never switch to another file', t => {
  for (const changed of [false, true]) {
    const f = automaticFixture(t, { recipeOptions: { layoutMode: 'repeat_oriented' } });
    const inspected = preparedInspection(f), sent = sendNext(f, { startAutomatically: true }), command = f.claim();
    f.complete(command); f.reportAuto({ state: 'finished', jobKey: sent.run.jobKey });
    const request = { shop, printerId: 'p1', runId: sent.run.id, expectedCycle: f.getPrinter().cycleId,
      idempotencyKey: 'retry-prepared-file', action: 'retry', goodQuantity: 0, bedClear: true, userId: 'Operator' };
    if (changed) {
      preparedInspection(f, 'recipe-a', { preparedFile: undefined, hasGcode: false });
      assert.throws(() => f.store.reportFdmRunFailure(request), { code: 'FDM_RETRY_RECIPE' });
      assert.equal(f.dashboard().runs.length, 1, 'missing prepared choice cannot silently retry the fallback source');
    } else {
      const result = f.store.reportFdmRunFailure(request);
      assert.equal(result.run.recipe.sourceFileUrl, inspected.preparedFile.sourceFileUrl);
      assert.equal(result.run.recipe.sourceFileName, inspected.preparedFile.sourceFileName);
      assert.equal(result.run.recipe.layoutMode, 'saved_plate');
      assert.equal(result.run.recipe.sourceSha256, inspected.sourceSha256);
      assert.equal(result.run.retryOfRunId, sent.run.id);
    }
  }
});

function filamentFixture(t) {
  const f = fixture(t); f.printer(); const recipe = f.recipe(); const id = f.card();
  const definitions = [{ filamentIndex: 1, material: 'PLA', colourHex: '#000000', used: true },
    { filamentIndex: 2, material: 'PLA', colourHex: '#00AE42', used: true }];
  const inspection = () => f.store.saveFdmRecipeInspection({ shop, recipeId: recipe.id, recipeRevision: recipe.revision,
    sourceFileUrl: recipe.sourceFileUrl, plateIndex: recipe.plateIndex, sourceSha256: 'a'.repeat(64), filamentDefinitions: definitions });
  const feeds = [{ amsId: 0, slotId: 0, material: 'PLA', colourHex: '#000000', verified: true,
    observedAt: '2026-12-15T12:00:00.001Z' }, { amsId: 0, slotId: 1, material: 'PLA', colourHex: '#00AE42', verified: true,
    observedAt: '2026-12-15T12:00:00.001Z' }];
  f.report('idle', { filamentFeeds: feeds });
  const single = { mode: 'single_colour', filamentSlot: { amsId: 0, slotId: 0 },
    filamentSlotVerified: true, singleColourPlateConfirmed: true };
  return { ...f, id, recipeValue: recipe, definitions, inspection, feeds, single };
}

test('explicit AMS review requires inspected file identity and separate physical-slot verification', t => {
  const f = filamentFixture(t);
  assert.throws(() => f.review(f.single), { code: 'FDM_INSPECTION_REQUIRED' });
  f.inspection();
  assert.throws(() => f.review({ ...f.single, filamentSlotVerified: false }), { code: 'FDM_FILAMENT_CONFIRMATION_REQUIRED' });
  assert.throws(() => f.review({ ...f.single, singleColourPlateConfirmed: false }), { code: 'FDM_FILAMENT_CONFIRMATION_REQUIRED' });
  const reviewed = f.review(f.single);
  assert.equal(reviewed.recipe.sourceSha256, 'a'.repeat(64));
  assert.deepEqual(reviewed.recipe.filamentSlots, [{ amsId: 0, slotId: 0 }, { amsId: 0, slotId: 0 }]);
  assert.equal(f.dashboard().runs.length, 0, 'review and inspection never queue a print');
});

test('single-colour review can explicitly choose an alternate verified AMS slot and bind its actual colour', t => {
  const f = filamentFixture(t); f.inspection();
  f.setSources(f.id, [{ variants: [{ variantTitle: 'AIRTAC Green', quantity: 4, context: 'part' }] }]);
  const preview = f.store.getFdmNextJobReview({ shop, printerId: 'p1' });
  assert.deepEqual(preview.colourMatch.suggestedSlots, [{ amsId: 0, slotId: 1 }]);
  const reviewed = f.review({ ...f.single, filamentSlot: { amsId: 0, slotId: 1 }, colour: '#00AE42', colourHex: '#00AE42' });
  assert.ok(reviewed.recipe.filamentRouting.every(route => route.slotId === 1 && route.colourHex === '#00AE42'));
  assert.equal(reviewed.recipe.selectedVariant.variantTitle, 'AIRTAC Green');
  assert.throws(() => f.review({ ...f.single, filamentSlot: { amsId: 0, slotId: 1 } }), { code: 'FDM_FILAMENT_CHANGED' });
});

test('multicolour review preserves one explicit physical route for every file filament', t => {
  const f = filamentFixture(t); f.inspection();
  const routing = f.feeds.map((entry, index) => ({ ...entry, filamentIndex: index + 1 }));
  assert.throws(() => f.review({ mode: 'multi_colour', filamentSlotVerified: true, filamentRouting: routing.slice(0, 1) }), { code: 'FDM_MAPPING_REQUIRED' });
  const reviewed = f.review({ mode: 'multi_colour', filamentSlotVerified: true, filamentRouting: routing });
  assert.equal(reviewed.recipe.colour, 'Multiple colours');
  assert.equal(reviewed.recipe.colourHex, undefined);
  assert.deepEqual(reviewed.recipe.filamentSlots, [{ amsId: 0, slotId: 0 }, { amsId: 0, slotId: 1 }]);
  const queued = f.clear({ reviewId: reviewed.id, bedClear: true });
  assert.deepEqual(queued.run.recipe.filamentRouting.map(route => route.colourHex), ['#000000', '#00AE42']);
  f.report('idle', { filamentFeeds: f.feeds.map(feed => ({ ...feed, colourHex: '#FF0000' })) });
  assert.equal(f.claim(), null, 'changed selected spool colour blocks the command before preparation');
});

test('stale feed evidence and stale recipe inspection cannot authorize a print', t => {
  const f = filamentFixture(t); f.inspection(); f.advance(30001);
  assert.throws(() => f.review(f.single), { code: 'FDM_FILAMENT_CHANGED' });
  f.recipe('recipe-a', { sourceFileName: 'changed.3mf' });
  assert.equal(f.dashboard().recipes[0].inspection, undefined);
  assert.throws(() => f.inspection(), { code: 'FDM_INSPECTION_STALE' });
});

test('output attributed to one separate variant card does not block another colour for the same order', t => {
  const f = fixture(t); f.printer(); f.recipe();
  const green = f.card('A', 2), purple = f.card('A', 2);
  f.setSources(green, [{ orderId: 'same-order', variants: [{ variantId: 'green', variantTitle: 'Green', quantity: 2, context: 'part' }] }]);
  f.setSources(purple, [{ orderId: 'same-order', variants: [{ variantId: 'purple', variantTitle: 'Purple', quantity: 2, context: 'part' }] }]);
  f.report('idle'); f.clear(); f.complete(f.claim()); f.clear({ clearOnly: true, bedClear: true });
  const preview = f.store.getFdmNextJobReview({ shop, printerId: 'p1' });
  assert.equal(preview.target.queueItemId, purple);
  assert.equal(preview.target.variantBlockReason, null);
  assert.equal(preview.target.variantChoices[0].remaining, 2);
  assert.ok(f.review().id);
});
