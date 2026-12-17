'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { Transform } = require('node:stream');
const { pipeline } = require('node:stream/promises');
const { inspectFdmArchive, getFdmFilamentDefinitions } = require('./fdmSlicer');

// File inspection never connects to a printer or runs a slicer.
async function inspectFdmRecipeFile({ recipe, fileId, openFile, timeoutMs = 120000, tempRoot = os.tmpdir() }) {
  if (!/\.3mf$/i.test(recipe?.sourceFileName || '')) {
    throw Object.assign(new Error('Save an oriented or sliced 3MF file before setting up its filaments.'), { status: 422 });
  }
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 120000 || typeof openFile !== 'function') {
    throw Object.assign(new Error('Configure a bounded model-file inspection.'), { status: 422 });
  }
  const folder = fs.mkdtempSync(path.join(tempRoot, 'fdm-filament-inspection-'));
  fs.chmodSync(folder, 0o700);
  const controller = new AbortController(), timeoutError = () => Object.assign(new Error('Reading the model file timed out. Retry its filament inspection.'), { status: 422 });
  let source, rejectAbort;
  const aborted = new Promise((_, reject) => { rejectAbort = () => reject(timeoutError()); controller.signal.addEventListener('abort', rejectAbort, { once: true }); });
  const timeout = setTimeout(() => controller.abort(), timeoutMs);
  try {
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
    return { sourceSha256: hash.digest('hex'), filamentCount: filamentDefinitions.length, filamentDefinitions };
  } finally {
    clearTimeout(timeout); controller.signal.removeEventListener('abort', rejectAbort); source?.body?.destroy?.();
    fs.rmSync(folder, { recursive: true, force: true });
  }
}

module.exports = { inspectFdmRecipeFile };
