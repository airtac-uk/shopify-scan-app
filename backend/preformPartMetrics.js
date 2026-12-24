const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const VERSION = 1;
const axes = ['x', 'y', 'z'];
const positive = value => typeof value === 'number' && Number.isFinite(value) && value > 0;
const digest = value => crypto.createHash('sha256').update(JSON.stringify(value)).digest('hex');

function readNativePartMetrics(scene, modelId) {
  if (!Array.isArray(scene?.models) || scene.models.length !== 1 || scene.models[0].id !== modelId
    || scene.models[0].visible === false || scene.models[0].group_id != null || scene.groups?.length) return null;
  const model = scene.models[0], box = model.bounding_box;
  const dimensionsMm = Object.fromEntries(axes.map(axis => [axis,
    Number(box?.max_corner?.[axis]) - Number(box?.min_corner?.[axis])]));
  const massKg = scene.material_usage?.total_sintered_powder_kg;
  const validBounds = axes.every(axis => Number.isFinite(box?.min_corner?.[axis])
    && Number.isFinite(box?.max_corner?.[axis]) && positive(dimensionsMm[axis]));
  return { version: VERSION, massKg: positive(massKg) ? massKg : null,
    dimensionsMm: validBounds ? dimensionsMm : null,
    confidence: positive(massKg) && validBounds ? 'native' : 'unknown' };
}

function estimatePlanningCost(metrics, { requiresCage = false, modelSpacingMm = 4 } = {}) {
  const dimensions = metrics?.dimensionsMm;
  const spacing = requiresCage ? 1.5 : modelSpacingMm;
  const envelopeMl = dimensions && axes.every(axis => positive(dimensions[axis]))
    ? axes.reduce((value, axis) => value * (dimensions[axis] + spacing), 1) / 1000 : null;
  return { massKg: positive(metrics?.massKg) ? metrics.massKg : null, envelopeMl,
    dimensionsMm: dimensions || null, confidence: metrics?.confidence || 'unknown' };
}

function createPreformPartMetricsCache({ directory, profile, nativeVersion }) {
  const profileKey = digest([VERSION, nativeVersion || 'uncached', profile, 'native-repair']);
  const reusable = typeof nativeVersion === 'string' && nativeVersion.length > 0;
  const values = new Map();
  function key(job) {
    const stat = fs.statSync(job.localPath);
    const format = path.extname(job.localPath).toLowerCase();
    const source = job.driveFileId && (job.file?.modifiedTime || job.driveModifiedTime)
      ? [job.driveFileId, job.file?.modifiedTime || job.driveModifiedTime, job.file?.size || job.driveFileSize || stat.size]
      : [path.resolve(job.localPath), stat.size, stat.mtimeMs];
    return digest([profileKey, source, format, format === '.form' ? job.sku || job.title : job.orientation,
      format === '.form' ? 'native-form-with-cages' : 'native-detected-units-and-scale']);
  }
  function filename(id) { return path.join(directory, `${id}.json`); }
  function valid(value) {
    return value?.version === VERSION && value.confidence === 'native' && positive(value.massKg)
      && value.dimensionsMm && axes.every(axis => positive(value.dimensionsMm[axis]));
  }
  function read(job) {
    const id = key(job);
    if (values.has(id)) return values.get(id);
    if (reusable) try {
      const file = filename(id);
      if (fs.lstatSync(file).isFile() && !fs.lstatSync(file).isSymbolicLink()) {
        const value = JSON.parse(fs.readFileSync(file, 'utf8'));
        if (valid(value)) { values.set(id, value); return value; }
      }
    } catch (_) { /* Missing or obsolete estimates are measured again. */ }
    return null;
  }
  function write(job, value) {
    const id = key(job);
    values.set(id, value);
    if (!reusable || !valid(value)) return;
    try {
      fs.mkdirSync(directory, { recursive: true });
      const temporary = path.join(directory, `${id}-${crypto.randomUUID()}.tmp`);
      fs.writeFileSync(temporary, JSON.stringify(value), { mode: 0o600 });
      fs.renameSync(temporary, filename(id));
    } catch (_) { /* A cache write cannot invalidate a measured print job. */ }
  }
  const calibrationFile = path.join(directory, `profile-${profileKey}.json`);
  let samples = [];
  if (reusable) try {
    const value = JSON.parse(fs.readFileSync(calibrationFile, 'utf8'));
    if (value?.version === VERSION && Array.isArray(value.samples)) samples = value.samples.filter(positive).slice(-8);
  } catch (_) { /* A new profile starts with a conservative estimate. */ }
  function targetMassKg() {
    if (!samples.length) return 1.2;
    const sorted = [...samples].sort((a, b) => a - b);
    return sorted[Math.floor(sorted.length / 2)];
  }
  function learn(build) {
    if (build?.packingValidation?.valid !== true || !(build.heightRatio >= .9)
      || !(build.massPackingDensity >= .2 && build.massPackingDensity <= 1) || !positive(build.sinteredMassKg)) return;
    const jobs = Array.isArray(build.jobs) ? build.jobs : [];
    const allKnown = jobs.length > 0 && jobs.every(job => positive(job.planningEstimate?.massKg));
    if (build.cageCount > 0 && !allKnown) return;
    const usefulMass = allKnown ? jobs.reduce((sum, job) => sum + job.planningEstimate.massKg, 0) : build.sinteredMassKg;
    const frameMass = Math.max(0, build.sinteredMassKg - usefulMass);
    const powderMass = positive(build.totalPowderKg) ? build.totalPowderKg : build.sinteredMassKg / build.massPackingDensity;
    const target = powderMass * .3 - frameMass;
    if (!positive(target)) return;
    // Bound one sample's influence; other materials and profiles have separate caches.
    samples.push(Math.max(targetMassKg() * .5, Math.min(targetMassKg() * 1.5, target)));
    samples = samples.slice(-8);
    if (reusable) try {
      fs.mkdirSync(directory, { recursive: true });
      const temporary = `${calibrationFile}-${crypto.randomUUID()}.tmp`;
      fs.writeFileSync(temporary, JSON.stringify({ version: VERSION, samples }), { mode: 0o600 });
      fs.renameSync(temporary, calibrationFile);
    } catch (_) { /* Native validation remains authoritative. */ }
  }
  return { key, read, write, targetMassKg, learn };
}

module.exports = { readNativePartMetrics, estimatePlanningCost, createPreformPartMetricsCache };
