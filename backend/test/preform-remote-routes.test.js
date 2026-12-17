const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const Database = require('better-sqlite3');
const { createPreformProjectStore } = require('../preformProjects');
const { createPreformTaskStore } = require('../preformTasks');
const { createPreformTaskRunner } = require('../preformTaskRunner');
const { createPreformComponentChoicesStore } = require('../preformComponentChoicesStore');
const { createPreformProjectRouter, savePreparedPreformProject, prepareAndSavePreformProject } = require('../preformProjectRoutes');
const { preformDownloadName } = require('../preformBuildNames');

const shop = 'shop-a.myshopify.com';
const clone = value => JSON.parse(JSON.stringify(value));
const downloadName = (fixture, kind) => {
  const project = fixture.project();
  return preformDownloadName({ ...project.manifest, createdAt: project.manifest.createdAt || project.createdAt }, kind);
};
function fixture(t, { remote = true, failUpdate = false, failCommit = false, artifactError = false, released = false,
  sheetRows = [], componentSheetRows = null, catalogItems = [], configureManifest = () => {},
  recovery = { entries: [], readyCount: 0, orientationRequiredCount: 0 }, pendingParts = [] } = {}) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'preform-route-'));
  const db = new Database(':memory:');
  t.after(() => { db.close(); fs.rmSync(directory, { recursive: true, force: true }); });
  db.exec(`CREATE TABLE print_queue_items (
    id INTEGER PRIMARY KEY AUTOINCREMENT, shop TEXT, queueKey TEXT DEFAULT 'sls', sourceType TEXT DEFAULT 'catalog',
    sku TEXT, rootSku TEXT, parentSku TEXT, title TEXT, typeRaw TEXT, location TEXT, quantity INTEGER, rsq INTEGER,
    stageKey TEXT, childItemsJson TEXT, customFileName TEXT, customFileUrl TEXT, notes TEXT, createdBy TEXT,
    createdAt TEXT, updatedAt TEXT, completedAt TEXT, putAwayAt TEXT, removedAt TEXT, removedBy TEXT,
    isRework INTEGER NOT NULL DEFAULT 0
  )`);
  db.prepare(`INSERT INTO print_queue_items (shop, id, stageKey, sku, quantity, childItemsJson)
    VALUES (?,1,?,?,1,?)`).run(shop, 'needs_printed', 'A', '[]');
  const root = remote ? `preform-worker://${crypto.createHash('sha256').update(shop).digest('hex')}/sls-build-route` : directory;
  const files = { review: `${root}/all-scenes.form`, ready: `${root}/ready-scenes.form`, queued: `${root}/queued.stl`, overstock: `${root}/overstock.stl` };
  if (!remote) for (const file of Object.values(files)) fs.writeFileSync(file, 'saved model bytes');
  const card = { id: 1, sku: 'A', sourceType: 'catalog', quantity: 1, childItems: [], stageKey: 'needs_printed' };
  const manifest = { buildId: 'sls-build-route', buildDir: root, preformFormFilePath: files.review,
    ...(released ? { exportFilePath: files.ready } : {}), ...(remote ? { execution: { mode: 'remote', protocol: 1 } } : {}),
    sourceQueueItems: [card], missingFiles: [], skippedCustomItems: [],
    preformBuilds: [{ buildId: 'scene-1', importedCount: 1, heightRatio: 0.95, massPackingDensity: 0.3,
      packingValidation: { valid: true },
      parts: [{ sku: 'A', quantity: 1, queueItemIds: [1] }], previews: { queued: files.queued, overstock: files.overstock } }],
  };
  configureManifest(manifest);
  const store = { ...createPreformProjectStore(db), ...createPreformTaskStore(db), ...createPreformComponentChoicesStore(db) },
    taskRunner = createPreformTaskRunner({ store }), sent = [], updates = [], flags = [], acknowledgments = [], sheetReads = [],
    orientationLookups = [], recoveryCalls = [], componentSheetReads = [], orientationRequests = new Map();
  let project = store.savePreformProjectRecord({ shop, id: manifest.buildId, manifest });
  const service = {
    isRemotePreformManifest: value => value.execution?.mode === 'remote',
    sendPreformArtifact: async args => {
      sent.push({ shop: args.shop, manifest: args.manifest, file: args.file, filename: args.filename });
      if (artifactError) throw Object.assign(new Error('Worker unavailable'), { status: 503 });
      args.res.setHeader('Content-Type', args.filename.endsWith('.stl') ? 'model/stl' : 'application/octet-stream');
      args.res.end('remote bytes');
    },
    getPrintQueueOrientationKeys: require('../preformBuildService').getPrintQueueOrientationKeys,
    getPreformBuildPreflight: async ({ scope }) => require('../preformFilePreflight').createPreformFileCheck({ scope, entries: [] }),
    getPendingPreformProjectParts: () => clone(pendingParts),
    getPreformProjectRecoveryStatus: async args => { recoveryCalls.push(args); return clone(recovery); },
    updateSavedPreformProject: async args => {
      updates.push(args);
      if (failUpdate) throw Object.assign(new Error('Worker stopped'), { status: 503, workerJobId: 'pending-job', mayStillBeRunning: true });
      const updated = clone(args.project.manifest);
      if (args.operation === 'release') {
        updated.preformBuilds[0].releasedAt = '2026-12-14T12:00:00.000Z';
        updated.exportFilePath = files.ready;
      }
      return { manifest: updated, workerRequest: { jobId: 'finished-job' } };
    },
    completePreformWorkerRequest: result => {
      assert.equal(store.getPreformProject({ shop, id: manifest.buildId }).revision, 2);
      acknowledgments.push(result.workerRequest);
    },
  };
  const router = createPreformProjectRouter({
    store: { ...store,
      ...(failCommit ? { savePreformProjectRecord: () => { throw new Error('Database commit failed'); } } : {}),
      getPrintQueueSettings: () => ({ driveFolderIds: ['model-folder'] }),
      getActivePrintQueueItems: () => db.prepare("SELECT * FROM print_queue_items WHERE shop=? AND removedAt IS NULL").all(shop)
        .map(row => ({ ...row, childItems: JSON.parse(row.childItemsJson || '[]') })),
      getPrintPartOrientationsForSkus: ({ skus }) => {
        orientationLookups.push([...skus]);
        return { A: { orientation: { x: 0, y: 0, z: 0 } }, B: { orientation: { x: 0.2, y: 0, z: 0 } } };
      },
      flagPrintOrientationRequests: args => {
        flags.push(args);
        for (const entry of args.requirements) orientationRequests.set(`${args.shop}:${entry.sku}`, clone(entry));
        return [...orientationRequests.values()];
      },
      getPrintOrientationRequest: ({ shop, sku }) => orientationRequests.get(`${shop}:${sku}`),
      listPrintOrientationRequests: () => [...orientationRequests.values()],
    },
    resolveAuth: (req, res, options) => {
      if (!req.auth) { res.status(401).json({ success: false }); return null; }
      if (req.method === 'POST') assert.equal(options.requireUser, true);
      return req.auth;
    },
    fetchSheet: async () => { sheetReads.push(true); return { skuMap: new Map(sheetRows) }; },
    ...(componentSheetRows ? { fetchComponentSheet: async args => {
      componentSheetReads.push(args); return { skuMap: new Map(componentSheetRows) };
    } } : {}),
    buildCatalog: () => catalogItems, service, taskRunner,
  });
  async function call(method, endpoint, { auth = { shop, userId: 'operator' }, params = {}, query = {}, body = {} } = {}) {
    const layer = router.stack.find(entry => entry.route?.path === endpoint && entry.route.methods[method.toLowerCase()]);
    assert.ok(layer, endpoint);
    const response = { status: 200, headers: {}, data: null, downloaded: null, file: null, ended: null, destroyed: null };
    const res = {
      headersSent: false,
      setHeader(key, value) { response.headers[key] = value; },
      status(status) { response.status = status; return this; },
      json(data) { response.data = clone(data); return data; },
      download(file, filename) { response.downloaded = { file, filename }; },
      sendFile(file) { response.file = file; },
      end(value) { response.ended = value; },
      destroy(error) { response.destroyed = error.message; },
    };
    await layer.route.stack[0].handle({ method, auth, params: { id: project.id, ...params }, query, body: { revision: project.revision, ...body } }, res);
    project = store.getPreformProject({ shop, id: project.id });
    return response;
  }
  return { db, store, taskRunner, files, sent, updates, flags, acknowledgments, sheetReads, service, call,
    orientationLookups, recoveryCalls, componentSheetReads, project: () => project };
}

test('remote review and released exports dispatch authenticated tenant artifact handles without touching local files', async t => {
  const f = fixture(t, { released: true });
  const review = await f.call('GET', '/api/preform-projects/:id/review');
  const ready = await f.call('GET', '/api/preform-projects/:id/export');
  assert.equal(review.status, 200); assert.equal(ready.status, 200);
  assert.equal(review.ended, 'remote bytes');
  assert.equal(review.downloaded, null);
  assert.deepEqual(f.sent.map(call => ({ shop: call.shop, file: call.file, filename: call.filename })), [
    { shop, file: f.files.review, filename: downloadName(f, 'review') },
    { shop, file: f.files.ready, filename: downloadName(f, 'ready') },
  ]);
  assert.equal(review.headers['Cache-Control'], 'private, no-store');
});

test('remote preview dispatches only known scene purposes at the current revision', async t => {
  const f = fixture(t);
  const endpoint = '/api/preform-projects/:id/scenes/:scene/preview/:purpose';
  const params = { scene: 'scene-1', purpose: 'queued' };
  const preview = await f.call('GET', endpoint, { params, query: { revision: '1' } });
  assert.equal(preview.status, 200);
  assert.equal(f.sent[0].file, f.files.queued);
  assert.equal(f.sent[0].filename, 'scene-1-queued.stl');
  assert.equal(f.sent[0].shop, shop);
  assert.equal((await f.call('GET', endpoint, { params, query: { revision: '0' } })).status, 409);
  assert.equal((await f.call('GET', endpoint, { params: { scene: 'unknown', purpose: 'queued' } })).status, 404);
  assert.equal((await f.call('GET', endpoint, { params: { scene: 'scene-1', purpose: 'secrets' } })).status, 404);
  assert.equal(f.sent.length, 1);
});

test('artifact requests require authentication, project ownership and a released export', async t => {
  const f = fixture(t);
  assert.equal((await f.call('GET', '/api/preform-projects/:id/review', { auth: null })).status, 401);
  assert.equal((await f.call('GET', '/api/preform-projects/:id/review', { auth: { shop: 'other-shop' } })).status, 404);
  assert.equal((await f.call('GET', '/api/preform-projects/:id/export')).status, 409);
  assert.equal(f.sent.length, 0);
});

test('existing local review, export and preview downloads retain filesystem behavior', async t => {
  const f = fixture(t, { remote: false, released: true });
  const review = await f.call('GET', '/api/preform-projects/:id/review');
  const ready = await f.call('GET', '/api/preform-projects/:id/export');
  const preview = await f.call('GET', '/api/preform-projects/:id/scenes/:scene/preview/:purpose', { params: { scene: 'scene-1', purpose: 'queued' } });
  assert.deepEqual(review.downloaded, { file: f.files.review, filename: downloadName(f, 'review') });
  assert.deepEqual(ready.downloaded, { file: f.files.ready, filename: downloadName(f, 'ready') });
  assert.equal(preview.file, f.files.queued);
  assert.equal(f.sent.length, 0);
});

test('remote action errors leave database revisions, queue stages and reservations unchanged', async t => {
  const f = fixture(t, { failUpdate: true });
  const before = clone(f.project());
  const reservations = f.store.getPrintBuildReservations({ shop });
  const result = await f.call('POST', '/api/preform-projects/:id/actions', { body: { operation: 'release', sceneKey: 'scene-1' } });
  assert.equal(result.status, 503);
  assert.equal(result.data.success, false);
  assert.equal(result.data.workerJobId, 'pending-job');
  assert.equal(result.data.mayStillBeRunning, true);
  assert.deepEqual(f.acknowledgments, []);
  assert.equal(f.updates[0].shop, shop);
  assert.deepEqual({ ...f.project(), reviewError: before.reviewError }, before);
  assert.equal(f.project().reviewError.operation, 'release');
  assert.equal(result.data.project.reviewStatus.level, 'error');
  assert.deepEqual(f.store.getPrintBuildReservations({ shop }), reservations);
  assert.equal(f.db.prepare('SELECT stageKey FROM print_queue_items').get().stageKey, 'needs_printed');
});

test('successful remote release saves its returned manifest once and advances its queue card', async t => {
  const f = fixture(t);
  const result = await f.call('POST', '/api/preform-projects/:id/actions', { body: { operation: 'release', sceneKey: 'scene-1' } });
  assert.equal(result.status, 200);
  assert.equal(f.project().revision, 2);
  assert.equal(f.project().manifest.exportFilePath, f.files.ready);
  assert.equal(f.updates[0].project.revision, 1);
  assert.equal(f.db.prepare('SELECT stageKey FROM print_queue_items').get().stageKey, 'in_build');
  assert.deepEqual(f.store.getPrintBuildReservations({ shop }), {});
  assert.deepEqual(f.acknowledgments, [{ jobId: 'finished-job' }]);
});

test('a failed database commit retains the worker result for a safe retry', async t => {
  const f = fixture(t, { failCommit: true });
  const result = await f.call('POST', '/api/preform-projects/:id/actions', { body: { operation: 'release', sceneKey: 'scene-1' } });
  assert.equal(result.status, 500);
  assert.deepEqual(f.acknowledgments, []);
  assert.equal(f.project().revision, 1);
  assert.equal(f.db.prepare('SELECT stageKey FROM print_queue_items').get().stageKey, 'needs_printed');
});

test('stale revisions and unauthorized mutations never reach the remote service', async t => {
  const f = fixture(t);
  assert.equal((await f.call('POST', '/api/preform-projects/:id/actions', { body: { revision: 0, operation: 'release' } })).status, 409);
  assert.equal((await f.call('POST', '/api/preform-projects/:id/actions', { auth: null, body: { operation: 'release' } })).status, 401);
  assert.equal(f.updates.length, 0);
  assert.equal(f.project().revision, 1);
});

test('worker download failures become controlled errors without changing project state', async t => {
  const f = fixture(t, { artifactError: true });
  const result = await f.call('GET', '/api/preform-projects/:id/review');
  assert.equal(result.status, 503);
  assert.match(result.data.error, /Worker unavailable/);
  assert.equal(f.project().revision, 1);
});

test('recovered preparation reserves its original queue snapshot when new jobs have arrived', async t => {
  const f = fixture(t);
  f.db.prepare(`INSERT INTO print_queue_items (shop, id, stageKey, sku, quantity, childItemsJson)
    VALUES (?,2,?,?,1,?)`).run(shop, 'needs_printed', 'B', '[]');
  const original = [{ id: 2, sku: 'B', quantity: 1, childItems: [], stageKey: 'needs_printed' }];
  const result = { manifest: clone(f.project().manifest), preform: { formFilePath: f.files.review } };
  result.manifest.buildId = 'sls-build-recovered';
  result.manifest.sourceQueueItems = original;
  result.manifest.preformBuilds[0].parts = [{ sku: 'B', quantity: 1, queueItemIds: [2] }];
  const project = savePreparedPreformProject({ store: f.store, shop, userId: 'operator',
    items: [...original, { id: 3, sku: 'NEW', quantity: 3 }], buildResult: result });
  assert.deepEqual(project.manifest.sourceQueueItems, original);
  assert.deepEqual(f.store.getPrintBuildReservations({ shop }), {
    1: { projectId: 'sls-build-route' }, 2: { projectId: project.id },
  });
});

test('retrying an already committed remote preparation returns the current project without undoing later edits', t => {
  const f = fixture(t);
  const receipt = { key: 'receipt-key', jobId: 'committed-job' };
  const staleResult = { manifest: clone(f.project().manifest),
    preform: { formFilePath: f.files.review, sceneCount: 9, builds: [{ buildId: 'stale-scene' }], packing: { preserve: true } },
    hasBuildIssues: true, partialBuild: true, mode: 'partial-preform', workerRequest: receipt };
  const releasedManifest = clone(f.project().manifest);
  releasedManifest.preformBuilds[0].releasedAt = '2026-12-14T12:00:00.000Z';
  releasedManifest.exportFilePath = f.files.ready;
  const released = f.store.savePreformProjectRecord({ shop, id: f.project().id,
    manifest: releasedManifest, expectedRevision: 1 });
  const repackedManifest = clone(released.manifest);
  repackedManifest.preformBuilds[0].releasedAt = null;
  repackedManifest.exportFilePath = '';
  repackedManifest.preformFormFilePath = `${repackedManifest.buildDir}/repacked-review.form`;
  repackedManifest.preformSceneCount = 1;
  const current = f.store.savePreformProjectRecord({ shop, id: released.id,
    manifest: repackedManifest, expectedRevision: 2 });
  const queueBefore = f.db.prepare('SELECT * FROM print_queue_items').all();
  const reservationsBefore = f.store.getPrintBuildReservations({ shop });
  const changesBefore = f.db.prepare('SELECT total_changes() AS count').get().count;

  const recovered = savePreparedPreformProject({ store: f.store, shop, userId: 'another-operator',
    items: [{ id: 99, sku: 'NEW', quantity: 5 }], buildResult: staleResult });

  assert.deepEqual(recovered, current);
  assert.deepEqual(staleResult.manifest, current.manifest);
  assert.equal(staleResult.preform.formFilePath, current.manifest.preformFormFilePath);
  assert.equal(staleResult.preform.sceneCount, 1);
  assert.deepEqual(staleResult.preform.builds, current.manifest.preformBuilds);
  assert.deepEqual(staleResult.preform.packing, { preserve: true });
  assert.equal(staleResult.hasBuildIssues, false);
  assert.equal(staleResult.partialBuild, false);
  assert.equal(staleResult.mode, 'preform');
  assert.equal(staleResult.workerRequest, receipt);
  assert.equal(recovered.revision, 3);
  assert.equal(recovered.manifest.preformFormFilePath, `${repackedManifest.buildDir}/repacked-review.form`);
  assert.deepEqual(f.store.getPreformProject({ shop, id: current.id }), current);
  assert.deepEqual(f.store.getPrintBuildReservations({ shop }), reservationsBefore);
  assert.deepEqual(f.db.prepare('SELECT * FROM print_queue_items').all(), queueBefore);
  assert.equal(f.db.prepare('SELECT total_changes() AS count').get().count, changesBefore);
  assert.equal(queueBefore[0].stageKey, 'in_build');
  assert.deepEqual(staleResult.manifest.sourceQueueItems, f.project().manifest.sourceQueueItems);
});

test('duplicate local preparations retain their existing conflict behavior', t => {
  const f = fixture(t, { remote: false });
  const result = { manifest: clone(f.project().manifest), preform: { formFilePath: f.files.review } };
  assert.throws(() => savePreparedPreformProject({ store: f.store, shop, userId: 'operator',
    items: result.manifest.sourceQueueItems, buildResult: result }), error => error.status === 409);
  assert.equal(f.store.getPreformProject({ shop, id: f.project().id }).revision, 1);
});

test('remote preparation recovery never reuses another shop project with the same build id', t => {
  const f = fixture(t);
  const otherShop = 'shop-b.myshopify.com';
  const original = clone(f.project());
  f.db.prepare(`INSERT INTO print_queue_items (shop, id, stageKey, sku, quantity, childItemsJson)
    VALUES (?,99,?,?,1,?)`).run(otherShop, 'needs_printed', 'A', '[]');
  const otherRoot = `preform-worker://${crypto.createHash('sha256').update(otherShop).digest('hex')}/sls-build-route`;
  const otherManifest = JSON.parse(JSON.stringify(original.manifest).split(original.manifest.buildDir).join(otherRoot));
  otherManifest.sourceQueueItems[0].id = 99;
  otherManifest.preformBuilds[0].parts[0].queueItemIds = [99];
  const result = { manifest: otherManifest, preform: { formFilePath: otherManifest.preformFormFilePath } };
  const created = savePreparedPreformProject({ store: f.store, shop: otherShop, userId: 'operator',
    items: otherManifest.sourceQueueItems, buildResult: result });
  assert.equal(created.revision, 1);
  assert.equal(created.manifest.buildDir, otherRoot);
  assert.deepEqual(f.store.getPreformProject({ shop, id: original.id }), original);
  assert.deepEqual(f.store.getPreformProject({ shop: otherShop, id: created.id }), created);
  assert.equal(f.db.prepare('SELECT COUNT(*) AS count FROM preform_projects').get().count, 2);
});

for (const operation of ['repack', 'rebuild']) {
  test(`${operation} uses current Sheet CAGE flags and preserves choices for missing SKU rows`, async t => {
    const f = fixture(t, { failUpdate: true,
      sheetRows: [['A', { cage: 'Yes' }], ['B', { cage: 'No' }]],
      configureManifest(manifest) {
        manifest.preformBuilds[0].jobs = [
          { sku: 'A', requiresCage: false }, { sku: 'B', requiresCage: true }, { sku: 'REMOVED', requiresCage: true },
        ];
        manifest.sourceQueueItems[0].requiresCage = false;
      },
    });
    const before = clone(f.project());
    const result = await f.call('POST', '/api/preform-projects/:id/actions', { body: { operation } });
    assert.equal(result.status, 503);
    assert.deepEqual(f.updates[0].settings.cageFlags, { A: true, B: false });
    assert.equal(f.updates[0].project.manifest.sourceQueueItems[0].requiresCage, true);
    assert.equal(f.updates[0].project.manifest.preformBuilds[0].jobs[2].requiresCage, true);
    assert.deepEqual({ ...f.project(), reviewError: before.reviewError }, before,
      'failed planning must not persist refreshed flags or geometry');
    assert.equal(f.sheetReads.length, 1);
  });
}

test('overstock caging comes from the catalog sheet flag rather than request input', async t => {
  const f = fixture(t, { catalogItems: [{ sku: 'A', title: 'Small A', typeRaw: 'SLS', requiresCage: true }] });
  const result = await f.call('POST', '/api/preform-projects/:id/actions', {
    body: { operation: 'overstock', sceneKey: 'scene-1', parts: [{ sku: 'A', quantity: 3, requiresCage: false }] },
  });
  assert.equal(result.status, 200);
  assert.equal(f.updates[0].parts[0].requiresCage, true);
  assert.equal(f.updates[0].settings.cageFlags, undefined, 'top-up must keep the existing reviewed geometry');
});

test('release keeps saved cage choices even when the Sheet flag changed', async t => {
  const f = fixture(t, { sheetRows: [['A', { cage: 'No' }]], configureManifest(manifest) {
    manifest.sourceQueueItems[0].requiresCage = true;
    manifest.preformBuilds[0].jobs = [{ sku: 'A', requiresCage: true }];
    manifest.preformBuilds[0].packingValidation = { valid: true, version: 2, checks: ['cage-frame-clearance'] };
  } });
  const result = await f.call('POST', '/api/preform-projects/:id/actions', { body: { operation: 'release', sceneKey: 'scene-1' } });
  assert.equal(result.status, 200);
  assert.equal(f.sheetReads.length, 0);
  assert.equal(f.updates[0].settings.cageFlags, undefined);
  assert.equal(f.project().manifest.preformBuilds[0].jobs[0].requiresCage, true);
  assert.equal(f.db.prepare('SELECT stageKey FROM print_queue_items').get().stageKey, 'in_build');
});

test('review serialization includes cage metadata and a separate cage count', async t => {
  const cage = { label: 'Small parts', partCount: 12, partSpacingMm: 1.5, holeSizeMm: 2.4, dimensions: { x: 40, y: 30, z: 20 } };
  const f = fixture(t, { configureManifest(manifest) { manifest.preformBuilds[0].cages = [cage]; } });
  const response = await f.call('GET', '/api/preform-projects/:id');
  assert.equal(response.data.project.builds[0].count, 1);
  assert.equal(response.data.project.builds[0].cageCount, 1);
  assert.deepEqual(response.data.project.builds[0].cages, [cage]);
});

const recoveredFile = { id: 'file-B', name: 'B.stl', modifiedTime: 'new-version' };
const missingB = { sourceType: 'catalog', sku: 'B', quantity: 1, queueItemIds: [1] };
const recoveryEntry = status => ({ sku: 'B', orientationKey: 'B', quantity: 1, status,
  orientationStatus: status === 'orientation_required' ? 'missing' : 'current', driveFile: recoveredFile });

test('recovery notices flag newly available unoriented files without repeatedly replacing their request', async t => {
  const f = fixture(t, { pendingParts: [missingB],
    recovery: { entries: [recoveryEntry('orientation_required')], orientationRequiredCount: 1, readyCount: 0 },
    configureManifest(manifest) { manifest.missingFiles = [missingB]; },
  });
  const before = clone(f.project());
  const first = await f.call('GET', '/api/preform-projects/:id/recovery');
  await f.call('GET', '/api/preform-projects/:id/recovery');
  assert.equal(f.flags.length, 1);
  assert.deepEqual(f.flags[0].requirements, [{ sku: 'B', status: 'missing', driveFile: recoveredFile }]);
  assert.equal(first.data.orientationRequired[0].sku, 'B');
  assert.ok(first.data.reviewStatus.issues.some(issue => issue.code === 'ORIENTATION_REQUIRED'));
  assert.deepEqual(f.project(), before);
  assert.equal(f.updates.length, 0);
});

for (const operation of ['repack', 'rebuild']) {
  test(`${operation} stops before packing when recovered models need orientation, keeping a warned review download`, async t => {
    const f = fixture(t, { pendingParts: [missingB],
      recovery: { entries: [recoveryEntry('orientation_required')], orientationRequiredCount: 1, readyCount: 0 },
      configureManifest(manifest) { manifest.missingFiles = [missingB]; },
    });
    const before = clone(f.project());
    const reservations = f.store.getPrintBuildReservations({ shop });
    const result = await f.call('POST', '/api/preform-projects/:id/actions', { body: { operation } });
    assert.equal(result.status, 409);
    assert.equal(result.data.code, 'PRINT_ORIENTATION_REQUIRED');
    assert.equal(f.updates.length, 0, 'no worker geometry operation starts');
    assert.equal(f.flags[0].requirements[0].sku, 'B');
    assert.equal(f.project().reviewError, before.reviewError, 'file-check failures do not invalidate the previous layout');
    assert.equal(f.project().revision, before.revision);
    assert.deepEqual(f.project().manifest, before.manifest);
    assert.deepEqual(f.store.getPrintBuildReservations({ shop }), reservations);
    assert.ok(result.data.project.reviewStatus.issues.some(issue => issue.code === 'ORIENTATION_REQUIRED'));
    const review = await f.call('GET', '/api/preform-projects/:id/review');
    assert.equal(review.status, 200);
    assert.equal(review.headers['X-PreForm-Review-Status'], 'warning');
    assert.equal(f.sent.at(-1).file, f.files.review);
    assert.equal(f.sent.at(-1).filename, downloadName(f, 'review').replace(/\.form$/, '-WARNING-REVIEW-ONLY.form'));
  });
}

test('repack requests recovered ready models and loads their saved orientations rather than silently omitting them', async t => {
  const f = fixture(t, { pendingParts: [missingB],
    recovery: { entries: [recoveryEntry('ready')], readyCount: 1, orientationRequiredCount: 0 },
    configureManifest(manifest) { manifest.missingFiles = [missingB]; },
  });
  const result = await f.call('POST', '/api/preform-projects/:id/actions', { body: { operation: 'repack' } });
  assert.equal(result.status, 200);
  assert.equal(f.updates[0].settings.recoverMissingParts, true);
  assert.ok(f.orientationLookups.at(-1).includes('B'));
  assert.deepEqual(f.updates[0].settings.partOrientations.B.orientation, { x: 0.2, y: 0, z: 0 });
  assert.equal(f.updates[0].operation, 'repack');
  assert.ok(result.data.reviewStatus.issues.some(issue => issue.code === 'MISSING_PARTS'),
    'a worker response still omitting parts must retain its warning');
});

test('files that remain missing do not block repacking available models, but downloads retain warnings', async t => {
  const f = fixture(t, { pendingParts: [missingB],
    recovery: { entries: [{ ...missingB, status: 'missing' }], readyCount: 0, orientationRequiredCount: 0 },
    configureManifest(manifest) { manifest.missingFiles = [missingB]; },
  });
  const result = await f.call('POST', '/api/preform-projects/:id/actions', { body: { operation: 'repack' } });
  assert.equal(result.status, 200);
  assert.equal(f.updates.length, 1);
  assert.equal(f.updates[0].settings.recoverMissingParts, undefined);
  assert.equal(result.data.reviewStatus.level, 'warning');
  assert.ok(result.data.reviewStatus.issues.some(issue => issue.code === 'MISSING_PARTS'));
});

test('failed operations remain visible after refresh and on downloads until a successful saved update', async t => {
  const f = fixture(t, { failUpdate: true });
  const before = clone(f.project());
  await f.call('POST', '/api/preform-projects/:id/actions', { body: { operation: 'repack' } });
  const refreshed = await f.call('GET', '/api/preform-projects/:id');
  assert.equal(refreshed.data.project.reviewStatus.level, 'error');
  const review = await f.call('GET', '/api/preform-projects/:id/review');
  assert.equal(review.headers['X-PreForm-Review-Status'], 'error');
  assert.match(f.sent.at(-1).filename, /WARNING-REVIEW-ONLY\.form$/);
  assert.deepEqual(f.project().manifest, before.manifest);
  f.service.updateSavedPreformProject = async args => ({ manifest: clone(args.project.manifest),
    repackedBuildCount: 1, workerRequest: { jobId: 'finished-job' } });
  const success = await f.call('POST', '/api/preform-projects/:id/actions', { body: { operation: 'repack' } });
  assert.equal(success.status, 200);
  assert.equal(f.project().reviewError, null);
  assert.equal(success.data.project.reviewStatus.level, 'ok');
});

test('proven invalid packing cannot be released while review and existing exports remain available with warning filenames', async t => {
  const f = fixture(t, { released: true, configureManifest(manifest) {
    manifest.preformBuilds[0].packingValidation = { valid: false };
  } });
  const result = await f.call('POST', '/api/preform-projects/:id/actions', { body: { operation: 'release', sceneKey: 'scene-1' } });
  assert.equal(result.status, 409);
  assert.equal(f.updates.length, 0);
  const review = await f.call('GET', '/api/preform-projects/:id/review');
  const exported = await f.call('GET', '/api/preform-projects/:id/export');
  assert.equal(review.status, 200);
  assert.equal(exported.status, 200);
  assert.ok(f.sent.every(call => call.filename.endsWith('-WARNING-REVIEW-ONLY.form')));
  assert.equal(exported.headers['X-PreForm-Review-Status'], 'error');
});

test('stale requests and invalid operations cannot mark a healthy saved project as failed', async t => {
  const f = fixture(t);
  assert.equal((await f.call('POST', '/api/preform-projects/:id/actions', { body: { operation: 'repack', revision: 0 } })).status, 409);
  assert.equal((await f.call('POST', '/api/preform-projects/:id/actions', { body: { operation: 'unknown' } })).status, 400);
  assert.equal(f.project().reviewError, null);
});

test('returning an invalid project frees its cards without contacting PreForm, Drive or the sheet', async t => {
  const f = fixture(t, { remote: false, failUpdate: true, configureManifest(manifest) {
    manifest.missingFiles = [{ sku: 'MISSING', quantity: 1 }];
    manifest.preformBuilds[0].packingValidation = { valid: false };
  } });
  const result = await f.call('POST', '/api/preform-projects/:id/actions', { body: { operation: 'return_to_queue' } });
  assert.equal(result.status, 200);
  assert.equal(result.data.returnedItemCount, 1);
  assert.equal(result.data.returnedQuantity, 1);
  assert.equal(result.data.project.canReturnToQueue, false);
  assert.ok(result.data.project.returnedToQueueAt);
  assert.equal(result.data.project.isRedundant, true);
  assert.equal(result.data.project.statusLabel, 'Redundant — parts returned to queue');
  assert.deepEqual(f.store.getPrintBuildReservations({ shop }), {});
  assert.equal(f.db.prepare('SELECT stageKey FROM print_queue_items WHERE id = 1').get().stageKey, 'needs_printed');
  assert.equal(f.store.listPreformProjects({ shop }).length, 0);
  const recovery = await f.call('GET', '/api/preform-projects/:id/recovery');
  assert.equal(recovery.data.recovery.canRegenerate, false);
  assert.deepEqual(recovery.data.orientationRequired, []);
  assert.equal(f.updates.length + f.sheetReads.length + f.recoveryCalls.length + f.orientationLookups.length, 0);
  const review = await f.call('GET', '/api/preform-projects/:id/review');
  assert.equal(review.headers['X-PreForm-Review-Status'], 'warning');
  assert.match(review.downloaded.filename, /REDUNDANT-DO-NOT-PRINT/);
  assert.ok(fs.existsSync(review.downloaded.file));
  assert.match(result.data.project.reviewStatus.message, /Redundant build.*do not print/);
});

test('unprinted released cards can be returned, while cancelled exports and later mutations are refused', async t => {
  const f = fixture(t);
  await f.call('POST', '/api/preform-projects/:id/actions', { body: { operation: 'release', sceneKey: 'scene-1' } });
  assert.equal(f.db.prepare('SELECT stageKey FROM print_queue_items WHERE id = 1').get().stageKey, 'in_build');
  const returned = await f.call('POST', '/api/preform-projects/:id/actions', { body: { operation: 'return_to_queue' } });
  assert.equal(returned.status, 200);
  assert.equal(returned.data.project.exportUrl, null);
  assert.equal(f.db.prepare('SELECT stageKey FROM print_queue_items WHERE id = 1').get().stageKey, 'needs_printed');
  assert.equal((await f.call('GET', '/api/preform-projects/:id/export')).status, 409);
  for (const operation of ['release', 'repack', 'rebuild', 'overstock', 'return_to_queue']) {
    assert.equal((await f.call('POST', '/api/preform-projects/:id/actions', { body: { operation } })).status, 409);
  }
  assert.equal(f.updates.length, 1);
});

test('return requests require the current revision, tenant and authenticated operator', async t => {
  const f = fixture(t);
  for (const options of [
    { auth: null }, { auth: { shop: 'other-shop', userId: 'operator' } }, { body: { revision: 0 } },
  ]) {
    const result = await f.call('POST', '/api/preform-projects/:id/actions', {
      ...options, body: { operation: 'return_to_queue', ...options.body },
    });
    assert.ok([401, 404, 409].includes(result.status));
  }
  assert.equal(f.project().revision, 1);
  assert.equal(f.store.getPrintBuildReservations({ shop })[1].projectId, f.project().id);
});

test('a stale remote prepare receipt is retired and the combined current queue is prepared once', async t => {
  const f = fixture(t);
  const oldManifest = clone(f.project().manifest);
  f.store.returnPreformProjectToQueue({ shop, id: f.project().id, expectedRevision: 1, userId: 'operator' });
  f.db.prepare(`INSERT INTO print_queue_items (shop, id, stageKey, sku, quantity, childItemsJson)
    VALUES (?, 2, 'needs_printed', 'B', 3, '[]')`).run(shop);
  const items = [...oldManifest.sourceQueueItems, { id: 2, sku: 'B', quantity: 3, childItems: [] }];
  const fresh = { ...clone(oldManifest), buildId: 'sls-build-combined', sourceQueueItems: items };
  const results = [oldManifest, fresh].map((manifest, index) => ({ manifest,
    preform: { formFilePath: manifest.preformFormFilePath }, workerRequest: { jobId: `job-${index}` } }));
  const attempts = [], acknowledged = [];
  const service = {
    preparePreformBuildFromQueueItems: async (requested, settings, auth) => {
      attempts.push({ requested: clone(requested), settings, auth });
      return results[attempts.length - 1];
    },
    completePreformWorkerRequest: result => acknowledged.push(result.workerRequest.jobId),
  };
  const saved = await prepareAndSavePreformProject({ store: f.store, shop, userId: 'operator', items,
    settings: { driveFolderIds: ['fixture'] }, service });
  assert.equal(saved.project.id, 'sls-build-combined');
  assert.equal(attempts.length, 2);
  assert.deepEqual(attempts.map(attempt => attempt.requested), [items, items]);
  assert.deepEqual(acknowledged, ['job-0', 'job-1']);
  assert.ok(f.store.getPreformProject({ shop, id: oldManifest.buildId }).manifest.returnedToQueueAt);
  assert.deepEqual(Object.keys(f.store.getPrintBuildReservations({ shop })).sort(), ['1', '2']);
});

test('a receipt that cannot be cleared cannot repeatedly resurrect a returned project', async t => {
  const f = fixture(t);
  const manifest = clone(f.project().manifest);
  f.store.returnPreformProjectToQueue({ shop, id: f.project().id, expectedRevision: 1, userId: 'operator' });
  let attempts = 0;
  await assert.rejects(prepareAndSavePreformProject({ store: f.store, shop, items: manifest.sourceQueueItems, settings: {},
    service: {
      preparePreformBuildFromQueueItems: async () => { attempts += 1; return { manifest,
        preform: { formFilePath: manifest.preformFormFilePath }, workerRequest: { jobId: 'stuck' } }; },
      completePreformWorkerRequest() {},
    },
  }), error => error.code === 'PREFORM_PROJECT_RETURNED' && error.status === 409);
  assert.equal(attempts, 2);
  assert.equal(f.store.listPreformProjects({ shop }).length, 0);
});

test('saved build packing runs in a background task and its completed project is available after reconnecting', async t => {
  const f = fixture(t);
  let begin, finish;
  const started = new Promise(resolve => { begin = resolve; });
  const gate = new Promise(resolve => { finish = resolve; });
  f.service.updateSavedPreformProject = async args => {
    args.onProgress({ stage: 'packing', label: 'Packing cages and parts' });
    begin();
    await gate;
    return { manifest: clone(args.project.manifest), repackedBuildCount: 1 };
  };
  const response = await f.call('POST', '/api/preform-projects/:id/actions', { body: { operation: 'repack', async: true } });
  assert.equal(response.status, 202);
  assert.equal(response.data.task.status, 'queued');
  await started;
  const running = f.store.getCurrentPreformTask({ shop });
  assert.equal(running.id, response.data.task.id);
  assert.equal(running.progress.stage, 'packing');
  assert.equal(running.progress.completed, undefined);
  const duplicate = await f.call('POST', '/api/preform-projects/:id/actions', { body: { operation: 'repack', async: true } });
  assert.equal(duplicate.status, 202);
  assert.equal(duplicate.data.task.id, running.id);
  const different = await f.call('POST', '/api/preform-projects/:id/actions', { body: { operation: 'release', async: true } });
  assert.equal(different.status, 409);
  assert.equal(different.data.task.id, running.id);
  const legacy = await f.call('POST', '/api/preform-projects/:id/actions', { body: { operation: 'repack' } });
  assert.equal(legacy.status, 409);
  assert.equal(legacy.data.task.id, running.id);
  finish();
  await f.taskRunner.waitForIdle();
  const completed = f.store.getPreformTask({ shop, id: running.id });
  assert.equal(completed.status, 'succeeded');
  assert.equal(completed.result.project.revision, 2);
  assert.equal(completed.result.repackedBuildCount, 1);
});

test('async orientation preflight failures keep their actionable flags and last saved review download', async t => {
  const f = fixture(t, { configureManifest(manifest) { manifest.missingFiles = [{ sku: 'B', quantity: 1 }]; },
    recovery: { orientationRequiredCount: 1, readyCount: 0, entries: [{ sku: 'B', orientationKey: 'B',
      status: 'orientation_required', driveFile: { id: 'file-B', name: 'B.stl', modifiedTime: 'v1' } }] },
    pendingParts: [{ sku: 'B', quantity: 1 }],
  });
  const response = await f.call('POST', '/api/preform-projects/:id/actions', { body: { operation: 'repack', async: true } });
  assert.equal(response.status, 409);
  assert.equal(response.data.code, 'PRINT_ORIENTATION_REQUIRED');
  assert.equal(response.data.orientationRequired[0].sku, 'B');
  assert.match(response.data.project.reviewDownloadUrl, /\/review$/);
  assert.equal(f.store.getCurrentPreformTask({ shop }), null);
  assert.equal(f.updates.length, 0);
});


for (const operation of ['prepare', 'repack', 'rebuild', 'fill_queue', 'overstock']) {
  test(`${operation} file preflight is authenticated and creates no worker request or build task`, async t => {
    const f = fixture(t, { catalogItems: [{ sku: 'B', title: 'Part B' }] });
    f.db.prepare("INSERT INTO print_queue_items (shop,id,stageKey,sourceType,sku,quantity,childItemsJson) VALUES (?,2,'needs_printed','catalog','B',1,'[]')").run(shop);
    const entry = { sku: 'B', sourceType: 'catalog', quantity: 1, status: 'missing', reason: 'No matching file' };
    f.service.getPreformBuildPreflight = async ({ scope }) => require('../preformFilePreflight').createPreformFileCheck({ scope, entries: [entry] });
    const body = { operation, projectId: f.project().id, revision: 1, sceneKey: 'scene-1', sku: 'B', parts: [{ sku: 'B', quantity: 1 }] };
    const denied = await f.call('POST', '/api/print-queue/preform-preflight', { auth: null, body });
    assert.equal(denied.status, 401);
    const checked = await f.call('POST', '/api/print-queue/preform-preflight', { body });
    assert.equal(checked.status, 200);
    assert.equal(checked.data.preflight.missingFiles[0].sku, 'B');
    assert.equal(f.updates.length, 0);
    assert.equal(f.store.getCurrentPreformTask({ shop }), null);
    assert.equal(f.project().revision, 1);
  });
}

test('saved-build missing files require explicit matching consent before a background task is accepted', async t => {
  const f = fixture(t);
  f.service.getPreformBuildPreflight = async ({ scope }) => require('../preformFilePreflight').createPreformFileCheck({ scope,
    entries: [{ sku: 'B', sourceType: 'catalog', quantity: 1, status: 'missing', reason: 'Missing file' }] });
  const body = { operation: 'repack', async: true, projectId: f.project().id, revision: 1 };
  const checked = await f.call('POST', '/api/print-queue/preform-preflight', { body });
  const blocked = await f.call('POST', '/api/preform-projects/:id/actions', { body });
  assert.equal(blocked.status, 409);
  assert.equal(blocked.data.code, 'PREFORM_FILES_CONFIRMATION_REQUIRED');
  assert.equal(f.updates.length, 0);
  assert.equal(f.store.getCurrentPreformTask({ shop }), null);
  const accepted = await f.call('POST', '/api/preform-projects/:id/actions', { body: { ...body,
    preflight: { fingerprint: checked.data.preflight.fingerprint, allowMissing: true,
      missingKeys: checked.data.preflight.missingFiles.map(part => part.key) } } });
  assert.equal(accepted.status, 202);
  await f.taskRunner.waitForIdle();
  assert.equal(f.updates.length, 1);
  assert.deepEqual(f.updates[0].settings.filePreflight.allowedMissingKeys, checked.data.preflight.missingFiles.map(part => part.key));
});


test('a confirmed download failure remains excluded after its asynchronous task becomes current', async t => {
  const f = fixture(t);
  const entry = { sku: 'B', sourceType: 'catalog', quantity: 1, status: 'ready',
    driveFile: { id: 'file-B', name: 'B.stl', modifiedTime: 'version-1' } };
  f.service.getPreformBuildPreflight = async ({ scope }) => require('../preformFilePreflight').createPreformFileCheck({ scope, entries: [entry] });
  const body = { operation: 'repack', async: true, projectId: f.project().id, revision: 1 };
  const checked = await f.call('POST', '/api/print-queue/preform-preflight', { body });
  const check = checked.data.preflight;
  const failed = f.store.startPreformTask({ shop, userId: 'operator', operation: 'repack', projectId: f.project().id,
    input: { operation: 'repack' }, runToken: 'failed-download' }).task;
  f.store.updatePreformTask({ shop, id: failed.id, expectedRunToken: 'failed-download', status: 'failed',
    error: { code: 'PREFORM_FILES_CONFIRMATION_REQUIRED', preflight: { ...check,
      entries: check.entries.map(item => ({ ...item, status: 'missing', reason: 'Media download failed' })) } } });
  const retryCheck = await f.call('POST', '/api/print-queue/preform-preflight', { body });
  assert.equal(retryCheck.data.preflight.missingFiles[0].sku, 'B');
  const accepted = await f.call('POST', '/api/preform-projects/:id/actions', { body: { ...body,
    preflight: { fingerprint: check.fingerprint, allowMissing: true,
      missingKeys: retryCheck.data.preflight.missingFiles.map(item => item.key) } } });
  assert.equal(accepted.status, 202);
  await f.taskRunner.waitForIdle();
  assert.equal(f.updates.length, 1);
  assert.deepEqual(f.updates[0].settings.filePreflight.allowedMissingKeys, retryCheck.data.preflight.missingFiles.map(item => item.key));
  const completed = f.store.getPreformTask({ shop, id: accepted.data.task.id });
  assert.equal(completed.status, 'succeeded');
});

function addComponentCard(f, { id = 2, sku = 'ADAPTER', rootSku = sku, quantity = 2,
  stageKey = 'needs_printed', sourceType = 'catalog', customFileName = null,
  childItems = [{ sku: 'SHIM', parentSku: sku, quantity: 4 }, { sku: 'PIN', parentSku: sku, quantity: 2 }] } = {}) {
  f.db.prepare(`INSERT INTO print_queue_items
    (shop,id,sourceType,sku,rootSku,quantity,stageKey,childItemsJson,customFileName)
    VALUES (?,?,?,?,?,?,?,?,?)`).run(shop, id, sourceType, sku, rootSku, quantity, stageKey, JSON.stringify(childItems), customFileName);
}

test('component review is authenticated and shows live parent and per-source child stock locations without PreForm activity', async t => {
  const f = fixture(t, { componentSheetRows: [
    ['ROOT', { title: 'Adapter assembly', type: 'Adapter', location: 'A-1-1', secondaryLocation: 'B-2-2' }],
    ['SHIM', { title: 'Small shim', type: 'SLS', location: 'C-3-3', secondaryLocation: 'D-4-4' }],
    ['PIN', { title: 'Pin', type: 'SLS', location: 'E-5-5' }],
  ] });
  addComponentCard(f, { rootSku: 'ROOT' });
  addComponentCard(f, { id: 3, rootSku: 'ROOT', quantity: 1, childItems: [
    { sku: 'SHIM', parentSku: 'ADAPTER', quantity: 2 }, { sku: 'PIN', parentSku: 'ADAPTER', quantity: 1 },
  ] });
  addComponentCard(f, { id: 4, stageKey: 'printing' });
  addComponentCard(f, { id: 5, sourceType: 'custom', customFileName: 'manual.step' });
  f.service.getPreformBuildPreflight = () => assert.fail('Component review must precede file checks');
  const endpoint = '/api/print-queue/preform-components';
  assert.equal((await f.call('POST', endpoint, { auth: null })).status, 401);
  const response = await f.call('POST', endpoint, { body: { operation: 'prepare' } });
  assert.equal(response.status, 200);
  assert.equal(response.headers['Cache-Control'], 'private, no-store');
  const review = response.data.componentReview;
  assert.match(review.fingerprint, /^[a-f0-9]{64}$/);
  assert.equal(review.quantitySelectionVersion, 1);
  assert.equal(review.componentCount, 4);
  assert.equal(review.componentQuantity, 9);
  assert.equal(review.groups.length, 1);
  const group = review.groups[0];
  assert.equal(group.sku, 'ROOT');
  assert.equal(group.title, 'Adapter assembly');
  assert.equal(group.quantity, 3);
  assert.deepEqual(group.queueItemIds, [2, 3]);
  assert.equal(group.primaryLocation, 'A-1-1');
  assert.equal(group.secondaryLocation, 'B-2-2');
  assert.equal(group.isOverstock, true);
  const shims = group.parts.filter(part => part.sku === 'SHIM');
  assert.deepEqual(shims.map(part => [part.queueItemId, part.quantity]), [[2, 4], [3, 2]]);
  assert.equal(new Set(group.parts.map(part => part.key)).size, 4, 'identical SKUs remain selectable by source card');
  assert.equal(shims[0].primaryLocation, 'C-3-3');
  assert.equal(shims[0].secondaryLocation, 'D-4-4');
  assert.equal(shims[0].isOverstock, true);
  assert.deepEqual(f.componentSheetReads, [{ shop }]);
  assert.equal(f.sheetReads.length, 0, 'component locations use the tenant merged sheet');
  assert.equal(f.orientationLookups.length, 0);
  assert.equal(f.updates.length, 0);
  assert.equal(f.store.getCurrentPreformTask({ shop }), null);
});

test('fill-queue component review is scoped to selected unreserved cards and current project revision', async t => {
  const f = fixture(t);
  addComponentCard(f);
  addComponentCard(f, { id: 3, sku: 'OTHER' });
  const endpoint = '/api/print-queue/preform-components';
  const body = { operation: 'fill_queue', projectId: f.project().id, revision: 1, queueItemIds: [1, 2] };
  const reviewed = await f.call('POST', endpoint, { body });
  assert.equal(reviewed.status, 200);
  assert.deepEqual(reviewed.data.componentReview.groups.map(group => group.queueItemIds), [[2]],
    'the existing reserved card and unrelated incoming card are omitted');
  assert.equal((await f.call('POST', endpoint, { body: { ...body, revision: 0 } })).status, 409);
  assert.equal((await f.call('POST', endpoint, { auth: { shop: 'another-shop', userId: 'other' }, body })).status, 404);
  assert.equal((await f.call('POST', endpoint, { body: { operation: 'repack' } })).status, 400);
  assert.equal(f.updates.length, 0);
  assert.equal(f.orientationLookups.length, 0);
});

for (const operation of ['prepare', 'fill_queue']) {
  test(`${operation} file preflight rejects absent and stale component decisions before file or orientation checks`, async t => {
    const f = fixture(t);
    addComponentCard(f);
    f.service.getPreformBuildPreflight = () => assert.fail('Rejected component review must not look up files');
    const body = { operation, projectId: f.project().id, revision: 1, queueItemIds: [2] };
    const missing = await f.call('POST', '/api/print-queue/preform-preflight', { body });
    assert.equal(missing.status, 409);
    assert.equal(missing.data.code, 'PREFORM_COMPONENT_SELECTION_REQUIRED');
    const reviewed = await f.call('POST', '/api/print-queue/preform-components', { body });
    const review = reviewed.data.componentReview;
    const componentSelection = { fingerprint: review.fingerprint,
      selectedKeys: review.groups.flatMap(group => group.parts.map(part => part.key)) };
    f.db.prepare('UPDATE print_queue_items SET quantity=3 WHERE id=2').run();
    const stale = await f.call('POST', '/api/print-queue/preform-preflight', { body: { ...body, componentSelection } });
    assert.equal(stale.status, 409);
    assert.equal(stale.data.code, 'PREFORM_COMPONENT_SELECTION_STALE');
    assert.equal(f.orientationLookups.length, 0);
    assert.equal(f.flags.length, 0);
    assert.equal(f.updates.length, 0);
    assert.equal(f.store.getCurrentPreformTask({ shop }), null);
  });

  test(`${operation} rejects an excessive component quantity before checking files or accepting a task`, async t => {
    const f = fixture(t);
    addComponentCard(f);
    f.service.getPreformBuildPreflight = () => assert.fail('Invalid quantities must precede file checks');
    const body = { operation, projectId: f.project().id, revision: 1, queueItemIds: [2], async: true };
    const response = await f.call('POST', '/api/print-queue/preform-components', { body });
    const review = response.data.componentReview, part = review.groups[0].parts.find(part => part.sku === 'SHIM');
    const componentSelection = { fingerprint: review.fingerprint, selectedKeys: [part.key],
      quantities: [{ key: part.key, quantity: part.quantity + 1 }] };
    const checked = await f.call('POST', '/api/print-queue/preform-preflight', { body: { ...body, componentSelection } });
    assert.equal(checked.status, 400);
    assert.equal(checked.data.code, 'PREFORM_COMPONENT_QUANTITY_INVALID');
    if (operation === 'fill_queue') {
      const action = await f.call('POST', '/api/preform-projects/:id/actions', { body: { ...body, componentSelection } });
      assert.equal(action.status, 400);
      assert.equal(action.data.code, 'PREFORM_COMPONENT_QUANTITY_INVALID');
    }
    assert.equal(f.orientationLookups.length, 0);
    assert.equal(f.updates.length, 0);
    assert.equal(f.store.getCurrentPreformTask({ shop }), null);
  });
}

test('fill-queue action cannot bypass component review by directly requesting an asynchronous build', async t => {
  const f = fixture(t);
  addComponentCard(f);
  f.service.getPreformBuildPreflight = () => assert.fail('Selection must be checked before file preflight');
  const body = { operation: 'fill_queue', queueItemIds: [2], async: true };
  const result = await f.call('POST', '/api/preform-projects/:id/actions', { body });
  assert.equal(result.status, 409);
  assert.equal(result.data.code, 'PREFORM_COMPONENT_SELECTION_REQUIRED');
  const response = await f.call('POST', '/api/print-queue/preform-components', {
    body: { ...body, projectId: f.project().id },
  });
  const review = response.data.componentReview;
  const componentSelection = { fingerprint: review.fingerprint, selectedKeys: [] };
  f.db.prepare('UPDATE print_queue_items SET quantity=3 WHERE id=2').run();
  const stale = await f.call('POST', '/api/preform-projects/:id/actions', { body: { ...body, componentSelection } });
  assert.equal(stale.status, 409);
  assert.equal(stale.data.code, 'PREFORM_COMPONENT_SELECTION_STALE');
  assert.equal(f.orientationLookups.length, 0);
  assert.equal(f.updates.length, 0);
  assert.equal(f.store.getCurrentPreformTask({ shop }), null);
  assert.equal(f.project().revision, 1);
});

test('fill-queue carries selected components through file preflight and durable background execution', async t => {
  const f = fixture(t);
  addComponentCard(f);
  const body = { operation: 'fill_queue', projectId: f.project().id, revision: 1, queueItemIds: [2], async: true };
  const response = await f.call('POST', '/api/print-queue/preform-components', { body });
  const review = response.data.componentReview;
  const componentSelection = { fingerprint: review.fingerprint,
    selectedKeys: review.groups.flatMap(group => group.parts.filter(part => part.sku === 'SHIM').map(part => part.key)) };
  componentSelection.quantities = [{ key: componentSelection.selectedKeys[0], quantity: 1 },
    { key: review.groups[0].parts.find(part => part.sku === 'PIN').key, quantity: 0 }];
  const fileChecks = [];
  f.service.getPreformBuildPreflight = async args => {
    fileChecks.push(clone(args));
    const skus = f.service.getPrintQueueOrientationKeys(args.items);
    return require('../preformFilePreflight').createPreformFileCheck({ scope: args.scope, entries: skus.map(sku => ({
      sku, quantity: 1, sourceType: 'catalog', status: sku === 'PIN' ? 'orientation_required' : 'ready',
      driveFile: { id: `file-${sku}`, name: `${sku}.stl`, modifiedTime: 'v1' },
    })) });
  };
  const checked = await f.call('POST', '/api/print-queue/preform-preflight', { body: { ...body, componentSelection } });
  assert.equal(checked.status, 200);
  assert.deepEqual(checked.data.preflight.orientationRequired, []);
  assert.deepEqual(checked.data.preflight.entries.map(part => part.sku).sort(), ['ADAPTER', 'SHIM']);
  const accepted = await f.call('POST', '/api/preform-projects/:id/actions', { body: { ...body, componentSelection } });
  assert.equal(accepted.status, 202);
  await f.taskRunner.waitForIdle();
  const completed = f.store.getPreformTask({ shop, id: accepted.data.task.id, includeInput: true });
  assert.equal(completed.status, 'succeeded');
  assert.deepEqual(completed.input.componentSelection, componentSelection);
  assert.equal(f.updates.length, 1);
  const item = f.updates[0].queueItems[0];
  assert.equal(item.quantity, 2);
  assert.deepEqual(item.childItems.map(part => [part.sku, part.quantity, part.preformBuildExcluded]),
    [['SHIM', 4, false], ['PIN', 2, true]]);
  assert.equal(item.childItems[0].preformBuildQuantity, 1);
  assert.equal(item.childItems[1].preformBuildQuantity, 0);
  assert.ok(fileChecks.every(check => check.items[0].childItems[0].preformBuildQuantity === 1));
  assert.ok(fileChecks.every(check => check.items[0].childItems[1].preformBuildExcluded === true));
  assert.ok(f.orientationLookups.every(skus => !skus.includes('PIN')));
  assert.equal(f.flags.length, 0);
  assert.deepEqual(JSON.parse(f.db.prepare('SELECT childItemsJson FROM print_queue_items WHERE id=2').get().childItemsJson),
    [{ sku: 'SHIM', parentSku: 'ADAPTER', quantity: 4 }, { sku: 'PIN', parentSku: 'ADAPTER', quantity: 2 }],
    'selection is a build decision and does not edit the queued part requirements');
});

test('loading a component review and rejecting invalid quantities do not remember an unconfirmed choice', async t => {
  const f = fixture(t);
  addComponentCard(f);
  const body = { operation: 'prepare' };
  const first = await f.call('POST', '/api/print-queue/preform-components', { body });
  const second = await f.call('POST', '/api/print-queue/preform-components', { body });
  assert.equal(first.status, 200);
  assert.deepEqual(second.data.componentReview, first.data.componentReview);
  assert.ok(first.data.componentReview.groups[0].parts.every(part => part.suggestedQuantity === undefined));
  assert.equal(f.db.prepare('SELECT COUNT(*) AS count FROM preform_component_choices').get().count, 0);
  const review = first.data.componentReview, part = review.groups[0].parts.find(part => part.sku === 'SHIM');
  const rejected = await f.call('POST', '/api/print-queue/preform-preflight', { body: { ...body,
    componentSelection: { fingerprint: review.fingerprint, selectedKeys: [part.key],
      quantities: [{ key: part.key, quantity: part.quantity + 1 }] },
  } });
  assert.equal(rejected.status, 400);
  assert.equal(rejected.data.code, 'PREFORM_COMPONENT_QUANTITY_INVALID');
  assert.equal(f.db.prepare('SELECT COUNT(*) AS count FROM preform_component_choices').get().count, 0);
});

test('confirmed component quantities survive an orientation failure and subsequent review is read-only', async t => {
  const f = fixture(t);
  addComponentCard(f);
  const body = { operation: 'fill_queue', projectId: f.project().id, revision: 1, queueItemIds: [2], async: true };
  const response = await f.call('POST', '/api/print-queue/preform-components', { body });
  const review = response.data.componentReview, shim = review.groups[0].parts.find(part => part.sku === 'SHIM');
  const componentSelection = { fingerprint: review.fingerprint, selectedKeys: [shim.key],
    quantities: [{ key: shim.key, quantity: 1 }] };
  f.service.getPreformBuildPreflight = async ({ scope }) => require('../preformFilePreflight').createPreformFileCheck({ scope,
    entries: [{ sku: 'SHIM', sourceType: 'catalog', quantity: 1, status: 'orientation_required',
      driveFile: { id: 'test-shim', name: 'SHIM.stl', modifiedTime: 'v1' } }] });
  const failed = await f.call('POST', '/api/preform-projects/:id/actions', { body: { ...body, componentSelection } });
  assert.equal(failed.status, 409);
  assert.equal(failed.data.code, 'PRINT_ORIENTATION_REQUIRED');
  assert.equal(f.updates.length, 0);
  assert.equal(f.store.getCurrentPreformTask({ shop }), null);
  const remembered = f.db.prepare('SELECT * FROM preform_component_choices WHERE shop=? AND queueItemId=2').get(shop);
  assert.ok(remembered);
  const retried = await f.call('POST', '/api/print-queue/preform-components', { body });
  assert.equal(retried.status, 200);
  assert.equal(retried.data.componentReview.fingerprint, review.fingerprint,
    'suggestions cannot invalidate the receipt that saved them');
  assert.deepEqual(retried.data.componentReview.groups[0].parts.map(part => [part.sku, part.quantity, part.suggestedQuantity]),
    [['PIN', 2, 0], ['SHIM', 4, 1]]);
  assert.deepEqual(f.db.prepare('SELECT * FROM preform_component_choices WHERE shop=? AND queueItemId=2').get(shop), remembered,
    'simply reopening the review must not update confirmation metadata');
});

test('confirmed preflight quantities are suggested after returning the same queue card but never inherited by a new card', async t => {
  const f = fixture(t);
  addComponentCard(f);
  const body = { operation: 'prepare' };
  const response = await f.call('POST', '/api/print-queue/preform-components', { body });
  const review = response.data.componentReview, shim = review.groups[0].parts.find(part => part.sku === 'SHIM');
  const componentSelection = { fingerprint: review.fingerprint, selectedKeys: [shim.key],
    quantities: [{ key: shim.key, quantity: 1 }] };
  const checked = await f.call('POST', '/api/print-queue/preform-preflight', { body: { ...body, componentSelection } });
  assert.equal(checked.status, 200);
  const confirmed = await f.call('POST', '/api/print-queue/preform-components', { body });
  assert.deepEqual(confirmed.data.componentReview.groups[0].parts.map(part => [part.sku, part.suggestedQuantity]),
    [['PIN', 0], ['SHIM', 1]]);
  assert.equal(confirmed.data.componentReview.fingerprint, review.fingerprint);

  const fillBody = { operation: 'fill_queue', projectId: f.project().id, queueItemIds: [2] };
  const fillReview = (await f.call('POST', '/api/print-queue/preform-components', { body: fillBody })).data.componentReview;
  const fillSelection = { ...componentSelection, fingerprint: fillReview.fingerprint };
  f.service.updateSavedPreformProject = async args => {
    f.updates.push(args);
    const manifest = clone(args.project.manifest);
    manifest.sourceQueueItems.push(...clone(args.queueItems));
    manifest.preformBuilds[0].parts.push({ sku: 'ADAPTER', quantity: 2, queueItemIds: [2] },
      { sku: 'SHIM', quantity: 1, queueItemIds: [2] });
    manifest.preformBuilds[0].importedCount += 3;
    return { manifest };
  };
  const filled = await f.call('POST', '/api/preform-projects/:id/actions', { body: { ...fillBody, componentSelection: fillSelection } });
  assert.equal(filled.status, 200);
  assert.ok(f.store.getPrintBuildReservations({ shop })[2]);
  const returned = await f.call('POST', '/api/preform-projects/:id/actions', { body: { operation: 'return_to_queue' } });
  assert.equal(returned.status, 200);
  assert.equal(f.store.getPrintBuildReservations({ shop })[2], undefined);
  addComponentCard(f, { id: 3 });
  const fresh = await f.call('POST', '/api/print-queue/preform-components', { body });
  assert.equal(fresh.status, 200);
  const parts = fresh.data.componentReview.groups.find(group => group.sku === 'ADAPTER').parts;
  assert.deepEqual(parts.filter(part => part.queueItemId === 2).map(part => [part.sku, part.suggestedQuantity]),
    [['PIN', 0], ['SHIM', 1]]);
  assert.ok(parts.filter(part => part.queueItemId === 3).every(part => part.suggestedQuantity === undefined),
    'a new request for the same SKUs needs its own operator decision');
});
