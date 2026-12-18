const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const Database = require('better-sqlite3');
const { createPrintOrientationRequestStore } = require('../printOrientationRequests');
const { getPrintPartOrientationStatus } = require('../preformBuildService');
const routesSource = fs.readFileSync(path.join(__dirname, '../routes.js'), 'utf8');
const clientSource = fs.readFileSync(path.join(__dirname, '../../frontend/public/js/print-config.js'), 'utf8');
const clean = (value) => JSON.parse(JSON.stringify(value));
const pose = { x: 0.5, y: -0.25, z: 0 };
const file = (sku, modifiedTime = 'version-1') => ({ id: `file-${sku}`, name: `${sku}.stl`, modifiedTime });
const requirement = (sku, modifiedTime) => ({ sku, status: 'missing', driveFile: file(sku, modifiedTime) });

function fixture(t) {
  const db = new Database(':memory:');
  t.after(() => db.close());
  const store = createPrintOrientationRequestStore(db);
  const flag = (requirements, shop = 'shop-a') => store.flagPrintOrientationRequests({ shop, requirements });
  const list = (shop = 'shop-a') => store.listPrintOrientationRequests({ shop });
  return { db, store, flag, list };
}

test('urgent flags persist, deduplicate by shop and SKU, and keep the latest file version', (t) => {
  const f = fixture(t);
  f.flag([requirement('A'), requirement('B')]);
  f.flag([requirement('A', 'version-2')]);
  f.flag([requirement('A')], 'shop-b');
  assert.equal(f.list().length, 2);
  assert.equal(f.list()[0].driveFile.modifiedTime, 'version-2');
  assert.equal(f.list()[0].urgent, true);
  const reloaded = createPrintOrientationRequestStore(f.db);
  assert.equal(reloaded.listPrintOrientationRequests({ shop: 'shop-a' }).length, 2);
  assert.equal(reloaded.listPrintOrientationRequests({ shop: 'shop-b' }).length, 1);
  assert.deepEqual(reloaded.listPrintOrientationRequests({ shop: 'unrelated' }), []);
});

test('clearing an orientation flag cannot clear a newer file or another shop’s flag', (t) => {
  const f = fixture(t);
  f.flag([requirement('A')]);
  f.flag([requirement('A')], 'shop-b');
  const original = f.list()[0];
  f.flag([requirement('A', 'version-2')]);
  assert.equal(f.store.resolvePrintOrientationRequest({ shop: 'shop-a', sku: 'A', expectedRequest: original }), false);
  assert.equal(f.list().length, 1);
  assert.equal(f.store.resolvePrintOrientationRequest({ shop: 'shop-a', sku: 'A', expectedRequest: f.list()[0] }), true);
  assert.equal(f.list().length, 0);
  assert.equal(f.list('shop-b').length, 1);
  assert.equal(f.store.resolvePrintOrientationRequest({ shop: 'shop-b', sku: 'A' }), false);
});

test('FORM files cannot be flagged and obsolete FORM flags are cleared on startup', (t) => {
  const f = fixture(t);
  f.flag([requirement('A'), requirement('B')]);
  f.flag([{ ...requirement('A'), driveFile: { ...file('A'), name: 'A.form' } }]);
  assert.deepEqual(f.list().map((entry) => entry.sku), ['B']);
  f.db.prepare("UPDATE print_orientation_requests SET driveFileName = 'B.FORM'").run();
  const reloaded = createPrintOrientationRequestStore(f.db);
  assert.deepEqual(reloaded.listPrintOrientationRequests({ shop: 'shop-a' }), []);
});

function routes(t) {
  const f = fixture(t);
  const handlers = new Map();
  const orientations = new Map();
  const state = { auth: { shop: 'shop-a', userId: 'operator' }, getFile: async (sku) => file(sku), saves: 0 };
  const context = vm.createContext({
    console: { error() {} },
    router: { get: (route, fn) => handlers.set(`GET ${route}`, fn), post: (route, fn) => handlers.set(`POST ${route}`, fn) },
    normalizeSku: (sku) => String(sku || '').toUpperCase(),
    resolveAuthenticatedRequest: () => state.auth,
    fetchPickListSheetWithSecondaryLocations: async () => ({ skuMap: new Map() }),
    setPreformSheetFileRequirements: require('../preformBuildPreflight').setPreformSheetFileRequirements,
    getDriveModelFileForSku: (sku) => state.getFile(sku),
    getOrientationFileStatus: getPrintPartOrientationStatus,
    sessionsStore: {
      ...f.store,
      getPrintQueueSettings: () => ({}),
      listPrintPartOrientations: () => [...orientations.values()],
      getPrintPartOrientation: ({ sku }) => orientations.get(sku),
      savePrintPartOrientation: ({ sku, driveFile, orientation }) => {
        state.saves += 1;
        const record = { sku, driveFileId: driveFile.id, driveModifiedTime: driveFile.modifiedTime, orientation };
        orientations.set(sku, record);
        return record;
      },
    },
  });
  const start = routesSource.indexOf("router.get('/api/print-queue/orientation-requests'");
  const end = routesSource.indexOf("router.get('/api/print-queue/stl/:sku/download'", start);
  vm.runInContext(routesSource.slice(start, end), context);
  const call = async (method, endpoint, sku = 'A', body = {}) => {
    let status = 200;
    let data;
    const res = { status: (value) => { status = value; return res; }, json: (value) => { data = clean(value); } };
    await handlers.get(`${method} /api/print-queue/${endpoint}`)({ params: { sku }, body }, res);
    return { status, data };
  };
  const save = (options = {}) => call('POST', 'orientations/:sku', 'A', { orientation: pose, driveFileId: 'file-A', driveModifiedTime: 'version-1', ...options });
  return { ...f, state, orientations, call, save };
}

test('the urgent-list endpoint is authenticated and scoped to the logged-in shop', async (t) => {
  const f = routes(t);
  f.flag([requirement('A')]);
  f.flag([requirement('OTHER')], 'shop-b');
  const result = await f.call('GET', 'orientation-requests');
  assert.deepEqual(result.data.requirements.map((entry) => entry.sku), ['A']);
  f.state.auth = null;
  assert.equal((await f.call('GET', 'orientation-requests')).data, undefined);
});

test('a successful save clears just that flagged file and returns the remaining walkthrough', async (t) => {
  const f = routes(t);
  f.flag([requirement('A'), requirement('B')]);
  const result = await f.save();
  assert.equal(result.status, 200);
  assert.equal(result.data.status, 'current');
  assert.equal(f.state.saves, 1);
  assert.deepEqual(result.data.orientationRequests.map((entry) => entry.sku), ['B']);
});

test('a changed model returns 409, keeps it urgent and never binds the old pose to the new file', async (t) => {
  const f = routes(t);
  f.flag([requirement('A')]);
  f.state.getFile = async () => file('A', 'version-2');
  const result = await f.save();
  assert.equal(result.status, 409);
  assert.equal(result.data.code, 'PRINT_ORIENTATION_FILE_CHANGED');
  assert.equal(f.state.saves, 0);
  assert.equal(f.list()[0].driveFile.modifiedTime, 'version-2');
  assert.equal(f.list()[0].status, 'stale');
});

test('invalid orientations and failed file lookups leave flags unresolved', async (t) => {
  const f = routes(t);
  f.flag([requirement('A')]);
  const invalid = await f.save({ orientation: { x: null, y: 0, z: 0 } });
  assert.equal(invalid.status, 400);
  f.state.getFile = async () => { throw new Error('Drive unavailable'); };
  assert.equal((await f.save()).status, 500);
  assert.equal(f.state.saves, 0);
  assert.equal(f.list().length, 1);
});

test('opening a file already oriented by another operator resolves its stale flag', async (t) => {
  const f = routes(t);
  f.flag([requirement('A'), requirement('B')]);
  f.orientations.set('A', { orientation: pose, driveFileId: 'file-A', driveModifiedTime: 'version-1' });
  const result = await f.call('GET', 'orientations/:sku');
  assert.equal(result.data.status, 'current');
  assert.deepEqual(result.data.orientationRequests.map((entry) => entry.sku), ['B']);
});

test('switching to a FORM file resolves its old flag and ignores the obsolete library pose', async (t) => {
  const f = routes(t);
  f.flag([requirement('A'), requirement('B')]);
  f.orientations.set('A', { orientation: pose, driveFileId: 'old-stl', driveModifiedTime: 'old' });
  f.state.getFile = async () => ({ ...file('A', 'version-2'), name: 'A.form' });
  const result = await f.call('GET', 'orientations/:sku');
  assert.equal(result.data.status, 'current');
  assert.equal(result.data.orientationSource, 'form');
  assert.equal(result.data.orientation, null);
  assert.deepEqual(result.data.orientationRequests.map((entry) => entry.sku), ['B']);
  const saved = await f.save({ orientation: null });
  assert.equal(saved.status, 200);
  assert.equal(saved.data.orientationSource, 'form');
  assert.equal(f.state.saves, 0);
});

test('a FORM file is ready without a separate record, including after its file version changes', () => {
  assert.equal(getPrintPartOrientationStatus(null, { ...file('A'), name: 'A.form' }), 'current');
  assert.equal(getPrintPartOrientationStatus({ orientation: pose, driveFileId: 'other' }, { ...file('A', 'new'), name: 'A.FORM' }), 'current');
  assert.equal(getPrintPartOrientationStatus(null, file('A')), 'missing');
  assert.equal(getPrintPartOrientationStatus(null, { ...file('A'), name: 'A.3mf' }), 'missing');
});

test('a new flag arriving during a save is retained for the newer file', async (t) => {
  const f = routes(t);
  f.flag([requirement('A')]);
  f.state.getFile = async () => {
    f.flag([requirement('A', 'version-2')]);
    return file('A', 'version-1');
  };
  assert.equal((await f.save()).status, 200);
  assert.equal(f.list()[0].driveFile.modifiedTime, 'version-2');
});

function walkthrough({ initial = ['A', 'B'], alreadyOriented = [] } = {}) {
  const ids = ['printOrientationSku', 'printOrientationWorkspace', 'printOrientationSaveBtn', 'printOrientationResetBtn', 'printOrientationCanvas', 'printOrientationViewerStatus', 'printOrientationMeta', 'printUrgentOrientationPanel', 'printUrgentOrientationTitle', 'printUrgentOrientationProgress', 'printOrientationWalkthroughSteps', 'printOrientationStartBtn', 'printOrientationRefreshBtn', 'printOrientationReturnBtn', 'printConfigSourcePanel', 'printConfigSourceControls', 'printOrientationLookupForm', 'printOrientationSavedList', 'printOrientationTitle', 'printOrientationSkipBtn', 'printOrientationWalkthroughList', 'printUrgentOrientationMessage'];
  const element = () => ({ value: '', hidden: false, disabled: false, style: {}, dataset: {}, textContent: '', innerHTML: '', querySelector: () => element() });
  const elements = Object.fromEntries(ids.map((id) => [id, element()]));
  const files = new Map(initial.map((sku) => [sku, file(sku)]));
  const pending = new Map(initial.map((sku) => [sku, requirement(sku)]));
  const records = new Map(alreadyOriented.map((sku) => [sku, pose]));
  const state = { failSave: false, failList: false, changeOnSave: false, saves: [], loaded: [] };
  const response = (data, status = 200) => ({ ok: status < 400, status, json: async () => data, arrayBuffer: async () => new ArrayBuffer(0) });
  const context = vm.createContext({
    console, URL, URLSearchParams, document: { addEventListener() {}, getElementById: (id) => elements[id] || null, querySelector: () => element() },
    window: { location: { href: 'http://fixture/print_config.html', search: '' }, history: { replaceState() {} }, removeEventListener() {} },
    fetch: async (url, options = {}) => {
      if (url === '/api/print-queue/orientation-requests') return response({ success: !state.failList, requirements: [...pending.values()] }, state.failList ? 500 : 200);
      const sku = decodeURIComponent(url.split('/')[4]);
      if (url.includes('/stl/')) { state.loaded.push(sku); return response({}); }
      if (options.method === 'POST') {
        if (state.failSave) return response({ success: false, error: 'Save failed' }, 500);
        if (state.changeOnSave) {
          state.changeOnSave = false;
          files.set(sku, file(sku, 'version-2'));
          pending.set(sku, requirement(sku, 'version-2'));
          return response({ success: false, code: 'PRINT_ORIENTATION_FILE_CHANGED', error: 'File changed', orientationRequired: [...pending.values()] }, 409);
        }
        const body = JSON.parse(options.body);
        assert.equal(body.driveFileId, files.get(sku).id);
        assert.equal(body.driveModifiedTime, files.get(sku).modifiedTime);
        state.saves.push({ sku, ...body });
        records.set(sku, body.orientation);
        pending.delete(sku);
      } else if (records.has(sku)) pending.delete(sku);
      return response({ success: true, driveFile: files.get(sku), orientation: records.has(sku) ? { orientation: records.get(sku) } : null, status: records.has(sku) ? 'current' : 'missing', orientationRequests: [...pending.values()] });
    },
  });
  vm.runInContext(clientSource, context);
  vm.runInContext(`
    disposeOrientationViewer = () => { orientationMesh = null; };
    createOrientationViewer = async () => { orientationMesh = {}; orientationCurrentEuler = null; };
  `, context);
  const select = () => vm.runInContext('orientationCurrentEuler = { x: 0.5, y: -0.25, z: 0 }; setOrientationLoading(false);', context);
  return { context, elements, pending, state, select };
}

test('walkthrough disables saving until a face is chosen, then saves and advances through every flag', async () => {
  const f = walkthrough();
  await f.context.startOrientationWalkthrough();
  assert.deepEqual(f.state.loaded, ['A']);
  assert.equal(f.elements.printOrientationSaveBtn.disabled, true);
  assert.equal(f.elements.printOrientationSaveBtn.textContent, 'Save & next');
  await f.context.saveOrientation();
  assert.equal(f.state.saves.length, 0);
  f.select();
  await f.context.saveOrientation();
  assert.deepEqual(f.state.loaded, ['A', 'B']);
  assert.equal(f.elements.printOrientationSaveBtn.disabled, true);
  assert.match(f.elements.printUrgentOrientationProgress.textContent, /1 saved.*1 urgent file remaining/);
  f.select();
  await f.context.saveOrientation();
  assert.equal(f.pending.size, 0);
  assert.equal(f.elements.printOrientationWorkspace.hidden, true);
  assert.equal(f.elements.printOrientationReturnBtn.hidden, false);
  assert.equal(f.elements.printUrgentOrientationTitle.textContent, 'No required orientations remaining');
});

test('skipping a part leaves its urgent flag and a failed save never advances', async () => {
  const f = walkthrough();
  await f.context.startOrientationWalkthrough();
  await f.context.skipWalkthroughPart();
  assert.deepEqual(f.state.loaded, ['A', 'B']);
  assert.equal(f.pending.size, 2);
  f.select();
  f.state.failSave = true;
  await f.context.saveOrientation();
  assert.deepEqual(f.state.loaded, ['A', 'B']);
  assert.equal(f.pending.size, 2);
  assert.match(f.elements.printUrgentOrientationMessage.textContent, /Save failed/);
});

test('walkthrough reloads changed files and requires another face selection before advancing', async () => {
  const f = walkthrough();
  await f.context.startOrientationWalkthrough();
  f.select();
  f.state.changeOnSave = true;
  await f.context.saveOrientation();
  assert.deepEqual(f.state.loaded, ['A', 'A']);
  assert.equal(f.elements.printOrientationSaveBtn.disabled, true);
  assert.equal(f.pending.size, 2);
  assert.match(f.elements.printUrgentOrientationMessage.textContent, /file changed/i);
  f.select();
  await f.context.saveOrientation();
  assert.deepEqual(f.state.loaded, ['A', 'A', 'B']);
});

test('an already oriented flag is skipped without saving again', async () => {
  const f = walkthrough({ alreadyOriented: ['A'] });
  await f.context.startOrientationWalkthrough();
  assert.deepEqual(f.state.loaded, ['B']);
  assert.equal(f.pending.size, 1);
  assert.equal(f.state.saves.length, 0);
});

test('an urgent-list failure cannot display a completed walkthrough', async () => {
  const f = walkthrough();
  f.state.failList = true;
  await f.context.startOrientationWalkthrough();
  assert.equal(f.elements.printOrientationReturnBtn.hidden, true);
  assert.equal(f.elements.printUrgentOrientationPanel.dataset.complete, 'false');
  assert.equal(f.pending.size, 2);
  assert.match(f.elements.printUrgentOrientationMessage.textContent, /Refresh urgent list/);
});
