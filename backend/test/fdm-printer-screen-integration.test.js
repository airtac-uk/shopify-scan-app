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

async function fixture(t, { uploadError = false } = {}) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'fdm-screen-integration-'))); fs.chmodSync(root, 0o700);
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const source = path.join(root, 'source.3mf');
  execFileSync('python3', ['-I', '-c', String.raw`
import sys,zipfile,json
with zipfile.ZipFile(sys.argv[1],'w') as z:
 z.writestr('Metadata/project_settings.config',json.dumps({'printer_model':'Bambu Lab X1 Carbon','printer_settings_id':'Bambu Lab X1 Carbon 0.4 nozzle','nozzle_diameter':['0.4'],'filament_type':['PLA'],'filament_colour':['#000000']}))
 z.writestr('Metadata/plate_1.gcode','; printer_model = Bambu Lab X1 Carbon\n; nozzle_diameter = 0.4\n; filament_type = PLA\n; filament_colour = #000000\nG1 X1 Y1\n')
 z.writestr('Metadata/slice_info.config','<config><plate><metadata key="index" value="1"/><metadata key="printer_model_id" value="BL-P001"/><metadata key="nozzle_diameters" value="0.4"/><metadata key="filament_maps" value="1"/><filament id="1" type="PLA" color="#000000"/></plate></config>')
`, source]);
  const db = new Database(':memory:'); t.after(() => db.close());
  db.exec(`CREATE TABLE print_queue_items (
    id INTEGER PRIMARY KEY,shop TEXT,queueKey TEXT,sourceType TEXT,sku TEXT,rootSku TEXT,parentSku TEXT,title TEXT,typeRaw TEXT,
    location TEXT,quantity INTEGER,stageKey TEXT,childItemsJson TEXT,customFileName TEXT,customFileUrl TEXT,notes TEXT,
    createdBy TEXT,createdAt TEXT,updatedAt TEXT,completedAt TEXT,putAwayAt TEXT,removedAt TEXT,isRework INTEGER DEFAULT 0)`);
  const shop = 'screen-integration', bridgeId = 'workshop', printerId = 'x1c';
  const store = createFdmDispatchStore(db);
  store.createFdmBridge({ shop, id: bridgeId, name: 'Workshop' });
  store.saveFdmPrinter({ shop, id: printerId, name: 'X1C', model: 'X1C', nozzleMm: .4, material: 'PLA', bridgeId, enabled: true });
  const recipe = store.saveFdmRecipe({ shop, id: 'single-part', sku: 'SIDEWINDER-GLK', sourceFileName: 'source.3mf',
    sourceFileUrl: 'https://drive.google.com/file/d/screen-fixture-file/view', quantityPerPlate: 1,
    compatibleModels: ['X1C'], nozzleMm: .4, material: 'PLA', processProfile: '@workshop-default',
    filamentProfile: '@workshop-default', plateIndex: 1 });
  store.saveFdmRecipeInspection({ shop, recipeId: recipe.id, recipeRevision: recipe.revision,
    sourceFileUrl: recipe.sourceFileUrl, plateIndex: 1, sourceSha256: crypto.createHash('sha256').update(fs.readFileSync(source)).digest('hex'),
    filamentDefinitions: getFdmFilamentDefinitions(await inspectFdmArchive(source, { plateIndex: 1 })) });
  db.prepare(`INSERT INTO print_queue_items(shop,id,queueKey,sourceType,sku,rootSku,title,typeRaw,quantity,stageKey,childItemsJson,createdAt,updatedAt)
    VALUES(?,1,'fdm','catalog','SIDEWINDER-GLK','SIDEWINDER-GLK','Sidewinder','FDM',2,'needs_printed','[]',?,?)`)
    .run(shop, new Date().toISOString(), new Date().toISOString());
  const controller = createPrinterController({ directory: path.join(root, 'controller') });
  const config = { stateDir: path.join(root, 'state'), printingEnabled: false, uploadEnabled: true, slicer: { nativeSlicingEnabled: false } };
  const counts = { uploads: 0, starts: 0 }, raw = { gcode_state: 'IDLE', nozzle_diameter: '0.4' };
  const driver = { config: { id: printerId, model: 'X1C', serial: 'MOCKX1C123456', developerModeConfirmed: false },
    async freshStatus() { return normalizeStatus(raw, new Date().toISOString(), this.config); },
    assertUploadReady(status, command) { return BambuLanPrinter.prototype.assertUploadReady.call(this, status, command); },
    async upload(file, name) { counts.uploads++; assert.ok(fs.statSync(file).size > 0); counts.fileName = name; if (uploadError) throw Error('Mock interrupted transfer'); },
    async start() { counts.starts++; throw Error('A printer-screen request must never publish a start'); } };
  const cloud = {
    async download(_endpoint, file) { fs.copyFileSync(source, file); },
    async request(endpoint, body) {
      const url = new URL(endpoint, 'http://fixture'); const pathname = url.pathname;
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
  const makeBridge = () => new FdmBridge({ config, journal: new Journal(config.stateDir), cloud, controller,
    drivers: new Map([[printerId, driver]]), appId: 'development', appName: 'Development', log: () => {} });
  const dashboard = () => store.getFdmDashboard({ shop });
  const send = () => store.requestFdmSendNext({ shop, printerId, expectedCycle: dashboard().printers[0].cycleId,
    idempotencyKey: crypto.randomUUID(), userId: 'Operator' });
  const tick = async bridge => { await bridge.tick(); await Promise.all([...bridge.inFlight.values()]); };
  const bridge = makeBridge(); await bridge.report(printerId, driver);
  return { store, shop, printerId, driver, controller, bridge, makeBridge, counts, raw, dashboard, send, tick };
}

test('real store and file preparation hand off once, survive restart and credit only the matching touchscreen print', async t => {
  const f = await fixture(t); const queued = f.send();
  assert.equal(queued.run.recipe.dispatchMode, 'printer_screen');
  await f.tick(f.bridge);
  assert.equal(f.counts.starts, 0); assert.equal(f.counts.uploads, 1);
  assert.match(f.counts.fileName, /^airtac-SIDEWINDER-GLK--[a-f0-9-]+\.gcode\.3mf$/);
  assert.equal(f.dashboard().runs[0].state, 'awaiting_start');
  assert.equal(f.store.getFdmProgress({ shop: f.shop, id: 1 }).good, 0);
  const restarted = f.makeBridge(); await restarted.recover(); await f.tick(restarted);
  assert.equal(f.counts.uploads, 1, 'restart acknowledges the existing file without retransferring');
  assert.equal(f.controller.getOwnership({ printerId: f.driver.config.serial }).phase, 'uploaded');
  Object.assign(f.raw, { gcode_state: 'RUNNING', task_name: 'Original generic project name', gcode_file: `cache/${f.counts.fileName}` });
  await restarted.report(f.printerId, f.driver);
  assert.equal(f.dashboard().runs[0].state, 'running');
  f.raw.gcode_state = 'FINISH'; await restarted.report(f.printerId, f.driver);
  assert.equal(f.dashboard().runs[0].state, 'finished');
  const next = f.send();
  assert.ok(next.command);
  assert.equal(f.store.getFdmProgress({ shop: f.shop, id: 1 }).good, 1);
  await f.tick(restarted);
  assert.equal(f.counts.uploads, 2); assert.equal(f.counts.starts, 0);
});

test('an interrupted transfer holds ownership and is not resent or credited after restart', async t => {
  const f = await fixture(t, { uploadError: true }); f.send(); await f.tick(f.bridge);
  assert.equal(f.dashboard().runs[0].state, 'unknown');
  assert.equal(f.controller.getOwnership({ printerId: f.driver.config.serial }).phase, 'upload_intent');
  const restarted = f.makeBridge(); await restarted.recover(); await f.tick(restarted);
  assert.equal(f.counts.uploads, 1); assert.equal(f.counts.starts, 0);
  assert.equal(f.store.getFdmProgress({ shop: f.shop, id: 1 }).good, 0);
});
