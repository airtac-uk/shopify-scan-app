const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const source = fs.readFileSync(path.join(__dirname, '../../frontend/public/js/fdm-printers.js'), 'utf8');
const clone = value => JSON.parse(JSON.stringify(value));
const timestamp = '2026-12-15T12:00:00.000Z';
const printer = (overrides = {}) => ({ id: 'test-h2s', name: 'Test H2S', model: 'H2S', nozzleMm: .6,
  material: 'PLA', bridgeId: 'test-bridge', enabled: true, cycleId: 'test-cycle-1',
  status: { state: 'finished', observedAt: timestamp, jobKey: 'test-run', progress: 100 },
  activeRun: { id: 'test-run', state: 'cleared', recipe: { title: 'Test prepared part', quantityPerPlate: 5 } },
  canClearAndNext: true, blockReason: null, ...overrides });
const recipe = (overrides = {}) => ({ id: 'recipe-1', sku: 'TEST-PART', title: 'Test prepared part',
  sourceFileUrl: 'https://drive.google.com/file/d/test-file/view', sourceFileName: 'test-part.3mf',
  quantityPerPlate: 5, compatibleModels: ['H2S'], nozzleMm: .6, material: 'PLA',
  processProfile: 'test-process', filamentProfile: 'test-filament', plateIndex: 1, enabled: true, ...overrides });

const inspection = { id: 'inspection-1', sourceSha256: 'a'.repeat(64), filamentCount: 1,
  filamentDefinitions: [{ filamentIndex: 1, material: 'PLA', colourHex: '#000000', used: true }] };
const reviewRecipe = (overrides = {}) => recipe({ inspection: clone(inspection), ...overrides });
const feed = (overrides = {}) => ({ amsId: 0, slotId: 0, material: 'PLA', colourHex: '#000000', name: 'Black',
  verified: true, observedAt: timestamp, ...overrides });
const preview = (overrides = {}) => ({ printerId: 'test-h2s', cycleId: 'test-cycle-1', fingerprint: 'test-fingerprint',
  target: { queueItemId: 17, componentKey: 'root', sku: 'TEST-PART', title: 'Test part', remaining: 10, requestSources: [] },
  recipes: [reviewRecipe()], filamentFeeds: [feed()], colours: [{ name: 'Black', hex: '#000000' }], printerBlockReason: null, canClearOnly: false, ...overrides });

function fixture({ mode = 'dashboard', storage = new Map(), printers = [printer()], reviewReady = true, dispatchFlow = '', debug = false, locationHref = 'https://test.example/fdm_printers.html' } = {}) {
  if (debug) storage.set('fdmPrinters.debug.v1', 'true');
  const elements = new Map(), documentEvents = new Map(), timers = [], calls = [];
  const models = ['H2S', 'H2D', 'X1C'].map(value => ({ value, checked: false }));
  const state = { data: { success: true, printers: clone(printers), recipes: [], runs: [], unconfiguredItems: [] },
    postHandler: null, getError: null, storageFails: false, uuids: 0, confirmed: true, prompts: [], preview: preview(), previewError: null,
    diagnosticNodes: [], printerPanels: [], reviewFields: [] };
  const element = id => {
    if (mode === 'summary' && /^fdmRecipe|^fdmUnconfigured/.test(id)) return null;
    if (mode === 'setup' && (id === 'fdmPrinterCards' || /^fdmRecipe|^fdmUnconfigured/.test(id))) return null;
    if (!elements.has(id)) elements.set(id, { id, textContent: '', innerHTML: '', value: '', checked: true,
      hidden: false, disabled: false, dataset: {}, style: {}, listeners: new Map(), attributes: {},
      addEventListener(type, callback) { this.listeners.set(type, callback); },
      setAttribute(key, value) { this.attributes[key] = value; }, contains(node) { return Boolean(node); }, scrollIntoView() {} });
    return elements.get(id);
  };
  const response = (body, status = 200) => ({ ok: status >= 200 && status < 300, status, json: async () => clone(body) });
  class FakeDate extends Date { constructor(value) { super(value === undefined ? timestamp : value); } static now() { return Date.parse(timestamp); } }
  const context = vm.createContext({ console, Date: FakeDate, URL, Map, Set,
    document: { body: { dataset: { fdmPrintersMode: mode, fdmDispatchFlow: dispatchFlow } }, hidden: false, getElementById: element,
      querySelector: () => null, querySelectorAll: selector => selector === '[name="fdmRecipeModel"]' ? models
        : selector === '[data-fdm-debug-only]' ? state.diagnosticNodes : selector === '[data-fdm-printer-panel]' ? state.printerPanels
          : selector === '[data-fdm-review-field]' ? state.reviewFields : [],
      addEventListener: (name, callback) => documentEvents.set(name, callback) },
    window: { location: { href: locationHref }, confirm: text => { state.prompts.push(text); return state.confirmed; },
      crypto: { randomUUID: () => `00000000-0000-4000-8000-${String(++state.uuids).padStart(12, '0')}` },
      localStorage: { getItem: key => storage.get(key), setItem: (key, value) => {
        if (state.storageFails) throw new Error('Storage full'); storage.set(key, value);
      } }, setTimeout: callback => { timers.push(callback); return timers.length; }, clearTimeout() {} },
    fetch: async (url, options = {}) => {
      const call = { url, method: options.method || 'GET', ...(options.body ? { body: JSON.parse(options.body) } : {}) };
      calls.push(call);
      if (call.method === 'GET') {
        if (state.getError) throw new Error(state.getError);
        if (url.endsWith('/next-review')) {
          if (state.previewError) throw new Error(state.previewError);
          return response({ success: true, review: clone(state.preview) });
        }
        return response(state.data);
      }
      if (state.postHandler) return state.postHandler(call, response);
      if (url.endsWith('/next-review')) return response({ success: true, review: { id: 'saved-review', printerId: 'test-h2s', cycleId: 'test-cycle-1' } });
      if (url.endsWith('/clear-finished')) {
        state.data.printers[0] = { ...state.data.printers[0], cycleId: 'cleared-cycle', activeRun: null };
        return response({ success: true, clearedOnly: true, run: null, printer: state.data.printers[0] });
      }
      return response({ success: true, requestId: 'request-1', cycleId: 'test-cycle-1', command: { id: 'command-1' },
        run: { id: 'next-run' }, printer: state.data.printers[0], message: 'One compatible print was queued.' });
    },
  });
  vm.runInContext(source, context);
  const run = code => vm.runInContext(code, context);
  const approveReview = () => run(`fdmPrinterUi.reviews.set("test-h2s", { data: ${JSON.stringify(state.preview)},
    recipeId: "recipe-1",mode:"single_colour",filamentSlotKey:"0:0",filamentSlotVerified:true,singleColourPlateConfirmed:true,colour:"Black",colourHex:"#000000",materialConfirmed:true,bedClear:true,reviewId:"review-1",stale:false });`);
  return { state, calls, models, timers, documentEvents, element, storage, context, run,
    approveReview,
    async refresh() { await run('fdmRefreshPrinters()'); if (mode !== 'setup' && reviewReady && !run('fdmPrinterUi.reviews.has("test-h2s")')) approveReview(); },
    fillRecipe(value = recipe()) {
      run(`fdmOpenRecipe(${JSON.stringify(value)});`);
      return value;
    },
  };
}

function visiblePrinterMarkup(html) {
  // Treat hidden diagnostic components as the browser does, including nested
  // markup. This avoids counting an invisible raw ID as operator-facing text.
  const hidden = /<(div|span|p)\b(?=[^>]*data-fdm-debug-only)(?=[^>]*\bhidden\b)[^>]*>/i;
  let found;
  while ((found = hidden.exec(html))) {
    const tags = new RegExp(`<\\/?${found[1]}\\b[^>]*>`, 'gi');
    tags.lastIndex = found.index + found[0].length;
    let depth = 1, end;
    while (depth && (end = tags.exec(html))) depth += /^<\//.test(end[0]) ? -1 : 1;
    assert.equal(depth, 0, 'diagnostic markup is balanced');
    html = html.slice(0, found.index) + html.slice(tags.lastIndex);
  }
  return html;
}

test('simple printer view keeps the job, colour and ETA while hiding diagnostic IDs and file details', async () => {
  const f = fixture({ mode: 'summary', printers: [printer({ activeRun: { id: 'raw-run-uuid', state: 'running',
    recipe: recipe({ sku: 'SIDEWINDER-GLK', title: 'Sidewinder', sourceFileName: 'raw-checksum-file.gcode.3mf',
      selectedVariant: { variantTitle: 'Tan' } }) }, status: { state: 'printing', observedAt: timestamp,
    jobKey: 'raw-job-uuid', progress: 25, remainingSeconds: 79 * 60, lanConnected: true, developerModeConfirmed: true,
    dispatchEnabled: true, controllerAvailable: true, controllerOwner: 'Development' } })] });
  await f.refresh(); const html = f.element('fdmPrinterCards').innerHTML, visible = visiblePrinterMarkup(html);
  assert.match(visible, /Test H2S|printing/); assert.match(visible, /SIDEWINDER-GLK · Tan/);
  assert.match(visible, /25% · about 1h 19m remaining/);
  assert.doesNotMatch(visible, /LAN connected|Developer confirmed|Controlled by|raw-run-uuid|raw-job-uuid|raw-checksum-file|test-bridge|Printer settings/);
  assert.match(html, /data-fdm-debug-only hidden/); assert.match(html, /raw-job-uuid/);
  assert.equal(f.run('fdmPrinterUi.debug'), false);
  assert.ok(f.calls.every(call => call.method === 'GET'));
});

test('Debug mode switches presentation in place, preserves edits and fold choices, and persists only its boolean', async () => {
  const f = fixture({ dispatchFlow: 'automatic', reviewReady: false }); f.state.preview = automaticPreview(); await f.refresh();
  const diagnostic = { hidden: true }, panel = { dataset: { fdmPrinterPanel: 'off-printer' }, open: false };
  f.state.diagnosticNodes.push(diagnostic); f.state.printerPanels.push(panel);
  f.run('fdmPrinterUi.printerPanels.set("off-printer", false); fdmInitializeDebugMode()');
  const original = f.element('fdmPrinterCards').innerHTML, calls = f.calls.length;
  f.element('fdmRecipeTitle').value = 'Unsaved recipe';
  f.context.document.activeElement = { value: '3', dataset: { fdmFailureField: 'goodQuantity' }, type: 'number' };
  f.element('fdmPrintersDebug').listeners.get('click')();
  assert.equal(f.run('fdmPrinterUi.debug'), true); assert.equal(diagnostic.hidden, false); assert.equal(panel.open, true);
  assert.equal(f.element('fdmPrintersDebug').attributes['aria-pressed'], 'true');
  assert.equal(f.element('fdmPrinterCards').innerHTML, original, 'switching does not rebuild any form');
  assert.equal(f.context.document.activeElement.value, '3'); assert.equal(f.element('fdmRecipeTitle').value, 'Unsaved recipe');
  assert.equal(f.calls.length, calls, 'the Debug switch makes no server or printer request');
  f.run('fdmRememberPrinterPanel({target:{tagName:"DETAILS",dataset:{fdmPrinterPanel:"off-printer"},open:true}})');
  assert.equal(f.run('fdmPrinterUi.printerPanels.get("off-printer")'), false, 'debug expansion does not replace the operator’s normal fold choice');
  assert.deepEqual([...f.storage.entries()], [['fdmPrinters.debug.v1', 'true']]);
  const restored = fixture({ storage: f.storage }); await restored.refresh();
  assert.equal(restored.run('fdmPrinterUi.debug'), true);
  assert.doesNotMatch(restored.element('fdmPrinterCards').innerHTML, /data-fdm-debug-only hidden/);
  f.element('fdmPrintersDebug').listeners.get('click')();
  assert.equal(diagnostic.hidden, true); assert.equal(panel.open, false);
  assert.equal(f.element('fdmPrintersDebug').attributes['aria-pressed'], 'false');
});

test('Debug mode works without storage and critical blockers and required AMS choices remain in simple view', async () => {
  const f = fixture({ dispatchFlow: 'automatic', reviewReady: false });
  f.state.preview = automaticPreview({ startNext: { filamentOptions: [{ recipeId: 'recipe-1', requiresMapping: true,
    requiredFilaments: [{ filamentIndex: 1, label: 'Black PLA', choices: [feed(), feed({ slotId: 1 })] }] }] } });
  await f.refresh(); const visible = visiblePrinterMarkup(f.element('fdmPrinterCards').innerHTML);
  assert.match(visible, /Choose an AMS slot/); assert.match(visible, /autoFilamentRoute:1/);
  assert.match(visible, /Choose the AMS slot for each file filament/);
  f.state.storageFails = true; f.run('fdmToggleDebugMode()'); assert.equal(f.run('fdmPrinterUi.debug'), true);
  f.run('fdmToggleDebugMode()'); assert.equal(f.run('fdmPrinterUi.debug'), false);
  assert.ok(f.calls.every(call => call.method === 'GET'));
  const failed = fixture({ printers: [failurePrinter()] }); await failed.refresh();
  const recovery = visiblePrinterMarkup(failed.element('fdmPrinterCards').innerHTML);
  assert.match(recovery, /Good parts recovered|good parts/i); assert.match(recovery, /Retry|Return remaining parts/i);
});

test('simple automatic mode retains one concise bed-clear instruction and hides verbose ready help', async () => {
  const f = fixture({ dispatchFlow: 'automatic', reviewReady: false }); f.state.preview = automaticPreview(); await f.refresh();
  const visible = visiblePrinterMarkup(f.element('fdmPrinterCards').innerHTML);
  assert.match(visible, /Clear the bed before printing\./);
  assert.doesNotMatch(visible, /The selected job will be sent and started automatically|Reload print request|Change recipe setup|No slicing needed|test-part\.3mf/);
  assert.match(visible, /PRINT NEXT/); assert.match(visible, /TEST-PART/);
});

test('simple view keeps uncertain-request recovery and required recipe inputs available', async () => {
  const f = fixture({ dispatchFlow: 'automatic', reviewReady: false }); f.state.preview = automaticPreview(); await f.refresh();
  f.run('fdmPrinterUi.receipts.set(fdmCycleKey(fdmPrinterUi.printers[0]), { phase:"uncertain",sendOnly:true,message:"Check the previous request" }); fdmRenderPrinters()');
  const visible = visiblePrinterMarkup(f.element('fdmPrinterCards').innerHTML);
  assert.match(visible, /Check the previous request/); assert.match(visible, /Reload print request/);
  f.fillRecipe();
  assert.equal(f.element('fdmRecipeEditor').hidden, false);
  assert.equal(f.element('fdmRecipeSourceUrl').hidden, false);
  assert.equal(f.element('fdmRecipeSourceName').hidden, false);
  assert.equal(f.element('fdmRecipeQuantity').hidden, false);
  assert.ok(f.calls.every(call => call.method === 'GET'));
});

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

test('remaining time uses hours and minutes on both the FDM queue and printer dashboard', async () => {
  for (const mode of ['dashboard', 'summary']) {
    const f = fixture({ mode });
    for (const [seconds, label] of [[79 * 60, '1h 19m'], [59 * 60, '59m'], [60 * 60, '1h 0m'],
      [121 * 60, '2h 1m'], [59 * 60 + 1, '1h 0m'], [1, '1m']]) {
      f.state.data.printers[0].status = { state: 'printing', observedAt: timestamp, progress: 25, remainingSeconds: seconds };
      await f.refresh();
      assert.ok(f.element('fdmPrinterCards').innerHTML.includes(`about ${label} remaining`));
    }
    for (const seconds of [undefined, null, 0, -60, 'unknown']) {
      f.state.data.printers[0].status.remainingSeconds = seconds;
      await f.refresh();
      assert.doesNotMatch(f.element('fdmPrinterCards').innerHTML, /about .* remaining/);
    }
    assert.ok(f.calls.every(call => call.method === 'GET'));
  }
});

test('recorded failure history is available in Debug mode with recovered quantities and safely escaped reasons', async () => {
  const f = fixture({ debug: true });
  f.state.data.runs = [{ id: 'failed-run', printerId: 'test-h2s', state: 'cleared', failedAt: timestamp,
    failedBy: 'Operator', failureAction: 'requeue', goodQuantity: 1, failureReason: '<img src=x onerror=alert(1)>',
    recipe: { title: 'Test plate', quantityPerPlate: 5, selectedVariant: { variantTitle: 'Black' } } }];
  await f.refresh();
  const html = f.element('fdmPrinterCards').innerHTML;
  assert.match(html, /Recent failed prints/);
  assert.match(html, /1 good parts recovered/);
  assert.match(html, /Remaining parts returned to queue/);
  assert.match(html, /Test plate · 5 parts · Black/);
  assert.match(html, /&lt;img/); assert.doesNotMatch(html, /<img/);
  assert.ok(f.calls.every(call => call.method === 'GET'));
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
  assert.deepEqual(post.body, { expectedCycle: 'test-cycle-1', idempotencyKey: '00000000-0000-4000-8000-000000000001',
    reviewId: 'review-1', bedClear: true });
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
  await first.run('fdmClearFinishedPlate("test-h2s", "test-cycle-1")');
  const original = first.calls.find(call => call.method === 'POST').body;
  const reloaded = fixture({ printers: [failed], storage: first.storage });
  reloaded.run('fdmReadReceipts()'); await reloaded.refresh();
  assert.equal(reloaded.calls.length, 1);
  reloaded.run('fdmPrinterUi.goodQuantities.set(fdmCycleKey(fdmPrinterUi.printers[0]), "3");');
  await reloaded.run('fdmClearFinishedPlate("test-h2s", "test-cycle-1")');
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
  second.approveReview();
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

test('unavailable printers follow controllable printers as compact native disclosure rows', async () => {
  const available = { state: 'idle', observedAt: timestamp, lanConnected: true, developerModeConfirmed: true,
    printingEnabled: true, dispatchEnabled: true, controllerAvailable: true };
  const rows = [
    printer({ id: 'off-a', name: 'Off A', enabled: false, activeRun: null, status: { ...available, developerModeConfirmed: false, dispatchEnabled: false } }),
    printer({ id: 'ready-b', name: 'Ready B', activeRun: null, status: available }),
    printer({ id: 'busy-c', name: 'Busy C', activeRun: null, status: { ...available, state: 'printing' } }),
    printer({ id: 'off-d', name: 'Off D', enabled: false, activeRun: null, status: available }),
  ];
  const f = fixture({ mode: 'summary', printers: rows }); await f.refresh();
  const html = f.element('fdmPrinterCards').innerHTML;
  assert.deepEqual([...html.matchAll(/data-fdm-printer="([^"]+)"/g)].map(match => match[1]), ['ready-b', 'busy-c', 'off-a', 'off-d']);
  assert.deepEqual(f.run('fdmPrinterUi.printers.map(printer => printer.id)').join(','), 'off-a,ready-b,busy-c,off-d', 'display sorting leaves queue data unchanged');
  assert.match(html, /<details[^>]*data-fdm-printer-panel="off-a"><summary/);
  assert.match(html, /<details[^>]*data-fdm-printer-panel="off-d"><summary/);
  assert.doesNotMatch(html, /data-fdm-printer-panel="(?:ready-b|busy-c)"/);
  assert.doesNotMatch(html, /data-fdm-printer-panel="off-a"[^>]* open/);
  assert.match(html, /fdm-printer-panel__identity"><strong>Off A<\/strong>/);
  assert.match(html, /Disabled in this queue/);
  assert.ok(f.calls.every(call => call.method === 'GET'));
});

test('operator expansion and collapse of an unavailable printer survives status polling', async () => {
  const f = fixture({ printers: [printer({ enabled: false, activeRun: null })] }); await f.refresh();
  f.run('fdmRememberPrinterPanel({ target: { tagName: "DETAILS", dataset: { fdmPrinterPanel: "test-h2s" }, open: true } })');
  await f.refresh(); await f.refresh();
  assert.match(f.element('fdmPrinterCards').innerHTML, /<details[^>]*data-fdm-printer-panel="test-h2s" open><summary/);
  assert.match(f.element('fdmPrinterCards').innerHTML, /Printer settings|Current job/);
  f.run('fdmRememberPrinterPanel({ target: { tagName: "DETAILS", dataset: { fdmPrinterPanel: "test-h2s" }, open: false } })');
  await f.refresh();
  assert.match(f.element('fdmPrinterCards').innerHTML, /<details[^>]*data-fdm-printer-panel="test-h2s"><summary/);
  assert.ok(f.calls.every(call => call.method === 'GET'));
});

test('unavailable printers with app jobs, failures or unresolved requests stay fully visible', async () => {
  for (const state of ['queued', 'preparing', 'sent', 'running', 'paused', 'unknown', 'finished', 'failed', 'awaiting_start']) {
    const f = fixture({ printers: [printer({ enabled: false, activeRun: { id: 'active-job', state, recipe: recipe() } })] });
    await f.refresh();
    assert.doesNotMatch(f.element('fdmPrinterCards').innerHTML, /data-fdm-printer-panel="test-h2s"/, state);
    assert.match(f.element('fdmPrinterCards').innerHTML, /Current job/);
    assert.ok(f.calls.every(call => call.method === 'GET'));
  }
  const f = fixture({ printers: [printer({ enabled: false, activeRun: null })] }); await f.refresh();
  f.run('fdmPrinterUi.receipts.set(fdmCycleKey(fdmPrinterUi.printers[0]), { printerId:"test-h2s",cycleId:"test-cycle-1",phase:"uncertain" }); fdmRenderPrinters()');
  assert.doesNotMatch(f.element('fdmPrinterCards').innerHTML, /data-fdm-printer-panel="test-h2s"/);
  f.run('fdmPrinterUi.receipts.clear(); fdmPrinterUi.printers[0].status.state="failed"; fdmRenderPrinters()');
  assert.doesNotMatch(f.element('fdmPrinterCards').innerHTML, /data-fdm-printer-panel="test-h2s"/);
  f.run('fdmPrinterUi.printers[0].status.state="idle"; fdmPrinterUi.reviews.set("test-h2s", { error:"Read failed" }); fdmRenderPrinters()');
  assert.doesNotMatch(f.element('fdmPrinterCards').innerHTML, /data-fdm-printer-panel="test-h2s"/);
});

test('compact unavailable rows keep native keyboard disclosure semantics and escape their labels', async () => {
  const f = fixture({ mode: 'summary', printers: [printer({ enabled: false, activeRun: null, name: '<img src=x onerror=alert(1)>' })] });
  await f.refresh(); const html = f.element('fdmPrinterCards').innerHTML;
  assert.match(html, /<details[^>]*><summary class="fdm-printer-panel__summary">/);
  assert.match(html, /&lt;img src=x onerror=alert\(1\)&gt;/);
  assert.doesNotMatch(html, /<img|tabindex="-1"|role="button"|data-fdm-clear-next/);
  assert.ok(f.calls.every(call => call.method === 'GET'));
});

test('printer cards distinguish live LAN/developer access from queue enablement', async () => {
  const status = { state: 'idle', observedAt: timestamp, lanConnected: true, developerModeConfirmed: true,
    printingEnabled: true, dispatchEnabled: true, controllerAvailable: true };
  const f = fixture({ debug: true, printers: [printer({ status })] }); await f.refresh();
  let html = f.element('fdmPrinterCards').innerHTML;
  assert.match(html, /data-fdm-mode="lan" data-tone="ready">LAN connected/);
  assert.match(html, /data-fdm-mode="developer" data-tone="ready">Developer confirmed/);
  assert.match(html, /data-fdm-mode="control" data-tone="ready">Remote printing enabled/);
  assert.doesNotMatch(html, /Printer control available/);
  f.state.data.printers[0].enabled = false;
  await f.refresh(); html = f.element('fdmPrinterCards').innerHTML;
  assert.match(html, /data-fdm-mode="developer" data-tone="ready">Developer confirmed/);
  assert.match(html, /data-fdm-mode="control" data-tone="unavailable">Disabled in this queue/);
  assert.match(html, /data-fdm-clear-next="test-h2s"[^>]*disabled/);
  assert.ok(f.calls.every(call => call.method === 'GET'));
});

test('monitoring-only modes cannot start a print despite an optimistic server preview', async () => {
  for (const fields of [{ developerModeConfirmed: false }, { printingEnabled: false }, { dispatchEnabled: false }, { lanConnected: false }]) {
    const f = fixture({ dispatchFlow: 'automatic', reviewReady: false, printers: [printer({ status: { state: 'idle', observedAt: timestamp,
      lanConnected: true, developerModeConfirmed: true, printingEnabled: true, dispatchEnabled: true, ...fields } })] });
    f.state.preview = automaticPreview();
    await f.refresh();
    assert.equal(f.run('fdmAutomaticControl(fdmPrinterUi.printers[0]).enabled'), false);
    assert.doesNotMatch(f.element('fdmPrinterCards').innerHTML, /data-fdm-mode="control" data-tone="ready"/);
    await f.run('fdmSendNextToPrinter("test-h2s", "test-cycle-1")');
    assert.ok(f.calls.every(call => call.method === 'GET'));
  }
});

test('stale and unknown mode evidence is never shown as confirmed LAN/developer access', async () => {
  const legacy = fixture({ debug: true }); await legacy.refresh();
  assert.match(legacy.element('fdmPrinterCards').innerHTML, /LAN unconfirmed/);
  assert.match(legacy.element('fdmPrinterCards').innerHTML, /Developer unconfirmed/);
  const f = fixture({ debug: true, mode: 'summary', printers: [printer({ status: { state: 'finished', observedAt: '2026-12-15T11:58:00.000Z',
    lanConnected: true, developerModeConfirmed: true, printingEnabled: true, dispatchEnabled: true } })] });
  await f.refresh(); const html = f.element('fdmPrinterCards').innerHTML;
  assert.match(html, /LAN status stale/); assert.match(html, /Developer status unconfirmed/);
  assert.doesNotMatch(html, /data-tone="ready"|data-fdm-clear-next/);
  assert.ok(f.calls.every(call => call.method === 'GET'));
});

test('printer setup shows actual mode evidence separately from its queue toggle', async () => {
  const f = fixture({ mode: 'setup', printers: [printer({ status: { state: 'idle', observedAt: timestamp,
    lanConnected: true, developerModeConfirmed: false, printingEnabled: true, dispatchEnabled: false } })] });
  await f.refresh(); const html = f.element('fdmSetupPrinterList').innerHTML;
  assert.match(html, /Enabled in this queue/); assert.match(html, /Developer not confirmed/);
  assert.match(html, /Monitoring only/); assert.match(html, /Remote printing unavailable/);
  assert.doesNotMatch(html, /Dispatch enabled|Remote printing enabled/);
  assert.ok(f.calls.every(call => call.method === 'GET'));
});

test('disabled queue printers cannot transfer files even if their preview says send is allowed', async () => {
  const f = fixture({ dispatchFlow: 'printer_screen', reviewReady: false, printers: [printer({ enabled: false })] });
  f.state.preview = handoffPreview(); await f.refresh();
  await f.run('fdmSendNextToPrinter("test-h2s", "test-cycle-1")');
  assert.ok(f.calls.every(call => call.method === 'GET'));
  assert.match(f.element('fdmPrinterCards').innerHTML, /Disabled in this queue/);
});

test('a foreign shared controller is visible and prevents Clear & Next even with an old enabled response', async () => {
  const f = fixture({ debug: true, printers: [printer({ status: { state: 'idle', observedAt: timestamp,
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
  const f = fixture({ debug: true, mode: 'summary', printers: [printer({ status: { state: 'idle', observedAt: timestamp,
    controllerAvailable: false, controllerOwner: '<img src=x onerror=alert(1)>' } })] });
  await f.refresh();
  const html = f.element('fdmPrinterCards').innerHTML;
  assert.match(html, /Controlled by &lt;img src=x onerror=alert\(1\)&gt;/);
  assert.doesNotMatch(html, /<img|data-fdm-clear-next|data-fdm-reconcile/);
  assert.ok(f.calls.every(call => call.method === 'GET'));
  const legacy = fixture({ debug: true }); await legacy.refresh();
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
    await f.run('fdmClearFinishedPlate("test-h2s", "test-cycle-1")');
    assert.ok(f.calls.every(call => call.method === 'GET'));
  }
  f.run('fdmPrinterUi.goodQuantities.set(fdmCycleKey(fdmPrinterUi.printers[0]), "0");');
  await f.run('fdmClearFinishedPlate("test-h2s", "test-cycle-1")');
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

test('recipe setup uses agreed workshop defaults but still requires a printer type and saves no start command', async () => {
  const f = fixture(); f.run('fdmOpenRecipe({}, {sku:"TEST-PART",title:"Test part",sourceType:"catalog"})');
  assert.equal(f.element('fdmRecipeNozzle').value, '.4');
  assert.equal(f.element('fdmRecipeMaterial').value, 'PLA Basic');
  assert.equal(f.element('fdmRecipeProcess').value, '@workshop-default');
  assert.equal(f.element('fdmRecipeFilament').value, '@workshop-default');
  assert.equal(f.element('fdmRecipeAdvanced').open, false);
  assert.ok(f.models.every(model => !model.checked));
  assert.equal(f.element('fdmRecipeAllowOverstock').checked, true, 'new catalogue recipes permit full-plate extras');
  const valid = f.fillRecipe(); await f.run('fdmSaveRecipe()');
  const post = f.calls.find(call => call.method === 'POST');
  assert.equal(post.url, '/api/fdm/recipes');
  assert.deepEqual(post.body, { ...valid, allowOverstock: false, layoutMode: 'saved_plate' });
  assert.equal(f.calls.filter(call => call.method === 'POST').length, 1);
  assert.doesNotMatch(f.calls.map(call => call.url).join(' '), /clear-next|\/stage/);
  assert.match(f.element('fdmRecipeStatus').textContent, /Recipe saved.*waits for an operator/);
});

test('catalogue overstock permission is explicit in recipe setup and preserves saved choices', async () => {
  const f = fixture();
  for (const allowOverstock of [false, true]) {
    f.fillRecipe(recipe({ allowOverstock }));
    assert.equal(f.element('fdmRecipeAllowOverstock').disabled, false);
    assert.equal(f.element('fdmRecipeAllowOverstock').checked, allowOverstock);
    assert.equal(f.run('fdmRecipePayload().allowOverstock'), allowOverstock);
  }
  f.element('fdmRecipeAllowOverstock').checked = false;
  await f.run('fdmSaveRecipe()');
  assert.equal(f.calls.find(call => call.method === 'POST').body.allowOverstock, false);
  assert.ok(f.calls.filter(call => call.method === 'POST').every(call => call.url === '/api/fdm/recipes'));
  const html = fs.readFileSync(path.join(__dirname, '../../frontend/public/fdm_printers.html'), 'utf8');
  assert.match(html, /id="fdmRecipeAllowOverstock"[^>]*type="checkbox"/);
  assert.match(html, /Allow extra full-plate parts to go to overstock/);
});

test('recipe filenames are read-only and a pasted Drive link supplies the name without changing recipe edits', async () => {
  const f = fixture(); f.fillRecipe();
  assert.equal(f.element('fdmRecipeSourceName').readOnly, true);
  assert.equal(f.element('fdmRecipeSourceName').required, false);
  assert.equal(f.element('fdmRecipeSourceName').attributes['aria-readonly'], 'true');
  const html = fs.readFileSync(path.join(__dirname, '../../frontend/public/fdm_printers.html'), 'utf8');
  assert.match(html, /id="fdmRecipeSourceName"[^>]*\breadonly\b/);
  assert.match(html, /id="fdmRecipeSourceStatus"[^>]*aria-live="polite"/);
  f.run('fdmInitializePrinters()');
  const input = f.element('fdmRecipeSourceUrl');
  input.value = 'https://drive.google.com/file/d/new-source-file/view';
  f.element('fdmRecipeTitle').value = 'Operator title';
  f.element('fdmRecipeQuantity').value = '3';
  input.listeners.get('input')();
  assert.equal(f.element('fdmRecipeSourceName').value, '', 'a changed link cannot retain an old name');
  let finish;
  f.state.postHandler = (_call, response) => new Promise(resolve => { finish = () => resolve(response({ success: true,
    file: { name: 'Actual Drive file.3mf' } })); });
  const pending = input.listeners.get('change')();
  await input.listeners.get('blur')();
  assert.match(f.element('fdmRecipeSourceStatus').textContent, /Reading file name from Google Drive/);
  assert.equal(f.calls.filter(call => call.method === 'POST').length, 1, 'change and blur share an active lookup');
  finish(); await pending;
  assert.equal(f.element('fdmRecipeSourceName').value, 'Actual Drive file.3mf');
  assert.equal(f.element('fdmRecipeSourceStatus').dataset.type, 'success');
  await f.refresh();
  assert.equal(f.element('fdmRecipeTitle').value, 'Operator title');
  assert.equal(f.element('fdmRecipeQuantity').value, '3');
  assert.equal(f.models.find(model => model.value === 'H2S').checked, true);
  const post = f.calls.find(call => call.method === 'POST');
  assert.equal(post.url, '/api/fdm/recipes/source-file');
  assert.deepEqual(post.body, { sourceFileUrl: input.value });
  assert.ok(f.calls.every(call => call.method === 'GET' || call.url === '/api/fdm/recipes/source-file'));
});

test('a late filename lookup cannot overwrite a newer link or a different open recipe', async () => {
  const f = fixture(); f.fillRecipe();
  const finish = new Map();
  f.state.postHandler = (call, response) => new Promise(resolve => {
    finish.set(call.body.sourceFileUrl, name => resolve(response({ success: true, file: { name } })));
  });
  const firstUrl = 'https://drive.google.com/file/d/first-source-file/view';
  const secondUrl = 'https://drive.google.com/file/d/second-source-file/view';
  f.element('fdmRecipeSourceUrl').value = firstUrl;
  const first = f.run('fdmLookupRecipeSource()');
  f.element('fdmRecipeSourceUrl').value = secondUrl;
  const second = f.run('fdmLookupRecipeSource()');
  finish.get(secondUrl)('Second actual.3mf'); await second;
  finish.get(firstUrl)('First outdated.3mf'); await first;
  assert.equal(f.element('fdmRecipeSourceName').value, 'Second actual.3mf');
  f.element('fdmRecipeSourceUrl').value = firstUrl;
  const oldEditor = f.run('fdmLookupRecipeSource()');
  f.fillRecipe(recipe({ id: 'other-recipe', sourceFileName: 'Other recipe.3mf' }));
  finish.get(firstUrl)('Old editor.3mf'); await oldEditor;
  assert.equal(f.element('fdmRecipeSourceName').value, 'Other recipe.3mf');
  assert.equal(f.element('fdmRecipeSourceUrl').value, recipe().sourceFileUrl);
});

test('filename lookup shows Drive permission errors and rejects a non-Drive link without requesting a print', async () => {
  const f = fixture(); f.fillRecipe();
  f.element('fdmRecipeSourceUrl').value = 'https://drive.google.com/file/d/private-source-file/view';
  f.state.postHandler = (_call, response) => response({ success: false, code: 'FDM_SOURCE_FILE_UNAVAILABLE',
    error: 'The app cannot read this Google Drive file. Share it with the app.' }, 422);
  await f.run('fdmLookupRecipeSource()');
  assert.equal(f.element('fdmRecipeSourceName').value, '');
  assert.match(f.element('fdmRecipeSourceStatus').textContent, /Share it with the app/);
  assert.equal(f.element('fdmRecipeSourceStatus').dataset.type, 'error');
  f.element('fdmRecipeSourceUrl').value = 'https://example.com/part.3mf';
  await f.run('fdmLookupRecipeSource()');
  assert.match(f.element('fdmRecipeSourceStatus').textContent, /HTTPS Google Drive file link/);
  assert.equal(f.calls.length, 1);
  assert.equal(f.calls[0].url, '/api/fdm/recipes/source-file');
});

test('paste and save works before filename lookup finishes and uses the server-resolved display name', async () => {
  const f = fixture(); f.fillRecipe();
  f.element('fdmRecipeSourceUrl').value = 'https://drive.google.com/file/d/pasted-source-file/view';
  f.element('fdmRecipeRepeatOriented').checked = true;
  let finishLookup;
  f.state.postHandler = (call, response) => call.url.endsWith('/source-file')
    ? new Promise(resolve => { finishLookup = () => resolve(response({ success: true, file: { name: 'Outdated lookup.3mf' } })); })
    : response({ success: true, recipe: { sourceFileName: 'Resolved on save.3mf' } });
  const pending = f.run('fdmLookupRecipeSource()');
  await f.run('fdmSaveRecipe()');
  const saved = f.calls.find(call => call.url === '/api/fdm/recipes');
  assert.ok(saved, 'saving does not depend on a separate metadata request completing');
  assert.equal(saved.body.sourceFileName, '');
  assert.equal(saved.body.layoutMode, 'repeat_oriented');
  assert.equal(f.element('fdmRecipeSourceName').value, 'Resolved on save.3mf');
  finishLookup(); await pending;
  assert.equal(f.element('fdmRecipeSourceName').value, 'Resolved on save.3mf');
  assert.ok(f.calls.every(call => call.method === 'GET' || ['/api/fdm/recipes/source-file', '/api/fdm/recipes'].includes(call.url)));
});

test('new recipes require a selected SKU or uploaded job and keep that identity locked', async () => {
  const f = fixture();
  f.run('fdmOpenRecipe()');
  assert.equal(f.run('fdmPrinterUi.recipeIdentity'), null);
  assert.match(f.element('fdmRecipeStatus').textContent, /Choose a queued SKU or uploaded file job/);
  f.element('fdmRecipeSku').value = 'MADE-UP';
  await f.run('fdmSaveRecipe()');
  assert.equal(f.calls.length, 0);
  f.fillRecipe();
  assert.equal(f.element('fdmRecipeSku').readOnly, true);
  assert.equal(f.element('fdmRecipeSku').attributes['aria-readonly'], 'true');
  assert.equal(f.element('fdmRecipeSku').value, 'TEST-PART');
  f.element('fdmRecipeSku').value = 'OTHER-PART';
  await f.run('fdmSaveRecipe()');
  assert.equal(f.calls.length, 0);
  assert.match(f.element('fdmRecipeStatus').textContent, /selected recipe part cannot be changed/);
  f.element('fdmRecipeSku').value = 'TEST-PART';
  f.element('fdmRecipeQueueItemId').value = '99';
  await f.run('fdmSaveRecipe()');
  assert.equal(f.calls.length, 0, 'a hidden job ID cannot retarget the selected SKU');
});

test('a recipe needs exactly one printer type, including when editing old shared-model recipes', async () => {
  const f = fixture();
  f.fillRecipe(recipe({ compatibleModels: ['H2S', 'X1C'] }));
  assert.ok(f.models.every(model => !model.checked));
  assert.match(f.element('fdmRecipeStatus').textContent, /Choose the one printer type/);
  await f.run('fdmSaveRecipe()');
  assert.match(f.element('fdmRecipeStatus').textContent, /Choose one printer type/);
  assert.equal(f.calls.length, 0);
  f.models[0].checked = true; f.models[2].checked = true;
  await f.run('fdmSaveRecipe()');
  assert.equal(f.calls.length, 0, 'client validation also rejects forged multiple radio selections');
  f.models[0].checked = false;
  await f.run('fdmSaveRecipe()');
  assert.deepEqual(f.calls.find(call => call.method === 'POST').body.compatibleModels, ['X1C']);
});

test('another printer recipe reuses the selected part and requires its own printer type', () => {
  const f = fixture();
  f.run(`fdmAddPrinterRecipe(${JSON.stringify(recipe())})`);
  const newId = f.element('fdmRecipeId').value;
  assert.match(newId, /^[0-9a-f-]{36}$/);
  assert.notEqual(newId, recipe().id);
  assert.equal(f.element('fdmRecipeSku').value, 'TEST-PART');
  assert.equal(f.element('fdmRecipeSku').readOnly, true);
  assert.equal(f.element('fdmRecipeSourceUrl').value, recipe().sourceFileUrl);
  assert.ok(f.models.every(model => !model.checked));
  f.models[2].checked = true;
  const value = clone(f.run('fdmRecipePayload()'));
  assert.equal(value.id, newId);
  assert.equal(value.sku, 'TEST-PART');
  assert.deepEqual(value.compatibleModels, ['X1C']);
  f.run(`fdmAddPrinterRecipe(${JSON.stringify(recipe({ sku: '', queueItemId: 45 }))})`);
  assert.equal(f.element('fdmRecipeSku').value, recipe().title);
  assert.equal(f.element('fdmRecipeQueueItemId').value, 45);
});

test('new selected-context recipes send a stable ID accepted by the recipe endpoint across retries', async () => {
  const f = fixture();
  f.run('fdmOpenRecipe({}, {sku:"TEST-PART",title:"Test part",sourceType:"catalog"})');
  const id = f.element('fdmRecipeId').value;
  assert.match(id, /^[0-9a-f-]{36}$/);
  f.element('fdmRecipeSourceUrl').value = recipe().sourceFileUrl;
  f.element('fdmRecipeSourceName').value = recipe().sourceFileName;
  f.element('fdmRecipeQuantity').value = '1'; f.models[0].checked = true;
  f.state.postHandler = (_call, response) => response({ success: false, error: 'Connection interrupted' }, 503);
  await f.run('fdmSaveRecipe()');
  f.state.postHandler = null;
  await f.run('fdmSaveRecipe()');
  const posts = f.calls.filter(call => call.method === 'POST');
  assert.equal(posts.length, 2);
  assert.ok(posts.every(call => call.url === '/api/fdm/recipes' && call.body.id === id && call.body.sku === 'TEST-PART'));
});

test('saving source or layout edits clears the affected local print approval and bed clearance', async () => {
  for (const field of ['source', 'layout']) {
    const f = fixture(); await f.refresh(); f.fillRecipe();
    if (field === 'source') f.element('fdmRecipeSourceUrl').value = 'https://drive.google.com/file/d/updated-file/view';
    else f.element('fdmRecipeRepeatOriented').checked = true;
    await f.run('fdmSaveRecipe()');
    const review = clone(f.run('fdmPrinterUi.reviews.get("test-h2s")'));
    assert.equal(review.reviewId, null);
    assert.equal(review.bedClear, false);
    assert.equal(review.filamentSlotVerified, false);
    assert.equal(review.materialConfirmed, false);
    assert.equal(review.stale, true);
    assert.match(review.error, /recipe changed.*updated file/);
    assert.equal(f.calls.filter(call => call.method === 'POST').length, 1);
    assert.equal(f.calls.find(call => call.method === 'POST').url, '/api/fdm/recipes');
  }
});

test('recipe layout mode is explicit and old recipes preserve their saved plate layout', () => {
  const f = fixture();
  f.fillRecipe();
  assert.equal(f.element('fdmRecipeRepeatOriented').checked, false);
  assert.equal(f.run('fdmRecipePayload().layoutMode'), 'saved_plate');
  f.element('fdmRecipeRepeatOriented').checked = true;
  assert.equal(f.run('fdmRecipePayload().layoutMode'), 'repeat_oriented');
  f.fillRecipe(recipe({ layoutMode: 'repeat_oriented' }));
  assert.equal(f.element('fdmRecipeRepeatOriented').checked, true);
  f.element('fdmRecipePlate').value = '2';
  assert.throws(() => f.run('fdmRecipePayload()'), /unsliced oriented 3MF on plate 1/);
  f.element('fdmRecipePlate').value = '1';
  f.element('fdmRecipeSourceName').value = 'already-sliced.gcode.3mf';
  assert.throws(() => f.run('fdmRecipePayload()'), /Use the saved layout for sliced files/);
  f.element('fdmRecipeRepeatOriented').checked = false;
  assert.equal(f.run('fdmRecipePayload().layoutMode'), 'saved_plate');
});

test('recipe quantity and plate number limits match the store', () => {
  const f = fixture(); f.fillRecipe();
  f.element('fdmRecipeQuantity').value = '1001';
  assert.throws(() => f.run('fdmRecipePayload()'), /between 1 and 1,000/);
  f.element('fdmRecipeQuantity').value = '1000';
  f.element('fdmRecipePlate').value = '101';
  assert.throws(() => f.run('fdmRecipePayload()'), /plate number from 1 to 100/);
  f.element('fdmRecipePlate').value = '100';
  assert.equal(f.run('fdmRecipePayload().quantityPerPlate'), 1000);
  assert.equal(f.run('fdmRecipePayload().plateIndex'), 100);
});

test('printer setup is separate from operator controls and recipes use required radios and a readonly SKU', () => {
  const html = name => fs.readFileSync(path.join(__dirname, `../../frontend/public/${name}`), 'utf8');
  const dashboard = html('fdm_printers.html'), setup = html('fdm_printer_setup.html');
  assert.match(dashboard, /href="\/fdm_printer_setup\.html"/);
  assert.doesNotMatch(dashboard, /id="fdmPrinterSetup"|id="fdmPrinterForm"|id="fdmBridgeForm"|id="fdmRecipeNew"/);
  assert.match(dashboard, /id="fdmRecipeSku"[^>]+readonly/);
  assert.match(dashboard, /id="fdmRecipeEditor" hidden/);
  assert.equal((dashboard.match(/type="radio" name="fdmRecipeModel" required/g) || []).length, 3);
  assert.doesNotMatch(dashboard, /type="checkbox" name="fdmRecipeModel"/);
  assert.match(dashboard, /id="fdmPrinterCards"/);
  assert.match(setup, /data-fdm-printers-mode="setup"/);
  assert.match(setup, /id="fdmSetupPrinterList"/);
  assert.match(setup, /id="fdmPrinterForm"/);
  assert.match(setup, /id="fdmBridgeForm"/);
  assert.doesNotMatch(setup, /id="fdmPrinterCards"|id="fdmRecipeForm"|fdm-lookahead\.js|data-fdm-clear-next/);
  assert.match(html('fdm_print_queue.html'), /href="\/fdm_printer_setup\.html"/);
});

test('setup loads independently, opens the linked printer and preserves unsaved edits during polling', async () => {
  const f = fixture({ mode: 'setup', dispatchFlow: 'automatic', locationHref: 'https://test.example/fdm_printer_setup.html?printer=test-h2s' });
  f.documentEvents.get('DOMContentLoaded')();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.element('fdmPrinterCards'), null);
  assert.equal(f.element('fdmRecipeForm'), null);
  assert.equal(f.element('fdmPrinterId').value, 'test-h2s');
  assert.equal(f.element('fdmPrinterId').readOnly, true);
  assert.equal(f.element('fdmPrinterName').value, 'Test H2S');
  assert.match(f.element('fdmSetupPrinterList').innerHTML, /data-fdm-edit-printer="test-h2s"/);
  assert.equal(f.element('fdmPrinterForm').listeners.has('submit'), true);
  assert.equal(f.element('fdmBridgeForm').listeners.has('submit'), true);
  assert.ok(f.calls.every(call => call.method === 'GET' && call.url === '/api/fdm/printers'));
  f.element('fdmPrinterName').value = 'Unsaved workshop name';
  await f.refresh();
  assert.equal(f.element('fdmPrinterName').value, 'Unsaved workshop name');
  f.element('fdmSetupPrinterList').listeners.get('click')({ target: {
    closest: selector => selector === '[data-fdm-edit-printer]' ? { dataset: { fdmEditPrinter: 'test-h2s' } } : null,
  } });
  assert.equal(f.element('fdmPrinterName').value, 'Test H2S');
  assert.ok(f.calls.every(call => call.method === 'GET'));
});

test('dashboard settings links open the separate page and setup actions are unavailable on the dashboard', async () => {
  const f = fixture(); await f.refresh();
  assert.match(f.element('fdmPrinterCards').innerHTML, /href="\/fdm_printer_setup\.html\?printer=test-h2s"/);
  assert.doesNotMatch(f.element('fdmPrinterCards').innerHTML, /data-fdm-printer-settings/);
  await f.run('fdmSavePrinter(); fdmCreateBridge();');
  assert.ok(f.calls.every(call => call.method === 'GET'));
  const setup = fixture({ mode: 'setup', locationHref: 'https://test.example/fdm_printer_setup.html?printer=removed-printer' });
  await setup.refresh();
  assert.equal(setup.element('fdmPrinterId').value, '');
  assert.match(setup.element('fdmPrinterSetupStatus').textContent, /no longer configured/);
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
  assert.equal(f.element('fdmRecipeSku').disabled, false);
  assert.equal(f.element('fdmRecipeSku').readOnly, true);
  assert.equal(f.element('fdmRecipeSku').value, 'Test uploaded plate');
  assert.equal(f.element('fdmRecipeQueueItemId').value, 45);
  assert.equal(f.element('fdmRecipeTarget').hidden, false);
  assert.equal(f.element('fdmRecipeAllowOverstock').checked, false);
  assert.equal(f.element('fdmRecipeAllowOverstock').disabled, true);
  f.element('fdmRecipeAllowOverstock').checked = true;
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
  f.run('fdmOpenRecipe({}, {sku:"OTHER-PART",title:"Other part",sourceType:"catalog"})');
  assert.deepEqual(clone(f.run('fdmPrinterUi.editingMappings')), {});
});

test('switching printer type clears old physical extruder and AMS defaults', () => {
  const f = fixture();
  f.fillRecipe(recipe({ compatibleModels: ['H2D'], filamentSlots: [{ amsId: 0, slotId: 2 }], extruderMapping: [1] }));
  assert.deepEqual(clone(f.run('fdmRecipePayload().extruderMapping')), [1]);
  f.models[1].checked = false; f.models[2].checked = true;
  const singleExtruder = clone(f.run('fdmRecipePayload()'));
  assert.equal(singleExtruder.extruderMapping, undefined);
  assert.equal(singleExtruder.filamentSlots, undefined);
  f.models[2].checked = false; f.models[1].checked = true;
  assert.throws(() => f.run('fdmRecipePayload()'), /explicit physical extruder/);
  assert.deepEqual(clone(f.run('fdmPrinterUi.routingRows')), [{ extruder: '', ams: '', tray: '' }]);
});

test('H2D recipes cannot guess filament routing or save incomplete AMS and extruder assignments', async () => {
  const f = fixture(); f.fillRecipe(recipe({ compatibleModels: ['H2D'] }));
  await f.run('fdmSaveRecipe()');
  assert.equal(f.calls.length, 0);
  assert.match(f.element('fdmRecipeStatus').textContent, /explicit physical extruder/);
  f.run('fdmPrinterUi.routingRows = [{extruder:"1",ams:"0",tray:"3"}]');
  await f.run('fdmSaveRecipe()');
  const post = f.calls.find(call => call.method === 'POST');
  assert.deepEqual(post.body.extruderMapping, [1]);
  assert.deepEqual(post.body.filamentSlots, [{ amsId: 0, slotId: 3 }]);
  assert.equal(f.calls.filter(call => call.method === 'POST').length, 1);
});

test('printer registration sends public configuration only and does not start a job', async () => {
  const f = fixture({ mode: 'setup' }); f.run('fdmOpenPrinter()');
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
  const f = fixture({ mode: 'setup' });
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
  assert.doesNotMatch(f.element('fdmSetupPrinterList').innerHTML, /test-pairing-secret/);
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
  await f.run('fdmClearFinishedPlate("test-h2s", "confirmed-cycle")');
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

test('the next request and its full order variants are reviewable before printer setup with the sole recipe defaulted but no print confirmation', async () => {
  const f = fixture({ reviewReady: false, printers: [printer({ enabled: false })] });
  f.state.preview = preview({ printerBlockReason: 'Enable this printer after setup.', target: {
    queueItemId: 17, componentKey: 'root', sku: 'COLOURED-PART', title: 'Coloured part', remaining: 7,
    requestSources: [{ type: 'unpicked', orderId: 'one', orderNumber: 'AT123', quantity: 9, variants: [
      { variantTitle: 'Airtac Green', quantity: 3, context: 'part' },
      { variantTitle: 'Purple', quantity: 3, context: 'parent', sourceSku: 'PARENT' },
      { variantTitle: 'Default Title', quantity: 3 },
    ] }], colourProgress: [{ colour: 'Red', colourHex: '#FF0000', good: 2, reserved: 0 }],
  } });
  await f.refresh(); await f.run('fdmLoadNextReview("test-h2s")');
  const html = f.element('fdmPrinterCards').innerHTML;
  assert.match(html, /COLOURED-PART/); assert.match(html, /AT123<\/strong> ×9/);
  assert.match(html, /Order variants/); assert.match(html, /Airtac Green ×3/); assert.match(html, /Purple ×3 · From PARENT/);
  assert.doesNotMatch(html, /Default Title/);
  assert.match(html, /Red: 2 printed · 0 reserved/); assert.match(html, /Order variants show the full order/);
  assert.match(html, /Choose a recipe…/); assert.match(html, /Choose how to print this file…/);
  assert.equal(f.run('fdmPrinterUi.reviews.get("test-h2s").recipeId'), 'recipe-1');
  assert.equal(f.run('fdmPrinterUi.reviews.get("test-h2s").colour'), '');
  assert.ok(f.calls.every(call => call.method === 'GET'));
});

test('missing recipe setup is tied to the reviewed next part and preserves its order context', async () => {
  const f = fixture({ reviewReady: false }); f.state.preview.recipes = [];
  f.state.preview.target.requestSources = [{ type: 'awaiting', orderId: 'one', orderNumber: 'AT123', quantity: 2 }];
  await f.refresh(); await f.run('fdmLoadNextReview("test-h2s")'); f.run('fdmConfigureNextRecipe("test-h2s")');
  assert.equal(f.element('fdmRecipeSku').value, 'TEST-PART');
  assert.match(f.element('fdmRecipeTarget').textContent, /Next request: TEST-PART · 10 parts still needed/);
  assert.match(f.element('fdmRecipeRequestSources').innerHTML, /AT123/);
  assert.equal(f.element('fdmRecipeQuantity').value, 1, 'a new recipe starts with one unit rather than assuming the whole queue demand fits a plate');
  assert.match(f.element('fdmPrinterCards').innerHTML, /Set up recipe for this part/);
  assert.ok(f.calls.every(call => call.method === 'GET'));
});

test('recipe, verified colour and material must be chosen before saving, and a separate bed check gates the only print request', async () => {
  const f = fixture({ reviewReady: false }); await f.refresh(); await f.run('fdmLoadNextReview("test-h2s")');
  await f.run('fdmSaveNextReview("test-h2s"); fdmClearAndNext("test-h2s","test-cycle-1")');
  assert.ok(f.calls.every(call => call.method === 'GET'));
  f.run('fdmChangeReview("test-h2s","recipeId","recipe-1"); fdmChangeReview("test-h2s","mode","single_colour")');
  await f.run('fdmSaveNextReview("test-h2s")'); assert.ok(f.calls.every(call => call.method === 'GET'));
  f.run('fdmChangeReview("test-h2s","filamentSlotKey","0:0")');
  await f.run('fdmSaveNextReview("test-h2s")'); assert.ok(f.calls.every(call => call.method === 'GET'));
  f.run('fdmChangeReview("test-h2s","filamentSlotVerified",true); fdmChangeReview("test-h2s","singleColourPlateConfirmed",true); fdmChangeReview("test-h2s","materialConfirmed",true)');
  await f.run('fdmSaveNextReview("test-h2s")');
  const saved = f.calls.find(call => call.method === 'POST');
  assert.deepEqual(saved, { url: '/api/fdm/printers/test-h2s/next-review', method: 'POST', body: {
    expectedCycle: 'test-cycle-1', expectedFingerprint: 'test-fingerprint', queueItemId: 17, componentKey: 'root',
    recipeId: 'recipe-1', mode: 'single_colour', colour: 'Black', colourHex: '#000000', quantity: 5, materialConfirmed: true,
    filamentSlot: { amsId: 0, slotId: 0 }, filamentSlotVerified: true, singleColourPlateConfirmed: true,
  } });
  await f.run('fdmClearAndNext("test-h2s","test-cycle-1")');
  assert.equal(f.calls.filter(call => call.method === 'POST').length, 1);
  f.run('fdmChangeReview("test-h2s","bedClear",true)');
  await f.run('fdmClearAndNext("test-h2s","test-cycle-1")');
  const started = f.calls.filter(call => call.method === 'POST').at(-1);
  assert.equal(started.url, '/api/fdm/printers/test-h2s/clear-next');
  assert.equal(started.body.reviewId, 'saved-review'); assert.equal(started.body.bedClear, true);
});

test('unknown loaded colour, an oversized plate or an empty queue prevents review confirmation', async () => {
  for (const value of [preview({ filamentFeeds: [] }), preview({ target: { ...preview().target, remaining: 1 } }), preview({ target: null })]) {
    const f = fixture({ reviewReady: false }); f.state.preview = value;
    await f.refresh(); await f.run('fdmLoadNextReview("test-h2s")');
    f.run('fdmChangeReview("test-h2s","recipeId","recipe-1"); fdmChangeReview("test-h2s","mode","single_colour"); fdmChangeReview("test-h2s","filamentSlotKey","0:0"); fdmChangeReview("test-h2s","filamentSlotVerified",true); fdmChangeReview("test-h2s","singleColourPlateConfirmed",true); fdmChangeReview("test-h2s","materialConfirmed",true)');
    await f.run('fdmSaveNextReview("test-h2s"); fdmClearAndNext("test-h2s","test-cycle-1")');
    assert.ok(f.calls.every(call => call.method === 'GET'));
    assert.match(f.element('fdmPrinterCards').innerHTML, /Waiting for verified loaded PLA AMS slots|more parts than this request needs|No queued FDM request is available/);
  }
});

test('a definitively stale rejected start clears its old receipt and allows a new review without reusing an unissued request', async () => {
  const f = fixture(); await f.refresh();
  f.state.postHandler = (_call, response) => response({ success: false, code: 'FDM_REVIEW_STALE', error: 'The next job changed.' }, 409);
  await f.run('fdmClearAndNext("test-h2s","test-cycle-1")');
  const rejectedKey = f.calls.find(call => call.method === 'POST').body.idempotencyKey;
  assert.equal(f.run('fdmPrinterUi.receipts.size'), 0);
  assert.match(f.element('fdmPrinterCards').innerHTML, /Reload the next request/);
  f.state.postHandler = null; await f.run('fdmLoadNextReview("test-h2s")');
  f.run('fdmChangeReview("test-h2s","recipeId","recipe-1"); fdmChangeReview("test-h2s","mode","single_colour"); fdmChangeReview("test-h2s","filamentSlotKey","0:0"); fdmChangeReview("test-h2s","filamentSlotVerified",true); fdmChangeReview("test-h2s","singleColourPlateConfirmed",true); fdmChangeReview("test-h2s","materialConfirmed",true)');
  await f.run('fdmSaveNextReview("test-h2s")'); f.run('fdmChangeReview("test-h2s","bedClear",true)');
  await f.run('fdmClearAndNext("test-h2s","test-cycle-1")');
  const started = f.calls.filter(call => call.url.endsWith('/clear-next')).at(-1);
  assert.notEqual(started.body.idempotencyKey, rejectedKey); assert.equal(started.body.reviewId, 'saved-review');
});

test('an uncertain start retains its reviewed job and original request across reload and requires a fresh bed check', async () => {
  const first = fixture(); await first.refresh(); first.state.postHandler = () => { throw new Error('Connection lost'); };
  await first.run('fdmClearAndNext("test-h2s","test-cycle-1")');
  const original = first.calls.find(call => call.method === 'POST').body;
  const second = fixture({ reviewReady: false, storage: first.storage }); second.run('fdmReadReceipts()'); await second.refresh();
  await second.run('fdmClearAndNext("test-h2s","test-cycle-1")');
  assert.ok(second.calls.every(call => call.method === 'GET'));
  second.run('fdmChangeReview("test-h2s","bedClear",true)');
  await second.run('fdmClearAndNext("test-h2s","test-cycle-1")');
  assert.deepEqual(second.calls.find(call => call.method === 'POST').body, original);
});

test('the last finished plate can be cleared with no next request or recipe and never starts another job', async () => {
  const f = fixture({ reviewReady: false, printers: [printer({ activeRun: { id: 'last-run', state: 'finished', recipe: recipe() } })] });
  f.state.preview = preview({ target: null, recipes: [], canClearOnly: true });
  await f.refresh(); await f.run('fdmLoadNextReview("test-h2s")');
  await f.run('fdmClearFinishedPlate("test-h2s","test-cycle-1")'); assert.ok(f.calls.every(call => call.method === 'GET'));
  f.run('fdmChangeReview("test-h2s","bedClear",true)');
  await f.run('fdmClearFinishedPlate("test-h2s","test-cycle-1")');
  assert.deepEqual(f.calls.filter(call => call.method === 'POST').map(call => call.url), ['/api/fdm/printers/test-h2s/clear-finished']);
  assert.match(f.element('fdmPrintersStatus').textContent, /No next print was started/);
  assert.equal(f.run('fdmPrinterUi.printers[0].activeRun'), null);
});

test('failed output must be recorded before confirming a next request and a changed cycle invalidates prior review', async () => {
  const f = fixture({ reviewReady: false, printers: [printer({ status: { state: 'failed', observedAt: timestamp },
    activeRun: { id: 'failed-run', state: 'failed', recipe: recipe() } })] });
  f.state.preview.canClearOnly = true;
  await f.refresh(); await f.run('fdmLoadNextReview("test-h2s")');
  f.run('fdmChangeReview("test-h2s","recipeId","recipe-1"); fdmChangeReview("test-h2s","mode","single_colour"); fdmChangeReview("test-h2s","filamentSlotKey","0:0"); fdmChangeReview("test-h2s","filamentSlotVerified",true); fdmChangeReview("test-h2s","singleColourPlateConfirmed",true); fdmChangeReview("test-h2s","materialConfirmed",true)');
  await f.run('fdmSaveNextReview("test-h2s")'); assert.ok(f.calls.every(call => call.method === 'GET'));
  f.run('fdmChangeReview("test-h2s","bedClear",true); fdmPrinterUi.goodQuantities.set(fdmCycleKey(fdmPrinterUi.printers[0]),"0")');
  await f.run('fdmClearFinishedPlate("test-h2s","test-cycle-1")');
  assert.equal(f.calls.find(call => call.method === 'POST').body.goodQuantity, 0);
  assert.doesNotMatch(f.calls.map(call => call.url).join(' '), /clear-next/);
  const other = fixture(); await other.refresh(); other.state.data.printers[0].cycleId = 'changed-cycle'; await other.refresh();
  assert.equal(other.run('fdmPrinterUi.reviews.get("test-h2s").stale'), true);
  assert.equal(other.run('fdmPrinterUi.reviews.get("test-h2s").bedClear'), false);
  await other.run('fdmClearAndNext("test-h2s","changed-cycle")'); assert.ok(other.calls.every(call => call.method === 'GET'));
});

test('an ordered variant must be explicitly chosen and a nine-part plate cannot consume its three-part colour requirement', async () => {
  const choices = ['Green', 'Purple', 'Red'].map(name => ({ key: name.toLowerCase(), orderId: 'one', orderNumber: 'AT123',
    variantTitle: name, required: 3, good: 0, reserved: 0, remaining: 3 }));
  const f = fixture({ reviewReady: false });
  f.state.preview = preview({ recipes: [reviewRecipe({ quantityPerPlate: 9 })], filamentFeeds: [feed({ name: '#800080', colourHex: '#800080' })],
    target: { ...preview().target, remaining: 9, variantChoices: choices } });
  await f.refresh(); await f.run('fdmLoadNextReview("test-h2s")');
  let html = f.element('fdmPrinterCards').innerHTML;
  assert.match(html, /Choose an ordered variant…/); assert.match(html, /AT123 · Purple · 3 still needed/);
  assert.equal(f.run('fdmPrinterUi.reviews.get("test-h2s").variantKey'), '');
  f.run('fdmChangeReview("test-h2s","recipeId","recipe-1"); fdmChangeReview("test-h2s","mode","single_colour"); fdmChangeReview("test-h2s","filamentSlotKey","0:0"); fdmChangeReview("test-h2s","filamentSlotVerified",true); fdmChangeReview("test-h2s","singleColourPlateConfirmed",true); fdmChangeReview("test-h2s","materialConfirmed",true)');
  await f.run('fdmSaveNextReview("test-h2s")'); assert.ok(f.calls.every(call => call.method === 'GET'));
  f.run('fdmChangeReview("test-h2s","variantKey","purple")');
  assert.equal(f.run('fdmPrinterUi.reviews.get("test-h2s").recipeId'), '');
  assert.equal(f.run('fdmPrinterUi.reviews.get("test-h2s").colour'), '');
  f.run('fdmChangeReview("test-h2s","recipeId","recipe-1"); fdmChangeReview("test-h2s","mode","single_colour"); fdmChangeReview("test-h2s","filamentSlotKey","0:0"); fdmChangeReview("test-h2s","filamentSlotVerified",true); fdmChangeReview("test-h2s","singleColourPlateConfirmed",true); fdmChangeReview("test-h2s","materialConfirmed",true)');
  await f.run('fdmSaveNextReview("test-h2s")'); assert.ok(f.calls.every(call => call.method === 'GET'));
  html = f.element('fdmPrinterCards').innerHTML;
  assert.match(html, /more parts than the selected variant still needs/);
  f.state.preview.recipes[0].quantityPerPlate = 3; await f.run('fdmLoadNextReview("test-h2s")');
  f.run('fdmChangeReview("test-h2s","variantKey","purple"); fdmChangeReview("test-h2s","recipeId","recipe-1"); fdmChangeReview("test-h2s","mode","single_colour"); fdmChangeReview("test-h2s","filamentSlotKey","0:0"); fdmChangeReview("test-h2s","filamentSlotVerified",true); fdmChangeReview("test-h2s","singleColourPlateConfirmed",true); fdmChangeReview("test-h2s","materialConfirmed",true)');
  await f.run('fdmSaveNextReview("test-h2s")');
  const saved = f.calls.find(call => call.method === 'POST');
  assert.equal(saved.body.variantKey, 'purple'); assert.equal(saved.body.quantity, 3); assert.equal(saved.body.colourHex, '#800080');
  assert.match(f.element('fdmPrinterCards').innerHTML, /Ready for final Clear &amp; Next: TEST-PART · Purple/);
});

test('variant progress caps the remaining plate and unassigned historical output blocks further review', async () => {
  const selected = { key: 'purple', orderNumber: 'AT123', variantTitle: 'Purple', context: 'parent', sourceSku: 'PARENT',
    required: 3, good: 1, reserved: 1, remaining: 1 };
  const f = fixture({ reviewReady: false });
  f.state.preview = preview({ recipes: [reviewRecipe({ quantityPerPlate: 1 })], target: { ...preview().target,
    variantChoices: [selected], variantBlockReason: 'Earlier output has no recorded variant. Check it before printing more.' } });
  await f.refresh(); await f.run('fdmLoadNextReview("test-h2s")');
  f.run('fdmChangeReview("test-h2s","variantKey","purple"); fdmChangeReview("test-h2s","recipeId","recipe-1"); fdmChangeReview("test-h2s","mode","single_colour"); fdmChangeReview("test-h2s","filamentSlotKey","0:0"); fdmChangeReview("test-h2s","filamentSlotVerified",true); fdmChangeReview("test-h2s","singleColourPlateConfirmed",true); fdmChangeReview("test-h2s","materialConfirmed",true)');
  await f.run('fdmSaveNextReview("test-h2s")'); assert.ok(f.calls.every(call => call.method === 'GET'));
  const html = f.element('fdmPrinterCards').innerHTML;
  assert.match(html, /Purple: 3 ordered · 1 printed · 1 reserved · 1 still needed · From PARENT/);
  assert.match(html, /Earlier output has no recorded variant/);
  f.state.preview.target.variantBlockReason = null; await f.run('fdmLoadNextReview("test-h2s")');
  f.run('fdmChangeReview("test-h2s","variantKey","purple"); fdmChangeReview("test-h2s","recipeId","recipe-1"); fdmChangeReview("test-h2s","mode","single_colour"); fdmChangeReview("test-h2s","filamentSlotKey","0:0"); fdmChangeReview("test-h2s","filamentSlotVerified",true); fdmChangeReview("test-h2s","singleColourPlateConfirmed",true); fdmChangeReview("test-h2s","materialConfirmed",true)');
  await f.run('fdmSaveNextReview("test-h2s")'); assert.equal(f.calls.find(call => call.method === 'POST').body.quantity, 1);
  f.run('fdmChangeReview("test-h2s","variantKey","red")');
  assert.equal(f.run('fdmPrinterUi.reviews.get("test-h2s").variantKey'), 'purple', 'a saved review cannot silently change its ordered variant');
});

test('background status refresh keeps the native review menu open while explicit selection still updates the card', async () => {
  const f = fixture({ reviewReady: false }); await f.refresh(); await f.run('fdmLoadNextReview("test-h2s")');
  const original = f.element('fdmPrinterCards').innerHTML;
  f.run('document.activeElement = { tagName:"SELECT", dataset:{ fdmReviewField:"recipeId" } }');
  f.state.data.printers[0].name = 'Fresh status name'; await f.refresh();
  assert.equal(f.element('fdmPrinterCards').innerHTML, original);
  assert.equal(f.run('fdmPrinterUi.printers[0].name'), 'Fresh status name', 'telemetry updates despite preserving the menu');
  f.run('fdmChangeReview("test-h2s","recipeId","recipe-1"); fdmChangeReview("test-h2s","mode","single_colour")');
  assert.match(f.element('fdmPrinterCards').innerHTML, /Fresh status name/);
  assert.match(f.element('fdmPrinterCards').innerHTML, /value="recipe-1" selected/);
});

test('matching AMS slots are suggested but never selected or verified, and stale or non-PLA feeds cannot be used', async () => {
  const f = fixture({ reviewReady: false });
  f.state.preview.filamentFeeds = [feed(), feed({ slotId: 2, name: 'Purple', colourHex: '#800080' }),
    feed({ slotId: 3, verified: false }), feed({ slotId: 4, material: 'PETG' }),
    feed({ slotId: 5, observedAt: '2026-12-15T11:59:00Z' })];
  f.state.preview.colourMatch = { requestedColour: 'Purple', suggestedSlots: [{ amsId: 0, slotId: 2 }], message: 'Suggested Purple match: check AMS 0 slot 2.' };
  await f.refresh(); await f.run('fdmLoadNextReview("test-h2s")');
  f.run('fdmChangeReview("test-h2s","recipeId","recipe-1"); fdmChangeReview("test-h2s","mode","single_colour")');
  const html = f.element('fdmPrinterCards').innerHTML;
  assert.match(html, /value="0:2"[^>]*>AMS 1 · Slot 3 · Purple · PLA · Suggested colour match/);
  assert.doesNotMatch(html, /value="0:[345]"/);
  assert.equal(f.run('fdmPrinterUi.reviews.get("test-h2s").filamentSlotKey'), '');
  assert.equal(f.run('fdmPrinterUi.reviews.get("test-h2s").filamentSlotVerified'), false);
  f.run('fdmChangeReview("test-h2s","filamentSlotKey","0:2"); fdmChangeReview("test-h2s","materialConfirmed",true)');
  await f.run('fdmSaveNextReview("test-h2s")'); assert.ok(f.calls.every(call => call.method === 'GET'));
  f.run('fdmChangeReview("test-h2s","filamentSlotVerified",true)');
  await f.run('fdmSaveNextReview("test-h2s")'); assert.ok(f.calls.every(call => call.method === 'GET'));
  f.run('fdmChangeReview("test-h2s","singleColourPlateConfirmed",true)'); await f.run('fdmSaveNextReview("test-h2s")');
  const body = f.calls.find(call => call.method === 'POST').body;
  assert.deepEqual(body.filamentSlot, { amsId: 0, slotId: 2 }); assert.equal(body.colour, '#800080'); assert.equal(body.colourHex, '#800080');
  assert.equal(body.filamentSlotVerified, true); assert.equal(body.singleColourPlateConfirmed, true);
});

test('multi-colour review preserves every declared file filament and requires an explicit checked route for each', async () => {
  const f = fixture({ reviewReady: false });
  const definitions = [{ filamentIndex: 1, material: 'PLA', colourHex: '#000000', used: true },
    { filamentIndex: 2, material: 'PLA', colourHex: '#800080', used: true }];
  f.state.preview.recipes = [reviewRecipe({ inspection: { ...inspection, filamentCount: 2, filamentDefinitions: definitions },
    filamentSuggestions: [{ filamentIndex: 2, suggestedSlots: [{ amsId: 0, slotId: 2 }], message: 'Purple file filament: verify slot 2.' }] })];
  f.state.preview.filamentFeeds = [feed(), feed({ slotId: 2, name: 'Purple', colourHex: '#800080' })];
  await f.refresh(); await f.run('fdmLoadNextReview("test-h2s")');
  f.run('fdmChangeReview("test-h2s","recipeId","recipe-1"); fdmChangeReview("test-h2s","mode","multi_colour")');
  let html = f.element('fdmPrinterCards').innerHTML;
  assert.match(html, /Preserve the file’s filament assignments/);
  assert.match(html, /data-fdm-review-field="filamentRoute:1"/); assert.match(html, /data-fdm-review-field="filamentRoute:2"/);
  assert.match(html, /File filament 1 · PLA · #000000/); assert.match(html, /File filament 2 · PLA · #800080/);
  assert.doesNotMatch(html, /File filament 3/);
  assert.match(html, /Suggestions do not select or verify a slot/);
  assert.equal(f.run('Object.keys(fdmPrinterUi.reviews.get("test-h2s").filamentRouting).length'), 0);
  f.run('fdmChangeReview("test-h2s","filamentRoute:1","0:0"); fdmChangeReview("test-h2s","filamentSlotVerified",true); fdmChangeReview("test-h2s","materialConfirmed",true)');
  await f.run('fdmSaveNextReview("test-h2s")'); assert.ok(f.calls.every(call => call.method === 'GET'));
  f.run('fdmChangeReview("test-h2s","filamentRoute:2","0:2")');
  assert.equal(f.run('fdmPrinterUi.reviews.get("test-h2s").filamentSlotVerified'), false);
  f.run('fdmChangeReview("test-h2s","filamentSlotVerified",true); fdmChangeReview("test-h2s","materialConfirmed",true)');
  await f.run('fdmSaveNextReview("test-h2s")');
  const body = f.calls.find(call => call.method === 'POST').body;
  assert.equal(body.mode, 'multi_colour');
  assert.deepEqual(body.filamentRouting, [{ filamentIndex: 1, amsId: 0, slotId: 0, material: 'PLA', colourHex: '#000000' },
    { filamentIndex: 2, amsId: 0, slotId: 2, material: 'PLA', colourHex: '#800080' }]);
  assert.equal(body.filamentSlot, undefined); assert.equal(body.singleColourPlateConfirmed, undefined); assert.equal(body.colourHex, undefined);
  html = f.element('fdmPrinterCards').innerHTML; assert.match(html, /2 checked file filament mappings/);
  assert.doesNotMatch(f.calls.map(call => call.url).join(' '), /clear-next/);
});

test('matching sliced Drive files show their actual name before review without sending a printer command', async () => {
  const f = fixture({ reviewReady: false });
  const preparedName = 'TEST-PART-X1C-x5<&>.gcode.3mf';
  const matched = reviewRecipe({ sourceFileName: 'oriented-master.3mf', layoutMode: 'repeat_oriented', inspection: {
    ...clone(inspection), hasGcode: true, preparedFile: { sourceFileUrl: 'https://drive.google.com/file/d/matched-file/view',
      sourceFileName: preparedName, quantityPerPlate: 5, plateIndex: 2 },
  } });
  f.state.data.recipes = [matched]; f.state.preview.recipes = [matched];
  await f.refresh(); await f.run('fdmLoadNextReview("test-h2s")');
  f.run('fdmChangeReview("test-h2s","recipeId","recipe-1")');
  for (const html of [f.element('fdmRecipeList').innerHTML, f.element('fdmPrinterCards').innerHTML]) {
    assert.match(html, /TEST-PART-X1C-x5&lt;&amp;&gt;\.gcode\.3mf/);
    assert.match(html, /existing sliced file found in Google Drive/);
    assert.match(html, /No slicing needed/);
    assert.doesNotMatch(html, /oriented-master\.3mf|x5<&>/);
  }
  assert.match(f.element('fdmPrinterCards').innerHTML, /Plate 2/);
  assert.ok(f.calls.every(call => call.method === 'GET'));
  const direct = reviewRecipe({ sourceFileName: 'saved.gcode.3mf', inspection: { ...clone(inspection), hasGcode: true } });
  f.state.data.recipes = [direct]; await f.refresh();
  assert.match(f.element('fdmRecipeList').innerHTML, /Already sliced\. No slicing needed/);
  assert.doesNotMatch(f.element('fdmRecipeList').innerHTML, /found in Google Drive/);
});

test('reading prepared file filaments is explicit, coalesces taps and reloads the review without a print command', async () => {
  const f = fixture({ reviewReady: false }); f.state.preview.recipes = [reviewRecipe({ inspection: null })];
  await f.refresh(); await f.run('fdmLoadNextReview("test-h2s")');
  f.run('fdmChangeReview("test-h2s","recipeId","recipe-1")');
  assert.match(f.element('fdmPrinterCards').innerHTML, /Find sliced file &amp; read filaments/);
  let complete;
  f.state.postHandler = (_call, response) => new Promise(resolve => { complete = () => {
    f.state.preview.recipes[0].inspection = clone(inspection); resolve(response({ success: true, inspection }));
  }; });
  const first = f.run('fdmInspectReviewRecipe("test-h2s")'); await f.run('fdmInspectReviewRecipe("test-h2s")');
  assert.deepEqual(f.calls.filter(call => call.method === 'POST').map(call => call.url), ['/api/fdm/recipes/recipe-1/inspect']);
  complete(); await first;
  assert.equal(f.run('fdmPrinterUi.reviews.get("test-h2s").recipeId'), 'recipe-1');
  assert.match(f.element('fdmPrintersStatus').textContent, /File checked\. Review its filament slots/);
  assert.doesNotMatch(f.calls.map(call => call.url).join(' '), /clear-next/);
});

test('H2D review retains full explicit recipe routing and refuses a single-slot shortcut without that routing', async () => {
  const f = fixture({ reviewReady: false, printers: [printer({ model: 'H2D' })] });
  await f.refresh(); await f.run('fdmLoadNextReview("test-h2s")');
  f.run('fdmChangeReview("test-h2s","recipeId","recipe-1"); fdmChangeReview("test-h2s","mode","single_colour"); fdmChangeReview("test-h2s","filamentSlotKey","0:0"); fdmChangeReview("test-h2s","filamentSlotVerified",true); fdmChangeReview("test-h2s","singleColourPlateConfirmed",true); fdmChangeReview("test-h2s","materialConfirmed",true)');
  await f.run('fdmSaveNextReview("test-h2s")'); assert.ok(f.calls.every(call => call.method === 'GET'));
  assert.match(f.element('fdmPrinterCards').innerHTML, /Edit this recipe and enter its explicit H2D physical extruder mapping/);
  f.state.preview.recipes[0].extruderMapping = [1];
  await f.run('fdmLoadNextReview("test-h2s")');
  f.run('fdmChangeReview("test-h2s","recipeId","recipe-1"); fdmChangeReview("test-h2s","mode","multi_colour"); fdmChangeReview("test-h2s","filamentRoute:1","0:0"); fdmChangeReview("test-h2s","filamentSlotVerified",true); fdmChangeReview("test-h2s","materialConfirmed",true)');
  await f.run('fdmSaveNextReview("test-h2s")');
  assert.equal(f.calls.filter(call => call.method === 'POST').length, 1);
  assert.equal(f.calls.find(call => call.method === 'POST').body.extruderMapping, undefined, 'the saved recipe keeps its explicit physical extruder assignment');
});

test('slot labels, colour names and recipe-level suggestions remain separate in the single-colour request', async () => {
  const f = fixture({ reviewReady: false });
  f.state.preview.filamentFeeds = [feed({ slotId: 3, slotLabel: 'AMS 1 · Slot 4', name: 'Black' })];
  f.state.preview.colourMatch = { suggestedSlots: [], message: 'No order colour is recorded.' };
  f.state.preview.recipes[0].colourMatch = { suggestedSlots: [{ amsId: 0, slotId: 3 }], message: 'Black from the inspected file.' };
  await f.refresh(); await f.run('fdmLoadNextReview("test-h2s")');
  f.run('fdmChangeReview("test-h2s","recipeId","recipe-1"); fdmChangeReview("test-h2s","mode","single_colour")');
  assert.match(f.element('fdmPrinterCards').innerHTML, /value="0:3"[^>]*>AMS 1 · Slot 4 · Black · PLA · Suggested colour match/);
  assert.match(f.element('fdmPrinterCards').innerHTML, /Black from the inspected file/);
  f.run('fdmChangeReview("test-h2s","filamentSlotKey","0:3"); fdmChangeReview("test-h2s","filamentSlotVerified",true); fdmChangeReview("test-h2s","singleColourPlateConfirmed",true); fdmChangeReview("test-h2s","materialConfirmed",true)');
  await f.run('fdmSaveNextReview("test-h2s")');
  const body = f.calls.find(call => call.method === 'POST').body;
  assert.equal(body.colour, 'Black'); assert.deepEqual(body.filamentSlot, { amsId: 0, slotId: 3 });
  assert.notEqual(body.colour, 'AMS 1 · Slot 4');
});

test('the explicitly chosen order variant takes priority over a generic recipe colour suggestion', async () => {
  const f = fixture({ reviewReady: false });
  f.state.preview.filamentFeeds = [feed(), feed({ slotId: 2, name: '#800080', colourHex: '#800080' })];
  f.state.preview.recipes[0].colourMatch = { requestedColour: 'Black', suggestedSlots: [{ amsId: 0, slotId: 0 }], message: 'Generic recipe Black.' };
  f.state.preview.target.variantChoices = [{ key: 'purple', variantTitle: 'Purple', required: 5, good: 0, reserved: 0, remaining: 5,
    colourMatch: { requestedColour: 'Purple', suggestedSlots: [{ amsId: 0, slotId: 2 }], message: 'Ordered Purple: check its actual spool.' } }];
  await f.refresh(); await f.run('fdmLoadNextReview("test-h2s")');
  f.run('fdmChangeReview("test-h2s","variantKey","purple"); fdmChangeReview("test-h2s","recipeId","recipe-1"); fdmChangeReview("test-h2s","mode","single_colour")');
  const html = f.element('fdmPrinterCards').innerHTML;
  assert.match(html, /Ordered Purple: check its actual spool/); assert.doesNotMatch(html, /Generic recipe Black/);
  assert.match(html, /value="0:2"[^>]*>AMS 1 · Slot 3 · #800080 · PLA · Suggested colour match/);
  assert.doesNotMatch(html, /value="0:0"[^>]*>[^<]*Suggested colour match/);
  assert.equal(f.run('fdmPrinterUi.reviews.get("test-h2s").filamentSlotKey'), '');
});

test('H2D recipe setup can save physical extruders without duplicating current AMS selection', () => {
  const f = fixture(); f.fillRecipe(recipe({ compatibleModels: ['H2D'], extruderMapping: [1] }));
  const payload = clone(f.run('fdmRecipePayload()'));
  assert.deepEqual(payload.extruderMapping, [1]); assert.equal(payload.filamentSlots, undefined);
  f.run('fdmPrinterUi.routingRows = [{extruder:"1",ams:"0",tray:""}]');
  assert.throws(() => f.run('fdmRecipePayload()'), /Complete every previous AMS and tray default/);
});

test('sole compatible fitting recipes and sole unfinished variants are chosen automatically, without any print request', async () => {
  const f = fixture({ reviewReady: false, printers: [printer({ model: 'X1C' })] });
  const chosen = reviewRecipe({ id: 'x1c-single', compatibleModels: ['X1C'], quantityPerPlate: 1 });
  f.state.preview = preview({ recipes: [chosen, reviewRecipe({ id: 'h2s-only' })], target: { ...preview().target, remaining: 2,
    variantChoices: [{ key: 'black', variantTitle: 'Black', required: 2, good: 0, reserved: 0, remaining: 2 }] } });
  await f.refresh(); await f.run('fdmLoadNextReview("test-h2s")');
  assert.equal(f.run('fdmPrinterUi.reviews.get("test-h2s").variantKey'), 'black');
  assert.equal(f.run('fdmPrinterUi.reviews.get("test-h2s").recipeId'), 'x1c-single');
  await f.run('fdmLoadNextReview("test-h2s")');
  assert.equal(f.run('fdmPrinterUi.reviews.get("test-h2s").recipeId'), 'x1c-single');
  assert.ok(f.calls.every(call => call.method === 'GET'));
});

function handoffPreview(overrides = {}) {
  const base = preview(overrides);
  return { ...base, sendNext: { canSend: true, blockReason: null, fingerprint: 'send-fingerprint',
    recipes: base.recipes, variantChoices: base.target?.variantChoices || [], ...overrides.sendNext } };
}

function automaticPreview(overrides = {}) {
  const base = handoffPreview(overrides);
  const filamentOptions = [{ recipeId: 'recipe-1', mode: 'single_colour', requiresMapping: false,
    requiredFilaments: [{ filamentIndex: 1, label: 'Black PLA', automaticSlot: feed(), choices: [feed()] }] }];
  return { ...base, startNext: { canStart: true, blockReason: null, fingerprint: 'start-fingerprint',
    recipes: base.recipes, variantChoices: base.target?.variantChoices || [], filamentOptions, ...overrides.startNext },
  ...(overrides.startUploaded ? { startUploaded: overrides.startUploaded } : {}) };
}

test('printer cards explicitly label the upcoming queue candidate as Next job in every dashboard flow', async () => {
  for (const dispatchFlow of ['automatic', 'printer_screen', '']) {
    const f = fixture({ dispatchFlow, reviewReady: false, printers: [printer({ activeRun: null,
      status: { state: 'idle', observedAt: timestamp } })] });
    const makePreview = dispatchFlow === 'automatic' ? automaticPreview : dispatchFlow === 'printer_screen' ? handoffPreview : preview;
    f.state.preview = makePreview({ target: { ...preview().target, sku: 'NEXT-PART' } });
    await f.refresh(); await f.run('fdmLoadNextReview("test-h2s")');
    assert.match(visiblePrinterMarkup(f.element('fdmPrinterCards').innerHTML), /<h3>Next job: NEXT-PART<\/h3>/, dispatchFlow);
    assert.ok(f.calls.every(call => call.method === 'GET'), 'labelling a candidate never dispatches it');
  }
});

test('printing and paused automatic cards distinguish current and next jobs without a redundant primary button', async () => {
  for (const state of ['running', 'paused']) for (const debug of [false, true]) {
    const telemetryState = state === 'running' ? 'printing' : 'paused';
    const f = fixture({ dispatchFlow: 'automatic', reviewReady: false, debug, printers: [printer({ canReportFailure: true,
      activeRun: { id: 'current-run', state, recipe: recipe({ sku: 'CURRENT-PART', selectedVariant: { variantTitle: 'Black' } }) },
      status: { state: telemetryState, observedAt: timestamp, progress: 25, remainingSeconds: 79 * 60 } })] });
    f.state.preview = automaticPreview({ target: { ...preview().target, sku: 'NEXT-PART', variantChoices: [
      { key: 'tan', variantTitle: 'Tan', required: 10, remaining: 10, good: 0, reserved: 0 },
    ] } });
    await f.refresh();
    const html = f.element('fdmPrinterCards').innerHTML, visible = visiblePrinterMarkup(html);
    assert.match(visible, /<dt>Current job<\/dt><dd>CURRENT-PART · Black/);
    assert.match(visible, /<h3>Next job: NEXT-PART · Tan<\/h3>/);
    assert.match(visible, new RegExp(`data-state="${telemetryState}">${telemetryState}`));
    assert.match(visible, /25% · about 1h 19m remaining/);
    assert.match(visible, /data-fdm-failure-open="test-h2s"[^>]*>Mark print failed/);
    assert.doesNotMatch(html, /fdm-send-next__primary|data-fdm-send-next=|data-fdm-start-uploaded=/);
    await f.run('fdmSendNextToPrinter("test-h2s","test-cycle-1")');
    assert.ok(f.calls.every(call => call.method === 'GET'), 'active jobs remain protected even without a disabled button');
  }
});

test('compact queues prefer an existing sliced single-part recipe over slicing a larger plate', async () => {
  for (const dispatchFlow of ['automatic', 'printer_screen']) {
    const f = fixture({ dispatchFlow, reviewReady: false });
    const ready = reviewRecipe({ id: 'ready-one', sourceFileName: 'TEST-PARTx1.gcode.3mf', quantityPerPlate: 1,
      inspection: { ...inspection, hasGcode: true } });
    const master = reviewRecipe({ id: 'master-five', quantityPerPlate: 5, inspection: { ...inspection, hasGcode: false } });
    const makePreview = dispatchFlow === 'automatic' ? automaticPreview : handoffPreview;
    f.state.preview = makePreview({ recipes: [master, ready], target: { ...preview().target, remaining: 5 } });
    await f.refresh();
    assert.equal(f.run('fdmPrinterUi.reviews.get("test-h2s").recipeId'), 'ready-one');
    const html = f.element('fdmPrinterCards').innerHTML;
    assert.match(html, /data-fdm-batch-plan>Plate plan: 5 plates × 1 part\./);
    assert.match(html, dispatchFlow === 'automatic' ? /Clear the bed before printing/ : /Clear the bed between plates/);
    assert.doesNotMatch(html, /class="fdm-send-next__primary" data-fdm-review-recipe/);
    assert.ok(f.calls.every(call => call.method === 'GET'), 'loading never requests a physical plate');
  }
});

test('default recipe choice uses verified readiness then the largest fitting plate, keeping equal choices manual', async () => {
  const combinations = [
    { recipes: [reviewRecipe({ id: 'unknown-four', sourceFileName: 'part.gcode.3mf', quantityPerPlate: 4 }),
      reviewRecipe({ id: 'verified-one', quantityPerPlate: 1, inspection: { ...inspection, hasGcode: true } })], expected: 'verified-one' },
    { recipes: [reviewRecipe({ id: 'master-four', quantityPerPlate: 4, inspection: { ...inspection, hasGcode: false } }),
      reviewRecipe({ id: 'candidate-one', sourceFileName: 'part.gcode.3mf', quantityPerPlate: 1 })], expected: 'candidate-one' },
    { recipes: [reviewRecipe({ id: 'ready-two', quantityPerPlate: 2, inspection: { ...inspection, hasGcode: true } }),
      reviewRecipe({ id: 'ready-four', quantityPerPlate: 4, inspection: { ...inspection, hasGcode: true } }),
      reviewRecipe({ id: 'too-large', quantityPerPlate: 8, inspection: { ...inspection, hasGcode: true } })], expected: 'ready-four' },
    { recipes: [reviewRecipe({ id: 'same-a', quantityPerPlate: 2, inspection: { ...inspection, hasGcode: true } }),
      reviewRecipe({ id: 'same-b', quantityPerPlate: 2, inspection: { ...inspection, hasGcode: true } })], expected: '' },
  ];
  for (const { recipes, expected } of combinations) {
    const f = fixture({ dispatchFlow: 'automatic', reviewReady: false });
    f.state.preview = automaticPreview({ recipes, target: { ...preview().target, remaining: 5 } });
    await f.refresh();
    assert.equal(f.run('fdmPrinterUi.reviews.get("test-h2s").recipeId'), expected);
    assert.ok(f.calls.every(call => call.method === 'GET'));
  }
});

test('a valid operator-selected smaller recipe survives default selection and polling', async () => {
  const f = fixture({ dispatchFlow: 'automatic', reviewReady: false });
  f.state.preview = automaticPreview({ recipes: [reviewRecipe({ id: 'large', quantityPerPlate: 5, inspection: { ...inspection, hasGcode: true } }),
    reviewRecipe({ id: 'operator-one', quantityPerPlate: 1, inspection: { ...inspection, hasGcode: false } })] });
  await f.refresh();
  f.run('fdmChangeReview("test-h2s","recipeId","operator-one"); fdmApplySoleReviewChoices(fdmPrinterUi.reviews.get("test-h2s"))');
  await f.refresh();
  assert.equal(f.run('fdmPrinterUi.reviews.get("test-h2s").recipeId'), 'operator-one');
  assert.ok(f.calls.every(call => call.method === 'GET'));
});

test('smaller recipe plans preserve colour capacity and identify a remainder needing a smaller plate', async () => {
  for (const dispatchFlow of ['automatic', 'printer_screen']) {
    const f = fixture({ dispatchFlow, reviewReady: false });
    const makePreview = dispatchFlow === 'automatic' ? automaticPreview : handoffPreview;
    f.state.preview = makePreview({ recipes: [reviewRecipe({ id: 'four', quantityPerPlate: 4 }), reviewRecipe({ id: 'two', quantityPerPlate: 2 })],
      target: { ...preview().target, remaining: 13, variantChoices: [
        { key: 'black', variantTitle: 'Black', remaining: 3 }, { key: 'red', variantTitle: 'Red', remaining: 10 },
      ] } });
    await f.refresh();
    assert.equal(f.run('fdmPrinterUi.reviews.get("test-h2s").recipeId'), '');
    assert.doesNotMatch(f.element('fdmPrinterCards').innerHTML, /data-fdm-batch-plan/);
    f.run('fdmChangeReview("test-h2s","variantKey","black")');
    assert.equal(f.run('fdmPrinterUi.reviews.get("test-h2s").recipeId'), 'two');
    const html = f.element('fdmPrinterCards').innerHTML;
    assert.match(html, /3 still needed for this variant/);
    assert.match(html, /Plan for this variant: 1 full plate × 2 parts; 1 part remains for a smaller plate/);
    assert.doesNotMatch(html, /13 still needed|Plan for this variant: 2 plates/);
    assert.ok(f.calls.every(call => call.method === 'GET'));
  }
});

test('an allowed four-part catalogue plate covers three needed parts and clearly shows its one overstock part', async () => {
  const f = fixture({ dispatchFlow: 'automatic', reviewReady: false });
  f.state.preview = automaticPreview({ recipes: [reviewRecipe({ quantityPerPlate: 4, allowOverstock: true })],
    target: { ...preview().target, sourceType: 'catalog', remaining: 3 } });
  await f.refresh();
  assert.equal(f.run('fdmPrinterUi.reviews.get("test-h2s").recipeId'), 'recipe-1');
  assert.equal(f.run('fdmAutomaticControl(fdmPrinterUi.printers[0]).enabled'), true);
  const html = visiblePrinterMarkup(f.element('fdmPrinterCards').innerHTML);
  assert.match(html, /3 needed · 4 per plate · 1 extra for overstock/);
  assert.match(html, /Plate plan: 1 plate × 4 parts; 1 extra for overstock/);
  assert.equal(f.state.prompts.length, 0);
  assert.ok(f.calls.every(call => call.method === 'GET'), 'surplus permission never submits a print by itself');
  await f.run('fdmSendNextToPrinter("test-h2s","test-cycle-1")');
  assert.equal(f.calls.filter(call => call.method === 'POST').length, 1);
  assert.equal(f.calls.find(call => call.method === 'POST').url, '/api/fdm/printers/test-h2s/send-next');
  assert.equal(f.state.prompts.length, 0, 'the saved permission needs no additional confirmation');
});

test('overstock plate plans use the selected colour variant and can finish a repeated plate plan', async () => {
  const f = fixture({ dispatchFlow: 'automatic', reviewReady: false });
  f.state.preview = automaticPreview({ recipes: [reviewRecipe({ quantityPerPlate: 4, allowOverstock: true })],
    target: { ...preview().target, sourceType: 'catalog', remaining: 13, variantChoices: [
      { key: 'green', variantTitle: 'AIRTAC Green', remaining: 3 }, { key: 'black', variantTitle: 'Black', remaining: 10 },
    ] } });
  await f.refresh();
  f.run('fdmChangeReview("test-h2s","variantKey","green")');
  const html = visiblePrinterMarkup(f.element('fdmPrinterCards').innerHTML);
  assert.match(html, /3 needed for this variant · 4 per plate · 1 extra for overstock/);
  assert.match(html, /Plan for this variant: 1 plate × 4 parts; 1 extra for overstock/);
  assert.doesNotMatch(html, /13 still needed|Plan for this variant: 3/);
  f.state.preview.target = { ...preview().target, sourceType: 'catalog', remaining: 11 };
  f.state.preview.startNext.fingerprint = 'new-quantity';
  await f.refresh();
  assert.match(f.element('fdmPrinterCards').innerHTML, /Plate plan: 3 plates × 4 parts; 1 extra for overstock/);
  assert.ok(f.calls.every(call => call.method === 'GET'));
});

test('equally ready recipes that fit are preferred over a larger overstock plate', async () => {
  for (const quantity of [2, 3]) {
    const f = fixture({ dispatchFlow: 'automatic', reviewReady: false });
    f.state.preview = automaticPreview({ recipes: [
      reviewRecipe({ id: 'surplus-four', quantityPerPlate: 4, allowOverstock: true, inspection: { ...inspection, hasGcode: true } }),
      reviewRecipe({ id: 'fitting', quantityPerPlate: quantity, inspection: { ...inspection, hasGcode: true } }),
    ], target: { ...preview().target, sourceType: 'catalog', remaining: 3 } });
    await f.refresh();
    assert.equal(f.run('fdmPrinterUi.reviews.get("test-h2s").recipeId'), 'fitting');
    assert.ok(f.calls.every(call => call.method === 'GET'));
  }
});

test('unapproved catalogue surplus and custom upload surplus never become automatic defaults', async () => {
  for (const sourceType of ['catalog', 'custom']) {
    const f = fixture({ dispatchFlow: 'automatic', reviewReady: false });
    f.state.preview = automaticPreview({ recipes: [reviewRecipe({ quantityPerPlate: 4, allowOverstock: sourceType === 'custom' })],
      target: { ...preview().target, sourceType, remaining: 3 } });
    await f.refresh();
    assert.equal(f.run('fdmPrinterUi.reviews.get("test-h2s").recipeId'), '');
    assert.equal(f.run('fdmAutomaticControl(fdmPrinterUi.printers[0]).enabled'), false);
    assert.doesNotMatch(visiblePrinterMarkup(f.element('fdmPrinterCards').innerHTML), /extra for overstock/);
    assert.ok(f.calls.every(call => call.method === 'GET'));
  }
});

test('the existing full review honours catalogue overstock permission without adding another confirmation', async () => {
  for (const allowOverstock of [false, true]) {
    const f = fixture();
    f.state.preview = preview({ recipes: [reviewRecipe({ quantityPerPlate: 4, allowOverstock })],
      target: { ...preview().target, sourceType: 'catalog', remaining: 3 } });
    await f.refresh(); f.run('fdmRenderPrinters()');
    assert.equal(f.run('fdmReviewCanSave(fdmPrinterUi.reviews.get("test-h2s"))'), allowOverstock);
    const html = visiblePrinterMarkup(f.element('fdmPrinterCards').innerHTML);
    assert.match(html, allowOverstock ? /1 extra for overstock/ : /Choose or prepare a smaller plate/);
    assert.ok(f.calls.every(call => call.method === 'GET'));
  }
});

test('the compact handoff flow defaults its sole recipe and sends one file request without recipe, colour or bed checkboxes', async () => {
  const f = fixture({ dispatchFlow: 'printer_screen', reviewReady: false });
  f.state.preview = handoffPreview(); await f.refresh();
  const html = f.element('fdmPrinterCards').innerHTML;
  assert.match(html, /SEND NEXT TO PRINTER/); assert.match(html, /TEST-PART/); assert.match(html, /Test prepared part/);
  assert.doesNotMatch(html, /data-fdm-review-field="(?:mode|filamentSlotKey|materialConfirmed|bedClear)"|Confirm recipe and colour/);
  assert.ok(f.calls.every(call => call.method === 'GET'));
  let finish;
  f.state.postHandler = (_call, response) => new Promise(resolve => { finish = () => resolve(response({ success: true,
    requestId: 'send-1', dispatchMode: 'printer_screen', message: 'File queued. Start it on the printer touchscreen.' })); });
  const first = f.run('fdmSendNextToPrinter("test-h2s","test-cycle-1")');
  await f.run('fdmSendNextToPrinter("test-h2s","test-cycle-1")');
  assert.deepEqual(f.calls.filter(call => call.method === 'POST'), [{ url: '/api/fdm/printers/test-h2s/send-next', method: 'POST',
    body: { expectedCycle: 'test-cycle-1', idempotencyKey: '00000000-0000-4000-8000-000000000001', expectedFingerprint: 'send-fingerprint', recipeId: 'recipe-1' } }]);
  finish(); await first;
  assert.match(f.element('fdmPrintersStatus').textContent, /Start it on the printer touchscreen/);
  assert.doesNotMatch(f.calls.map(call => call.url).join(' '), /clear-next|\/next-review.*POST/);
});

test('ambiguous handoffs require the relevant variant or recipe selection while sole fitting choices need no extra question', async () => {
  const f = fixture({ dispatchFlow: 'printer_screen', reviewReady: false });
  f.state.preview = handoffPreview({ target: { ...preview().target, variantChoices: [
    { key: 'purple', variantTitle: 'Purple', required: 5, good: 0, reserved: 0, remaining: 5 },
    { key: 'green', variantTitle: 'Green', required: 5, good: 0, reserved: 0, remaining: 5 },
  ] } });
  await f.refresh(); await f.run('fdmSendNextToPrinter("test-h2s","test-cycle-1")');
  assert.ok(f.calls.every(call => call.method === 'GET'));
  assert.match(f.element('fdmPrinterCards').innerHTML, /Choose a variant…/);
  f.run('fdmChangeReview("test-h2s","variantKey","purple")');
  assert.equal(f.run('fdmPrinterUi.reviews.get("test-h2s").recipeId'), 'recipe-1');
  await f.run('fdmSendNextToPrinter("test-h2s","test-cycle-1")');
  assert.equal(f.calls.find(call => call.method === 'POST').body.variantKey, 'purple');
  const other = fixture({ dispatchFlow: 'printer_screen', reviewReady: false });
  other.state.preview = handoffPreview({ recipes: [reviewRecipe(), reviewRecipe({ id: 'recipe-2', quantityPerPlate: 5 })] });
  await other.refresh(); await other.run('fdmSendNextToPrinter("test-h2s","test-cycle-1")');
  assert.ok(other.calls.every(call => call.method === 'GET'));
  other.run('fdmChangeReview("test-h2s","recipeId","recipe-2")');
  await other.run('fdmSendNextToPrinter("test-h2s","test-cycle-1")');
  assert.equal(other.calls.find(call => call.method === 'POST').body.recipeId, 'recipe-2');
});

test('an uploaded awaiting-start file is shown as ready for the touchscreen rather than printing', async () => {
  const f = fixture({ dispatchFlow: 'printer_screen', reviewReady: false, printers: [printer({ model: 'X1C', status: { state: 'idle', observedAt: timestamp },
    activeRun: { id: 'uploaded', state: 'awaiting_start', uploadedFileName: 'AT123_TEST-PART_x1.3mf', recipe: recipe() } })] });
  f.state.preview = handoffPreview({ sendNext: { canSend: false, blockReason: 'The uploaded file is waiting on the printer.' } });
  await f.refresh();
  const html = f.element('fdmPrinterCards').innerHTML;
  assert.match(html, /File uploaded/); assert.match(html, /folder icon.*SD card.*choose filament and press Print/);
  assert.match(html, /does not open a print prompt automatically/);
  assert.match(html, /AT123_TEST-PART_x1.3mf/); assert.doesNotMatch(html, /print progress|Printing started/);
  await f.run('fdmSendNextToPrinter("test-h2s","test-cycle-1")'); assert.ok(f.calls.every(call => call.method === 'GET'));
});

test('file-send timeouts retain the exact request through reload while definite rejected sends can be reloaded safely', async () => {
  const first = fixture({ dispatchFlow: 'printer_screen', reviewReady: false }); first.state.preview = handoffPreview(); await first.refresh();
  first.state.postHandler = () => { throw new Error('Connection lost'); };
  await first.run('fdmSendNextToPrinter("test-h2s","test-cycle-1")');
  const original = first.calls.find(call => call.method === 'POST').body;
  const retry = fixture({ dispatchFlow: 'printer_screen', reviewReady: false, storage: first.storage }); retry.state.preview = handoffPreview();
  retry.run('fdmReadReceipts()'); await retry.refresh(); assert.ok(retry.calls.every(call => call.method === 'GET'));
  await retry.run('fdmSendNextToPrinter("test-h2s","test-cycle-1")');
  assert.deepEqual(retry.calls.find(call => call.method === 'POST').body, original);
  const rejected = fixture({ dispatchFlow: 'printer_screen', reviewReady: false }); rejected.state.preview = handoffPreview(); await rejected.refresh();
  rejected.state.postHandler = (_call, response) => response({ success: false, code: 'FDM_SEND_RECIPE', error: 'The recipe changed.' }, 409);
  await rejected.run('fdmSendNextToPrinter("test-h2s","test-cycle-1")');
  assert.equal(rejected.run('fdmPrinterUi.receipts.size'), 0);
  rejected.state.postHandler = null; await rejected.run('fdmLoadNextReview("test-h2s")');
  await rejected.run('fdmSendNextToPrinter("test-h2s","test-cycle-1")');
  const requests = rejected.calls.filter(call => call.method === 'POST');
  assert.notEqual(requests[0].body.idempotencyKey, requests[1].body.idempotencyKey);
});

test('failed finished files need an explicit recovered quantity but never a filament or bed checkbox in handoff mode', async () => {
  const f = fixture({ dispatchFlow: 'printer_screen', reviewReady: false, printers: [printer({ status: { state: 'failed', observedAt: timestamp },
    activeRun: { id: 'failed', state: 'failed', quantity: 5, recipe: recipe() } })] });
  f.state.preview = handoffPreview(); await f.refresh();
  assert.match(f.element('fdmPrinterCards').innerHTML, /CLEAR & SEND NEXT/);
  await f.run('fdmSendNextToPrinter("test-h2s","test-cycle-1")'); assert.ok(f.calls.every(call => call.method === 'GET'));
  f.run('fdmPrinterUi.goodQuantities.set(fdmCycleKey(fdmPrinterUi.printers[0]),"0")');
  await f.run('fdmSendNextToPrinter("test-h2s","test-cycle-1")');
  assert.equal(f.calls.find(call => call.method === 'POST').body.goodQuantity, 0);
  assert.equal(f.calls.find(call => call.method === 'POST').body.bedClear, undefined);
});

test('the final finished or failed plate clears through send-next with no next target or recipe', async () => {
  for (const state of ['finished', 'failed']) {
    const f = fixture({ dispatchFlow: 'printer_screen', reviewReady: false, printers: [printer({ status: { state, observedAt: timestamp },
      activeRun: { id: 'last-plate', state, quantity: 5, recipe: recipe() } })] });
    f.state.preview = handoffPreview({ target: null, recipes: [] });
    await f.refresh();
    const html = f.element('fdmPrinterCards').innerHTML;
    assert.match(html, /CLEAR FINISHED PLATE/);
    assert.doesNotMatch(html, /data-fdm-review-field="(?:bedClear|materialConfirmed|filamentSlotKey)"|data-fdm-clear-finished/);
    if (state === 'failed') f.run('fdmPrinterUi.goodQuantities.set(fdmCycleKey(fdmPrinterUi.printers[0]),"0")');
    f.state.postHandler = (_call, response) => response({ success: true, run: null, command: null, dispatchMode: 'printer_screen',
      message: 'Previous plate cleared. No next prepared file is waiting.', printer: printer({ activeRun: null, cycleId: 'cleared-cycle' }) });
    await f.run('fdmSendNextToPrinter("test-h2s","test-cycle-1")');
    const post = f.calls.find(call => call.method === 'POST');
    assert.equal(post.url, '/api/fdm/printers/test-h2s/send-next');
    assert.equal(post.body.expectedCycle, 'test-cycle-1'); assert.equal(post.body.expectedFingerprint, 'send-fingerprint');
    assert.equal(post.body.recipeId, undefined); assert.equal(post.body.variantKey, undefined); assert.equal(post.body.bedClear, undefined);
    assert.equal(post.body.goodQuantity, state === 'failed' ? 0 : undefined);
    assert.equal(f.calls.filter(call => call.method === 'POST').length, 1);
    assert.match(f.element('fdmPrintersStatus').textContent, /Previous plate cleared. No next prepared file/);
    assert.equal(f.run('fdmPrinterUi.printers[0].activeRun'), null);
  }
});

test('sending a file immediately shows indeterminate loading and hides only that printer’s request controls', async () => {
  const other = printer({ id: 'other-printer', name: 'Other printer', cycleId: 'other-cycle', activeRun: null });
  const f = fixture({ dispatchFlow: 'printer_screen', reviewReady: false, printers: [printer(), other] });
  f.state.preview = handoffPreview(); await f.refresh();
  f.run(`fdmPrinterUi.reviews.set("other-printer", {data:${JSON.stringify(handoffPreview({ printerId: 'other-printer', cycleId: 'other-cycle' }))},recipeId:"recipe-1",stale:false});`);
  let finish;
  f.state.postHandler = (_call, response) => new Promise(resolve => { finish = () => resolve(response({ success: true,
    requestId: 'sending', dispatchMode: 'printer_screen' })); });
  const pending = f.run('fdmSendNextToPrinter("test-h2s","test-cycle-1")');
  const sending = f.run('fdmRenderSendNext(fdmPrinterUi.printers[0])');
  assert.match(sending, /fdm-send-progress__spinner/);
  assert.match(sending, /role="status"|aria-live="polite"/);
  const progress = sending.match(/<progress\b[^>]*>/)?.[0];
  assert.ok(progress, 'file sending has a visible progress indicator');
  assert.doesNotMatch(progress, /\bvalue\s*=/, 'file transfer must not invent a completion percentage');
  assert.doesNotMatch(sending, /data-fdm-send-next=|data-fdm-review-field=|data-fdm-review-recipe=|data-fdm-review-open=/);
  assert.match(f.run('fdmRenderSendNext(fdmPrinterUi.printers[1])'), /data-fdm-send-next="other-printer"/);
  await f.run('fdmSendNextToPrinter("test-h2s","test-cycle-1")');
  assert.equal(f.calls.filter(call => call.method === 'POST').length, 1);
  finish(); await pending;
});

test('file loading follows queued and claimed work until the uploaded file is ready, without resending', async () => {
  const f = fixture({ dispatchFlow: 'printer_screen', reviewReady: false });
  f.state.preview = handoffPreview(); await f.refresh();
  const withRun = state => printer({ status: { state: 'idle', observedAt: timestamp },
    activeRun: { id: 'file-run', state, recipe: recipe(), ...(state === 'awaiting_start'
      ? { uploadedFileName: 'airtac-TEST-PART--file-run.gcode.3mf' } : {}) } });
  f.state.postHandler = (_call, response) => {
    f.state.data.printers[0] = withRun('queued');
    return response({ success: true, requestId: 'accepted', printer: f.state.data.printers[0], dispatchMode: 'printer_screen' });
  };
  await f.run('fdmSendNextToPrinter("test-h2s","test-cycle-1")');
  assert.match(f.element('fdmPrinterCards').innerHTML, /fdm-send-progress__spinner/);
  assert.match(f.element('fdmPrinterCards').innerHTML, /Waiting|Queued|workshop Mac|controller/i);
  f.state.data.printers[0] = withRun('claimed'); await f.refresh();
  assert.match(f.element('fdmPrinterCards').innerHTML, /fdm-send-progress__spinner/);
  assert.match(f.element('fdmPrinterCards').innerHTML, /Preparing|sending|transferring/i);
  f.state.data.printers[0] = withRun('awaiting_start'); await f.refresh();
  assert.match(f.element('fdmPrinterCards').innerHTML, /File uploaded/);
  assert.match(f.element('fdmPrinterCards').innerHTML, /FILE UPLOADED/);
  assert.match(f.element('fdmPrinterCards').innerHTML, /airtac-TEST-PART--file-run\.gcode\.3mf/);
  assert.doesNotMatch(f.element('fdmPrinterCards').innerHTML, /fdm-send-progress__spinner/);
  assert.equal(f.calls.filter(call => call.method === 'POST').length, 1);
});

test('refresh restores server-side file loading without a local receipt or a new send request', async () => {
  for (const state of ['queued', 'claimed', 'preparing', 'sent']) {
    const f = fixture({ dispatchFlow: 'printer_screen', reviewReady: false,
      printers: [printer({ status: { state: 'idle', observedAt: timestamp },
        activeRun: { id: 'existing-send', state, recipe: recipe() } })] });
    f.state.preview = handoffPreview(); await f.refresh();
    assert.match(f.element('fdmPrinterCards').innerHTML, /fdm-send-progress__spinner/, state);
    assert.ok(f.calls.every(call => call.method === 'GET'), 'restoring loading never resends');
  }
});

test('finished, failed and uncertain printer outcomes replace accepted-send loading with actionable status', async () => {
  for (const state of ['running', 'finished', 'failed', 'unknown']) {
    const f = fixture({ dispatchFlow: 'printer_screen', reviewReady: false,
      printers: [printer({ status: { state: state === 'running' ? 'printing' : state, observedAt: timestamp },
        activeRun: { id: 'file-run', state, error: state === 'failed' ? 'File preparation failed' : null, recipe: recipe() } })] });
    f.state.preview = handoffPreview(); await f.refresh();
    f.run('fdmPrinterUi.receipts.set(fdmCycleKey(fdmPrinterUi.printers[0]),{phase:"accepted",sendOnly:true,message:"Waiting for workshop Mac"});fdmRenderPrinters();');
    const html = f.element('fdmPrinterCards').innerHTML;
    assert.doesNotMatch(html, /fdm-send-progress__spinner/, state);
    assert.doesNotMatch(f.run('fdmRenderSendNext(fdmPrinterUi.printers[0])'), /FILE REQUEST ACCEPTED|Waiting for workshop Mac/, state);
    if (state === 'failed') assert.match(html, /failed|File preparation failed/i);
    if (state === 'unknown') assert.match(html, /uncertain|Check.*printer/i);
    assert.ok(f.calls.every(call => call.method === 'GET'));
  }
});

test('a failed HTTP handoff stops the spinner and a clear-only request does not pretend to send a file', async () => {
  const failed = fixture({ dispatchFlow: 'printer_screen', reviewReady: false });
  failed.state.preview = handoffPreview(); await failed.refresh();
  failed.state.postHandler = () => { throw new Error('Connection lost'); };
  await failed.run('fdmSendNextToPrinter("test-h2s","test-cycle-1")');
  assert.doesNotMatch(failed.element('fdmPrinterCards').innerHTML, /fdm-send-progress__spinner/);
  assert.match(failed.element('fdmPrinterCards').innerHTML, /Connection lost|not confirmed|RETRY FILE SEND/i);

  const clearing = fixture({ dispatchFlow: 'printer_screen', reviewReady: false,
    printers: [printer({ activeRun: { id: 'last-plate', state: 'finished', recipe: recipe() } })] });
  clearing.state.preview = handoffPreview({ target: null, recipes: [] }); await clearing.refresh();
  let finish;
  clearing.state.postHandler = (_call, response) => new Promise(resolve => { finish = () => resolve(response({ success: true,
    run: null, command: null, printer: printer({ activeRun: null, cycleId: 'cleared-cycle' }) })); });
  const pending = clearing.run('fdmSendNextToPrinter("test-h2s","test-cycle-1")');
  const html = clearing.run('fdmRenderSendNext(fdmPrinterUi.printers[0])');
  assert.match(html, /fdm-send-progress__spinner/);
  assert.match(html, /Recording.*plate|Saving.*plate/i);
  assert.doesNotMatch(html, /Sending.*file|transferring/i);
  finish(); await pending;
});

test('PHOEBE without an H2S recipe offers an active setup action that opens its locked part and model without printing', async () => {
  const phoebe = printer({ id: 'phoebe', name: 'PHOEBE', model: 'H2S', nozzleMm: .4, activeRun: null,
    status: { state: 'finished', observedAt: timestamp, lanConnected: true, developerModeConfirmed: true,
      printingEnabled: true, dispatchEnabled: true, controllerAvailable: true } });
  const f = fixture({ dispatchFlow: 'automatic', reviewReady: false, printers: [phoebe] });
  f.state.data.recipes = [recipe({ id: 'x1c-only', sku: 'SIDEWINDER-GLK', compatibleModels: ['X1C'],
    sourceFileName: 'SIDEWINDER-GLKx1.gcode.3mf' })];
  f.state.preview = automaticPreview({ printerId: 'phoebe', recipes: [],
    target: { ...preview().target, sku: 'SIDEWINDER-GLK', title: 'Sidewinder GLK' },
    startNext: { canStart: false, blockReason: 'Set up a prepared 3MF recipe with a plate quantity that fits this request.', recipes: [], filamentOptions: [] } });
  await f.refresh();
  let html = f.element('fdmPrinterCards').innerHTML;
  assert.match(html, /class="fdm-send-next__primary" data-fdm-review-recipe="phoebe">SET UP H2S RECIPE/);
  assert.doesNotMatch(html, /data-fdm-send-next="phoebe"/);
  await f.run('fdmSendNextToPrinter("phoebe","test-cycle-1")');
  assert.ok(f.calls.every(call => call.method === 'GET'), 'setup cannot pass the print-request eligibility check');
  f.run('fdmInitializePrinters()');
  await new Promise(resolve => setImmediate(resolve));
  f.element('fdmPrinterCards').listeners.get('click')({ target: { closest: selector => selector === '[data-fdm-review-recipe]'
    ? { disabled: false, dataset: { fdmReviewRecipe: 'phoebe' } } : null } });
  assert.equal(f.element('fdmRecipeEditor').hidden, false);
  assert.equal(f.element('fdmRecipeSku').value, 'SIDEWINDER-GLK');
  assert.equal(f.element('fdmRecipeSku').readOnly, true);
  assert.equal(f.models.find(model => model.value === 'H2S').checked, true);
  assert.equal(f.models.filter(model => model.checked).length, 1);
  assert.equal(f.element('fdmRecipeQuantity').value, 1);
  assert.equal(f.element('fdmRecipeSourceUrl').value, '', 'an X1C recipe file is never copied into the H2S setup');
  assert.equal(f.element('fdmRecipeSourceName').value, '');
  assert.ok(f.calls.every(call => call.method === 'GET'));
});

test('automatic missing-recipe setup never replaces an active print or uncertain start action', async () => {
  for (const state of ['queued', 'preparing', 'sent', 'running', 'paused', 'unknown']) {
    const f = fixture({ dispatchFlow: 'automatic', reviewReady: false, printers: [printer({ activeRun: { id: 'current-run', state, recipe: recipe() } })] });
    f.state.preview = automaticPreview({ recipes: [], startNext: { canStart: false, recipes: [], filamentOptions: [] } });
    await f.refresh();
    assert.doesNotMatch(f.element('fdmPrinterCards').innerHTML, /class="fdm-send-next__primary" data-fdm-review-recipe/);
    await f.run('fdmSendNextToPrinter("test-h2s","test-cycle-1")');
    assert.ok(f.calls.every(call => call.method === 'GET'));
  }
});

test('automatic recipe changes keep an existing recipe model and plate count', async () => {
  const f = fixture({ dispatchFlow: 'automatic', reviewReady: false });
  f.state.preview = automaticPreview(); await f.refresh();
  assert.match(f.element('fdmPrinterCards').innerHTML, /data-fdm-review-recipe="test-h2s"[^>]*>Change recipe setup/);
  f.run('fdmConfigureNextRecipe("test-h2s")');
  assert.equal(f.element('fdmRecipeId').value, 'recipe-1');
  assert.equal(f.element('fdmRecipeQuantity').value, 5);
  assert.equal(f.models.find(model => model.value === 'H2S').checked, true);
});

test('automatic printing keeps the sole recipe and black feed selected and requests one start without checklists', async () => {
  const f = fixture({ dispatchFlow: 'automatic', reviewReady: false });
  f.state.preview = automaticPreview();
  f.state.preview.startNext.filamentOptions[0].requiredFilaments[0].suggestedSlot = feed();
  await f.refresh();
  const html = f.element('fdmPrinterCards').innerHTML;
  assert.match(html, /PRINT NEXT/); assert.match(html, /selected automatically/);
  assert.doesNotMatch(html, /Confirm recipe and colour|data-fdm-review-field="(?:mode|bedClear|materialConfirmed|filamentSlotVerified)"/);
  assert.doesNotMatch(html, /class="fdm-auto-mapping"|autoFilamentAll|type="radio"/,
    'an automatic single-filament match adds no picker or question');
  assert.match(html, /class="fdm-automatic-spool"><span[^>]*--fdm-filament-colour:#000000/);
  assert.match(html, /<strong>Black<\/strong> · AMS 1 · Slot 1/);
  assert.equal(f.run('fdmPrinterUi.reviews.get("test-h2s").recipeId'), 'recipe-1');
  assert.ok(f.calls.every(call => call.method === 'GET'));
  let finish;
  f.state.postHandler = (_call, response) => new Promise(resolve => { finish = () => resolve(response({ success: true,
    requestId: 'auto-print', printer: printer({ activeRun: { id: 'new-print', state: 'queued',
      recipe: recipe({ dispatchMode: 'lan_start', sourceFileName: 'resolved-TEST-PART-x5.gcode.3mf' }) } }) })); });
  const pending = f.run('fdmSendNextToPrinter("test-h2s","test-cycle-1")');
  await f.run('fdmSendNextToPrinter("test-h2s","test-cycle-1")');
  assert.match(f.element('fdmPrinterCards').innerHTML, /fdm-send-progress__spinner/);
  assert.doesNotMatch(f.element('fdmPrinterCards').innerHTML, /open the file on the printer|choose filament and press Print/i);
  const posts = f.calls.filter(call => call.method === 'POST'); assert.equal(posts.length, 1);
  assert.deepEqual(posts[0].body, { expectedCycle: 'test-cycle-1', idempotencyKey: '00000000-0000-4000-8000-000000000001',
    expectedFingerprint: 'start-fingerprint', recipeId: 'recipe-1', startAutomatically: true });
  finish(); await pending;
  assert.match(f.element('fdmPrinterCards').innerHTML, /Waiting for workshop Mac/);
  assert.match(f.element('fdmPrinterCards').innerHTML, /resolved-TEST-PART-x5\.gcode\.3mf/);
  assert.equal(f.run('fdmPrinterUi.receipts.values().next().value.fileName'), 'resolved-TEST-PART-x5.gcode.3mf');
});

test('a rejected automatic print stays visible through unchanged and interrupted polling until the operator reloads it', async () => {
  const f = fixture({ dispatchFlow: 'automatic', reviewReady: false });
  f.state.preview = automaticPreview(); await f.refresh();
  f.state.postHandler = (_call, response) => response({ success: false,
    error: 'The prepared file needs a supported plate.', code: 'FDM_SOURCE_INVALID' }, 400);
  await f.run('fdmSendNextToPrinter("test-h2s","test-cycle-1")');
  const error = f.run('fdmPrinterUi.reviews.get("test-h2s").error');
  assert.match(error, /prepared file needs a supported plate/);
  f.state.previewError = 'Temporary review connection failure';
  await f.refresh();
  assert.equal(f.run('fdmPrinterUi.reviews.get("test-h2s").error'), error);
  assert.equal(f.run('fdmPrinterUi.reviews.get("test-h2s").data.startNext.fingerprint'), 'start-fingerprint');
  f.state.previewError = null;
  for (let index = 0; index < 2; index++) {
    await f.refresh();
    assert.equal(f.run('fdmPrinterUi.reviews.get("test-h2s").error'), error);
    assert.equal(f.run('fdmAutomaticControl(fdmPrinterUi.printers[0]).enabled'), false);
    assert.match(visiblePrinterMarkup(f.element('fdmPrinterCards').innerHTML), /prepared file needs a supported plate.*Reload|Reload print request/);
    assert.match(f.element('fdmPrintersStatus').textContent, /prepared file needs a supported plate/);
    assert.equal(f.element('fdmPrintersStatus').dataset.type, 'error');
  }
  assert.equal(f.calls.filter(call => call.method === 'POST').length, 1);
  await f.run('fdmLoadNextReview("test-h2s")');
  assert.equal(f.run('fdmPrinterUi.reviews.get("test-h2s").error'), '');
  assert.equal(f.run('fdmAutomaticControl(fdmPrinterUi.printers[0]).enabled'), true);
  assert.equal(f.calls.filter(call => call.method === 'POST').length, 1, 'reload never retries a print');
});

test('a genuinely changed automatic request clears the old rejection without submitting another print', async () => {
  const f = fixture({ dispatchFlow: 'automatic', reviewReady: false });
  f.state.preview = automaticPreview(); await f.refresh();
  f.state.postHandler = (_call, response) => response({ success: false, error: 'Old recipe rejected' }, 422);
  await f.run('fdmSendNextToPrinter("test-h2s","test-cycle-1")');
  f.state.preview.startNext.fingerprint = 'updated-start-fingerprint';
  await f.refresh();
  assert.equal(f.run('fdmPrinterUi.reviews.get("test-h2s").error'), '');
  assert.equal(f.run('fdmAutomaticControl(fdmPrinterUi.printers[0]).enabled'), true);
  assert.equal(f.calls.filter(call => call.method === 'POST').length, 1);
});

test('an ambiguous automatic print asks only for its AMS choice and sends the chosen physical feed', async () => {
  const f = fixture({ dispatchFlow: 'automatic', reviewReady: false });
  f.state.preview = automaticPreview({ startNext: { filamentOptions: [{ recipeId: 'recipe-1', mode: 'single_colour', requiresMapping: true,
    requiredFilaments: [{ filamentIndex: 1, label: 'Black PLA', choices: [feed(), feed({ slotId: 3 })] }] }] } });
  await f.refresh();
  assert.match(f.element('fdmPrinterCards').innerHTML, /autoFilamentRoute:1/);
  await f.run('fdmSendNextToPrinter("test-h2s","test-cycle-1")');
  assert.ok(f.calls.every(call => call.method === 'GET'));
  f.run('fdmChangeReview("test-h2s","autoFilamentRoute:1","0:3")');
  await f.run('fdmSendNextToPrinter("test-h2s","test-cycle-1")');
  assert.deepEqual(f.calls.find(call => call.method === 'POST').body.filamentRouting, [{ filamentIndex: 1, amsId: 0, slotId: 3 }]);
  assert.equal(f.calls.find(call => call.method === 'POST').body.startAutomatically, true);
});

function colouredAutomaticOption(key, name, hex, slotId) {
  const suggested = feed({ slotId, name, colourHex: hex });
  return { recipeId: 'recipe-1', variantKey: key, mode: 'single_colour', usageKnown: true,
    requestedColour: name, requestedColourHex: hex, requiresMapping: true,
    requiredFilaments: [{ filamentIndex: 1, label: name, fileLabel: 'File filament 1', colourHex: '#000000', material: 'PLA',
      suggestedSlot: suggested, choices: [feed(), suggested] }] };
}

test('a uniquely suggested coloured spool still needs one operator tap before Print Next', async () => {
  const f = fixture({ dispatchFlow: 'automatic', reviewReady: false });
  f.state.preview = automaticPreview({ target: { ...preview().target,
    variantChoices: [{ key: 'purple', variantTitle: 'Purple', remaining: 10 }] },
  startNext: { filamentOptions: [colouredAutomaticOption('purple', 'Purple', '#800080', 2)] } });
  await f.refresh();
  let html = visiblePrinterMarkup(f.element('fdmPrinterCards').innerHTML);
  assert.match(html, /Suggested colour match|Suggested<\/span>/);
  assert.match(html, /Ordered colour: .*--fdm-filament-colour:#800080.*<strong>Purple<\/strong>/);
  const legend = html.match(/<legend>(.*?)<\/legend>/)?.[1];
  assert.match(legend, /--fdm-filament-colour:#000000/);
  assert.match(legend, /File filament 1/);
  assert.doesNotMatch(legend, /Purple/);
  assert.doesNotMatch(html, /type="radio"[^>]* checked/);
  assert.equal(f.run('fdmAutomaticControl(fdmPrinterUi.printers[0]).enabled'), false);
  await f.run('fdmSendNextToPrinter("test-h2s","test-cycle-1")');
  await f.refresh();
  assert.equal(f.run('fdmAutomaticControl(fdmPrinterUi.printers[0]).enabled'), false,
    'polling never promotes a suggestion into confirmation');
  assert.ok(f.calls.every(call => call.method === 'GET'));
  f.run('fdmChangeReview("test-h2s","autoFilamentRoute:1","0:2")');
  await f.refresh();
  assert.equal(f.run('fdmAutomaticControl(fdmPrinterUi.printers[0]).enabled'), true);
  html = visiblePrinterMarkup(f.element('fdmPrinterCards').innerHTML);
  assert.match(html, /type="radio"[^>]*value="0:2"[^>]* checked/);
  assert.doesNotMatch(html, /data-fdm-review-field="(?:filamentSlotVerified|materialConfirmed|singleColourPlateConfirmed)"/);
  assert.ok(f.calls.every(call => call.method === 'GET'), 'the spool tap does not print');
  await f.run('fdmSendNextToPrinter("test-h2s","test-cycle-1")');
  const post = f.calls.find(call => call.method === 'POST');
  assert.deepEqual(post.body.filamentRouting, [{ filamentIndex: 1, amsId: 0, slotId: 2 }]);
  assert.equal(post.body.variantKey, 'purple');
  assert.equal(f.state.prompts.length, 0);
});

test('changing a variant or receiving a new colour request for the same SKU clears the previous spool choice', async () => {
  const f = fixture({ dispatchFlow: 'automatic', reviewReady: false });
  const purple = colouredAutomaticOption('purple', 'Purple', '#800080', 2);
  const green = colouredAutomaticOption('green', 'AIRTAC Green', '#00AA00', 1);
  f.state.preview = automaticPreview({ target: { ...preview().target, variantChoices: [
    { key: 'purple', variantTitle: 'Purple', remaining: 5 }, { key: 'green', variantTitle: 'AIRTAC Green', remaining: 5 },
  ] }, startNext: { filamentOptions: [purple, green] } });
  await f.refresh();
  f.run('fdmChangeReview("test-h2s","variantKey","purple"); fdmChangeReview("test-h2s","autoFilamentRoute:1","0:2")');
  assert.equal(f.run('fdmAutomaticControl(fdmPrinterUi.printers[0]).enabled'), true);
  f.run('fdmChangeReview("test-h2s","variantKey","green")');
  assert.deepEqual(clone(f.run('fdmPrinterUi.reviews.get("test-h2s").automaticRouting')), {});
  assert.equal(f.run('fdmAutomaticControl(fdmPrinterUi.printers[0]).enabled'), false);
  await f.refresh();
  assert.equal(f.run('fdmAutomaticPlan(fdmPrinterUi.printers[0]).rows[0].selectedKey'), '');
  f.run('fdmChangeReview("test-h2s","autoFilamentRoute:1","0:1")');
  assert.equal(f.run('fdmAutomaticControl(fdmPrinterUi.printers[0]).enabled'), true);
  f.state.preview.target = { ...preview().target, variantChoices: [{ key: 'purple', variantTitle: 'Purple', remaining: 5 }] };
  f.state.preview.startNext.fingerprint = 'next-order-same-sku-purple';
  await f.refresh();
  assert.equal(f.run('fdmPrinterUi.reviews.get("test-h2s").variantKey'), 'purple');
  assert.deepEqual(clone(f.run('fdmPrinterUi.reviews.get("test-h2s").automaticRouting')), {});
  assert.equal(f.run('fdmAutomaticControl(fdmPrinterUi.printers[0]).enabled'), false);
  assert.ok(f.calls.every(call => call.method === 'GET'));
});

test('multicolour automatic prints display each backend-suggested feed for review without material checkboxes', async () => {
  const purple = feed({ slotId: 2, name: 'Purple', colourHex: '#800080' });
  const f = fixture({ dispatchFlow: 'automatic', reviewReady: false });
  f.state.preview = automaticPreview({ startNext: { filamentOptions: [{ recipeId: 'recipe-1', mode: 'multi_colour', requiresMapping: true,
    requiredFilaments: [{ filamentIndex: 1, label: 'Black', automaticSlot: feed(), choices: [feed()] },
      { filamentIndex: 2, label: 'Purple', automaticSlot: purple, choices: [purple] }] }] } });
  await f.refresh();
  const html = f.element('fdmPrinterCards').innerHTML;
  assert.match(html, /Check the filament slots/); assert.match(html, /autoFilamentRoute:1/); assert.match(html, /autoFilamentRoute:2/);
  assert.doesNotMatch(html, /data-fdm-review-field="(?:materialConfirmed|filamentSlotVerified|singleColourPlateConfirmed)"/);
  await f.run('fdmSendNextToPrinter("test-h2s","test-cycle-1")');
  assert.deepEqual(f.calls.find(call => call.method === 'POST').body.filamentRouting,
    [{ filamentIndex: 1, amsId: 0, slotId: 0 }, { filamentIndex: 2, amsId: 0, slotId: 2 }]);
});

test('automatic filament mapping shows native colour tiles grouped by AMS and external spool', async () => {
  const red = feed({ slotId: 3, name: 'Red', colourHex: '#E32636' });
  const external = feed({ amsId: 255, slotId: 0, name: 'External black' });
  const f = fixture({ dispatchFlow: 'automatic', reviewReady: false });
  f.state.preview = automaticPreview({ target: { ...preview().target,
    variantChoices: [{ key: 'red-order', variantTitle: 'Red', remaining: 10 }] },
  startNext: { filamentOptions: [{ recipeId: 'recipe-1', variantKey: 'red-order', requiresMapping: true, usageKnown: true,
    requiredFilaments: [{ filamentIndex: 1, label: 'File filament 1', colourHex: '#E32636', material: 'PLA',
      automaticSlot: red, choices: [feed(), red, external] }] }] } });
  await f.refresh();
  const html = visiblePrinterMarkup(f.element('fdmPrinterCards').innerHTML);
  assert.match(html, /role="radiogroup"/);
  assert.match(html, /type="radio"[^>]*value="0:3"[^>]*checked/);
  assert.match(html, /AMS 1<\/h5>/); assert.match(html, /External spool<\/h5>/);
  assert.match(html, /Slot 1/); assert.match(html, /Slot 4/);
  assert.match(html, /--fdm-filament-colour:#E32636/);
  assert.match(html, /Ordered colour: .*<strong>Red<\/strong>/);
  assert.match(html, /file lists colours; the AMS holds your loaded spools/);
  assert.doesNotMatch(html, /<select[^>]*autoFilamentRoute|value="0:1"|value="0:2"/,
    'only choices supplied by the server become selectable tiles');
  assert.ok(f.calls.every(call => call.method === 'GET'));
  const css = fs.readFileSync(path.join(__dirname, '../../frontend/public/css/fdm-printers.css'), 'utf8');
  assert.match(css, /input:focus-visible \+ \.fdm-spool-tile__surface/);
  assert.match(css, /input:checked \+ \.fdm-spool-tile__surface/);
});

test('one-spool selection explicitly maps every used filament only to a shared compatible slot', async () => {
  const purple = feed({ slotId: 2, name: 'Purple', colourHex: '#800080' });
  const exclusive = feed({ amsId: 1, slotId: 0, name: 'Other AMS' });
  const f = fixture({ dispatchFlow: 'automatic', reviewReady: false });
  f.state.preview = automaticPreview({ startNext: { filamentOptions: [{ recipeId: 'recipe-1', requiresMapping: true, usageKnown: true,
    requiredFilaments: [{ filamentIndex: 1, label: 'Black', colourHex: '#000000', automaticSlot: feed(), choices: [feed(), purple] },
      { filamentIndex: 3, label: 'Purple', colourHex: '#800080', automaticSlot: purple, choices: [feed(), purple, exclusive] }] }] } });
  await f.refresh();
  assert.match(f.element('fdmPrinterCards').innerHTML, /Use one spool for the whole print/);
  assert.match(f.element('fdmPrinterCards').innerHTML, /This plate uses multiple file filaments/);
  assert.deepEqual(clone(f.run('fdmAutomaticPlan(fdmPrinterUi.printers[0]).filamentRouting')),
    [{ filamentIndex: 1, amsId: 0, slotId: 0 }, { filamentIndex: 3, amsId: 0, slotId: 2 }],
    'opening the picker never collapses a multicolour file to one spool');
  f.run('fdmChangeReview("test-h2s","autoFilamentAll","1:0")');
  assert.deepEqual(clone(f.run('fdmPrinterUi.reviews.get("test-h2s").automaticRouting')), {});
  f.run('fdmChangeReview("test-h2s","autoFilamentAll","0:0")');
  assert.deepEqual(clone(f.run('fdmAutomaticPlan(fdmPrinterUi.printers[0]).filamentRouting')),
    [{ filamentIndex: 1, amsId: 0, slotId: 0 }, { filamentIndex: 3, amsId: 0, slotId: 0 }]);
  assert.match(f.element('fdmPrinterCards').innerHTML, /data-fdm-one-spool="test-h2s" open/);
  await f.refresh();
  assert.equal(f.run('fdmPrinterUi.reviews.get("test-h2s").singleSpoolOpen'), true);
  assert.ok(f.calls.every(call => call.method === 'GET'), 'spool selection never requests a print');
  await f.run('fdmSendNextToPrinter("test-h2s","test-cycle-1")');
  assert.deepEqual(f.calls.find(call => call.method === 'POST').body.filamentRouting,
    [{ filamentIndex: 1, amsId: 0, slotId: 0 }, { filamentIndex: 3, amsId: 0, slotId: 0 }]);
});

test('unshared slots cannot override all filaments, and unknown palette usage is explained', async () => {
  const purple = feed({ slotId: 2, name: 'Purple', colourHex: '#800080' });
  const f = fixture({ dispatchFlow: 'automatic', reviewReady: false });
  f.state.preview = automaticPreview({ startNext: { filamentOptions: [{ recipeId: 'recipe-1', requiresMapping: true, usageKnown: false,
    requiredFilaments: [{ filamentIndex: 1, label: 'Black', choices: [feed()] },
      { filamentIndex: 2, label: 'Purple', choices: [purple] }] }] } });
  await f.refresh();
  const html = f.element('fdmPrinterCards').innerHTML;
  assert.match(html, /saved palette could not be narrowed down/);
  assert.doesNotMatch(html, /Use one spool for the whole print/);
  f.run('fdmChangeReview("test-h2s","autoFilamentAll","0:0")');
  assert.deepEqual(clone(f.run('fdmPrinterUi.reviews.get("test-h2s").automaticRouting')), {});
  assert.equal(f.run('fdmAutomaticPlan(fdmPrinterUi.printers[0]).complete'), false);
  assert.ok(f.calls.every(call => call.method === 'GET'));
});

test('filament tile selections and keyboard focus survive unchanged polling and names and colours are escaped', async () => {
  const f = fixture({ dispatchFlow: 'automatic', reviewReady: false });
  f.state.preview = automaticPreview({ startNext: { filamentOptions: [{ recipeId: 'recipe-1', requiresMapping: true,
    requiredFilaments: [{ filamentIndex: 1, label: '<File colour>', colourHex: 'red; background:url(bad)',
      choices: [feed(), feed({ slotId: 3, name: '<Black spool>', colourHex: '#111111' })] }] }] } });
  await f.refresh();
  f.run('fdmChangeReview("test-h2s","autoFilamentRoute:1","0:3")');
  const dataset = { fdmReviewPrinter: 'test-h2s', fdmReviewField: 'autoFilamentRoute:1' };
  f.context.document.activeElement = { type: 'radio', dataset, value: '0:3' };
  let focusCalls = 0;
  f.state.reviewFields = [{ type: 'radio', dataset, value: '0:3', focus: () => { focusCalls += 1; } }];
  await f.refresh();
  assert.ok(focusCalls > 0, 'native arrow-key focus is restored after the card is refreshed');
  assert.equal(f.run('fdmPrinterUi.reviews.get("test-h2s").automaticRouting[1]'), '0:3');
  const html = f.element('fdmPrinterCards').innerHTML;
  assert.match(html, /&lt;File colour&gt;/); assert.match(html, /&lt;Black spool&gt;/);
  assert.match(html, /data-unknown="true"/);
  assert.doesNotMatch(html, /style="[^"]*url\(|<Black spool>|<File colour>/);
  assert.ok(f.calls.every(call => call.method === 'GET'));
});

function uploadedAutomaticFixture({ storage = new Map() } = {}) {
  const run = { id: 'uploaded-job', recipeId: 'recipe-1', state: 'awaiting_start',
    uploadedFileName: 'airtac-EXISTING.gcode.3mf', recipe: recipe({ dispatchMode: 'printer_screen' }) };
  const f = fixture({ dispatchFlow: 'automatic', reviewReady: false, storage,
    printers: [printer({ status: { state: 'idle', observedAt: timestamp }, activeRun: run })] });
  const base = automaticPreview();
  f.state.preview = automaticPreview({ startUploaded: { runId: run.id, fileName: run.uploadedFileName,
    canStart: true, fingerprint: 'uploaded-fingerprint', filamentOptions: base.startNext.filamentOptions } });
  return { f, run };
}

test('an already uploaded job starts only from its explicit button and ignores the old accepted upload receipt', async () => {
  const storage = new Map([['fdmPrinters.clearNext.v1', JSON.stringify([{ printerId: 'test-h2s', cycleId: 'test-cycle-1',
    idempotencyKey: '11111111-1111-4111-8111-111111111111', phase: 'accepted', sendOnly: true }])]]);
  const { f, run } = uploadedAutomaticFixture({ storage });
  f.run('fdmReadReceipts()'); await f.refresh();
  assert.match(f.element('fdmPrinterCards').innerHTML, /START THIS JOB/);
  assert.equal(f.run('fdmAutomaticControl(fdmPrinterUi.printers[0]).enabled'), true);
  assert.ok(f.calls.every(call => call.method === 'GET'));
  let finish;
  f.state.postHandler = (_call, response) => new Promise(resolve => { finish = () => resolve(response({ success: true, requestId: 'start-uploaded',
    printer: printer({ activeRun: { ...run, state: 'queued', recipe: { ...run.recipe, dispatchMode: 'lan_start' } } }) })); });
  const pending = f.run('fdmStartUploadedJob("test-h2s","test-cycle-1")');
  await f.run('fdmStartUploadedJob("test-h2s","test-cycle-1")');
  assert.match(f.element('fdmPrinterCards').innerHTML, /Starting printer/);
  const posts = f.calls.filter(call => call.method === 'POST'); assert.equal(posts.length, 1);
  assert.equal(posts[0].url, '/api/fdm/printers/test-h2s/start-uploaded');
  assert.deepEqual(posts[0].body, { expectedCycle: 'test-cycle-1', idempotencyKey: '00000000-0000-4000-8000-000000000001',
    runId: 'uploaded-job', expectedFingerprint: 'uploaded-fingerprint' });
  finish(); await pending;
  f.state.data.printers[0] = printer({ activeRun: { ...run, state: 'running', recipe: { ...run.recipe, dispatchMode: 'lan_start' } },
    status: { state: 'printing', observedAt: timestamp, progress: 1 } });
  await f.refresh();
  assert.match(f.element('fdmPrinterCards').innerHTML, /Printing/);
  assert.doesNotMatch(f.element('fdmPrinterCards').innerHTML, /fdm-send-progress__spinner|find the file on the printer/);
});

test('an uncertain uploaded-file start survives reload and retries exactly the same request without resending its file', async () => {
  const { f: first } = uploadedAutomaticFixture(); await first.refresh();
  first.state.postHandler = () => { throw new Error('Connection lost'); };
  await first.run('fdmStartUploadedJob("test-h2s","test-cycle-1")');
  const original = first.calls.find(call => call.method === 'POST').body;
  const { f: reloaded } = uploadedAutomaticFixture({ storage: first.storage });
  reloaded.run('fdmReadReceipts()'); await reloaded.refresh();
  assert.ok(reloaded.calls.every(call => call.method === 'GET'));
  assert.match(reloaded.element('fdmPrinterCards').innerHTML, /RETRY PRINT REQUEST/);
  await reloaded.run('fdmStartUploadedJob("test-h2s","test-cycle-1")');
  assert.deepEqual(reloaded.calls.find(call => call.method === 'POST').body, original);
  assert.ok(reloaded.calls.filter(call => call.method === 'POST').every(call => call.url.endsWith('/start-uploaded')));
});

test('automatic refresh reconnects to an accepted print without resubmitting or claiming that upload is completion', async () => {
  const f = fixture({ dispatchFlow: 'automatic', reviewReady: false, printers: [printer({ activeRun: { id: 'accepted-print',
    state: 'sent', recipe: recipe({ dispatchMode: 'lan_start' }) } })] });
  f.state.preview = automaticPreview(); await f.refresh();
  assert.match(f.element('fdmPrinterCards').innerHTML, /Waiting for printer confirmation/);
  assert.match(f.element('fdmPrinterCards').innerHTML, /can take a few minutes/);
  assert.match(f.element('fdmPrintersStatus').textContent, /has not confirmed this job yet/);
  assert.equal(f.element('fdmPrintersStatus').dataset.type, 'info');
  assert.doesNotMatch(f.element('fdmPrinterCards').innerHTML, /File uploaded|open the file on the printer/);
  assert.ok(f.calls.every(call => call.method === 'GET'));
});

test('polling preserves an uncertain-start warning until the matching run genuinely confirms printing', async () => {
  const unconfirmed = printer({ activeRun: { id: 'requested-run', state: 'unknown', jobKey: 'requested-run',
    error: 'The printer has not confirmed the requested job. Check it before continuing.', recipe: recipe({ dispatchMode: 'lan_start' }) },
  status: { state: 'printing', observedAt: timestamp, jobKey: 'unrelated-run', progress: 27 } });
  const f = fixture({ dispatchFlow: 'automatic', reviewReady: false, printers: [unconfirmed] });
  f.state.preview = automaticPreview();
  await f.refresh();
  assert.equal(f.element('fdmPrintersStatus').dataset.type, 'error');
  assert.match(f.element('fdmPrintersStatus').textContent, /has not confirmed the requested job/);
  assert.match(f.element('fdmPrinterCards').innerHTML, /data-state="unknown">Needs checking/);
  assert.doesNotMatch(f.element('fdmPrinterCards').innerHTML, /data-state="printing"|aria-label="Test H2S print progress"/);
  f.run('fdmScheduleRefresh()'); await f.timers[0]();
  assert.match(f.element('fdmPrintersStatus').textContent, /has not confirmed the requested job/);
  assert.equal(f.element('fdmPrintersStatus').dataset.type, 'error');
  f.state.data.printers[0] = { ...unconfirmed, activeRun: { ...unconfirmed.activeRun, state: 'running', error: null },
    status: { ...unconfirmed.status, jobKey: 'requested-run' } };
  await f.refresh();
  assert.equal(f.element('fdmPrintersStatus').dataset.type, 'success');
  assert.match(f.element('fdmPrintersStatus').textContent, /Printer confirmed printing: Test H2S/);
  assert.match(f.element('fdmPrinterCards').innerHTML, /data-state="printing"/);
  assert.doesNotMatch(f.element('fdmPrinterCards').innerHTML, /has not confirmed the requested job|Waiting for printer confirmation/);
  assert.ok(f.calls.every(call => call.method === 'GET'), 'confirmation polling never sends another start');
});

test('a sent job remains waiting through early busy telemetry and browser reload, without claiming printing', async () => {
  const sent = printer({ activeRun: { id: 'pending-run', state: 'sent', jobKey: 'pending-run', recipe: recipe({ dispatchMode: 'lan_start' }) },
    status: { state: 'printing', observedAt: timestamp, jobKey: null, progress: 1 } });
  const f = fixture({ dispatchFlow: 'automatic', reviewReady: false, printers: [sent] });
  f.state.preview = automaticPreview(); await f.refresh();
  assert.match(f.element('fdmPrinterCards').innerHTML, /Waiting for confirmation/);
  assert.doesNotMatch(f.element('fdmPrinterCards').innerHTML, /data-state="printing"|<strong>Printing<\/strong>/);
  assert.equal(f.element('fdmPrintersStatus').dataset.type, 'info');
  const reloaded = fixture({ dispatchFlow: 'automatic', reviewReady: false, printers: [sent], storage: f.storage });
  reloaded.state.preview = automaticPreview(); reloaded.run('fdmReadReceipts(); fdmScheduleRefresh()');
  await reloaded.refresh(); await reloaded.timers[0]();
  assert.match(reloaded.element('fdmPrintersStatus').textContent, /Waiting for printer confirmation/);
  assert.ok(reloaded.calls.every(call => call.method === 'GET'));
});

test('refresh keeps real failed-run and unresolved request errors visible instead of restoring generic instructions', async () => {
  const failed = fixture({ printers: [printer({ activeRun: { id: 'failed', state: 'failed', error: 'Preparation failed before starting.', recipe: recipe() } })] });
  await failed.refresh(); await failed.refresh();
  assert.equal(failed.element('fdmPrintersStatus').dataset.type, 'error');
  assert.match(failed.element('fdmPrintersStatus').textContent, /Preparation failed before starting/);
  const unresolved = fixture({ printers: [printer({ activeRun: null })] });
  unresolved.run('fdmPrinterUi.receipts.set("unresolved", { printerId:"test-h2s",cycleId:"test-cycle-1",phase:"uncertain",message:"The request result was not confirmed." });');
  await unresolved.refresh();
  assert.equal(unresolved.element('fdmPrintersStatus').dataset.type, 'error');
  assert.match(unresolved.element('fdmPrintersStatus').textContent, /result was not confirmed/);
  unresolved.state.data.printers[0].cycleId = 'new-cycle';
  await unresolved.refresh();
  assert.equal(unresolved.element('fdmPrintersStatus').dataset.type, 'info', 'old-cycle receipts must not resurrect old warnings');
  assert.ok([...failed.calls, ...unresolved.calls].every(call => call.method === 'GET'));
});

test('failed application runs override a previous finished printer badge, including requests that never started', async () => {
  for (const failureBeforeStart of [false, true]) {
    const f = fixture({ mode: 'summary', printers: [printer({ failureBeforeStart,
      activeRun: { id: 'failed-request', state: 'failed', error: 'The request failed.',
        recipe: recipe({ sku: 'SIDEWINDER-SHOTGUN-SHELL' }) },
      status: { state: 'finished', observedAt: timestamp, jobKey: 'previous-finished-run', progress: 100 },
    })] });
    await f.refresh();
    const html = f.element('fdmPrinterCards').innerHTML;
    assert.match(html, failureBeforeStart
      ? /class="fdm-printer-state" data-state="failed">Print did not start<\/span>/
      : /class="fdm-printer-state" data-state="failed">Failed<\/span>/);
    assert.doesNotMatch(html, /class="fdm-printer-state" data-state="finished"/);
    assert.match(visiblePrinterMarkup(html), /SIDEWINDER-SHOTGUN-SHELL/);
    assert.ok(f.calls.every(call => call.method === 'GET'));
  }
});

test('failed-before-start recovery stays on the original job when the next request has no recipe', async () => {
  const f = fixture({ dispatchFlow: 'automatic', reviewReady: false, printers: [printer({ failureBeforeStart: true,
    canReportFailure: true, failureBlockReason: null,
    activeRun: { id: 'failed-request', state: 'failed', error: 'The controller rejected this request before it started.',
      recipe: recipe({ sku: 'SIDEWINDER-SHOTGUN-SHELL', quantityPerPlate: 2 }) },
    status: { state: 'finished', observedAt: timestamp, jobKey: 'previous-finished-run', progress: 100 },
  })] });
  f.state.preview = automaticPreview({ recipes: [], target: { ...preview().target, sku: 'AT200', remaining: 1 },
    startNext: { canStart: false, blockReason: 'The next request needs a recipe.', recipes: [], filamentOptions: [] } });
  await f.refresh();
  let html = visiblePrinterMarkup(f.element('fdmPrinterCards').innerHTML);
  assert.match(html, /Print did not start/);
  assert.match(html, /SIDEWINDER-SHOTGUN-SHELL/);
  assert.match(html, /CLEAR &amp; RETRY THIS JOB/);
  assert.match(html, /Return to queue/);
  assert.doesNotMatch(html, /Next job: AT200|Choose the file and save this part|Good parts recovered|data-fdm-failure-field/);
  assert.equal(f.run('fdmFailureForm(fdmPrinterUi.printers[0]).goodQuantity'), '0');
  assert.equal(f.run('fdmFailureForm(fdmPrinterUi.printers[0]).bedClear'), false,
    'rendering recovery does not acknowledge the physical bed');
  f.run('fdmFailureForm(fdmPrinterUi.printers[0]).open=false; fdmRenderPrinters()');
  html = visiblePrinterMarkup(f.element('fdmPrinterCards').innerHTML);
  assert.match(html, /CLEAR &amp; RETRY THIS JOB/);
  assert.ok(f.calls.every(call => call.method === 'GET'), 'rendering recovery never requeues or starts a print');
  f.run('fdmInitializePrinters(); window.failureClickArgs=null; fdmReportFailure=(...args)=>{window.failureClickArgs=args}');
  f.element('fdmPrinterCards').listeners.get('click')({ target: { closest: selector => selector === '[data-fdm-failure-action]'
    ? { disabled: false, dataset: { fdmFailurePrinter: 'test-h2s', fdmCycle: 'test-cycle-1', fdmFailureAction: 'retry', fdmFailureClear: 'true' } }
    : null } });
  assert.deepEqual(clone(f.run('window.failureClickArgs')), ['test-h2s', 'test-cycle-1', 'retry', true]);
});

for (const action of ['retry', 'requeue']) {
  test(`failed-before-start ${action} needs an explicit bed-clear click and submits zero for the original run`, async () => {
    const f = fixture({ dispatchFlow: 'automatic', reviewReady: false, printers: [printer({ failureBeforeStart: true,
      canReportFailure: true, activeRun: { id: 'failed-request', state: 'failed', recipe: recipe({ quantityPerPlate: 2 }) },
    })] });
    f.state.preview = automaticPreview({ recipes: [], startNext: { canStart: false, recipes: [], filamentOptions: [] } });
    await f.refresh();
    await f.run(`fdmReportFailure('test-h2s','test-cycle-1','${action}')`);
    assert.ok(f.calls.every(call => call.method === 'GET'));
    let finish;
    f.state.postHandler = (_call, response) => new Promise(resolve => { finish = () => resolve(response({ success: true,
      printer: printer({ activeRun: null }), message: 'Recovery recorded.' })); });
    f.run('fdmFailureForm(fdmPrinterUi.printers[0]).goodQuantity="2"');
    const pending = f.run(`fdmReportFailure('test-h2s','test-cycle-1','${action}',true)`);
    await f.run(`fdmReportFailure('test-h2s','test-cycle-1','${action}',true)`);
    const posts = f.calls.filter(call => call.method === 'POST');
    assert.equal(posts.length, 1);
    assert.equal(posts[0].url, '/api/fdm/printers/test-h2s/failure');
    assert.deepEqual(posts[0].body, { runId: 'failed-request', expectedCycle: 'test-cycle-1',
      idempotencyKey: '00000000-0000-4000-8000-000000000001', action, goodQuantity: 0, reason: '', bedClear: true,
      allowSurplus: false });
    finish(); await pending;
    assert.ok(f.calls.filter(call => call.method === 'POST').every(call => call.url.endsWith('/failure')));
  });
}

test('automatic clear of the last plate remains a clearance without requiring any mapping or recipe', async () => {
  const f = fixture({ dispatchFlow: 'automatic', reviewReady: false, printers: [printer({ activeRun: {
    id: 'last', state: 'finished', quantity: 5, recipe: recipe({ dispatchMode: 'lan_start' }) } })] });
  f.state.preview = automaticPreview({ target: null, recipes: [], startNext: { filamentOptions: [] } });
  await f.refresh(); assert.match(f.element('fdmPrinterCards').innerHTML, /CLEAR FINISHED PLATE/);
  await f.run('fdmSendNextToPrinter("test-h2s","test-cycle-1")');
  const body = f.calls.find(call => call.method === 'POST').body;
  assert.equal(body.startAutomatically, true); assert.equal(body.recipeId, undefined); assert.equal(body.filamentRouting, undefined);
});

test('automatic printing refreshes the completed bed cycle so Clear & Print Next needs no separate reload', async () => {
  const f = fixture({ dispatchFlow: 'automatic', reviewReady: false });
  f.state.preview = automaticPreview(); await f.refresh();
  f.state.data.printers[0] = printer({ cycleId: 'completed-cycle', activeRun: { id: 'completed-job', state: 'finished',
    recipe: recipe({ dispatchMode: 'lan_start' }) } });
  f.state.preview = automaticPreview({ cycleId: 'completed-cycle', startNext: { fingerprint: 'completed-fingerprint' } });
  await f.refresh();
  assert.equal(f.run('fdmPrinterUi.reviews.get("test-h2s").stale'), false);
  assert.equal(f.run('fdmAutomaticControl(fdmPrinterUi.printers[0]).enabled'), true);
  assert.equal(f.run('fdmAutomaticControl(fdmPrinterUi.printers[0]).label'), 'CLEAR & PRINT NEXT');
  assert.ok(f.calls.every(call => call.method === 'GET'), 'a new cycle refresh never starts a print without a tap');
});

function failurePrinter(overrides = {}) {
  return printer({ canReportFailure: true, failureBlockReason: null,
    activeRun: { id: 'failed-run', state: 'failed', jobKey: 'failed-run', recipe: recipe() },
    status: { state: 'failed', observedAt: timestamp, jobKey: 'failed-run' }, ...overrides });
}

const readyFailure = f => f.run('Object.assign(fdmFailureForm(fdmPrinterUi.printers[0]), { open:true, bedClear:true });');

test('failure recovery is read-only on summaries and opens only by an operator for a finished print', async () => {
  const summary = fixture({ mode: 'summary', printers: [failurePrinter()] }); await summary.refresh();
  assert.doesNotMatch(summary.element('fdmPrinterCards').innerHTML, /data-fdm-failure|Record failed print/);
  await summary.run('fdmReportFailure("test-h2s","test-cycle-1","retry")');
  assert.ok(summary.calls.every(call => call.method === 'GET'));
  const finished = fixture({ printers: [failurePrinter({ activeRun: { id: 'failed-run', state: 'finished', recipe: recipe() } })] });
  await finished.refresh();
  assert.match(finished.element('fdmPrinterCards').innerHTML, /Mark print failed/);
  assert.doesNotMatch(finished.element('fdmPrinterCards').innerHTML, /Record failed print/);
  readyFailure(finished); finished.run('fdmRenderPrinters()');
  assert.match(finished.element('fdmPrinterCards').innerHTML, /Record failed print/);
  assert.ok(finished.calls.every(call => call.method === 'GET'));
});

test('failed print recovery defaults to zero good parts and only the explicit requeue button records its outcome', async () => {
  const f = fixture({ printers: [failurePrinter()] }); await f.refresh();
  assert.match(f.element('fdmPrinterCards').innerHTML, /Record failed print/);
  assert.equal(f.run('fdmFailureForm(fdmPrinterUi.printers[0]).goodQuantity'), '0');
  await f.run('fdmReportFailure("test-h2s","test-cycle-1","requeue")');
  assert.ok(f.calls.every(call => call.method === 'GET'), 'bed clearance is required before releasing reservations');
  readyFailure(f);
  f.run('fdmFailureForm(fdmPrinterUi.printers[0]).reason = "  Came loose  ";');
  f.state.postHandler = (call, response) => response({ success: true, requestId: 'failure-recorded', action: call.body.action,
    run: null, command: null, printer: failurePrinter({ activeRun: null, cycleId: 'after-failure' }), message: 'Remaining parts returned to queue.' });
  await f.run('fdmReportFailure("test-h2s","test-cycle-1","requeue")');
  const posts = f.calls.filter(call => call.method === 'POST');
  assert.equal(posts.length, 1); assert.equal(posts[0].url, '/api/fdm/printers/test-h2s/failure');
  assert.deepEqual(posts[0].body, { runId: 'failed-run', expectedCycle: 'test-cycle-1',
    idempotencyKey: '00000000-0000-4000-8000-000000000001', action: 'requeue', goodQuantity: 0,
    reason: 'Came loose', bedClear: true, allowSurplus: false });
  assert.equal(f.run('fdmPrinterUi.printers[0].activeRun'), null);
  assert.match(f.element('fdmPrintersStatus').textContent, /returned to queue/);
});

test('retry failed print uses the failure endpoint with the original run, never global Clear and Next', async () => {
  const f = fixture({ printers: [failurePrinter()] }); await f.refresh(); readyFailure(f);
  f.run('Object.assign(fdmFailureForm(fdmPrinterUi.printers[0]), { goodQuantity:"2", allowSurplus:true });');
  f.state.postHandler = (_call, response) => response({ success: true, requestId: 'retry-recorded', action: 'retry',
    run: { id: 'new-run' }, command: { id: 'new-command' }, printer: failurePrinter({ cycleId: 'new-cycle', activeRun: {
      id: 'new-run', state: 'queued', recipe: recipe(), retryOfRunId: 'failed-run' } }), message: 'Same print queued on this printer.' });
  await f.run('fdmReportFailure("test-h2s","test-cycle-1","retry")');
  const posts = f.calls.filter(call => call.method === 'POST');
  assert.equal(posts.length, 1); assert.match(posts[0].url, /\/failure$/);
  assert.equal(posts[0].body.action, 'retry'); assert.equal(posts[0].body.runId, 'failed-run');
  assert.equal(posts[0].body.goodQuantity, 2); assert.equal(posts[0].body.allowSurplus, true);
  assert.match(f.element('fdmPrinterCards').innerHTML, /Retry of failed print/);
});

test('failure controls reject invalid recovered counts, stale cycles and printers that cannot report failure', async () => {
  for (const count of ['', '-1', '1.5', '6', '9007199254740992', 'nan']) {
    const f = fixture({ printers: [failurePrinter()] }); await f.refresh(); readyFailure(f);
    f.run(`fdmFailureForm(fdmPrinterUi.printers[0]).goodQuantity = ${JSON.stringify(count)};`);
    await f.run('fdmReportFailure("test-h2s","test-cycle-1","retry")');
    assert.ok(f.calls.every(call => call.method === 'GET'), `invalid count ${count} must not dispatch`);
    assert.match(f.element('fdmPrinterCards').innerHTML, /number of good parts recovered/);
  }
  for (const overrides of [
    { canReportFailure: false, status: { state: 'printing', observedAt: timestamp }, failureBlockReason: 'Stop the print first.' },
    { canReportFailure: false, status: { state: 'offline', observedAt: timestamp } },
    { status: { state: 'failed', observedAt: timestamp, controllerAvailable: false, controllerOwner: 'Production' } },
  ]) {
    const f = fixture({ printers: [failurePrinter(overrides)] }); await f.refresh(); readyFailure(f);
    await f.run('fdmReportFailure("test-h2s","test-cycle-1","requeue")');
    assert.ok(f.calls.every(call => call.method === 'GET'));
  }
  const stale = fixture({ printers: [failurePrinter()] }); await stale.refresh(); readyFailure(stale);
  await stale.run('fdmReportFailure("test-h2s","older-cycle","requeue")');
  assert.ok(stale.calls.every(call => call.method === 'GET'));
});

test('double tapping failed-print retry sends one request and shows loading while it is pending', async () => {
  const f = fixture({ printers: [failurePrinter()] }); await f.refresh(); readyFailure(f);
  let finish;
  f.state.postHandler = (_call, response) => new Promise(resolve => { finish = () => resolve(response({ success: true,
    requestId: 'retry', printer: failurePrinter({ cycleId: 'new-cycle', activeRun: { id: 'new-run', state: 'queued', recipe: recipe() } }) })); });
  const pending = f.run('fdmReportFailure("test-h2s","test-cycle-1","retry")');
  await f.run('fdmReportFailure("test-h2s","test-cycle-1","retry")');
  assert.equal(f.calls.filter(call => call.method === 'POST').length, 1);
  assert.match(f.element('fdmPrinterCards').innerHTML, /Preparing retry|Recording failed print/);
  assert.doesNotMatch(f.element('fdmPrinterCards').innerHTML, /data-fdm-failure-action/);
  finish(); await pending;
});

test('uncertain failure recovery survives reload and replays the original outcome even after the printer cycle changes', async () => {
  const first = fixture({ printers: [failurePrinter()] }); await first.refresh(); readyFailure(first);
  first.run('Object.assign(fdmFailureForm(fdmPrinterUi.printers[0]), { goodQuantity:"2", reason:"Bed adhesion", allowSurplus:true });');
  first.state.postHandler = () => { throw new Error('Connection lost'); };
  await first.run('fdmReportFailure("test-h2s","test-cycle-1","retry")');
  const original = first.calls.find(call => call.method === 'POST').body;
  const reloaded = fixture({ storage: first.storage, printers: [failurePrinter({ cycleId: 'new-cycle', activeRun: null })] });
  reloaded.run('fdmReadReceipts(); fdmScheduleRefresh();'); await reloaded.refresh(); await reloaded.timers[0]();
  assert.ok(reloaded.calls.every(call => call.method === 'GET'), 'loading and polling never replay a failure command');
  assert.match(reloaded.element('fdmPrinterCards').innerHTML, /Check the same request/);
  assert.doesNotMatch(reloaded.element('fdmPrinterCards').innerHTML, /data-fdm-clear-next|data-fdm-send-next/);
  reloaded.run('Object.assign(fdmFailureForm(fdmPrinterUi.printers[0]), { goodQuantity:"5", reason:"Edited", allowSurplus:false, bedClear:true });');
  await reloaded.run('fdmReportFailure("test-h2s","new-cycle","requeue")');
  assert.deepEqual(reloaded.calls.find(call => call.method === 'POST').body, original);
});

test('failure recovery sends nothing when its durable browser receipt cannot be stored', async () => {
  const f = fixture({ printers: [failurePrinter()] }); await f.refresh(); readyFailure(f);
  f.state.storageFails = true;
  await f.run('fdmReportFailure("test-h2s","test-cycle-1","retry")');
  assert.ok(f.calls.every(call => call.method === 'GET'));
  assert.equal(f.run('fdmFailureReceipt(fdmPrinterUi.printers[0]).phase'), 'retry');
});

test('a surplus confirmation error leaves the failed job editable without retaining a retry command', async () => {
  const f = fixture({ printers: [failurePrinter()] }); await f.refresh(); readyFailure(f);
  f.state.postHandler = (_call, response) => response({ success: false, error: 'Confirm the surplus.', code: 'FDM_RETRY_SURPLUS_REQUIRED' }, 409);
  await f.run('fdmReportFailure("test-h2s","test-cycle-1","retry")');
  assert.equal(f.run('fdmFailureReceipt(fdmPrinterUi.printers[0])'), undefined);
  assert.match(f.element('fdmPrinterCards').innerHTML, /allowSurplus|extra parts go to overstock/);
  assert.match(f.element('fdmPrinterCards').innerHTML, /Confirm the surplus/);
  assert.equal(f.run('fdmFailureForm(fdmPrinterUi.printers[0]).allowSurplus'), false);
});

test('failed-print form retains typed recovery details across polling and escapes operator text', async () => {
  const f = fixture({ printers: [failurePrinter()] }); await f.refresh(); readyFailure(f);
  const reason = '<img src=x onerror=alert(1)>';
  f.run(`Object.assign(fdmFailureForm(fdmPrinterUi.printers[0]), { goodQuantity:"3", reason:${JSON.stringify(reason)} });`);
  f.run('fdmScheduleRefresh()'); await f.timers[0]();
  assert.equal(f.run('fdmFailureForm(fdmPrinterUi.printers[0]).goodQuantity'), '3');
  assert.equal(f.run('fdmFailureForm(fdmPrinterUi.printers[0]).reason'), reason);
  assert.match(f.element('fdmPrinterCards').innerHTML, /&lt;img src=x onerror=alert\(1\)&gt;/);
  assert.doesNotMatch(f.element('fdmPrinterCards').innerHTML, /<img/);
  assert.ok(f.calls.every(call => call.method === 'GET'));
});
