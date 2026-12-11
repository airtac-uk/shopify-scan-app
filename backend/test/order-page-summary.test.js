const assert = require('node:assert/strict');
const test = require('node:test');
const Database = require('better-sqlite3');
const {
  getOrderSummaryDay, createOrderSummaryStore, createOrderSummaryLoader, mergeOrderPageSummary,
} = require('../orderPageSummaryService');

const now = new Date('2026-11-11T12:00:00.000Z');

function fixture(t) {
  const db = new Database(':memory:');
  t.after(() => db.close());
  db.exec(`
    CREATE TABLE wholesale_build_events (shop TEXT, barcode TEXT, staff TEXT, createdAt TEXT);
    CREATE TABLE order_tracker_events (shop TEXT, orderId TEXT, stageKey TEXT, createdAt TEXT);
    CREATE TABLE order_trackers (shop TEXT, orderId TEXT, currentStageKey TEXT, currentStageIsTerminal INTEGER, workflowStatus TEXT, updatedAt TEXT);
  `);
  const store = createOrderSummaryStore(db);
  const record = (options = {}) => store.recordUnit({ shop: 'shop-a', barcode: 'AT1', itemKey: 'adapter', unitNumber: 1, staff: 'Alex', createdAt: now.toISOString(), ...options });
  const summary = (options = {}) => store.getSummary({ shop: 'shop-a', staff: 'Alex', now, ...options });
  return { db, store, record, summary };
}

test('UK day boundaries include summer time and both daylight saving changes', () => {
  for (const [instant, start, end] of [
    ['2026-11-11T12:00:00Z', '2026-11-11T00:00:00.000Z', '2026-11-12T00:00:00.000Z'],
    ['2026-07-01T23:30:00Z', '2026-07-01T23:00:00.000Z', '2026-07-02T23:00:00.000Z'],
    ['2026-03-29T12:00:00Z', '2026-03-29T00:00:00.000Z', '2026-03-29T23:00:00.000Z'],
    ['2026-10-25T12:00:00Z', '2026-10-24T23:00:00.000Z', '2026-10-26T00:00:00.000Z'],
  ]) {
    const day = getOrderSummaryDay(new Date(instant));
    assert.equal(day.start, start);
    assert.equal(day.end, end);
  }
});

test('multiple wholesale units count individually and are scoped to shop, builder and day', (t) => {
  const { record, summary } = fixture(t);
  record();
  record({ unitNumber: 2, staff: ' ALEX ' });
  record({ unitNumber: 3, staff: 'Blake' });
  record({ shop: 'shop-b' });
  record({ createdAt: '2026-11-10T23:59:59.999Z' });
  record({ createdAt: '2026-11-12T00:00:00.000Z' });
  assert.deepEqual(summary().builds, { personalToday: 2, teamToday: 3, personalLegacyOrders: 0, teamLegacyOrders: 0 });
});

test('legacy records remain minimum counts without counting a new unit’s marker twice', (t) => {
  const { db, record, summary } = fixture(t);
  const insert = db.prepare('INSERT INTO wholesale_build_events VALUES (?, ?, ?, ?)');
  insert.run('shop-a', 'AT1', 'Alex', now.toISOString());
  insert.run('shop-a', 'AT2', 'Alex', '2026-11-11T09:00:00.000Z');
  record(); // Its marker and unit describe the same initial build.
  record({ barcode: 'AT2', createdAt: '2026-11-11T12:01:00.000Z' }); // A later unit supplements legacy history.
  assert.deepEqual(summary().builds, { personalToday: 3, teamToday: 3, personalLegacyOrders: 1, teamLegacyOrders: 1 });
});

test('undo reverses only the selected unit and keeps attribution when somebody else undoes it', (t) => {
  const { store, record, summary } = fixture(t);
  record();
  record({ unitNumber: 2, staff: 'Blake' });
  assert.equal(store.undoUnit({ shop: 'shop-b', barcode: 'AT1', itemKey: 'adapter', unitNumber: 2 }), false);
  assert.equal(store.undoUnit({ shop: 'shop-a', barcode: 'AT1', itemKey: 'adapter', unitNumber: 2 }), true);
  assert.equal(store.undoUnit({ shop: 'shop-a', barcode: 'AT1', itemKey: 'adapter', unitNumber: 2 }), false);
  assert.equal(summary().builds.teamToday, 1);
  assert.equal(summary().builds.personalToday, 1);
  record({ unitNumber: 2 });
  assert.equal(summary().builds.teamToday, 2);
});

test('QC counts distinct checked orders, including failures and later passes, for this shop and day', (t) => {
  const { db, summary } = fixture(t);
  const add = db.prepare('INSERT INTO order_tracker_events VALUES (?, ?, ?, ?)');
  for (const [shop, id, stage, date] of [
    ['shop-a', '1', 'rebuild', now.toISOString()],
    ['shop-a', '1', 'passed_qc', now.toISOString()],
    ['shop-a', '2', 'passed_qc', now.toISOString()],
    ['shop-a', '3', 'quality_check', now.toISOString()],
    ['shop-a', '4', 'passed_qc', '2026-11-10T23:59:59.000Z'],
    ['shop-b', '5', 'passed_qc', now.toISOString()],
  ]) add.run(shop, id, stage, date);
  assert.equal(summary().qc.checkedToday, 2);
  assert.equal(summary().qc.waitingQcToday, 1);
});

test('waiting QC today counts each order once regardless of later stages, scoped to shop and UK day', (t) => {
  const { db, summary } = fixture(t);
  const add = db.prepare('INSERT INTO order_tracker_events VALUES (?, ?, ?, ?)');
  for (const [shop, id, stage, date] of [
    ['shop-a', '1', 'quality_check', '2026-06-30T23:00:00.000Z'],
    ['shop-a', '1', 'quality_check', '2026-07-01T12:00:00.000Z'],
    ['shop-a', '1', 'passed_qc', '2026-07-01T13:00:00.000Z'],
    ['shop-a', '1', 'packaged', '2026-07-01T14:00:00.000Z'],
    ['shop-a', '2', 'quality_check', '2026-07-01T22:59:59.999Z'],
    ['shop-a', '3', 'quality_check', '2026-06-30T22:59:59.999Z'],
    ['shop-a', '4', 'quality_check', '2026-07-01T23:00:00.000Z'],
    ['shop-b', '5', 'quality_check', '2026-07-01T12:00:00.000Z'],
    ['shop-a', '6', 'building', '2026-07-01T12:00:00.000Z'],
  ]) add.run(shop, id, stage, date);
  const result = summary({ now: new Date('2026-07-01T15:00:00.000Z') });
  assert.equal(result.qc.waitingQcToday, 2);
  assert.equal(result.qc.checkedToday, 1);
  assert.equal(mergeOrderPageSummary(result, []).orders.waitingQcToday, 2);
  assert.equal(mergeOrderPageSummary(result, []).orders.awaitingQc, 0);
});

test('waiting QC today starts at zero when no orders have entered QC today', (t) => {
  const { summary } = fixture(t);
  assert.equal(mergeOrderPageSummary(summary(), []).orders.waitingQcToday, 0);
});

test('live queues merge Shopify with local actions; old shipments edited today do not count as shipped today', () => {
  const local = {
    day: getOrderSummaryDay(now), builds: {}, qc: { checkedToday: 4, waitingQcToday: 6 },
    trackers: [
      { orderId: 'new-action', currentStageKey: 'packaged', updatedAt: now.toISOString() },
      { orderId: 'just-shipped', currentStageKey: 'packaged', updatedAt: now.toISOString() },
      { orderId: 'cancelled', currentStageKey: 'quality_check', workflowStatus: 'CANCELLED' },
      { orderId: 'local-qc', currentStageKey: 'quality_check' },
      { orderId: 'qc-passed', currentStageKey: 'passed_qc', updatedAt: now.toISOString() },
    ],
  };
  const order = (id, options = {}) => ({ id, tags: [], updatedAt: '2026-11-11T11:00:00Z', displayFulfillmentStatus: 'UNFULFILLED', ...options });
  const fulfilled = [{ status: 'SUCCESS', createdAt: '2026-11-11T08:00:00Z' }];
  const result = mergeOrderPageSummary(local, [
    order('remote-qc', { tags: ['waiting_qc'] }),
    order('new-action', { tags: ['qc_passed'] }),
    order('qc-passed', { tags: ['waiting_qc'] }),
    order('just-shipped', { tags: ['packaged'], displayFulfillmentStatus: 'FULFILLED', fulfillments: fulfilled }),
    order('partial-shipped', { displayFulfillmentStatus: 'PARTIALLY_FULFILLED', fulfillments: [...fulfilled, ...fulfilled] }),
    order('old-shipment', { displayFulfillmentStatus: 'FULFILLED', fulfillments: [{ status: 'SUCCESS', createdAt: '2026-11-10T08:00:00Z' }] }),
    order('voided-label', { fulfillments: [{ status: 'CANCELLED', createdAt: now.toISOString() }] }),
    order('cancelled-remote', { tags: ['packaged'], cancelledAt: now.toISOString() }),
  ], now);
  assert.deepEqual(result.orders, { awaitingQc: 2, waitingQcToday: 6, qcdToday: 4, awaitingShipping: 1, shippedToday: 2 });
});

test('Shopify loader paginates, shares concurrent reads, caches per shop/day and invalidates after actions', async () => {
  const loader = createOrderSummaryLoader();
  const day = getOrderSummaryDay(now);
  let calls = 0;
  const client = { async graphql(query, { variables }) {
    calls += 1;
    assert.match(variables.query, /2026-11-11T00:00:00.000Z/);
    return { data: { orders: { nodes: [{ id: variables.after ? '2' : '1' }], pageInfo: { hasNextPage: !variables.after, endCursor: variables.after ? null : 'next' } } } };
  } };
  const load = (shop = 'shop-a', period = day) => loader.load({ shop, client, day: period });
  const [first, second] = await Promise.all([load(), load()]);
  assert.deepEqual(first, [{ id: '1' }, { id: '2' }]);
  assert.deepEqual(first, second);
  assert.equal(calls, 2);
  await load();
  assert.equal(calls, 2);
  loader.invalidate('shop-a');
  await load();
  assert.equal(calls, 4);
  await load('shop-b');
  assert.equal(calls, 6);
  await load('shop-a', { ...day, date: '2026-11-12' });
  assert.equal(calls, 8);
});

test('failed or incomplete Shopify reads are retried instead of cached as zero', async () => {
  const loader = createOrderSummaryLoader();
  let calls = 0;
  const client = { async graphql() { calls += 1; return { data: {} }; } };
  const options = { shop: 'shop-a', client, day: getOrderSummaryDay(now) };
  await assert.rejects(loader.load(options), /unavailable/);
  await assert.rejects(loader.load(options), /unavailable/);
  assert.equal(calls, 2);
});
