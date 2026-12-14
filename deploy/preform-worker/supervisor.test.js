const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');
const { supervise } = require('./supervisor');

async function fixture(t, { preformExits = false, workerExits = false, neverReady = false } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'preform-supervisor-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const port = await new Promise((resolve) => {
    const server = net.createServer();
    server.listen(0, '127.0.0.1', () => { const value = server.address().port; server.close(() => resolve(value)); });
  });
  const preform = path.join(dir, 'preform.js');
  const worker = path.join(dir, 'worker.js');
  const ready = path.join(dir, 'worker-started');
  const stopped = path.join(dir, 'preform-stopped');
  const workerStopped = path.join(dir, 'worker-stopped');
  fs.writeFileSync(preform, `
    const fs = require('fs');
    const http = require('http');
    process.on('SIGTERM', () => { fs.writeFileSync(${JSON.stringify(stopped)}, 'stopped'); process.exit(0); });
    ${neverReady ? 'setInterval(() => {}, 1000);' : `
    http.createServer((req,res) => { res.writeHead(200); res.end('{}'); }).listen(${port}, '127.0.0.1');
    ${preformExits ? 'setTimeout(() => process.exit(9), 1000);' : ''}`}
  `);
  fs.writeFileSync(worker, `
    const fs = require('fs');
    fs.writeFileSync(${JSON.stringify(ready)}, 'started');
    process.on('SIGTERM', () => { fs.writeFileSync(${JSON.stringify(workerStopped)}, 'stopped'); process.exit(0); });
    ${workerExits ? 'setTimeout(() => process.exit(7), 100);' : 'setInterval(() => {}, 1000);'}
  `);
  const run = () => supervise({
    env: { ...process.env, PREFORM_SERVER_PORT: String(port), PORT: '10000', PREFORM_WORKER_DATA_DIR: dir },
    preformCommand: [process.execPath, preform], workerCommand: [process.execPath, worker],
    startupTimeoutMs: neverReady ? 1000 : 5000, shutdownTimeoutMs: 1000,
  });
  return { run, ready, stopped, workerStopped };
}

test('worker startup waits for PreForm readiness and a worker failure stops PreForm', async (t) => {
  const f = await fixture(t, { workerExits: true });
  assert.equal(await f.run(), 1);
  assert.equal(fs.existsSync(f.ready), true);
  assert.equal(fs.existsSync(f.stopped), true);
});

test('PreForm failure stops the worker instead of leaving a partially working container', async (t) => {
  const f = await fixture(t, { preformExits: true });
  assert.equal(await f.run(), 1);
  assert.equal(fs.existsSync(f.ready), true);
  assert.equal(fs.existsSync(f.workerStopped), true);
});

test('a PreForm startup timeout prevents worker startup and cleans up the child', async (t) => {
  const f = await fixture(t, { neverReady: true });
  assert.equal(await f.run(), 1);
  assert.equal(fs.existsSync(f.ready), false);
  assert.equal(fs.existsSync(f.stopped), true);
});

test('a Render termination signal shuts down both processes cleanly', async (t) => {
  const f = await fixture(t);
  const result = f.run();
  const deadline = Date.now() + 5000;
  while (!fs.existsSync(f.ready) && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(fs.existsSync(f.ready), true);
  process.emit('SIGTERM');
  assert.equal(await result, 0);
  assert.equal(fs.existsSync(f.stopped), true);
  assert.equal(fs.existsSync(f.workerStopped), true);
});
