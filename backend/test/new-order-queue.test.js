const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const frontendSource = fs.readFileSync(path.join(__dirname, '../../frontend/public/js/pick-list.js'), 'utf8');
const routesSource = fs.readFileSync(path.join(__dirname, '../routes.js'), 'utf8');
const orders = [1, 2, 3, 4].map((id) => ({ id: String(id), barcode: `AT${id}`, orderNumber: `AT${id}` }));

function queue() {
  const elements = new Map([
    'newOrderQueuePanel', 'newOrderQueueStatus', 'newOrderQueueLastRacked', 'newOrderQueueStartBtn',
    'newOrderQueueRefreshBtn', 'newOrderQueuePrintBtn', 'newOrderQueuePreviousBtn', 'newOrderQueueNextBtn',
    'newOrderQueueEndBtn', 'newOrderQueueList', 'pickListBarcode',
    'newOrderQueueJump25Btn', 'newOrderQueueJump50Btn',
  ].map((id) => [id, {
    classList: { toggle() {} }, attributes: {},
    setAttribute(name, value) { this.attributes[name] = value; },
  }]));
  const context = vm.createContext({
    console, URL, orders,
    document: { cookie: '', addEventListener() {}, getElementById: (id) => elements.get(id) || null },
    window: { location: { origin: 'http://test.local' } },
    serverOrders: orders,
    requests: [], loaded: [], messages: [], printSucceeds: true,
    fetch: async (url) => {
      context.requests.push(url);
      return { ok: true, json: async () => ({ success: true, orders: context.serverOrders }) };
    },
  });
  vm.runInContext(frontendSource, context);
  vm.runInContext(`
    pickerModeEnabled = true;
    setStatus = (message) => messages.push(message);
    fetchPickList = async (code) => {
      loaded.push(code);
      currentOrderBarcode = code;
      currentOrderNumber = code;
      hasRenderedPickList = true;
    };
    printCurrentPackingSlip = async () => printSucceeds;
  `, context);
  return {
    context, elements,
    run: (code) => vm.runInContext(code, context),
    state: () => JSON.parse(vm.runInContext('JSON.stringify(newOrderQueueState)', context)),
  };
}

test('Skip to end starts at the newest order; Previous moves to an older order', async () => {
  const { context, elements, run, state } = queue();
  await run('loadNewOrderQueue({ activate: true, startAtEnd: true })');
  assert.equal(context.requests[0], '/api/pick-list/new-order-queue?newestFirst=true');
  assert.equal(context.loaded.at(-1), 'AT4');
  assert.equal(state().index, 3);
  assert.equal(state().direction, -1);
  assert.equal(elements.get('newOrderQueuePreviousBtn').disabled, false);
  assert.equal(elements.get('newOrderQueueNextBtn').disabled, true);
  await run('previousNewOrderQueue()');
  assert.equal(context.loaded.at(-1), 'AT3');
});

test('finishing newest orders continues backwards despite a stale server queue', async () => {
  const { context, run, state } = queue();
  await run('loadNewOrderQueue({ activate: true, startAtEnd: true })');
  await run('handleNewOrderQueueRackedOrder()');
  assert.equal(context.loaded.at(-1), 'AT3');
  assert.equal(state().active, true);
  assert.equal(context.requests.at(-1), '/api/pick-list/new-order-queue?newestFirst=true');
  await run('handleNewOrderQueueAwaitingPartsOrder()');
  assert.equal(context.loaded.at(-1), 'AT2');
  await run('handleNewOrderQueueRackedOrder()');
  assert.equal(context.loaded.at(-1), 'AT1');
  await run('handleNewOrderQueueRackedOrder()');
  assert.equal(state().active, false);
  assert.equal(state().orders.length, 0);
});

test('jumping back 25 or 50 loads the target once and keeps skipped orders queued', async () => {
  const { context, run, state } = queue();
  context.serverOrders = Array.from({ length: 101 }, (_, index) => ({ barcode: `AT${index + 1}` }));
  await run('loadNewOrderQueue({ activate: true, startAtEnd: true })');
  await run('jumpNewOrderQueue(25)');
  assert.equal(context.loaded.at(-1), 'AT76');
  await run('jumpNewOrderQueue(50)');
  assert.equal(context.loaded.at(-1), 'AT26');
  assert.equal(context.loaded.length, 3);
  assert.equal(state().direction, -1);
  assert.equal(state().orders.length, 101);
  await run('handleNewOrderQueueRackedOrder()');
  assert.equal(context.loaded.at(-1), 'AT25');
  assert.equal(state().orders.length, 100);
});

test('large backwards jumps stop at the first order and disable both shortcuts', async () => {
  const { context, elements, run, state } = queue();
  await run('loadNewOrderQueue({ activate: true, startAtEnd: true })');
  assert.equal(elements.get('newOrderQueueJump25Btn').disabled, false);
  assert.equal(elements.get('newOrderQueueJump50Btn').disabled, false);
  await run('jumpNewOrderQueue(50)');
  assert.equal(context.loaded.at(-1), 'AT1');
  assert.equal(state().index, 0);
  assert.equal(elements.get('newOrderQueueJump25Btn').disabled, true);
  assert.equal(elements.get('newOrderQueueJump50Btn').disabled, true);
  await run('jumpNewOrderQueue(25)');
  assert.equal(context.loaded.length, 2);
});

test('Start resets to oldest first and completed orders still advance forwards', async () => {
  const { context, run, state } = queue();
  await run('loadNewOrderQueue({ activate: true, startAtEnd: true })');
  await run('loadNewOrderQueue({ activate: true })');
  assert.equal(context.requests.at(-1), '/api/pick-list/new-order-queue');
  assert.equal(context.loaded.at(-1), 'AT1');
  assert.equal(state().direction, 1);
  await run('handleNewOrderQueueRackedOrder()');
  assert.equal(context.loaded.at(-1), 'AT2');
});

test('forward jumps move 25 and 50 orders and stop at the newest order', async () => {
  const { context, elements, run, state } = queue();
  context.serverOrders = Array.from({ length: 101 }, (_, index) => ({ barcode: `AT${index + 1}` }));
  await run('loadNewOrderQueue({ activate: true })');
  assert.equal(elements.get('newOrderQueueJump25Btn').textContent, '+25');
  assert.equal(elements.get('newOrderQueueJump50Btn').attributes['aria-label'], 'Move forward 50 orders');
  assert.equal(elements.get('newOrderQueueJump25Btn').disabled, false);
  await run('jumpNewOrderQueue(25)');
  assert.equal(context.loaded.at(-1), 'AT26');
  await run('jumpNewOrderQueue(50)');
  assert.equal(context.loaded.at(-1), 'AT76');
  assert.equal(state().direction, 1);
  await run('jumpNewOrderQueue(50)');
  assert.equal(context.loaded.at(-1), 'AT101');
  assert.equal(elements.get('newOrderQueueJump25Btn').disabled, true);
  assert.equal(elements.get('newOrderQueueJump50Btn').disabled, true);
});

test('jump labels, accessible names and queue status follow Previous, Next and Restart', async () => {
  const { elements, run } = queue();
  await run('loadNewOrderQueue({ activate: true, startAtEnd: true })');
  assert.equal(elements.get('newOrderQueueJump25Btn').textContent, '−25');
  assert.equal(elements.get('newOrderQueueJump50Btn').attributes['aria-label'], 'Move back 50 orders');
  assert.match(elements.get('newOrderQueueStatus').textContent, /Backwards/);
  await run('previousNewOrderQueue()');
  assert.equal(elements.get('newOrderQueueJump25Btn').textContent, '−25');
  await run('advanceNewOrderQueue()');
  assert.equal(elements.get('newOrderQueueJump25Btn').textContent, '+25');
  assert.equal(elements.get('newOrderQueueJump25Btn').disabled, true);
  assert.match(elements.get('newOrderQueueStatus').textContent, /Forwards/);
  await run('previousNewOrderQueue()');
  assert.equal(elements.get('newOrderQueueJump25Btn').disabled, false);
  await run('loadNewOrderQueue({ activate: true })');
  assert.equal(elements.get('newOrderQueueJump25Btn').textContent, '+25');
  assert.equal(elements.get('newOrderQueueJump25Btn').disabled, false);
});

test('Next and Previous set the direction used when completing the next order', async () => {
  const { context, run, state } = queue();
  await run('loadNewOrderQueue({ activate: true, startAtEnd: true })');
  await run('previousNewOrderQueue()');
  await run('previousNewOrderQueue()');
  await run('advanceNewOrderQueue()');
  assert.equal(state().direction, 1);
  await run('handleNewOrderQueueRackedOrder()');
  assert.equal(context.loaded.at(-1), 'AT4');
});

test('refresh preserves the active order and direction when the queue changes', async () => {
  const { context, run, state } = queue();
  await run('loadNewOrderQueue({ activate: true, startAtEnd: true })');
  context.serverOrders = orders.slice(1);
  await run('loadNewOrderQueue()');
  assert.equal(state().orders[state().index].barcode, 'AT4');
  assert.equal(state().direction, -1);
});

test('a failed packing-slip print keeps the current order and queue position', async () => {
  const { context, run, state } = queue();
  await run('loadNewOrderQueue({ activate: true, startAtEnd: true })');
  context.printSucceeds = false;
  await run('handleNewOrderQueueRackedOrder()');
  assert.equal(context.loaded.at(-1), 'AT4');
  assert.equal(state().index, 3);
  assert.equal(state().orders.length, 4);
});

test('jumping to the end handles empty queues and locally completed newest orders', async () => {
  const { context, elements, run, state } = queue();
  await run("locallyCompletedNewOrderQueueCodes.add('AT4'); loadNewOrderQueue({ activate: true, startAtEnd: true })");
  assert.equal(context.loaded.at(-1), 'AT3');
  context.serverOrders = [];
  await run('loadNewOrderQueue({ activate: true, startAtEnd: true })');
  assert.equal(state().index, -1);
  assert.equal(elements.get('newOrderQueuePreviousBtn').disabled, true);
  assert.equal(elements.get('newOrderQueueNextBtn').disabled, true);
});

test('queue navigation is disabled while loading or printing', async () => {
  const { context, elements, run } = queue();
  await run('loadNewOrderQueue({ activate: true, startAtEnd: true })');
  const count = context.loaded.length;
  await run('newOrderQueueState.printing = true; renderNewOrderQueuePanel(); previousNewOrderQueue()');
  await run('jumpNewOrderQueue(25)');
  await run('loadNewOrderQueue({ activate: true, startAtEnd: true })');
  assert.equal(elements.get('newOrderQueueEndBtn').disabled, true);
  assert.equal(elements.get('newOrderQueueJump25Btn').disabled, true);
  assert.equal(elements.get('newOrderQueueJump50Btn').disabled, true);
  assert.equal(context.loaded.length, count);
});

test('server fetches the newest capped window but returns chronological navigation order', async () => {
  const start = routesSource.indexOf('async function listNewOrderQueueOrders(');
  const end = routesSource.indexOf('\nfunction parseOrderFlowPositiveNumber', start);
  const source = routesSource.slice(start, end);
  const calls = [];
  const context = vm.createContext({
    ORDER_WORKFLOW_STATUS_FIELDS: '',
    summarizeNewOrderQueueItem: (node) => node,
    client: { async graphql(query, { variables }) {
      calls.push(variables);
      const all = variables.reverse ? [...orders].reverse() : orders;
      const offset = Number(variables.after) || 0;
      const page = all.slice(offset, offset + variables.first);
      const cursor = offset + page.length;
      return { data: { orders: {
        edges: page.map((node) => ({ node, cursor: String(cursor) })),
        pageInfo: { hasNextPage: cursor < all.length, endCursor: String(cursor) },
      } } };
    } },
  });
  vm.runInContext(source, context);
  const newest = await vm.runInContext('listNewOrderQueueOrders({ client, maxOrders: 3, pageSize: 2, newestFirst: true })', context);
  assert.deepEqual(Array.from(newest.orders, (order) => order.barcode), ['AT2', 'AT3', 'AT4']);
  assert.equal(newest.hasMore, true);
  assert.equal(newest.pagesFetched, 2);
  assert(calls.every((call) => call.reverse === true));
  calls.length = 0;
  const oldest = await vm.runInContext('listNewOrderQueueOrders({ client, maxOrders: 3, pageSize: 2 })', context);
  assert.deepEqual(Array.from(oldest.orders, (order) => order.barcode), ['AT1', 'AT2', 'AT3']);
  assert(calls.every((call) => call.reverse === false));
});
