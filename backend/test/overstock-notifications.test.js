const test = require('node:test');
const assert = require('node:assert/strict');
const Database = require('better-sqlite3');
const { createSecondaryLocationStore } = require('../secondaryLocations');
const { createSecondaryLocationRouter } = require('../secondaryLocationRoutes');
const { formatOverstockAction } = require('../overstockNotifications');

function fixture(t, { failChat = false, syncToSheet = false, sync = async () => {} } = {}) {
  const db = new Database(':memory:'); t.after(() => db.close());
  const store = createSecondaryLocationStore(db);
  const messages = [];
  const rows = new Map([
    ['PART', { type: 'SLS', location: 'M-01-A', secondaryLocation: 'R-04-B' }],
    ['NEW', { type: 'Adapter', location: 'M-02-A', secondaryLocation: '' }],
    ['FIXING', { type: 'Fixing', location: 'M-03-A', secondaryLocation: 'R-03-B' }],
  ]);
  const state = (sku = 'PART') => store.getSecondaryLocation({ shop: 'shop-a', sku, row: rows.get(sku), syncToSheet });
  let authorized = true;
  const router = createSecondaryLocationRouter({ store, syncToSheet, sync,
    fetchSheet: async () => ({ skuMap: rows }),
    resolveAuth: (_req, res) => {
      if (!authorized) { res.status(401).json({ success: false }); return null; }
      return { shop: 'shop-a', userId: 'Alex' };
    },
    notify: async event => {
      const text = formatOverstockAction(event);
      if (!text) return false;
      if (failChat) throw new Error('Chat temporarily unavailable');
      messages.push(text);
      return true;
    },
  });
  async function call(operation, body = {}, sku = 'PART') {
    const endpoint = `/api/parts/:sku/secondary-location${operation === 'check' ? '/check' : ''}`;
    const method = operation === 'read' ? 'get' : 'post';
    const handler = router.stack.find(layer => layer.route?.path === endpoint && layer.route.methods[method]).route.stack[0].handle;
    let status = 200, data;
    const res = { status(value) { status = value; return res; }, json(value) { data = value; } };
    await handler({ params: { sku }, body: { token: state(sku).token, ...body } }, res);
    return { status, data };
  }
  return { store, rows, state, call, messages, deny: () => { authorized = false; } };
}

for (const outcome of ['found', 'not_found']) for (const clear of [false, true]) {
  const cleared = clear || outcome === 'not_found';
  test(`${outcome}, client clear=${clear}: racking action sends its order and locations`, async t => {
    const f = fixture(t);
    const result = await f.call('check', { outcome, clear, orderNumber: '#AT12345' });
    assert.equal(result.status, 200);
    assert.equal(result.data.notificationSent, true);
    assert.equal(f.messages.length, 1);
    const text = f.messages[0];
    assert.match(text, /Part: PART\nOperator: Alex\nOrder: #AT12345/);
    assert.match(text, /Checked overstock: R-04-B/);
    assert.match(text, cleared ? /confirmed empty; location cleared/ : /location retained: R-04-B/);
    if (outcome === 'found') assert.match(text, /Stock movement reported: R-04-B → M-01-A/);
    else { assert.match(text, /parts not found/); assert.doesNotMatch(text, /Stock movement reported/); }
    assert.equal(f.state().location, cleared ? '' : 'R-04-B');
  });
}

test('Part Explorer announces adding, changing and clearing overstock with old and new locations', async t => {
  const f = fixture(t);
  await f.call('save', { location: 'a-12-b' }, 'NEW');
  assert.match(f.messages[0], /location added/);
  assert.match(f.messages[0], /Previous overstock: not set\nNew overstock: A-12-B/);
  await f.call('save', { location: 'R-09-C' });
  assert.match(f.messages[1], /location changed/);
  assert.match(f.messages[1], /Previous overstock: R-04-B\nNew overstock: R-09-C/);
  await f.call('save', { location: '' });
  assert.match(f.messages[2], /location cleared/);
  assert.match(f.messages[2], /Previous overstock: R-09-C\nNew overstock: cleared/);
});

test('reads, no-change saves and permanent secondary-location checks do not send overstock messages', async t => {
  const f = fixture(t);
  await f.call('read');
  await f.call('save', { location: 'R-04-B' });
  await f.call('check', { outcome: 'found', clear: false }, 'FIXING');
  assert.equal(f.messages.length, 0);
});

test('invalid, stale, unauthorized and rejected permanent-location clears send no messages', async t => {
  const f = fixture(t);
  assert.equal((await f.call('save', { location: 'bad' })).status, 400);
  assert.equal((await f.call('check', { token: 'old-token', outcome: 'found', clear: true })).status, 409);
  assert.equal((await f.call('check', { outcome: 'not_found', clear: true }, 'FIXING')).status, 400);
  f.deny();
  assert.equal((await f.call('check', { outcome: 'found' })).status, 401);
  assert.equal(f.messages.length, 0);
});

test('Chat failures leave confirmed stock changes saved and return an explicit notification error', async t => {
  const f = fixture(t, { failChat: true });
  const result = await f.call('check', { outcome: 'found', clear: true });
  assert.equal(result.status, 200);
  assert.equal(f.state().location, '');
  assert.equal(result.data.notificationSent, false);
  assert.equal(result.data.notificationError, 'Chat temporarily unavailable');
});

test('a later sheet-sync failure does not suppress notification of an already committed action', async t => {
  const f = fixture(t, { syncToSheet: true, sync: async () => { throw new Error('Sheet unavailable'); } });
  await f.call('check', { outcome: 'found', clear: true });
  assert.equal(f.state().location, '');
  assert.equal(f.messages.length, 1);
  assert.match(f.messages[0], /Checked overstock: R-04-B/);
});
