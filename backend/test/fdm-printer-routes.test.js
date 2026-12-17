const assert = require('node:assert/strict');
const test = require('node:test');
const { EventEmitter } = require('node:events');
const { Readable, Writable } = require('node:stream');
const http = require('node:http');
const express = require('express');
const Database = require('better-sqlite3');
const { createFdmDispatchStore } = require('../fdmDispatchStore');
const { createFdmPrinterRouter, driveFileId } = require('../fdmPrinterRoutes');
const { buildPrintCatalogFromSheet } = require('../printQueueService');
const { normalizeSku } = require('../pickListService');

const shop = 'fdm-route-a.myshopify.com', otherShop = 'fdm-route-b.myshopify.com';
const clone = value => JSON.parse(JSON.stringify(value));
const fileId = 'fdm-route-fixture-file-123';
const recipe = extra => ({ id: 'recipe-a', sku: 'TEST-A', title: 'Test prepared plate',
  sourceFileUrl: `https://drive.google.com/file/d/${fileId}/view`, sourceFileName: 'fixture.3mf',
  quantityPerPlate: 2, compatibleModels: ['X1C'], nozzleMm: .4, material: 'PLA Basic',
  processProfile: 'fixture-process', filamentProfile: 'fixture-filament', plateIndex: 1, enabled: true, ...extra });

function fixture(t, { lookahead = null, refreshQueue, inspectRecipe, validateRecipeTarget, findPreparedFiles, resolveDriveFileMetadata } = {}) {
  const db = new Database(':memory:'); t.after(() => db.close());
  db.exec(`CREATE TABLE print_queue_items (
    id INTEGER PRIMARY KEY AUTOINCREMENT,shop TEXT,queueKey TEXT DEFAULT 'fdm',sourceType TEXT DEFAULT 'catalog',
    sku TEXT,rootSku TEXT,parentSku TEXT,title TEXT,typeRaw TEXT DEFAULT 'FDM',location TEXT,quantity INTEGER,
    stageKey TEXT DEFAULT 'needs_printed',childItemsJson TEXT DEFAULT '[]',customFileName TEXT,customFileUrl TEXT,
    notes TEXT,createdBy TEXT,createdAt TEXT,updatedAt TEXT,completedAt TEXT,putAwayAt TEXT,removedAt TEXT,isRework INTEGER DEFAULT 0
  )`);
  let sequence = 0, clock = Date.parse('2026-12-15T12:00:00Z');
  const store = createFdmDispatchStore(db, { now: () => new Date(clock), createId: () => `fixture-${++sequence}` });
  const opened = [], metadataReads = [], authChecks = [], state = { openError: null, authError: null, metadataError: null,
    metadata: { name: 'fixture.3mf', mimeType: 'model/3mf', trashed: false, capabilities: { canDownload: true } } };
  const router = createFdmPrinterRouter({ store, lookahead, refreshQueue, inspectRecipe, validateRecipeTarget, findPreparedFiles,
    resolveDriveFileMetadata: resolveDriveFileMetadata === undefined ? (async args => {
      metadataReads.push(args);
      if (state.metadataError) throw state.metadataError;
      return { id: args.fileId, ...state.metadata };
    }) : resolveDriveFileMetadata,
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
  return { db, store, router, call, state, opened, metadataReads, authChecks, bridge, printer, report, card, setup };
}

const inspectedFile = () => ({ sourceSha256: 'a'.repeat(64), filamentCount: 1,
  filamentDefinitions: [{ filamentIndex: 1, material: 'PLA', colourHex: '#161616', used: true }] });

function automaticStatus(f, extra = {}) {
  return f.report('printer-a', 'idle', { dispatchEnabled: true, uploadEnabled: true,
    filamentFeeds: [{ amsId: 0, slotId: 3, material: 'PLA', colourHex: '#000000', verified: true,
      observedAt: '2026-12-15T12:00:00.001Z' }], ...extra });
}

const failureRequest = extra => ({ runId: 'failed-run', expectedCycle: 'failed-cycle',
  idempotencyKey: 'failure-once', goodQuantity: 0, action: 'requeue', bedClear: true, ...extra });

test('failure recovery is an authenticated same-origin employee action with trusted printer and operator identity', async t => {
  const events = [];
  const f = fixture(t, { refreshQueue: async args => { events.push({ kind: 'refresh', ...args }); } });
  f.store.getFdmFailureReceipt = args => { events.push({ kind: 'receipt', ...args }); return null; };
  f.store.reportFdmRunFailure = args => { events.push({ kind: 'recover', ...args }); return { action: args.action,
    failedRun: { id: args.runId }, run: null, command: null, message: 'Missing parts returned to the queue.' }; };
  const route = '/api/fdm/printers/:id/failure', params = { id: 'printer-a' };
  const body = failureRequest({ shop: otherShop, userId: 'Forged', printerId: 'foreign-printer',
    reason: 'Failed bed adhesion', allowSurplus: false });
  assert.equal((await f.call('POST', route, { params, body, auth: null })).status, 401);
  assert.equal((await f.call('POST', route, { params, body, auth: { shop } })).status, 401);
  assert.equal((await f.call('POST', route, { params, body, headers: { origin: 'https://foreign.fixture' } })).status, 403);
  assert.deepEqual(events, []);
  const result = await f.call('POST', route, { params, body });
  assert.equal(result.status, 200); assert.equal(result.data.success, true);
  assert.equal(result.headers['cache-control'], 'no-store');
  const trusted = { shop, userId: 'Operator A', printerId: 'printer-a', ...failureRequest(),
    reason: 'Failed bed adhesion', allowSurplus: false };
  assert.deepEqual(events, [{ kind: 'receipt', ...trusted }, { kind: 'refresh', shop, userId: 'Operator A', force: true },
    { kind: 'recover', ...trusted }]);
  assert.equal(f.db.prepare('SELECT COUNT(*) AS n FROM fdm_commands').get().n, 0);
});

test('a failure receipt replays before queue refresh or printer mutation and receives the complete original outcome', async t => {
  const receipts = []; let mutations = 0, refreshes = 0;
  const f = fixture(t, { refreshQueue: async () => { refreshes++; throw new Error('Queue connection unavailable'); } });
  const original = { requestId: 'accepted-failure', action: 'retry', replayed: true,
    failedRun: { id: 'failed-run' }, run: { id: 'new-retry-run' }, command: { id: 'new-retry-command' },
    printer: { id: 'printer-a' }, message: 'Retry already queued.' };
  f.store.getFdmFailureReceipt = args => { receipts.push(args); return original; };
  f.store.reportFdmRunFailure = () => { mutations++; throw new Error('Must not create a second retry'); };
  const body = failureRequest({ action: 'retry', goodQuantity: 1, reason: 'One good part', allowSurplus: true });
  const result = await f.call('POST', '/api/fdm/printers/:id/failure', { params: { id: 'printer-a' }, body });
  assert.equal(result.status, 200); assert.equal(result.headers['cache-control'], 'no-store');
  assert.deepEqual(result.data, { success: true, ...original });
  assert.deepEqual(receipts, [{ shop, userId: 'Operator A', printerId: 'printer-a', ...body }]);
  assert.equal(refreshes, 0); assert.equal(mutations, 0);
});

test('failure recovery rejects malformed outcomes before reading receipts or refreshing demand', async t => {
  let receipts = 0, refreshes = 0, mutations = 0;
  const f = fixture(t, { refreshQueue: async () => { refreshes++; } });
  f.store.getFdmFailureReceipt = () => { receipts++; return null; };
  f.store.reportFdmRunFailure = () => { mutations++; return {}; };
  for (const changes of [{ action: 'clear' }, { action: true }, { goodQuantity: '0' }, { goodQuantity: -1 },
    { goodQuantity: 1.5 }, { goodQuantity: Number.MAX_SAFE_INTEGER + 1 }, { goodQuantity: null },
    { runId: '' }, { runId: '../another' }, { expectedCycle: 25 }, { idempotencyKey: null },
    { bedClear: false }, { bedClear: 'true' }, { reason: {} }, { reason: 'x'.repeat(1001) }, { allowSurplus: 'true' }]) {
    const response = await f.call('POST', '/api/fdm/printers/:id/failure', { params: { id: 'printer-a' }, body: failureRequest(changes) });
    assert.equal(response.status, 400, JSON.stringify(changes)); assert.equal(response.data.success, false);
  }
  assert.equal(receipts, 0); assert.equal(refreshes, 0); assert.equal(mutations, 0);
});

test('failure recovery waits for forced demand refresh and leaves its outcome untouched when refresh fails', async t => {
  const events = []; let started, finish;
  const began = new Promise(resolve => { started = resolve; });
  const f = fixture(t, { refreshQueue: async args => {
    events.push({ kind: 'refresh', ...args }); started(); await new Promise(resolve => { finish = resolve; });
  } });
  f.store.getFdmFailureReceipt = () => null;
  f.store.reportFdmRunFailure = args => { events.push({ kind: 'recover', ...args }); return { action: args.action }; };
  const pending = f.call('POST', '/api/fdm/printers/:id/failure', { params: { id: 'printer-a' }, body: failureRequest({ action: 'retry' }) });
  await began;
  assert.deepEqual(events, [{ kind: 'refresh', shop, userId: 'Operator A', force: true }]);
  finish(); const response = await pending;
  assert.equal(response.status, 200); assert.equal(events[1].kind, 'recover');
  const failed = fixture(t, { refreshQueue: async () => { throw new Error('Private upstream error'); } });
  failed.store.getFdmFailureReceipt = () => null;
  failed.store.reportFdmRunFailure = () => { throw new Error('A stale retry must never be created'); };
  const rejected = await failed.call('POST', '/api/fdm/printers/:id/failure', { params: { id: 'printer-a' }, body: failureRequest() });
  assert.equal(rejected.status, 500); assert.equal(rejected.data.error, 'The FDM operation could not be completed.');
  assert.doesNotMatch(JSON.stringify(rejected.data), /Private upstream|stale retry/);
});

test('failure receipt conflicts and unavailable printers retain the store error without creating a fallback retry', async t => {
  let refreshes = 0, mutations = 0;
  const f = fixture(t, { refreshQueue: async () => { refreshes++; } });
  f.store.getFdmFailureReceipt = () => { throw Object.assign(new Error('This failure request belongs to another run.'),
    { status: 409, code: 'FDM_FAILURE_STALE' }); };
  f.store.reportFdmRunFailure = () => { mutations++; return {}; };
  const route = '/api/fdm/printers/:id/failure', params = { id: 'printer-a' }, body = failureRequest();
  const conflict = await f.call('POST', route, { params, body });
  assert.equal(conflict.status, 409); assert.equal(conflict.data.code, 'FDM_FAILURE_STALE');
  assert.equal(refreshes, 0); assert.equal(mutations, 0);
  f.store.getFdmFailureReceipt = () => null;
  f.store.reportFdmRunFailure = () => { mutations++; throw Object.assign(new Error('Stop the print on the printer first.'),
    { status: 409, code: 'FDM_PRINTER_UNAVAILABLE' }); };
  const busy = await f.call('POST', route, { params, body });
  assert.equal(busy.status, 409); assert.equal(busy.data.code, 'FDM_PRINTER_UNAVAILABLE');
  assert.equal(refreshes, 1); assert.equal(mutations, 1);
  assert.equal(f.db.prepare('SELECT COUNT(*) AS n FROM fdm_commands').get().n, 0);
});

test('compact Send and Print auto-inspects its sole file and freezes reported routing without checkbox fields', async t => {
  let inspections = 0, refreshes = 0;
  const f = fixture(t, { refreshQueue: async () => { refreshes++; }, inspectRecipe: async () => { inspections++; return inspectedFile(); } });
  f.bridge(); f.printer(); f.card(); f.store.saveFdmRecipe({ shop, ...recipe() }); automaticStatus(f);
  const preview = f.store.getFdmNextJobReview({ shop, printerId: 'printer-a' });
  assert.equal(preview.startNext.filamentOptions[0].requiresInspection, true);
  const body = { startAutomatically: true, expectedCycle: preview.cycleId, expectedFingerprint: preview.startNext.fingerprint,
    idempotencyKey: 'send-print-once', shop: otherShop, userId: 'Forged' };
  const route = '/api/fdm/printers/:id/send-next', params = { id: 'printer-a' };
  const result = await f.call('POST', route, { params, body });
  assert.equal(result.status, 200); assert.equal(result.data.dispatchMode, 'lan_start');
  assert.equal(result.data.run.createdBy, 'Operator A'); assert.equal(result.data.run.recipe.routingSource, 'reported');
  assert.deepEqual(result.data.run.recipe.filamentSlots, [{ amsId: 0, slotId: 3 }]);
  assert.equal(result.data.run.recipe.filamentSlotVerified, undefined);
  assert.equal(inspections, 1); assert.equal(refreshes, 1);
  automaticStatus(f, { dispatchEnabled: false });
  const replay = await f.call('POST', route, { params, body });
  assert.equal(replay.status, 200); assert.equal(replay.data.replayed, true);
  assert.equal(refreshes, 1); assert.equal(inspections, 1);
  assert.equal(f.db.prepare('SELECT count(*) AS n FROM fdm_commands').get().n, 1);
});

test('starting an uploaded file is an authenticated same-origin action that reuses the exact existing job', async t => {
  let refreshes = 0;
  const f = fixture(t, { refreshQueue: async () => { refreshes++; } });
  const bridge = f.bridge(); f.printer(); const id = f.card();
  const prepared = f.store.saveFdmRecipe({ shop, ...recipe() });
  f.store.saveFdmRecipeInspection({ shop, recipeId: prepared.id, recipeRevision: prepared.revision,
    sourceFileUrl: prepared.sourceFileUrl, plateIndex: prepared.plateIndex, ...inspectedFile() });
  f.report('printer-a', 'idle', { uploadEnabled: true, dispatchEnabled: false });
  const first = f.store.getFdmNextJobReview({ shop, printerId: 'printer-a' });
  f.store.requestFdmSendNext({ shop, printerId: 'printer-a', expectedCycle: first.cycleId, idempotencyKey: 'upload-first' });
  const command = f.store.claimFdmCommand({ shop, bridgeId: bridge.bridge.id, workerId: 'upload-worker' });
  f.store.markFdmCommand({ shop, id: command.id, workerId: 'upload-worker', status: 'uploaded', jobKey: command.runId,
    fileName: `airtac-TEST-A--${command.runId}.gcode.3mf` });
  automaticStatus(f);
  const preview = f.store.getFdmNextJobReview({ shop, printerId: 'printer-a' });
  const body = { expectedCycle: preview.cycleId, expectedFingerprint: preview.startUploaded.fingerprint,
    runId: command.runId, idempotencyKey: 'start-existing-once', userId: 'Forged' };
  const route = '/api/fdm/printers/:id/start-uploaded', params = { id: 'printer-a' };
  assert.equal((await f.call('POST', route, { params, body, auth: { shop } })).status, 401);
  assert.equal((await f.call('POST', route, { params, body, headers: { origin: 'https://other.fixture' } })).status, 403);
  assert.equal((await f.call('POST', route, { params, body, auth: { shop: otherShop, userId: 'Other' } })).status, 404);
  const result = await f.call('POST', route, { params, body });
  assert.equal(result.status, 200); assert.equal(result.data.command.id, command.id); assert.equal(result.data.run.id, command.runId);
  assert.equal(result.data.command.startUploaded, true); assert.equal(result.data.run.recipe.startRequestedBy, 'Operator A');
  assert.equal(f.store.getFdmProgress({ shop, id }).reserved, 2); assert.equal(f.store.getFdmProgress({ shop, id }).good, 0);
  const beforeReplay = refreshes;
  automaticStatus(f, { dispatchEnabled: false });
  const replay = await f.call('POST', route, { params, body });
  assert.equal(replay.status, 200); assert.equal(replay.data.replayed, true); assert.equal(refreshes, beforeReplay);
  assert.equal(f.db.prepare('SELECT count(*) AS n FROM fdm_runs').get().n, 1);
  assert.equal(f.db.prepare('SELECT count(*) AS n FROM fdm_commands').get().n, 1);
});

function failedPreparedPlate(f) {
  const connection = f.bridge(); f.printer(); const id = f.card(2);
  const prepared = f.store.saveFdmRecipe({ shop, ...recipe() });
  f.store.saveFdmRecipeInspection({ shop, recipeId: prepared.id, recipeRevision: prepared.revision,
    sourceFileUrl: prepared.sourceFileUrl, plateIndex: prepared.plateIndex, ...inspectedFile() });
  f.report('printer-a', 'idle', { uploadEnabled: true, dispatchEnabled: false });
  const preview = f.store.getFdmNextJobReview({ shop, printerId: 'printer-a' });
  f.store.requestFdmSendNext({ shop, printerId: 'printer-a', expectedCycle: preview.cycleId, idempotencyKey: 'first-upload' });
  const command = f.store.claimFdmCommand({ shop, bridgeId: connection.bridge.id, workerId: 'upload-worker' });
  f.store.markFdmCommand({ shop, id: command.id, workerId: 'upload-worker', status: 'uploaded', jobKey: command.runId,
    fileName: `airtac-TEST-A--${command.runId}.gcode.3mf` });
  f.report('printer-a', 'failed', { uploadEnabled: true, dispatchEnabled: false, jobKey: command.runId });
  f.store.saveFdmRecipe({ shop, ...recipe({ title: 'Revised prepared plate' }) });
  return { id, command, preview: f.store.getFdmNextJobReview({ shop, printerId: 'printer-a' }) };
}

test('Send Next inspects an exact shop-scoped recipe revealed only after clearing a failed plate and retries once', async t => {
  const reads = []; let f, failed;
  f = fixture(t, { inspectRecipe: async input => {
    reads.push(input);
    assert.equal(f.store.getFdmDashboard({ shop }).printers[0].activeRun.state, 'failed', 'clearance rolls back before the asynchronous inspection');
    assert.equal(f.store.getFdmProgress({ shop, id: failed.id }).reserved, 2);
    assert.equal(f.db.prepare('SELECT COUNT(*) AS n FROM fdm_clearance_requests').get().n, 1);
    return inspectedFile();
  } });
  failed = failedPreparedPlate(f);
  f.store.saveFdmRecipe({ shop: otherShop, ...recipe({ sourceFileUrl: 'https://drive.google.com/file/d/foreign-prepared-file/view' }) });
  assert.equal(failed.preview.target, null); assert.equal(failed.preview.sendNext.canSend, true);
  const body = { expectedCycle: failed.preview.cycleId, expectedFingerprint: failed.preview.sendNext.fingerprint,
    idempotencyKey: 'retry-failed-upload', goodQuantity: 0 };
  const params = { id: 'printer-a' }, route = '/api/fdm/printers/:id/send-next';
  const result = await f.call('POST', route, { params, body });
  assert.equal(result.status, 200); assert.equal(reads.length, 1);
  assert.equal(reads[0].recipe.id, 'recipe-a'); assert.equal(reads[0].recipe.revision, 2); assert.equal(reads[0].fileId, fileId);
  assert.equal(result.data.run.recipe.revision, 2); assert.equal(result.data.run.dispatchMode, 'printer_screen');
  assert.notEqual(result.data.run.id, failed.command.runId);
  assert.equal(f.store.getFdmProgress({ shop, id: failed.id }).good, 0);
  assert.equal(f.store.getFdmProgress({ shop, id: failed.id }).reserved, 2);
  assert.equal(f.db.prepare('SELECT COUNT(*) AS n FROM fdm_runs').get().n, 2);
  const replay = await f.call('POST', route, { params, body });
  assert.equal(replay.data.replayed, true); assert.equal(replay.data.run.id, result.data.run.id); assert.equal(reads.length, 1);
});

test('a hidden post-failure request changing during inspection rejects the retry and preserves the failed reservation', async t => {
  let f, failed;
  f = fixture(t, { inspectRecipe: async () => {
    f.db.prepare('UPDATE print_queue_items SET title=? WHERE id=?').run('Changed request context', failed.id);
    const unchangedPreClear = f.store.getFdmNextJobReview({ shop, printerId: 'printer-a' });
    assert.equal(unchangedPreClear.target, null);
    assert.equal(unchangedPreClear.sendNext.fingerprint, failed.preview.sendNext.fingerprint);
    return inspectedFile();
  } });
  failed = failedPreparedPlate(f);
  const result = await f.call('POST', '/api/fdm/printers/:id/send-next', { params: { id: 'printer-a' }, body: {
    expectedCycle: failed.preview.cycleId, expectedFingerprint: failed.preview.sendNext.fingerprint,
    idempotencyKey: 'stale-hidden-request', goodQuantity: 0 } });
  assert.equal(result.status, 409); assert.equal(result.data.code, 'FDM_SEND_STALE');
  assert.equal(f.store.getFdmDashboard({ shop }).printers[0].activeRun.state, 'failed');
  assert.equal(f.store.getFdmProgress({ shop, id: failed.id }).good, 0);
  assert.equal(f.store.getFdmProgress({ shop, id: failed.id }).reserved, 2);
  for (const table of ['fdm_runs', 'fdm_commands', 'fdm_clearance_requests']) {
    assert.equal(f.db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n, 1);
  }
});

test('Send Next auto-inspects its sole prepared file, queues upload only and replays before blocked-printer preflight', async t => {
  let reads = 0;
  const f = fixture(t, { inspectRecipe: async () => { reads++; return inspectedFile(); } });
  const bridge = f.bridge(); f.printer(); const id = f.card(); f.store.saveFdmRecipe({ shop, ...recipe() });
  f.report('printer-a', 'idle', { uploadEnabled: true, dispatchEnabled: false, material: undefined, nozzleMm: undefined });
  const preview = f.store.getFdmNextJobReview({ shop, printerId: 'printer-a' });
  assert.equal(preview.sendNext.canSend, true);
  const body = { expectedCycle: preview.cycleId, expectedFingerprint: preview.sendNext.fingerprint, idempotencyKey: 'send-file-only',
    shop: otherShop, userId: 'Forged' };
  const route = '/api/fdm/printers/:id/send-next', params = { id: 'printer-a' };
  assert.equal((await f.call('POST', route, { params, auth: { shop }, body })).status, 401);
  assert.equal((await f.call('POST', route, { params, headers: { origin: 'https://other.fixture' }, body })).status, 403);
  const result = await f.call('POST', route, { params, body });
  assert.equal(result.status, 200); assert.equal(reads, 1); assert.equal(result.data.dispatchMode, 'printer_screen');
  assert.equal(result.data.run.createdBy, 'Operator A'); assert.equal(result.data.run.recipe.sourceSha256, 'a'.repeat(64));
  assert.deepEqual(result.data.run.allocations.map(entry => [entry.queueItemId, entry.quantity]), [[id, 2]]);
  assert.equal(result.data.run.recipe.colourHex, undefined);
  const replay = await f.call('POST', route, { params, body });
  assert.equal(replay.status, 200); assert.equal(replay.data.replayed, true); assert.equal(replay.data.run.id, result.data.run.id);
  assert.equal(reads, 1); assert.equal(f.store.getFdmDashboard({ shop }).runs.length, 1);
  const command = f.store.claimFdmCommand({ shop, bridgeId: bridge.bridge.id, workerId: 'upload-worker' });
  const fileName = `airtac-TEST-A--${command.runId}.gcode.3mf`;
  const ack = await f.call('POST', '/api/fdm/bridge/commands/:id/result', { params: { id: command.id },
    headers: { authorization: `Bearer ${bridge.token}` }, body: { workerId: 'upload-worker', status: 'uploaded', jobKey: command.runId, fileName } });
  assert.equal(ack.status, 200); assert.equal(ack.data.command.status, 'uploaded'); assert.equal(ack.data.command.fileName, fileName);
  assert.equal(f.store.getFdmDashboard({ shop }).printers[0].activeRun.state, 'awaiting_start');
  assert.equal(f.store.getFdmProgress({ shop, id }).good, 0);
});

test('sending an oriented recipe rechecks Drive and freezes the matching sliced file before allocating work', async t => {
  const preparedFile = { sourceFileUrl: 'https://drive.google.com/file/d/matched-prepared-file-123/view',
    sourceFileName: 'TEST-A-X1C-x2.gcode.3mf', quantityPerPlate: 2, plateIndex: 1 };
  const searches = [], inspections = [];
  const findPreparedFiles = async input => { searches.push(input); return [preparedFile]; };
  const f = fixture(t, { findPreparedFiles, inspectRecipe: async input => {
    inspections.push(input);
    assert.equal(input.findPreparedFiles, findPreparedFiles);
    const [matched] = await input.findPreparedFiles({ sku: input.recipe.sku,
      model: input.recipe.compatibleModels[0], quantityPerPlate: input.recipe.quantityPerPlate });
    return { ...inspectedFile(), sourceSha256: 'b'.repeat(64), hasGcode: true, preparedFile: matched };
  } });
  const bridge = f.bridge(); f.printer(); f.card();
  const configured = f.store.saveFdmRecipe({ shop, ...recipe({ layoutMode: 'repeat_oriented' }) });
  f.store.saveFdmRecipeInspection({ shop, recipeId: configured.id, recipeRevision: configured.revision,
    sourceFileUrl: configured.sourceFileUrl, plateIndex: configured.plateIndex, hasGcode: false, ...inspectedFile() });
  f.report('printer-a', 'idle', { uploadEnabled: true, dispatchEnabled: false });
  const preview = f.store.getFdmNextJobReview({ shop, printerId: 'printer-a' });
  const result = await f.call('POST', '/api/fdm/printers/:id/send-next', { params: { id: 'printer-a' }, body: {
    expectedCycle: preview.cycleId, expectedFingerprint: preview.sendNext.fingerprint, idempotencyKey: 'prefer-ready-source',
    preparedFile: { sourceFileUrl: 'https://drive.google.com/file/d/forged-file-123/view' } } });
  assert.equal(result.status, 200);
  assert.equal(inspections.length, 1, 'an earlier unsliced inspection cannot hide a newly available sliced file');
  assert.deepEqual(searches, [{ sku: 'TEST-A', model: 'X1C', quantityPerPlate: 2 }]);
  assert.equal(result.data.run.recipe.sourceFileUrl, preparedFile.sourceFileUrl);
  assert.equal(result.data.run.recipe.sourceFileName, preparedFile.sourceFileName);
  assert.equal(result.data.run.recipe.sourceSha256, 'b'.repeat(64));
  assert.equal(result.data.run.recipe.layoutMode, 'saved_plate');
  assert.equal(result.data.run.recipe.quantityPerPlate, 2);
  assert.equal(f.store.getFdmDashboard({ shop }).recipes[0].sourceFileUrl, configured.sourceFileUrl,
    'the oriented master remains the recipe fallback');
  const command = f.store.claimFdmCommand({ shop, bridgeId: bridge.bridge.id, workerId: 'prepared-worker' });
  const download = await f.call('GET', '/api/fdm/bridge/commands/:id/file', { params: { id: command.id },
    headers: { authorization: `Bearer ${bridge.token}` }, query: { workerId: 'prepared-worker' } });
  assert.equal(download.status, 200);
  assert.deepEqual(f.opened, [{ fileId: 'matched-prepared-file-123' }], 'the bridge downloads the inspected sliced file');
});

test('a failed prepared-file search stops sending before allocation instead of silently slicing the master', async t => {
  const findPreparedFiles = async () => { throw Object.assign(new Error('Search unavailable'),
    { status: 503, code: 'FDM_PREPARED_SEARCH_FAILED' }); };
  const f = fixture(t, { findPreparedFiles, inspectRecipe: async input => {
    await input.findPreparedFiles({ sku: input.recipe.sku });
    throw new Error('No fallback may run after a failed search');
  } });
  f.bridge(); f.printer(); f.card(); f.store.saveFdmRecipe({ shop, ...recipe() });
  f.report('printer-a', 'idle', { uploadEnabled: true, dispatchEnabled: false });
  const preview = f.store.getFdmNextJobReview({ shop, printerId: 'printer-a' });
  const result = await f.call('POST', '/api/fdm/printers/:id/send-next', { params: { id: 'printer-a' }, body: {
    expectedCycle: preview.cycleId, expectedFingerprint: preview.sendNext.fingerprint, idempotencyKey: 'search-failed' } });
  assert.equal(result.status, 503); assert.equal(result.data.code, 'FDM_PREPARED_SEARCH_FAILED');
  assert.equal(f.db.prepare('SELECT count(*) AS n FROM fdm_runs').get().n, 0);
  assert.equal(f.db.prepare('SELECT count(*) AS n FROM fdm_commands').get().n, 0);
  assert.equal(f.db.prepare('SELECT count(*) AS n FROM fdm_run_allocations').get().n, 0);
  assert.equal(f.opened.length, 0);
});

test('changed queue snapshots during automatic file inspection reject sending without creating a command or crediting output', async t => {
  let f;
  f = fixture(t, { inspectRecipe: async () => {
    f.db.prepare('UPDATE print_queue_items SET quantity=quantity+1 WHERE shop=?').run(shop);
    return inspectedFile();
  } });
  f.bridge(); f.printer(); f.card(); f.store.saveFdmRecipe({ shop, ...recipe() });
  f.report('printer-a', 'idle', { uploadEnabled: true, dispatchEnabled: false });
  const preview = f.store.getFdmNextJobReview({ shop, printerId: 'printer-a' });
  const result = await f.call('POST', '/api/fdm/printers/:id/send-next', { params: { id: 'printer-a' }, body: {
    expectedCycle: preview.cycleId, expectedFingerprint: preview.sendNext.fingerprint, idempotencyKey: 'changed-during-inspection' } });
  assert.equal(result.status, 409); assert.equal(result.data.code, 'FDM_SEND_STALE');
  assert.equal(f.db.prepare('SELECT COUNT(*) AS n FROM fdm_runs').get().n, 0);
  assert.equal(f.db.prepare('SELECT COUNT(*) AS n FROM fdm_commands').get().n, 0);
  assert.equal(f.db.prepare('SELECT COUNT(*) AS n FROM fdm_clearance_requests').get().n, 0);
});

test('recipe inspection requires a same-origin employee and binds trusted recipe/file metadata to the authenticated shop', async t => {
  const calls = [], findPreparedFiles = async () => [];
  const f = fixture(t, { findPreparedFiles, inspectRecipe: async input => { calls.push(input); return inspectedFile(); } });
  f.store.saveFdmRecipe({ shop, ...recipe() }); f.store.saveFdmRecipe({ shop: otherShop, ...recipe({ id: 'foreign' }) });
  f.card();
  const route = '/api/fdm/recipes/:id/inspect', params = { id: 'recipe-a' };
  assert.equal((await f.call('POST', route, { params, auth: null })).status, 401);
  assert.equal((await f.call('POST', route, { params, auth: { shop } })).status, 401);
  assert.equal((await f.call('POST', route, { params, headers: { origin: 'https://other.fixture' } })).status, 403);
  assert.equal((await f.call('POST', route, { params: { id: 'foreign' } })).status, 404);
  assert.equal(calls.length, 0);
  const queues = f.db.prepare('SELECT * FROM print_queue_items').all();
  const result = await f.call('POST', route, { params, body: { shop: otherShop, recipeId: 'foreign', fileId: 'forged', timeoutMs: 9999999 } });
  assert.equal(result.status, 200); assert.equal(calls.length, 1);
  assert.equal(calls[0].fileId, fileId); assert.equal(calls[0].recipe.id, 'recipe-a'); assert.equal(typeof calls[0].openFile, 'function');
  assert.equal(calls[0].findPreparedFiles, findPreparedFiles);
  assert.deepEqual(Object.keys(calls[0]).sort(), ['fileId', 'findPreparedFiles', 'openFile', 'recipe']);
  assert.equal(result.data.inspection.sourceSha256, 'a'.repeat(64));
  assert.equal(result.data.inspection.filamentDefinitions[0].colourHex, '#000000');
  assert.equal(f.db.prepare('SELECT shop FROM fdm_recipe_inspections').get().shop, shop);
  assert.equal(f.store.getFdmDashboard({ shop }).recipes[0].inspection.id, result.data.inspection.id);
  assert.deepEqual(f.db.prepare('SELECT * FROM print_queue_items').all(), queues);
  assert.equal(f.db.prepare('SELECT COUNT(*) AS n FROM fdm_runs').get().n, 0);
  assert.equal(f.db.prepare('SELECT COUNT(*) AS n FROM fdm_commands').get().n, 0);
  assert.equal(f.opened.length, 0, 'the injected inspector never downloads or starts real hardware');
});

test('recipe inspection rejects stale revision, source URL and selected plate after an asynchronous file read', async t => {
  for (const change of ['revision', 'sourceFileUrl', 'plateIndex']) {
    let release, entered;
    const ready = new Promise(resolve => { entered = resolve; }), waiting = new Promise(resolve => { release = resolve; });
    const f = fixture(t, { inspectRecipe: async () => { entered(); await waiting; return inspectedFile(); } });
    f.store.saveFdmRecipe({ shop, ...recipe() });
    const pending = f.call('POST', '/api/fdm/recipes/:id/inspect', { params: { id: 'recipe-a' } });
    await ready;
    if (change === 'revision') f.store.saveFdmRecipe({ shop, ...recipe({ title: 'Changed prepared file' }) });
    else {
      const row = f.db.prepare('SELECT recipeJson FROM fdm_recipes WHERE shop=?').get(shop), value = JSON.parse(row.recipeJson);
      value[change] = change === 'plateIndex' ? 2 : 'https://drive.google.com/file/d/changed-synthetic-file/view';
      f.db.prepare('UPDATE fdm_recipes SET recipeJson=? WHERE shop=?').run(JSON.stringify(value), shop);
    }
    release();
    const result = await pending;
    assert.equal(result.status, 409); assert.equal(result.data.code, 'FDM_INSPECTION_STALE');
    assert.equal(f.db.prepare('SELECT COUNT(*) AS n FROM fdm_recipe_inspections').get().n, 0);
    assert.equal(f.db.prepare('SELECT COUNT(*) AS n FROM fdm_commands').get().n, 0);
  }
});

test('invalid or failed file inspection cannot persist trusted filament definitions or expose provider errors', async t => {
  for (const inspectRecipe of [
    async () => ({ ...inspectedFile(), sourceSha256: 'invalid-sha' }),
    async () => ({ ...inspectedFile(), filamentDefinitions: [] }),
    async () => { throw new Error('private-provider-token-123'); },
  ]) {
    const f = fixture(t, { inspectRecipe }); f.store.saveFdmRecipe({ shop, ...recipe() });
    const result = await f.call('POST', '/api/fdm/recipes/:id/inspect', { params: { id: 'recipe-a' } });
    assert.ok([422, 500].includes(result.status));
    assert.doesNotMatch(JSON.stringify(result.data), /private-provider-token/);
    assert.equal(f.db.prepare('SELECT COUNT(*) AS n FROM fdm_recipe_inspections').get().n, 0);
    assert.equal(f.db.prepare('SELECT COUNT(*) AS n FROM fdm_runs').get().n, 0);
  }
});

test('next-review routes are read-only on GET and require scoped employee confirmation before storing a choice', async t => {
  const f = fixture(t); f.bridge(); f.printer(); const id = f.card(); f.store.saveFdmRecipe({ shop, ...recipe() });
  f.report('printer-a', 'idle', { colourHex: '#161616FF' });
  assert.equal((await f.call('GET', '/api/fdm/printers/:id/next-review', { auth: null, params: { id: 'printer-a' } })).status, 401);
  const read = await f.call('GET', '/api/fdm/printers/:id/next-review', { params: { id: 'printer-a' } });
  assert.equal(read.status, 200); assert.equal(read.data.review.target.queueItemId, id);
  assert.deepEqual(read.data.review.colours, [{ name: 'Black', hex: '#000000' }]);
  assert.equal(f.db.prepare('SELECT COUNT(*) AS n FROM fdm_next_job_reviews').get().n, 0);
  const preview = read.data.review, body = { expectedCycle: preview.cycleId, expectedFingerprint: preview.fingerprint,
    queueItemId: id, componentKey: 'root', recipeId: 'recipe-a', colour: 'Black', colourHex: '#000000', quantity: 2,
    materialConfirmed: true, shop: otherShop, userId: 'Forged' };
  assert.equal((await f.call('POST', '/api/fdm/printers/:id/next-review', { auth: { shop }, params: { id: 'printer-a' }, body })).status, 401);
  assert.equal((await f.call('POST', '/api/fdm/printers/:id/next-review', { params: { id: 'printer-a' }, headers: { origin: 'https://other.fixture' }, body })).status, 403);
  const saved = await f.call('POST', '/api/fdm/printers/:id/next-review', { params: { id: 'printer-a' }, body });
  assert.equal(saved.status, 200); assert.equal(saved.data.review.reviewedBy, 'Operator A');
  const record = f.db.prepare('SELECT shop FROM fdm_next_job_reviews').get(); assert.equal(record.shop, shop);
  const refused = await f.call('POST', '/api/fdm/printers/:id/clear-next', { params: { id: 'printer-a' }, body: {
    expectedCycle: preview.cycleId, idempotencyKey: 'review-fixture', reviewId: saved.data.review.id, bedClear: false } });
  assert.equal(refused.status, 400);
  const started = await f.call('POST', '/api/fdm/printers/:id/clear-next', { params: { id: 'printer-a' }, body: {
    expectedCycle: preview.cycleId, idempotencyKey: 'review-fixture', reviewId: saved.data.review.id, bedClear: true } });
  assert.equal(started.status, 200); assert.equal(started.data.run.recipe.colourHex, '#000000');
  assert.deepEqual(started.data.run.allocations.map(entry => [entry.queueItemId, entry.quantity]), [[id, 2]]);
});

test('clear-finished route requires bed confirmation and credits output without creating the next print', async t => {
  const f = fixture(t); await f.setup();
  const command = f.store.claimFdmCommand({ shop, bridgeId: 'bridge-a', workerId: 'route-worker' });
  f.store.markFdmCommand({ shop, id: command.id, workerId: 'route-worker', status: 'sent' });
  f.report('printer-a', 'finished', { jobKey: command.runId });
  const printer = f.store.getFdmDashboard({ shop }).printers[0];
  const body = { expectedCycle: printer.cycleId, idempotencyKey: 'clear-only-route', bedClear: false };
  const refused = await f.call('POST', '/api/fdm/printers/:id/clear-finished', { params: { id: 'printer-a' }, body });
  assert.equal(refused.status, 400);
  const cleared = await f.call('POST', '/api/fdm/printers/:id/clear-finished', { params: { id: 'printer-a' }, body: { ...body, bedClear: true } });
  assert.equal(cleared.status, 200); assert.equal(cleared.data.clearedOnly, true);
  assert.equal(cleared.data.run, null); assert.equal(cleared.data.command, null);
  assert.equal(f.store.getFdmDashboard({ shop }).runs.length, 1);
});

async function httpFixture(t, options) {
  const f = fixture(t, options), app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    const tenant = req.get('x-fixture-shop');
    if (tenant) req.auth = { shop: tenant, userId: req.get('x-fixture-user') || undefined };
    next();
  });
  app.use(f.router);
  const server = http.createServer(app);
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections?.(); }));
  const origin = `http://127.0.0.1:${server.address().port}`;
  async function request(method, endpoint, { auth = { shop, userId: 'Operator A' }, headers = {}, body } = {}) {
    const response = await fetch(`${origin}${endpoint}`, { method,
      headers: { ...(auth ? { 'x-fixture-shop': auth.shop, ...(auth.userId ? { 'x-fixture-user': auth.userId } : {}) } : {}),
        ...(method === 'GET' ? {} : { 'Content-Type': 'application/json', origin }), ...headers },
      body: method === 'GET' ? undefined : JSON.stringify(body || {}) });
    return { status: response.status, headers: Object.fromEntries(response.headers), data: await response.json() };
  }
  return { ...f, request, origin };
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

test('Drive source-file lookup requires a same-origin employee and returns only its authoritative name', async t => {
  const f = fixture(t), endpoint = '/api/fdm/recipes/source-file', body = { sourceFileUrl: recipe().sourceFileUrl, shop: otherShop };
  assert.equal((await f.call('POST', endpoint, { body, auth: null })).status, 401);
  assert.equal((await f.call('POST', endpoint, { body, auth: { shop } })).status, 401);
  assert.equal((await f.call('POST', endpoint, { body, headers: { origin: 'https://foreign.fixture' } })).status, 403);
  assert.equal(f.metadataReads.length, 0);
  f.state.metadata = { ...f.state.metadata, name: 'Actual Drive model.gcode.3mf', owners: [{ emailAddress: 'must-not-return@example.com' }] };
  const result = await f.call('POST', endpoint, { body });
  assert.equal(result.status, 200); assert.deepEqual(result.data, { success: true, file: { name: 'Actual Drive model.gcode.3mf' } });
  assert.equal(result.headers['cache-control'], 'no-store');
  assert.deepEqual(f.metadataReads, [{ shop, fileId }]);
  assert.equal(f.opened.length, 0); assert.equal(f.store.getFdmDashboard({ shop }).recipes.length, 0);
  assert.equal(f.db.prepare('SELECT COUNT(*) n FROM fdm_commands').get().n, 0);
});

test('recipe saves derive the real Drive filename when omitted or forged and retain inspection revision safeguards', async t => {
  const f = fixture(t); f.state.metadata.name = 'SIDEWINDER-SHOTGUN.3mf';
  const withoutName = recipe(); delete withoutName.sourceFileName;
  const saved = await f.call('POST', '/api/fdm/recipes', { body: withoutName });
  assert.equal(saved.status, 200); assert.equal(saved.data.recipe.sourceFileName, 'SIDEWINDER-SHOTGUN.3mf');
  f.store.saveFdmRecipeInspection({ shop, recipeId: saved.data.recipe.id, recipeRevision: saved.data.recipe.revision,
    sourceFileUrl: saved.data.recipe.sourceFileUrl, plateIndex: saved.data.recipe.plateIndex, ...inspectedFile() });
  assert.ok(f.store.getFdmDashboard({ shop }).recipes[0].inspection);
  f.state.metadata.name = 'Renamed sliced plate.gcode.3mf';
  const updated = await f.call('POST', '/api/fdm/recipes', { body: recipe({ sourceFileName: '../../fake.stl' }) });
  assert.equal(updated.status, 200); assert.equal(updated.data.recipe.sourceFileName, 'Renamed sliced plate.gcode.3mf');
  assert.equal(updated.data.recipe.revision, 2);
  assert.equal(f.store.getFdmDashboard({ shop }).recipes[0].inspection, undefined, 'old file inspection cannot approve the changed recipe revision');
  assert.equal(f.metadataReads.length, 2); assert.equal(f.opened.length, 0);
});

test('invalid links are rejected before any Drive lookup or recipe mutation', async t => {
  const f = fixture(t);
  for (const sourceFileUrl of ['https://other.fixture/file/d/abcdefghijk/view', 'http://drive.google.com/open?id=abcdefghijk',
    'https://user:private@drive.google.com/open?id=abcdefghijk', 'https://drive.google.com/file/d/short/view',
    'https://drive.google.com/open?id=abcdefghijk&access_token=private']) {
    for (const endpoint of ['/api/fdm/recipes/source-file', '/api/fdm/recipes']) {
      const result = await f.call('POST', endpoint, { body: recipe({ sourceFileUrl }) });
      assert.equal(result.status, 400); assert.doesNotMatch(JSON.stringify(result.data), /private/);
    }
  }
  assert.equal(f.metadataReads.length, 0); assert.equal(f.store.getFdmDashboard({ shop }).recipes.length, 0);
});

test('folder, native document, trashed and download-prohibited files cannot become model recipes', async t => {
  const f = fixture(t), valid = clone(f.state.metadata);
  for (const metadata of [{ ...valid, mimeType: 'application/vnd.google-apps.folder' },
    { ...valid, mimeType: 'application/vnd.google-apps.document' }, { ...valid, trashed: true },
    { ...valid, capabilities: { canDownload: false } }, { ...valid, name: 'notes.pdf' },
    { ...valid, name: 'bad/path.3mf' }, { ...valid, name: 'bad\nname.3mf' },
    { ...valid, id: 'another-drive-file' }]) {
    f.state.metadata = metadata;
    for (const endpoint of ['/api/fdm/recipes/source-file', '/api/fdm/recipes']) {
      const result = await f.call('POST', endpoint, { body: recipe() });
      assert.equal(result.status, 422); assert.equal(result.data.success, false);
    }
  }
  assert.equal(f.store.getFdmDashboard({ shop }).recipes.length, 0); assert.equal(f.opened.length, 0);
});

test('inaccessible Drive files give actionable safe errors and leave an existing recipe unchanged', async t => {
  const f = fixture(t); f.store.saveFdmRecipe({ shop, ...recipe() });
  const before = clone(f.store.getFdmDashboard({ shop }).recipes[0]);
  f.state.metadataError = Object.assign(new Error('private_key=fixture-secret Bearer fixture-token /Users/private/secret.json'), { status: 403 });
  for (const endpoint of ['/api/fdm/recipes/source-file', '/api/fdm/recipes']) {
    const result = await f.call('POST', endpoint, { body: recipe() });
    assert.equal(result.status, 422); assert.equal(result.data.code, 'FDM_SOURCE_FILE_UNAVAILABLE');
    assert.match(result.data.error, /grant the app access.*shared folder/i);
    assert.doesNotMatch(JSON.stringify(result.data), /fixture-secret|fixture-token|private_key|\/Users\//);
  }
  assert.deepEqual(f.store.getFdmDashboard({ shop }).recipes[0], before);
});

test('missing metadata integration fails closed instead of trusting a manually supplied filename', async t => {
  const f = fixture(t, { resolveDriveFileMetadata: null });
  for (const endpoint of ['/api/fdm/recipes/source-file', '/api/fdm/recipes']) {
    const result = await f.call('POST', endpoint, { body: recipe() });
    assert.equal(result.status, 503); assert.equal(result.data.code, 'FDM_SOURCE_FILE_UNAVAILABLE');
  }
  assert.equal(f.store.getFdmDashboard({ shop }).recipes.length, 0); assert.equal(f.opened.length, 0);
});

test('recipe target validation uses authenticated scope and rejects unselected parts before storing settings', async t => {
  const checked = [];
  const f = fixture(t, { validateRecipeTarget: async target => { checked.push(target); return target.sku === 'TEST-A'; } });
  const endpoint = '/api/fdm/recipes';
  assert.equal((await f.call('POST', endpoint, { auth: null, body: recipe() })).status, 401);
  assert.equal(checked.length, 0, 'part lookup waits for employee authentication');
  const invalid = await f.call('POST', endpoint, { body: recipe({ sku: 'TYPED-NOT-SELECTED', shop: otherShop }) });
  assert.equal(invalid.status, 400); assert.match(invalid.data.error, /queue or sheet catalogue/);
  assert.equal(checked[0].shop, shop); assert.equal(checked[0].existingRecipe, null);
  assert.equal(f.store.getFdmDashboard({ shop }).recipes.length, 0);
  const accepted = await f.call('POST', endpoint, { body: recipe({ shop: otherShop, userId: 'Forged' }) });
  assert.equal(accepted.status, 200); assert.equal(accepted.data.recipe.sku, 'TEST-A');
  assert.equal(f.store.getFdmDashboard({ shop: otherShop }).recipes.length, 0);
  assert.equal(f.opened.length, 0);
});

test('the production recipe validator accepts only FDM catalogue or same-shop queued catalogue parts', async () => {
  const fs = require('node:fs'), path = require('node:path'), vm = require('node:vm');
  const source = fs.readFileSync(path.join(__dirname, '../routes.js'), 'utf8');
  const skuMap = new Map([
    ['CATALOGUE-FDM', { sku: 'CATALOGUE-FDM', type: 'FDM', title: 'FDM catalogue part' }],
    ['CATALOGUE-SLS', { sku: 'CATALOGUE-SLS', type: 'SLS', title: 'SLS catalogue part' }],
  ]);
  const requests = [], queue = [
    { shop, queueKey: 'fdm', sourceType: 'catalog', sku: 'QUEUED-PARENT', childItems: [{ sku: 'QUEUED-CHILD' }] },
    { shop, queueKey: 'fdm', sourceType: 'custom', sku: 'UPLOADED-PROTOTYPE' },
    { shop: otherShop, queueKey: 'fdm', sourceType: 'catalog', sku: 'OTHER-SHOP' },
    { shop, queueKey: 'sls', sourceType: 'catalog', sku: 'QUEUED-SLS' },
  ];
  let mounted, sheetReads = 0, sheetError = null;
  const context = vm.createContext({ normalizeSku, buildPrintCatalogFromSheet,
    sessionsStore: { getActivePrintQueueItems: args => {
      requests.push(clone(args));
      return queue.filter(item => item.shop === args.shop && item.queueKey === args.queueKey);
    } },
    fetchPickListSheet: async () => { sheetReads++; if (sheetError) throw sheetError; return { skuMap }; },
    createFdmPrinterRouter: options => { mounted = options; return {}; },
    router: { use() {} }, resolveAuthenticatedRequest() {}, openFdmDriveFile() {}, findFdmSlicedCandidates() {}, fdmLookaheadService: {},
    getDriveFileMetadata: async (id, options) => ({ id, ...options }),
  });
  vm.runInContext(source.slice(source.indexOf('function collectPrintQueueSkus('), source.indexOf('function collectPrintQueueCardSkus(')), context);
  const start = source.indexOf('router.use(createFdmPrinterRouter({');
  vm.runInContext(source.slice(start, source.indexOf('router.use(createPreformTaskRouter(', start)), context);
  const validate = target => mounted.validateRecipeTarget({ shop, ...target });
  assert.equal(mounted.findPreparedFiles, context.findFdmSlicedCandidates, 'the production router receives the Drive lookup');
  assert.deepEqual(clone(await mounted.resolveDriveFileMetadata({ fileId })),
    { id: fileId, fields: 'id,name,mimeType,trashed,capabilities(canDownload)' });
  assert.equal(typeof mounted.validateRecipeTarget, 'function');
  assert.equal(await validate({ sku: ' catalogue-fdm ' }), true, 'catalogue-only parts do not need a queued job');
  assert.equal(await validate({ sku: 'CATALOGUE-SLS' }), false);
  assert.equal(await validate({ sku: 'QUEUED-SLS' }), false);
  assert.equal(await validate({ sku: 'OTHER-SHOP' }), false);
  assert.equal(await validate({ sku: 'UPLOADED-PROTOTYPE' }), false, 'uploaded jobs require their explicit queue item identity');
  assert.equal(await validate({ sku: 'UNKNOWN' }), false);
  const readsBeforeQueue = sheetReads;
  sheetError = new Error('Sheet unavailable');
  assert.equal(await validate({ sku: 'QUEUED-PARENT' }), true);
  assert.equal(await validate({ sku: 'queued-child' }), true);
  assert.equal(await validate({ sku: '', queueItemId: 42 }), true, 'the store validates uploaded job existence and ownership');
  assert.equal(await validate({ sku: 'REMOVED-CATALOGUE-ROW', existingRecipe: { id: 'old-recipe' } }), true);
  assert.equal(await validate({ sku: '' }), false);
  assert.equal(sheetReads, readsBeforeQueue, 'queued parts, uploads and existing recipes do not depend on sheet availability');
  await assert.rejects(validate({ sku: 'UNKNOWN' }), /Sheet unavailable/);
  assert.ok(requests.every(args => args.shop === shop && args.queueKey === 'fdm'));
});

test('recipe edits expose the stored part to trusted validation and reject identity changes server-side', async t => {
  const checked = [];
  const f = fixture(t, { validateRecipeTarget: async target => { checked.push(target); return true; } });
  f.store.saveFdmRecipe({ shop, ...recipe() });
  const changed = await f.call('POST', '/api/fdm/recipes', { body: recipe({ sku: 'OTHER-PART' }) });
  assert.equal(changed.status, 400); assert.equal(changed.data.code, 'FDM_RECIPE_IDENTITY_LOCKED');
  assert.equal(checked[0].existingRecipe.sku, 'TEST-A');
  assert.equal(f.store.getFdmDashboard({ shop }).recipes[0].revision, 1);
  const edited = await f.call('POST', '/api/fdm/recipes', { body: recipe({ title: 'Updated settings' }) });
  assert.equal(edited.status, 200); assert.equal(edited.data.recipe.revision, 2);
  assert.equal(edited.data.recipe.sku, 'TEST-A');
  for (const compatibleModels of [[], ['X1C', 'H2S']]) {
    const invalid = await f.call('POST', '/api/fdm/recipes', { body: recipe({ compatibleModels }) });
    assert.equal(invalid.status, 400); assert.match(invalid.data.error, /exactly one printer/);
  }
  assert.equal(f.store.getFdmDashboard({ shop }).recipes[0].revision, 2);
});

test('prototype recipe creation remains bound to its actual selected uploaded queue item', async t => {
  const checked = [];
  const f = fixture(t, { validateRecipeTarget: async target => { checked.push(target); return target.queueItemId === 1; } });
  const id = f.card();
  f.db.prepare("UPDATE print_queue_items SET sourceType='custom',sku='',rootSku='',title='Prototype' WHERE id=?").run(id);
  const created = await f.call('POST', '/api/fdm/recipes', { body: recipe({ id: 'prototype-recipe', sku: '', queueItemId: id }) });
  assert.equal(created.status, 200); assert.equal(created.data.recipe.queueItemId, id);
  assert.equal(checked[0].queueItemId, id); assert.equal(checked[0].sku, '');
  assert.equal(checked[0].shop, shop); assert.equal(checked[0].existingRecipe, null);
  const foreign = await f.call('POST', '/api/fdm/recipes', { auth: { shop: otherShop, userId: 'Other operator' },
    body: recipe({ id: 'foreign-prototype', sku: '', queueItemId: id }) });
  assert.equal(foreign.status, 400); assert.equal(f.store.getFdmDashboard({ shop: otherShop }).recipes.length, 0);
});

test('a failed catalogue lookup cannot store a partially validated recipe', async t => {
  const f = fixture(t, { validateRecipeTarget: async () => { throw Object.assign(new Error('Catalogue unavailable'), { status: 503 }); } });
  const result = await f.call('POST', '/api/fdm/recipes', { body: recipe() });
  assert.equal(result.status, 503);
  assert.equal(f.store.getFdmDashboard({ shop }).recipes.length, 0);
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

test('owned sent results persist a bounded printer confirmation window through the bridge route', async t => {
  const f = fixture(t), ready = await f.setup();
  const claimed = await f.call('POST', '/api/fdm/bridge/commands/claim', { auth: null, headers: ready.headers,
    body: { workerId: 'confirmation-worker' } });
  const command = claimed.data.command;
  const options = { auth: null, headers: ready.headers, params: { id: command.id },
    body: { workerId: 'confirmation-worker', status: 'sent', jobKey: command.runId, confirmationTimeoutMs: 240000 } };
  for (const invalid of [9999, 600001, '240000', 12000.5]) {
    const result = await f.call('POST', '/api/fdm/bridge/commands/:id/result', {
      ...options, body: { ...options.body, confirmationTimeoutMs: invalid },
    });
    assert.equal(result.status, 400);
    assert.equal(f.store.getFdmDashboard({ shop }).printers[0].activeRun.state, 'claimed');
  }
  const sent = await f.call('POST', '/api/fdm/bridge/commands/:id/result', options);
  assert.equal(sent.status, 200);
  const run = f.store.getFdmDashboard({ shop }).printers[0].activeRun;
  assert.equal(Date.parse(run.confirmationDeadlineAt) - Date.parse(run.confirmationStartedAt), 240000);
  const details = await f.call('GET', '/api/fdm/bridge/commands/:id', { auth: null, headers: ready.headers,
    params: { id: command.id }, query: { workerId: 'confirmation-worker' } });
  assert.equal(details.data.command.run.confirmationDeadlineAt, run.confirmationDeadlineAt);
  await f.call('POST', '/api/fdm/bridge/commands/:id/result', { ...options,
    body: { ...options.body, confirmationTimeoutMs: 600000 } });
  assert.equal(f.store.getFdmDashboard({ shop }).printers[0].activeRun.confirmationDeadlineAt, run.confirmationDeadlineAt);
});

test('finished and cleared commands remain readable only by their original bridge and worker', async t => {
  const f = fixture(t), ready = await f.setup();
  const claimed = await f.call('POST', '/api/fdm/bridge/commands/claim', { auth: null, headers: ready.headers,
    body: { workerId: 'worker-a' } });
  const command = claimed.data.command, options = { auth: null, headers: ready.headers,
    params: { id: command.id }, query: { workerId: 'worker-a' } };
  f.store.markFdmCommand({ shop, id: command.id, workerId: 'worker-a', status: 'sent' });
  f.report('printer-a', 'finished', { jobKey: command.jobKey });
  const finished = await f.call('GET', '/api/fdm/bridge/commands/:id', options);
  assert.equal(finished.status, 200); assert.equal(finished.data.command.run.state, 'finished');
  assert.equal(finished.data.command.canStart, false);
  const printer = f.store.getFdmDashboard({ shop }).printers[0];
  const cleared = await f.call('POST', '/api/fdm/printers/:id/clear-next', { params: { id: 'printer-a' },
    body: { expectedCycle: printer.cycleId, idempotencyKey: 'clear-finished-plate' } });
  assert.equal(cleared.status, 200);
  f.report('printer-a', 'printing', { controllerAvailable: false, controllerOwner: 'Development', jobKey: 'development-job' });
  const before = f.db.prepare('SELECT * FROM fdm_runs WHERE shop=? AND id=?').get(shop, command.runId);
  const commands = f.db.prepare('SELECT COUNT(*) AS n FROM fdm_commands').get().n;
  const historical = await f.call('GET', '/api/fdm/bridge/commands/:id', options);
  assert.equal(historical.status, 200); assert.equal(historical.headers['cache-control'], 'no-store');
  assert.equal(historical.data.command.run.id, command.runId);
  assert.equal(historical.data.command.run.state, 'cleared'); assert.ok(historical.data.command.run.clearedAt);
  assert.equal(historical.data.command.canStart, false);
  assert.doesNotMatch(JSON.stringify(historical.data), /fdmb_|tokenHash/);
  const otherBridge = f.bridge('bridge-b'), otherTenant = f.bridge('bridge-a', otherShop);
  for (const denied of [
    { ...options, query: { workerId: 'worker-b' } },
    { ...options, headers: { authorization: `Bearer ${otherBridge.token}` } },
    { ...options, headers: { authorization: `Bearer ${otherTenant.token}` } },
  ]) assert.equal((await f.call('GET', '/api/fdm/bridge/commands/:id', denied)).status, 404);
  assert.deepEqual(f.db.prepare('SELECT * FROM fdm_runs WHERE shop=? AND id=?').get(shop, command.runId), before);
  assert.equal(f.db.prepare('SELECT COUNT(*) AS n FROM fdm_commands').get().n, commands);
  assert.equal(f.opened.length, 0, 'historical reads never open a model or send another printer command');
  f.store.revokeFdmBridge({ shop, id: 'bridge-a' });
  assert.equal((await f.call('GET', '/api/fdm/bridge/commands/:id', options)).status, 401);
});

test('scoped bridge telemetry exposes foreign controller ownership and blocks claiming and final start', async t => {
  const f = fixture(t), ready = await f.setup();
  const telemetry = await f.call('POST', '/api/fdm/bridge/printers/:id/status', { auth: null, headers: ready.headers,
    params: { id: 'printer-a' }, body: { status: { state: 'idle', observedAt: '2026-12-15T12:00:00.002Z',
      nozzleMm: .4, material: 'PLA Basic', controllerAvailable: false, controllerOwner: 'Development' } } });
  assert.equal(telemetry.status, 200);
  const dashboard = await f.call('GET', '/api/fdm/printers');
  assert.equal(dashboard.data.printers[0].canClearAndNext, false);
  assert.match(dashboard.data.printers[0].blockReason, /Development/);
  assert.equal(dashboard.data.printers[0].activeRun.state, 'queued');
  const blockedClaim = await f.call('POST', '/api/fdm/bridge/commands/claim', { auth: null, headers: ready.headers,
    body: { workerId: 'worker-a' } });
  assert.equal(blockedClaim.status, 200); assert.equal(blockedClaim.data.command, null);
  f.report('printer-a', 'idle', { controllerAvailable: true, controllerOwner: 'Production',
    observedAt: '2026-12-15T12:00:00.003Z' });
  const claim = await f.call('POST', '/api/fdm/bridge/commands/claim', { auth: null, headers: ready.headers,
    body: { workerId: 'worker-a' } });
  assert.ok(claim.data.command);
  f.report('printer-a', 'idle', { controllerAvailable: false, controllerOwner: 'Development',
    observedAt: '2026-12-15T12:00:00.004Z' });
  const blocked = await f.call('POST', '/api/fdm/bridge/commands/:id/validate', { auth: null, headers: ready.headers,
    params: { id: claim.data.command.id }, body: { workerId: 'worker-a' } });
  assert.equal(blocked.status, 409); assert.match(blocked.data.error, /Development/);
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

test('HTTP lookahead status is authenticated, scoped and summary-only without mutating orders, queue or printer commands', async t => {
  const reads = [], scans = [];
  const lookahead = { getStatus(args) { reads.push(args); return { state: 'idle', lastScannedAt: '2026-12-15T12:00:00Z',
    orderCount: 3, requiredQuantity: 12, historyScope: 'last_60_days', historyWarning: 'Older orders are outside the approved Shopify history scope.',
    orders: [{ id: 'private-order', customer: { email: 'private-fixture@example.invalid' } }],
    parts: [{ orderId: 'private-order', sku: 'PRIVATE-SKU' }] }; }, refresh(args) { scans.push(args); return Promise.resolve(); } };
  const f = await httpFixture(t, { lookahead }); f.card();
  const before = f.db.prepare('SELECT COUNT(*) AS n FROM print_queue_items').get().n;
  assert.equal((await f.request('GET', '/api/fdm/lookahead', { auth: null })).status, 401);
  const response = await f.request('GET', '/api/fdm/lookahead', { body: { shop: otherShop } });
  assert.equal(response.status, 200); assert.equal(response.headers['cache-control'], 'no-store');
  assert.equal(response.data.status.orderCount, 3); assert.equal(response.data.status.requiredQuantity, 12);
  assert.equal(response.data.status.historyScope, 'last_60_days');
  assert.deepEqual(reads, [{ shop }]); assert.deepEqual(scans, []);
  assert.doesNotMatch(JSON.stringify(response.data), /private-order|private-fixture|PRIVATE-SKU|"orders"|"parts"/);
  assert.equal(f.db.prepare('SELECT COUNT(*) AS n FROM print_queue_items').get().n, before);
  assert.equal(f.db.prepare('SELECT COUNT(*) AS n FROM fdm_commands').get().n, 0);
});

test('HTTP forced refresh requires an employee and same origin, and returns 202 while its accepted scan continues independently', async t => {
  let finish, finished = false, status = { state: 'idle' };
  const scans = [];
  const lookahead = { getStatus: () => status, refresh(args) {
    scans.push(args); status = { state: 'running' };
    return new Promise(resolve => { finish = () => { finished = true; status = { state: 'idle', orderCount: 4 }; resolve(); }; });
  } };
  const f = await httpFixture(t, { lookahead });
  assert.equal((await f.request('POST', '/api/fdm/lookahead/refresh', { auth: null })).status, 401);
  assert.equal((await f.request('POST', '/api/fdm/lookahead/refresh', { auth: { shop } })).status, 401);
  assert.equal((await f.request('POST', '/api/fdm/lookahead/refresh', { headers: { origin: 'https://foreign.fixture' } })).status, 403);
  assert.equal(scans.length, 0);
  const accepted = await f.request('POST', '/api/fdm/lookahead/refresh', { body: { shop: otherShop, userId: 'Forged', force: false } });
  assert.equal(accepted.status, 202); assert.equal(accepted.data.status.state, 'running');
  assert.equal(accepted.headers['cache-control'], 'no-store'); assert.equal(finished, false);
  assert.deepEqual(scans, [{ shop, userId: 'Operator A', force: true }]);
  assert.equal(f.db.prepare('SELECT COUNT(*) AS n FROM fdm_commands').get().n, 0);
  finish(); await Promise.resolve(); assert.equal(finished, true);
});

test('HTTP GET reconnects to an accepted scan and observes its later completion without submitting a second scan', async t => {
  let finish, status = { state: 'idle', lastScannedAt: '2026-12-15T11:00:00Z' }, scans = 0;
  const lookahead = { getStatus: () => status, refresh() { scans++; status = { ...status, state: 'running' };
    return new Promise(resolve => { finish = () => { status = { state: 'idle', lastScannedAt: '2026-12-15T12:00:00Z',
      orderCount: 7, requiredQuantity: 22, addedQuantity: 8 }; resolve(); }; }); } };
  const f = await httpFixture(t, { lookahead });
  assert.equal((await f.request('POST', '/api/fdm/lookahead/refresh')).status, 202);
  const reconnect = await f.request('GET', '/api/fdm/lookahead');
  assert.equal(reconnect.data.status.state, 'running'); assert.equal(scans, 1);
  finish(); await Promise.resolve();
  const completed = await f.request('GET', '/api/fdm/lookahead');
  assert.equal(completed.data.status.state, 'idle'); assert.equal(completed.data.status.requiredQuantity, 22);
  assert.equal(completed.data.status.lastScannedAt, '2026-12-15T12:00:00Z'); assert.equal(scans, 1);
  assert.equal(f.db.prepare('SELECT COUNT(*) AS n FROM fdm_commands').get().n, 0);
});

test('HTTP unused-remainder closure waits for forced refresh and binds shop, card and operator to the authenticated request', async t => {
  const events = []; let release, started;
  const began = new Promise(resolve => { started = resolve; });
  const lookahead = { getStatus: () => ({ state: 'idle' }), refresh(args) {
    events.push({ action: 'refresh', ...args }); started(); return new Promise(resolve => { release = resolve; });
  } };
  const f = await httpFixture(t, { lookahead });
  f.store.closeFdmLookaheadRemainder = args => { events.push({ action: 'close', ...args }); return { closed: true, printedQuantity: 4 }; };
  const pending = f.request('POST', '/api/fdm/lookahead/queue/25/close', { body: { shop: otherShop, id: 999, userId: 'Forged' } });
  await began;
  assert.deepEqual(events, [{ action: 'refresh', shop, userId: 'Operator A', force: true }]);
  release(); const closed = await pending;
  assert.equal(closed.status, 200); assert.equal(closed.data.printedQuantity, 4);
  assert.deepEqual(events[1], { action: 'close', shop, id: '25', userId: 'Operator A' });
  lookahead.refresh = async () => { throw new Error('Incomplete upstream scan'); };
  assert.equal((await f.request('POST', '/api/fdm/lookahead/queue/25/close')).status, 500);
  assert.equal(events.filter(event => event.action === 'close').length, 1, 'a failed scan cannot close stale quantities');
  assert.equal(f.db.prepare('SELECT COUNT(*) AS n FROM fdm_commands').get().n, 0);
});
