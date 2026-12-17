const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const source = fs.readFileSync(path.join(__dirname, '../../frontend/public/js/fdm-lookahead.js'), 'utf8');
const clone = value => JSON.parse(JSON.stringify(value));
function fixture() {
  const elements = new Map(), events = new Map(), timers = [], calls = [], dispatched = [];
  const state = { status: { state: 'idle', lastScannedAt: '2026-12-15T12:00:00Z', orderCount: 12,
    requiredQuantity: 30, coveredQuantity: 20, queuedQuantity: 10, addedQuantity: 4 }, handler: null, fail: null };
  const element = id => {
    if (!elements.has(id)) elements.set(id, { id, textContent: '', innerHTML: '', disabled: false, hidden: false, dataset: {}, attributes: {},
      setAttribute(key, value) { this.attributes[key] = value; }, listeners: new Map(),
      addEventListener(name, callback) { this.listeners.set(name, callback); } });
    return elements.get(id);
  };
  const response = (body, status = 200) => ({ ok: status >= 200 && status < 300, status, json: async () => clone(body) });
  const context = vm.createContext({ Date, Number, String, Error,
    CustomEvent: class { constructor(type, value) { this.type = type; this.detail = value.detail; } },
    document: { readyState: 'loading', hidden: false, getElementById: element,
      addEventListener(name, callback) { events.set(name, callback); } },
    window: { setTimeout(callback, delay) { timers.push({ callback, delay }); return timers.length; }, clearTimeout() {},
      dispatchEvent(event) { dispatched.push(event); } },
    fetch: async (url, options = {}) => {
      const call = { url, method: options.method || 'GET', ...(options.body ? { body: JSON.parse(options.body) } : {}) }; calls.push(call);
      if (state.handler) return state.handler(call, response);
      if (state.fail) throw new Error(state.fail);
      return response({ success: true, status: state.status });
    } });
  vm.runInContext(source, context);
  return { context, state, calls, timers, events, element, dispatched,
    read: () => vm.runInContext('window.FdmLookahead.read()', context),
    refresh: () => vm.runInContext('window.FdmLookahead.refresh()', context) };
}

test('page initialization, polling and returning to the tab only read status and never initiate a scan or print', async () => {
  const f = fixture();
  await f.events.get('DOMContentLoaded')();
  assert.equal(f.calls.length, 1);
  await f.timers.at(-1).callback();
  await f.events.get('visibilitychange')();
  assert.ok(f.calls.every(call => call.method === 'GET' && call.url === '/api/fdm/lookahead'));
  assert.ok(f.element('fdmLookaheadRefresh').listeners.has('click'));
});

test('a completed scan shows exact required and covered quantities without confusing unit and SKU counts', async () => {
  const f = fixture(); await f.read();
  assert.equal(f.element('fdmLookaheadSummary').textContent, '12 orders to pick · 30 FDM units · 20 already covered · 10 queued');
  assert.match(f.element('fdmLookaheadUpdated').textContent, /Last completed scan/);
  assert.equal(f.element('fdmLookaheadMessage').textContent, '4 units added to Needs Printed in the last scan.');
  assert.equal(f.element('fdmLookaheadRefresh').disabled, false);
  f.state.status = { state: 'idle', orderCount: 1, requiredQuantity: 1, lastScannedAt: '2026-12-15T12:00:00Z', addedQuantity: 0 };
  await f.read();
  assert.equal(f.element('fdmLookaheadSummary').textContent, '1 order to pick · 1 FDM unit');
});

test('one explicit refresh POST runs at a time, locks feedback immediately and notifies the queue after completion', async () => {
  const f = fixture(); let finish;
  f.state.handler = (call, response) => new Promise(resolve => { finish = () => resolve(response({ success: true, status: f.state.status })); });
  const pending = f.refresh(); await f.refresh();
  assert.equal(f.calls.length, 1);
  assert.deepEqual(f.calls[0], { url: '/api/fdm/lookahead/refresh', method: 'POST', body: {} });
  assert.equal(f.element('fdmLookaheadRefresh').disabled, true);
  assert.equal(f.element('fdmLookaheadMessage').textContent, 'Scanning unpicked orders…');
  finish(); await pending;
  assert.equal(f.element('fdmLookaheadRefresh').disabled, false);
  assert.equal(f.dispatched[0].type, 'fdm-lookahead-updated');
});

test('an asynchronous accepted scan is reconnected through GET only until its completed status is available', async () => {
  const f = fixture();
  f.state.handler = (call, response) => response({ success: true, status: { ...f.state.status, state: 'running' } }, call.method === 'POST' ? 202 : 200);
  await f.refresh(); await f.refresh();
  assert.equal(f.calls.length, 1);
  assert.equal(f.element('fdmLookaheadRefresh').disabled, true);
  assert.equal(f.timers.at(-1).delay, 5000);
  f.state.handler = null;
  await f.timers.at(-1).callback();
  assert.equal(f.calls.at(-1).method, 'GET');
  assert.equal(f.element('fdmLookaheadRefresh').disabled, false);
});

test('a network failure retains the last completed figures and shows they may be stale, including while a scan was running', async () => {
  const f = fixture(); await f.read();
  const summary = f.element('fdmLookaheadSummary').textContent;
  f.state.fail = 'Connection lost'; await f.read();
  assert.equal(f.element('fdmLookaheadSummary').textContent, summary);
  assert.match(f.element('fdmLookaheadMessage').textContent, /Connection lost.*out of date/);
  assert.equal(f.element('fdmLookaheadPanel').dataset.state, 'error');
  f.state.fail = null; f.state.status.state = 'running'; await f.read();
  f.state.fail = 'Connection lost'; await f.read();
  assert.match(f.element('fdmLookaheadMessage').textContent, /Connection lost/);
  assert.equal(f.element('fdmLookaheadRefresh').disabled, true);
});

test('late older status reads cannot overwrite the result of the operator scan', async () => {
  const f = fixture(); let oldRead;
  f.state.handler = (call, response) => call.method === 'GET'
    ? new Promise(resolve => { oldRead = () => resolve(response({ success: true, status: { state: 'idle', requiredQuantity: 1 } })); })
    : response({ success: true, status: { ...f.state.status, requiredQuantity: 300 } });
  const read = f.read(); await f.refresh(); oldRead(); await read;
  assert.match(f.element('fdmLookaheadSummary').textContent, /300 FDM units/);
});

test('server errors and invalid status responses are text-only and do not clear known demand counts', async () => {
  const f = fixture(); await f.read();
  f.state.status = { ...f.state.status, state: 'error', error: '<img src=x onerror=alert(1)>' }; await f.read();
  assert.match(f.element('fdmLookaheadMessage').textContent, /<img src=x/);
  assert.equal(f.element('fdmLookaheadMessage').innerHTML, '');
  f.state.handler = (_call, response) => response({ success: true, status: { state: 'partial', requiredQuantity: 900 } });
  await f.read();
  assert.match(f.element('fdmLookaheadSummary').textContent, /30 FDM units/);
  assert.match(f.element('fdmLookaheadMessage').textContent, /incomplete status/);
});

test('an actual limited-history warning remains visible separately from successful status and stale errors', async () => {
  const f = fixture();
  f.state.status = { ...f.state.status, addedQuantity: 0, historyScope: 'last_60_days',
    historyWarning: 'Shopify access currently covers the last 60 days. Older unpicked orders are not included.' };
  await f.read();
  assert.match(f.element('fdmLookaheadMessage').textContent, /Lookahead is up to date/);
  assert.match(f.element('fdmLookaheadHistoryWarning').textContent, /Older unpicked orders are not included/);
  assert.equal(f.element('fdmLookaheadHistoryWarning').hidden, false);
  f.state.fail = 'Status connection lost'; await f.read();
  assert.match(f.element('fdmLookaheadMessage').textContent, /Status connection lost.*out of date/);
  assert.equal(f.element('fdmLookaheadHistoryWarning').hidden, false);
  f.state.fail = null; f.state.status.historyScope = 'all'; f.state.status.historyWarning = '';
  await f.read();
  assert.equal(f.element('fdmLookaheadHistoryWarning').hidden, true);
});

test('lookahead controls stay on the FDM queue rather than the operator dashboard or SLS queue', () => {
  const html = fs.readFileSync(path.join(__dirname, '../../frontend/public/fdm_print_queue.html'), 'utf8');
  assert.match(html, /id="fdmLookaheadPanel"/);
  assert.match(html, /fdm-lookahead\.js/);
  assert.match(html, /Print fresh for each order/);
  assert.match(html, /Awaiting Parts reuses that order’s print request, so it is not queued twice/);
  for (const file of ['fdm_printers.html', 'print_queue.html']) {
    const other = fs.readFileSync(path.join(__dirname, '../../frontend/public', file), 'utf8');
    assert.doesNotMatch(other, /fdmLookaheadPanel|fdm-lookahead\.(?:js|css)/);
  }
});
