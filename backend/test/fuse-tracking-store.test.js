'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { createRequire } = require('node:module');
const test = require('node:test');
const Database = require('better-sqlite3');
const { createFuseTrackingStore } = require('../fuseTrackingStore');

const shop = 'fuse-test-shop';
const projectId = 'sls-build-test';
const startedAt = '2099-01-01T08:00:00Z';
const syncedAt = '2099-01-01T11:00:00Z';

function openStore(db) {
  const backend = path.join(__dirname, '..');
  const filename = path.join(backend, 'sessionsStore.js');
  const localRequire = createRequire(filename);
  const context = vm.createContext({ Buffer, __dirname: backend, console: { log() {} },
    module: { exports: {} }, process: { env: {} },
    require: name => name === 'better-sqlite3' ? function MemoryDatabase() { return db; } : localRequire(name),
  });
  vm.runInContext(fs.readFileSync(filename, 'utf8'), context);
  return context.module.exports;
}

function fixture(t) {
  const db = new Database(':memory:');
  t.after(() => db.close());
  const store = openStore(db);
  const [card] = store.addPrintQueueItems({ shop, items: [
    { sourceType: 'custom', quantity: 3, title: 'Prototype',
      customFileName: 'prototype.stl', customFileUrl: 'drive://prototype' },
  ] });
  const id = card.id;
  const saveProject = key => store.savePreformProjectRecord({ shop, id: key, manifest: {
    buildId: key, preformFormFilePath: '/saved/' + key + '.form', sourceQueueItems: [card],
    preformBuilds: [[1, 2], [3]].map((copies, index) => ({
      buildId: key + '-0' + (index + 1), layerCount: 100, importedCount: copies.length,
      parts: [{ sourceType: 'custom', sku: '', purpose: 'queued', quantity: copies.length, queueItemIds: [id] }],
      jobs: copies.map(n => ({ sourceType: 'custom', sku: '', instanceName: 'Prototype ' + n + '/3',
        quantity: 1, queueItemIds: [id] })),
    })),
  } });
  const project = saveProject(projectId);
  const runs = project.manifest.preformBuilds.map((scene, index) => ({
    guid: 'run-' + index, printer: 'Fuse-' + index, name: scene.buildId, status: 'PRINTING',
    startedAt, layer: 55, layerCount: scene.layerCount,
    parts: scene.jobs.map((job, n) => ({ name: job.instanceName, startLayer: n * 40, endLayer: (n + 1) * 40 })),
  }));
  const queue = () => store.getFuseQueue({ shop });
  const builds = () => queue().items[id]?.builds;
  const stage = () => store.getActivePrintQueueItems({ shop, queueKey: 'sls' }).find(c => c.id === id).stageKey;
  const move = stageKey => store.updatePrintQueueItemStage({ shop, id, stageKey });
  const approve = (p = project) => store.approvePreformProject({ shop, id: p.id, expectedRevision: p.revision });
  const sync = (observed, override) => store.saveFuseFleet({
    shop, syncedAt, runs: observed, printers: observed.filter(r => !['FINISHED', 'ABORTED', 'ERROR'].includes(r.status))
      .map(r => ({ serial: r.printer, online: true, activeRunGuid: r.guid })), ...override,
  });
  return { db, store, id, project, saveProject, runs, queue, builds, stage, move, approve, sync };
}

test('a fully packed custom job enters In Build on approval and tracks both printers across reloads', t => {
  const f = fixture(t);
  assert.equal(f.stage(), 'needs_printed');
  f.approve();
  assert.equal(f.stage(), 'in_build');
  assert.deepEqual(f.store.getPrintBuildReservation({ shop, id: f.id }), { projectId, approved: true });
  assert.equal(f.queue().fleet.syncedAt, null, 'approval does not need a Dashboard sync');
  const [a, b] = f.runs;
  f.sync([a, { ...b, status: 'PAUSED', layer: 0 }]);
  assert.equal(f.stage(), 'printing');
  assert.deepEqual(f.builds().map(x => [x.printer, x.quantity, x.fullyPrinted, x.partial]), [
    [a.printer, 2, 1, 1], [b.printer, 1, 0, 1],
  ]);
  assert.equal(f.queue().fleet.printers[1].run.buildNumber, f.builds()[1].buildNumber);
  f.sync([{ ...a, status: 'ABORTED' }, { ...b, status: 'FINISHED', layer: null, parts: [] }]);
  f.sync([]);
  const reloaded = createFuseTrackingStore(f.db).getFuseQueue({ shop });
  assert.deepEqual(reloaded.items[f.id].builds.map(x => [x.status, x.fullyPrinted, x.partial]), [
    ['ABORTED', 1, 1], ['FINISHED', 1, 0],
  ]);
  assert.equal(f.stage(), 'printing', 'an aborted split keeps the card out of Pre Dye');
});

const finished = run => ({ ...run, status: 'FINISHED', layer: run.layerCount - 1 });

test('a split prototype expires 48 hours after the last print reaches Pre Dye, keeping its build history', t => {
  const f = fixture(t);
  const [a, b] = f.runs.map(finished);
  f.approve();
  const expire = now => f.store.removeExpiredPrintedPrototypes({ now });
  const due = Date.parse(syncedAt) + 48 * 60 * 60 * 1000;
  f.sync([a], { syncedAt: startedAt });
  assert.equal(expire(Date.parse(syncedAt)), 0);
  assert.equal(f.sync([b]).preDye, 1);
  f.sync([a, b], { syncedAt: '2099-01-02T10:00:00Z' });
  assert.equal(expire(due - 1), 0);
  assert.equal(f.stage(), 'pre_dye');
  assert.equal(expire(due), 1);
  assert.equal(expire(due + 1), 0);
  assert.equal(f.store.getPrintQueueItem({ shop, id: f.id }), null);
  assert.equal(f.store.getPrintQueueItems({ shop }).length, 0);
  assert.equal(f.store.getActivePrintQueueItems({ shop }).length, 0);
  assert.equal(f.store.getPreformProject({ shop, id: projectId }).manifest.sourceQueueItems[0].id, f.id);
  assert.equal(f.db.prepare('SELECT count(*) AS n FROM fuse_print_runs').get().n, 2);
  assert.equal(f.db.prepare('SELECT count(*) AS n FROM fuse_finished_cards').get().n, 1);
  const row = f.db.prepare('SELECT * FROM print_queue_items WHERE id = ?').get(f.id);
  assert.equal(row.removedAt, new Date(due).toISOString());
  assert.equal(row.customFileUrl, 'drive://prototype');
  assert.equal(row.putAwayAt, null);
  assert.equal(f.sync([a, b]).preDye, 0);
  assert.equal(f.builds(), undefined);
});

test('manual Pre Dye moves persist across restarts and edits, but a redo gets a fresh 48 hours', t => {
  const { store, db } = fixture(t);
  const [card] = store.addPrintQueueItems({ shop, items: [{ sourceType: 'proto', title: 'Manual' }] });
  const move = stageKey => store.updatePrintQueueItemStage({ shop, id: card.id, stageKey });
  const timer = () => db.prepare('SELECT preDyeAt FROM print_queue_items WHERE id = ?').get(card.id).preDyeAt;
  assert.equal(timer(), null);
  const first = move('pre_dye');
  assert.equal(timer(), first.updatedAt);
  // Simulate a card that entered Pre Dye yesterday, then got edited.
  const yesterday = new Date(Date.parse(first.updatedAt) - 86400000).toISOString();
  db.prepare('UPDATE print_queue_items SET preDyeAt = ? WHERE id = ?').run(yesterday, card.id);
  move('pre_dye');
  store.updatePrintQueueItemQuantity({ shop, id: card.id, quantity: 2 });
  assert.equal(timer(), yesterday);
  move('needs_printed');
  assert.equal(timer(), null);
  assert.equal(store.removeExpiredPrintedPrototypes({ now: Date.parse(yesterday) + 48 * 3600000 }), 0);
  const next = move('pre_dye');
  assert.equal(timer(), next.updatedAt);
  const reopened = openStore(db);
  const due = Date.parse(next.updatedAt) + 48 * 3600000;
  assert.equal(reopened.removeExpiredPrintedPrototypes({ now: due - 1 }), 0);
  assert.equal(reopened.removeExpiredPrintedPrototypes({ now: due }), 1);
});

test('existing Pre Dye prototypes expire without touching catalogue, other stages, FDM or removed cards', t => {
  const { store, db } = fixture(t);
  const upload = { sourceType: 'custom', title: 'Part', customFileUrl: 'drive://file', stageKey: 'pre_dye' };
  const [proto, legacy, catalog, fdm, printing, later, complete, removed] = store.addPrintQueueItems({ shop, items: [
    upload, upload, { ...upload, sourceType: 'catalog' }, { ...upload, queueKey: 'fdm', stageKey: 'complete' },
    { ...upload, stageKey: 'printing' }, { ...upload, stageKey: 'post_dye' }, { ...upload, stageKey: 'complete' }, upload,
  ] });
  store.removePrintQueueItem({ shop, id: removed.id, removedBy: 'operator' });
  db.prepare("UPDATE print_queue_items SET sourceType = '' WHERE id = ?").run(legacy.id);
  db.exec(`DROP INDEX idx_print_queue_pre_dye;
    ALTER TABLE print_queue_items DROP COLUMN preDyeAt;
    UPDATE print_queue_items SET updatedAt = '2026-01-30T08:00:00.000Z';`);
  const upgraded = openStore(db);
  assert.equal(upgraded.removeExpiredPrintedPrototypes({ now: '2026-02-01T07:59:59.999Z' }), 0);
  assert.equal(upgraded.removeExpiredPrintedPrototypes({ now: '2026-02-01T08:00:00.000Z' }), 2);
  for (const card of [proto, legacy]) assert.equal(upgraded.getPrintQueueItem({ shop, id: card.id }), null);
  for (const card of [catalog, fdm, printing, later, complete]) {
    assert.equal(upgraded.getPrintQueueItem({ shop, id: card.id }).stageKey, card.stageKey);
  }
  assert.equal(db.prepare('SELECT removedBy FROM print_queue_items WHERE id = ?').get(removed.id).removedBy, 'operator');
});

test('only the last finished split advances a custom card, once, across polls and restarts', t => {
  const f = fixture(t);
  f.approve();
  const [a, b] = f.runs;
  f.sync([finished(a), { ...b, layer: 99 }]);
  assert.equal(f.stage(), 'printing', 'passing every final model layer does not finish a live print');
  assert.equal(f.sync([finished(b)]).preDye, 1, 'the earlier split is still in the database');
  assert.equal(f.stage(), 'pre_dye');
  assert.equal(f.store.getPrintQueueItem({ shop, id: f.id }).completedAt, null);
  assert.deepEqual(f.db.prepare('SELECT previousStage, moved FROM fuse_finished_cards').all(),
    [{ previousStage: 'printing', moved: 1 }]);
  f.move('printing');
  const restarted = createFuseTrackingStore(f.db);
  assert.equal(restarted.saveFuseFleet({ shop, syncedAt, runs: [finished(a), finished(b)], printers: [] }).preDye, 0);
  assert.equal(f.stage(), 'printing', 'sync must not undo a manual correction');
  const retry = { ...b, guid: 'fresh', startedAt: '2099-01-01T10:00:00Z' };
  f.sync([retry]);
  f.sync([finished(retry)]);
  assert.equal(f.stage(), 'pre_dye', 'a newly finished retry counts independently');
});

test('backfill includes already stored, approved results and never moves later stages backwards', t => {
  const f = fixture(t);
  const completed = f.runs.map(finished);
  f.sync(completed);
  assert.equal(f.stage(), 'needs_printed');
  f.approve();
  assert.equal(f.stage(), 'in_build');
  const { saveFuseFleet } = createFuseTrackingStore(f.db);
  assert.equal(saveFuseFleet({ shop, syncedAt, runs: [], printers: [] }).preDye, 1);
  assert.equal(f.stage(), 'pre_dye');
  assert.equal(f.db.prepare('SELECT previousStage FROM fuse_finished_cards').get().previousStage, 'in_build');
  for (const key of ['post_dye', 'complete']) {
    const g = fixture(t);
    g.approve();
    g.move(key);
    assert.equal(g.sync(completed).preDye, 0);
    assert.equal(g.stage(), key);
  }
});

test('a manual return to In Build is respected when that run finishes', t => {
  const f = fixture(t);
  f.approve();
  f.sync(f.runs);
  f.move('in_build');
  f.sync(f.runs.map(finished));
  assert.equal(f.stage(), 'in_build');
});

test('failed, partial, contradictory or superseded runs cannot auto-finish a card', t => {
  for (const patch of [{ status: 'ABORTED' }, { status: 'ERROR' }, { layer: 90 }]) {
    const f = fixture(t);
    f.approve();
    const [a, b] = f.runs.map(finished);
    f.sync([a, { ...b, ...patch }]);
    assert.equal(f.stage(), 'in_build');
  }
  const g = fixture(t);
  g.approve();
  g.sync([...g.runs.map(finished), { ...g.runs[0], guid: 'later', status: 'ERROR', startedAt: '2099-01-01T10:00:00Z' }]);
  assert.equal(g.stage(), 'in_build');
});

test('every selected bundle component must be present, and siblings on a shared build advance separately', t => {
  const f = fixture(t);
  const [bundle, incomplete, extra] = f.store.addPrintQueueItems({ shop, items: [
    { sku: 'SET', quantity: 1, requiresModelFile: false, childItems: [
      { sku: 'A', quantity: 2 }, { sku: 'B', quantity: 2 }, { sku: 'C', quantity: 1, isRework: true },
    ] },
    { sku: 'BOX', quantity: 1, childItems: [{ sku: 'D', quantity: 1 }] },
    { sourceType: 'custom', title: 'More', customFileName: 'more.stl', quantity: 2 },
  ] });
  bundle.childItems[1].preformBuildQuantity = 1;
  const id = 'sls-build-bundle';
  const jobs = [['A', bundle], ['A', bundle], ['B', bundle], ['BOX', incomplete], ['BOX', incomplete], ['', extra]]
    .map(([sku, card], n) => ({ sku, instanceName: 'job ' + n, queueItemIds: [card.id] }));
  const project = f.store.savePreformProjectRecord({ shop, id, manifest: {
    buildId: id, preformFormFilePath: '/saved/set.form', sourceQueueItems: [bundle, incomplete, extra],
    preformBuilds: [{ buildId: id + '-01', jobs, layerCount: 100 }],
  } });
  const stage = card => f.store.getPrintQueueItem({ shop, id: card.id }).stageKey;
  f.approve(project);
  assert.equal(stage(bundle), 'in_build', 'the approved selection needs two A models and one B');
  assert.equal(stage(incomplete), 'needs_printed', 'a required component is missing');
  assert.equal(stage(extra), 'needs_printed', 'the second custom copy is missing');
  const run = finished({ ...f.runs[0], name: id + '-01', parts: jobs.map(j => ({ name: j.instanceName })) });
  assert.equal(f.sync([run]).preDye, 1);
  assert.equal(stage(bundle), 'pre_dye');
  assert.equal(stage(incomplete), 'needs_printed', 'two BOX models cannot stand in for a missing D');
  assert.equal(stage(extra), 'needs_printed', 'one planned copy cannot satisfy two requested copies');
});

test('history can fill in the missing per-part layers of a stopped print', t => {
  const f = fixture(t);
  const stopped = { ...f.runs[0], status: 'ABORTED' };
  f.sync([{ ...stopped, parts: [] }]);
  assert.equal(f.builds()[0].unknown, 2);
  f.sync([stopped]);
  assert.equal(f.builds()[0].fullyPrinted, 1);
  f.sync([{ ...stopped, parts: [] }]);
  assert.equal(f.builds()[0].partial, 1);
});

test('reported stock can start alongside a custom job but only the complete job reaches Pre Dye', t => {
  const f = fixture(t);
  const manifest = f.project.manifest;
  const scene = manifest.preformBuilds[0];
  scene.jobs.push(...['A', 'A', 'B'].map((sku, i) => ({
    purpose: 'overstock', sku, quantity: 1, instanceName: 'Stock ' + i, queueItemIds: [],
  })));
  scene.importedCount = scene.jobs.length;
  const p = f.store.savePreformProjectRecord({ shop, id: projectId, manifest, expectedRevision: f.project.revision });
  const [a, b] = p.manifest.overstockQueueItems;
  const stage = item => f.store.getPrintQueueItem({ shop, id: item.id }).stageKey;
  assert.deepEqual([a, b].map(stage), ['needs_printed', 'needs_printed']);
  f.approve(p);
  assert.deepEqual([a, b].map(stage), ['in_build', 'in_build']);
  const [first, last] = f.runs;
  const run = { ...first, name: projectId + '-review (1) 16',
    parts: [...first.parts, { name: 'Stock 1', startLayer: 1, endLayer: 77 }] };
  f.sync([run, finished(last)]);
  assert.equal(f.stage(), 'printing');
  assert.equal(stage(a), 'printing');
  assert.equal(stage(b), 'in_build', 'stock absent from the printer remains in the approved build');
  assert.equal(f.queue().items[a.id].builds[0].omitted, 1);
  f.sync([finished(run)]);
  assert.equal(f.stage(), 'pre_dye');
  assert.equal(stage(a), 'printing');
  assert.equal(stage(b), 'in_build');
  assert.equal(f.queue().items[a.id].builds[0].fullyPrinted, 1);
});

test('an unapproved layout, another shop and an offline printer cannot promote a card', t => {
  const f = fixture(t);
  const [run] = f.runs;
  f.sync([run], { shop: 'other' });
  assert.equal(f.queue().fleet.syncedAt, null);
  assert.deepEqual(f.store.getFuseQueue({ shop: 'other' }).items, {});
  assert.equal(f.stage(), 'needs_printed');
  f.sync([run]);
  assert.equal(f.stage(), 'needs_printed');
  f.approve();
  f.sync([run], { printers: [{ serial: run.printer, online: false, activeRunGuid: run.guid }] });
  assert.equal(f.stage(), 'in_build');
  assert.equal(f.builds()[0].status, 'UNCONFIRMED');
  assert.equal(f.builds()[0].unknown, 2);
  f.sync([run]);
  assert.equal(f.stage(), 'printing');
});

test('returning an approved job for a redo before the first sync retires the original build', t => {
  const f = fixture(t);
  const approved = f.approve();
  assert.equal(f.stage(), 'in_build');
  f.move('needs_printed');
  assert.equal(f.store.getPrintBuildReservation({ shop, id: f.id }), null);
  assert.deepEqual(f.approve(approved).movedItemIds, []);
  assert.equal(f.store.reconcileApprovedPreformCards(), 0);
  f.sync(f.runs);
  assert.equal(f.stage(), 'needs_printed');
  assert.equal(f.sync(f.runs.map(finished)).preDye, 0);
  assert.equal(f.stage(), 'needs_printed');
  assert.equal(f.builds(), undefined);
});

test('manual moves win over later polls, including a redo assigned to another project', t => {
  const f = fixture(t);
  f.approve();
  const [run] = f.runs;
  f.sync([run]);
  f.move('in_build');
  f.sync([{ ...run, layer: 80 }]);
  assert.equal(f.stage(), 'in_build');
  f.move('needs_printed');
  f.sync([run]);
  assert.equal(f.stage(), 'needs_printed');
  assert.equal(f.builds(), undefined);
  const newer = f.saveProject('sls-build-redo');
  assert.equal(f.stage(), 'needs_printed', 'the replacement project needs its own approval');
  f.approve(newer);
  f.sync([run, { ...run, guid: 'another-run-on-old-layout' }]);
  assert.equal(f.stage(), 'in_build', 'the old layout cannot promote the replacement to Printing');
  assert.ok(f.builds().every(x => x.projectId === newer.id && x.status === 'IN_BUILD' && x.fullyPrinted === 0));
  f.sync([{ ...run, guid: 'redo', name: newer.manifest.preformBuilds[0].buildId }]);
  assert.equal(f.stage(), 'printing');
});

test('a retry replaces earlier totals, and a stale poll cannot reopen a terminal run', t => {
  const f = fixture(t);
  f.approve();
  const [a] = f.runs;
  f.sync([{ ...a, status: 'ERROR' }]);
  f.sync([a]);
  assert.equal(f.builds()[0].status, 'ERROR');
  assert.equal(f.stage(), 'in_build');
  const retry = { ...a, guid: 'retry', startedAt: '2099-01-01T10:00:00Z', layer: 5 };
  f.sync([retry, { ...a, status: 'ERROR' }]);
  const [build] = f.builds();
  assert.deepEqual([build.status, build.fullyPrinted, build.partial, build.notStarted], ['PRINTING', 0, 1, 1]);
  assert.equal(f.stage(), 'printing');
  f.sync([]);
  assert.equal(f.builds()[0].status, 'UNCONFIRMED');
  assert.equal(f.builds()[0].unknown, 2);
});

test('concurrent runs of one layout stay unconfirmed until only one printer claims it', t => {
  const f = fixture(t);
  f.approve();
  const [a] = f.runs;
  const competing = { ...a, guid: 'competing', printer: 'Fuse-B', layer: 95 };
  f.sync([a, competing]);
  assert.equal(f.stage(), 'in_build');
  assert.equal(f.builds()[0].status, 'UNCONFIRMED');
  assert.equal(f.builds()[0].unknown, 2);
  f.sync([a]);
  assert.equal(f.stage(), 'printing');
  assert.equal(f.builds()[0].fullyPrinted, 1);
});

test('legacy scene releases allow promotion only after every scene owning the custom card was released', t => {
  const f = fixture(t);
  const release = (p, index) => {
    Object.assign(p.manifest.preformBuilds[index], { heightRatio: 1, massPackingDensity: .25, releasedAt: startedAt });
    return f.store.savePreformProjectRecord({ shop, id: p.id, expectedRevision: p.revision, manifest: p.manifest });
  };
  const first = release(f.project, 0);
  f.sync(f.runs);
  assert.equal(f.stage(), 'needs_printed');
  release(first, 1);
  assert.equal(f.stage(), 'in_build');
  assert.equal(f.store.getPrintBuildReservation({ shop, id: f.id }), null);
  f.sync(f.runs);
  assert.equal(f.stage(), 'printing');
  assert.equal(f.builds()[0].fullyPrinted, 1);
});

test('a repack never shows old totals, even when a printer reuses the same run identifier', t => {
  const f = fixture(t);
  const [run] = f.runs;
  const approved = f.approve();
  f.sync([run]);
  assert.equal(f.builds()[0].fullyPrinted, 1);
  const manifest = approved.manifest;
  manifest.preformFormFilePath = '/saved/repacked.form';
  const name = projectId + '-repack-3-01';
  manifest.preformBuilds[0].buildId = name;
  f.store.savePreformProjectRecord({ shop, id: projectId, expectedRevision: approved.revision, manifest });
  assert.equal(f.builds()[0].status, 'IN_BUILD');
  f.sync([{ ...run, name }]);
  assert.equal(f.builds()[0].status, 'IN_BUILD');
  assert.equal(f.builds()[0].unknown, 2);
});
