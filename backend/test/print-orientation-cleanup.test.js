const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { createRequire } = require('node:module');
const test = require('node:test');
const Database = require('better-sqlite3');

const backend = path.join(__dirname, '..');
const sessionsSource = fs.readFileSync(path.join(backend, 'sessionsStore.js'), 'utf8');
const routesSource = fs.readFileSync(path.join(backend, 'routes.js'), 'utf8');
const shop = 'shop-a';
const file = (sku) => ({ id: `file-${sku}`, name: `${sku}.stl`, modifiedTime: 'v1' });
const requirement = (sku) => ({ sku, status: 'missing', driveFile: file(sku) });
const driveKey = (id) => `DRIVEFILE:${Buffer.from(id).toString('hex').toUpperCase()}`;

function fixture(t) {
  const db = new Database(':memory:');
  t.after(() => db.close());
  const localRequire = createRequire(path.join(backend, 'sessionsStore.js'));
  function loadStore() {
    const context = vm.createContext({ Buffer, __dirname: backend,
      console: { log() {}, warn() {}, error() {} }, module: { exports: {} }, process: { env: {} },
      require: name => name === 'better-sqlite3' ? function MemoryDatabase() { return db; } : localRequire(name),
    });
    vm.runInContext(sessionsSource, context);
    return context.module.exports;
  }
  const store = loadStore();
  const add = (sku, extra = {}, targetShop = shop) => store.addPrintQueueItems({ shop: targetShop, items: [{
    sku, title: sku || 'Custom part', sourceType: 'catalog', typeRaw: 'SLS', quantity: 1, queueKey: 'sls',
    stageKey: 'needs_printed', ...extra,
  }] })[0];
  const flag = (skus, options = {}) => store.flagPrintOrientationRequests({ shop,
    requirements: skus.map(sku => typeof sku === 'string' ? requirement(sku) : sku), requestedBy: 'Alex', ...options,
  });
  const list = (targetShop = shop) => Array.from(store.listPrintOrientationRequests({ shop: targetShop }), item => item.sku).sort();
  const rawFlags = (targetShop = shop) => db.prepare('SELECT sku FROM print_orientation_requests WHERE shop = ? ORDER BY sku')
    .all(targetShop).map(item => item.sku);
  const remove = (item, targetShop = shop) => store.removePrintQueueItem({ shop: targetShop, id: item.id, removedBy: 'Alex' });
  const saveProject = (id, extra = {}, targetShop = shop) => store.savePreformProjectRecord({ shop: targetShop, id, createdBy: 'Alex', manifest: {
    buildId: id, sourceQueueItems: [], missingFiles: [], skippedCustomItems: [],
    preformBuilds: [{ buildId: `${id}-scene`, jobs: [], parts: [], importedCount: 0,
      heightRatio: .95, massPackingDensity: .3 }], ...extra,
  } });
  const releaseProject = project => {
    const manifest = JSON.parse(JSON.stringify(project.manifest));
    manifest.missingFiles = [];
    manifest.preformBuilds.forEach(build => { build.releasedAt = '2026-12-14T12:00:00.000Z'; });
    return store.savePreformProjectRecord({ shop, id: project.id, expectedRevision: project.revision, manifest });
  };
  return { db, store, loadStore, add, flag, list, rawFlags, remove, saveProject, releaseProject };
}

test('deleting the last job clears its root and child flags immediately while saved poses remain reusable', t => {
  const f = fixture(t);
  const item = f.add('A', { childItems: [{ sku: 'CHILD', quantity: 2 }] });
  f.add('KEEP');
  f.store.savePrintPartOrientation({ shop, sku: 'A', driveFile: file('A'), orientation: { x: 1, y: 2, z: 3 } });
  f.flag(['A', 'CHILD', 'KEEP']);
  assert.equal(f.remove(item).reason, null);
  assert.deepEqual(f.rawFlags(), ['KEEP']);
  assert.equal(f.store.getPrintOrientationRequest({ shop, sku: 'A' }), null);
  assert.equal(f.store.getPrintPartOrientation({ shop, sku: 'A' }).orientation.x, 1);
  assert.equal(f.store.getPrintQueueItem({ shop, id: item.id }), null);
});

test('a shared SKU remains urgent while another root or child job still requires it', t => {
  const f = fixture(t);
  const root = f.add('SHARED');
  const parent = f.add('PARENT', { childItems: [{ sku: 'SHARED', quantity: 4 }] });
  f.flag(['SHARED']);
  f.remove(root);
  assert.deepEqual(f.rawFlags(), ['SHARED']);
  f.remove(parent);
  assert.deepEqual(f.rawFlags(), []);
});

test('custom-file flags follow the Drive file ID across different URLs and clear after the final copy is deleted', t => {
  const f = fixture(t);
  const id = 'MiXeD_42';
  const key = driveKey(id);
  const first = f.add('', { sourceType: 'custom', customFileName: 'first.stl', customFileUrl: `https://drive.google.com/file/d/${id}/view` });
  const second = f.add('', { sourceType: 'custom', customFileName: 'renamed.stl', customFileUrl: `https://drive.google.com/open?id=${id}` });
  f.flag([{ sku: key, driveFile: { id, name: 'first.stl', modifiedTime: 'v1' } }]);
  f.remove(first);
  assert.deepEqual(f.rawFlags(), [key]);
  f.remove(second);
  assert.deepEqual(f.rawFlags(), []);
});

test('reading the urgent list cleans old deleted-job backlog and delayed failures cannot resurrect it or affect another shop', t => {
  const f = fixture(t);
  const item = f.add('OLD');
  f.add('OLD', {}, 'shop-b');
  f.flag(['OLD']);
  f.flag(['OLD'], { shop: 'shop-b' });
  // Simulate deletion made by an older app version that left its request behind.
  f.db.prepare('UPDATE print_queue_items SET removedAt = ? WHERE id = ?').run('2026-12-13T12:00:00.000Z', item.id);
  assert.deepEqual(f.rawFlags(), ['OLD']);
  const restarted = f.loadStore();
  assert.equal(restarted.listPrintOrientationRequests({ shop }).length, 0);
  assert.deepEqual(f.rawFlags(), []);
  assert.deepEqual(f.list('shop-b'), ['OLD']);
  assert.equal(f.flag(['OLD']).length, 0);
  assert.deepEqual(f.rawFlags(), []);
});

test('FDM, manual CAD, rework and already-built jobs do not keep obsolete requirements, but printable children do', t => {
  const f = fixture(t);
  f.add('FDM', { queueKey: 'fdm' });
  f.add('REWORK', { isRework: true, childItems: [{ sku: 'PRINT-CHILD', quantity: 1 }, { sku: 'REWORK-CHILD', quantity: 1, isRework: true }] });
  f.add('BUILT', { stageKey: 'in_build' });
  const cadId = 'manual-cad';
  f.add('', { sourceType: 'custom', customFileName: 'part.STP', customFileUrl: `https://drive.google.com/file/d/${cadId}/view` });
  f.flag(['FDM', 'REWORK', 'BUILT', 'REWORK-CHILD', 'PRINT-CHILD', {
    sku: driveKey(cadId), driveFile: { id: cadId, name: 'part.stl', modifiedTime: 'v1' },
  }]);
  assert.deepEqual(f.list(), ['PRINT-CHILD']);
});

test('failed overstock suggestions retain explicit project requirements until every relevant saved build is released', t => {
  const f = fixture(t);
  const first = f.saveProject('first');
  const second = f.saveProject('second');
  const queued = f.add('STOCK');
  f.flag(['STOCK'], { projectId: first.id });
  f.flag(['STOCK'], { projectId: second.id });
  f.remove(queued);
  assert.deepEqual(f.rawFlags(), ['STOCK']);
  f.releaseProject(first);
  assert.deepEqual(f.list(), ['STOCK']);
  f.releaseProject(second);
  assert.deepEqual(f.list(), []);
  const foreign = f.saveProject('foreign', {}, 'shop-b');
  assert.equal(f.flag(['STOCK'], { projectId: foreign.id }).length, 0);
});

test('legacy missing overstock stays urgent without a queue card, while deleted normal source metadata does not', t => {
  const f = fixture(t);
  const source = f.add('DELETED-SOURCE');
  f.saveProject('legacy', {
    sourceQueueItems: [source],
    missingFiles: [{ sourceType: 'catalog', purpose: 'overstock', sku: 'LEGACY-STOCK', quantity: 2 },
      { sourceType: 'catalog', sku: 'DELETED-SOURCE', quantity: 1, queueItemIds: [source.id] }],
  });
  f.flag(['DELETED-SOURCE', 'LEGACY-STOCK']);
  // Historical invalid queue state must not be turned back into required work.
  f.db.prepare('UPDATE print_queue_items SET removedAt = ? WHERE id = ?').run('2026-12-13T12:00:00.000Z', source.id);
  assert.deepEqual(f.list(), ['LEGACY-STOCK']);
});

test('unauthorized, missing, cross-shop and reserved deletions leave valid flags and jobs intact', async t => {
  const f = fixture(t);
  const item = f.add('A');
  f.flag(['A']);
  let handler;
  const context = vm.createContext({
    console: { error() {} }, sessionsStore: f.store,
    router: { delete(route, fn) { handler = fn; } },
    resolveAuthenticatedRequest(req, res) {
      if (req.auth) return req.auth;
      res.status(401).json({ success: false });
      return null;
    },
  });
  vm.runInContext(routesSource.slice(routesSource.indexOf("router.delete('/api/print-queue/:id'"),
    routesSource.indexOf("router.post('/api/print-queue/:id/put-away'")), context);
  const res = { statusCode: 200, status(code) { this.statusCode = code; return this; }, json() {} };
  await handler({ params: { id: String(item.id) } }, res);
  assert.equal(res.statusCode, 401);
  assert.equal(f.remove({ id: 9999 }).reason, 'not_found');
  assert.equal(f.remove(item, 'shop-b').reason, 'not_found');
  f.saveProject('reserved', { sourceQueueItems: [item] });
  assert.throws(() => f.remove(item), /saved in build/i);
  assert.deepEqual(f.rawFlags(), ['A']);
  assert.equal(f.store.getPrintQueueItem({ shop, id: item.id }).sku, 'A');
});

test('a failed orientation cleanup rolls the queue deletion back with its flag', t => {
  const f = fixture(t);
  const item = f.add('A');
  f.flag(['A']);
  f.db.exec("CREATE TRIGGER reject_cleanup BEFORE DELETE ON print_orientation_requests BEGIN SELECT RAISE(ABORT, 'fixture cleanup failure'); END;");
  assert.throws(() => f.remove(item), /fixture cleanup failure/);
  assert.equal(f.store.getPrintQueueItem({ shop, id: item.id }).sku, 'A');
  assert.deepEqual(f.rawFlags(), ['A']);
});
