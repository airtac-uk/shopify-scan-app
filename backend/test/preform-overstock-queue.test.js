const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { createRequire } = require('node:module');
const test = require('node:test');
const Database = require('better-sqlite3');

const backend = path.join(__dirname, '..');
const clone = value => JSON.parse(JSON.stringify(value));
const shop = 'shop-a';
let sequence = 0;

function stock(sku = 'B', count = 1, metadata = {}) {
  return Array.from({ length: count }, () => ({
    sourceType: 'catalog', purpose: 'overstock', sku, title: `Part ${sku}`, typeRaw: 'SLS',
    location: 'B-20-3', quantity: 1, queueItemIds: [], instanceName: `stock-${++sequence}`, ...metadata,
  }));
}

function build(jobs, key = 'scene-1', releasedAt) {
  const parts = new Map();
  for (const job of jobs) {
    const key = JSON.stringify([job.purpose || 'queued', job.sku]);
    if (!parts.has(key)) parts.set(key, { ...job, quantity: 0, queueItemIds: [] });
    const part = parts.get(key);
    part.quantity += 1;
    part.queueItemIds = [...new Set([...part.queueItemIds, ...(job.queueItemIds || [])])];
  }
  return { buildId: key, jobs, parts: [...parts.values()], importedCount: jobs.length,
    heightRatio: .95, massPackingDensity: .3, ...(releasedAt ? { releasedAt } : {}) };
}

function fixture(t) {
  let db;
  const localRequire = createRequire(path.join(backend, 'sessionsStore.js'));
  const context = vm.createContext({ Buffer, __dirname: backend, console: { log() {} }, module: { exports: {} }, process: { env: {} },
    require: name => name === 'better-sqlite3' ? function MemoryDatabase() { db = new Database(':memory:'); return db; } : localRequire(name),
  });
  vm.runInContext(fs.readFileSync(path.join(backend, 'sessionsStore.js'), 'utf8'), context);
  t.after(() => db.close());
  const store = context.module.exports;
  const [source] = store.addPrintQueueItems({ shop, createdBy: 'Alex', items: [{
    sku: 'A', title: 'Requested A', sourceType: 'catalog', typeRaw: 'SLS', quantity: 1, stageKey: 'needs_printed',
  }] });
  const queued = { sku: 'A', title: 'Requested A', sourceType: 'catalog', purpose: 'queued', quantity: 1,
    queueItemIds: [source.id], instanceName: 'queued-a' };
  let project = store.savePreformProjectRecord({ shop, id: 'project-1', createdBy: 'Alex', manifest: {
    buildId: 'project-1', sourceQueueItems: [source], missingFiles: [], skippedCustomItems: [], preformBuilds: [build([queued])],
  } });
  return {
    store, db, source, queued,
    project: () => clone(project),
    reload: () => { project = store.getPreformProject({ shop, id: project.id }); return project; },
    save(manifest = clone(project.manifest), options = {}) {
      project = store.savePreformProjectRecord({ shop, id: project.id, manifest, expectedRevision: project.revision,
        createdBy: 'Alex', ...options });
      return project;
    },
    cards: () => store.getActivePrintQueueItems({ shop, queueKey: 'sls' }).filter(card => card.id !== source.id),
    reservations: () => store.getPrintBuildReservations({ shop }),
  };
}

test('fitted overstock creates an exact standalone print card, separate from queued source/BOM quantities', t => {
  const f = fixture(t);
  const before = f.project();
  const manifest = clone(before.manifest);
  manifest.preformBuilds = [build([f.queued, ...stock('B', 3, {
    rsq: 50, childItems: [{ sku: 'UNPRINTED-CHILD', quantity: 50 }], requiresCage: true,
  })])];
  const saved = f.save(manifest);
  const [card] = f.cards();
  assert.equal(f.cards().length, 1);
  assert.equal(card.sku, 'B');
  assert.equal(card.quantity, 3);
  assert.equal(card.sourceType, 'catalog');
  assert.equal(card.queueKey, 'sls');
  assert.equal(card.title, 'Part B');
  assert.equal(card.location, 'B-20-3');
  assert.equal(card.stageKey, 'needs_printed');
  assert.equal(card.childItems.length, 0);
  assert.equal(card.rsq, null);
  assert.deepEqual(clone(saved.manifest.sourceQueueItems), clone(before.manifest.sourceQueueItems));
  assert.equal(saved.manifest.overstockQueueItems[0].id, card.id);
  assert.equal(f.reservations()[card.id].projectId, saved.id);
  assert.throws(() => f.store.updatePrintQueueItemQuantity({ shop, id: card.id, quantity: 99 }), /saved in build/i);
  for (const job of saved.manifest.preformBuilds[0].jobs.filter(job => job.purpose === 'overstock')) {
    assert.deepEqual(job.queueItemIds, [card.id]);
  }
});

test('unrelated existing same-SKU orders stay separate from build-prep overstock', t => {
  const f = fixture(t);
  const [ordinary] = f.store.addPrintQueueItems({ shop, items: [{ sku: 'B', title: 'Ordinary order batch', quantity: 30 }] });
  const manifest = f.project().manifest;
  manifest.preformBuilds = [build([f.queued, ...stock('B', 4)])];
  f.save(manifest);
  const cards = f.cards();
  assert.equal(cards.length, 2);
  assert.equal(cards.find(card => card.id === ordinary.id).quantity, 30);
  const added = cards.find(card => card.id !== ordinary.id);
  assert.equal(added.quantity, 4);
  assert.equal(f.reservations()[ordinary.id], undefined);
  assert.equal(f.reservations()[added.id].projectId, 'project-1');
});

test('resaves and repacks retain tracked quantities and IDs without making duplicate work', t => {
  const f = fixture(t);
  const manifest = f.project().manifest;
  manifest.preformBuilds = [build([f.queued, ...stock('B', 4)])];
  f.save(manifest);
  const id = f.cards()[0].id;
  f.save();
  const toppedUp = f.project().manifest;
  toppedUp.preformBuilds = [build([...toppedUp.preformBuilds[0].jobs, ...stock('B', 2)])];
  f.save(toppedUp);
  const repacked = f.project().manifest;
  const jobs = repacked.preformBuilds[0].jobs;
  repacked.preformBuilds = [build(jobs.slice(0, 3), 'repacked-1'), build(jobs.slice(3), 'repacked-2')];
  f.save(repacked);
  assert.equal(f.cards().length, 1);
  assert.equal(f.cards()[0].id, id);
  assert.equal(f.cards()[0].quantity, 6);
  assert.equal(f.reservations()[id].projectId, 'project-1');
});

test('removing held overstock reduces or cancels its own card and releases its reservation', t => {
  const f = fixture(t);
  const manifest = f.project().manifest;
  manifest.preformBuilds = [build([f.queued, ...stock('B', 5)])];
  f.save(manifest);
  const id = f.cards()[0].id;
  let edited = f.project().manifest;
  edited.preformBuilds = [build(edited.preformBuilds[0].jobs.slice(0, 3))];
  f.save(edited);
  assert.equal(f.cards()[0].id, id);
  assert.equal(f.cards()[0].quantity, 2);
  edited = f.project().manifest;
  edited.preformBuilds = [build(edited.preformBuilds[0].jobs.filter(job => job.purpose !== 'overstock'))];
  f.save(edited);
  assert.equal(f.cards().length, 0);
  assert.equal(f.reservations()[id], undefined);
  assert.equal(f.store.getPrintQueueItem({ shop, id }), null);
  assert.equal(f.store.getPrintQueueItem({ shop, id: f.source.id }).quantity, 1);
});

test('a tracked batch advances only after all scenes containing it are released', t => {
  const f = fixture(t);
  const manifest = f.project().manifest;
  const jobs = stock('B', 4);
  manifest.preformBuilds = [build([f.queued, ...jobs.slice(0, 2)]), build(jobs.slice(2), 'scene-2')];
  f.save(manifest);
  const id = f.cards()[0].id;
  let edited = f.project().manifest;
  edited.preformBuilds[0].releasedAt = '2026-12-14T12:00:00.000Z';
  f.save(edited);
  assert.equal(f.cards()[0].stageKey, 'needs_printed');
  assert.equal(f.reservations()[id].projectId, 'project-1');
  edited = f.project().manifest;
  edited.preformBuilds[1].releasedAt = '2026-12-14T12:01:00.000Z';
  f.save(edited);
  assert.equal(f.cards()[0].stageKey, 'in_build');
  assert.equal(f.reservations()[id], undefined);
  assert.ok(f.project().manifest.releasedQueueItemIds.includes(id));
  assert.equal(f.store.updatePrintQueueItemStage({ shop, id, stageKey: 'complete' }).stageKey, 'complete');
  assert.equal(f.store.putAwayPrintQueueItem({ shop, id }).reason, null);
});

test('later top-ups get a new held batch and repacking preserves released put-away history', t => {
  const f = fixture(t);
  const manifest = f.project().manifest;
  manifest.preformBuilds = [build([f.queued, ...stock('B', 2)], 'scene-1', '2026-12-14T12:00:00.000Z')];
  f.save(manifest);
  const old = f.cards()[0];
  assert.equal(old.stageKey, 'in_build');
  f.store.updatePrintQueueItemStage({ shop, id: old.id, stageKey: 'complete' });
  const putAway = f.store.putAwayPrintQueueItem({ shop, id: old.id }).item;
  const edited = f.project().manifest;
  edited.preformBuilds.push(build(stock('B', 3), 'scene-2'));
  f.save(edited);
  const [next] = f.cards();
  assert.notEqual(next.id, old.id);
  assert.equal(next.quantity, 3);
  assert.equal(next.stageKey, 'needs_printed');
  const repacked = f.project().manifest;
  for (const scene of repacked.preformBuilds) delete scene.releasedAt;
  f.save(repacked);
  const preserved = f.store.getPrintQueueItem({ shop, id: old.id });
  assert.equal(preserved.quantity, 2);
  assert.equal(preserved.stageKey, 'complete');
  assert.equal(preserved.putAwayAt, putAway.putAwayAt);
  assert.equal(f.reservations()[old.id], undefined);
  assert.equal(f.cards().length, 1);
});

test('legacy untracked saved stock is linked on its next save without entering sourceQueueItems', t => {
  const f = fixture(t);
  const legacy = f.project().manifest;
  delete legacy.overstockQueueItems;
  legacy.preformBuilds = [build([f.queued, ...stock('B', 3)])];
  f.db.prepare('UPDATE preform_projects SET manifestJson = ? WHERE shop = ? AND id = ?')
    .run(JSON.stringify(legacy), shop, 'project-1');
  f.reload();
  f.save();
  assert.equal(f.cards().length, 1);
  assert.equal(f.cards()[0].quantity, 3);
  assert.equal(f.project().manifest.sourceQueueItems.length, 1);
  f.save();
  assert.equal(f.cards().length, 1);
});

test('stale revisions and failed project commits leave no orphan overstock cards or reservations', t => {
  const f = fixture(t);
  const manifest = f.project().manifest;
  manifest.preformBuilds = [build([f.queued, ...stock('B', 2)])];
  assert.throws(() => f.save(clone(manifest), { expectedRevision: 0 }), /changed in another session/i);
  assert.equal(f.cards().length, 0);
  f.db.exec("CREATE TRIGGER fail_project_save BEFORE UPDATE ON preform_projects BEGIN SELECT RAISE(ABORT, 'fixture failed commit'); END;");
  assert.throws(() => f.save(clone(manifest)), /fixture failed commit/);
  assert.equal(f.cards().length, 0);
  assert.equal(Object.keys(f.reservations()).length, 1);
  assert.equal(f.store.getPreformProject({ shop, id: 'project-1' }).revision, 1);
  f.db.exec('DROP TRIGGER fail_project_save');
  f.save(clone(manifest));
  assert.equal(f.cards().length, 1);
});

test('tracking is tenant scoped and supplied foreign card IDs cannot adopt another shop’s work', t => {
  const f = fixture(t);
  const [foreign] = f.store.addPrintQueueItems({ shop: 'shop-b', items: [{ sku: 'B', title: 'Other shop', quantity: 40 }] });
  const manifest = f.project().manifest;
  manifest.overstockQueueItems = [{ id: foreign.id, sku: 'B', quantity: 2 }];
  manifest.preformBuilds = [build([f.queued, ...stock('B', 2, { queueItemIds: [foreign.id] })])];
  f.save(manifest);
  assert.equal(f.cards().length, 1);
  assert.notEqual(f.cards()[0].id, foreign.id);
  assert.equal(f.cards()[0].quantity, 2);
  assert.equal(f.store.getPrintQueueItem({ shop: 'shop-b', id: foreign.id }).quantity, 40);
  assert.equal(f.store.getPrintQueueItem({ shop, id: foreign.id }), null);
  assert.equal(f.store.getPrintBuildReservations({ shop: 'shop-b' })[foreign.id], undefined);
});

test('an empty-stock save cannot turn a supplied mapping into ownership of an unrelated card', t => {
  const f = fixture(t);
  const [ordinary] = f.store.addPrintQueueItems({ shop, items: [{ sku: 'B', title: 'Ordinary batch', quantity: 30 }] });
  const empty = f.project().manifest;
  empty.overstockQueueItems = [{ id: ordinary.id, sku: 'B', quantity: 30 }];
  f.save(empty);
  assert.equal((f.project().manifest.overstockQueueItems || []).length, 0);
  const withStock = f.project().manifest;
  withStock.preformBuilds = [build([f.queued, ...stock('B', 2, { queueItemIds: [ordinary.id] })])];
  f.save(withStock);
  assert.equal(f.store.getPrintQueueItem({ shop, id: ordinary.id }).quantity, 30);
  assert.equal(f.reservations()[ordinary.id], undefined);
  const added = f.cards().filter(card => card.id !== ordinary.id);
  assert.equal(added.length, 1);
  assert.equal(added[0].quantity, 2);
});
