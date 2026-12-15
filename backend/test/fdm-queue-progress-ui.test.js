const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const source = fs.readFileSync(path.join(__dirname, '../../frontend/public/js/print-queue.js'), 'utf8');
const clone = value => JSON.parse(JSON.stringify(value));
const item = (extra = {}) => ({ id: 1, sku: 'TEST-PART', title: 'Test part', sourceType: 'catalog', typeRaw: 'FDM',
  stageKey: 'needs_printed', quantity: 4, childItems: [], ...extra });
function fixture(queue = 'fdm', items = [item()]) {
  const calls = [], elements = new Map();
  const element = id => {
    if (!elements.has(id)) elements.set(id, { textContent: '', innerHTML: '', value: '', dataset: {}, style: {}, hidden: false,
      classList: { toggle() {}, add() {}, remove() {} }, setAttribute() {}, addEventListener() {} });
    return elements.get(id);
  };
  const state = { items: clone(items) };
  const context = vm.createContext({ console, URL, URLSearchParams, Map, Set,
    document: { body: { dataset: { printQueueKey: queue } }, getElementById: element, querySelectorAll: () => [], addEventListener() {} },
    window: { location: { origin: 'http://queue.fixture' }, localStorage: { getItem: () => '[]', setItem() {} }, setTimeout() {} },
    fetch: async (url, options = {}) => {
      calls.push({ url, method: options.method || 'GET', ...(options.body ? { body: JSON.parse(options.body) } : {}) });
      return { ok: true, json: async () => ({ success: true, items: clone(state.items), projects: [], requirements: [] }) };
    },
  });
  vm.runInContext(source, context);
  const run = code => vm.runInContext(code, context);
  run(`printQueueItems = ${JSON.stringify(items)}`);
  return { calls, element, state, run, card: value => run(`renderQueueCard(${JSON.stringify(value)})`) };
}

test('FDM cards show exact confirmed, reserved and required component quantities with a printer-dashboard link', () => {
  const value = item({ quantity: 2, childItems: [{ sku: 'SMALL', quantity: 4 }],
    fdmProgress: { required: 6, good: 3, reserved: 2, remaining: 1, components: [
      { sku: 'TEST-PART', required: 2, good: 1, reserved: 1 }, { sku: 'SMALL', required: 4, good: 2, reserved: 1 },
    ] }, fdmReservation: { managed: true, runIds: ['run-a'], printerIds: ['test-h2s'] } });
  const f = fixture(); const html = f.card(value);
  assert.match(html, /Printed 3 \/ 6 required.*2 reserved.*1 still needed/);
  assert.match(html, /SMALL: 2 \/ 4 printed · 1 reserved/);
  assert.match(html, /href="\/fdm_printers.html">Tracked by printer dashboard/);
  assert.match(html, /draggable="false"/);
  assert.doesNotMatch(html, /data-print-delete-id|data-print-quantity-input-id/);
});

test('allocated or already credited FDM work cannot be moved, resized or deleted by stale controls', async () => {
  for (const extra of [{ fdmReservation: { managed: true } }, { fdmProgress: { reserved: 2, good: 0 } },
    { fdmProgress: { reserved: 0, good: 1 }, fdmReservation: { managed: true, completedHistory: true } }]) {
    const f = fixture('fdm', [item(extra)]);
    await f.run('movePrintItem(1, "complete"); updatePrintItemQuantity(1, 7); removePrintItem(1)');
    assert.equal(f.calls.length, 0);
    assert.match(f.element('printQueueStatus').textContent, /printer-managed quantities.*printer dashboard/);
  }
});

test('unallocated FDM cards retain manual dragging, quantity changes and deletion', async () => {
  const value = item({ fdmProgress: { required: 4, good: 0, reserved: 0, remaining: 4 } });
  const f = fixture('fdm', [value]); const html = f.card(value);
  assert.match(html, /draggable="true"/);
  assert.match(html, /data-print-delete-id="1"/);
  assert.match(html, /data-print-quantity-input-id="1"/);
  await f.run('movePrintItem(1, "in_build")');
  await f.run('updatePrintItemQuantity(1, 7)');
  await f.run('removePrintItem(1)');
  assert.deepEqual(f.calls.filter(call => call.method !== 'GET').map(call => [call.method, call.url]), [
    ['POST', '/api/print-queue/1/stage'], ['POST', '/api/print-queue/1/quantity'], ['DELETE', '/api/print-queue/1'],
  ]);
});

test('completed printer-managed cards retain Put Away while their printed counts stay protected', () => {
  const value = item({ stageKey: 'complete', fdmReservation: { managed: true, completedHistory: true },
    fdmProgress: { required: 4, good: 4, reserved: 0, remaining: 0 } });
  const f = fixture('fdm', [value]); const html = f.card(value);
  assert.match(html, /Printed 4 \/ 4 required/);
  assert.match(html, /data-print-put-away-id="1"/);
  assert.doesNotMatch(html, /data-print-delete-id|data-print-quantity-input-id/);
});

test('SLS manual approval and dragging are unaffected by FDM-only metadata and protections', () => {
  const value = item({ fdmReservation: { managed: true }, fdmProgress: { required: 4, good: 1, reserved: 2 } });
  const f = fixture('sls', [value]);
  assert.equal(f.run('isPrinterManagedFdmItem(printQueueItems[0])'), false);
  assert.match(f.card(value), /draggable="true"/);
  assert.doesNotMatch(f.card(value), /fdm-queue-progress|\/fdm_printers.html/);
  assert.match(f.card({ ...value, savedBuild: { projectId: 'saved-project', approved: true } }), /draggable="true"/);
  assert.match(f.card({ ...value, savedBuild: { projectId: 'saved-project', approved: false } }), /draggable="false"/);
});

test('mixed printer and rework cards offer explicit completion only when the server confirms rework is all that remains', async () => {
  const value = item({ fdmProgress: { required: 6, good: 4, reserved: 0, remaining: 2,
    manualReworkCompletionAllowed: true }, fdmReservation: { managed: true, completedHistory: true } });
  const f = fixture('fdm', [value]);
  assert.match(f.card(value), /Only manual rework remains/);
  assert.match(f.card(value), /data-fdm-rework-complete="1"[^>]*>Mark rework complete/);
  assert.match(f.card(value), /draggable="false"/);
  assert.doesNotMatch(f.card(value), /data-print-delete-id|data-print-quantity-input-id/);
  await f.run('Promise.all([completeFdmRework(1), completeFdmRework(1)])');
  assert.deepEqual(f.calls.filter(call => call.method !== 'GET'), [{
    url: '/api/fdm/queue/1/rework-complete', method: 'POST', body: {},
  }]);
  assert.match(f.element('printQueueStatus').textContent, /Rework recorded.*ready to put away/);
});

test('rework completion cannot be triggered for ordinary, already complete, or SLS jobs', async () => {
  for (const [queue, value] of [
    ['fdm', item({ fdmProgress: { manualReworkCompletionAllowed: false } })],
    ['fdm', item({ stageKey: 'complete', fdmProgress: { manualReworkCompletionAllowed: true } })],
    ['sls', item({ fdmProgress: { manualReworkCompletionAllowed: true } })],
  ]) {
    const f = fixture(queue, [value]);
    assert.doesNotMatch(f.card(value), /data-fdm-rework-complete/);
    await f.run('completeFdmRework(1)');
    assert.equal(f.calls.length, 0);
  }
});

test('completed manual rework is reported separately from physically printed units', () => {
  const value = item({ stageKey: 'complete', fdmProgress: { required: 6, good: 6, reserved: 0, remaining: 0,
    components: [{ sku: 'PRINTED', required: 4, good: 4, manualGood: 0 },
      { sku: 'REWORKED', required: 2, good: 2, manualGood: 2, isRework: true }] },
    fdmReservation: { managed: true, completedHistory: true } });
  const html = fixture().card(value);
  assert.match(html, /Completed 6 \/ 6 required<\/strong> · 4 printed · 2 reworked/);
  assert.match(html, /REWORKED: 2 \/ 2 reworked/);
  assert.doesNotMatch(html, /Printed 6 \/ 6|data-fdm-rework-complete/);
  assert.match(html, /data-print-put-away-id="1"/);
});
