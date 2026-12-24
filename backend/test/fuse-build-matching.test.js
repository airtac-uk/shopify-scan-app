'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { indexFuseBuilds, matchFuseRun, getFuseAllocations } = require('../fuseBuildMatching');

const createdAt = '2026-12-23T10:00:00Z';
const startedAt = '2026-12-23T14:00:00Z';
const projectId = 'sls-build-2026-12-23T10-00-00-000Z-a0be1f';
const custom = (instanceName, id = 4) => ({
  sourceType: 'custom', sku: '', title: 'Prototype', driveFileId: 'custom-file', instanceName,
  quantity: 1, queueItemIds: [id],
});
const copies = [custom('Prototype 1/3'), custom('Prototype 2/3'), custom('Prototype 3/3', 7)];
const project = (id = projectId) => ({
  id, revision: 3, createdAt, updatedAt: '2026-12-24T10:00:00Z',
  manifest: { preformBuilds: [
    { buildId: id + '-01', layerCount: 200, jobs: [{ instanceName: 'PIN 1/1', sku: 'PIN', queueItemIds: [5] }] },
    { buildId: id + '-repack-3-02', layerCount: 200, jobs: copies },
  ] },
});
const builds = indexFuseBuilds([project()]);
const [first, second] = builds;
const run = {
  guid: 'run-a', printer: 'Fuse A', name: '23/12 1 of 2 - ' + projectId, status: 'PRINTING',
  startedAt, layer: 100, layerCount: 200,
  parts: [
    { guid: 'c', name: 'Prototype 3/3', startLayer: 101, endLayer: 199 },
    { guid: 'a', name: 'Prototype.stl', displayName: 'Prototype 1/3', startLayer: 0, endLayer: 99 },
    { guid: 'b', name: 'Prototype 2/3', startLayer: 20, endLayer: 100 },
  ],
};
const match = (patch, candidates = builds) => matchFuseRun({ ...run, ...patch }, candidates);

test('saved builds use London dates and exact scene numbers, excluding returned layouts', () => {
  assert.equal(second.buildNumber, '23/12 · 2 of 2');
  assert.equal(second.projectId, projectId);
  assert.equal(second.revision, 3);
  const returned = project();
  returned.manifest.returnedToQueueAt = startedAt;
  assert.deepEqual(indexFuseBuilds([returned]), []);
  assert.equal(indexFuseBuilds([{ ...project(), createdAt: '2026-07-01T23:30:00Z' }])[0].buildNumber, '02/07 · 1 of 2');
});

test('exact scene token permits a manual prefix but rejects stale, partial or competing IDs and conflicting telemetry', () => {
  const name = 'Urgent – ' + second.displayName + '.form';
  assert.equal(match({ name, parts: [] }), second);
  assert.equal(match({ name }, [...builds, second]), null);
  for (const bad of [second.buildId + '-old', second.buildId + '0', 'x' + second.buildId,
    projectId + '-02', first.buildId + ' ' + second.buildId, first.displayName]) {
    assert.equal(match({ name: bad }), null, bad);
  }
  assert.equal(match({ name, parts: run.parts.slice(1) }), null);
  assert.equal(match({ name, layerCount: 201 }), null);
  assert.equal(match({ name, startedAt: '2026-12-23T09:00:00Z' }), null);
  assert.equal(match({ name, createdAt: '2026-12-22T11:00:00Z' }), null);
  assert.equal(match({ name }, [{ ...second, checkedAt: '2026-12-23T15:00:00Z' }]), null);
});

test('project titles can say 1 of N on later scenes, but must include all exact instance names', () => {
  assert.equal(match({}), second);
  const other = indexFuseBuilds([project('sls-build-other')]);
  assert.equal(match({ name: projectId + '-review.form' }, [...builds, ...other]), second);
  assert.equal(match({ name: projectId + '-ready' }), second);
  assert.equal(match({ parts: [] }), null);
  assert.equal(match({ parts: run.parts.map(part => ({ ...part, name: 'Prototype.stl', displayName: '' })) }), null);
  assert.equal(match({ parts: run.parts.map(part => ({ ...part, guid: 'a' })) }), null);
  assert.equal(match({ parts: [run.parts[0], run.parts[1], { ...run.parts[1], guid: 'b' }] }), null);
  const altered = { ...second, jobs: copies.map(job => ({ ...job, rawMeshHash: 'expected' })) };
  assert.equal(match({ parts: run.parts.map(part => ({ ...part, rawMeshHash: 'altered' })) }, [altered]), null);
});

test('without any identifier require unique part names, matching layers and timing; never break a reprint tie using the newest date', () => {
  const name = 'Manually renamed print';
  assert.equal(match({ name }), second);
  assert.equal(match({ name, layerCount: null }), null);
  assert.equal(match({ name, startedAt: null }), null);
  const newer = { ...second, projectId: 'sls-build-other', createdAt: '2026-12-24T10:00:00Z' };
  assert.equal(match({ name }, [...builds, newer]), null);
});

test('custom copies are credited to their own cards by instance, independent of Dashboard list order', () => {
  for (const status of ['PRINTING', 'ABORTED', 'PAUSED', 'PAUSING', 'POSTCOAT', 'ERROR']) {
    assert.deepEqual(getFuseAllocations(second, { ...run, status }), [
      { queueItemId: 4, quantity: 2, fullyPrinted: 1, partial: 1, notStarted: 0, unknown: 0 },
      { queueItemId: 7, quantity: 1, fullyPrinted: 0, partial: 0, notStarted: 1, unknown: 0 },
    ]);
  }
  const finished = { ...run, status: 'FINISHED', layer: null, parts: [], name: second.displayName };
  assert.equal(matchFuseRun(finished, builds), second);
  assert.deepEqual(getFuseAllocations(second, finished).map(card => card.fullyPrinted), [2, 1]);
  for (const patch of [{ layer: 90 }, { layerCount: null }, { startedAt: null }]) {
    assert.deepEqual(getFuseAllocations(second, { ...finished, ...patch }).map(card => card.unknown), [2, 1]);
  }
});

test('unknown layers, missing or inverted ranges and repeated labels never prove physical completion', () => {
  for (const patch of [{ layer: null }, { parts: [] }, { status: 'QUEUED' }, { layer: 250 },
    { parts: run.parts.map(part => ({ ...part, endLayer: null })) },
    { parts: run.parts.map(part => ({ ...part, startLayer: 30, endLayer: 20 })) }]) {
    assert.deepEqual(getFuseAllocations(second, { ...run, ...patch }).map(card => card.unknown), [2, 1]);
  }
  assert.deepEqual(getFuseAllocations(second).map(card => card.unknown), [2, 1]);
  const duplicate = { ...second, jobs: [custom('Same'), custom('Same', 7)] };
  const parts = [{ name: 'Same', startLayer: 1, endLayer: 4 }, { name: 'Same', startLayer: 100, endLayer: 170 }];
  assert.equal(match({ parts }, [duplicate]), null);
  assert.deepEqual(getFuseAllocations(duplicate, { ...run, parts }).map(card => card.unknown), [1, 1]);
});

test('overstock maps only to its own cohort, and legacy jobs owning several cards cannot double-count progress', () => {
  const legacy = project();
  legacy.manifest.overstockQueueItems = [{ id: 8, sku: 'PIN' }];
  legacy.manifest.preformBuilds[0].jobs = [
    { ...first.jobs[0], queueItemIds: [3, 4] },
    { sku: 'PIN', purpose: 'overstock', instanceName: 'Overstock PIN 1/1', queueItemIds: [] },
  ];
  const [scene] = indexFuseBuilds([legacy]);
  assert.deepEqual(scene.ambiguousQueueItemIds, [3, 4]);
  assert.deepEqual(getFuseAllocations(scene).map(card => card.queueItemId), [8]);
  legacy.manifest.overstockQueueItems.push({ id: 9, sku: 'PIN' });
  assert.deepEqual(getFuseAllocations(indexFuseBuilds([legacy])[0]), []);
});
