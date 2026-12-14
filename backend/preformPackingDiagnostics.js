const MAX_COLLISION_PAIRS = 12;
const path = require('node:path');
const stages = new Set(['cage-membership', 'cage-settings', 'cage-bounds',
  'cage-physical-clearance', 'cage-exterior-spacing', 'cage-internal-spacing']);
const kinds = new Set(['root-child', 'internal', 'external']);

function safePackingLabel(value) {
  if (typeof value !== 'string') return null;
  const text = value.replace(/[\x00-\x1f\x7f]/g, ' ').replace(/\s+/g, ' ').trim();
  // Instance names may contain quantities such as "PART 1/20". Do not pass
  // filesystem paths, URLs or credential-like strings through as model names.
  const withoutFractions = text.replace(/\d+\/\d+/g, '');
  if (!text || /[\\/]|\b(?:https?|file|preform-worker):|\bBearer\s|-----BEGIN|^[A-Za-z]:/i.test(withoutFractions)) return null;
  return text.slice(0, 120);
}

function normalizePreformPackingDiagnostics(value, { redact = text => text } = {}) {
  if (!value || value.valid !== false || value.version !== 2 || !stages.has(value.stage)) return undefined;
  const result = { valid: false, version: 2, stage: value.stage };
  for (const key of ['cageCount', 'modelCount', 'collisionPairCount']) {
    if (Number.isSafeInteger(value[key]) && value[key] >= 0 && value[key] <= 1000000) result[key] = value[key];
  }
  if (Number.isFinite(value.requiredSpacingMm) && value.requiredSpacingMm >= 0 && value.requiredSpacingMm <= 1000) {
    result.requiredSpacingMm = value.requiredSpacingMm;
  }
  if (Array.isArray(value.collisionPairs)) {
    const pairs = [];
    for (const pair of value.collisionPairs.slice(0, MAX_COLLISION_PAIRS)) {
      if (!pair || !kinds.has(pair.kind) || !Array.isArray(pair.models) || pair.models.length !== 2) continue;
      const models = pair.models.map(model => {
        if (!model || !['cage', 'part'].includes(model.type) || typeof model.id !== 'string') return null;
        const id = redact(model.id);
        if (!/^[A-Za-z0-9][A-Za-z0-9._:-]{0,79}$/.test(id)) return null;
        const name = safePackingLabel(typeof model.name === 'string' ? redact(model.name) : undefined);
        return { id, type: model.type, name: name || (model.type === 'cage' ? 'Cage' : 'Part') };
      });
      if (models.some(model => !model) || models[0].id === models[1].id) continue;
      pairs.push({ kind: pair.kind, models });
    }
    result.collisionPairs = pairs;
    result.collisionPairsTruncated = value.collisionPairsTruncated === true
      || value.collisionPairs.length > pairs.length || (result.collisionPairCount || 0) > pairs.length;
  }
  return result;
}

function normalizePreformBuildDiagnostics(value, { allowLocal = false } = {}) {
  const file = value?.formFilePath;
  if (typeof file !== 'string' || !file || file.length > 8192 || /[\x00-\x1f\x7f]/.test(file)
    || !/\.form$/i.test(file)) return undefined;
  const remote = /^preform-worker:\/\/[a-f0-9]{64}\/.+\.form$/i.test(file);
  if (!remote && !(allowLocal && path.isAbsolute(file))) return undefined;
  const filename = typeof value.filename === 'string'
    && /^WARNING-REVIEW-ONLY-[A-Za-z0-9._-]{1,180}\.form$/.test(value.filename)
    ? value.filename : 'WARNING-REVIEW-ONLY-failed-build.form';
  return { formFilePath: file, filename };
}

function preformErrorDiagnostics(error, { includeArtifact = false } = {}) {
  const packingValidation = normalizePreformPackingDiagnostics(error?.packingValidation);
  const buildDiagnostics = includeArtifact && error?.code === 'PREFORM_PACKING_INVALID'
    ? normalizePreformBuildDiagnostics(error.buildDiagnostics, { allowLocal: true }) : undefined;
  return { ...(packingValidation ? { packingValidation } : {}), ...(buildDiagnostics ? { buildDiagnostics } : {}) };
}

module.exports = { MAX_COLLISION_PAIRS, safePackingLabel, normalizePreformPackingDiagnostics,
  normalizePreformBuildDiagnostics, preformErrorDiagnostics };
