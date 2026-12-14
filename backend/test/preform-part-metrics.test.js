const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { readNativePartMetrics, estimatePlanningCost, createPreformPartMetricsCache } = require('../preformPartMetrics');

const metrics = { version: 1, massKg: .025, dimensionsMm: { x: 10, y: 20, z: 30 }, confidence: 'native' };
const scene = () => ({ models: [{ id: 'one', bounding_box: {
  min_corner: { x: -5, y: 0, z: 1 }, max_corner: { x: 5, y: 20, z: 31 },
} }], groups: [], material_usage: { total_sintered_powder_kg: .025, total_sintered_powder_ml: 50 } });
function fixture(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'preform-metrics-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const localPath = path.join(directory, 'part.stl'); fs.writeFileSync(localPath, 'native source');
  return { directory, job: { localPath, driveFileId: 'source', driveModifiedTime: 'v1', driveFileSize: '13',
    orientation: { x: 0, y: 90, z: 0 }, sku: 'ONE' } };
}
const create = (f, extra = {}) => createPreformPartMetricsCache({ directory: f.directory,
  profile: { machine_type: 'FUSE', material_code: 'NYLON' }, nativeVersion: '3.66/1', ...extra });

test('measures mass and oriented bounds only from a single ungrouped native model', () => {
  assert.deepEqual(readNativePartMetrics(scene(), 'one'), metrics);
  for (const change of [s => s.models.push(s.models[0]), s => s.models[0].visible = false,
    s => s.models[0].group_id = 'cage', s => s.groups.push({ id: 'cage' })]) {
    const s = scene(); change(s); assert.equal(readNativePartMetrics(s, 'one'), null);
  }
  assert.equal(readNativePartMetrics(scene(), 'other'), null);
});
test('does not substitute powder millilitres for mass or invent missing dimensions', () => {
  const s = scene(); delete s.material_usage.total_sintered_powder_kg;
  s.models[0].bounding_box.max_corner.z = Infinity;
  assert.deepEqual(readNativePartMetrics(s, 'one'), { version: 1, massKg: null, dimensionsMm: null, confidence: 'unknown' });
});
test('estimates padded envelopes using cage spacing while retaining native mass', () => {
  assert.equal(estimatePlanningCost(metrics).envelopeMl, 14 * 24 * 34 / 1000);
  assert.equal(estimatePlanningCost(metrics, { requiresCage: true }).envelopeMl, 11.5 * 21.5 * 31.5 / 1000);
  assert.equal(estimatePlanningCost(metrics).massKg, .025);
  assert.equal(estimatePlanningCost(null).envelopeMl, null);
});
test('persists native measurements and invalidates source revision, pose, profile and native version', t => {
  const f = fixture(t), cache = create(f); cache.write(f.job, metrics);
  assert.deepEqual(create(f).read(f.job), metrics);
  for (const job of [{ ...f.job, driveModifiedTime: 'v2' }, { ...f.job, driveFileSize: '14' },
    { ...f.job, orientation: { x: 90, y: 0, z: 0 } }]) assert.equal(create(f).read(job), null);
  assert.equal(create(f, { nativeVersion: 'other' }).read(f.job), null);
  assert.equal(create(f, { profile: { material_code: 'OTHER' } }).read(f.job), null);
});
test('FORM measurements use embedded pose and selected model identity', t => {
  const f = fixture(t); f.job.localPath = path.join(f.directory, 'part.form'); fs.writeFileSync(f.job.localPath, 'native form');
  const cache = create(f); cache.write(f.job, metrics);
  assert.deepEqual(create(f).read({ ...f.job, orientation: { x: 100 } }), metrics);
  assert.equal(create(f).read({ ...f.job, sku: 'OTHER' }), null);
});
test('unknown measurements and unidentified native versions never persist estimates', t => {
  const f = fixture(t), cache = create(f, { nativeVersion: null }); cache.write(f.job, metrics);
  assert.deepEqual(cache.read(f.job), metrics);
  assert.equal(create(f, { nativeVersion: null }).read(f.job), null);
  const unknown = { ...metrics, massKg: null, confidence: 'unknown' };
  create(f).write(f.job, unknown); assert.equal(create(f).read(f.job), null);
});
test('learns only verified full-height builds and keeps calibration profile specific', t => {
  const f = fixture(t), cache = create(f);
  const full = { packingValidation: { valid: true }, heightRatio: .95, massPackingDensity: .3, sinteredMassKg: 1.5 };
  for (const bad of [{ ...full, packingValidation: { valid: false } }, { ...full, heightRatio: .5 },
    { ...full, massPackingDensity: .1 }, { ...full, sinteredMassKg: null }]) cache.learn(bad);
  assert.equal(cache.targetMassKg(), 1.2);
  cache.learn(full); assert.equal(cache.targetMassKg(), 1.5);
  assert.equal(create(f).targetMassKg(), 1.5);
  assert.equal(create(f, { profile: { material_code: 'OTHER' } }).targetMassKg(), 1.2);
});
test('cached useful-mass calibration excludes cage frames and rejects unknown caged contents', t => {
  const f = fixture(t), cache = create(f);
  const build = { packingValidation: { valid: true }, heightRatio: .95, massPackingDensity: .3,
    sinteredMassKg: 1.5, totalPowderKg: 5, cageCount: 1 };
  cache.learn(build); assert.equal(cache.targetMassKg(), 1.2);
  cache.learn({ ...build, massPackingDensity: 1.5 }); assert.equal(cache.targetMassKg(), 1.2);
  cache.learn({ ...build, jobs: [{ planningEstimate: { massKg: 1.1 } }] });
  assert.ok(Math.abs(cache.targetMassKg() - 1.1) < 1e-10);
});
