const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const Database = require('better-sqlite3');
const { createPreformProjectStore } = require('../preformProjects');
const { createPreformProjectRouter } = require('../preformProjectRoutes');
const { getPreformReviewStatus } = require('../preformReviewStatus');

const clone = value => JSON.parse(JSON.stringify(value));

function fixture(t, { missing = true, packingInvalid = true } = {}) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'preform-approval-'));
  const db = new Database(':memory:');
  t.after(() => { db.close(); fs.rmSync(directory, { recursive: true, force: true }); });
  db.exec(`CREATE TABLE print_queue_items (
    id INTEGER PRIMARY KEY AUTOINCREMENT, shop TEXT, queueKey TEXT DEFAULT 'sls', sourceType TEXT DEFAULT 'catalog',
    sku TEXT, rootSku TEXT, parentSku TEXT, title TEXT, typeRaw TEXT, location TEXT, quantity INTEGER, rsq INTEGER,
    stageKey TEXT, childItemsJson TEXT, customFileName TEXT, customFileUrl TEXT, notes TEXT, createdBy TEXT,
    createdAt TEXT, updatedAt TEXT, completedAt TEXT, putAwayAt TEXT, removedAt TEXT, removedBy TEXT,
    isRework INTEGER NOT NULL DEFAULT 0
  )`);
  const sources = [{ id: 1, sku: 'A', quantity: 1, sourceType: 'catalog', childItems: [] },
    { id: 2, sku: 'B', quantity: 1, sourceType: 'catalog', childItems: [] }];
  const add = db.prepare(`INSERT INTO print_queue_items
    (id, shop, sku, quantity, stageKey, childItemsJson, createdAt, updatedAt)
    VALUES (?, 'shop-a', ?, ?, 'needs_printed', '[]', 'before', 'before')`);
  sources.forEach(item => add.run(item.id, item.sku, item.quantity));
  const store = createPreformProjectStore(db);
  const formPath = path.join(directory, 'all-scenes.form');
  fs.writeFileSync(formPath, 'Original combined FORM bytes');
  const sourceJob = { sku: 'A', purpose: 'queued', quantity: 1, queueItemIds: [1], instanceName: 'A 1' };
  const stockJobs = [1, 2].map(n => ({ sku: 'SMALL', purpose: 'overstock', quantity: 1,
    queueItemIds: [], instanceName: `SMALL ${n}` }));
  const manifest = { buildId: 'sls-build-approval', buildDir: directory, preformFormFilePath: formPath,
    sourceQueueItems: sources, queueItemIds: [1, 2],
    missingFiles: missing ? [{ sku: 'B', quantity: 1, queueItemIds: [2], reason: 'Missing model' }] : [],
    skippedCustomItems: [],
    preformBuilds: [{ buildId: 'scene-one', importedCount: 3, heightRatio: .25, massPackingDensity: .08,
      packingValidation: { valid: !packingInvalid, version: 1, modelCount: 3 },
      jobs: [sourceJob, ...stockJobs],
      parts: [{ sku: 'A', purpose: 'queued', quantity: 1, queueItemIds: [1] },
        { sku: 'SMALL', purpose: 'overstock', quantity: 2, queueItemIds: [] }] }],
  };
  const project = store.savePreformProjectRecord({ shop: 'shop-a', id: manifest.buildId, manifest,
    createdBy: 'preparer' });
  const rows = () => db.prepare('SELECT * FROM print_queue_items ORDER BY id').all();
  const read = () => store.getPreformProject({ shop: 'shop-a', id: project.id });
  const approve = (extra = {}) => store.approvePreformProject({ shop: 'shop-a', id: project.id,
    expectedRevision: read().revision, userId: 'reviewer', ...extra });
  return { db, store, project, directory, formPath, rows, read, approve };
}

function api(f) {
  const state = { auth: { shop: 'shop-a', userId: 'operator' }, activeTask: null, externalCalls: [] };
  const forbidden = name => () => { state.externalCalls.push(name); throw new Error(`Approval called ${name}`); };
  const router = createPreformProjectRouter({
    store: { ...f.store, getCurrentPreformTask: () => state.activeTask,
      getPrintQueueSettings: forbidden('queue settings') },
    resolveAuth: () => state.auth,
    fetchSheet: forbidden('Google Sheet'), buildCatalog: forbidden('catalogue'),
    service: { updateSavedPreformProject: forbidden('PreForm worker'),
      getPendingPreformProjectParts: forbidden('recovery'),
      getPrintQueueOrientationKeys: forbidden('orientation lookup') },
    taskRunner: { respond: forbidden('async task') },
  });
  const action = router.stack.find(layer => layer.route?.path === '/api/preform-projects/:id/actions'
    && layer.route.methods.post).route.stack[0].handle;
  async function call(body = {}, params = {}) {
    let status = 200, data;
    const res = { status(code) { status = code; return res; }, json(value) { data = clone(value); return res; },
      setHeader() {} };
    await action({ params: { id: f.project.id, ...params },
      body: { operation: 'approve', revision: f.read().revision, ...body } }, res);
    return { status, data };
  }
  return { state, call };
}

test('approval of an invalid layout records review without moving cards or changing the saved file', t => {
  const f = fixture(t), beforeRows = f.rows(), before = f.read();
  const approved = f.approve();
  assert.equal(approved.revision, before.revision + 1);
  assert.ok(Number.isFinite(Date.parse(approved.manifest.approvedAt)));
  assert.equal(approved.manifest.approvedBy, 'reviewer');
  assert.deepEqual(approved.manifest.approvedQueueItemIds.slice().sort((a, b) => a - b), [1, 2, 3]);
  assert.deepEqual(f.rows(), beforeRows);
  assert.deepEqual(approved.movedItemIds, []);
  assert.deepEqual(approved.manifest.preformBuilds, before.manifest.preformBuilds);
  assert.equal(approved.manifest.preformFormFilePath, f.formPath);
  assert.equal(fs.readFileSync(f.formPath, 'utf8'), 'Original combined FORM bytes');
  assert.equal(approved.manifest.exportFilePath || null, before.manifest.exportFilePath || null);
  for (const id of [1, 2, 3]) assert.deepEqual(f.store.getPrintBuildReservation({ shop: 'shop-a', id }),
    { projectId: approved.id, approved: true });
  assert.equal(f.store.listPreformProjects({ shop: 'shop-a' })[0].approvedAt, approved.manifest.approvedAt);
});

test('approval accepts partial, low-density and packing-warning layouts while retaining their review warnings', t => {
  const f = fixture(t);
  f.store.recordPreformProjectFailure({ shop: 'shop-a', id: f.project.id, expectedRevision: 1,
    operation: 'repack', error: { code: 'PREFORM_PACKING_INVALID' } });
  const before = f.read(), status = getPreformReviewStatus(before);
  assert.ok(status.issues.some(issue => issue.code === 'PACKING_INVALID'));
  assert.ok(status.issues.some(issue => issue.code === 'MISSING_PARTS'));
  const approved = f.approve();
  assert.ok(approved.manifest.approvedAt);
  assert.deepEqual(approved.reviewError, before.reviewError);
  assert.deepEqual(getPreformReviewStatus(approved), status);
  assert.deepEqual(approved.manifest.missingFiles, before.manifest.missingFiles);
  assert.ok(approved.manifest.preformBuilds.every(build => !build.releasedAt));
});

test('approval is tenant-scoped, revision checked, and idempotent for an already approved current revision', t => {
  const f = fixture(t), before = f.rows();
  assert.throws(() => f.approve({ shop: 'shop-b' }), error => error.status === 404);
  assert.throws(() => f.approve({ expectedRevision: 0 }), error => error.status === 409);
  assert.equal(f.read().revision, 1);
  const first = f.approve();
  const repeated = f.approve({ userId: 'different-reviewer' });
  assert.deepEqual(repeated, first);
  assert.throws(() => f.approve({ expectedRevision: 1 }), error => error.status === 409);
  assert.deepEqual(f.rows(), before);
  assert.equal(f.store.getPreformProject({ shop: 'shop-b', id: f.project.id }), null);
});

test('legacy per-build release metadata is replaced without changing the combined FORM or production stages', t => {
  const f = fixture(t), legacy = clone(f.read().manifest);
  legacy.preformBuilds[0].releasedAt = '2026-12-14T10:00:00Z';
  legacy.exportFilePath = path.join(f.directory, 'old-released-only.form');
  fs.writeFileSync(legacy.exportFilePath, 'Old filtered print export');
  f.db.prepare('UPDATE preform_projects SET manifestJson = ? WHERE shop = ? AND id = ?')
    .run(JSON.stringify(legacy), 'shop-a', f.project.id);
  f.db.prepare("UPDATE print_queue_items SET stageKey = 'in_build', updatedAt = 'manual' WHERE id = 1").run();
  const rows = f.rows(), approved = f.approve();
  assert.ok(approved.manifest.approvedAt);
  assert.ok(approved.manifest.preformBuilds.every(build => !build.releasedAt));
  assert.equal(approved.manifest.exportFilePath || null, null);
  assert.equal(approved.manifest.preformFormFilePath, f.formPath);
  assert.deepEqual(f.rows(), rows);
  assert.equal(fs.readFileSync(f.formPath, 'utf8'), 'Original combined FORM bytes');
});

test('a failed approval write rolls back newly restored allocations and review metadata atomically', t => {
  const f = fixture(t), before = f.read(), rows = f.rows();
  f.db.prepare('DELETE FROM preform_project_items WHERE shop = ? AND queueItemId = ?').run('shop-a', 2);
  const reservations = f.store.getPrintBuildReservations({ shop: 'shop-a' });
  f.db.exec(`CREATE TRIGGER reject_project_approval BEFORE UPDATE ON preform_projects
    BEGIN SELECT RAISE(ABORT, 'fixture approval write failure'); END`);
  assert.throws(() => f.approve(), /fixture approval write failure/);
  assert.deepEqual(f.read(), before);
  assert.deepEqual(f.rows(), rows);
  assert.deepEqual(f.store.getPrintBuildReservations({ shop: 'shop-a' }), reservations);
});

test('returned or empty projects cannot be approved', t => {
  const f = fixture(t);
  const returned = f.store.returnPreformProjectToQueue({ shop: 'shop-a', id: f.project.id,
    expectedRevision: 1, userId: 'operator' }).project;
  assert.throws(() => f.approve({ expectedRevision: returned.revision }), error => error.status === 409);
  assert.equal(f.read().manifest.approvedAt || null, null);
  const empty = { buildId: 'sls-build-empty', buildDir: f.directory, sourceQueueItems: [],
    preformFormFilePath: null, preformBuilds: [], missingFiles: [], skippedCustomItems: [] };
  f.store.savePreformProjectRecord({ shop: 'shop-a', id: empty.buildId, manifest: empty });
  assert.throws(() => f.store.approvePreformProject({ shop: 'shop-a', id: empty.buildId,
    expectedRevision: 1, userId: 'operator' }), error => error.status === 409);
});

test('new geometry invalidates approval without moving or recreating manually progressed queue cards', t => {
  const f = fixture(t), approved = f.approve();
  f.db.prepare("UPDATE print_queue_items SET stageKey = 'in_build', updatedAt = 'manual' WHERE id = 1").run();
  f.db.prepare("UPDATE print_queue_items SET stageKey = 'complete', completedAt = 'manual', updatedAt = 'manual' WHERE id = 3").run();
  const before = f.rows(), replacement = clone(approved.manifest);
  replacement.preformFormFilePath = path.join(f.directory, 'repacked.form');
  fs.writeFileSync(replacement.preformFormFilePath, 'New combined FORM bytes');
  replacement.preformBuilds.forEach(build => { build.packingValidation.valid = true; });
  const updated = f.store.savePreformProjectRecord({ shop: 'shop-a', id: f.project.id,
    manifest: replacement, expectedRevision: approved.revision });
  assert.equal(updated.manifest.approvedAt || null, null);
  assert.equal(updated.manifest.approvedBy || null, null);
  assert.deepEqual(updated.manifest.approvedQueueItemIds.slice().sort((a, b) => a - b), [1, 2, 3]);
  assert.deepEqual(f.rows(), before);
  assert.ok(f.store.getPrintBuildReservations({ shop: 'shop-a' })[1]);
  const reviewedAgain = f.approve();
  assert.ok(reviewedAgain.manifest.approvedAt);
  assert.equal(reviewedAgain.revision, updated.revision + 1);
  assert.deepEqual(f.rows(), before);
});

test('a historical approved layout cannot allocate a card again after its manual return to Needs Printed', t => {
  const f = fixture(t), approved = f.approve();
  f.db.prepare('DELETE FROM preform_project_items WHERE shop = ? AND queueItemId = ?').run('shop-a', 1);
  const before = f.rows(), replacement = clone(approved.manifest);
  replacement.preformFormFilePath = path.join(f.directory, 'later-repack.form');
  fs.writeFileSync(replacement.preformFormFilePath, 'Later geometry');
  const updated = f.store.savePreformProjectRecord({ shop: 'shop-a', id: f.project.id,
    manifest: replacement, expectedRevision: approved.revision });
  assert.equal(f.store.getPrintBuildReservation({ shop: 'shop-a', id: 1 }), null);
  assert.deepEqual(f.rows(), before);
  assert.equal(updated.manifest.approvedAt || null, null);
});

test('a worker manifest cannot invent or resurrect project approval through a normal layout save', t => {
  const f = fixture(t), before = f.read();
  const forged = clone(before.manifest);
  forged.approvedAt = '2026-12-14T12:00:00Z';
  forged.approvedBy = 'untrusted worker metadata';
  forged.approvedQueueItemIds = [1, 2, 3];
  const saved = f.store.savePreformProjectRecord({ shop: 'shop-a', id: f.project.id,
    manifest: forged, expectedRevision: before.revision });
  assert.equal(saved.manifest.approvedAt || null, null);
  assert.equal(saved.manifest.approvedBy || null, null);
  assert.deepEqual(saved.manifest.approvedQueueItemIds, []);
  assert.throws(() => f.store.assertPrintQueueItemStageMovable({ shop: 'shop-a', id: 1 }), error => error.status === 409);
  const approved = f.approve();
  const replacement = clone(approved.manifest);
  replacement.preformFormFilePath = path.join(f.directory, 'new-geometry.form');
  fs.writeFileSync(replacement.preformFormFilePath, 'Changed geometry');
  const changed = f.store.savePreformProjectRecord({ shop: 'shop-a', id: f.project.id,
    manifest: replacement, expectedRevision: approved.revision });
  const stale = { ...clone(changed.manifest), approvedAt: approved.manifest.approvedAt,
    approvedBy: approved.manifest.approvedBy };
  const replayed = f.store.savePreformProjectRecord({ shop: 'shop-a', id: f.project.id,
    manifest: stale, expectedRevision: changed.revision });
  assert.equal(replayed.manifest.approvedAt || null, null);
  assert.equal(replayed.manifest.approvedBy || null, null);
});

test('approval stays local for a warning-only layout even when an old client sends async:true', async t => {
  const f = fixture(t), a = api(f), before = f.rows();
  const result = await a.call({ async: true });
  assert.equal(result.status, 200);
  assert.equal(result.data.success, true);
  assert.ok(result.data.project.approvedAt);
  assert.equal(result.data.project.revision, 2);
  assert.equal(result.data.project.reviewStatus.reviewOnly, true);
  assert.deepEqual(a.state.externalCalls, []);
  assert.deepEqual(f.rows(), before);
});

test('approval moves the packed source and tracked overstock but leaves missing work in Needs Printed', async t => {
  const f = fixture(t, { packingInvalid: false }), a = api(f);
  const before = f.rows();
  assert.deepEqual(before.map(row => row.stageKey), ['needs_printed', 'needs_printed', 'needs_printed']);
  const result = await a.call({ async: true });
  assert.equal(result.status, 200);
  assert.deepEqual(result.data.movedItemIds, [1, 3]);
  assert.ok(result.data.project.approvedAt);
  assert.equal(result.data.project.hasIssues, true);
  assert.deepEqual(f.rows(), before.map(row => row.id === 2 ? row
    : { ...row, stageKey: 'in_build', updatedAt: result.data.project.approvedAt }));
  assert.deepEqual(a.state.externalCalls, []);
  const snapshot = f.rows();
  assert.deepEqual((await a.call()).data.movedItemIds, []);
  assert.deepEqual(f.rows(), snapshot);
  const returned = await a.call({ operation: 'return_to_queue' });
  assert.equal(returned.status, 200);
  assert.deepEqual(f.rows().map(row => row.stageKey), ['needs_printed', 'needs_printed', 'needs_printed']);
  assert.equal(f.store.reconcileApprovedPreformCards(), 0);
});

test('a 16-member custom FORM cage counts once on approval and requires verified frame clearance', t => {
  for (const verified of [false, true]) {
    const f = fixture(t);
    const id = 'supplied-cage';
    const card = { id: 4, sourceType: 'custom', title: 'AMAROK MAG SMALL PART',
      quantity: 1, customFileName: 'AMAROK MAG SMALL PART.form', customFileUrl: 'drive://AMAROK' };
    f.db.prepare(`INSERT INTO print_queue_items (id,shop,sourceType,stageKey,quantity,childItemsJson)
      VALUES (4,'shop-a','custom','needs_printed',1,'[]')`).run();
    const members = Array.from({ length: 16 }, (_, i) => ({ instanceName: 'member ' + i }));
    const manifest = { buildId: id, preformFormFilePath: f.formPath, sourceQueueItems: [card],
      preformBuilds: [{ buildId: id + '-01', importedCount: 1,
        jobs: [{ sourceType: 'custom', queueItemIds: [4], requiresCage: true, nativeCage: { members }, quantity: 1 }],
        packingValidation: { valid: true, version: 2, modelCount: 16, checks: verified ? ['cage-frame-clearance'] : [] } }] };
    f.store.savePreformProjectRecord({ shop: 'shop-a', id, manifest });
    const approved = f.store.approvePreformProject({ shop: 'shop-a', id, expectedRevision: 1 });
    assert.deepEqual(approved.movedItemIds, verified ? [4] : []);
    assert.equal(f.rows().at(-1).stageKey, verified ? 'in_build' : 'needs_printed');
  }
});

test('approval route refuses another tenant, stale revisions and a concurrent geometry task without recording a packing failure', async t => {
  const f = fixture(t), a = api(f);
  a.state.auth = { shop: 'shop-b', userId: 'other' };
  assert.equal((await a.call()).status, 404);
  a.state.auth = { shop: 'shop-a', userId: 'operator' };
  assert.equal((await a.call({ revision: 0 })).status, 409);
  a.state.activeTask = { id: 'active-task', status: 'running', operation: 'repack' };
  const active = await a.call();
  assert.equal(active.status, 409);
  assert.equal(active.data.task.id, 'active-task');
  assert.equal(f.read().revision, 1);
  assert.equal(f.read().reviewError, null);
  assert.deepEqual(a.state.externalCalls, []);
});
