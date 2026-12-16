'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const test = require('node:test');
const { createPrinterController } = require('../controller');

const production = { printerId: 'X1C-SERIAL', appId: 'production', label: 'Production', commandId: 'command-production', runId: 'run-production' };
const development = { printerId: 'X1C-SERIAL', appId: 'development', label: 'Local test', commandId: 'command-development', runId: 'run-development' };
function fixture(t) {
  const directory = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'fdm-controller-test-'));
  fs.chmodSync(directory, 0o700); t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  let clock = Date.parse('2026-12-16T12:00:00.000Z');
  const options = { directory, now: () => new Date(clock) };
  const controller = createPrinterController(options);
  const hash = crypto.createHash('sha256').update(production.printerId).digest('hex');
  return { directory, options, controller, file: path.join(directory, `${hash}.json`), lock: path.join(directory, `${hash}.lock`),
    advance: value => { clock += value; },
    physical: (extra = {}) => ({ state: 'idle', observedAt: new Date(clock).toISOString(), ...extra }),
    cleared: (extra = {}) => ({ id: production.runId, state: 'cleared', clearedAt: new Date(clock).toISOString(), ...extra }) };
}

test('an unowned physical printer is available and different physical printers can be controlled independently', t => {
  const f = fixture(t);
  assert.deepEqual(f.controller.get(production), { controllerOwner: null, controllerAvailable: true });
  assert.equal(f.controller.getOwnership(production), null);
  f.controller.acquire(production);
  const second = f.controller.acquire({ ...development, printerId: 'ANOTHER-SERIAL' });
  assert.equal(second.acquired, true);
  assert.deepEqual(f.controller.get(development), { controllerOwner: 'Production', controllerAvailable: false });
});

test('exact same preparing request is idempotent, while another app or another run cannot steal it', t => {
  const f = fixture(t), lease = f.controller.acquire(production);
  const repeated = f.controller.acquire({ ...production, printerId: 'x1c-serial' });
  assert.equal(repeated.leaseId, lease.leaseId);
  assert.equal(repeated.replayed, true);
  assert.deepEqual(f.controller.get(production), { controllerOwner: 'Production', controllerAvailable: true });
  assert.throws(() => f.controller.acquire(development), { code: 'FDM_CONTROLLER_OWNED' });
  assert.throws(() => f.controller.acquire({ ...production, commandId: 'next-command', runId: 'next-run' }), { code: 'FDM_CONTROLLER_OWNED' });
  assert.equal(f.controller.getOwnership(production).runId, production.runId);
});

test('start intent is durable across controller restarts and prohibits every repeated start or preparation release', t => {
  const f = fixture(t), lease = f.controller.acquire(production);
  f.advance(1);
  const marked = f.controller.markStartIntent(lease);
  assert.equal(marked.phase, 'start_intent');
  assert.equal(marked.updatedAt, '2026-12-16T12:00:00.001Z');
  assert.equal(marked.startIntentAt, marked.updatedAt);
  const restarted = createPrinterController(f.options);
  assert.equal(restarted.getOwnership(production).leaseId, lease.leaseId);
  assert.equal(restarted.getOwnership(production).phase, 'start_intent');
  assert.throws(() => restarted.acquire(production), { code: 'FDM_CONTROLLER_START_RECORDED' });
  assert.throws(() => restarted.markStartIntent(lease), { code: 'FDM_CONTROLLER_START_RECORDED' });
  assert.throws(() => restarted.releaseBeforeStart(lease), { code: 'FDM_CONTROLLER_START_RECORDED' });
  assert.throws(() => restarted.acquire(development), { code: 'FDM_CONTROLLER_OWNED' });
});

test('file-transfer intent and uploaded handoff survive restart without allowing another upload, start or app takeover', t => {
  const f = fixture(t), lease = f.controller.acquire(production);
  const intent = f.controller.markUploadIntent(lease);
  assert.equal(intent.phase, 'upload_intent'); assert.ok(intent.uploadIntentAt);
  let restarted = createPrinterController(f.options);
  assert.equal(restarted.getOwnership(production).phase, 'upload_intent');
  assert.throws(() => restarted.releaseBeforeStart(lease), { code: 'FDM_CONTROLLER_START_RECORDED' });
  assert.throws(() => restarted.markStartIntent(lease), { code: 'FDM_CONTROLLER_START_RECORDED' });
  const uploaded = restarted.markUploaded(lease);
  assert.equal(uploaded.phase, 'uploaded'); assert.ok(uploaded.uploadedAt);
  restarted = createPrinterController(f.options);
  assert.equal(restarted.getOwnership(production).phase, 'uploaded');
  assert.equal(restarted.markUploaded(lease).uploadedAt, uploaded.uploadedAt);
  assert.throws(() => restarted.acquire(production), { code: 'FDM_CONTROLLER_START_RECORDED' });
  assert.throws(() => restarted.acquire(development), { code: 'FDM_CONTROLLER_OWNED' });
});

test('an uploaded file stays reserved until its own explicit cleared proof and fresh stopped printer state', async t => {
  const f = fixture(t), lease = f.controller.acquire(production);
  f.controller.markUploadIntent(lease); f.controller.markUploaded(lease);
  for (const state of ['awaiting_start', 'running', 'paused', 'finished', 'failed', 'unknown']) {
    assert.equal((await f.controller.reconcile({ ...lease, cloudRun: f.cleared({ state }), physicalStatus: f.physical() })).released, false);
  }
  assert.equal((await f.controller.reconcile({ ...lease, cloudRun: f.cleared(), physicalStatus: f.physical({ state: 'printing' }) })).released, false);
  assert.equal((await f.controller.reconcile({ ...lease, cloudRun: f.cleared(), physicalStatus: f.physical() })).released, true);
  assert.equal(f.controller.acquire(development).acquired, true);
});

test('an explicitly requested start can promote its own uploaded lease exactly once', t => {
  const f = fixture(t), lease = f.controller.acquire(production);
  f.controller.markUploadIntent(lease); f.controller.markUploaded(lease);
  assert.throws(() => f.controller.markStartIntent({ ...lease, appId: 'other' }), { code: 'FDM_CONTROLLER_NOT_OWNER' });
  assert.equal(f.controller.markStartIntent(lease).phase, 'start_intent');
  assert.equal(createPrinterController(f.options).getOwnership(production).phase, 'start_intent');
  assert.throws(() => f.controller.markStartIntent(lease), { code: 'FDM_CONTROLLER_START_RECORDED' });
  assert.throws(() => f.controller.markUploaded(lease), { code: 'FDM_CONTROLLER_INVALID' });
});

test('a preparation failure can release only its exact lease and permits the other app to acquire afterwards', t => {
  const f = fixture(t), lease = f.controller.acquire(production);
  assert.throws(() => f.controller.releaseBeforeStart({ ...lease, appId: development.appId }), { code: 'FDM_CONTROLLER_NOT_OWNER' });
  assert.throws(() => f.controller.markStartIntent({ ...lease, leaseId: crypto.randomUUID() }), { code: 'FDM_CONTROLLER_NOT_OWNER' });
  assert.equal(f.controller.releaseBeforeStart(lease).released, true);
  assert.equal(f.controller.releaseBeforeStart(lease).released, false);
  assert.equal(f.controller.acquire(development).acquired, true);
});

test('a late failure from an old lease cannot release a replacement for the same command', t => {
  const f = fixture(t), old = f.controller.acquire(production);
  f.controller.releaseBeforeStart(old);
  const replacement = f.controller.acquire(production);
  assert.notEqual(replacement.leaseId, old.leaseId);
  assert.throws(() => f.controller.releaseBeforeStart(old), { code: 'FDM_CONTROLLER_NOT_OWNER' });
  assert.equal(f.controller.getOwnership(production).leaseId, replacement.leaseId);
});

test('run completion, failure, missing cloud data or another run are insufficient to release start intent', async t => {
  const f = fixture(t), lease = f.controller.acquire(production); f.controller.markStartIntent(lease);
  for (const state of ['queued', 'claimed', 'sent', 'running', 'paused', 'finished', 'failed', 'unknown']) {
    assert.equal((await f.controller.reconcile({ ...lease, cloudRun: f.cleared({ state }), physicalStatus: f.physical() })).released, false);
  }
  for (const cloudRun of [null, {}, f.cleared({ id: 'another-run' }), f.cleared({ clearedAt: null }), f.cleared({ clearedAt: 'invalid' })]) {
    assert.equal((await f.controller.reconcile({ ...lease, cloudRun, physicalStatus: f.physical() })).released, false);
  }
  assert.equal(f.controller.getOwnership(production).phase, 'start_intent');
});

test('cleared cloud state cannot release a printer that is active, offline, stale or reports a future timestamp', async t => {
  const f = fixture(t), lease = f.controller.acquire(production); f.controller.markStartIntent(lease);
  for (const state of ['printing', 'paused', 'offline', 'unknown', null]) {
    assert.equal((await f.controller.reconcile({ ...lease, cloudRun: f.cleared(), physicalStatus: f.physical({ state }) })).released, false);
  }
  for (const observedAt of ['invalid', '2026-12-16T11:59:49.999Z', '2026-12-16T12:00:00.001Z']) {
    assert.equal((await f.controller.reconcile({ ...lease, cloudRun: f.cleared(), physicalStatus: f.physical({ observedAt }) })).released, false);
  }
  assert.equal((await f.controller.reconcile({ ...lease, cloudRun: f.cleared(), physicalStatus: null })).released, false);
  assert.equal(f.controller.getOwnership(production).runId, production.runId);
});

test('only exact cleared ownership plus fresh non-printing physical status releases the shared printer', async t => {
  for (const state of ['idle', 'finished', 'failed']) {
    const f = fixture(t), lease = f.controller.acquire(production); f.controller.markStartIntent(lease);
    const result = await f.controller.reconcile({ ...lease, cloudRun: f.cleared(), physicalStatus: f.physical({ state }) });
    assert.equal(result.released, true);
    assert.equal(f.controller.getOwnership(production), null);
    assert.equal(f.controller.acquire(development).acquired, true);
    await assert.rejects(f.controller.reconcile({ ...lease, cloudRun: f.cleared(), physicalStatus: f.physical() }), { code: 'FDM_CONTROLLER_NOT_OWNER' });
  }
});

test('unrelated manual printer telemetry never creates controller ownership', async t => {
  const f = fixture(t);
  const result = await f.controller.reconcile({ ...production, leaseId: crypto.randomUUID(),
    cloudRun: null, physicalStatus: f.physical({ state: 'printing', jobKey: 'manual-usb-file' }) });
  assert.equal(result.released, false);
  assert.equal(f.controller.getOwnership(production), null);
  assert.deepEqual(fs.readdirSync(f.directory), []);
});

test('ownership files and their directory are private and survive re-opening without expiry', t => {
  const f = fixture(t), lease = f.controller.acquire(production);
  assert.equal(fs.statSync(f.directory).mode & 0o777, 0o700);
  assert.equal(fs.statSync(f.file).mode & 0o777, 0o600);
  f.advance(365 * 24 * 60 * 60 * 1000);
  const restarted = createPrinterController(f.options);
  assert.equal(restarted.getOwnership(production).leaseId, lease.leaseId);
  assert.throws(() => restarted.acquire(development), { code: 'FDM_CONTROLLER_OWNED' });
});

test('malformed ownership records fail closed without being overwritten or removed', t => {
  for (const contents of ['{broken', 'null', '{}', JSON.stringify({ version: 1, printerId: 'ANOTHER-SERIAL' })]) {
    const f = fixture(t); fs.writeFileSync(f.file, contents, { mode: 0o600 });
    assert.throws(() => f.controller.get(production), { code: 'FDM_CONTROLLER_UNAVAILABLE' });
    assert.throws(() => f.controller.acquire(production), { code: 'FDM_CONTROLLER_UNAVAILABLE' });
    assert.equal(fs.readFileSync(f.file, 'utf8'), contents);
    assert.deepEqual(fs.readdirSync(f.directory), [path.basename(f.file)]);
  }
});

test('unsafe ownership permissions, symlinks and hard links cannot redirect controller writes', t => {
  const f = fixture(t); f.controller.acquire(production);
  fs.chmodSync(f.file, 0o644);
  assert.throws(() => f.controller.getOwnership(production), { code: 'FDM_CONTROLLER_UNAVAILABLE' });
  fs.chmodSync(f.file, 0o600);
  const original = fs.readFileSync(f.file, 'utf8'), saved = path.join(f.directory, 'saved.json');
  fs.renameSync(f.file, saved); fs.symlinkSync(saved, f.file);
  assert.throws(() => f.controller.acquire(development), { code: 'FDM_CONTROLLER_UNAVAILABLE' });
  assert.equal(fs.readFileSync(saved, 'utf8'), original);
  fs.unlinkSync(f.file); fs.linkSync(saved, f.file);
  assert.throws(() => f.controller.getOwnership(production), { code: 'FDM_CONTROLLER_UNAVAILABLE' });
  assert.equal(fs.readFileSync(saved, 'utf8'), original);
});

test('shared state cannot use a public directory or a symlink in its path', t => {
  const f = fixture(t);
  fs.chmodSync(f.directory, 0o755);
  assert.throws(() => createPrinterController(f.options), { code: 'FDM_CONTROLLER_UNAVAILABLE' });
  fs.chmodSync(f.directory, 0o700);
  const linked = path.join(f.directory, 'linked'); fs.symlinkSync(f.directory, linked);
  assert.throws(() => createPrinterController({ directory: path.join(linked, 'controllers') }), { code: 'FDM_CONTROLLER_UNAVAILABLE' });
});

test('a leftover operation lock fails closed after restart and is never expired or removed automatically', t => {
  const f = fixture(t); f.controller.acquire(production); fs.mkdirSync(f.lock, { mode: 0o700 });
  f.advance(365 * 24 * 60 * 60 * 1000);
  const restarted = createPrinterController(f.options);
  assert.throws(() => restarted.get(production), { code: 'FDM_CONTROLLER_BUSY' });
  assert.throws(() => restarted.acquire(development), { code: 'FDM_CONTROLLER_BUSY' });
  assert.equal(fs.existsSync(f.lock), true);
  assert.equal(JSON.parse(fs.readFileSync(f.file, 'utf8')).appId, production.appId);
});

test('two processes racing to claim the same physical printer have exactly one winner', async t => {
  const f = fixture(t), modulePath = path.resolve(__dirname, '../controller.js');
  const script = `const {createPrinterController}=require(${JSON.stringify(modulePath)});
    const controller=createPrinterController({directory:process.argv[1]});
    try { const lease=controller.acquire({printerId:'X1C-SERIAL',appId:process.argv[2],label:process.argv[2],commandId:'command',runId:'run'});
      console.log(JSON.stringify({won:true,appId:lease.appId})); }
    catch(error) { console.log(JSON.stringify({won:false,code:error.code})); }`;
  const results = await Promise.all(['production', 'development'].map(appId =>
    promisify(execFile)(process.execPath, ['-e', script, f.directory, appId], { timeout: 10000, maxBuffer: 4096 })));
  const outcomes = results.map(result => JSON.parse(result.stdout));
  assert.equal(outcomes.filter(result => result.won).length, 1);
  assert.ok(['FDM_CONTROLLER_OWNED', 'FDM_CONTROLLER_BUSY'].includes(outcomes.find(result => !result.won).code));
  assert.equal(f.controller.getOwnership(production).appId, outcomes.find(result => result.won).appId);
});

test('identities and missing lease handles are rejected before mutating ownership', t => {
  const f = fixture(t);
  assert.throws(() => f.controller.acquire({ ...production, label: 'bad\nlabel' }), { code: 'FDM_CONTROLLER_INVALID' });
  assert.throws(() => f.controller.markStartIntent(production), { code: 'FDM_CONTROLLER_INVALID' });
  assert.throws(() => f.controller.releaseBeforeStart(production), { code: 'FDM_CONTROLLER_INVALID' });
  assert.equal(f.controller.getOwnership(production), null);
});
