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
  const state = { items: clone(items), handler: null };
  const context = vm.createContext({ console, URL, URLSearchParams, Map, Set,
    document: { body: { dataset: { printQueueKey: queue } }, getElementById: element, querySelectorAll: () => [], addEventListener() {} },
    window: { location: { origin: 'http://queue.fixture' }, localStorage: { getItem: () => '[]', setItem() {} }, setTimeout() {} },
    fetch: async (url, options = {}) => {
      calls.push({ url, method: options.method || 'GET', ...(options.body ? { body: JSON.parse(options.body) } : {}) });
      if (state.handler) return state.handler(url, options);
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

test('manual USB stages do not invent automatic printed counts or show completed work as still needed', () => {
  const value = item({ stageKey: 'complete', fdmLookahead: { managed: true, lookahead: true },
    fdmProgress: { required: 4, good: 0, reserved: 0, remaining: 4 } });
  const f = fixture('fdm', [value]), complete = f.card(value);
  assert.match(complete, /Manually marked complete · 4 required/);
  assert.doesNotMatch(complete, /Printed 0|4 still needed/);
  assert.match(complete, /draggable="true"|data-print-put-away-id="1"/);
  const printing = f.card({ ...value, stageKey: 'in_build' });
  assert.match(printing, /Manual print in progress · 4 required/);
  assert.doesNotMatch(printing, /Printed 0|4 still needed/);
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

test('lookahead-owned FDM targets retain manual USB stages but protect exact quantities and deletion', async () => {
  const value = item({ fdmLookahead: { managed: true, lookahead: true, activeRequiredQuantity: 4,
    remainingAllowed: 4, excessQuantity: 0, redundant: false, canCloseRemainder: false, printedQuantity: 0 } });
  const f = fixture('fdm', [value]), html = f.card(value);
  assert.match(html, /Order lookahead/);
  assert.match(html, /draggable="true"/);
  assert.doesNotMatch(html, /data-print-delete-id|data-print-quantity-input-id|data-fdm-lookahead-close/);
  await f.run('movePrintItem(1, "in_build")');
  await f.run('movePrintItem(1, "complete")');
  const stagePosts = f.calls.filter(call => call.method === 'POST');
  assert.equal(stagePosts.length, 2);
  assert.ok(stagePosts.every(call => call.url === '/api/print-queue/1/stage'));
  assert.deepEqual(stagePosts.map(call => call.body.stageKey), ['in_build', 'complete']);
  const before = f.calls.length;
  await f.run('updatePrintItemQuantity(1, 7); removePrintItem(1)');
  assert.equal(f.calls.length, before);
  assert.match(f.element('printQueueStatus').textContent, /Order lookahead manages this job/);
});

test('lookahead cards with real reserved or printed quantities still use printer-managed stage protection', async () => {
  for (const progress of [{ reserved: 2, good: 0 }, { reserved: 0, good: 1 }]) {
    const value = item({ fdmLookahead: { managed: true, lookahead: true }, fdmProgress: progress });
    const f = fixture('fdm', [value]);
    assert.match(f.card(value), /draggable="false"/);
    await f.run('movePrintItem(1, "complete")');
    assert.equal(f.calls.length, 0);
  }
});

test('closing an unused lookahead remainder is explicit, sent once and preserves the printed parts for put-away', async () => {
  const value = item({ quantity: 10, fdmLookahead: { managed: true, lookahead: true,
    activeRequiredQuantity: 0, remainingAllowed: 0, excessQuantity: 6, redundant: true,
    canCloseRemainder: true, printedQuantity: 4 },
    fdmProgress: { required: 10, good: 4, reserved: 0, remaining: 6 } });
  const f = fixture('fdm', [value]), html = f.card(value);
  assert.match(html, /No current print request remains for this card/);
  assert.match(html, /Already printed parts stay recorded/);
  assert.match(html, /4 units are already printed.*Close the unused remainder/);
  assert.match(html, /data-fdm-lookahead-close="1"[^>]*>Close unused remainder/);
  f.state.items = [{ ...value, quantity: 4, stageKey: 'complete',
    fdmLookahead: { ...value.fdmLookahead, canCloseRemainder: false },
    fdmProgress: { required: 4, good: 4, reserved: 0, remaining: 0 } }];
  await f.run('Promise.all([closeFdmLookaheadRemainder(1), closeFdmLookaheadRemainder(1)])');
  assert.deepEqual(f.calls.filter(call => call.method !== 'GET'), [{
    url: '/api/fdm/lookahead/queue/1/close', method: 'POST', body: {},
  }]);
  assert.match(f.element('printQueueStatus').textContent, /Unused remainder closed.*ready to put away/);
  const completed = f.run('renderQueueCard(printQueueItems[0])');
  assert.match(completed, /Printed 4 \/ 4 required|data-print-put-away-id="1"/);
  assert.doesNotMatch(completed, /data-fdm-lookahead-close/);
});

test('ordinary excess notes do not expose closure unless the server allows it, and SLS never uses lookahead metadata', async () => {
  const value = item({ fdmLookahead: { managed: true, lookahead: true, excessQuantity: 2,
    printedQuantity: 2, canCloseRemainder: false } });
  const html = fixture().card(value);
  assert.match(html, /2 unprinted units are not required by the current print requests/);
  assert.doesNotMatch(html, /data-fdm-lookahead-close/);
  for (const [queue, entry] of [
    ['fdm', value], ['fdm', item()],
    ['fdm', { ...value, stageKey: 'complete', fdmLookahead: { ...value.fdmLookahead, canCloseRemainder: true } }],
    ['sls', { ...value, fdmLookahead: { ...value.fdmLookahead, canCloseRemainder: true } }],
  ]) {
    const f = fixture(queue, [entry]); await f.run('closeFdmLookaheadRemainder(1)');
    assert.equal(f.calls.length, 0);
    assert.doesNotMatch(f.card(entry), /data-fdm-lookahead-close/);
    if (queue === 'sls') assert.doesNotMatch(f.card(entry), /Order lookahead|fdm-lookahead-card-note/);
  }
});

test('a rejected close leaves the printed target intact and displays the server reason without inventing completion', async () => {
  const value = item({ quantity: 10, fdmLookahead: { managed: true, lookahead: true,
    canCloseRemainder: true, printedQuantity: 4, excessQuantity: 6 },
    fdmProgress: { good: 4, required: 10, reserved: 0, remaining: 6 } });
  const f = fixture('fdm', [value]);
  f.state.handler = async () => ({ ok: false, json: async () => ({ success: false, error: 'A printer has reserved this part. Refresh the queue.' }) });
  await f.run('closeFdmLookaheadRemainder(1)');
  assert.match(f.element('printQueueStatus').textContent, /A printer has reserved this part/);
  assert.equal(f.run('printQueueItems[0].quantity'), 10);
  assert.equal(f.run('printQueueItems[0].stageKey'), 'needs_printed');
  assert.equal(f.calls.length, 1);
});

test('FDM request sources identify linked orders, exact quantities and current request stage', () => {
  const value = item({ notes: 'A note is not a request source', fdmRequestSources: [
    { type: 'unpicked', orderId: 'one', orderNumber: 'AT123', sku: 'TEST-PART', quantity: 2, active: true },
    { type: 'awaiting', orderId: 'two', orderNumber: 'AT124', sku: 'TEST-PART', quantity: 3, active: true, requestedBy: 'Operator' },
  ] });
  const html = fixture().card(value);
  assert.match(html, /Requested for/);
  assert.match(html, /<strong>AT123<\/strong> ×2<span>Unpicked order<\/span>/);
  assert.match(html, /<strong>AT124<\/strong> ×3<span>Awaiting parts · Requested by Operator<\/span>/);
  assert.ok(html.indexOf('<strong>AT124') < html.indexOf('<strong>AT123'));
  assert.doesNotMatch(html, /Source:<\/strong> Catalogue request/);
  assert.match(html, /A note is not a request source/);
});

test('changing the same request from unpicked to Awaiting Parts changes its source label without adding another source', () => {
  const source = { type: 'unpicked', orderId: 'one', orderNumber: 'AT123', sku: 'TEST-PART', quantity: 2, active: true };
  const f = fixture();
  const html = f.card(item({ fdmRequestSources: [{ ...source, type: 'awaiting' }] }));
  assert.equal((html.match(/<strong>AT123<\/strong>/g) || []).length, 1);
  assert.match(html, /AT123<\/strong> ×2<span>Awaiting parts/);
  assert.doesNotMatch(html, /Unpicked order/);
});

test('uploaded and unlinked catalogue requests show their structured source and creator without guessing from notes', () => {
  const f = fixture();
  const uploaded = f.card(item({ sourceType: 'custom', createdBy: '<script>Operator</script>', notes: 'FDM order lookahead: AT999 ×20' }));
  assert.match(uploaded, /Source:<\/strong> Uploaded prototype · Requested by &lt;script&gt;Operator&lt;\/script&gt;/);
  assert.doesNotMatch(uploaded, /<strong>AT999|<script>/);
  const manual = f.card(item({ createdBy: 'Operator', notes: 'awaiting parts' }));
  assert.match(manual, /Source:<\/strong> Catalogue request · Requested by Operator/);
  assert.doesNotMatch(manual, /Requested for/);
});

test('historical request sources are labelled without claiming completion, preserve child SKUs and escape data', () => {
  const value = item({ childItems: [{ sku: '<PART>', quantity: 2 }], fdmRequestSources: [
    { type: 'awaiting', orderId: 'one', orderNumber: '<AT123>', sku: '<PART>', quantity: 2, active: false },
    { type: 'unpicked', orderId: 'invalid', orderNumber: 'ATINVALID', quantity: -1 },
  ] });
  const html = fixture().card(value);
  assert.match(html, /class="fdm-request-sources__previous"/);
  assert.match(html, /<strong>&lt;AT123&gt;<\/strong> ×2 · &lt;PART&gt;<span>Awaiting parts · Previous request/);
  assert.doesNotMatch(html, /<AT123>|ATINVALID|Order completed/);
  assert.doesNotMatch(fixture('sls').card(value), /fdm-request-sources|Requested for|Previous request/);
});
