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

function fixture(t) {
  const backend = path.join(__dirname, '..');
  const filename = path.join(backend, 'sessionsStore.js');
  const localRequire = createRequire(filename);
  const db = new Database(':memory:');
  t.after(() => db.close());
  const context = vm.createContext({ Buffer, __dirname: backend, console: { log() {} },
    module: { exports: {} }, process: { env: {} },
    require: name => name === 'better-sqlite3' ? function MemoryDatabase() { return db; } : localRequire(name),
  });
  vm.runInContext(fs.readFileSync(filename, 'utf8'), context);
  const store = context.module.exports;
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

test('split custom copies retain per-printer progress and final layer estimates across reloads', t => {
  const f = fixture(t);
  f.approve();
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
  assert.equal(f.stage(), 'printing', 'terminal telemetry cannot move a card past printing');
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
  assert.equal(f.stage(), 'needs_printed');
  assert.equal(f.builds()[0].status, 'UNCONFIRMED');
  assert.equal(f.builds()[0].unknown, 2);
  f.move('in_build');
  f.sync([run]);
  assert.equal(f.stage(), 'printing');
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
  f.approve(newer);
  f.sync([run, { ...run, guid: 'another-run-on-old-layout' }]);
  assert.equal(f.stage(), 'needs_printed');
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
  assert.equal(f.stage(), 'needs_printed');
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
  assert.equal(f.stage(), 'needs_printed');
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
