const assert = require('node:assert/strict');
const test = require('node:test');
const { EventEmitter } = require('node:events');
const { Readable, Writable } = require('node:stream');
const Database = require('better-sqlite3');
const { createFdmDispatchStore } = require('../fdmDispatchStore');
const { createFdmPrinterRouter, driveFileId } = require('../fdmPrinterRoutes');

const shop = 'fdm-route-a.myshopify.com', otherShop = 'fdm-route-b.myshopify.com';
const clone = value => JSON.parse(JSON.stringify(value));
const fileId = 'fdm-route-fixture-file-123';
const recipe = extra => ({ id: 'recipe-a', sku: 'TEST-A', title: 'Test prepared plate',
  sourceFileUrl: `https://drive.google.com/file/d/${fileId}/view`, sourceFileName: 'fixture.3mf',
  quantityPerPlate: 2, compatibleModels: ['X1C'], nozzleMm: .4, material: 'PLA Basic',
  processProfile: 'fixture-process', filamentProfile: 'fixture-filament', plateIndex: 1, enabled: true, ...extra });

function fixture(t) {
  const db = new Database(':memory:'); t.after(() => db.close());
  db.exec(`CREATE TABLE print_queue_items (
    id INTEGER PRIMARY KEY AUTOINCREMENT,shop TEXT,queueKey TEXT DEFAULT 'fdm',sourceType TEXT DEFAULT 'catalog',
    sku TEXT,rootSku TEXT,parentSku TEXT,title TEXT,typeRaw TEXT DEFAULT 'FDM',location TEXT,quantity INTEGER,
    stageKey TEXT DEFAULT 'needs_printed',childItemsJson TEXT DEFAULT '[]',customFileName TEXT,customFileUrl TEXT,
    notes TEXT,createdBy TEXT,createdAt TEXT,updatedAt TEXT,completedAt TEXT,putAwayAt TEXT,removedAt TEXT,isRework INTEGER DEFAULT 0
  )`);
  let sequence = 0, clock = Date.parse('2026-12-15T12:00:00Z');
  const store = createFdmDispatchStore(db, { now: () => new Date(clock), createId: () => `fixture-${++sequence}` });
  const opened = [], authChecks = [], state = { openError: null, authError: null };
  const router = createFdmPrinterRouter({ store,
    resolveAuth(req, res, options) {
      authChecks.push({ method: req.method, requireUser: options.requireUser });
      if (state.authError) throw state.authError;
      if (!req.auth || options.requireUser && !req.auth.userId) { res.status(401).json({ success: false, error: 'Employee sign-in required.' }); return null; }
      return req.auth;
    },
    async openFile(args) {
      opened.push(args);
      if (state.openError) throw state.openError;
      const body = Buffer.from('MOCK MODEL BYTES: not a real printer file');
      return { size: body.length, body: Readable.from(body) };
    },
  });
  async function call(method, pattern, { auth = { shop, userId: 'Operator A' }, headers = {}, params = {}, query = {}, body = {} } = {}) {
    const layer = router.stack.find(entry => entry.route?.path === pattern && entry.route.methods[method.toLowerCase()]);
    assert.ok(layer, `${method} ${pattern}`);
    const output = { status: 200, headers: {}, data: null, bytes: [] };
    const res = new Writable({ write(chunk, _encoding, done) { output.bytes.push(Buffer.from(chunk)); done(); } });
    res.status = value => { output.status = value; return res; };
    res.set = (key, value) => { output.headers[key.toLowerCase()] = value; return res; };
    res.json = data => { output.data = clone(data); res.end(); return res; };
    let timer;
    const done = new Promise((resolve, reject) => {
      res.once('finish', resolve); res.once('error', reject);
      timer = setTimeout(() => reject(new Error('Route did not finish its response')), 1000);
    });
    const values = Object.fromEntries(Object.entries({ host: 'app.fixture', ...headers }).map(([key, value]) => [key.toLowerCase(), value]));
    const req = Object.assign(new EventEmitter(), { method, auth, params, query, body,
      get: name => values[name.toLowerCase()] });
    try {
      for (const handler of layer.route.stack) {
        let next = false;
        await handler.handle(req, res, error => { if (error) throw error; next = true; });
        if (!next) break;
      }
      await done;
      return { ...output, text: Buffer.concat(output.bytes).toString() };
    } finally { clearTimeout(timer); }
  }
  function bridge(id = 'bridge-a', tenant = shop) { return store.createFdmBridge({ shop: tenant, id, name: id }); }
  function printer(id = 'printer-a', bridgeId = 'bridge-a', tenant = shop) {
    return store.saveFdmPrinter({ shop: tenant, id, name: id, model: 'X1C', nozzleMm: .4, material: 'PLA Basic', bridgeId, enabled: true });
  }
  function report(id = 'printer-a', value = 'idle', extra = {}, tenant = shop) {
    clock++;
    return store.reportFdmPrinter({ shop: tenant, printerId: id, status: { state: value,
      nozzleMm: .4, material: 'PLA Basic', observedAt: new Date(clock).toISOString(), ...extra } });
  }
  function card(quantity = 4, tenant = shop) {
    return Number(db.prepare(`INSERT INTO print_queue_items (shop,sku,rootSku,title,quantity,createdAt,updatedAt)
      VALUES (?,'TEST-A','TEST-A','Test part',?,?,?)`).run(tenant, quantity, new Date(clock).toISOString(), new Date(clock).toISOString()).lastInsertRowid);
  }
  async function setup() {
    const connection = bridge(); printer(); store.saveFdmRecipe({ shop, ...recipe() }); card(); report();
    const p = store.getFdmDashboard({ shop }).printers[0];
    const queued = await call('POST', '/api/fdm/printers/:id/clear-next', { params: { id: p.id },
      body: { expectedCycle: p.cycleId, idempotencyKey: 'click-fixture' } });
    assert.equal(queued.status, 200);
    return { token: connection.token, queued: queued.data, headers: { authorization: `Bearer ${connection.token}` } };
  }
  return { db, store, router, call, state, opened, authChecks, bridge, printer, report, card, setup };
}

test('employee reads and mutations require app authentication, and mutations require an employee identity', async t => {
  const f = fixture(t);
  assert.equal((await f.call('GET', '/api/fdm/printers', { auth: null })).status, 401);
  for (const route of ['/api/fdm/printers', '/api/fdm/recipes', '/api/fdm/bridges']) {
    assert.equal((await f.call('POST', route, { auth: null })).status, 401);
    assert.equal((await f.call('POST', route, { auth: { shop } })).status, 401);
  }
  assert.ok(f.authChecks.filter(check => check.method === 'POST').every(check => check.requireUser));
  assert.equal(f.db.prepare('SELECT COUNT(*) AS n FROM fdm_commands').get().n, 0);
});

test('cross-origin employee mutations are rejected before creating configuration or printer commands', async t => {
  const f = fixture(t);
  const denied = await f.call('POST', '/api/fdm/bridges', { headers: { origin: 'https://other.fixture' }, body: { id: 'bridge-a', name: 'Test bridge' } });
  assert.equal(denied.status, 403);
  assert.equal(f.store.listFdmBridges({ shop }).length, 0);
  const allowed = await f.call('POST', '/api/fdm/bridges', { headers: { origin: 'https://app.fixture' }, body: { id: 'bridge-a', name: 'Test bridge' } });
  assert.equal(allowed.status, 200);
  assert.ok(allowed.data.token);
  assert.equal(f.db.prepare('SELECT COUNT(*) AS n FROM fdm_commands').get().n, 0);
});

test('pairing returns one scoped token, stores its hash and never exposes it in dashboard metadata', async t => {
  const f = fixture(t);
  const created = await f.call('POST', '/api/fdm/bridges', { body: { id: 'bridge-a', name: 'Fixture bridge', shop: otherShop } });
  assert.equal(created.status, 200); assert.equal(created.headers['cache-control'], 'no-store');
  const token = created.data.token;
  assert.equal(f.store.authenticateFdmBridge(token).shop, shop);
  const row = f.db.prepare('SELECT * FROM fdm_bridges WHERE shop=?').get(shop);
  assert.notEqual(row.tokenHash, token); assert.match(row.tokenHash, /^[a-f0-9]{64}$/);
  assert.equal(f.store.listFdmBridges({ shop: otherShop }).length, 0);
  const read = await f.call('GET', '/api/fdm/printers');
  assert.equal(read.headers['cache-control'], 'no-store');
  assert.doesNotMatch(JSON.stringify(read.data), /fdmb_|tokenHash/);
  assert.equal((await f.call('POST', '/api/fdm/bridges', { body: { id: 'bridge-a', name: 'Again' } })).status, 409);
});

test('printer and recipe configuration stay in the authenticated tenant and reject credential-bearing model links', async t => {
  const f = fixture(t); f.bridge();
  const saved = await f.call('POST', '/api/fdm/printers', { body: { id: 'printer-a', name: 'Test', model: 'X1C',
    nozzleMm: .4, material: 'PLA Basic', bridgeId: 'bridge-a', enabled: true, shop: otherShop, password: 'fixture-secret' } });
  assert.equal(saved.status, 200); assert.equal(f.store.getFdmDashboard({ shop: otherShop }).printers.length, 0);
  assert.doesNotMatch(JSON.stringify(saved.data), /fixture-secret|password/);
  for (const sourceFileUrl of ['https://evil.fixture/file.3mf', 'http://drive.google.com/file/d/abcdefghijk/view',
    'https://user:fixture-secret@drive.google.com/file/d/abcdefghijk/view', 'https://drive.google.com/file/d/short/view',
    'https://drive.google.com/file/d/abcdefghijk/view?access_token=fixture-secret']) {
    assert.equal((await f.call('POST', '/api/fdm/recipes', { body: recipe({ sourceFileUrl }) })).status, 400);
  }
  const valid = await f.call('POST', '/api/fdm/recipes', { body: recipe({ shop: otherShop }) });
  assert.equal(valid.status, 200);
  assert.equal(f.store.getFdmDashboard({ shop: otherShop }).recipes.length, 0);
  assert.equal(f.opened.length, 0, 'saving configuration does not fetch or print source files');
});

test('Clear & Next consumes a printer cycle once even with a second iPad or forged body tenant', async t => {
  const f = fixture(t); const { queued } = await f.setup();
  const replay = await f.call('POST', '/api/fdm/printers/:id/clear-next', { params: { id: 'printer-a' },
    body: { expectedCycle: queued.cycleId, idempotencyKey: 'another-ipad', shop: otherShop, userId: 'forged' } });
  assert.equal(replay.status, 200); assert.equal(replay.data.replayed, true);
  assert.equal(replay.data.run.id, queued.run.id);
  assert.equal(f.db.prepare('SELECT COUNT(*) AS n FROM fdm_commands').get().n, 1);
  assert.equal(f.store.getFdmDashboard({ shop }).runs[0].createdBy, 'Operator A');
  for (let i = 0; i < 3; i++) await f.call('GET', '/api/fdm/printers');
  assert.equal(f.db.prepare('SELECT COUNT(*) AS n FROM fdm_commands').get().n, 1, 'polling never advances work');
  const other = await f.call('POST', '/api/fdm/printers/:id/clear-next', { auth: { shop: otherShop, userId: 'Other' },
    params: { id: 'printer-a' }, body: { expectedCycle: queued.cycleId, idempotencyKey: 'other-shop' } });
  assert.equal(other.status, 404);
});

test('bridge endpoints require a valid scoped bearer token and reveal only that bridge printers', async t => {
  const f = fixture(t); const a = f.bridge(), b = f.bridge('bridge-b');
  f.printer(); f.printer('printer-b', 'bridge-b'); f.printer('other-tenant', 'bridge-a', otherShop);
  for (const authorization of [undefined, 'Bearer invalid', `Bearer ${'x'.repeat(60)}`]) {
    assert.equal((await f.call('GET', '/api/fdm/bridge/config', { auth: null, headers: { authorization } })).status, 401);
  }
  const config = await f.call('GET', '/api/fdm/bridge/config', { auth: null, headers: { authorization: `Bearer ${a.token}` } });
  assert.equal(config.status, 200); assert.deepEqual(config.data.printers.map(p => p.id), ['printer-a']);
  assert.doesNotMatch(JSON.stringify(config.data), /fdmb_|tokenHash/);
  const denied = await f.call('POST', '/api/fdm/bridge/printers/:id/status', { auth: null,
    headers: { authorization: `Bearer ${b.token}` }, params: { id: 'printer-a' },
    body: { shop, status: { state: 'idle', observedAt: '2026-12-15T12:00:00Z' } } });
  assert.equal(denied.status, 404);
});

test('command, source file and result routes enforce both bridge and worker ownership', async t => {
  const f = fixture(t); const ready = await f.setup(); const other = f.bridge('bridge-b');
  const claimed = await f.call('POST', '/api/fdm/bridge/commands/claim', { auth: null, headers: ready.headers, body: { workerId: 'worker-a', shop: otherShop } });
  assert.equal(claimed.status, 200); const id = claimed.data.command.id;
  for (const endpoint of ['/api/fdm/bridge/commands/:id', '/api/fdm/bridge/commands/:id/file']) {
    assert.equal((await f.call('GET', endpoint, { auth: null, headers: ready.headers, params: { id }, query: { workerId: 'worker-b' } })).status, 404);
    assert.equal((await f.call('GET', endpoint, { auth: null, headers: { authorization: `Bearer ${other.token}` }, params: { id }, query: { workerId: 'worker-a' } })).status, 404);
  }
  const otherTenant = f.bridge('bridge-a', otherShop);
  assert.equal((await f.call('POST', '/api/fdm/bridge/commands/:id/result', { auth: null,
    headers: { authorization: `Bearer ${otherTenant.token}` }, params: { id }, body: { workerId: 'worker-a', status: 'sent' } })).status, 404);
  assert.equal((await f.call('POST', '/api/fdm/bridge/commands/:id/result', { auth: null, headers: ready.headers,
    params: { id }, body: { workerId: 'worker-b', status: 'sent' } })).status, 404);
  assert.equal(f.opened.length, 0);
});

test('a claimed command downloads only its own Drive source and is revalidated immediately before start', async t => {
  const f = fixture(t); const ready = await f.setup();
  const claim = await f.call('POST', '/api/fdm/bridge/commands/claim', { auth: null, headers: ready.headers, body: { workerId: 'worker-a' } });
  const id = claim.data.command.id;
  const file = await f.call('GET', '/api/fdm/bridge/commands/:id/file', { auth: null, headers: ready.headers,
    params: { id }, query: { workerId: 'worker-a', fileId: 'attacker-other-file' } });
  assert.equal(file.status, 200); assert.equal(file.headers['cache-control'], 'no-store');
  assert.equal(file.text, 'MOCK MODEL BYTES: not a real printer file');
  assert.deepEqual(f.opened, [{ fileId }]);
  assert.equal((await f.call('POST', '/api/fdm/bridge/commands/:id/validate', { auth: null, headers: ready.headers,
    params: { id }, body: { workerId: 'worker-a' } })).status, 200);
  f.report('printer-a', 'printing', { jobKey: 'unrelated-manual-job' });
  assert.equal((await f.call('POST', '/api/fdm/bridge/commands/:id/validate', { auth: null, headers: ready.headers,
    params: { id }, body: { workerId: 'worker-a' } })).status, 409);
});

test('bridge revocation immediately invalidates telemetry, source downloads and start validation', async t => {
  const f = fixture(t); const ready = await f.setup();
  const claim = await f.call('POST', '/api/fdm/bridge/commands/claim', { auth: null, headers: ready.headers, body: { workerId: 'worker-a' } });
  const id = claim.data.command.id;
  assert.equal((await f.call('DELETE', '/api/fdm/bridges/:id', { params: { id: 'bridge-a' } })).status, 200);
  assert.equal((await f.call('GET', '/api/fdm/bridge/commands/:id/file', { auth: null, headers: ready.headers,
    params: { id }, query: { workerId: 'worker-a' } })).status, 401);
  assert.equal((await f.call('POST', '/api/fdm/bridge/commands/:id/validate', { auth: null, headers: ready.headers,
    params: { id }, body: { workerId: 'worker-a' } })).status, 401);
  assert.equal(f.opened.length, 0);
});

test('uncertain outcomes require explicit operator quantities and reconciliation does not queue another print', async t => {
  const f = fixture(t); const ready = await f.setup();
  const claim = await f.call('POST', '/api/fdm/bridge/commands/claim', { auth: null, headers: ready.headers, body: { workerId: 'worker-a' } });
  const command = claim.data.command;
  await f.call('POST', '/api/fdm/bridge/commands/:id/result', { auth: null, headers: ready.headers,
    params: { id: command.id }, body: { workerId: 'worker-a', status: 'unknown', error: 'Fixture acknowledgement lost' } });
  f.report('printer-a', 'idle');
  const options = { params: { id: 'printer-a' }, body: { runId: command.runId, resolution: 'printed' } };
  assert.equal((await f.call('POST', '/api/fdm/printers/:id/reconcile', options)).status, 400);
  options.body.goodQuantity = 1;
  assert.equal((await f.call('POST', '/api/fdm/printers/:id/reconcile', options)).status, 200);
  assert.equal((await f.call('POST', '/api/fdm/printers/:id/reconcile', options)).data.replayed, true);
  assert.equal(f.db.prepare('SELECT COUNT(*) AS n FROM fdm_commands').get().n, 1);
  assert.equal(f.store.getFdmDashboard({ shop }).runs[0].reconciliation.goodQuantity, 1);
});

test('unexpected middleware, database and source failures return redacted JSON without credentials', async t => {
  const f = fixture(t); const secret = 'fixture-secret-token-never-print';
  f.state.authError = Object.assign(new Error(`Authorization: Bearer ${secret}`), { status: 500, code: secret });
  const auth = await f.call('GET', '/api/fdm/printers');
  assert.equal(auth.status, 500); assert.doesNotMatch(JSON.stringify(auth.data), /fixture-secret|Authorization/);
  f.state.authError = null;
  const ready = await f.setup();
  const claim = await f.call('POST', '/api/fdm/bridge/commands/claim', { auth: null, headers: ready.headers, body: { workerId: 'worker-a' } });
  f.state.openError = Object.assign(new Error(`Upstream failed with ${secret}`), { status: 502, code: secret });
  const source = await f.call('GET', '/api/fdm/bridge/commands/:id/file', { auth: null, headers: ready.headers,
    params: { id: claim.data.command.id }, query: { workerId: 'worker-a' } });
  assert.equal(source.status, 502); assert.doesNotMatch(JSON.stringify(source.data), /fixture-secret|Upstream/);
  f.store.getFdmDashboard = () => { throw new Error(`DB exception ${secret}`); };
  const database = await f.call('GET', '/api/fdm/printers');
  assert.equal(database.status, 500); assert.doesNotMatch(JSON.stringify(database.data), /fixture-secret|DB exception/);
  f.store.authenticateFdmBridge = () => { throw new Error(`Token lookup ${secret}`); };
  const bridge = await f.call('GET', '/api/fdm/bridge/config', { auth: null, headers: ready.headers });
  assert.equal(bridge.status, 500); assert.doesNotMatch(JSON.stringify(bridge.data), /fixture-secret|Token lookup/);
});

test('Drive link parsing accepts supported IDs without opening arbitrary remote URLs', () => {
  assert.equal(driveFileId(`https://drive.google.com/file/d/${fileId}/view`), fileId);
  assert.equal(driveFileId(`https://docs.google.com/open?id=${fileId}`), fileId);
  for (const url of ['https://drive.google.com.evil.fixture/file/d/abcdefghijk/view',
    'https://example.com/?id=abcdefghijk', 'file:///tmp/fixture.3mf', 'http://127.0.0.1/private']) assert.equal(driveFileId(url), null);
});
