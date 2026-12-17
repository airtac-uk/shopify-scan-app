'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { Transform } = require('node:stream');
const { pipeline } = require('node:stream/promises');
const { inspectFdmArchive, getFdmFilamentDefinitions, validateFdmPreparedArchive, FDM_FILAMENT_USAGE_VERSION } = require('./fdmSlicer');

// File inspection never connects to a printer or runs a slicer.
async function inspectFdmRecipeSource({ recipe, fileId, openFile, timeoutMs = 120000, tempRoot = os.tmpdir(), signal, requirePrepared = false }) {
  if (!/\.3mf$/i.test(recipe?.sourceFileName || '')) {
    throw Object.assign(new Error('Save an oriented or sliced 3MF file before setting up its filaments.'), { status: 422 });
  }
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 120000 || typeof openFile !== 'function') {
    throw Object.assign(new Error('Configure a bounded model-file inspection.'), { status: 422 });
  }
  const folder = fs.mkdtempSync(path.join(tempRoot, 'fdm-filament-inspection-'));
  fs.chmodSync(folder, 0o700);
  const controller = new AbortController(), timeoutError = () => Object.assign(new Error('Reading the model file timed out. Retry its filament inspection.'), { status: 422 });
  const abort = () => controller.abort();
  signal?.addEventListener('abort', abort, { once: true });
  if (signal?.aborted) controller.abort();
  let source, rejectAbort;
  const aborted = new Promise((_, reject) => { rejectAbort = () => reject(timeoutError()); controller.signal.addEventListener('abort', rejectAbort, { once: true }); });
  const timeout = setTimeout(() => controller.abort(), timeoutMs);
  try {
    if (controller.signal.aborted) throw timeoutError();
    source = await Promise.race([Promise.resolve().then(() => openFile({ fileId, signal: controller.signal })).then(value => {
      if (controller.signal.aborted) { value?.body?.destroy?.(); throw timeoutError(); }
      return value;
    }), aborted]);
    if (!Number.isSafeInteger(source?.size) || source.size < 1 || source.size > 100 * 1024 * 1024) {
      throw Object.assign(new Error('Choose a non-empty 3MF file no larger than 100 MB.'), { status: 422 });
    }
    const hash = crypto.createHash('sha256');
    let size = 0;
    const bounded = new Transform({ transform(chunk, encoding, done) {
      size += chunk.length;
      if (size > 100 * 1024 * 1024) return done(Object.assign(new Error('Choose a 3MF file no larger than 100 MB.'), { status: 422 }));
      hash.update(chunk); done(null, chunk);
    } });
    const file = path.join(folder, 'source.3mf');
    try { await pipeline(source.body, bounded, fs.createWriteStream(file, { mode: 0o600 }), { signal: controller.signal }); }
    catch (error) {
      if (controller.signal.aborted) throw timeoutError();
      throw error;
    } finally { clearTimeout(timeout); }
    if (!size || size !== source.size) throw Object.assign(new Error('The complete model file could not be read. Retry its filament inspection.'), { status: 422 });
    const archive = await inspectFdmArchive(file, { plateIndex: recipe.plateIndex });
    if (requirePrepared) validateFdmPreparedArchive(archive, recipe);
    const filamentDefinitions = getFdmFilamentDefinitions(archive);
    if (recipe.layoutMode === 'repeat_oriented') {
      if (recipe.plateIndex !== 1 || archive.hasGcode || archive.instanceCount !== 1) {
        throw Object.assign(new Error('Arranged copies need one oriented finished unit on plate 1 of an unsliced 3MF.'),
          { status: 422, code: 'FDM_LAYOUT_SOURCE_INVALID' });
      }
      if (filamentDefinitions.length !== 1) {
        throw Object.assign(new Error('Arranged copies need a single-filament source. Use a saved plate for multicolour layouts.'),
          { status: 422, code: 'FDM_LAYOUT_FILAMENT_UNSUPPORTED' });
      }
    }
    return { sourceSha256: hash.digest('hex'), hasGcode: archive.hasGcode, filamentUsageVersion: FDM_FILAMENT_USAGE_VERSION,
      filamentCount: filamentDefinitions.length, filamentDefinitions };
  } finally {
    clearTimeout(timeout); signal?.removeEventListener('abort', abort); controller.signal.removeEventListener('abort', rejectAbort); source?.body?.destroy?.();
    fs.rmSync(folder, { recursive: true, force: true });
  }
}

async function inspectFdmRecipeFile(options) {
  const { recipe, fileId, findPreparedFiles, timeoutMs = 120000 } = options;
  // An explicitly selected sliced plate always wins. Discovery happens before
  // source approval/reservation and is never repeated for an uploaded run.
  if (!findPreparedFiles || !recipe?.sku || recipe.compatibleModels?.length !== 1
    || /\.gcode\.3mf$/i.test(recipe.sourceFileName || '')) return inspectFdmRecipeSource(options);
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 120000) return inspectFdmRecipeSource(options);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs), deadline = Date.now() + timeoutMs;
  let rejectSearch;
  const aborted = new Promise((_, reject) => {
    rejectSearch = () => reject(Object.assign(new Error('Checking Drive for a sliced file timed out. Retry before preparing this plate.'),
      { status: 422, code: 'FDM_DRIVE_SEARCH_TIMEOUT' }));
    controller.signal.addEventListener('abort', rejectSearch, { once: true });
  });
  const remaining = () => {
    const value = deadline - Date.now();
    if (controller.signal.aborted || value < 1) throw Object.assign(new Error('Checking Drive for a sliced file timed out. Retry before preparing this plate.'),
      { status: 422, code: 'FDM_DRIVE_SEARCH_TIMEOUT' });
    return value;
  };
  try {
    const candidates = await Promise.race([findPreparedFiles({ fileId, sku: recipe.sku, quantityPerPlate: recipe.quantityPerPlate,
      model: recipe.compatibleModels[0], signal: controller.signal }), aborted]);
    remaining();
    if (!Array.isArray(candidates) || candidates.length > 12) throw Object.assign(new Error('The prepared-file search could not be completed. Choose a sliced file explicitly.'),
      { status: 422, code: 'FDM_DRIVE_SEARCH_INCOMPLETE' });
    const matches = [];
    for (const candidate of candidates) {
      if (candidate.id === fileId || candidate.quantityPerPlate !== recipe.quantityPerPlate) continue;
      try {
        const preparedFile = { sourceFileUrl: candidate.sourceFileUrl, sourceFileName: candidate.name,
          quantityPerPlate: recipe.quantityPerPlate, plateIndex: recipe.plateIndex };
        const inspection = await inspectFdmRecipeSource({ ...options, recipe: { ...recipe, ...preparedFile, layoutMode: 'saved_plate' },
          fileId: candidate.id, signal: controller.signal, timeoutMs: remaining(), requirePrepared: true });
        matches.push({ ...inspection, preparedFile });
      } catch (error) {
        // A name is only a candidate. Its actual printer/nozzle/material and
        // selected-plate G-code must match before it may replace the source.
        if (!['FDM_PROFILE_MISMATCH', 'FDM_PREPARED_FILE_REQUIRED', 'FDM_ARCHIVE_INVALID'].includes(error.code)) throw error;
      }
      if (matches.length > 1) throw Object.assign(new Error('More than one matching sliced file was found in Drive. Choose the intended file in this recipe before printing.'),
        { status: 409, code: 'FDM_PREPARED_FILE_AMBIGUOUS' });
    }
    // The same deadline also covers candidate downloads and inspection.
    // Attach a rejection handler while those separately bounded operations run.
    aborted.catch(() => {});
    return matches[0] || await inspectFdmRecipeSource({ ...options, timeoutMs: remaining(), signal: controller.signal });
  } finally { clearTimeout(timer); controller.signal.removeEventListener('abort', rejectSearch); }
}

module.exports = { inspectFdmRecipeFile };
