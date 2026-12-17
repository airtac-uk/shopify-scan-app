const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const source = fs.readFileSync(path.join(__dirname, '../routes.js'), 'utf8');
const formatterSource = source.slice(source.indexOf('function formatPrintPutAwayAwaitingPartsChat('), source.indexOf('function syncAwaitingPartsToPrintQueue('));
const normalizeSku = (value) => String(value || '').trim().toUpperCase();
const { collectPrintQueueSkus, attachPreformQueueComponentSelection } = vm.runInNewContext(
  `${source.slice(source.indexOf('function collectPrintQueueSkus('), source.indexOf('function collectPrintQueueCardSkus('))}\n({ collectPrintQueueSkus, attachPreformQueueComponentSelection })`, { normalizeSku });
const format = vm.runInNewContext(`${formatterSource}\nformatPrintPutAwayAwaitingPartsChat`, { normalizeSku });
const item = { id: 1, sku: 'PARENT', stageKey: 'complete', childItems: [{ sku: 'CHILD' }] };
const matches = [{ partSku: 'CHILD', orders: [{ orderNumber: '#AT123', quantity: 2 }] }];

test('put-away chat lists parent and child overstock destinations alongside staff and waiting orders', () => {
  const message = format({ item, matches, staff: 'Alex', secondaryLocations: [
    { sku: 'parent', location: 'Rack 4' }, { sku: 'CHILD', location: ' Shelf 2 ' },
  ] });
  assert.match(message, /Printed parts put away: PARENT/);
  assert.match(message, /Put away by: Alex/);
  assert.match(message, /Put into overstock:\n- PARENT → Rack 4\n- CHILD → Shelf 2/);
  assert.match(message, /Orders waiting on these parts:\n- CHILD: #AT123 x2/);
});

test('overstock destinations appear even when no orders are waiting', () => {
  const message = format({ item, matches: [], secondaryLocations: [{ sku: 'CHILD', location: 'Rack 9' }] });
  assert.match(message, /CHILD → Rack 9/);
  assert.match(message, /No open awaiting-parts orders/);
});

test('main-stock put-away and clearing old overstock are not reported as new overstock', () => {
  const original = format({ item, matches, staff: 'Alex' });
  assert.doesNotMatch(original, /overstock/i);
  assert.equal(format({ item, matches, staff: 'Alex', secondaryLocations: [{ sku: 'CHILD', location: '' }] }), original);
});

function routeFixture({ failCommit = false, alreadyPutAway = false, location = 'Rack 9', componentSelection = null } = {}) {
  let handler, payload;
  let refreshed = false;
  const sent = [];
  const context = vm.createContext({
    normalizeSku, formatPrintPutAwayAwaitingPartsChat: format,
    console: { error() {} }, process: { env: { GCHAT_WEBHOOK_URL: 'https://chat.fixture/webhook' } },
    router: { post(route, callback) { handler = callback; } },
    resolveAuthenticatedRequest: () => ({ shop: 'shop-a', userId: 'Alex' }),
    collectPrintQueueSkus, attachPreformQueueComponentSelection,
    fetchSecondaryLocationSheet: async () => ({ skuMap: new Map([['CHILD', { type: 'SLS' }]]) }),
    isOverstockType: () => true, secondaryLocationSyncToSheet: true,
    secondaryLocationSheetSync: { sync: async () => { refreshed = true; } },
    summarizeAwaitingPartsMatches: skus => matches.filter(match => skus.includes(match.partSku)),
    sendGoogleChatMessage: async (url, message) => { sent.push(message); },
    sessionsStore: {
      getPrintQueueItem: () => item,
      getPreformQueueItemComponentSelection: () => componentSelection,
      putAwayPrintQueueItem: () => ({ item: { ...item, putAwayAt: '2026-12-14T12:00:00.000Z' }, reason: null }),
      commitSecondaryLocationUpdates(updates, action) {
        if (failCommit) throw Object.assign(new Error('Location changed; refresh first'), { status: 409 });
        if (alreadyPutAway) return { result: { item, reason: null, alreadyPutAway: true }, locations: [] };
        return { result: action(), locations: updates.map(({ sku, location }) => ({ sku, location: location.trim() })) };
      },
      // A later sheet refresh must not rewrite where this batch was actually put.
      getSecondaryLocation: () => ({ sku: 'CHILD', location: refreshed ? 'Subsequent sheet edit' : 'Rack 4' }),
      getOpenAwaitingPartsItemsForSkus: ({ skus }) => skus,
    },
  });
  vm.runInContext(source.slice(source.indexOf("router.post('/api/print-queue/:id/put-away'"), source.indexOf("router.post('/api/qc-fail'")), context);
  return {
    sent, response: () => payload,
    run: (secondaryLocations = [{ sku: 'CHILD', location, token: 'fixture' }]) => handler({ params: { id: '1' }, body: { secondaryLocations } }, {
      status() { return this; }, json(value) { payload = value; return value; },
    }),
  };
}

test('put-away route sends committed destinations, rather than a subsequent sheet value, to Chat', async () => {
  const fixture = routeFixture();
  await fixture.run();
  assert.equal(fixture.response().success, true);
  assert.equal(fixture.response().awaitingPartsChatSent, true);
  assert.equal(fixture.sent.length, 1);
  assert.match(fixture.sent[0], /CHILD → Rack 9/);
  assert.doesNotMatch(fixture.sent[0], /Subsequent sheet edit/);
});

test('failed put-away or location save sends no overstock announcement', async () => {
  const fixture = routeFixture({ failCommit: true });
  await fixture.run();
  assert.equal(fixture.response().success, false);
  assert.equal(fixture.sent.length, 0);
});

test('print put-away reports empty overstock being cleared', async () => {
  const fixture = routeFixture({ location: '' });
  await fixture.run();
  assert.match(fixture.sent[0], /Overstock locations confirmed empty and cleared:\n- CHILD: Rack 4/);
  assert.doesNotMatch(fixture.sent[0], /Put into overstock:/);
});

test('retrying a completed put-away does not announce the same action again', async () => {
  const fixture = routeFixture({ alreadyPutAway: true });
  await fixture.run();
  assert.equal(fixture.response().success, true);
  assert.equal(fixture.sent.length, 0);
});

test('a skipped sub-SKU cannot be put into overstock or announced to its awaiting orders', async () => {
  const componentSelection = { projectId: 'saved', childItems: [{ index: 0, sku: 'CHILD', preformBuildExcluded: true }] };
  const blocked = routeFixture({ componentSelection });
  await blocked.run();
  assert.equal(blocked.response().success, false);
  assert.match(blocked.response().error, /Choose an Adapter\/SLS part from this print job/);
  assert.equal(blocked.sent.length, 0);
  const normal = routeFixture({ componentSelection });
  await normal.run([]);
  assert.equal(normal.response().success, true);
  assert.equal(normal.response().item.childItems[0].preformBuildExcluded, true);
  assert.match(normal.sent[0], /No open awaiting-parts orders/);
  assert.doesNotMatch(normal.sent[0], /#AT123/);
});
