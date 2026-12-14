const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { createPreformWorkerRequests, resolveRequestDirectory } = require('../preformWorkerRequests');

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'preform-requests-'));
  const directory = path.join(root, 'journal');
  const journals = [];
  t.after(() => {
    for (const journal of journals) journal.close();
    fs.rmSync(root, { recursive: true, force: true });
  });
  const create = (options = {}) => {
    const journal = createPreformWorkerRequests({ env: { PREFORM_WORKER_REQUEST_DIR: directory }, ...options });
    journals.push(journal);
    return journal;
  };
  return { root, directory, create };
}
const request = () => ({ shop: 'shop-a.myshopify.com', operation: 'prepare',
  payload: { items: [{ id: 25, quantity: 3 }], settings: { wallSpacing: 5, partSpacing: 4 } } });

test('creating and closing the journal do not create storage before remote requests', t => {
  const f = fixture(t);
  const journal = f.create();
  assert.equal(fs.existsSync(f.directory), false);
  assert.equal(journal.acknowledge({ key: '../invalid', jobId: 'invalid' }), false);
  journal.close();
  assert.equal(fs.existsSync(f.directory), false);
});

test('journal defaults beside the session database and resolves relative paths from backend', () => {
  const backend = path.resolve(__dirname, '..');
  assert.equal(resolveRequestDirectory({}), path.join(backend, 'db/preform-worker-requests'));
  assert.equal(resolveRequestDirectory({ SESSION_DB: './data/session.db' }), path.join(backend, 'data/preform-worker-requests'));
  assert.equal(resolveRequestDirectory({ SESSION_DB: '/var/data/sessions.db' }), '/var/data/preform-worker-requests');
  assert.equal(resolveRequestDirectory({ SESSION_DB: ':memory:' }), path.join(backend, 'tmp/preform-worker-requests'));
  assert.equal(resolveRequestDirectory({ SESSION_DB: '/var/data/sessions.db', PREFORM_WORKER_REQUEST_DIR: './remote-journal' }),
    path.join(backend, 'remote-journal'));
});

test('uncommitted requests survive reconstructed instances and retain the same worker job', t => {
  const f = fixture(t);
  const first = f.create();
  const receipt = first.getOrCreate(request());
  assert.match(receipt.jobId, /^[0-9a-f-]{36}$/);
  assert.match(receipt.key, /^[0-9a-f]{64}$/);
  assert.ok(Number.isFinite(Date.parse(receipt.createdAt)));
  first.close();
  const restarted = f.create();
  assert.deepEqual(restarted.getOrCreate(request()), { ...receipt, resumed: true });
  assert.deepEqual(restarted.getOrCreate(request()), { ...receipt, resumed: true });
});

test('keys normalize JSON ordering, omitted fields and dates while isolating shops and changed inputs', t => {
  const f = fixture(t), journal = f.create();
  const first = journal.getOrCreate({ shop: 'shop-a.myshopify.com', operation: 'preview',
    payload: { sku: 'A', settings: { z: undefined, when: new Date('2026-12-14T12:00:00Z'), a: 2 } } });
  const same = journal.getOrCreate({ payload: { settings: { a: 2, when: '2026-12-14T12:00:00.000Z' }, sku: 'A' },
    operation: 'preview', shop: 'shop-a.myshopify.com' });
  assert.deepEqual(same, { ...first, resumed: true });
  for (const other of [
    { shop: 'shop-b.myshopify.com', operation: 'preview', payload: { sku: 'A' } },
    { shop: 'shop-a.myshopify.com', operation: 'update', payload: { sku: 'A' } },
    { shop: 'shop-a.myshopify.com', operation: 'preview', payload: { sku: 'B' } },
  ]) assert.notEqual(journal.getOrCreate(other).key, first.key);
});

test('acknowledgment clears only its matching generation and permits an intentional fresh request', t => {
  const f = fixture(t), first = f.create(), second = f.create();
  const old = first.getOrCreate(request());
  assert.equal(second.acknowledge({ ...old, jobId: crypto.randomUUID() }), false);
  assert.deepEqual(second.getOrCreate(request()), { ...old, resumed: true });
  assert.equal(second.acknowledge(old), true);
  const current = second.getOrCreate(request());
  assert.notEqual(current.jobId, old.jobId);
  assert.equal(first.acknowledge(old), false);
  assert.deepEqual(first.getOrCreate(request()), { ...current, resumed: true });
  assert.equal(first.acknowledge(current), true);
  assert.equal(first.acknowledge(current), false);
});

test('preparation recovers the pending shop request when queue items or settings changed', t => {
  const f = fixture(t), first = f.create();
  const original = first.getOrCreate(request());
  first.close();
  const restarted = f.create();
  const changed = request();
  changed.payload.items.push({ id: 50, quantity: 10 });
  changed.payload.settings.partSpacing = 6;
  assert.deepEqual(restarted.getOrCreate(changed), { ...original, resumed: true, inputChanged: true });
  assert.deepEqual(restarted.getOrCreate(request()), { ...original, resumed: true, inputChanged: false });
  const otherShop = restarted.getOrCreate({ ...changed, shop: 'different-shop.myshopify.com' });
  assert.notEqual(otherShop.jobId, original.jobId);
  assert.equal(restarted.acknowledge(original), true);
  const fresh = restarted.getOrCreate(changed);
  assert.notEqual(fresh.jobId, original.jobId);
  assert.notEqual(fresh.key, original.key);
  assert.equal(fresh.resumed, false);
  assert.equal(fresh.inputChanged, false);
  assert.equal(restarted.acknowledge(original), false);
  assert.deepEqual(restarted.getOrCreate(changed), { ...fresh, resumed: true });
});

test('updates and previews recover only matching inputs and never join the prepare channel', t => {
  const f = fixture(t), journal = f.create();
  const prepare = journal.getOrCreate(request());
  for (const operation of ['update', 'preview']) {
    const originalRequest = { ...request(), operation };
    const first = journal.getOrCreate(originalRequest);
    assert.notEqual(first.jobId, prepare.jobId);
    const changed = journal.getOrCreate({ ...originalRequest, payload: { sku: 'changed-part' } });
    assert.notEqual(changed.jobId, first.jobId);
    assert.equal(changed.resumed, false);
    assert.equal(changed.inputChanged, false);
    assert.deepEqual(journal.getOrCreate(originalRequest), { ...first, resumed: true });
  }
});

test('original journal schema migrates without losing pending requests', t => {
  const f = fixture(t);
  fs.mkdirSync(f.directory);
  const Database = require('better-sqlite3');
  const { payloadDigest } = require('../preformWorkerStorage');
  const old = { key: payloadDigest(request()), jobId: crypto.randomUUID(), createdAt: '2026-12-14T10:00:00.000Z' };
  const connection = new Database(path.join(f.directory, 'requests.sqlite'));
  connection.exec('CREATE TABLE worker_requests (request_key TEXT PRIMARY KEY, job_id TEXT NOT NULL, created_at TEXT NOT NULL)');
  connection.prepare('INSERT INTO worker_requests VALUES (?, ?, ?)').run(old.key, old.jobId, old.createdAt);
  connection.close();
  const journal = f.create();
  assert.deepEqual(journal.getOrCreate(request()), { ...old, resumed: true, inputChanged: false });
  assert.deepEqual(journal.getOrCreate({ ...request(), payload: { items: [] } }),
    { ...old, resumed: true, inputChanged: true });
  assert.equal(journal.acknowledge(old), true);
});

test('persisted journal is private and stores only hashes, job identifiers and timestamps', t => {
  const f = fixture(t), journal = f.create();
  journal.getOrCreate({ shop: 'shop-secret.myshopify.com', operation: 'prepare',
    payload: { settings: { password: 'DO-NOT-PERSIST-THIS-PAYLOAD-SECRET' } } });
  assert.equal(fs.statSync(journal.directory).mode & 0o777, 0o700);
  assert.equal(fs.statSync(journal.dbPath).mode & 0o777, 0o600);
  const bytes = fs.readFileSync(journal.dbPath).toString('utf8');
  assert.equal(bytes.includes('DO-NOT-PERSIST-THIS-PAYLOAD-SECRET'), false);
  assert.equal(bytes.includes('shop-secret'), false);
  const Database = require('better-sqlite3');
  const connection = new Database(journal.dbPath, { readonly: true });
  try {
    assert.deepEqual(connection.prepare('PRAGMA table_info(worker_requests)').all().map(column => column.name),
      ['request_key', 'job_id', 'created_at', 'channel']);
  } finally { connection.close(); }
});

test('invalid requests fail before opening storage and unusable paths return actionable configuration errors', t => {
  const f = fixture(t), journal = f.create();
  assert.throws(() => journal.getOrCreate({ ...request(), operation: 'unknown' }), /Invalid PreForm worker operation/);
  const cyclic = {}; cyclic.self = cyclic;
  assert.throws(() => journal.getOrCreate({ ...request(), payload: cyclic }), /circular/i);
  assert.equal(fs.existsSync(f.directory), false);
  fs.writeFileSync(f.directory, 'not a directory');
  assert.throws(() => journal.getOrCreate(request()), error => {
    assert.equal(error.code, 'PREFORM_REQUEST_JOURNAL_UNAVAILABLE');
    assert.match(error.message, /PREFORM_WORKER_REQUEST_DIR.*writable persistent directory/);
    return true;
  });
});

test('concurrent app processes with different queue snapshots reserve one pending preparation', async t => {
  const f = fixture(t);
  const modulePath = require.resolve('../preformWorkerRequests');
  const source = `
    const { createPreformWorkerRequests } = require(process.argv[1]);
    const journal = createPreformWorkerRequests({ env: { PREFORM_WORKER_REQUEST_DIR: process.argv[2] } });
    process.send('ready');
    process.on('message', () => {
      try {
        const receipt = journal.getOrCreate(JSON.parse(process.argv[3]));
        journal.close(); process.send(receipt); process.disconnect();
      } catch { journal.close(); process.exit(1); }
    });
  `;
  const children = [];
  const ready = [], results = [];
  for (let index = 0; index < 5; index++) {
    const input = request();
    input.payload.items[0].quantity = index + 1;
    const child = spawn(process.execPath, ['-e', source, modulePath, f.directory, JSON.stringify(input)],
      { stdio: ['ignore', 'ignore', 'pipe', 'ipc'] });
    children.push(child);
    let readyResolve, resultResolve, resultReject;
    ready.push(new Promise(resolve => { readyResolve = resolve; }));
    results.push(new Promise((resolve, reject) => { resultResolve = resolve; resultReject = reject; }));
    child.on('message', message => { if (message === 'ready') readyResolve(); else resultResolve(message); });
    child.on('error', resultReject);
    child.on('exit', code => { if (code) resultReject(new Error(`Concurrent journal process exited ${code}`)); });
  }
  t.after(() => { for (const child of children) child.kill(); });
  await Promise.all(ready);
  for (const child of children) child.send('start');
  const receipts = await Promise.all(results);
  assert.equal(new Set(receipts.map(value => value.jobId)).size, 1);
  assert.equal(new Set(receipts.map(value => value.key)).size, 1);
  assert.equal(receipts.filter(value => value.resumed === false).length, 1);
  assert.equal(receipts.filter(value => value.inputChanged === true).length, 4);
  const resumed = f.create().getOrCreate(request());
  assert.equal(resumed.jobId, receipts[0].jobId);
  assert.equal(resumed.resumed, true);
});
