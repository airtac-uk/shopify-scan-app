const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { createRequire } = require('node:module');
const test = require('node:test');
const Database = require('better-sqlite3');
const { createPrintOrientationRequestStore } = require('../printOrientationRequests');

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

test('Show Pick No persisted as SQL zero clears its own urgent flag while keeping printable descendants', t => {
  const f = fixture(t);
  const card = f.add('ASSEMBLY', { requiresModelFile: false, childItems: [
    { sku: 'HIDDEN', quantity: 2, requiresModelFile: false },
    { sku: 'LIPS', parentSku: 'HIDDEN', quantity: 4, requiresModelFile: true },
  ] });
  assert.equal(f.db.prepare('SELECT requiresModelFile FROM print_queue_items WHERE id=?').get(card.id).requiresModelFile, 0);
  assert.equal(f.store.getPrintQueueItem({ shop, id: card.id }).requiresModelFile, false);
  f.flag(['ASSEMBLY', 'HIDDEN', 'LIPS']);
  assert.deepEqual(f.list(), ['LIPS']);
  f.db.prepare('UPDATE print_queue_items SET requiresModelFile=1 WHERE id=?').run(card.id);
  f.flag(['ASSEMBLY']);
  assert.deepEqual(f.list(), ['ASSEMBLY', 'LIPS']);
});

test('current sheet No removes legacy pending overstock and project suggestion flags without deleting custom file demand', t => {
  const f = fixture(t);
  const project = f.saveProject('old-stock', { missingFiles: [{ sku: 'STOCK', quantity: 2, purpose: 'overstock' }] });
  f.flag(['STOCK'], { projectId: project.id });
  f.add('STOCK', { sourceType: 'custom', customFileName: 'STOCK.stl', customFileUrl: 'https://drive.google.com/file/d/custom-stock/view' });
  f.flag([{ sku: driveKey('custom-stock'), driveFile: { id: 'custom-stock', name: 'STOCK.stl', modifiedTime: 'v1' } }]);
  const remaining = f.store.listPrintOrientationRequests({ shop, partFileRequirements: { STOCK: false } });
  assert.deepEqual(Array.from(remaining, item => item.sku), [driveKey('custom-stock')]);
  assert.deepEqual(f.rawFlags(), [driveKey('custom-stock')]);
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

test('skipped build components stop requiring orientations while independent requests and returned cards keep theirs', t => {
  const f = fixture(t);
  const card = f.add('PARENT', { childItems: [{ sku: 'NEEDED', quantity: 2 }, { sku: 'STOCKED', quantity: 4 }] });
  f.flag(['PARENT', 'NEEDED', 'STOCKED']);
  const snapshot = { ...card, childItems: card.childItems.map(child => ({ ...child,
    preformBuildExcluded: child.sku === 'STOCKED' })) };
  const project = f.saveProject('selected-components', { sourceQueueItems: [snapshot] });
  assert.deepEqual(f.list(), ['NEEDED', 'PARENT']);
  const separate = f.add('STOCKED');
  f.flag(['STOCKED']);
  assert.deepEqual(f.list(), ['NEEDED', 'PARENT', 'STOCKED']);
  f.remove(separate);
  assert.deepEqual(f.list(), ['NEEDED', 'PARENT']);
  const restarted = f.loadStore();
  assert.equal(restarted.getPreformQueueItemComponentSelection({ shop, id: card.id }).childItems[1].preformBuildExcluded, true);
  restarted.returnPreformProjectToQueue({ shop, id: project.id, expectedRevision: project.revision, userId: 'Alex' });
  f.flag(['STOCKED']);
  assert.deepEqual(f.list(), ['NEEDED', 'PARENT', 'STOCKED']);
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

test('overstock suggestions expire after a project update while actual queued and pending build parts stay required', t => {
  const f = fixture(t);
  f.add('QUEUED');
  const project = f.saveProject('suggestions', {
    missingFiles: [{ sourceType: 'catalog', purpose: 'overstock', sku: 'PENDING-STOCK', quantity: 2 }],
  });
  f.flag(['SUGGESTION', 'QUEUED', 'PENDING-STOCK'], { projectId: project.id });
  assert.deepEqual(f.list(), ['PENDING-STOCK', 'QUEUED', 'SUGGESTION']);
  assert.deepEqual(f.list(), ['PENDING-STOCK', 'QUEUED', 'SUGGESTION']);
  assert.equal(f.db.prepare('SELECT projectRevision FROM print_orientation_request_projects WHERE shop = ? AND sku = ?')
    .get(shop, 'SUGGESTION').projectRevision, project.revision);

  const updated = f.store.savePreformProjectRecord({ shop, id: project.id, expectedRevision: project.revision,
    manifest: { ...project.manifest, reviewNote: 'Different overstock choice' } });
  assert.equal(updated.revision, project.revision + 1);
  assert.equal(f.db.prepare('SELECT status FROM preform_projects WHERE shop = ? AND id = ?').get(shop, project.id).status, 'open');
  assert.deepEqual(f.list(), ['PENDING-STOCK', 'QUEUED']);
  assert.equal(f.db.prepare('SELECT COUNT(*) AS count FROM print_orientation_request_projects WHERE shop = ?').get(shop).count, 0);
  // An older preparation can fail after the operator has already changed the
  // project. That response must not turn its abandoned choice into new work.
  f.flag(['SUGGESTION', 'QUEUED'], { projectId: project.id, projectRevision: project.revision });
  assert.deepEqual(f.list(), ['PENDING-STOCK', 'QUEUED']);
  assert.equal(f.db.prepare('SELECT COUNT(*) AS count FROM print_orientation_request_projects WHERE shop = ?').get(shop).count, 0);
});

test('clearing unused flags discards abandoned suggestions but preserves real work, saved poses and other shops', t => {
  const f = fixture(t);
  f.add('QUEUED');
  f.add('OTHER-SHOP', {}, 'shop-b');
  f.flag(['OTHER-SHOP'], { shop: 'shop-b' });
  f.store.savePrintPartOrientation({ shop, sku: 'SUGGESTION', driveFile: file('SUGGESTION'), orientation: { x: 1, y: 2, z: 3 } });
  const project = f.saveProject('active', {
    missingFiles: [{ sourceType: 'catalog', purpose: 'overstock', sku: 'PENDING-STOCK', quantity: 2 }],
  });
  f.flag(['SUGGESTION', 'QUEUED', 'PENDING-STOCK'], { projectId: project.id });

  assert.equal(f.store.clearUnusedPrintOrientationRequests({ shop }), 1);
  assert.deepEqual(f.rawFlags(), ['PENDING-STOCK', 'QUEUED']);
  assert.deepEqual(f.rawFlags('shop-b'), ['OTHER-SHOP']);
  assert.equal(f.store.getPrintPartOrientation({ shop, sku: 'SUGGESTION' }).orientation.x, 1);
  assert.equal(f.db.prepare('SELECT COUNT(*) AS count FROM print_orientation_request_projects WHERE shop = ? AND sku = ?')
    .get(shop, 'SUGGESTION').count, 0);
  assert.equal(f.store.clearUnusedPrintOrientationRequests({ shop }), 0);
});

test('the unused-flags action requires an operator and derives its shop from authentication', async t => {
  const f = fixture(t);
  f.add('QUEUED');
  f.add('OTHER-SHOP', {}, 'shop-b');
  f.flag(['OTHER-SHOP'], { shop: 'shop-b' });
  const project = f.saveProject('clear-action');
  f.flag(['UNUSED', 'QUEUED'], { projectId: project.id });
  let handler;
  const context = vm.createContext({
    console: { error() {} }, sessionsStore: f.store,
    router: { post(route, fn) { handler = fn; } },
    resolveAuthenticatedRequest(req, res, options) {
      assert.equal(options.requireUser, true);
      if (req.auth) return req.auth;
      res.status(401).json({ success: false });
      return null;
    },
  });
  vm.runInContext(routesSource.slice(routesSource.indexOf("router.post('/api/print-queue/orientation-requests/clear-unused'"),
    routesSource.indexOf("router.get('/api/print-queue/orientations'")), context);
  const call = async auth => {
    const result = { status: 200, data: null };
    const res = { status(value) { result.status = value; return this; }, json(value) { result.data = value; } };
    await handler({ auth, body: { shop: 'shop-b' } }, res);
    return result;
  };
  assert.equal((await call(null)).status, 401);
  assert.deepEqual(f.rawFlags(), ['QUEUED', 'UNUSED']);
  const result = await call({ shop, userId: 'Alex' });
  assert.equal(result.status, 200);
  assert.equal(result.data.removedCount, 1);
  assert.deepEqual(Array.from(result.data.requirements, item => item.sku), ['QUEUED']);
  assert.deepEqual(f.rawFlags(), ['QUEUED']);
  assert.deepEqual(f.rawFlags('shop-b'), ['OTHER-SHOP']);
});

test('unused flags cannot be cleared when current demand is unavailable', t => {
  const db = new Database(':memory:');
  t.after(() => db.close());
  const store = createPrintOrientationRequestStore(db);
  store.flagPrintOrientationRequests({ shop, requirements: [requirement('UNKNOWN')] });
  assert.throws(() => store.clearUnusedPrintOrientationRequests({ shop }), error => error.status === 503);
  const failing = createPrintOrientationRequestStore(db, {
    getDemand: () => { throw new Error('fixture demand lookup failed'); },
  });
  assert.throws(() => failing.clearUnusedPrintOrientationRequests({ shop }), /fixture demand lookup failed/);
  assert.deepEqual(store.listPrintOrientationRequests({ shop }).map(item => item.sku), ['UNKNOWN']);
});

test('legacy project references without a revision cannot keep orphan flags alive after restart', t => {
  const f = fixture(t);
  f.add('QUEUED');
  const project = f.saveProject('legacy-reference');
  f.flag(['ABANDONED', 'QUEUED'], { projectId: project.id });
  // Recreate the schema from the first cleanup version, before references
  // recorded which saved-project revision requested the suggested stock.
  f.db.exec(`
    ALTER TABLE print_orientation_request_projects RENAME TO old_orientation_project_refs;
    CREATE TABLE print_orientation_request_projects (
      shop TEXT NOT NULL, sku TEXT NOT NULL, projectId TEXT NOT NULL,
      PRIMARY KEY (shop, sku, projectId)
    );
    INSERT INTO print_orientation_request_projects (shop, sku, projectId)
      SELECT shop, sku, projectId FROM old_orientation_project_refs;
    DROP TABLE old_orientation_project_refs;
  `);

  const restarted = f.loadStore();
  assert.deepEqual(Array.from(restarted.listPrintOrientationRequests({ shop }), entry => entry.sku), ['QUEUED']);
  assert.deepEqual(f.rawFlags(), ['QUEUED']);
  assert.equal(f.db.prepare('SELECT status FROM preform_projects WHERE shop = ? AND id = ?').get(shop, project.id).status, 'open');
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

test('deleting an untouched managed FDM request removes its links and remains dismissed after store restart', t => {
  const f = fixture(t), demands = [{ orderId: 'fdm-order', orderNumber: 'AT123', sku: 'FDM-A', quantity: 3 }];
  f.store.reconcileFdmLookahead({ shop, demands, scannedAt: '2026-12-15T10:00:00Z' });
  const item = f.store.getActivePrintQueueItems({ shop, queueKey: 'fdm' })[0];
  assert.equal(f.store.isFdmLookaheadQueueItem({ shop, id: item.id }), true);
  const removed = f.remove(item);
  assert.equal(removed.reason, null); assert.ok(removed.item.removedAt); assert.equal(removed.item.removedBy, 'Alex');
  assert.equal(f.remove(item).reason, 'not_found', 'repeated deletion is harmless');
  assert.equal(f.db.prepare('SELECT COUNT(*) count FROM fdm_lookahead_dismissals WHERE shop=?').get(shop).count, 1);
  assert.equal(f.db.prepare('SELECT COUNT(*) count FROM fdm_lookahead_allocations WHERE shop=?').get(shop).count, 0);
  const restarted = f.loadStore();
  const at = new Date(Date.now() + 1000).toISOString();
  assert.equal(restarted.reconcileFdmLookahead({ shop, demands, scannedAt: at }).addedQuantity, 0);
  assert.equal(restarted.getActivePrintQueueItems({ shop, queueKey: 'fdm' }).length, 0);
});

test('failed orientation pruning rolls back FDM deletion, dismissal audit, links and lookahead status atomically', t => {
  const f = fixture(t);
  f.store.reconcileFdmLookahead({ shop, demands: [{ orderId: 'fdm-order', sku: 'FDM-A', quantity: 3 }] });
  const item = f.store.getActivePrintQueueItems({ shop, queueKey: 'fdm' })[0];
  // An obsolete pre-existing flag makes cleanup exercise the failure path;
  // FDM demand itself intentionally does not retain SLS orientation flags.
  const other = f.add('OLD'); f.flag(['OLD']);
  f.db.prepare('UPDATE print_queue_items SET removedAt=? WHERE id=?').run('2026-12-15T10:00:00Z', other.id);
  const before = JSON.stringify(f.store.getFdmLookaheadStatus({ shop }));
  const links = f.db.prepare('SELECT * FROM fdm_lookahead_allocations WHERE shop=?').all(shop);
  f.db.exec("CREATE TRIGGER reject_fdm_cleanup BEFORE DELETE ON print_orientation_requests BEGIN SELECT RAISE(ABORT, 'fdm cleanup failure'); END;");
  assert.throws(() => f.remove(item), /fdm cleanup failure/);
  assert.equal(f.store.getPrintQueueItem({ shop, id: item.id }).sku, 'FDM-A');
  assert.equal(f.db.prepare('SELECT COUNT(*) count FROM fdm_lookahead_dismissals WHERE shop=?').get(shop).count, 0);
  assert.deepEqual(f.db.prepare('SELECT * FROM fdm_lookahead_allocations WHERE shop=?').all(shop), links);
  assert.equal(JSON.stringify(f.store.getFdmLookaheadStatus({ shop })), before);
  assert.deepEqual(f.rawFlags(), ['OLD']);
});

test('FDM deletion keeps native reservations and printed history protected without recording dismissals', t => {
  for (const [state, goodQuantity] of [['running', 0], ['cleared', 1]]) {
    const f = fixture(t);
    f.store.reconcileFdmLookahead({ shop, demands: [{ orderId: 'fdm-order', sku: 'FDM-A', quantity: 3 }] });
    const item = f.store.getActivePrintQueueItems({ shop, queueKey: 'fdm' })[0];
    f.db.prepare(`INSERT INTO fdm_runs(shop,id,printerId,recipeId,recipeJson,state,jobKey,createdAt)
      VALUES(?,?,?,?,?,?,?,?)`).run(shop, 'protected-run', 'printer', 'recipe', '{}', state, 'protected-job', new Date().toISOString());
    f.db.prepare(`INSERT INTO fdm_run_allocations(shop,runId,queueItemId,componentKey,sku,quantity,goodQuantity)
      VALUES(?,?,?,?,?,?,?)`).run(shop, 'protected-run', item.id, 'root', 'FDM-A', 1, goodQuantity);
    assert.throws(() => f.remove(item), { code: 'FDM_QUEUE_ALLOCATED' });
    assert.equal(f.store.getPrintQueueItem({ shop, id: item.id }).sku, 'FDM-A');
    assert.equal(f.db.prepare('SELECT COUNT(*) count FROM fdm_lookahead_dismissals').get().count, 0);
    assert.equal(f.db.prepare('SELECT quantity,goodQuantity FROM fdm_run_allocations WHERE shop=?').get(shop).goodQuantity, goodQuantity);
  }
});

test('returned projects stop demanding abandoned stock orientations while restored queue cards keep theirs', t => {
  const f = fixture(t);
  const card = f.add('QUEUED');
  const project = f.saveProject('returned-project', { sourceQueueItems: [card],
    missingFiles: [{ sku: 'UNFITTED-STOCK', purpose: 'overstock', quantity: 2, reason: 'No model available' }],
  });
  f.flag(['QUEUED', 'UNFITTED-STOCK'], { projectId: project.id });
  assert.deepEqual(f.list(), ['QUEUED', 'UNFITTED-STOCK']);
  f.store.returnPreformProjectToQueue({ shop, id: project.id, expectedRevision: project.revision, userId: 'Alex' });
  assert.deepEqual(f.list(), ['QUEUED']);
  assert.equal(f.db.prepare('SELECT COUNT(*) AS count FROM print_orientation_request_projects WHERE projectId = ?')
    .get(project.id).count, 0);
});
