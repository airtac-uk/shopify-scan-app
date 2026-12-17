const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { execFileSync } = require('node:child_process');
const Database = require('better-sqlite3');
const { createFdmDispatchStore } = require('../fdmDispatchStore');
const { inspectFdmArchive, getFdmFilamentDefinitions } = require('../fdmSlicer');
const { FdmBridge, Journal } = require('../../deploy/fdm-bridge/bridge');
const { createPrinterController } = require('../../deploy/fdm-bridge/controller');
const { BambuLanPrinter, normalizeStatus } = require('../../deploy/fdm-bridge/bambuLan');

async function fixture(t, { printingEnabled = true, uncertainStart = false } = {}) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'fdm-autostart-integration-')));
  fs.chmodSync(root, 0o700); t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const source = path.join(root, 'source.3mf');
  execFileSync('python3', ['-I', '-c', String.raw`
import sys,zipfile,json
with zipfile.ZipFile(sys.argv[1],'w') as z:
 z.writestr('Metadata/project_settings.config',json.dumps({'printer_model':'Bambu Lab X1 Carbon','printer_settings_id':'Bambu Lab X1 Carbon 0.4 nozzle','nozzle_diameter':['0.4'],'filament_type':['PLA']*4,'filament_colour':['#000000','#800080','#008000','#FFFFFF']}))
 z.writestr('Metadata/plate_1.gcode','; printer_model = Bambu Lab X1 Carbon\n; nozzle_diameter = 0.4\n; filament_type = PLA;PLA;PLA;PLA\n; filament_colour = #000000;#800080;#008000;#FFFFFF\nG1 X1 Y1\n')
 z.writestr('Metadata/slice_info.config','<config><plate><metadata key="index" value="1"/><metadata key="printer_model_id" value="BL-P001"/><metadata key="nozzle_diameters" value="0.4"/><metadata key="filament_maps" value="1 1 1 1"/><filament id="1" type="PLA" color="#000000"/></plate></config>')
`, source]);
  const db = new Database(':memory:'); t.after(() => db.close());
  db.exec(`CREATE TABLE print_queue_items (
    id INTEGER PRIMARY KEY,shop TEXT,queueKey TEXT,sourceType TEXT,sku TEXT,rootSku TEXT,parentSku TEXT,title TEXT,typeRaw TEXT,
    location TEXT,quantity INTEGER,stageKey TEXT,childItemsJson TEXT,customFileName TEXT,customFileUrl TEXT,notes TEXT,
    createdBy TEXT,createdAt TEXT,updatedAt TEXT,completedAt TEXT,putAwayAt TEXT,removedAt TEXT,isRework INTEGER DEFAULT 0)`);
  const shop = 'autostart-integration', bridgeId = 'workshop', printerId = 'x1c';
  const store = createFdmDispatchStore(db);
  store.createFdmBridge({ shop, id: bridgeId, name: 'Workshop' });
  store.saveFdmPrinter({ shop, id: printerId, name: 'X1C', model: 'X1C', nozzleMm: .4, material: 'PLA', bridgeId, enabled: true });
  const recipe = store.saveFdmRecipe({ shop, id: 'single-part', sku: 'SIDEWINDER-GLK', sourceFileName: 'source.3mf',
    sourceFileUrl: 'https://drive.google.com/file/d/autostart-fixture-file/view', quantityPerPlate: 1,
    compatibleModels: ['X1C'], nozzleMm: .4, material: 'PLA', processProfile: '@workshop-default',
    filamentProfile: '@workshop-default', plateIndex: 1 });
  const definitions = getFdmFilamentDefinitions(await inspectFdmArchive(source, { plateIndex: 1 }));
  assert.deepEqual(definitions.map(entry => entry.used), [true, false, false, false]);
  store.saveFdmRecipeInspection({ shop, recipeId: recipe.id, recipeRevision: recipe.revision,
    sourceFileUrl: recipe.sourceFileUrl, plateIndex: 1,
    sourceSha256: crypto.createHash('sha256').update(fs.readFileSync(source)).digest('hex'), filamentDefinitions: definitions });
  db.prepare(`INSERT INTO print_queue_items(shop,id,queueKey,sourceType,sku,rootSku,title,typeRaw,quantity,stageKey,childItemsJson,createdAt,updatedAt)
    VALUES(?,1,'fdm','catalog','SIDEWINDER-GLK','SIDEWINDER-GLK','Sidewinder','FDM',2,'needs_printed','[]',?,?)`)
    .run(shop, new Date().toISOString(), new Date().toISOString());
  const controller = createPrinterController({ directory: path.join(root, 'controller') });
  const config = { stateDir: path.join(root, 'state'), printingEnabled, uploadEnabled: true, slicer: { nativeSlicingEnabled: false } };
  const counts = { uploads: 0, starts: 0, downloads: 0, verified: 0 }, remote = new Map();
  // Model separate MQTT observations with a small transport delay. Real-time
  // calls can share a millisecond, which the store correctly rejects as old.
  let observedAt = Date.now() - 1000;
  const raw = { gcode_state: 'IDLE', nozzle_diameter: '0.4',
    ams: { ams: [{ id: '0', tray: [{ id: '3', tray_type: 'PLA', tray_color: '000000FF' }] }] } };
  const driver = { config: { id: printerId, model: 'X1C', serial: 'MOCKX1C123456', developerModeConfirmed: true,
    filamentSlots: [{ amsId: 0, slotId: 3 }] }, report: raw, feedEvidenceAt: new Map(),
    async freshStatus() {
      this.feedEvidenceAt.set('0:3', { materialAt: Date.now(), colourAt: Date.now() });
      observedAt = Math.max(observedAt + 1, Date.now() - 1000);
      return normalizeStatus(raw, new Date(observedAt).toISOString(), this.config, this.feedEvidenceAt);
    },
    assertUploadReady(status, command) { return BambuLanPrinter.prototype.assertUploadReady.call(this, status, command); },
    assertReady(status, command) { return BambuLanPrinter.prototype.assertReady.call(this, status, command); },
    async upload(file, name) { counts.uploads++; counts.fileName = name; remote.set(name, fs.readFileSync(file)); },
    async verifyUploadedFile(file, name) {
      counts.verified++; assert.ok(remote.has(name), 'the exact uploaded file must still exist');
      assert.deepEqual(remote.get(name), fs.readFileSync(file), 'uploaded bytes must match the immutable prepared file'); return true;
    },
    async start(payload) {
      counts.starts++; counts.payload = payload;
      assert.equal(payload.print.command, 'project_file');
      assert.deepEqual(payload.print.ams_mapping, [3, 3, 3, 3], 'only the used black filament needs a loaded feed');
      if (uncertainStart) throw Error('Mock uncertain MQTT delivery');
      // X1C reports the archive's generic inner path alongside our exact job
      // UUID. The inner path must not hide the unique subtask identity.
      Object.assign(raw, { gcode_state: 'RUNNING', subtask_name: payload.print.subtask_name, gcode_file: '/data/Metadata/plate_1.gcode' });
    } };
  const cloud = {
    async download(_endpoint, file) { counts.downloads++; fs.copyFileSync(source, file); },
    async request(endpoint, body) {
      const url = new URL(endpoint, 'http://fixture'), pathname = url.pathname;
      if (pathname.endsWith('/status')) return store.reportFdmPrinter({ shop, printerId, status: body.status });
      const auth = { shop, bridgeId, workerId: body?.workerId || url.searchParams.get('workerId') };
      if (pathname.endsWith('/commands/claim')) return { command: store.claimFdmCommand(auth) };
      if (pathname.endsWith('/bridge/restart')) return store.failFdmBridgePendingCommands(auth);
      if (pathname.endsWith('/commands')) return { commands: store.listFdmBridgeCommands(auth) };
      const match = /\/commands\/([^/]+)(?:\/(validate|result))?$/.exec(pathname);
      assert.ok(match, `Unknown fixture endpoint ${pathname}`);
      const args = { ...auth, id: match[1] };
      if (match[2] === 'result') return { command: store.markFdmCommand({ ...args, ...body }) };
      if (match[2] === 'validate') return { command: store.validateFdmCommandForStart(args) };
      return { command: store.getFdmBridgeCommand(args) };
    },
  };
  let confirmationClock = Date.now();
  const makeBridge = () => new FdmBridge({ config, journal: new Journal(config.stateDir), cloud, controller,
    now: () => confirmationClock, wait: async milliseconds => { confirmationClock += milliseconds; },
    drivers: new Map([[printerId, driver]]), appId: 'development', appName: 'Development', log: () => {} });
  const dashboard = () => store.getFdmDashboard({ shop });
  const review = () => store.getFdmNextJobReview({ shop, printerId });
  const send = (startAutomatically = true) => store.requestFdmSendNext({ shop, printerId, startAutomatically,
    expectedCycle: dashboard().printers[0].cycleId, idempotencyKey: crypto.randomUUID(), userId: 'Operator' });
  const startUploaded = (idempotencyKey = crypto.randomUUID()) => store.requestFdmStartUploaded({ shop, printerId,
    runId: dashboard().printers[0].activeRun.id, expectedCycle: dashboard().printers[0].cycleId,
    idempotencyKey, expectedFingerprint: review().startUploaded.fingerprint, userId: 'Operator' });
  const tick = async bridge => { await bridge.tick(); await Promise.all([...bridge.inFlight.values()]); };
  const bridge = makeBridge(); await bridge.report(printerId, driver);
  return { store, db, shop, printerId, driver, controller, bridge, makeBridge, config, counts, raw, remote,
    dashboard, review, send, startUploaded, tick };
}

test('one explicit request prepares and starts the matching black plate once without a filament checklist', async t => {
  const f = await fixture(t), queued = f.send();
  assert.equal(queued.run.recipe.dispatchMode, 'lan_start');
  await f.tick(f.bridge);
  assert.equal(f.counts.uploads, 1); assert.equal(f.counts.starts, 1); assert.equal(f.counts.downloads, 1);
  assert.equal(f.dashboard().runs[0].state, 'running');
  assert.equal(f.counts.payload.print.subtask_name, queued.run.id);
  assert.equal(f.store.getFdmProgress({ shop: f.shop, id: 1 }).good, 0);
  await f.store.reportFdmPrinter({ shop: f.shop, printerId: f.printerId,
    status: { ...await f.driver.freshStatus(), jobKey: '/data/Metadata/plate_1.gcode' } });
  assert.equal(f.dashboard().runs[0].state, 'unknown');
  await f.bridge.report(f.printerId, f.driver);
  assert.equal(f.dashboard().runs[0].state, 'running', 'matching unique telemetry resolves the earlier generic-path uncertainty');
  assert.equal(f.dashboard().runs[0].error, null, 'confirmed printing clears the obsolete uncertainty warning');
  const restarted = f.makeBridge(); await restarted.recover(); await f.tick(restarted);
  assert.equal(f.counts.starts, 1); assert.equal(f.counts.uploads, 1);
});

test('an explicit failed-print retry releases the old controller lease and starts a new copy of the same job once', async t => {
  const f = await fixture(t), original = f.send();
  await f.tick(f.bridge);
  Object.assign(f.raw, { gcode_state: 'FAILED' });
  await f.bridge.report(f.printerId, f.driver);
  const stopped = f.dashboard().printers[0];
  assert.equal(stopped.activeRun.state, 'failed');
  assert.equal(stopped.canReportFailure, true);
  const input = { shop: f.shop, printerId: f.printerId, runId: original.run.id,
    expectedCycle: stopped.cycleId, idempotencyKey: crypto.randomUUID(), userId: 'Operator',
    goodQuantity: 0, bedClear: true, action: 'retry', reason: 'Plate did not adhere' };
  const retry = f.store.reportFdmRunFailure(input);
  assert.notEqual(retry.run.id, original.run.id);
  assert.equal(retry.run.printerId, original.run.printerId);
  assert.equal(retry.run.retryOfRunId, original.run.id);
  assert.equal(retry.failedRun.failedBy, 'Operator');
  assert.deepEqual(retry.run.allocations, original.run.allocations);
  assert.equal(f.counts.starts, 1, 'recording the explicit request does not bypass the bridge');
  await f.tick(f.bridge);
  assert.equal(f.dashboard().printers[0].activeRun.state, 'running');
  assert.equal(f.counts.starts, 2);
  assert.equal(f.counts.payload.print.subtask_name, retry.run.id);
  assert.equal(f.store.reportFdmRunFailure(input).replayed, true);
  const restarted = f.makeBridge(); await restarted.recover(); await f.tick(restarted);
  assert.equal(f.counts.starts, 2, 'replayed requests and bridge restarts cannot start another retry');
  const progress = f.store.getFdmProgress({ shop: f.shop, id: 1 });
  assert.equal(progress.good, 0); assert.equal(progress.reserved, 1);
});

test('an uploaded plate starts with the same reservation and file, without another upload or preparation', async t => {
  const f = await fixture(t, { printingEnabled: false }), uploaded = f.send(false);
  await f.tick(f.bridge);
  assert.equal(f.dashboard().runs[0].state, 'awaiting_start'); assert.equal(f.counts.starts, 0);
  f.config.printingEnabled = true; await f.bridge.report(f.printerId, f.driver);
  const key = crypto.randomUUID(), accepted = f.startUploaded(key);
  assert.equal(accepted.run.id, uploaded.run.id); assert.equal(accepted.command.id, uploaded.command.id);
  await f.tick(f.bridge);
  assert.equal(f.counts.uploads, 1); assert.equal(f.counts.downloads, 1); assert.equal(f.counts.starts, 1);
  assert.equal(f.counts.verified, 1); assert.equal(f.dashboard().runs[0].state, 'running');
  assert.equal(f.db.prepare('SELECT count(*) AS n FROM fdm_runs').get().n, 1);
  assert.equal(f.store.getFdmProgress({ shop: f.shop, id: 1 }).reserved, 1);
  const restarted = f.makeBridge(); await restarted.recover(); await f.tick(restarted);
  assert.equal(f.counts.starts, 1); assert.equal(f.counts.uploads, 1);
});

test('an uncertain start of an uploaded plate is never issued again after controller restart', async t => {
  const f = await fixture(t, { printingEnabled: false, uncertainStart: true }); f.send(false); await f.tick(f.bridge);
  f.config.printingEnabled = true; await f.bridge.report(f.printerId, f.driver);
  f.startUploaded(); await f.tick(f.bridge);
  assert.equal(f.counts.starts, 1); assert.equal(f.dashboard().runs[0].state, 'unknown');
  const restarted = f.makeBridge(); await restarted.recover(); await f.tick(restarted);
  assert.equal(f.counts.starts, 1); assert.equal(f.counts.uploads, 1);
  assert.equal(f.store.getFdmProgress({ shop: f.shop, id: 1 }).good, 0);
});
