const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { createRequire } = require('node:module');
const test = require('node:test');
const Database = require('better-sqlite3');

const clone = value => JSON.parse(JSON.stringify(value));
const shop = 'shop-a';

function fixture(t) {
  let db;
  const backend = path.join(__dirname, '..');
  const localRequire = createRequire(path.join(backend, 'sessionsStore.js'));
  const context = vm.createContext({ Buffer, __dirname: backend, console: { log() {} }, module: { exports: {} }, process: { env: {} },
    require: name => name === 'better-sqlite3' ? function MemoryDatabase() { db = new Database(':memory:'); return db; } : localRequire(name),
  });
  vm.runInContext(fs.readFileSync(path.join(backend, 'sessionsStore.js'), 'utf8'), context);
  t.after(() => db.close());
  const store = context.module.exports;
  const cards = (items = [{ sku: 'A', title: 'Part A', typeRaw: 'SLS', quantity: 2 }]) => store.addPrintQueueItems({ shop, items });
  function project(id, sources, { released = false, stock = 0 } = {}) {
    const jobs = Array.from({ length: stock }, () => ({ sku: 'STOCK', title: 'Top-up stock', purpose: 'overstock', quantity: 1 }));
    return store.savePreformProjectRecord({ shop, id, manifest: {
      buildId: id, buildDir: `/saved/${id}`, preformFormFilePath: `/saved/${id}/review.form`,
      exportFilePath: released ? `/saved/${id}/ready.form` : null,
      sourceQueueItems: sources, missingFiles: [], skippedCustomItems: [],
      preformBuilds: [{ buildId: `${id}-scene`, importedCount: sources.reduce((sum, card) => sum + card.quantity, 0) + stock,
        heightRatio: .95, massPackingDensity: .3, packingValidation: { valid: true },
        ...(released ? { releasedAt: '2026-12-14T12:00:00Z' } : {}),
        parts: [...sources.map(card => ({ sku: card.sku, purpose: 'queued', quantity: card.quantity, queueItemIds: [card.id] })),
          ...(stock ? [{ sku: 'STOCK', title: 'Top-up stock', purpose: 'overstock', quantity: stock }] : [])],
        ...(stock ? { jobs } : {}),
      }],
    } });
  }
  const returnProject = (project, extra = {}) => store.returnPreformProjectToQueue({ shop, id: project.id,
    expectedRevision: project.revision, userId: 'Operator', ...extra });
  const row = id => db.prepare('SELECT * FROM print_queue_items WHERE shop = ? AND id = ?').get(shop, id);
  return { db, store, cards, project, returnProject, row };
}

test('returning held projects frees the original cards to combine in one new build without duplicate quantities', t => {
  const f = fixture(t);
  const [first] = f.cards();
  const [second] = f.cards([{ sku: 'B', title: 'Part B', quantity: 3, typeRaw: 'SLS' }]);
  const a = f.project('yesterday', [first]);
  const b = f.project('today', [second]);
  assert.equal(Object.keys(f.store.getPrintBuildReservations({ shop })).length, 2);
  const returned = f.returnProject(a);
  assert.equal(returned.returnedItemCount, 1);
  assert.equal(returned.returnedQuantity, 2);
  assert.equal(returned.project.revision, a.revision + 1);
  assert.equal(returned.project.manifest.returnedToQueueBy, 'Operator');
  assert.ok(returned.project.manifest.returnedToQueueAt);
  assert.deepEqual(returned.project.manifest.returnedQueueItemIds, [first.id]);
  assert.equal(f.store.listPreformProjects({ shop }).length, 1);
  f.returnProject(b);
  assert.equal(f.store.listPreformProjects({ shop }).length, 0);
  const combined = f.project('combined', [first, second]);
  assert.equal(Object.keys(f.store.getPrintBuildReservations({ shop })).length, 2);
  assert.equal(f.store.getPrintBuildReservation({ shop, id: first.id }).projectId, combined.id);
  assert.equal(f.store.getActivePrintQueueItems({ shop }).length, 2);
  assert.equal(f.row(first.id).quantity + f.row(second.id).quantity, 5);
});

test('released but unprinted cards, BOM children, custom uploads and overstock return with their original metadata', t => {
  const f = fixture(t);
  const sources = f.cards([
    { sku: 'PARENT', title: 'Adapter', quantity: 2, typeRaw: 'Adapter', notes: 'Keep instructions',
      childItems: [{ sku: 'CHILD', title: 'Shim', quantity: 7, notes: '2PCS' }] },
    { sourceType: 'custom', title: 'Uploaded job', quantity: 3,
      customFileName: 'custom.form', customFileUrl: 'drive://uploaded-file', notes: 'Special texture' },
  ]);
  const project = f.project('released', sources, { released: true, stock: 4 });
  const ids = [...sources.map(card => card.id), ...project.manifest.overstockQueueItems.map(card => card.id)];
  const before = ids.map(f.row);
  for (const row of before) assert.equal(row.stageKey, 'in_build');
  const returned = f.returnProject(project);
  assert.equal(returned.returnedItemCount, 3);
  assert.equal(returned.returnedQuantity, 9);
  assert.equal(returned.project.manifest.exportFilePath, null);
  assert.equal(returned.project.manifest.preformFormFilePath, project.manifest.preformFormFilePath);
  const stable = ({ stageKey, updatedAt, completedAt, ...row }) => row;
  for (const original of before) {
    const after = f.row(original.id);
    assert.equal(after.stageKey, 'needs_printed');
    assert.deepEqual(stable(after), stable(original));
  }
  assert.deepEqual(f.store.getPrintBuildReservations({ shop }), {});
  assert.equal(f.store.getActivePrintQueueItems({ shop }).length, 3);
});

test('legacy released projects without source snapshots return linked top-level and build-part cards exactly once', t => {
  const f = fixture(t);
  const sources = f.cards([{ sku: 'A', title: 'A', quantity: 2 }, { sku: 'B', title: 'B', quantity: 3 }]);
  const project = f.project('legacy', sources, { released: true });
  const legacy = clone(project.manifest);
  delete legacy.sourceQueueItems;
  delete legacy.releasedQueueItemIds;
  legacy.queueItemIds = [sources[0].id, 'invalid', 0, -1];
  legacy.preformBuilds[0].parts = [legacy.preformBuilds[0].parts[1]];
  legacy.preformBuilds[0].jobs = [{ queueItemIds: [sources[1].id] }];
  f.db.prepare('UPDATE preform_projects SET manifestJson = ? WHERE shop = ? AND id = ?')
    .run(JSON.stringify(legacy), shop, project.id);
  assert.deepEqual(f.store.getPrintBuildReservations({ shop }), {});
  const returned = f.returnProject(project);
  assert.equal(returned.returnedItemCount, 2);
  assert.equal(returned.returnedQuantity, 5);
  assert.deepEqual(returned.project.manifest.returnedQueueItemIds.sort((a, b) => a - b), clone(sources.map(card => card.id)));
  for (const card of sources) assert.equal(f.row(card.id).stageKey, 'needs_printed');
});

test('invalid packing does not prevent returning a project; removed cards stay removed', t => {
  const f = fixture(t);
  const sources = f.cards([{ sku: 'A', title: 'A', quantity: 2 }, { sku: 'B', title: 'B', quantity: 3 }]);
  const project = f.project('broken', sources);
  f.store.recordPreformProjectFailure({ shop, id: project.id, expectedRevision: project.revision,
    operation: 'repack', error: { code: 'PREFORM_PACKING_INVALID' } });
  f.db.prepare('UPDATE print_queue_items SET removedAt = ? WHERE id = ?').run('removed-before-return', sources[1].id);
  const returned = f.returnProject(project);
  assert.equal(returned.returnedItemCount, 1);
  assert.equal(returned.project.reviewError.layoutInvalid, true);
  assert.equal(f.row(sources[1].id).removedAt, 'removed-before-return');
  assert.deepEqual(f.store.getPrintBuildReservations({ shop }), {});
});

test('printed or put-away work rejects the whole return without changing stages, reservations or the project', t => {
  for (const changed of [{ stageKey: 'pre_dye' }, { putAwayAt: 'already-racked' }, { completedAt: 'already-complete' }]) {
    const f = fixture(t);
    const sources = f.cards([{ sku: 'A', title: 'A', quantity: 2 }, { sku: 'B', title: 'B', quantity: 3 }]);
    const project = f.project('not-returnable', sources, { released: true });
    for (const [column, value] of Object.entries(changed)) f.db.prepare(`UPDATE print_queue_items SET ${column} = ? WHERE id = ?`).run(value, sources[1].id);
    const before = sources.map(card => f.row(card.id));
    assert.throws(() => f.returnProject(project), /progressed past In Build/);
    assert.deepEqual(sources.map(card => f.row(card.id)), before);
    assert.equal(f.store.getPreformProject({ shop, id: project.id }).revision, project.revision);
    assert.equal(f.store.listPreformProjects({ shop }).length, 1);
  }
});

test('conflicting reservations and newer released projects cannot be reclaimed through an older project', t => {
  const f = fixture(t);
  const [card] = f.cards();
  const old = f.project('older', [card], { released: true });
  f.store.updatePrintQueueItemStage({ shop, id: card.id, stageKey: 'needs_printed' });
  const latest = f.project('newer', [card]);
  assert.throws(() => f.returnProject(old), /another build/);
  const release = clone(latest.manifest);
  release.preformBuilds[0].releasedAt = '2026-12-14T13:00:00Z';
  const releasedLatest = f.store.savePreformProjectRecord({ shop, id: latest.id, expectedRevision: latest.revision, manifest: release });
  const legacyLatest = clone(releasedLatest.manifest);
  delete legacyLatest.sourceQueueItems;
  delete legacyLatest.releasedQueueItemIds;
  f.db.prepare('UPDATE preform_projects SET manifestJson = ? WHERE shop = ? AND id = ?')
    .run(JSON.stringify(legacyLatest), shop, latest.id);
  assert.deepEqual(f.store.getPrintBuildReservations({ shop }), {});
  assert.throws(() => f.returnProject(old), /newer build/);
  assert.equal(f.row(card.id).stageKey, 'in_build');
  assert.equal(f.returnProject(releasedLatest).returnedItemCount, 1);
});

test('stale, cross-shop and repeated returns fail, and a returned project cannot be resurrected by a worker result', t => {
  const f = fixture(t);
  const project = f.project('terminal', f.cards());
  assert.throws(() => f.returnProject(project, { expectedRevision: 0 }), /changed in another session/);
  assert.throws(() => f.returnProject(project, { shop: 'shop-b' }), /not found/);
  const returned = f.returnProject(project).project;
  assert.throws(() => f.returnProject(project), /changed in another session/);
  assert.throws(() => f.returnProject(returned), /already been returned/);
  assert.throws(() => f.store.savePreformProjectRecord({ shop, id: project.id, expectedRevision: project.revision,
    manifest: clone(project.manifest) }), /changed in another session/);
  assert.throws(() => f.store.savePreformProjectRecord({ shop, id: project.id, expectedRevision: returned.revision,
    manifest: clone(project.manifest) }), /returned to Needs Printed/);
  assert.equal(f.store.getPreformProjectForArtifact({ shop, buildId: project.id }).manifest.returnedToQueueAt,
    returned.manifest.returnedToQueueAt);
});

test('a failed archive write rolls back returned stages and reservation release atomically', t => {
  const f = fixture(t);
  const project = f.project('rollback', f.cards(), { released: true });
  const before = f.row(project.manifest.sourceQueueItems[0].id);
  f.db.exec("CREATE TRIGGER reject_return BEFORE UPDATE OF status ON preform_projects BEGIN SELECT RAISE(ABORT, 'archive failed'); END;");
  assert.throws(() => f.returnProject(project), /archive failed/);
  assert.deepEqual(f.row(before.id), before);
  assert.equal(f.store.getPreformProject({ shop, id: project.id }).revision, project.revision);
  assert.equal(f.store.listPreformProjects({ shop }).length, 1);
});
