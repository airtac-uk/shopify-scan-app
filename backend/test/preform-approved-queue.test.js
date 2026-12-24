const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { createRequire } = require('node:module');
const test = require('node:test');
const Database = require('better-sqlite3');

const clone = value => JSON.parse(JSON.stringify(value));
const shop = 'approval-queue-shop';
const backend = path.join(__dirname, '..');

function fixture(t, { packedSmall = 3, summaryOnly = false } = {}) {
  let db;
  const localRequire = createRequire(path.join(backend, 'sessionsStore.js'));
  const context = vm.createContext({ Buffer, __dirname: backend, console: { log() {} },
    module: { exports: {} }, process: { env: {} },
    require: name => name === 'better-sqlite3' ? function MemoryDatabase() {
      db = new Database(':memory:'); return db;
    } : localRequire(name),
  });
  vm.runInContext(fs.readFileSync(path.join(backend, 'sessionsStore.js'), 'utf8'), context);
  t.after(() => db.close());
  const store = context.module.exports;
  const cards = store.addPrintQueueItems({ shop, createdBy: 'Operator', items: [
    { sku: 'PARENT', title: 'Adapter', typeRaw: 'Adapter', quantity: 2,
      childItems: [{ sku: 'SMALL', quantity: 4, notes: '2PCS' }] },
    { sourceType: 'custom', title: 'Uploaded part', quantity: 3,
      customFileName: 'textured.form', customFileUrl: 'drive://native-form', notes: 'Leave undyed' },
  ] });
  const id = 'project-approved-queue';
  const sourceQueueItems = clone(cards);
  sourceQueueItems[0].childItems[0].preformBuildQuantity = 3;
  const preformBuilds = sourceQueueItems.map((card, index) => {
    const parts = [{ sku: card.sku, title: card.title, quantity: card.quantity, purpose: 'queued', queueItemIds: [card.id] }];
    if (card.sku === 'PARENT') parts.push({ sku: 'SMALL', quantity: packedSmall, purpose: 'queued', queueItemIds: [card.id] });
    const jobs = parts.flatMap(part => Array.from({ length: part.quantity }, (_, i) =>
      ({ ...part, quantity: 1, instanceName: `${part.sku || part.title} ${i + 1}` })));
    return { buildId: `scene-${index + 1}`, importedCount: jobs.length, heightRatio: .4, massPackingDensity: .1,
      parts, ...(summaryOnly ? {} : { jobs }), packingValidation: { valid: true, modelCount: jobs.length } };
  });
  const project = store.savePreformProjectRecord({ shop, id, createdBy: 'Operator', manifest: {
    buildId: id, buildDir: `/saved/${id}`, preformFormFilePath: `/saved/${id}/all-scenes.form`,
    sourceQueueItems, missingFiles: [], skippedCustomItems: [], preformBuilds,
  } });
  return { db, store, cards, project,
    approve: () => store.approvePreformProject({ shop, id, expectedRevision: project.revision, userId: 'Operator' }),
    row: id => db.prepare('SELECT * FROM print_queue_items WHERE shop = ? AND id = ?').get(shop, id),
    movable: (id, stageKey) => store.updatePrintQueueItemStage({ shop, id, stageKey }),
  };
}

test('saving reserves the cards and approval moves fully allocated cards into In Build', t => {
  const f = fixture(t);
  const before = f.cards.map(card => f.row(card.id));
  assert.ok(before.every(row => row.stageKey === 'needs_printed'));
  assert.throws(() => f.movable(f.cards[0].id, 'in_build'), /saved in build/i);
  const approved = f.approve();
  assert.deepEqual(approved.movedItemIds, Array.from(f.cards, card => card.id));
  for (const original of before) {
    const current = f.row(original.id);
    assert.deepEqual(current, { ...original, stageKey: 'in_build', updatedAt: approved.manifest.approvedAt });
  }
  const allocations = f.store.getPrintBuildReservations({ shop });
  for (const card of f.cards) {
    assert.equal(allocations[card.id].projectId, f.project.id);
    assert.equal(allocations[card.id].approved, true);
  }
  const unallocated = f.store.getActivePrintQueueItems({ shop, queueKey: 'sls' })
    .filter(card => card.stageKey === 'needs_printed' && !allocations[card.id]);
  assert.equal(unallocated.length, 0, 'approved work cannot be packed again before an operator moves it');
  for (const stage of ['printing', 'pre_dye', 'post_dye', 'complete']) {
    const updated = f.movable(f.cards[0].id, stage);
    assert.equal(updated.stageKey, stage);
  }
  assert.ok(f.row(f.cards[0].id).completedAt);
  assert.equal(f.row(f.cards[1].id).stageKey, 'in_build', 'moving one card does not move the rest');
  assert.equal(f.row(f.cards[0].id).quantity, 2);
  assert.deepEqual(JSON.parse(f.row(f.cards[0].id).childItemsJson).map(child => [child.sku, child.quantity]), [['SMALL', 4]]);
});

test('a missing selected child keeps only the incomplete card in Needs Printed, including during catch-up', t => {
  const f = fixture(t, { packedSmall: 2 });
  assert.deepEqual(f.approve().movedItemIds, [f.cards[1].id]);
  assert.equal(f.row(f.cards[0].id).stageKey, 'needs_printed');
  assert.equal(f.row(f.cards[1].id).stageKey, 'in_build');
  assert.equal(f.store.reconcileApprovedPreformCards(), 0);
  assert.equal(f.row(f.cards[0].id).stageKey, 'needs_printed');
});

// Model approval before automatic stage movement, without invoking today's approval code.
function legacyApproval(f) {
  const manifest = { ...f.project.manifest, approvedAt: f.project.createdAt, approvedBy: 'Operator',
    approvedQueueItemIds: f.cards.map(card => card.id) };
  f.db.prepare(`UPDATE preform_projects SET status = 'approved', revision = revision + 1,
    manifestJson = ?, summaryJson = json_set(summaryJson, '$.approvedAt', ?) WHERE shop = ? AND id = ?`)
    .run(JSON.stringify(manifest), manifest.approvedAt, shop, f.project.id);
}

test('catch-up moves legacy approved cards once, including verified single-owner summaries', t => {
  for (const summaryOnly of [false, true]) {
    const f = fixture(t, { summaryOnly });
    assert.equal(f.store.reconcileApprovedPreformCards(), 0, 'saving alone is insufficient');
    legacyApproval(f);
    const project = f.store.getPreformProject({ shop, id: f.project.id });
    const allocations = f.store.getPrintBuildReservations({ shop });
    assert.equal(f.store.reconcileApprovedPreformCards(), 2);
    const moved = f.cards.map(card => f.row(card.id));
    assert.ok(moved.every(row => row.stageKey === 'in_build' && !row.completedAt));
    assert.equal(f.store.reconcileApprovedPreformCards(), 0);
    assert.deepEqual(f.cards.map(card => f.row(card.id)), moved);
    assert.deepEqual(f.store.getPrintBuildReservations({ shop }), allocations);
    assert.deepEqual(f.store.getPreformProject({ shop, id: f.project.id }), project);
  }
});

test('catch-up ignores removed, put-away, already progressed and non-SLS cards', t => {
  for (const update of ["removedAt = 'removed'", "putAwayAt = 'put away'", "queueKey = 'fdm'", "completedAt = 'done'",
    "stageKey = 'printing'", "stageKey = 'pre_dye'", 'quantity = quantity + 1']) {
    const f = fixture(t);
    legacyApproval(f);
    f.db.prepare(`UPDATE print_queue_items SET ${update} WHERE shop = ? AND id = ?`).run(shop, f.cards[0].id);
    const before = f.row(f.cards[0].id);
    assert.equal(f.store.reconcileApprovedPreformCards(), 1, update);
    assert.deepEqual(f.row(f.cards[0].id), before);
    assert.equal(f.row(f.cards[1].id).stageKey, 'in_build');
  }
});

test('a failed In Build move rolls back approval and all sibling moves', t => {
  const f = fixture(t);
  const before = f.cards.map(card => f.row(card.id));
  f.db.exec(`CREATE TRIGGER refuse_custom_move BEFORE UPDATE OF stageKey ON print_queue_items
    WHEN OLD.sourceType = 'custom' BEGIN SELECT RAISE(ABORT, 'stage update failed'); END;`);
  assert.throws(f.approve, /stage update failed/);
  assert.deepEqual(f.store.getPreformProject({ shop, id: f.project.id }), f.project);
  assert.deepEqual(f.cards.map(card => f.row(card.id)), before);
  for (const card of f.cards) assert.deepEqual(f.store.getPrintBuildReservation({ shop, id: card.id }), { projectId: f.project.id });
});

test('approved stage permission does not unlock quantity/deletion or another tenant’s cards', t => {
  const f = fixture(t); f.approve();
  assert.throws(() => f.store.updatePrintQueueItemQuantity({ shop, id: f.cards[0].id, quantity: 99 }), /saved in build/i);
  assert.throws(() => f.store.removePrintQueueItem({ shop, id: f.cards[0].id }), /saved in build/i);
  assert.equal(f.store.updatePrintQueueItemStage({ shop: 'another-shop', id: f.cards[0].id, stageKey: 'complete' }), null);
  assert.equal(f.row(f.cards[0].id).stageKey, 'in_build');
  assert.equal(f.row(f.cards[0].id).quantity, 2);
  assert.equal(f.row(f.cards[0].id).removedAt, null);
});

test('manually returning an approved card to Needs Printed permits redo without reclaiming other allocations', t => {
  const f = fixture(t); f.approve();
  f.movable(f.cards[1].id, 'pre_dye');
  assert.ok(f.store.getPrintBuildReservation({ shop, id: f.cards[0].id }).approved);
  f.movable(f.cards[0].id, 'needs_printed');
  assert.equal(f.store.reconcileApprovedPreformCards(), 0, 'catch-up respects a manual redo');
  assert.equal(f.store.getPrintBuildReservation({ shop, id: f.cards[0].id }), null);
  assert.equal(f.store.getPrintBuildReservation({ shop, id: f.cards[1].id }).approved, true);
  assert.equal(f.row(f.cards[0].id).stageKey, 'needs_printed');
  assert.equal(f.row(f.cards[1].id).stageKey, 'pre_dye');
  const current = f.store.getPreformProject({ shop, id: f.project.id });
  const manifest = clone(current.manifest);
  manifest.preformFormFilePath = `/saved/${current.id}/revision-2.form`;
  const saved = f.store.savePreformProjectRecord({ shop, id: current.id,
    expectedRevision: current.revision, manifest });
  assert.equal(f.store.getPrintBuildReservation({ shop, id: f.cards[0].id }), null,
    'saving the historical layout must not allocate the manually returned card again');
  f.store.approvePreformProject({ shop, id: saved.id, expectedRevision: saved.revision, userId: 'Operator' });
  assert.equal(f.store.getPrintBuildReservation({ shop, id: f.cards[0].id }), null,
    'reapproving a historical project must not consume work explicitly queued for redo');
  assert.equal(f.store.getPrintBuildReservation({ shop, id: f.cards[1].id }).approved, true);
  assert.equal(f.row(f.cards[1].id).stageKey, 'pre_dye');
});

test('a failed manual redo rolls the stage and allocation back together', t => {
  const f = fixture(t); f.approve();
  const before = f.row(f.cards[0].id);
  f.db.exec("CREATE TRIGGER reject_allocation_delete BEFORE DELETE ON preform_project_items BEGIN SELECT RAISE(ABORT, 'allocation failed'); END;");
  assert.throws(() => f.movable(f.cards[0].id, 'needs_printed'), /allocation failed/);
  assert.deepEqual(f.row(f.cards[0].id), before);
  assert.equal(f.store.getPrintBuildReservation({ shop, id: f.cards[0].id }).approved, true);
});

test('an older approved project cannot reclaim redo work now owned by a newer project', t => {
  const f = fixture(t); f.approve();
  f.movable(f.cards[0].id, 'needs_printed');
  const old = f.store.getPreformProject({ shop, id: f.project.id });
  const newerManifest = { ...clone(old.manifest), buildId: 'newer-redo', buildDir: '/saved/newer-redo',
    preformFormFilePath: '/saved/newer-redo/all-scenes.form', sourceQueueItems: [f.cards[0]],
    preformBuilds: [old.manifest.preformBuilds[0]] };
  const newer = f.store.savePreformProjectRecord({ shop, id: 'newer-redo', manifest: newerManifest });
  assert.equal(f.store.reconcileApprovedPreformCards(), 0, 'catch-up respects a newer pending layout');
  const historical = clone(old.manifest); historical.preformFormFilePath = `/saved/${old.id}/revision-2.form`;
  const saved = f.store.savePreformProjectRecord({ shop, id: old.id, expectedRevision: old.revision, manifest: historical });
  f.store.approvePreformProject({ shop, id: saved.id, expectedRevision: saved.revision, userId: 'Operator' });
  assert.deepEqual(f.store.getPrintBuildReservation({ shop, id: f.cards[0].id }), { projectId: newer.id });
  assert.throws(() => f.movable(f.cards[0].id, 'in_build'), /saved in build/i,
    'the newer layout still needs its own operator approval');
  assert.equal(f.row(f.cards[0].id).stageKey, 'needs_printed');
});

test('only approved allocations render draggable cards while quantity and delete stay protected', () => {
  const context = vm.createContext({ console, URL, URLSearchParams, Map, Set,
    document: { body: { dataset: { printQueueKey: 'sls' } }, addEventListener() {},
      getElementById() { return null; }, querySelectorAll() { return []; } },
    window: { location: { origin: 'http://queue.fixture', search: '' }, localStorage: { getItem() { return null; } } },
  });
  vm.runInContext(fs.readFileSync(path.join(backend, '../frontend/public/js/print-queue.js'), 'utf8'), context);
  const render = savedBuild => vm.runInContext(`renderQueueCard(${JSON.stringify({ id: 1, sourceType: 'catalog',
    sku: 'A', title: 'Part A', quantity: 2, stageKey: 'needs_printed', childItems: [], savedBuild })})`, context);
  const approved = render({ projectId: 'one', approved: true });
  const held = render({ projectId: 'one' });
  assert.match(approved, /<article[\s\S]*?draggable="true"/);
  assert.match(approved, /Builds approved — move through the queue/);
  assert.doesNotMatch(approved, /data-print-quantity-input-id|data-print-delete-id/);
  assert.match(held, /<article[\s\S]*?draggable="false"/);
  assert.match(held, /Saved in a build — review or top up/);
  assert.match(render(null), /data-print-quantity-input-id/);
});
