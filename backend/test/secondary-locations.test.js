const test = require('node:test');
const assert = require('node:assert/strict');
const Database = require('better-sqlite3');
const { createSecondaryLocationStore } = require('../secondaryLocations');
const { createSecondaryLocationRouter } = require('../secondaryLocationRoutes');

function fixture(t) {
  const db = new Database(':memory:'); t.after(() => db.close());
  const store = createSecondaryLocationStore(db);
  const rows = new Map([
    ['A', { type: 'Adapter', location: 'B3', secondaryLocation: 'RACK 4' }],
    ['S', { type: 'SLS', location: 'C3', secondaryLocation: '' }],
    ['F', { type: 'Fixing', location: 'D1', secondaryLocation: 'SHELF 2' }],
  ]);
  const args = (sku = 'A', shop = 'shop-a') => ({ shop, sku, row: rows.get(sku), staff: 'operator' });
  const state = (sku = 'A') => store.getSecondaryLocation(args(sku));
  const save = (sku, location, token = state(sku).token) => store.setSecondaryLocation({ ...args(sku), expectedToken: token, location });
  const check = (sku, outcome, clear = false, token = state(sku).token) => store.recordSecondaryLocationCheck({ ...args(sku), expectedToken: token, outcome, clear, orderNumber: '#AT12345' });
  return { db, store, rows, args, state, save, check };
}

test('sheet locations seed the flag, and app updates are scoped by shop and SKU', (t) => {
  const f = fixture(t);
  assert.equal(f.state().hasSecondaryLocation, true); assert.equal(f.state('S').hasSecondaryLocation, false);
  assert.equal(f.save('S', 'R-09-A').location, 'R-09-A');
  assert.equal(f.store.getSecondaryLocation(f.args('S', 'other-shop')).location, '');
  assert.throws(() => f.save('S', 'C3'), /different from/);
});

test('finding parts keeps overstock unless the operator explicitly confirms the location is empty', (t) => {
  const f = fixture(t);
  assert.equal(f.check('A', 'found').location, 'RACK 4');
  assert.equal(f.check('A', 'found', true).location, '');
  assert.equal(f.state().location, ''); // The unchanged sheet cannot resurrect cleared stock.
  const audit = f.db.prepare('SELECT outcome,cleared,orderNumber,staff FROM part_secondary_location_checks ORDER BY id').all();
  assert.deepEqual(audit.map((row) => [row.outcome, row.cleared]), [['found', 0], ['found', 1]]);
  assert.equal(audit[1].orderNumber, '#AT12345'); assert.equal(audit[1].staff, 'operator');
});

test('not finding parts can clear confirmed empty overstock but never clears a permanent location', (t) => {
  const f = fixture(t);
  assert.equal(f.check('A', 'not_found', true).location, '');
  assert.equal(f.check('F', 'not_found').location, 'SHELF 2');
  assert.throws(() => f.check('F', 'not_found', true), /Permanent/);
  assert.throws(() => f.save('F', ''), /permanent/);
  assert.equal(f.state('F').location, 'SHELF 2');
});

test('requesting missing parts automatically clears overstock without an explicit clear flag', (t) => {
  const f = fixture(t);
  assert.equal(f.check('A', 'not_found', false).location, '');
  assert.equal(f.state('A').location, '');
  assert.equal(f.db.prepare('SELECT cleared FROM part_secondary_location_checks').get().cleared, 1);
  assert.equal(f.check('F', 'not_found', false).location, 'SHELF 2');
});

test('an old prompt cannot clear a location updated by another operator', (t) => {
  const f = fixture(t); const token = f.state().token;
  f.save('A', 'R-07-A');
  assert.throws(() => f.check('A', 'found', true, token), (error) => error.status === 409);
  assert.equal(f.state().location, 'R-07-A');
});

test('put-away and its location changes commit together, with rollback on an invalid or stale location', (t) => {
  const f = fixture(t);
  f.db.exec('CREATE TABLE job (putAwayAt TEXT); INSERT INTO job VALUES (NULL)');
  const action = () => { f.db.prepare("UPDATE job SET putAwayAt = 'now'").run(); return { reason: null }; };
  const updates = [
    { ...f.args('S'), location: 'R-08-A', expectedToken: f.state('S').token },
    { ...f.args('F'), location: '', expectedToken: f.state('F').token },
  ];
  assert.throws(() => f.store.commitSecondaryLocationUpdates(updates, action), /permanent/);
  assert.equal(f.db.prepare('SELECT putAwayAt FROM job').get().putAwayAt, null);
  assert.equal(f.state('S').location, '');
  f.store.commitSecondaryLocationUpdates([updates[0]], action);
  assert.equal(f.state('S').location, 'R-08-A');
  assert.equal(f.db.prepare('SELECT putAwayAt FROM job').get().putAwayAt, 'now');
});

test('location endpoints enforce authentication and permanent-location policy', async (t) => {
  const f = fixture(t); let authenticated = true;
  const router = createSecondaryLocationRouter({ store: f.store, fetchSheet: async () => ({ skuMap: f.rows }),
    resolveAuth: (_req, res) => { if (!authenticated) { res.status(401).json({ success: false }); return null; } return { shop: 'shop-a', userId: 'operator' }; } });
  async function call(method, endpoint, body = {}, sku = 'A') {
    let data, status = 200;
    const layer = router.stack.find((item) => item.route?.path === endpoint && item.route.methods[method]);
    const res = { status(value) { status = value; return res; }, json(value) { data = value; } };
    await layer.route.stack[0].handle({ body, params: { sku } }, res);
    return { status, data };
  }
  const read = await call('get', '/api/parts/:sku/secondary-location');
  assert.equal(read.data.secondaryLocation.location, 'RACK 4');
  assert.equal((await call('post', '/api/parts/:sku/secondary-location/check', { token: f.state('F').token, outcome: 'not_found', clear: true }, 'F')).status, 400);
  assert.equal((await call('post', '/api/secondary-locations/check-required', { skus: ['A', 'S', 'UNKNOWN'] })).data.secondaryLocations.length, 2);
  const invalid = await call('post', '/api/parts/:sku/secondary-location', { token: f.state('A').token, location: '1-12-B' });
  assert.equal(invalid.status, 400);
  assert.match(invalid.data.error, /Start the location with a letter/);
  const saved = await call('post', '/api/parts/:sku/secondary-location', { token: f.state('A').token, location: ' ab - 1234 - cd ' });
  assert.equal(saved.status, 200);
  assert.equal(saved.data.secondaryLocation.location, 'AB-1234-CD');
  authenticated = false;
  assert.equal((await call('post', '/api/parts/:sku/secondary-location', { location: 'R-08-A' })).status, 401);
});
