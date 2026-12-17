const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const { formatAwaitingPartsChat } = require('../awaitingPartsNotifications');
const queueService = require('../printQueueService');

test('awaiting-parts Chat distinguishes new and existing parts across SLS and FDM queues', () => {
  const message = formatAwaitingPartsChat({
    orderNumber: 'AT123', staff: 'Alex',
    items: [
      { sku: 'NEW-SLS', quantity: 2 }, { sku: 'OLD-SLS', quantity: 1 },
      { sku: 'NEW-FDM', quantity: 3 }, { sku: 'OLD-FDM', quantity: 4 },
    ],
    printQueueUpdate: {
      queues: {
        sls: { queueKey: 'sls', addedSkus: ['NEW-SLS'], alreadyQueuedSkus: ['OLD-SLS'] },
        fdm: { queueKey: 'fdm', addedSkus: ['NEW-FDM'], alreadyQueuedSkus: ['OLD-FDM'] },
      },
    },
  });
  assert.match(message, /^⏳ Awaiting parts for order AT123\nReported by: Alex\n/);
  assert.match(message, /Parts needed for this order:/);
  assert.match(message, /- NEW-SLS x2 — Added to print list \(Needs Printed\)/);
  assert.match(message, /- OLD-SLS(?: x1)? — Already on print list/);
  assert.match(message, /- NEW-FDM x3 — Added to print list \(Needs Printed\).*\(FDM\)/);
  assert.match(message, /- OLD-FDM x4 — Already on print list.*\(FDM\)/);
});

test('top-level sync results support old responses and freshly added takes precedence over duplicate status', () => {
  const message = formatAwaitingPartsChat({
    orderNumber: 'AT124', staff: 'Alex', items: [{ sku: 'part-a', quantity: 2 }, { sku: 'PART-B' }],
    printQueueUpdate: { addedSkus: ['PART-A'], alreadyQueuedSkus: ['PART-A', 'PART-B'] },
  });
  assert.match(message, /- PART-A x2 — Added to print list \(Needs Printed\)/);
  assert.doesNotMatch(message, /PART-A[^\n]*Already on print list/);
  assert.match(message, /- PART-B(?: x1)? — Already on print list/);
});

test('missing and nonprintable parts are explicitly reported as not added', () => {
  const message = formatAwaitingPartsChat({
    orderNumber: 'AT125', staff: 'Alex', items: [{ sku: 'MISSING' }, { sku: 'SCREW', quantity: 5 }],
    printQueueUpdate: { missingSkus: ['MISSING'], notPrintableSkus: ['SCREW'] },
  });
  assert.match(message, /- MISSING(?: x1)? — Not added to print list: SKU not found in the pick list/);
  assert.match(message, /- SCREW x5 — Not added to print list: not a printable part/);
  assert.doesNotMatch(message, /Added to print list \(Needs Printed\)|Already on print list/);
});

test('a failed queue update never announces additions or leaks the underlying error', () => {
  const message = formatAwaitingPartsChat({
    orderNumber: 'AT126', staff: 'Alex', items: [{ sku: 'A' }, { sku: 'B', quantity: 2 }],
    printQueueUpdate: {
      addedSkus: ['A'], alreadyQueuedSkus: ['B'],
      error: 'Google request failed: private-token-123 and internal database path',
    },
  });
  assert.match(message, /- A(?: x1)? — Print list update failed; check manually/);
  assert.match(message, /- B x2 — Print list update failed; check manually/);
  assert.doesNotMatch(message, /private-token|database path|Google request|Added to print list|Already on print list/);
});

test('absent or unknown sync results ask for manual checking instead of claiming success', () => {
  for (const printQueueUpdate of [undefined, {}, { addedSkus: ['OTHER'] }]) {
    const message = formatAwaitingPartsChat({ orderNumber: 'AT127', staff: 'Alex', items: [{ sku: 'A' }], printQueueUpdate });
    assert.match(message, /- A(?: x1)? — Print list status unavailable; check manually/);
    assert.doesNotMatch(message, /Added to print list|Already on print list/);
  }
});

test('dismissed FDM requests are reported as removed rather than still queued', () => {
  const message = formatAwaitingPartsChat({ orderNumber: 'AT128', staff: 'Alex', items: [{ sku: 'old', quantity: 3 }, { sku: 'new' }],
    printQueueUpdate: { queues: { fdm: { queueKey: 'fdm', dismissedSkus: ['OLD', 'NEW'],
      existingOrderSkus: ['OLD'], alreadyQueuedSkus: ['OLD'], addedSkus: ['NEW'] } } } });
  assert.match(message, /- OLD x3 — Previously removed from print list; not added again \(FDM\)/);
  assert.match(message, /- NEW — Added to print list \(Needs Printed\) \(FDM\)/);
  assert.doesNotMatch(message, /OLD[^\n]*(?:Already requested|Already on print list|Added to print list)/);
  const fallback = formatAwaitingPartsChat({ items: [{ sku: 'OLD' }], printQueueUpdate: { dismissedSkus: ['OLD'] } });
  assert.match(fallback, /- OLD — Previously removed from print list; not added again/);
});

function routeFixture({ failSheet = false, failChat = false, syncFdm } = {}) {
  const source = fs.readFileSync(path.join(__dirname, '../routes.js'), 'utf8');
  const skuMap = new Map([
    ['A', { sku: 'A', type: 'SLS', rsq: 30 }],
    ['REWORK', { sku: 'REWORK', type: 'CNC', rework: 'Yes', rsq: 5 }],
    ['FDM-PART', { sku: 'FDM-PART', type: 'FDM', title: 'FDM part', rsq: 50, location: 'F-1-2' }],
    ['FDM-REWORK', { sku: 'FDM-REWORK', type: 'FDM', rework: 'Yes', rsq: 30 }],
  ]);
  const created = [], sent = [], savedAwaiting = [], fdmRequests = [];
  let handler;
  const normalizeSku = (value) => String(value || '').trim().toUpperCase();
  const context = vm.createContext({
    ...queueService, Map, Set,
    normalizeSku, formatAwaitingPartsChat,
    normalizePickType: (value) => String(value || '').trim().toUpperCase(),
    getWaitingPartsTypeGroup: (value) => value,
    getPrintQueueLabel: (key) => queueService.getPrintQueueConfig(key).label,
    collectPrintQueueCardSkus: (items) => items.map((item) => normalizeSku(item.sku)).filter(Boolean),
    ORDER_LOOKUP_CANDIDATE_LIMIT: 5,
    buildOrderSearchQuery: (value) => value,
    selectExactOrderEdge: (edges) => edges[0],
    shopifyClient: () => ({ graphql: async (query) => query.includes('query findOrder')
      ? { data: { orders: { edges: [{ node: { id: 'gid://shopify/Order/123', name: 'AT123', note: '', displayFulfillmentStatus: 'UNFULFILLED' } }] } } }
      : { data: { orderUpdate: { userErrors: [] } } },
    }),
    fetchPickListSheet: async () => {
      if (failSheet) throw new Error('private-sheet-error-456');
      return { skuMap };
    },
    TRACKER_STAGES: { received: { key: 'received', label: 'Received' } },
    deriveTrackerStage: ({ explicitTag }) => ({ key: explicitTag || 'received', label: explicitTag || 'Received' }),
    normalizeScanBarcode: (value) => value,
    extractTrackerEventsFromOrderNote: () => [],
    process: { env: { GCHAT_WEBHOOK_URL: 'https://chat.fixture/webhook' } },
    console: { error() {} },
    router: { post(route, callback) { handler = callback; } },
    sendGoogleChatMessage: async (url, message) => {
      sent.push({ url, message });
      if (failChat) throw new Error('Chat unavailable');
    },
    sessionsStore: {
      get: () => ({ shop: 'shop-a' }),
      getActivePrintQueueItems: ({ queueKey }) => created.filter((item) => item.queueKey === queueKey && !item.putAwayAt && !item.removedAt),
      addPrintQueueItems: ({ items }) => {
        const saved = items.map((item, index) => ({ ...item, id: created.length + index + 1 }));
        created.push(...saved);
        return saved;
      },
      syncFdmAwaitingPartsRequest: (args) => {
        fdmRequests.push(args);
        return syncFdm ? syncFdm(args) : { addedSkus: [], alreadyQueuedSkus: [], existingOrderSkus: [],
          createdCount: 0, createdPartCount: 0 };
      },
      upsertAwaitingPartsItems: (value) => { savedAwaiting.push(value); },
      getOrderTrackerByOrderId: () => null,
      saveOrderTrackerSnapshot() {},
      resolveAwaitingPartsForOrder() {},
    },
  });
  vm.runInContext(source.slice(source.indexOf('function syncAwaitingPartsToPrintQueue('), source.indexOf('function normalizeTrackerOrderId(')), context);
  vm.runInContext(source.slice(source.indexOf("router.post('/api/awaiting-parts',"), source.indexOf("router.post('/api/awaiting-parts/mark-fulfilled',")), context);
  return {
    created, sent, savedAwaiting, fdmRequests,
    async run(items) {
      let payload, status = 200;
      await handler({ body: { orderId: 'AT123', items }, cookies: { shop: 'shop-a', userId: 'Alex' } }, {
        status(value) { status = value; return this; },
        json(value) { payload = value; return value; },
      });
      return { status, payload };
    },
  };
}

test('actual awaiting-parts route announces first addition then existing batch on repeat without changing print quantity', async () => {
  const fixture = routeFixture();
  const request = [{ sku: 'A', quantity: 2 }];
  const first = await fixture.run(request);
  assert.equal(first.status, 200);
  assert.equal(first.payload.success, true);
  assert.equal(first.payload.printQueueUpdate.createdCount, 1);
  assert.equal(fixture.created.length, 1);
  assert.equal(fixture.created[0].quantity, 30);
  assert.equal(fixture.savedAwaiting[0].items[0].quantity, 2);
  assert.match(fixture.sent[0].message, /- A x2 — Added to print list \(Needs Printed\)/);
  assert.doesNotMatch(fixture.sent[0].message, /A x30/);

  const second = await fixture.run(request);
  assert.equal(second.payload.success, true);
  assert.equal(second.payload.printQueueUpdate.createdCount, 0);
  assert.equal(fixture.created.length, 1);
  assert.match(fixture.sent[1].message, /- A x2 — Already on print list/);
});

test('existing batches remain already listed in later stages, while put-away batches permit a fresh request', async () => {
  const fixture = routeFixture();
  const request = [{ sku: 'A' }];
  await fixture.run(request);
  for (const stageKey of ['in_build', 'pre_dye', 'post_dye', 'complete']) {
    fixture.created[0].stageKey = stageKey;
    await fixture.run(request);
    assert.match(fixture.sent.at(-1).message, /Already on print list/);
    assert.equal(fixture.created.length, 1);
  }
  fixture.created[0].putAwayAt = '2026-12-14T12:00:00.000Z';
  await fixture.run(request);
  assert.equal(fixture.created.length, 2);
  assert.match(fixture.sent.at(-1).message, /Added to print list \(Needs Printed\)/);
});

test('REWORK parts receive the same fresh-versus-existing Chat feedback', async () => {
  const fixture = routeFixture();
  await fixture.run([{ sku: 'REWORK', quantity: 2 }]);
  assert.equal(fixture.created[0].isRework, true);
  assert.match(fixture.sent[0].message, /- REWORK x2 — Added to print list \(Needs Printed\)/);
  await fixture.run([{ sku: 'REWORK', quantity: 2 }]);
  assert.equal(fixture.created.length, 1);
  assert.match(fixture.sent[1].message, /- REWORK x2 — Already on print list/);
});

test('sheet failures preserve awaiting-parts requests and announce that print-list update needs checking', async () => {
  const fixture = routeFixture({ failSheet: true });
  const response = await fixture.run([{ sku: 'A', quantity: 2 }]);
  assert.equal(response.payload.success, true);
  assert.equal(fixture.savedAwaiting.length, 1);
  assert.equal(fixture.created.length, 0);
  assert.match(fixture.sent[0].message, /- A x2 — Print list update failed; check manually/);
  assert.doesNotMatch(fixture.sent[0].message, /private-sheet-error/);
});

test('Chat failure does not undo the successful awaiting-parts or queue operation', async () => {
  const fixture = routeFixture({ failChat: true });
  const response = await fixture.run([{ sku: 'A' }]);
  assert.equal(response.status, 200);
  assert.equal(response.payload.success, true);
  assert.equal(fixture.created.length, 1);
  assert.equal(fixture.savedAwaiting.length, 1);
});

test('FDM awaiting requests use the resolved order and exact flat quantities instead of catalog RSQ batches', async () => {
  const fixture = routeFixture({ syncFdm: () => ({ addedSkus: ['FDM-PART', 'FDM-REWORK'],
    alreadyQueuedSkus: [], existingOrderSkus: [], createdCount: 2, createdPartCount: 2 }) });
  const response = await fixture.run([{ sku: 'FDM-PART', quantity: 3 }, { sku: 'FDM-REWORK', quantity: 2 }]);
  assert.equal(response.status, 200);
  assert.equal(fixture.created.length, 0, 'FDM bypasses the old SKU-global RSQ path');
  assert.equal(fixture.fdmRequests.length, 1);
  const request = fixture.fdmRequests[0];
  assert.equal(request.shop, 'shop-a');
  assert.equal(request.orderId, 'gid://shopify/Order/123');
  assert.equal(request.orderNumber, 'AT123');
  assert.equal(request.createdBy, 'Alex');
  assert.deepEqual(JSON.parse(JSON.stringify(request.items)), [
    { sku: 'FDM-PART', title: 'FDM part', quantity: 3, location: 'F-1-2', isRework: false },
    { sku: 'FDM-REWORK', title: 'FDM-REWORK', quantity: 2, location: '', isRework: true },
  ]);
  assert.equal(response.payload.printQueueUpdate.createdCount, 2);
  assert.match(fixture.sent[0].message, /FDM-PART x3 — Added to print list \(Needs Printed\) \(FDM\)/);
});

test('same-order lookahead coverage is reported as already requested when Awaiting Parts takes over', async () => {
  const fixture = routeFixture({ syncFdm: () => ({ addedSkus: [], alreadyQueuedSkus: ['FDM-PART'],
    existingOrderSkus: ['FDM-PART'], createdCount: 0, createdPartCount: 0 }) });
  const response = await fixture.run([{ sku: 'FDM-PART', quantity: 3 }]);
  assert.equal(response.payload.printQueueUpdate.createdCount, 0);
  assert.equal(fixture.created.length, 0);
  assert.match(fixture.sent[0].message, /FDM-PART x3 — Already requested for this order \(FDM\)/);
  assert.doesNotMatch(fixture.sent[0].message, /Added to print list|Already on print list/);
});

test('Awaiting Parts carries deleted FDM request outcomes through the response and notification text', async () => {
  const fixture = routeFixture({ syncFdm: () => ({ addedSkus: [], alreadyQueuedSkus: [],
    existingOrderSkus: ['FDM-PART'], dismissedSkus: ['FDM-PART'], createdCount: 0, createdPartCount: 0 }) });
  const response = await fixture.run([{ sku: 'FDM-PART', quantity: 3 }]);
  assert.equal(response.status, 200);
  assert.deepEqual([...response.payload.printQueueUpdate.dismissedSkus], ['FDM-PART']);
  assert.deepEqual([...response.payload.printQueueUpdate.queues.fdm.dismissedSkus], ['FDM-PART']);
  assert.equal(response.payload.printQueueUpdate.createdCount, 0);
  assert.equal(fixture.created.length, 0);
  assert.match(fixture.sent[0].message, /FDM-PART x3 — Previously removed from print list; not added again \(FDM\)/);
  assert.doesNotMatch(fixture.sent[0].message, /Already requested|Already on print list|Added to print list/);
});

test('a mixed SLS and FDM request preserves SLS batching and combines both queues’ fresh addition counts', async () => {
  const fixture = routeFixture({ syncFdm: () => ({ addedSkus: ['FDM-PART'], alreadyQueuedSkus: [],
    existingOrderSkus: [], createdCount: 1, createdPartCount: 1 }) });
  const response = await fixture.run([{ sku: 'A', quantity: 2 }, { sku: 'FDM-PART', quantity: 3 }]);
  assert.equal(response.payload.printQueueUpdate.createdCount, 2);
  assert.equal(response.payload.printQueueUpdate.createdPartCount, 2);
  assert.equal(response.payload.printQueueUpdate.queues.sls.createdCount, 1);
  assert.equal(response.payload.printQueueUpdate.queues.fdm.createdCount, 1);
  assert.equal(fixture.created[0].quantity, 30);
  assert.equal(fixture.fdmRequests[0].items[0].quantity, 3);
});

test('clearing Awaiting Parts removes the order’s FDM request immediately without requiring the sheet', async () => {
  const fixture = routeFixture({ failSheet: true });
  const response = await fixture.run([]);
  assert.equal(response.status, 200);
  assert.equal(response.payload.success, true);
  assert.equal(fixture.fdmRequests.length, 1);
  assert.equal(fixture.fdmRequests[0].orderId, 'gid://shopify/Order/123');
  assert.equal(fixture.fdmRequests[0].items.length, 0);
  assert.equal(fixture.savedAwaiting[0].items.length, 0);
});
