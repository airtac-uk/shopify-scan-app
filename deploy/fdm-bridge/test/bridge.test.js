'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { Journal, FdmBridge, cloudClient, privateJson, acquireBridgeLock, createSharedRuntime, restoreControllerOwnership } = require('../bridge');
const { createPrinterController } = require('../controller');
const { BambuLanPrinter, printerFileName } = require('../bambuLan');

function fixture(t, options = {}) {
  const stateDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'fdm-bridge-')));
  fs.chmodSync(stateDir, 0o700);
  t.after(() => fs.rmSync(stateDir, { recursive: true, force: true }));
  const config = { stateDir, printingEnabled: true, slicer: { nativeSlicingEnabled: false },
    ...(options.confirmationTimeoutMs != null ? { startConfirmationTimeoutMs: options.confirmationTimeoutMs } : {}) };
  const journal = new Journal(stateDir), events = [], results = [], requests = [], logs = [];
  const command = { id: 'command-one', runId: 'run-one', printerId: 'printer-one', clearanceJobKey: 'prior-run',
    recipe: { sourceFileName: 'ready.gcode.3mf', plateIndex: 1, quantityPerPlate: 4,
      nozzleMm: .4, material: 'PLA', filamentSlots: [{ amsId: 0, slotId: 0 }] },
    printer: { model: 'H2S', nozzleMm: .4, material: 'PLA' }, run: { state: 'queued' } };
  let starts = 0, prepares = 0, inspections = 0, statusReads = 0, clock = Date.now();
  const waits = [], now = () => clock;
  const wait = async milliseconds => {
    waits.push(milliseconds); clock += milliseconds;
    await options.onWait?.({ driver, milliseconds, clock });
  };
  const driver = {
    config: { model: 'H2S', developerModeConfirmed: true, filamentSlots: [{ amsId: 0, slotId: 0 }] },
    status: { state: 'idle', jobKey: 'prior-run', nozzleMm: .4, material: 'PLA' },
    async freshStatus() {
      events.push('status'); statusReads++;
      const supplied = await options.onStatus?.({ driver: this, starts, statusReads, clock });
      return { ...(supplied || this.status), observedAt: new Date(clock).toISOString() };
    },
    assertReady(status, owned) {
      events.push('assertReady');
      assert.equal(owned.id, command.id);
      if (!['idle', 'finished', 'failed'].includes(status.state) || status.jobKey !== owned.clearanceJobKey
        || status.material !== 'PLA' || status.nozzleMm !== owned.recipe.nozzleMm) throw new Error('Printer capabilities changed');
    },
    async upload(file, name) {
      events.push('upload'); assert.equal(fs.readFileSync(file, 'utf8'), 'verified archive');
      assert.equal(name, command.recipe.dispatchMode === 'printer_screen' ? printerFileName(command) : `airtac-${command.runId}.gcode.3mf`);
      await options.onUpload?.({ config, driver });
    },
    async start(payload) {
      events.push('start'); starts++;
      const saved = JSON.parse(fs.readFileSync(journal.file, 'utf8'));
      assert.equal(saved.commands[command.id].phase, 'start_intent', 'start intent must be fsynced before LAN send');
      assert.equal(payload.print.subtask_name, command.runId);
      if (options.onStart) return options.onStart({ driver, payload, clock });
      if (options.startError) throw new Error('Transport disconnected after accepting bytes');
      driver.status = { ...driver.status, state: 'printing', jobKey: command.runId };
    },
  };
  const claimed = options.claimed || [];
  const cloud = {
    async request(endpoint, body) {
      requests.push({ endpoint, body });
      if (endpoint === '/api/fdm/bridge/commands/claim') {
        const durable = JSON.parse(fs.readFileSync(journal.file, 'utf8'));
        assert.equal(durable.workerId, journal.value.workerId, 'worker identity must exist before claiming');
        events.push('claim'); return { command: claimed.shift() || null };
      }
      if (endpoint.startsWith('/api/fdm/bridge/commands?')) return { commands: options.recoverCommands || [] };
      if (endpoint.endsWith('/result')) { results.push(body); events.push(`result:${body.status}`); return { success: true }; }
      if (endpoint.endsWith('/validate')) {
        events.push('validate'); await options.onValidate?.({ config, driver });
        if (options.validationError) throw new Error('Bed clearance expired');
        return { command };
      }
      if (endpoint.includes('/printers/')) return { success: true };
      return { command };
    },
    async download(endpoint, destination) {
      events.push('download'); fs.writeFileSync(destination, 'source archive');
      if (options.downloadError) throw new Error('Download unavailable');
    },
  };
  const prepare = async ({ outputPath }) => {
    events.push('prepare'); prepares++; if (options.prepareError) throw new Error('Bad prepared file');
    fs.writeFileSync(outputPath, 'verified archive');
    return { filePath: outputPath, sha256: crypto.createHash('sha256').update('verified archive').digest('hex'), profileFingerprint: 'b'.repeat(64), platePath: 'Metadata/plate_1.gcode' };
  };
  const inspect = async () => { events.push('inspect'); inspections++; return { hasGcode: options.hasGcode !== false }; };
  const bridge = new FdmBridge({ config, journal, cloud, drivers: new Map([[command.printerId, driver]]), prepare, inspect,
    log: text => logs.push(text), now, wait });
  return { stateDir, config, journal, bridge, command, driver, cloud, events, results, requests, logs,
    now, wait, waits, advance: milliseconds => { clock += milliseconds; },
    get starts() { return starts; }, get prepares() { return prepares; }, get inspections() { return inspections; } };
}

test('reports distinguish actual LAN connectivity, developer confirmation and controller printing enablement', async t => {
  const f = fixture(t);
  f.driver.client = { connected: true };
  f.driver.config.accessCode = 'private-test-access-code';
  const report = async () => {
    await f.bridge.report(f.command.printerId, f.driver);
    return f.requests.filter(request => request.endpoint.includes('/printers/')).at(-1).body.status;
  };
  let status = await report();
  assert.equal(status.lanConnected, true);
  assert.equal(status.developerModeConfirmed, true);
  assert.equal(status.printingEnabled, true);
  assert.equal(status.dispatchEnabled, true);
  f.config.printingEnabled = false;
  status = await report();
  assert.equal(status.lanConnected, true);
  assert.equal(status.developerModeConfirmed, true, 'status-only controller setup does not erase printer developer confirmation');
  assert.equal(status.printingEnabled, false);
  assert.equal(status.dispatchEnabled, false);
  f.config.printingEnabled = true;
  f.driver.config.developerModeConfirmed = false;
  status = await report();
  assert.equal(status.lanConnected, true);
  assert.equal(status.developerModeConfirmed, false);
  assert.equal(status.printingEnabled, true);
  assert.equal(status.dispatchEnabled, false);
  assert.doesNotMatch(JSON.stringify(f.requests), /private-test-access-code/);
  assert.equal(f.starts, 0);
});

test('a driver without connection evidence reports unknown LAN connectivity rather than claiming a connection', async t => {
  const f = fixture(t);
  await f.bridge.report(f.command.printerId, f.driver);
  let status = f.requests.filter(request => request.endpoint.includes('/printers/')).at(-1).body.status;
  assert.equal(Object.hasOwn(status, 'lanConnected'), false);
  f.driver.client = { connected: false };
  await f.bridge.report(f.command.printerId, f.driver);
  status = f.requests.filter(request => request.endpoint.includes('/printers/')).at(-1).body.status;
  assert.equal(status.lanConnected, false);
  assert.equal(f.starts, 0);
});

test('two apps sharing a physical printer cannot both prepare or start it, and clear proof permits a later handoff', async t => {
  const production = fixture(t), development = fixture(t);
  const controller = createPrinterController({ directory: path.join(production.stateDir, 'controller') });
  for (const [f, appId, name] of [[production, 'production', 'Production'], [development, 'development', 'Development']]) {
    Object.assign(f.bridge, { controller, appId, appName: name }); f.driver.config.serial = 'SHARED-X1C';
  }
  await Promise.all([production.bridge.execute(production.command), development.bridge.execute(development.command)]);
  assert.equal(production.starts + development.starts, 1);
  assert.equal(production.prepares + development.prepares, 1);
  assert.equal(development.events.includes('download'), false);
  assert.equal(development.results.at(-1).status, 'failed');
  await development.bridge.report(development.command.printerId, development.driver);
  const blocked = development.requests.filter(request => request.endpoint.includes('/printers/')).at(-1).body.status;
  assert.equal(blocked.controllerOwner, 'Production'); assert.equal(blocked.controllerAvailable, false); assert.equal(blocked.dispatchEnabled, false);
  production.command.run = { id: production.command.runId, state: 'cleared', clearedAt: new Date().toISOString() };
  production.driver.status.state = 'finished';
  await production.bridge.report(production.command.printerId, production.driver);
  assert.equal(controller.getOwnership({ printerId: 'SHARED-X1C' }), null);
  development.command.id = 'next-command';
  await development.bridge.execute(development.command);
  assert.equal(development.starts, 1);
  assert.equal(controller.getOwnership({ printerId: 'SHARED-X1C' }).appId, 'development');
});

function previousControllerLease(f) {
  const controller = createPrinterController({ directory: path.join(f.stateDir, 'controller'), now: () => new Date(f.now()) });
  Object.assign(f.bridge, { controller, appId: 'development', appName: 'Development' });
  f.driver.config.serial = 'SHARED-H2S';
  const previous = { id: 'previous-command', runId: 'prior-run', printerId: f.command.printerId,
    recipe: f.command.recipe, run: { id: 'prior-run', state: 'finished', clearedAt: null } };
  const lease = controller.acquire({ printerId: f.driver.config.serial, appId: f.bridge.appId,
    label: f.bridge.appName, commandId: previous.id, runId: previous.runId });
  controller.markStartIntent(lease); f.journal.record(previous, 'observed');
  f.driver.status.state = 'finished';
  return { controller, previous, lease };
}

test('Clear & Next can hand over its own confirmed-cleared lease when clearance commits between status reporting and claim', async t => {
  const f = fixture(t), { controller, previous, lease } = previousControllerLease(f);
  const originalRequest = f.cloud.request.bind(f.cloud), proof = [];
  f.cloud.request = async (endpoint, body) => {
    if (endpoint.startsWith(`/api/fdm/bridge/commands/${previous.id}?`)) {
      proof.push(previous.run.state); return { command: previous };
    }
    if (endpoint.endsWith('/claim')) {
      previous.run = { ...previous.run, state: 'cleared', clearedAt: new Date(f.now()).toISOString() };
      return { command: f.command };
    }
    return originalRequest(endpoint, body);
  };
  await f.bridge.tick();
  await f.bridge.inFlight.get(f.command.printerId);
  assert.equal(f.starts, 1); assert.equal(f.prepares, 1);
  assert.deepEqual(proof, ['finished', 'cleared']);
  assert.equal(f.journal.value.commands[previous.id].phase, 'cleared');
  const owner = controller.getOwnership({ printerId: f.driver.config.serial });
  assert.equal(owner.commandId, f.command.id); assert.equal(owner.runId, f.command.runId);
  assert.equal(owner.appId, f.bridge.appId); assert.notEqual(owner.leaseId, lease.leaseId);
  await assert.rejects(controller.reconcile({ ...lease, cloudRun: previous.run,
    physicalStatus: { state: 'finished', observedAt: new Date(f.now()).toISOString() } }), { code: 'FDM_CONTROLLER_NOT_OWNER' });
});

test('same-app handover cannot bypass missing cloud clearance, unavailable proof or active and stale physical telemetry', async t => {
  for (const condition of ['finished', 'wrong-run', 'missing-cleared-time', 'unavailable', 'missing-command', 'printing', 'stale']) {
    const f = fixture(t), { controller, previous, lease } = previousControllerLease(f);
    const originalRequest = f.cloud.request.bind(f.cloud);
    previous.run = { id: previous.runId, state: 'cleared', clearedAt: new Date(f.now()).toISOString() };
    if (condition === 'finished') previous.run.state = 'finished';
    if (condition === 'wrong-run') previous.run.id = 'different-run';
    if (condition === 'missing-cleared-time') previous.run.clearedAt = null;
    if (condition === 'printing') f.driver.status.state = 'printing';
    if (condition === 'stale') f.driver.freshStatus = async () => ({ ...f.driver.status, observedAt: new Date(f.now() - 10001).toISOString() });
    f.cloud.request = async (endpoint, body) => {
      if (endpoint.startsWith(`/api/fdm/bridge/commands/${previous.id}?`)) {
        if (condition === 'unavailable') throw new Error('App unavailable');
        return { command: condition === 'missing-command' ? null : previous };
      }
      return originalRequest(endpoint, body);
    };
    await f.bridge.execute(f.command);
    assert.equal(f.starts, 0, condition); assert.equal(f.prepares, 0, condition);
    assert.equal(f.events.includes('download'), false, condition);
    assert.equal(f.results.at(-1).status, 'failed', condition);
    assert.equal(controller.getOwnership({ printerId: f.driver.config.serial }).leaseId, lease.leaseId, condition);
    assert.equal(f.journal.value.commands[previous.id].phase, 'observed', condition);
  }
});

test('a different app winning acquisition after confirmed clearance still prevents overlapping preparation or starts', async t => {
  const f = fixture(t), { controller, previous } = previousControllerLease(f);
  previous.run = { id: previous.runId, state: 'cleared', clearedAt: new Date(f.now()).toISOString() };
  const originalRequest = f.cloud.request.bind(f.cloud);
  f.cloud.request = async (endpoint, body) => endpoint.startsWith(`/api/fdm/bridge/commands/${previous.id}?`)
    ? { command: previous } : originalRequest(endpoint, body);
  const originalReconcile = controller.reconcile.bind(controller);
  controller.reconcile = async value => {
    const result = await originalReconcile(value);
    if (result.released) controller.acquire({ printerId: f.driver.config.serial, appId: 'production', label: 'Production',
      commandId: 'production-next', runId: 'production-run' });
    return result;
  };
  await f.bridge.execute(f.command);
  assert.equal(f.starts, 0); assert.equal(f.prepares, 0); assert.equal(f.events.includes('download'), false);
  assert.equal(controller.getOwnership({ printerId: f.driver.config.serial }).appId, 'production');
  assert.equal(f.results.at(-1).status, 'failed');
});

test('a start with an uncertain LAN result keeps the physical printer reserved for its original app', async t => {
  const production = fixture(t, { startError: true }), development = fixture(t);
  const controller = createPrinterController({ directory: path.join(production.stateDir, 'controller') });
  for (const [f, appId] of [[production, 'production'], [development, 'development']]) {
    Object.assign(f.bridge, { controller, appId, appName: appId }); f.driver.config.serial = 'SHARED-X1C';
  }
  await production.bridge.execute(production.command);
  assert.equal(controller.getOwnership({ printerId: 'SHARED-X1C' }).phase, 'start_intent');
  await development.bridge.execute(development.command);
  assert.equal(development.prepares, 0); assert.equal(development.starts, 0);
  production.command.run = { id: production.command.runId, state: 'failed' };
  production.driver.status.state = 'idle'; await production.bridge.report(production.command.printerId, production.driver);
  assert.equal(controller.getOwnership({ printerId: 'SHARED-X1C' }).appId, 'production', 'idle alone cannot release an uncertain print');
});

test('an app outage does not stop another app reporting through one shared driver and separate durable journals', async t => {
  const f = fixture(t); let offline = true, connects = 0, closes = 0;
  const reports = [], config = { ...f.config, printingEnabled: false, appUrl: 'https://production.example',
    bridgeId: 'workshop-mac', token: 'fdmb_' + 'a'.repeat(43), printers: [{ id: 'printer-one', serial: 'SHARED-X1C', model: 'X1C' }],
    connections: [{ id: 'development', name: 'Development', appUrl: 'http://127.0.0.1:3000', bridgeId: 'workshop-mac', token: 'fdmb_' + 'b'.repeat(43) }] };
  const runtime = await createSharedRuntime({ config, log() {},
    createDriver: printer => ({ config: printer, async connect() { connects++; }, close() { closes++; },
      async freshStatus() { return { state: 'idle', observedAt: new Date().toISOString() }; } }),
    createCloud: connection => ({ async request(endpoint, body) {
      if (connection.id === 'development' && offline) throw new Error('offline');
      if (endpoint.endsWith('/config')) return { bridgeId: 'workshop-mac', printers: [{ id: 'printer-one', model: 'X1C' }] };
      if (endpoint.startsWith('/api/fdm/bridge/commands?')) return { commands: [] };
      if (endpoint.includes('/printers/')) reports.push({ app: connection.id, ...body.status });
      if (endpoint.endsWith('/claim')) throw new Error('Status-only setup must not claim work');
      return { success: true };
    } }),
  });
  t.after(() => runtime.close());
  await Promise.all(runtime.contexts.map(context => runtime.pulse(context)));
  assert.equal(connects, 1); assert.equal(reports.length, 1); assert.equal(reports[0].app, 'production');
  assert.equal(runtime.contexts[0].bridge.journal.value.workerId, f.journal.value.workerId);
  assert.notEqual(runtime.contexts[1].bridge.journal.value.workerId, f.journal.value.workerId);
  assert.equal(runtime.contexts[1].initialized, false);
  offline = false; await Promise.all(runtime.contexts.map(context => runtime.pulse(context)));
  assert.equal(connects, 1); assert.equal(reports.filter(report => report.app === 'development').length, 1);
  assert.ok(reports.every(report => report.dispatchEnabled === false && report.controllerAvailable === true));
  assert.equal(closes, 0);
});

test('startup preserves unresolved journal ownership before an offline app can leave its printer available to another', async t => {
  const f = fixture(t); f.journal.record(f.command, 'start_intent');
  const runtime = await createSharedRuntime({ config: { ...f.config, printingEnabled: false,
    appUrl: 'https://production.example', bridgeId: 'workshop-mac', token: 'fdmb_' + 'a'.repeat(43),
    printers: [{ id: f.command.printerId, serial: 'SHARED-X1C', model: 'X1C' }] }, log() {},
    createDriver: config => ({ config, async connect() {}, close() {} }),
    createCloud: () => ({ async request() { throw new Error('offline'); } }),
  });
  t.after(() => runtime.close());
  await runtime.pulse(runtime.contexts[0]);
  assert.equal(runtime.controller.get({ printerId: 'SHARED-X1C', appId: 'development' }).controllerAvailable, false);
  assert.equal(runtime.controller.getOwnership({ printerId: 'SHARED-X1C' }).runId, f.command.runId);
});

test('a confirmed cleared job is durably remembered and cannot reserve its printer again when its app is offline', async t => {
  const f = fixture(t); f.driver.config.serial = 'SHARED-X1C';
  f.bridge.controller = createPrinterController({ directory: path.join(f.stateDir, 'controller') });
  await f.bridge.execute(f.command);
  f.command.run = { id: f.command.runId, state: 'cleared', clearedAt: new Date().toISOString() };
  f.driver.status.state = 'finished';
  await f.bridge.report(f.command.printerId, f.driver);
  assert.equal(f.journal.value.commands[f.command.id].phase, 'cleared');
  const runtime = await createSharedRuntime({ config: { ...f.config, printingEnabled: false,
    appUrl: 'https://production.example', bridgeId: 'workshop-mac', token: 'fdmb_' + 'a'.repeat(43),
    printers: [{ id: f.command.printerId, serial: 'SHARED-X1C', model: 'X1C' }] }, log() {},
    createDriver: config => ({ config, async connect() {}, close() {} }),
    createCloud: () => ({ async request() { throw new Error('offline'); } }),
  });
  t.after(() => runtime.close());
  await runtime.pulse(runtime.contexts[0]);
  assert.equal(runtime.controller.get({ printerId: 'SHARED-X1C', appId: 'development' }).controllerAvailable, true);
});

test('native preparation is serialized across apps even when they use different physical printers', async t => {
  const first = fixture(t), second = fixture(t), preparation = { tail: Promise.resolve() };
  first.bridge.preparation = preparation; second.bridge.preparation = preparation;
  let release, entered;
  const waiting = new Promise(resolve => { release = resolve; });
  const started = new Promise(resolve => { entered = resolve; });
  const original = first.bridge.prepare;
  first.bridge.prepare = async value => { entered(); await waiting; return original(value); };
  for (const f of [first, second]) fs.writeFileSync(path.join(f.stateDir, 'source.3mf'), 'source archive');
  const prepare = f => {
    const directory = path.join(f.stateDir, 'immutable'); fs.mkdirSync(directory, { mode: 0o700 });
    return f.bridge.preparePlate({ inputPath: path.join(f.stateDir, 'source.3mf'), directory,
      recipe: f.command.recipe, printer: f.command.printer, slicerConfig: {} });
  };
  const one = prepare(first); await started;
  const two = prepare(second); await new Promise(resolve => setImmediate(resolve));
  assert.equal(second.prepares, 0, 'another app cannot start a native slicer while the shared one is occupied');
  release(); await Promise.all([one, two]);
  assert.equal(first.prepares, 1); assert.equal(second.prepares, 1);
});

test('journal identity survives restarts and private configuration/state permissions are enforced', t => {
  const f = fixture(t), again = new Journal(f.stateDir);
  assert.equal(again.value.workerId, f.journal.value.workerId);
  assert.equal(fs.statSync(f.journal.file).mode & 0o777, 0o600);
  fs.chmodSync(f.journal.file, 0o644);
  assert.throws(() => new Journal(f.stateDir), /private regular file/);
  const configFile = path.join(f.stateDir, 'config.json'); fs.writeFileSync(configFile, '{}', { mode: 0o600 });
  const linked = path.join(f.stateDir, 'linked.json'); fs.symlinkSync(configFile, linked);
  assert.throws(() => privateJson(linked), /private regular file/);
});

test('a second bridge cannot touch the journal, and releasing an old lock cannot delete its replacement', t => {
  const f = fixture(t), release = acquireBridgeLock(f.stateDir);
  f.journal.record(f.command, 'start_intent');
  const saved = fs.readFileSync(f.journal.file, 'utf8');
  assert.throws(() => { acquireBridgeLock(f.stateDir); new Journal(f.stateDir); }, /lock already exists/);
  assert.equal(fs.readFileSync(f.journal.file, 'utf8'), saved);
  release();
  const replacement = acquireBridgeLock(f.stateDir);
  release();
  assert.equal(fs.existsSync(path.join(f.stateDir, 'bridge.lock')), true);
  replacement();
});

test('polling without explicit cleared-bed commands reports status without preparing or starting prints', async t => {
  const f = fixture(t);
  await f.bridge.tick(); await f.bridge.tick();
  assert.equal(f.starts, 0); assert.equal(f.prepares, 0); assert.equal(f.inspections, 0);
  assert.equal(f.requests.filter(item => item.endpoint.endsWith('/claim')).length, 2);
});

test('preparing one printer does not stop another printer claiming its explicit next job', async t => {
  const first = { id: 'first', printerId: 'printer-one' }, second = { id: 'second', printerId: 'printer-two' };
  const f = fixture(t, { claimed: [first, second] });
  f.bridge.drivers.set('printer-two', f.driver);
  const started = [], releases = [];
  f.bridge.execute = async command => { started.push(command.id); await new Promise(resolve => releases.push(resolve)); };
  await f.bridge.tick(); await f.bridge.tick();
  assert.deepEqual(started, ['first', 'second']);
  assert.equal(f.bridge.inFlight.size, 2);
  releases.forEach(resolve => resolve());
  await Promise.all(f.bridge.inFlight.values());
});

test('disabled printing never claims or starts a command, including a string false setting', async t => {
  const f = fixture(t);
  for (const setting of [false, 'false', undefined]) {
    f.config.printingEnabled = setting; await f.bridge.tick();
    assert.equal(f.starts, 0); assert.equal(f.requests.filter(item => item.endpoint.endsWith('/claim')).length, 0);
  }
});

test('an explicit command checks native-disabled files, uploads, revalidates and fsyncs intent before one LAN start', async t => {
  const f = fixture(t); await f.bridge.execute(f.command);
  assert.equal(f.starts, 1); assert.equal(f.prepares, 1); assert.equal(f.inspections, 1);
  assert.deepEqual(f.events, ['status', 'assertReady', 'download', 'inspect', 'prepare', 'status', 'assertReady', 'upload', 'status', 'validate', 'assertReady',
    'start', 'result:sent', 'status']);
  assert.equal(f.journal.value.commands[f.command.id].phase, 'observed');
  await f.bridge.execute(f.command);
  assert.equal(f.starts, 1); assert.equal(f.results.at(-1).status, 'unknown');
});

function useRealColourValidation(f, hex = 'FF0000FF') {
  Object.assign(f.command.recipe, { colour: 'Red', colourHex: '#FF0000' });
  f.driver.report = { ams: { ams: [{ id: '0', tray: [{ id: '0', tray_type: 'PLA', tray_color: hex }] }] } };
  f.driver.feedEvidenceAt = new Map([['0:0', { materialAt: Date.now(), colourAt: Date.now() }]]);
  const existing = f.driver.assertReady.bind(f.driver);
  f.driver.assertReady = (status, command) => { existing(status, command); BambuLanPrinter.prototype.assertReady.call(f.driver, status, command); };
}

function usePrinterScreenHandoff(f) {
  f.config.printingEnabled = false; f.config.uploadEnabled = true;
  f.command.runId = '11111111-1111-4111-8111-111111111111';
  Object.assign(f.command.recipe, { dispatchMode: 'printer_screen', sku: 'SIDEWINDER-GLK', sourceSha256: 'c'.repeat(64),
    filamentDefinitions: [{ filamentIndex: 1, material: 'PLA', colourHex: '#FF0000', used: true }] });
  f.command.run = { id: f.command.runId, state: 'claimed' };
  f.driver.config.serial = 'SCREEN-PRINTER'; f.driver.config.developerModeConfirmed = false;
  f.driver.status.material = 'PETG'; delete f.driver.status.colourHex;
  f.driver.assertReady = () => { throw new Error('File-only handoff must not validate loaded filament routing'); };
  f.driver.assertUploadReady = (status, command) => {
    f.events.push('assertUploadReady'); BambuLanPrinter.prototype.assertUploadReady.call(f.driver, status, command);
  };
  f.bridge.controller = createPrinterController({ directory: path.join(f.stateDir, 'controller') });
  const prepare = f.bridge.prepare;
  f.bridge.prepare = async args => ({ ...await prepare(args), sourceSha256: f.command.recipe.sourceSha256,
    filamentCount: 1, filamentDefinitions: f.command.recipe.filamentDefinitions });
  const request = f.cloud.request.bind(f.cloud);
  f.cloud.request = async (endpoint, body) => {
    const response = await request(endpoint, body);
    if (endpoint.endsWith('/result') && body.status === 'uploaded') {
      f.command.run.state = 'awaiting_start'; f.command.status = 'uploaded'; f.command.fileName = body.fileName;
    }
    return response;
  };
}

test('printer-screen handoff prepares and uploads once without any automatic print start or loaded-feed check', async t => {
  const f = fixture(t); usePrinterScreenHandoff(f);
  const upload = f.driver.upload.bind(f.driver);
  f.driver.upload = async (...args) => {
    const saved = JSON.parse(fs.readFileSync(f.journal.file));
    assert.equal(saved.commands[f.command.id].phase, 'upload_intent');
    assert.equal(f.bridge.controller.getOwnership({ printerId: f.driver.config.serial }).phase, 'upload_intent');
    return upload(...args);
  };
  await f.bridge.execute(f.command);
  assert.equal(f.starts, 0); assert.equal(f.prepares, 1);
  assert.equal(f.journal.value.commands[f.command.id].phase, 'uploaded');
  assert.equal(f.bridge.controller.getOwnership({ printerId: f.driver.config.serial }).phase, 'uploaded');
  assert.equal(f.results.at(-1).status, 'uploaded');
  assert.equal(f.results.at(-1).fileName, `airtac-SIDEWINDER-GLK--${f.command.runId}.gcode.3mf`);
  const telemetry = f.requests.filter(entry => entry.endpoint.includes('/printers/')).at(-1).body.status;
  assert.equal(telemetry.uploadEnabled, true); assert.equal(telemetry.dispatchEnabled, false);
  await f.bridge.execute(f.command);
  assert.equal(f.events.filter(event => event === 'upload').length, 1); assert.equal(f.starts, 0);
});

test('uploaded files survive bridge and controller restart without retransferring, starting or releasing ownership', async t => {
  const commands = [], f = fixture(t, { recoverCommands: commands }); usePrinterScreenHandoff(f);
  await f.bridge.execute(f.command); commands.push(f.command);
  const controller = createPrinterController({ directory: path.join(f.stateDir, 'controller') });
  const restarted = new FdmBridge({ config: f.config, journal: new Journal(f.stateDir), cloud: f.cloud,
    drivers: f.bridge.drivers, prepare: f.bridge.prepare, inspect: f.bridge.inspect, controller });
  await restarted.recover(); await restarted.report(f.command.printerId, f.driver);
  assert.equal(f.starts, 0); assert.equal(f.events.filter(event => event === 'upload').length, 1);
  assert.equal(controller.getOwnership({ printerId: f.driver.config.serial }).phase, 'uploaded');
  assert.equal(restarted.journal.value.commands[f.command.id].phase, 'uploaded');
  assert.ok(f.results.every(result => result.status === 'uploaded'));
  f.command.run = { id: f.command.runId, state: 'cleared', clearedAt: new Date().toISOString() };
  await restarted.report(f.command.printerId, f.driver);
  assert.equal(controller.getOwnership({ printerId: f.driver.config.serial }), null);
});

test('an uncertain file transfer stays reserved and is never retried after restart', async t => {
  const commands = [], f = fixture(t, { recoverCommands: commands, onUpload: () => { throw new Error('Transfer acknowledgement lost'); } });
  usePrinterScreenHandoff(f); await f.bridge.execute(f.command); commands.push(f.command);
  assert.equal(f.results.at(-1).status, 'unknown'); assert.equal(f.starts, 0);
  assert.equal(f.bridge.controller.getOwnership({ printerId: f.driver.config.serial }).phase, 'upload_intent');
  const restarted = new FdmBridge({ config: f.config, journal: new Journal(f.stateDir), cloud: f.cloud,
    drivers: f.bridge.drivers, controller: f.bridge.controller, log() {} });
  await restarted.recover();
  assert.equal(f.events.filter(event => event === 'upload').length, 1); assert.equal(f.starts, 0);
  assert.equal(f.bridge.controller.getOwnership({ printerId: f.driver.config.serial }).phase, 'upload_intent');
  assert.equal(f.results.at(-1).status, 'unknown');
});

test('durable uploaded journals restore shared ownership before an offline app can lose its printer reservation', t => {
  const f = fixture(t); usePrinterScreenHandoff(f);
  f.journal.record(f.command, 'uploaded', { fileName: printerFileName(f.command) });
  restoreControllerOwnership([{ connection: { id: 'production', name: 'Production' }, bridge: f.bridge }],
    f.bridge.drivers, f.bridge.controller);
  assert.equal(f.bridge.controller.getOwnership({ printerId: f.driver.config.serial }).phase, 'uploaded');
  assert.equal(f.bridge.controller.get({ printerId: f.driver.config.serial, appId: 'development' }).controllerAvailable, false);
  assert.equal(f.starts, 0);
});

test('a wrong selected feed colour fails before downloading, preparing or uploading a job', async t => {
  const f = fixture(t); useRealColourValidation(f, '000000FF');
  await f.bridge.execute(f.command);
  assert.equal(f.prepares, 0); assert.equal(f.starts, 0);
  assert.equal(f.events.includes('download'), false); assert.equal(f.events.includes('upload'), false);
  assert.equal(f.results.at(-1).status, 'failed'); assert.match(f.results.at(-1).error, /Red.*#FF0000/);
});

test('the selected feed colour is rechecked after slicing and before uploading', async t => {
  const f = fixture(t); useRealColourValidation(f);
  const prepare = f.bridge.prepare;
  f.bridge.prepare = async args => { const result = await prepare(args); f.driver.report.ams.ams[0].tray[0].tray_color = '000000FF'; return result; };
  await f.bridge.execute(f.command);
  assert.equal(f.prepares, 1); assert.equal(f.starts, 0); assert.equal(f.events.includes('upload'), false);
  assert.match(f.results.at(-1).error, /Red.*#FF0000/);
  assert.equal(f.journal.value.commands[f.command.id].phase, 'failed');
});

test('a colour change after upload cannot reach the single LAN start intent', async t => {
  const f = fixture(t, { onUpload: ({ driver }) => { driver.report.ams.ams[0].tray[0].tray_color = '000000FF'; } });
  useRealColourValidation(f);
  await f.bridge.execute(f.command);
  assert.equal(f.events.includes('upload'), true); assert.equal(f.starts, 0);
  assert.equal(f.journal.value.commands[f.command.id].phase, 'failed');
  assert.match(f.results.at(-1).error, /Red.*#FF0000/);
});

test('native slicing stays disabled unless exactly true; unsliced input cannot reach preparation or the printer', async t => {
  const f = fixture(t, { hasGcode: false }); f.config.slicer.nativeSlicingEnabled = 'false';
  await f.bridge.execute(f.command);
  assert.equal(f.inspections, 1); assert.equal(f.prepares, 0); assert.equal(f.starts, 0);
  assert.equal(f.results.at(-1).status, 'failed'); assert.match(f.results.at(-1).error, /needs slicing/);
});

test('an order that becomes ineligible before preparation never downloads, slices or starts', async t => {
  const f = fixture(t);
  f.command.canStart = false; f.command.blockReason = 'Order demand changed.';
  await f.bridge.execute(f.command);
  assert.equal(f.starts, 0); assert.equal(f.prepares, 0);
  assert.equal(f.events.includes('download'), false);
  assert.equal(f.results.at(-1).status, 'failed');
  assert.equal(f.results.at(-1).error, 'Order demand changed.');
});

for (const [label, options] of [['download', { downloadError: true }], ['preparation', { prepareError: true }],
  ['cloud clearance', { validationError: true }], ['fresh nozzle', { onUpload: ({ driver }) => { driver.status.nozzleMm = .6; } }]]) {
  test(`${label} failure before intent is failed and never sends a start command`, async t => {
    const f = fixture(t, options); await f.bridge.execute(f.command);
    assert.equal(f.starts, 0); assert.equal(f.results.at(-1).status, 'failed');
    assert.equal(f.journal.value.commands[f.command.id].phase, 'failed');
  });
}

for (const [label, onValidate] of [['global printing', ({ config }) => { config.printingEnabled = false; }],
  ['Developer Mode', ({ driver }) => { driver.config.developerModeConfirmed = false; }]]) {
  test(`${label} switched off after upload is rechecked before start intent`, async t => {
    const f = fixture(t, { onValidate }); await f.bridge.execute(f.command);
    assert.equal(f.starts, 0); assert.equal(f.results.at(-1).status, 'failed');
    assert.equal(f.journal.value.commands[f.command.id].phase, 'failed');
  });
}

test('uncertain LAN sends stay unknown and are never replayed by execute, polling or recovery', async t => {
  const f = fixture(t, { startError: true }); await f.bridge.execute(f.command);
  assert.equal(f.starts, 1); assert.equal(f.journal.value.commands[f.command.id].phase, 'unknown');
  await f.bridge.execute(f.command); await f.bridge.tick();
  assert.equal(f.starts, 1); assert.equal(f.results.at(-1).status, 'unknown');
});

function confirmationWindow(f, duration = 180000) {
  const saved = { confirmationStartedAt: new Date(f.now()).toISOString(),
    confirmationDeadlineAt: new Date(f.now() + duration).toISOString() };
  f.journal.record(f.command, 'sent', saved);
  return saved;
}

test('confirmation uses a three-minute default and only accepts bounded configured windows', t => {
  for (const [configured, expected] of [[undefined, 180000], [10000, 10000], [600000, 600000],
    [9999, 180000], [600001, 180000], [Infinity, 180000], [10000.5, 180000]]) {
    const f = fixture(t, { confirmationTimeoutMs: configured });
    assert.equal(f.bridge.startConfirmationTimeoutMs, expected);
    const window = f.bridge.startConfirmationWindow();
    assert.equal(Date.parse(window.confirmationDeadlineAt) - Date.parse(window.confirmationStartedAt), expected);
  }
});

test('a delayed start remains sent through early idle reports and confirms the matching job without another start', async t => {
  let afterStart = 0;
  const f = fixture(t, { onStart() {}, onStatus({ driver, starts }) {
    if (!starts || ++afterStart < 3) return driver.status;
    return { ...driver.status, state: 'printing', jobKey: 'run-one' };
  } });
  await f.bridge.execute(f.command);
  assert.equal(f.starts, 1);
  assert.equal(afterStart, 3);
  assert.equal(f.journal.value.commands[f.command.id].phase, 'observed');
  assert.equal(f.results.filter(result => result.status === 'sent').length, 1);
  assert.equal(f.results.some(result => result.status === 'unknown'), false);
  assert.ok(f.waits.length >= 2);
  const saved = f.journal.value.commands[f.command.id];
  assert.equal(Date.parse(saved.confirmationDeadlineAt) - Date.parse(saved.confirmationStartedAt), 180000);
});

test('preparing reports with old, empty or generic identities do not prematurely fail confirmation', async t => {
  for (const jobKey of ['prior-run', null, '/data/Metadata/plate_1.gcode']) {
    let reads = 0;
    const f = fixture(t, { onStatus({ driver }) {
      return { ...driver.status, state: 'printing', jobKey: ++reads < 3 ? jobKey : 'run-one' };
    } });
    await f.bridge.waitForPrintStart(f.command, confirmationWindow(f));
    assert.equal(f.journal.value.commands[f.command.id].phase, 'observed');
    assert.equal(reads, 3);
    assert.equal(f.results.some(result => result.status === 'unknown'), false);
    assert.equal(f.starts, 0);
  }
});

test('transient fresh-status and app-report errors are retried within the same confirmation window', async t => {
  let reads = 0;
  const f = fixture(t, { onStatus({ driver }) {
    if (++reads === 1) throw Error('Temporary local status timeout');
    return { ...driver.status, state: 'printing', jobKey: 'run-one' };
  } });
  const request = f.cloud.request.bind(f.cloud); let reports = 0;
  f.cloud.request = async (endpoint, body) => {
    if (endpoint.includes('/printers/') && ++reports === 1) throw Error('Temporary app connection loss');
    return request(endpoint, body);
  };
  await f.bridge.waitForPrintStart(f.command, confirmationWindow(f));
  assert.equal(f.journal.value.commands[f.command.id].phase, 'observed');
  assert.equal(f.results.some(result => result.status === 'unknown'), false);
  assert.ok(f.waits.length >= 2);
  assert.equal(f.starts, 0);
});

test('the complete confirmation deadline expires before an unconfirmed start becomes unknown', async t => {
  const f = fixture(t), began = f.now();
  await f.bridge.waitForPrintStart(f.command, confirmationWindow(f, 10000));
  assert.equal(f.now() - began, 10000);
  assert.equal(f.journal.value.commands[f.command.id].phase, 'unknown');
  assert.equal(f.results.filter(result => result.status === 'unknown').length, 1);
  assert.equal(f.starts, 0);
  assert.ok(f.waits.every(wait => wait <= 2000));
});

test('an explicitly different active job stops confirmation immediately and cannot be accepted as this print', async t => {
  const f = fixture(t);
  f.driver.status = { ...f.driver.status, state: 'printing', jobKey: 'some-other-run' };
  await f.bridge.waitForPrintStart(f.command, confirmationWindow(f));
  assert.equal(f.journal.value.commands[f.command.id].phase, 'unknown');
  assert.equal(f.waits.length, 0);
  assert.equal(f.starts, 0);
});

test('matching paused, finished and failed jobs are observed as their actual states rather than invented printing success', async t => {
  for (const state of ['paused', 'finished', 'failed']) {
    const f = fixture(t);
    f.driver.status = { ...f.driver.status, state, jobKey: f.command.runId };
    await f.bridge.waitForPrintStart(f.command, confirmationWindow(f));
    assert.equal(f.journal.value.commands[f.command.id].phase, 'observed');
    assert.equal(f.results.some(result => result.status === 'running' || result.status === 'unknown'), false);
    const report = f.requests.find(request => request.endpoint.includes('/printers/'));
    assert.equal(report.body.status.state, state);
    assert.equal(f.waits.length, 0);
  }
});

test('an uncertain publish that later produces matching telemetry confirms without resending MQTT', async t => {
  let afterStart = 0;
  const f = fixture(t, { startError: true, onStatus({ driver, starts }) {
    if (!starts || ++afterStart < 3) return driver.status;
    return { ...driver.status, state: 'printing', jobKey: 'run-one' };
  } });
  await f.bridge.execute(f.command);
  assert.equal(f.starts, 1);
  assert.equal(f.journal.value.commands[f.command.id].phase, 'observed');
  assert.equal(f.results.some(result => result.status === 'unknown'), false);
});

test('restart recovery resumes the original confirmation deadline in the background without starting recovered work', async t => {
  const recoverCommands = [], f = fixture(t, { recoverCommands });
  const saved = confirmationWindow(f, 10000);
  f.command.run = { id: f.command.runId, state: 'sent', ...saved };
  recoverCommands.push(f.command);
  f.advance(8000);
  const restarted = new FdmBridge({ config: f.config, journal: new Journal(f.stateDir), cloud: f.cloud,
    drivers: f.bridge.drivers, now: f.now, wait: f.wait, log() {} });
  await restarted.recover();
  await Promise.all([...restarted.inFlight.values()]);
  assert.equal(f.now(), Date.parse(saved.confirmationDeadlineAt));
  assert.equal(f.starts, 0); assert.equal(f.prepares, 0);
  assert.equal(restarted.journal.value.commands[f.command.id].confirmationDeadlineAt, saved.confirmationDeadlineAt);
  assert.equal(restarted.journal.value.commands[f.command.id].phase, 'unknown');
  assert.equal(f.results.filter(result => result.status === 'unknown').length, 1);
});

test('restart can observe the requested print during its saved confirmation window without another LAN start', async t => {
  const recoverCommands = [], f = fixture(t, { recoverCommands });
  const saved = confirmationWindow(f);
  f.command.run = { id: f.command.runId, state: 'sent', ...saved };
  recoverCommands.push(f.command);
  f.driver.status = { ...f.driver.status, state: 'printing', jobKey: f.command.runId };
  const restarted = new FdmBridge({ config: f.config, journal: new Journal(f.stateDir), cloud: f.cloud,
    drivers: f.bridge.drivers, now: f.now, wait: f.wait, log() {} });
  await restarted.recover(); await Promise.all([...restarted.inFlight.values()]);
  assert.equal(restarted.journal.value.commands[f.command.id].phase, 'observed');
  assert.equal(f.results.some(result => result.status === 'unknown'), false);
  assert.equal(f.starts, 0); assert.equal(f.prepares, 0);
});

test('restart recovery distinguishes preparation from durable intent and never starts recovered work', async t => {
  const base = { printerId: 'printer-one', runId: 'run-recovery', run: { state: 'queued' } };
  const commands = ['preparing', 'start_intent', 'sent', 'unknown', 'missing', 'running'].map((phase, index) =>
    ({ ...base, id: `recovery-${index}`, phase, run: { state: phase === 'running' ? 'running' : 'queued' } }));
  const f = fixture(t, { recoverCommands: commands });
  for (const command of commands) if (command.phase !== 'missing') f.journal.record(command, command.phase);
  await f.bridge.recover();
  assert.deepEqual(f.results.map(result => result.status), ['failed', 'unknown', 'unknown', 'unknown', 'unknown']);
  assert.equal(f.journal.value.commands[commands[0].id].phase, 'failed'); assert.equal(f.starts, 0); assert.equal(f.prepares, 0);
  assert.equal(f.journal.value.commands[commands[5].id].phase, 'running');
});

test('the bridge refuses to resend an intent whose cloud acknowledgement was lost', async t => {
  const f = fixture(t); f.journal.record(f.command, 'start_intent');
  await f.bridge.execute(f.command);
  assert.equal(f.starts, 0); assert.equal(f.prepares, 0); assert.equal(f.results[0].status, 'unknown');
});

function uploadedStartFixture(t, options = {}) {
  const f = fixture(t, options), runId = f.command.runId;
  f.driver.config.serial = 'UPLOADED-PRINTER';
  f.bridge.controller = createPrinterController({ directory: path.join(f.stateDir, 'controller') });
  const lease = f.bridge.controller.acquire({ printerId: f.driver.config.serial, appId: f.bridge.appId,
    label: f.bridge.appName, commandId: f.command.id, runId });
  f.bridge.controller.markUploadIntent(lease); f.bridge.controller.markUploaded(lease);
  const directory = path.join(f.stateDir, runId); fs.mkdirSync(directory, { mode: 0o700 });
  fs.writeFileSync(path.join(directory, 'source.3mf'), 'source archive');
  fs.writeFileSync(path.join(directory, 'prepared.gcode.3mf'), 'verified archive');
  const sha256 = value => crypto.createHash('sha256').update(value).digest('hex');
  f.command.startUploaded = true; f.command.fileName = `airtac-${runId}.gcode.3mf`;
  Object.assign(f.command.recipe, { dispatchMode: 'lan_start', startUploaded: true, mode: 'single_colour', routingSource: 'reported',
    colourHex: '#000000', sourceSha256: sha256('source archive'),
    filamentDefinitions: [{ filamentIndex: 1, material: 'PLA', colourHex: '#000000', used: true }] });
  f.journal.record({ ...f.command, recipe: { ...f.command.recipe, dispatchMode: 'printer_screen' } }, 'uploaded',
    { fileName: f.command.fileName, sha256: sha256('verified archive') });
  const inspection = { hasGcode: true, platePath: 'Metadata/plate_1.gcode',
    project: { filament_type: ['PLA'], filament_colour: ['#000000'] }, slice: {}, headers: {},
    sliceMaterials: [{ id: '1', type: 'PLA', color: '#000000' }] };
  f.bridge.inspect = async () => { f.events.push('inspect-saved'); return inspection; };
  f.driver.verifyUploadedFile = async (file, name) => {
    f.events.push('verify-remote');
    assert.equal(file, path.join(directory, 'prepared.gcode.3mf')); assert.equal(name, f.command.fileName);
    if (options.remoteChanged) throw Object.assign(new Error('Remote file changed'), { code: 'FDM_SOURCE_CHANGED' });
    return true;
  };
  return { ...f, original: f, directory };
}

test('an explicit uploaded-file command starts the same reserved plate once without downloading, preparing or uploading again', async t => {
  const f = uploadedStartFixture(t);
  await f.bridge.execute(f.command);
  assert.equal(f.original.starts, 1); assert.equal(f.original.prepares, 0);
  assert.equal(f.journal.value.commands[f.command.id].phase, 'observed');
  assert.equal(f.bridge.controller.getOwnership({ printerId: f.driver.config.serial }).phase, 'start_intent');
  assert.ok(f.events.includes('verify-remote'));
  assert.ok(!f.events.includes('download') && !f.events.includes('prepare') && !f.events.includes('upload'));
  assert.ok(f.events.indexOf('verify-remote') < f.events.indexOf('validate'));
  await f.bridge.execute(f.command);
  assert.equal(f.original.starts, 1); assert.equal(f.results.at(-1).status, 'unknown');
});

function legacyUploadedUsage(f, { declared = [null, null], actual = [2] } = {}) {
  f.command.recipe.mode = 'multi_colour'; f.command.recipe.routingSource = 'operator';
  f.command.recipe.filamentDefinitions = declared.map((used, index) => ({ filamentIndex: index + 1,
    material: 'PLA', colourHex: index ? '#FF0000' : '#000000', used }));
  f.command.recipe.filamentSlots = declared.map((_, index) => ({ amsId: 0, slotId: index }));
  f.command.recipe.filamentRouting = f.command.recipe.filamentDefinitions.map((definition, index) => ({
    filamentIndex: definition.filamentIndex, material: definition.material, colourHex: definition.colourHex,
    amsId: 0, slotId: index }));
  const source = { hasGcode: false, platePath: 'Metadata/plate_1.gcode',
    project: { filament_type: ['PLA', 'PLA'], filament_colour: ['#000000', '#FF0000'] },
    slice: {}, headers: {}, sliceMaterials: [], unslicedUsedFilamentIndices: actual };
  const prepared = { ...source, hasGcode: true, sliceMaterials: [{ id: '2', type: 'PLA', color: '#FF0000' }] };
  f.bridge.inspect = async file => { f.events.push('inspect-saved'); return file.endsWith('source.3mf') ? source : prepared; };
  return { source, prepared };
}

test('legacy uploaded palettes can gain proven usage without changing their frozen explicit feed assignments', async t => {
  const f = uploadedStartFixture(t); legacyUploadedUsage(f);
  const frozenRecipe = JSON.parse(JSON.stringify(f.command.recipe));
  let startPayload;
  const start = f.driver.start.bind(f.driver);
  f.driver.start = async payload => { startPayload = payload; return start(payload); };
  await f.bridge.execute(f.command);
  assert.equal(f.original.starts, 1); assert.equal(f.journal.value.commands[f.command.id].phase, 'observed');
  assert.deepEqual(f.command.recipe, frozenRecipe, 'inference never edits the already-uploaded immutable recipe');
  assert.deepEqual(startPayload.print.ams_mapping, [0, 1], 'every old palette ID keeps its explicitly reviewed physical slot');
  assert.ok(!f.events.some(event => ['upload', 'download', 'prepare'].includes(event)));
});

test('uploaded usage compatibility never relaxes known usage or the rest of the inspected palette identity', async t => {
  const cases = {
    'known usage cannot become unknown': f => legacyUploadedUsage(f, { declared: [false, true], actual: null }),
    'known true cannot become false': f => legacyUploadedUsage(f, { declared: [true, false], actual: [2] }),
    'known false cannot become true': f => legacyUploadedUsage(f, { declared: [false, true], actual: [1] }),
    'palette colour remains exact': f => { const data = legacyUploadedUsage(f); data.source.project.filament_colour[0] = '#00FF00'; },
    'palette material remains exact': f => { const data = legacyUploadedUsage(f); data.source.project.filament_type[0] = 'PETG'; },
    'palette extruder remains exact': f => { const data = legacyUploadedUsage(f); data.source.slice.filament_maps = '1;2'; },
    'palette size remains exact': f => { const data = legacyUploadedUsage(f); data.source.project = { filament_type: ['PLA'], filament_colour: ['#000000'] }; data.source.unslicedUsedFilamentIndices = [1]; },
    'all old palette slots remain mapped': f => { legacyUploadedUsage(f); f.command.recipe.filamentSlots.pop(); f.command.recipe.filamentRouting.pop(); },
  };
  for (const [name, change] of Object.entries(cases)) {
    const f = uploadedStartFixture(t); change(f);
    await f.bridge.execute(f.command);
    assert.equal(f.original.starts, 0, name); assert.equal(f.results.at(-1).status, 'failed', name);
    assert.equal(f.bridge.controller.getOwnership({ printerId: f.driver.config.serial }).phase, 'uploaded', name);
    assert.ok(!f.events.some(event => ['upload', 'download', 'prepare'].includes(event)), name);
  }
});

test('uploaded-file starts wait through preparation reports without another file transfer or start attempt', async t => {
  let afterStart = 0;
  const f = uploadedStartFixture(t, { onStart() {}, onStatus({ driver, starts }) {
    if (!starts || ++afterStart < 3) return driver.status;
    return { ...driver.status, state: 'printing', jobKey: 'run-one' };
  } });
  await f.bridge.execute(f.command);
  assert.equal(f.original.starts, 1);
  assert.equal(afterStart, 3);
  assert.equal(f.journal.value.commands[f.command.id].phase, 'observed');
  assert.equal(f.results.some(result => result.status === 'unknown'), false);
  assert.equal(f.events.some(event => ['upload', 'download', 'prepare'].includes(event)), false);
  assert.equal(f.events.filter(event => event === 'verify-remote').length, 1);
});

test('uploaded-file starts stop before MQTT if remote bytes or saved local source changed', async t => {
  for (const failure of ['remote', 'source', 'prepared', 'disabled']) {
    const f = uploadedStartFixture(t, { remoteChanged: failure === 'remote' });
    if (failure === 'source') fs.appendFileSync(path.join(f.directory, 'source.3mf'), 'changed');
    if (failure === 'prepared') fs.appendFileSync(path.join(f.directory, 'prepared.gcode.3mf'), 'changed');
    if (failure === 'disabled') f.config.printingEnabled = false;
    await f.bridge.execute(f.command);
    assert.equal(f.original.starts, 0); assert.equal(f.results.at(-1).status, 'failed');
    assert.equal(f.bridge.controller.getOwnership({ printerId: f.driver.config.serial }).phase, 'uploaded');
    assert.ok(!f.events.includes('upload') && !f.events.includes('download'));
  }
});

test('an uncertain uploaded-file MQTT start is never repeated, including after bridge recovery', async t => {
  const recoverCommands = [], f = uploadedStartFixture(t, { startError: true, recoverCommands });
  await f.bridge.execute(f.command);
  assert.equal(f.original.starts, 1); assert.equal(f.results.at(-1).status, 'unknown');
  assert.equal(f.bridge.controller.getOwnership({ printerId: f.driver.config.serial }).phase, 'start_intent');
  recoverCommands.push(f.command);
  const restarted = new FdmBridge({ config: f.config, journal: new Journal(f.stateDir), cloud: f.cloud,
    drivers: f.bridge.drivers, controller: f.bridge.controller, log() {} });
  await restarted.recover(); await restarted.execute(f.command);
  assert.equal(f.original.starts, 1); assert.equal(f.events.filter(event => event === 'verify-remote').length, 1);
});

test('cloud credentials are scoped to a trusted origin and redirects are never followed', async () => {
  const token = `fdmb_${'a'.repeat(43)}`, calls = [];
  const cloud = cloudClient({ appUrl: 'https://scan.example/', token }, async (url, options) => {
    calls.push({ url: String(url), options });
    return { ok: true, json: async () => ({ success: true }) };
  });
  await cloud.request('/api/fdm/bridge/config');
  assert.equal(calls[0].options.redirect, 'error'); assert.equal(calls[0].options.headers.Authorization, `Bearer ${token}`);
  await assert.rejects(cloud.request('https://other.example/collect'), /origin|endpoint/i);
  assert.equal(calls.length, 1);
  assert.throws(() => cloudClient({ appUrl: 'http://scan.example/', token }), /HTTPS/);
  assert.throws(() => cloudClient({ appUrl: 'https://scan.example/path', token }), /origin/);
});
