const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { createRequire } = require('node:module');
const test = require('node:test');
const Database = require('better-sqlite3');
const { getPreformReviewStatus } = require('../preformReviewStatus');
const { isPreformBuildPackingVerified } = require('../preformPackingValidation');

const clone = value => JSON.parse(JSON.stringify(value));
const packed = () => ({ preformBuilds: [{ importedCount: 1, packingValidation: { valid: true } }], missingFiles: [], skippedCustomItems: [] });

test('missing, recovered, unoriented and unchecked layouts remain explicitly review-only', () => {
  assert.equal(getPreformReviewStatus(packed()).level, 'ok');
  for (const [manifest, options, code] of [
    [{ ...packed(), missingFiles: [{ sku: 'MISSING', quantity: 20 }] }, {}, 'MISSING_PARTS'],
    [packed(), { recovery: { readyCount: 1 } }, 'REGENERATION_REQUIRED'],
    [packed(), { recovery: { orientationRequiredCount: 1 } }, 'ORIENTATION_REQUIRED'],
    [packed(), { recovery: { entries: [{ status: 'error' }] } }, 'RECOVERY_CHECK_FAILED'],
    [{ preformBuilds: [{ importedCount: 20 }] }, {}, 'PACKING_UNVERIFIED'],
  ]) {
    const status = getPreformReviewStatus(manifest, options);
    assert.equal(status.level, 'warning');
    assert.equal(status.reviewOnly, true);
    assert.ok(status.issues.some(issue => issue.code === code));
  }
  const failed = getPreformReviewStatus({ manifest: packed(), reviewError: { code: 'PREFORM_PACKING_INVALID' } });
  assert.equal(failed.level, 'error');
  assert.match(failed.message, /do not print/i);
});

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
  const [card] = store.addPrintQueueItems({ shop: 'shop-a', items: [{ sku: 'A', title: 'Part A', typeRaw: 'SLS', quantity: 1 }] });
  const manifest = { ...packed(), buildId: 'build-a', sourceQueueItems: [card],
    preformFormFilePath: '/saved/checkpoint.form',
    preformBuilds: [{ buildId: 'scene-a', importedCount: 1, heightRatio: .95, massPackingDensity: .3,
      packingValidation: { valid: true }, parts: [{ sku: 'A', quantity: 1, queueItemIds: [card.id] }] }],
  };
  const project = store.savePreformProjectRecord({ shop: 'shop-a', id: 'build-a', manifest });
  const fail = (error, extra = {}) => store.recordPreformProjectFailure({ shop: 'shop-a', id: project.id,
    expectedRevision: project.revision, operation: 'repack', error, ...extra });
  return { db, store, card, project, fail };
}

test('a failed attempt persists its warning without replacing the artifact, revision, stages or reservations', t => {
  const f = fixture(t);
  const reservations = clone(f.store.getPrintBuildReservations({ shop: 'shop-a' }));
  const failed = f.fail({ code: 'PREFORM_PACKING_INVALID', message: 'private token and internal path' });
  assert.equal(failed.revision, 1);
  assert.deepEqual(failed.manifest, f.project.manifest);
  assert.equal(failed.manifest.preformFormFilePath, '/saved/checkpoint.form');
  assert.equal(f.store.getPrintQueueItem({ shop: 'shop-a', id: f.card.id }).stageKey, 'needs_printed');
  assert.deepEqual(clone(f.store.getPrintBuildReservations({ shop: 'shop-a' })), reservations);
  assert.equal(f.store.listPreformProjects({ shop: 'shop-a' })[0].reviewStatus.level, 'error');
  assert.doesNotMatch(JSON.stringify(failed.reviewError), /private token|internal path/);
});

test('a known invalid saved layout stays flagged through later orientation failures until a new checkpoint commits', t => {
  const f = fixture(t);
  f.fail({ code: 'PREFORM_PACKING_INVALID' });
  const orientation = f.fail({ code: 'PRINT_ORIENTATION_REQUIRED' });
  assert.equal(getPreformReviewStatus(orientation).level, 'error');
  assert.ok(getPreformReviewStatus(orientation).issues.some(issue => issue.code === 'ORIENTATION_REQUIRED'));
  const regenerated = { ...clone(f.project.manifest), preformFormFilePath: '/saved/regenerated-checkpoint.form' };
  const next = f.store.savePreformProjectRecord({ shop: 'shop-a', id: f.project.id,
    expectedRevision: f.project.revision, manifest: regenerated });
  assert.equal(next.reviewError, null);
  assert.equal(getPreformReviewStatus(next).level, 'ok');
});

test('stale and cross-shop failures cannot flag somebody else’s or a newer checkpoint', t => {
  const f = fixture(t);
  assert.equal(f.fail(new Error('stale'), { expectedRevision: 0 }), null);
  assert.equal(f.fail(new Error('wrong shop'), { shop: 'shop-b' }), null);
  assert.equal(f.store.getPreformProject({ shop: 'shop-a', id: f.project.id }).reviewError, null);
  f.fail({ code: 'PREFORM_PACKING_INVALID' });
  f.db.exec("CREATE TRIGGER fail_review_save BEFORE UPDATE OF manifestJson ON preform_projects BEGIN SELECT RAISE(ABORT, 'fixture rejected save'); END;");
  assert.throws(() => f.store.savePreformProjectRecord({ shop: 'shop-a', id: f.project.id,
    expectedRevision: 1, manifest: clone(f.project.manifest) }), /fixture rejected save/);
  assert.equal(f.store.getPreformProject({ shop: 'shop-a', id: f.project.id }).reviewError.code, 'PREFORM_PACKING_INVALID');
});

test('an older worker cannot clear proven invalid packing by returning an unchecked layout', t => {
  const f = fixture(t);
  f.fail({ code: 'PREFORM_PACKING_INVALID' });
  const manifest = clone(f.project.manifest);
  delete manifest.preformBuilds[0].packingValidation;
  const unchecked = f.store.savePreformProjectRecord({ shop: 'shop-a', id: f.project.id, expectedRevision: 1, manifest });
  assert.equal(getPreformReviewStatus(unchecked).level, 'error');
  assert.equal(unchecked.reviewError.layoutInvalid, true);
  const verified = clone(unchecked.manifest);
  verified.preformFormFilePath = '/saved/verified-checkpoint.form';
  verified.preformBuilds[0].packingValidation = { valid: true };
  const saved = f.store.savePreformProjectRecord({ shop: 'shop-a', id: f.project.id, expectedRevision: 2, manifest: verified });
  assert.equal(saved.reviewError, null);
  assert.equal(getPreformReviewStatus(saved).level, 'ok');
});

test('cage checkpoints need explicit versioned frame clearance while ordinary v1 builds remain verified', () => {
  assert.equal(isPreformBuildPackingVerified({ packingValidation: { valid: true, version: 1 } }), true);
  for (const cageEvidence of [
    { cages: [{ name: 'Small parts' }] }, { cageCount: 1 },
    { jobs: [{ requiresCage: true }] }, { jobs: [{ cageName: 'Small parts' }] },
    { parts: [{ requiresCage: true }] },
  ]) {
    for (const validation of [
      { valid: true, version: 1, checks: ['inside-build-volume'] },
      { valid: true, version: 2, checks: ['inside-build-volume'] },
      { valid: false, version: 2, checks: ['cage-frame-clearance'] },
    ]) {
      const build = { ...cageEvidence, packingValidation: validation };
      assert.equal(isPreformBuildPackingVerified(build), false);
      const review = getPreformReviewStatus({ preformBuilds: [build] });
      assert.equal(review.reviewOnly, true);
      assert.ok(review.issues.some(issue => issue.code === 'PACKING_UNVERIFIED'));
      assert.match(review.message, /[Cc]age frame clearance|Packing validation failed/);
    }
    assert.equal(isPreformBuildPackingVerified({ ...cageEvidence,
      packingValidation: { valid: true, version: 2, checks: ['cage-frame-clearance'] } }), true);
  }
});

test('older cage validation cannot clear an invalid checkpoint or present cached project summaries as verified', t => {
  const f = fixture(t);
  f.fail({ code: 'PREFORM_PACKING_INVALID' });
  const olderCageResult = clone(f.project.manifest);
  const build = olderCageResult.preformBuilds[0];
  build.cages = [{ name: 'A x1' }];
  build.packingValidation = { valid: true, version: 1, checks: ['inside-build-volume'] };
  const oldWorker = f.store.savePreformProjectRecord({ shop: 'shop-a', id: f.project.id,
    expectedRevision: 1, manifest: olderCageResult });
  assert.equal(oldWorker.reviewError.layoutInvalid, true);
  assert.equal(getPreformReviewStatus(oldWorker).level, 'error');
  assert.ok(f.store.listPreformProjects({ shop: 'shop-a' })[0].reviewStatus.issues
    .some(issue => issue.code === 'PACKING_UNVERIFIED'));
  const incomplete = clone(oldWorker.manifest);
  incomplete.preformBuilds[0].packingValidation = { valid: true, version: 2, checks: ['inside-build-volume'] };
  const unchecked = f.store.savePreformProjectRecord({ shop: 'shop-a', id: f.project.id,
    expectedRevision: 2, manifest: incomplete });
  assert.equal(unchecked.reviewError.layoutInvalid, true);
  const checked = clone(unchecked.manifest);
  checked.preformFormFilePath = '/saved/verified-cage-checkpoint.form';
  checked.preformBuilds[0].packingValidation = { valid: true, version: 2, checks: ['inside-build-volume', 'cage-frame-clearance'] };
  const saved = f.store.savePreformProjectRecord({ shop: 'shop-a', id: f.project.id,
    expectedRevision: 3, manifest: checked });
  assert.equal(saved.reviewError, null);
  assert.equal(getPreformReviewStatus(saved).level, 'ok');
});

test('an unchanged artifact cannot clear a known-invalid flag even if old metadata already claims cage clearance', t => {
  const f = fixture(t);
  f.fail({ code: 'PREFORM_PACKING_INVALID' });
  const unchanged = clone(f.project.manifest);
  unchanged.preformBuilds[0].cages = [{ name: 'A x1' }];
  unchanged.preformBuilds[0].packingValidation = { valid: true, version: 2, checks: ['cage-frame-clearance'] };
  const noGeometryChange = f.store.savePreformProjectRecord({ shop: 'shop-a', id: f.project.id,
    expectedRevision: 1, manifest: unchanged });
  assert.equal(noGeometryChange.reviewError.layoutInvalid, true);
  assert.equal(getPreformReviewStatus(noGeometryChange).level, 'error');
  const regenerated = { ...clone(noGeometryChange.manifest), preformFormFilePath: '/saved/actually-regenerated.form' };
  const fresh = f.store.savePreformProjectRecord({ shop: 'shop-a', id: f.project.id,
    expectedRevision: 2, manifest: regenerated });
  assert.equal(fresh.reviewError, null);
  assert.equal(getPreformReviewStatus(fresh).level, 'ok');
});

test('unchecked cage release cannot advance queued parts until an updated worker verifies frame clearance', t => {
  const f = fixture(t);
  const manifest = clone(f.project.manifest);
  manifest.preformBuilds[0].cages = [{ name: 'A x1' }];
  manifest.preformBuilds[0].releasedAt = '2026-12-14T15:00:00.000Z';
  manifest.preformBuilds[0].packingValidation = { valid: true, version: 1 };
  assert.throws(() => f.store.savePreformProjectRecord({ shop: 'shop-a', id: f.project.id,
    expectedRevision: 1, manifest }), { code: 'PREFORM_CAGE_CLEARANCE_UNVERIFIED', status: 409 });
  assert.equal(f.store.getPreformProject({ shop: 'shop-a', id: f.project.id }).revision, 1);
  assert.equal(f.store.getPrintQueueItem({ shop: 'shop-a', id: f.card.id }).stageKey, 'needs_printed');
  assert.equal(f.store.getPrintBuildReservations({ shop: 'shop-a' })[f.card.id].projectId, f.project.id);
  manifest.preformBuilds[0].packingValidation = { valid: true, version: 2, checks: ['cage-frame-clearance'] };
  const released = f.store.savePreformProjectRecord({ shop: 'shop-a', id: f.project.id,
    expectedRevision: 1, manifest });
  assert.equal(released.revision, 2);
  assert.equal(f.store.getPrintQueueItem({ shop: 'shop-a', id: f.card.id }).stageKey, 'in_build');
  assert.deepEqual(clone(f.store.getPrintBuildReservations({ shop: 'shop-a' })), {});
});

test('historical cage releases remain warned, but changed release times or replacement scenes need new verification', t => {
  const f = fixture(t);
  const historical = clone(f.project.manifest);
  historical.preformBuilds[0].cages = [{ name: 'A x1' }];
  historical.preformBuilds[0].releasedAt = '2026-12-13T15:00:00.000Z';
  historical.preformBuilds[0].packingValidation = { valid: true, version: 1 };
  // Existing records can predate frame-clearance validation. Keep their old
  // approval history intact without approving any newly changed cage layout.
  f.db.prepare('UPDATE preform_projects SET manifestJson = ? WHERE shop = ? AND id = ?')
    .run(JSON.stringify(historical), 'shop-a', f.project.id);
  f.db.prepare("UPDATE print_queue_items SET stageKey = 'in_build' WHERE id = ?").run(f.card.id);
  f.db.prepare('DELETE FROM preform_project_items WHERE shop = ? AND projectId = ?').run('shop-a', f.project.id);
  const retained = f.store.savePreformProjectRecord({ shop: 'shop-a', id: f.project.id,
    expectedRevision: 1, manifest: clone(historical) });
  assert.equal(getPreformReviewStatus(retained).level, 'warning');
  assert.equal(retained.manifest.preformBuilds[0].releasedAt, historical.preformBuilds[0].releasedAt);
  for (const edit of [
    { buildId: 'replacement-scene' }, { releasedAt: '2026-12-14T15:00:00.000Z' },
  ]) {
    const changed = clone(retained.manifest);
    Object.assign(changed.preformBuilds[0], edit);
    assert.throws(() => f.store.savePreformProjectRecord({ shop: 'shop-a', id: f.project.id,
      expectedRevision: retained.revision, manifest: changed }), { code: 'PREFORM_CAGE_CLEARANCE_UNVERIFIED' });
  }
  assert.equal(f.store.getPreformProject({ shop: 'shop-a', id: f.project.id }).revision, retained.revision);
});
