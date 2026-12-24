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

test('numbered review downloads retain their project identity, without masking stale or competing IDs', () => {
  const other = indexFuseBuilds([project('sls-build-other')]);
  for (const suffix of ['-WARNING-REVIEW-ONLY_13', '-review-WARNING-REVIEW-ONLY (1) 2',
    '-review-WARNING-REVIEW-ONLY 41', '-WARNING-REVIEW-ONLY 39', '-review 9']) {
    const name = projectId + suffix;
    assert.equal(match({ name }, [...builds, ...other]), second);
    assert.equal(match({ name, parts: [] }), null);
    assert.equal(match({ name, parts: run.parts.slice(1) }), null);
    assert.equal(match({ name, layerCount: 201 }), null);
    assert.equal(match({ name, startedAt: '2026-12-21T00:00:00Z' }), null);
  }
  for (const suffix of ['-02-WARNING-REVIEW-ONLY', '-review-WARNING-REVIEW-ONLY_old',
    '-WARNING-REVIEW-ONLY_13x', '-review-WARNING-REVIEW-ONLY sls-build-other']) {
    assert.equal(match({ name: projectId + suffix }), null);
  }
});

test('one frame per named cage is ignored without crediting duplicate, conflicting or missing models', () => {
  const caged = { ...second, jobs: copies.map((job, i) => ({ ...job, cageName: i < 2 ? 'Left x2' : 'Right x1' })) };
  const left = { guid: 'frame-a', name: 'Left x2' };
  const right = { guid: 'frame-b', name: 'cage', displayName: 'Right x1' };
  const parts = [left, ...run.parts, right];
  assert.equal(match({ parts }, [caged]), caged);
  assert.equal(match({ name: caged.buildId, parts }, [caged]), caged);
  assert.deepEqual(getFuseAllocations(caged, { ...run, parts }), getFuseAllocations(second, run));
  for (const bad of [[...parts, { name: 'Left x2' }], [...parts, { name: 'Unknown frame' }],
    [...parts, null], [{ ...left, guid: 'a' }, ...run.parts], [{ ...left, displayName: 'Right x1' }, ...run.parts],
    [{ ...left, displayName: copies[0].instanceName }, ...run.parts], [left, right, ...run.parts.slice(1)]]) {
    assert.equal(match({ parts: bad }, [caged]), null);
  }
  const collision = { ...second, jobs: copies.map(job => ({ ...job, cageName: copies[0].instanceName })) };
  assert.equal(match({}, [collision]), null);
});

const nativeCageJob = {
  instanceName: 'Small parts 1/1', sku: 'SMALL', queueItemIds: [9], cageName: 'Small parts x16',
  nativeCage: { members: Array.from({ length: 16 }, (_, i) => ({ instanceName: 'Piece ' + (i + 1), rawMeshHash: 'piece' })) },
};
const cageScene = { ...first, jobs: [nativeCageJob] };
const children = nativeCageJob.nativeCage.members.map((member, i) => ({
  guid: 'piece-' + i, name: 'Source.form', displayName: member.instanceName, rawMeshHash: 'piece',
  startLayer: 10 + i * 10, endLayer: 15 + i * 10,
}));

test('a pre-caged FORM counts once, tracking all member layers independently of record order or frame', () => {
  const frame = { name: nativeCageJob.cageName, startLayer: 0, endLayer: 199 };
  for (const parts of [children, [frame, ...children.slice().reverse()]]) {
    assert.equal(match({ parts }, [cageScene]), cageScene);
    for (const [layer, state] of [[5, 'notStarted'], [96, 'partial'], [165, 'partial'], [166, 'fullyPrinted']]) {
      const [card] = getFuseAllocations(cageScene, { ...run, parts, layer });
      assert.equal(card.quantity, 1);
      assert.equal(card[state], 1);
    }
    const [done] = getFuseAllocations(cageScene, { ...run, parts, status: 'FINISHED', layer: 199 });
    assert.deepEqual([done.quantity, done.fullyPrinted], [1, 1]);
  }
  const uncertain = [{ ...children[0], endLayer: null }, ...children.slice(1)];
  assert.equal(getFuseAllocations(cageScene, { ...run, parts: uncertain, layer: 190 })[0].unknown, 1);
});

test('a native cage requires every unique member in one run, even with an exact scene ID or overstock flag', () => {
  const done = { ...run, name: first.buildId, status: 'FINISHED', layer: 199 };
  for (const parts of [[], [{ name: nativeCageJob.cageName }], [{ name: nativeCageJob.instanceName }],
    children.slice(1), children.slice(0, 1), [...children.slice(1), { ...children[1], guid: 'extra' }],
    [{ ...children[0], rawMeshHash: 'changed' }, ...children.slice(1)],
    [{ ...children[0], displayName: 'Piece 1b' }, ...children.slice(1)]]) {
    assert.equal(matchFuseRun({ ...done, parts }, [cageScene]), null);
    assert.equal(getFuseAllocations(cageScene, { ...done, parts })[0].unknown, 1);
  }
  const mixed = { ...second, jobs: [...copies, { ...nativeCageJob, purpose: 'overstock' }] };
  assert.equal(match({ parts: [...run.parts, ...children.slice(1)] }, [mixed]), null);
  const active = { ...run, parts: [...run.parts, ...children] };
  assert.equal(matchFuseRun(active, [mixed]), mixed);
  assert.deepEqual(getFuseAllocations(mixed, active).map(c => [c.queueItemId, c.quantity]), [[4, 2], [7, 1], [9, 1]]);
  const duplicate = { ...nativeCageJob, nativeCage: { members: [...nativeCageJob.nativeCage.members, { instanceName: 'Piece 1' }] } };
  assert.equal(match({ parts: children }, [{ ...first, jobs: [duplicate] }]), null);
});

const stockJob = n => ({ purpose: 'overstock', sku: 'PIN', instanceName: 'Overstock PIN ' + n + '/3', queueItemIds: [8] });
const withStock = { ...second, jobs: [...copies, ...[1, 2, 3].map(stockJob)] };
const edited = {
  ...run, name: projectId + '-review-WARNING-REVIEW-ONLY (1) 2', status: 'FINISHED', layer: 199,
  parts: [...run.parts, { name: stockJob(1).instanceName, startLayer: 0, endLayer: 20 }],
};

test('a finished project export can omit only identified filler and never credits those missing copies', () => {
  assert.equal(matchFuseRun(edited, [first, withStock]), withStock);
  assert.deepEqual(getFuseAllocations(withStock, edited).map(c => [c.queueItemId, c.quantity, c.fullyPrinted, c.unknown]),
    [[4, 2, 2, 0], [7, 1, 1, 0], [8, 3, 1, 2]]);
  const caged = { ...withStock, jobs: withStock.jobs.map(job => ({ ...job, cageName: 'Mixed x6' })) };
  const framed = { ...edited, name: projectId, parts: [{ name: 'Mixed x6' }, ...edited.parts] };
  assert.equal(matchFuseRun(framed, [caged]), caged);
  assert.deepEqual(getFuseAllocations(caged, framed), getFuseAllocations(withStock, edited));
  const exact = { ...withStock, buildId: projectId + '-03', jobs: withStock.jobs.slice(0, 4), layerCount: 30 };
  assert.equal(matchFuseRun(edited, [withStock, exact]), null, 'never break a scene tie using layer count');
});

test('active exports with unreported stock need matching layers and all non-stock instances', () => {
  const active = { ...edited, status: 'PRINTING', layer: 0, name: projectId + '-review (1) 16' };
  assert.equal(matchFuseRun(active, [first, withStock]), withStock);
  assert.deepEqual(getFuseAllocations(withStock, active).map(c => [c.quantity, c.omitted, c.unknown]),
    [[2, undefined, 0], [1, undefined, 0], [3, 2, 2]]);
  for (const patch of [{ layerCount: 201 }, { name: 'Manual' }, { parts: active.parts.slice(1) },
    { startedAt: null }, { status: 'QUEUED' }]) {
    assert.equal(matchFuseRun({ ...active, ...patch }, [withStock]), null);
  }
  const onlyStock = { ...withStock, jobs: withStock.jobs.slice(3) };
  assert.equal(matchFuseRun({ ...active, parts: active.parts.slice(3) }, [onlyStock]), null);
});

test('missing stock is no excuse for a different ID, stopped runs, missing jobs or contradictory data', () => {
  for (const patch of [{ name: 'Renamed without an ID' }, { name: second.buildId }, { name: projectId + '-old' },
    { status: 'ABORTED' }, { status: 'ERROR' }, { startedAt: null },
    { startedAt: '2026-12-21T08:00:00Z' }, { finishedAt: '2026-12-23T12:00:00Z' }, { layerCount: null },
    { parts: edited.parts.slice(1) }, { parts: [...edited.parts, { name: 'extra pin' }] },
    { parts: [...edited.parts, { name: copies[0].instanceName }] },
    { parts: edited.parts.map(part => ({ ...part, guid: 'duplicate' })) }]) {
    const invalid = { ...edited, ...patch };
    assert.equal(matchFuseRun(invalid, [withStock]), null);
    assert.ok(getFuseAllocations(withStock, invalid).every(c => c.unknown === c.quantity));
  }
  for (const patch of [{ purpose: 'queued' }, { sku: '' }, { sourceType: 'custom' }, { instanceName: '' },
    { instanceName: stockJob(3).instanceName }]) {
    const invalid = { ...withStock, jobs: withStock.jobs.map((job, i) => i === 4 ? { ...job, ...patch } : job) };
    assert.equal(matchFuseRun(edited, [invalid]), null);
  }
  const differentMesh = { ...edited, parts: edited.parts.map(part => ({ ...part, rawMeshHash: 'other' })) };
  const hashed = { ...withStock, jobs: withStock.jobs.map(job => ({ ...job, rawMeshHash: 'original' })) };
  assert.equal(matchFuseRun(differentMesh, [hashed]), null);
});

test('only omitted stock permits a layer-count change and each present copy needs its own valid end layer', () => {
  const shorter = { ...edited, layerCount: 160, layer: 159, parts: edited.parts.map((part, i) =>
    i === 0 ? { ...part, endLayer: 159 } : part) };
  assert.equal(matchFuseRun(shorter, [withStock]), withStock);
  assert.deepEqual(getFuseAllocations(withStock, shorter).map(c => c.fullyPrinted), [2, 1, 1]);
  for (const layer of [null, 158, 161]) {
    const invalid = { ...shorter, layer };
    assert.equal(matchFuseRun(invalid, [withStock]), null);
    assert.ok(getFuseAllocations(withStock, invalid).every(c => c.unknown === c.quantity));
  }
  for (const endLayer of [null, -1, 18, 160, 900]) {
    const uncertain = { ...shorter, parts: shorter.parts.map((part, i) => i === 2 ? { ...part, endLayer } : part) };
    assert.deepEqual(getFuseAllocations(withStock, uncertain).map(c => [c.fullyPrinted, c.unknown]),
      [[1, 1], [1, 0], [1, 2]]);
  }
  const unchanged = { ...shorter, parts: shorter.parts.slice(0, 3) };
  assert.equal(matchFuseRun(unchanged, [second]), null);
  assert.equal(matchFuseRun(shorter, [{ ...withStock, checkedAt: '2026-12-24T00:00:00Z' }]), null);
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
