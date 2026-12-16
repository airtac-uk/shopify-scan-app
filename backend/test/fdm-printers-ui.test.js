const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const source = fs.readFileSync(path.join(__dirname, '../../frontend/public/js/fdm-printers.js'), 'utf8');
const clone = value => JSON.parse(JSON.stringify(value));
const timestamp = '2026-12-15T12:00:00.000Z';
const printer = (overrides = {}) => ({ id: 'test-h2s', name: 'Test H2S', model: 'H2S', nozzleMm: .6,
  material: 'PETG', bridgeId: 'test-bridge', enabled: true, cycleId: 'test-cycle-1',
  status: { state: 'finished', observedAt: timestamp, jobKey: 'test-run', progress: 100 },
  activeRun: { id: 'test-run', state: 'finished', recipe: { title: 'Test prepared part', quantityPerPlate: 5 } },
  canClearAndNext: true, blockReason: null, ...overrides });
const recipe = (overrides = {}) => ({ id: 'recipe-1', sku: 'TEST-PART', title: 'Test prepared part',
  sourceFileUrl: 'https://drive.google.com/file/d/test-file/view', sourceFileName: 'test-part.3mf',
  quantityPerPlate: 5, compatibleModels: ['H2S'], nozzleMm: .6, material: 'PETG',
  processProfile: 'test-process', filamentProfile: 'test-filament', plateIndex: 1, enabled: true, ...overrides });

function fixture({ mode = 'dashboard', storage = new Map(), printers = [printer()] } = {}) {
  const elements = new Map(), documentEvents = new Map(), timers = [], calls = [];
  const models = ['H2S', 'H2D', 'X1C'].map(value => ({ value, checked: false }));
  const state = { data: { success: true, printers: clone(printers), recipes: [], runs: [], unconfiguredItems: [] },
    postHandler: null, getError: null, storageFails: false, uuids: 0, confirmed: true, prompts: [] };
  const element = id => {
    if (mode === 'summary' && /^fdmRecipe|^fdmUnconfigured/.test(id)) return null;
    if (!elements.has(id)) elements.set(id, { id, textContent: '', innerHTML: '', value: '', checked: true,
      hidden: false, disabled: false, dataset: {}, style: {}, listeners: new Map(), attributes: {},
      addEventListener(type, callback) { this.listeners.set(type, callback); },
      setAttribute(key, value) { this.attributes[key] = value; }, scrollIntoView() {} });
    return elements.get(id);
  };
  const response = (body, status = 200) => ({ ok: status >= 200 && status < 300, status, json: async () => clone(body) });
  class FakeDate extends Date { constructor(value) { super(value === undefined ? timestamp : value); } static now() { return Date.parse(timestamp); } }
  const context = vm.createContext({ console, Date: FakeDate, URL, Map, Set,
    document: { body: { dataset: { fdmPrintersMode: mode } }, hidden: false, getElementById: element,
      querySelector: () => null, querySelectorAll: selector => selector === '[name="fdmRecipeModel"]' ? models : [],
      addEventListener: (name, callback) => documentEvents.set(name, callback) },
    window: { confirm: text => { state.prompts.push(text); return state.confirmed; },
      crypto: { randomUUID: () => `00000000-0000-4000-8000-${String(++state.uuids).padStart(12, '0')}` },
      localStorage: { getItem: key => storage.get(key), setItem: (key, value) => {
        if (state.storageFails) throw new Error('Storage full'); storage.set(key, value);
      } }, setTimeout: callback => { timers.push(callback); return timers.length; }, clearTimeout() {} },
    fetch: async (url, options = {}) => {
      const call = { url, method: options.method || 'GET', ...(options.body ? { body: JSON.parse(options.body) } : {}) };
      calls.push(call);
      if (call.method === 'GET') {
        if (state.getError) throw new Error(state.getError);
        return response(state.data);
      }
      if (state.postHandler) return state.postHandler(call, response);
      return response({ success: true, requestId: 'request-1', cycleId: 'test-cycle-1', command: { id: 'command-1' },
        run: { id: 'next-run' }, printer: state.data.printers[0], message: 'One compatible print was queued.' });
    },
  });
  vm.runInContext(source, context);
  const run = code => vm.runInContext(code, context);
  return { state, calls, models, timers, documentEvents, element, storage, context, run,
    async refresh() { await run('fdmRefreshPrinters()'); },
    fillRecipe(value = recipe()) {
      run(`fdmOpenRecipe(${JSON.stringify(value)});`);
      return value;
    },
  };
}

test('loading, polling and restoring an interrupted request never send a printer command', async () => {
  const storage = new Map([['fdmPrinters.clearNext.v1', JSON.stringify([{ printerId: 'test-h2s', cycleId: 'test-cycle-1',
    idempotencyKey: '11111111-1111-4111-8111-111111111111', phase: 'pending' }])]]);
  const f = fixture({ storage });
  f.run('fdmReadReceipts(); fdmScheduleRefresh();');
  await f.refresh();
  await f.timers[0]();
  assert.equal(f.calls.length, 2);
  assert.ok(f.calls.every(call => call.method === 'GET'));
  assert.match(f.element('fdmPrinterCards').innerHTML, /RETRY CLEAR &amp; NEXT|RETRY CLEAR & NEXT/);
  assert.equal(f.run('fdmPrinterUi.receipts.values().next().value.phase'), 'uncertain');
});

test('Clear & Next sends one explicit request bound to the displayed printer cycle', async () => {
  const f = fixture(); await f.refresh();
  let finish;
  f.state.postHandler = (_call, response) => new Promise(resolve => { finish = () => resolve(response({ success: true,
    requestId: 'accepted', cycleId: 'test-cycle-1', command: { id: 'command' }, printer: printer() })); });
  const first = f.run('fdmClearAndNext("test-h2s", "test-cycle-1")');
  await f.run('fdmClearAndNext("test-h2s", "test-cycle-1")');
  assert.equal(f.calls.filter(call => call.method === 'POST').length, 1);
  const post = f.calls.find(call => call.method === 'POST');
  assert.equal(post.url, '/api/fdm/printers/test-h2s/clear-next');
  assert.deepEqual(post.body, { expectedCycle: 'test-cycle-1', idempotencyKey: '00000000-0000-4000-8000-000000000001' });
  finish(); await first;
  assert.match(f.element('fdmPrinterCards').innerHTML, /REQUEST ACCEPTED/);
  await f.run('fdmClearAndNext("test-h2s", "test-cycle-1")');
  assert.equal(f.calls.filter(call => call.method === 'POST').length, 1);
});

test('a timeout survives reload and an explicit retry reuses the original key and good quantity', async () => {
  const failed = printer({ status: { state: 'failed', observedAt: timestamp },
    activeRun: { state: 'failed', recipe: { title: 'Test plate', quantityPerPlate: 5 } } });
  const first = fixture({ printers: [failed] }); await first.refresh();
  first.run('fdmPrinterUi.goodQuantities.set(fdmCycleKey(fdmPrinterUi.printers[0]), "2");');
  first.state.postHandler = () => { throw new Error('Connection lost'); };
  await first.run('fdmClearAndNext("test-h2s", "test-cycle-1")');
  const original = first.calls.find(call => call.method === 'POST').body;
  const reloaded = fixture({ printers: [failed], storage: first.storage });
  reloaded.run('fdmReadReceipts()'); await reloaded.refresh();
  assert.equal(reloaded.calls.length, 1);
  reloaded.run('fdmPrinterUi.goodQuantities.set(fdmCycleKey(fdmPrinterUi.printers[0]), "3");');
  await reloaded.run('fdmClearAndNext("test-h2s", "test-cycle-1")');
  assert.deepEqual(reloaded.calls.find(call => call.method === 'POST').body, original);
  assert.equal(original.goodQuantity, 2);
});

test('accepted requests stay locked across reload until the next physical cycle, without starting automatically', async () => {
  const first = fixture(); await first.refresh();
  await first.run('fdmClearAndNext("test-h2s", "test-cycle-1")');
  const second = fixture({ storage: first.storage }); second.run('fdmReadReceipts()'); await second.refresh();
  await second.run('fdmClearAndNext("test-h2s", "test-cycle-1")');
  assert.ok(second.calls.every(call => call.method === 'GET'));
  second.state.data.printers = [printer({ cycleId: 'test-cycle-2' })]; await second.refresh();
  assert.ok(second.calls.every(call => call.method === 'GET'));
  assert.equal(second.run('fdmPrinterControl(fdmPrinterUi.printers[0]).enabled'), true);
  await second.run('fdmClearAndNext("test-h2s", "test-cycle-1")');
  assert.ok(second.calls.every(call => call.method === 'GET')), 'a stale displayed button cannot clear a newer cycle';
  await second.run('fdmClearAndNext("test-h2s", "test-cycle-2")');
  assert.equal(second.calls.find(call => call.method === 'POST').body.expectedCycle, 'test-cycle-2');
});

test('busy, offline, unknown, stale and unconfigured printer states cannot dispatch', async () => {
  const cases = [
    ...['printing', 'paused', 'offline', 'mystery'].map(state => ({ status: { state, observedAt: timestamp } })),
    { status: { state: 'idle', observedAt: '2026-12-15T11:57:00Z' } },
    { status: { state: 'idle', observedAt: 'invalid' } }, { nozzleMm: null }, { material: '' },
    { enabled: false }, { bridgeId: null }, { cycleId: null }, { canClearAndNext: false, blockReason: 'Recipe is not ready' },
  ];
  for (const value of cases) {
    const f = fixture({ printers: [printer(value)] }); await f.refresh();
    assert.equal(f.run('fdmPrinterControl(fdmPrinterUi.printers[0]).enabled'), false);
    await f.run(`fdmClearAndNext("test-h2s", ${JSON.stringify(value.cycleId ?? 'test-cycle-1')})`);
    assert.ok(f.calls.every(call => call.method === 'GET'));
  }
});

test('a foreign shared controller is visible and prevents Clear & Next even with an old enabled response', async () => {
  const f = fixture({ printers: [printer({ status: { state: 'idle', observedAt: timestamp,
    controllerAvailable: false, controllerOwner: 'Production' } })] });
  await f.refresh();
  const html = f.element('fdmPrinterCards').innerHTML;
  assert.match(html, /data-fdm-controller-status>Controlled by Production · unavailable to this queue/);
  assert.match(html, /data-fdm-clear-next="test-h2s"[^>]*disabled/);
  assert.match(html, /Production currently controls this printer/);
  assert.equal(f.run('fdmPrinterControl(fdmPrinterUi.printers[0]).enabled'), false);
  await f.run('fdmClearAndNext("test-h2s", "test-cycle-1")');
  assert.ok(f.calls.every(call => call.method === 'GET'));
  assert.doesNotMatch(html, /data-fdm-(?:takeover|claim-controller|change-controller)/);
  f.state.data.printers[0].status.controllerAvailable = true;
  f.state.data.printers[0].status.controllerOwner = 'Development';
  await f.refresh();
  assert.equal(f.run('fdmPrinterControl(fdmPrinterUi.printers[0]).enabled'), true);
  assert.match(f.element('fdmPrinterCards').innerHTML, /Controlled by Development/);
});

test('controller ownership is escaped and remains read only in the queue summary', async () => {
  const f = fixture({ mode: 'summary', printers: [printer({ status: { state: 'idle', observedAt: timestamp,
    controllerAvailable: false, controllerOwner: '<img src=x onerror=alert(1)>' } })] });
  await f.refresh();
  const html = f.element('fdmPrinterCards').innerHTML;
  assert.match(html, /Controlled by &lt;img src=x onerror=alert\(1\)&gt;/);
  assert.doesNotMatch(html, /<img|data-fdm-clear-next|data-fdm-reconcile/);
  assert.ok(f.calls.every(call => call.method === 'GET'));
  const legacy = fixture(); await legacy.refresh();
  assert.doesNotMatch(legacy.element('fdmPrinterCards').innerHTML, /data-fdm-controller-status/);
  assert.equal(legacy.run('fdmPrinterControl(fdmPrinterUi.printers[0]).enabled'), true);
});

test('foreign ownership preserves an accepted receipt while disabling uncertain-run reconciliation', async () => {
  const f = fixture(); await f.refresh();
  await f.run('fdmClearAndNext("test-h2s", "test-cycle-1")');
  f.state.data.printers[0].status.controllerAvailable = false;
  f.state.data.printers[0].status.controllerOwner = 'Production';
  f.state.data.printers[0].activeRun.state = 'unknown';
  await f.refresh();
  assert.equal(f.run('fdmPrinterUi.receipts.values().next().value.phase'), 'accepted');
  assert.equal(f.run('fdmCanReconcile(fdmPrinterUi.printers[0])'), false);
  assert.match(f.element('fdmPrinterCards').innerHTML, /data-fdm-reconcile="not_started"[^>]*disabled/);
  await f.run('fdmClearAndNext("test-h2s", "test-cycle-1")');
  assert.equal(f.calls.filter(call => call.method === 'POST').length, 1, 'ownership updates never resend an accepted request');
});

test('failed plates require an explicit whole good quantity including zero, bounded by the plate recipe', async () => {
  const f = fixture({ printers: [printer({ status: { state: 'failed', observedAt: timestamp },
    activeRun: { state: 'failed', recipe: { title: 'Test plate', quantityPerPlate: 5 } } })] }); await f.refresh();
  assert.match(f.element('fdmPrinterCards').innerHTML, /enter 0 if none/);
  for (const value of ['', '-1', '1.5', '6', '1e0']) {
    f.run(`fdmPrinterUi.goodQuantities.set(fdmCycleKey(fdmPrinterUi.printers[0]), ${JSON.stringify(value)});`);
    await f.run('fdmClearAndNext("test-h2s", "test-cycle-1")');
    assert.ok(f.calls.every(call => call.method === 'GET'));
  }
  f.run('fdmPrinterUi.goodQuantities.set(fdmCycleKey(fdmPrinterUi.printers[0]), "0");');
  await f.run('fdmClearAndNext("test-h2s", "test-cycle-1")');
  assert.equal(f.calls.find(call => call.method === 'POST').body.goodQuantity, 0);
});

test('an unavailable browser receipt store prevents sending rather than losing retry identity', async () => {
  const f = fixture(); await f.refresh(); f.state.storageFails = true;
  await f.run('fdmClearAndNext("test-h2s", "test-cycle-1")');
  assert.ok(f.calls.every(call => call.method === 'GET'));
  assert.match(f.element('fdmPrintersStatus').textContent, /No request was sent/);
});

test('a failed status refresh retains visible jobs but disables controls until a successful read', async () => {
  const f = fixture(); await f.refresh(); f.state.getError = 'Connection unavailable'; await f.refresh();
  assert.match(f.element('fdmPrinterCards').innerHTML, /Test prepared part/);
  assert.equal(f.run('fdmPrinterControl(fdmPrinterUi.printers[0]).enabled'), false);
  f.state.getError = null; await f.refresh();
  assert.equal(f.run('fdmPrinterControl(fdmPrinterUi.printers[0]).enabled'), true);
  assert.ok(f.calls.every(call => call.method === 'GET'));
});

test('the print queue summary is read only and does not expose Clear & Next', async () => {
  const f = fixture({ mode: 'summary' }); await f.refresh();
  assert.doesNotMatch(f.element('fdmPrinterCards').innerHTML, /data-fdm-clear-next/);
  await f.run('fdmClearAndNext("test-h2s", "test-cycle-1")');
  assert.ok(f.calls.every(call => call.method === 'GET'));
  const html = fs.readFileSync(path.join(__dirname, '../../frontend/public/fdm_print_queue.html'), 'utf8');
  assert.match(html, /href="\/fdm_printers.html"/);
  assert.match(html, /id="fdmPrinterCards"/);
});

test('recipe setup uses agreed workshop defaults but still requires compatible models and saves no start command', async () => {
  const f = fixture(); f.run('fdmOpenRecipe()');
  assert.equal(f.element('fdmRecipeNozzle').value, '.4');
  assert.equal(f.element('fdmRecipeMaterial').value, 'PLA Basic');
  assert.equal(f.element('fdmRecipeProcess').value, '@workshop-default');
  assert.equal(f.element('fdmRecipeFilament').value, '@workshop-default');
  assert.equal(f.element('fdmRecipeAdvanced').open, false);
  assert.ok(f.models.every(model => !model.checked));
  const valid = f.fillRecipe(); await f.run('fdmSaveRecipe()');
  const post = f.calls.find(call => call.method === 'POST');
  assert.equal(post.url, '/api/fdm/recipes');
  assert.deepEqual(post.body, { ...valid, allowOverstock: false });
  assert.equal(f.calls.filter(call => call.method === 'POST').length, 1);
  assert.doesNotMatch(f.calls.map(call => call.url).join(' '), /clear-next|\/stage/);
  assert.match(f.element('fdmRecipeStatus').textContent, /Recipe saved.*waits for an operator/);
});

test('missing recipe setup targets the missing child rather than its already configured parent', async () => {
  const f = fixture();
  f.state.data.recipes = [recipe({ sku: 'ROOT' })];
  f.state.data.unconfiguredItems = [{ id: 17, queueItemId: 17, sku: 'ROOT', sourceType: 'catalog',
    components: [{ queueItemId: 17, componentKey: 'root', sku: 'ROOT', sourceType: 'catalog', remaining: 3 },
      { queueItemId: 17, componentKey: 'child:0:SMALL', sku: 'SMALL', title: 'Small child', sourceType: 'catalog', remaining: 6 }] }];
  await f.refresh();
  const targets = clone(f.run('fdmMissingRecipeParts()'));
  assert.deepEqual(targets.map(part => part.sku), ['SMALL']);
  f.run('fdmOpenRecipe({}, fdmMissingRecipeParts()[0])');
  assert.equal(f.element('fdmRecipeSku').value, 'SMALL');
  assert.equal(f.element('fdmRecipeQueueItemId').value, '');
  assert.equal(f.element('fdmRecipeQuantity').value, '', 'pending demand is not assumed to be the parts-per-plate recipe');
});

test('custom uploaded recipes are bound to their queue job rather than invented SKUs', () => {
  const f = fixture();
  f.run(`fdmOpenRecipe({}, ${JSON.stringify({ id: 45, sourceType: 'custom', title: 'Test uploaded plate',
    customFileUrl: 'https://drive.google.com/file/d/upload/view', customFileName: 'upload.3mf' })});`);
  assert.equal(f.element('fdmRecipeSku').disabled, true);
  assert.equal(f.element('fdmRecipeQueueItemId').value, 45);
  assert.equal(f.element('fdmRecipeTarget').hidden, false);
  f.element('fdmRecipeQuantity').value = '3'; f.element('fdmRecipeNozzle').value = '.6';
  f.element('fdmRecipeMaterial').value = 'PETG'; f.element('fdmRecipeProcess').value = 'process';
  f.element('fdmRecipeFilament').value = 'filament'; f.models[0].checked = true;
  const payload = clone(f.run('fdmRecipePayload()'));
  assert.equal(payload.queueItemId, 45); assert.equal(payload.sku, undefined); assert.equal(payload.allowOverstock, false);
});

test('editing a dual-extruder recipe preserves its configured filament and extruder mappings', () => {
  const f = fixture();
  const original = recipe({ compatibleModels: ['H2D'], filamentSlots: [{ amsId: 0, slotId: 1 }, { amsId: 0, slotId: 2 }], extruderMapping: [1, 0] });
  f.fillRecipe(original); const payload = clone(f.run('fdmRecipePayload()'));
  assert.deepEqual(payload.filamentSlots, original.filamentSlots);
  assert.deepEqual(payload.extruderMapping, original.extruderMapping);
  f.run('fdmOpenRecipe()');
  assert.deepEqual(clone(f.run('fdmPrinterUi.editingMappings')), {});
});

test('H2D recipes cannot guess filament routing or save incomplete AMS and extruder assignments', async () => {
  const f = fixture(); f.fillRecipe(recipe({ compatibleModels: ['H2D'] }));
  await f.run('fdmSaveRecipe()');
  assert.equal(f.calls.length, 0);
  assert.match(f.element('fdmRecipeStatus').textContent, /explicit extruder, AMS and tray ID/);
  f.run('fdmPrinterUi.routingRows = [{extruder:"1",ams:"0",tray:"3"}]');
  await f.run('fdmSaveRecipe()');
  const post = f.calls.find(call => call.method === 'POST');
  assert.deepEqual(post.body.extruderMapping, [1]);
  assert.deepEqual(post.body.filamentSlots, [{ amsId: 0, slotId: 3 }]);
  assert.equal(f.calls.filter(call => call.method === 'POST').length, 1);
});

test('printer registration sends public configuration only and does not start a job', async () => {
  const f = fixture(); f.run('fdmOpenPrinter()');
  assert.equal(f.element('fdmPrinterNozzle').value, '.4');
  assert.equal(f.element('fdmPrinterMaterial').value, 'PLA Basic');
  f.element('fdmPrinterId').value = 'test-h2d'; f.element('fdmPrinterName').value = 'Test H2D';
  f.element('fdmPrinterModel').value = 'H2D'; f.element('fdmPrinterBridgeId').value = 'test-bridge';
  await f.run('fdmSavePrinter()');
  assert.deepEqual(f.calls.find(call => call.method === 'POST'), { url: '/api/fdm/printers', method: 'POST',
    body: { id: 'test-h2d', name: 'Test H2D', model: 'H2D', bridgeId: 'test-bridge', nozzleMm: .4, material: 'PLA Basic', enabled: true } });
  assert.equal(f.calls.filter(call => call.method === 'POST').length, 1);
  assert.match(f.element('fdmPrinterSetupStatus').textContent, /bridge must confirm the actual printer status/);
});

test('bridge pairing is explicit, displays the token once and never saves it in browser storage or status text', async () => {
  const f = fixture();
  await f.refresh();
  assert.equal(f.calls.filter(call => call.method === 'POST').length, 0);
  const token = 'test-pairing-secret-ONLY-A-FIXTURE';
  f.element('fdmBridgeId').value = 'test-bridge'; f.element('fdmBridgeName').value = 'Test workshop bridge';
  f.state.postHandler = (_call, response) => response({ success: true, bridge: { id: 'test-bridge' }, token });
  await f.run('fdmCreateBridge()');
  assert.deepEqual(f.calls.find(call => call.method === 'POST'), { url: '/api/fdm/bridges', method: 'POST',
    body: { id: 'test-bridge', name: 'Test workshop bridge' } });
  assert.equal(f.element('fdmBridgeToken').value, token);
  assert.equal(f.element('fdmBridgeTokenResult').hidden, false);
  assert.doesNotMatch(f.element('fdmBridgeStatus').textContent, /test-pairing-secret/);
  assert.doesNotMatch(JSON.stringify([...f.storage.values()]), /test-pairing-secret/);
  assert.doesNotMatch(f.element('fdmPrinterCards').innerHTML, /test-pairing-secret/);
  assert.equal(f.element('fdmPrinterBridgeId').value, 'test-bridge');
  f.run('fdmClearBridgeToken()');
  assert.equal(f.element('fdmBridgeToken').value, '');
  assert.equal(f.element('fdmBridgeTokenResult').hidden, true);
});

test('printer, recipe and bridge error content is escaped instead of becoming dashboard markup', async () => {
  const f = fixture({ printers: [printer({ name: '<img src=x onerror=alert(1)>', activeRun: {
    recipe: { title: '<script>bad()</script>', quantityPerPlate: 3 } } })] });
  f.state.data.recipes = [recipe({ title: '<svg onload=alert(1)>' })]; await f.refresh();
  assert.doesNotMatch(f.element('fdmPrinterCards').innerHTML, /<img|<script/);
  assert.match(f.element('fdmPrinterCards').innerHTML, /&lt;img/);
  assert.doesNotMatch(f.element('fdmRecipeList').innerHTML, /<svg/);
  assert.match(f.element('fdmRecipeList').innerHTML, /&lt;svg/);
});

test('uncertain starts require explicit reconciliation and never automatically request another job', async () => {
  const unknown = printer({ status: { state: 'idle', observedAt: timestamp }, activeRun: {
    id: 'uncertain-run', state: 'unknown', jobKey: 'uncertain-run', recipe: { title: 'Test part', quantityPerPlate: 5 } } });
  const f = fixture({ printers: [unknown] }); await f.refresh();
  assert.equal(f.run('fdmPrinterControl(fdmPrinterUi.printers[0]).enabled'), false);
  assert.match(f.element('fdmPrinterCards').innerHTML, /Check uncertain print/);
  await f.run('fdmReconcilePrinter("test-h2s", "uncertain-run", "printed")');
  assert.ok(f.calls.every(call => call.method === 'GET'));
  f.run('fdmPrinterUi.reconcileQuantities.set("uncertain-run", "2")');
  f.state.confirmed = false;
  await f.run('fdmReconcilePrinter("test-h2s", "uncertain-run", "printed")');
  assert.ok(f.calls.every(call => call.method === 'GET'));
  f.state.confirmed = true;
  f.state.postHandler = (_call, response) => response({ success: true, printer: { ...unknown,
    cycleId: 'confirmed-cycle', canClearAndNext: true, activeRun: { ...unknown.activeRun, state: 'finished',
      reconciliation: { resolution: 'printed', goodQuantity: 2 } } } });
  await f.run('fdmReconcilePrinter("test-h2s", "uncertain-run", "printed")');
  assert.deepEqual(f.calls.find(call => call.method === 'POST'), { url: '/api/fdm/printers/test-h2s/reconcile', method: 'POST',
    body: { runId: 'uncertain-run', resolution: 'printed', goodQuantity: 2 } });
  assert.equal(f.calls.filter(call => call.method === 'POST').length, 1);
  assert.match(f.element('fdmPrintersStatus').textContent, /No next job was started/);
  f.state.postHandler = null;
  await f.run('fdmClearAndNext("test-h2s", "confirmed-cycle")');
  assert.equal(f.calls.filter(call => call.method === 'POST').length, 2);
  assert.equal(f.calls.at(-1).body.goodQuantity, undefined,
    'the server keeps the exact reconciled good count rather than the UI replacing it with a full plate');
});

test('not-started reconciliation records zero explicitly and requires current idle status', async () => {
  const unknown = printer({ status: { state: 'printing', observedAt: timestamp }, activeRun: {
    id: 'uncertain-run', state: 'unknown', recipe: { title: 'Test part', quantityPerPlate: 5 } } });
  const f = fixture({ printers: [unknown] }); await f.refresh();
  await f.run('fdmReconcilePrinter("test-h2s", "uncertain-run", "not_started")');
  assert.ok(f.calls.every(call => call.method === 'GET'));
  f.state.data.printers[0].status.state = 'idle'; await f.refresh();
  await f.run('fdmReconcilePrinter("test-h2s", "uncertain-run", "not_started")');
  assert.deepEqual(f.calls.find(call => call.method === 'POST').body,
    { runId: 'uncertain-run', resolution: 'not_started', goodQuantity: 0 });
  assert.equal(f.calls.filter(call => call.method === 'POST').length, 1);
});
