const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const FILE_FIELDS = new Set([
  'localPath', 'buildDir', 'preformFormFilePath', 'exportFilePath',
  'formFilePath', 'manifestPath', 'previewFile', 'filePath',
]);
const JOB_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
function workerError(message, status = 400, code) {
  const error = new Error(message); error.status = status;
  if (code) error.code = code;
  return error;
}
function normalizeShop(value) {
  if (typeof value !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,254}$/.test(value.trim())) {
    throw workerError('A valid shop is required.');
  }
  return value.trim();
}
function normalizeJobId(value) {
  if (typeof value !== 'string' || !JOB_ID.test(value)) throw workerError('A valid job UUID is required.');
  return value.toLowerCase();
}
const tenantHash = (shop) => crypto.createHash('sha256').update(normalizeShop(shop)).digest('hex');
function stableJson(value) {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`;
  if (value && typeof value === 'object') return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${stableJson(value[key])}`).join(',')}}`;
  return JSON.stringify(value);
}
const payloadDigest = (value) => crypto.createHash('sha256').update(stableJson(value)).digest('hex');

function createPreformWorkerStorage(dataDir) {
  if (!dataDir || typeof dataDir !== 'string' || !path.isAbsolute(dataDir)) throw workerError('Worker dataDir must be an absolute persistent directory.', 500);
  fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const root = fs.realpathSync(dataDir);
  const jobsDir = path.join(root, 'jobs');
  const tenantsDir = path.join(root, 'tenants');
  for (const folder of [jobsDir, tenantsDir]) {
    fs.mkdirSync(folder, { recursive: true, mode: 0o700 });
    if (fs.lstatSync(folder).isSymbolicLink()) throw workerError('Worker storage folders must not be symlinks.', 500);
  }
  function tenantRoot(shop) {
    const tenant = path.join(tenantsDir, tenantHash(shop));
    const folder = path.join(tenant, 'builds');
    for (const entry of [tenant, folder]) {
      fs.mkdirSync(entry, { recursive: true, mode: 0o700 });
      if (fs.lstatSync(entry).isSymbolicLink()) throw workerError('Tenant storage must not be a symlink.', 403);
    }
    return folder;
  }
  function containedPath(shop, relative, { mustExist = true, regularFile = false } = {}) {
    const directory = tenantRoot(shop);
    const segments = relative.split('/');
    if (!relative || segments.some((segment) => !segment || segment === '.' || segment === '..' || /[\\/\x00-\x1f\x7f]/.test(segment))) {
      throw workerError('Invalid worker artifact path.', 400);
    }
    const target = path.resolve(directory, ...segments);
    if (!target.startsWith(`${directory}${path.sep}`)) throw workerError('Artifact is outside this tenant.', 403);
    let cursor = directory;
    for (const segment of segments) {
      cursor = path.join(cursor, segment);
      try {
        if (fs.lstatSync(cursor).isSymbolicLink()) throw workerError('Worker artifacts must not contain symlinks.', 403);
      } catch (error) {
        if (error.code === 'ENOENT' && !mustExist) break;
        if (error.code === 'ENOENT') throw workerError('Worker artifact not found.', 404);
        throw error;
      }
    }
    if (mustExist) {
      const real = fs.realpathSync(target);
      if (!real.startsWith(`${directory}${path.sep}`)) throw workerError('Artifact is outside this tenant.', 403);
      if (regularFile && !fs.statSync(real).isFile()) throw workerError('Worker artifact is not a regular file.', 404);
    }
    return target;
  }
  function encodePath(shop, file) {
    const directory = tenantRoot(shop);
    const relative = path.relative(directory, path.resolve(file));
    if (!relative || relative.startsWith(`..${path.sep}`) || relative === '..' || path.isAbsolute(relative)) {
      throw workerError('Worker returned a file outside this tenant.', 502);
    }
    containedPath(shop, relative.split(path.sep).join('/'), { mustExist: false });
    return `preform-worker://${tenantHash(shop)}/${relative.split(path.sep).map(encodeURIComponent).join('/')}`;
  }
  function decodePath(shop, handle, options = {}) {
    if (typeof handle !== 'string' || handle.length > 8192) throw workerError('Invalid worker artifact handle.');
    const match = handle.match(/^preform-worker:\/\/([0-9a-f]{64})\/([^?#]+)$/);
    if (!match || match[1] !== tenantHash(shop)) throw workerError('Artifact does not belong to this tenant.', 403);
    let segments;
    try { segments = match[2].split('/').map(decodeURIComponent); }
    catch { throw workerError('Invalid worker artifact encoding.'); }
    if (segments.some((segment) => /[\\/\x00-\x1f\x7f]/.test(segment))) throw workerError('Invalid worker artifact path.');
    if (segments.map(encodeURIComponent).join('/') !== match[2]) throw workerError('Worker artifact handle is not canonical.');
    return containedPath(shop, segments.join('/'), options);
  }
  function rewritePaths(shop, value, direction, field = '', depth = 0) {
    if (depth > 60) throw workerError('Job data is nested too deeply.');
    if (FILE_FIELDS.has(field) && value != null && typeof value !== 'string') throw workerError('Invalid saved worker file path.');
    if (typeof value === 'string') {
      const fileField = FILE_FIELDS.has(field);
      if (direction === 'decode') {
        if (!value && fileField) return value;
        if (value.startsWith('preform-worker://')) return decodePath(shop, value);
        if (fileField) throw workerError('Saved worker paths must be tenant artifact handles. Regenerate local builds in remote mode.');
        return value;
      }
      if (fileField && value && !path.isAbsolute(value)) throw workerError('Worker returned an invalid file path.', 502);
      if (path.isAbsolute(value)) {
        const directory = tenantRoot(shop);
        if (value.startsWith(`${directory}${path.sep}`)) return encodePath(shop, value);
        if (fileField) throw workerError('Worker returned a file outside this tenant.', 502);
      }
      return value;
    }
    if (Array.isArray(value)) return value.map((entry) => rewritePaths(shop, entry, direction, field, depth + 1));
    if (value && typeof value === 'object') {
      const out = Object.create(null);
      for (const [key, entry] of Object.entries(value)) {
        if (['__proto__', 'constructor', 'prototype'].includes(key)) throw workerError('Invalid job property.');
        if (key === 'previews' && entry != null) {
          if (typeof entry !== 'object' || Array.isArray(entry)) throw workerError('Invalid worker previews.');
          out[key] = Object.fromEntries(Object.entries(entry).map(([purpose, file]) => [purpose,
            rewritePaths(shop, file, direction, 'filePath', depth + 1)]));
        } else out[key] = rewritePaths(shop, entry, direction, key, depth + 1);
      }
      return out;
    }
    return value;
  }
  const jobPath = (id) => path.join(jobsDir, `${normalizeJobId(id)}.json`);
  function saveJob(job) {
    const target = jobPath(job.id);
    const temporary = `${target}.${crypto.randomUUID()}.tmp`;
    try {
      fs.writeFileSync(temporary, JSON.stringify(job), { mode: 0o600 });
      fs.renameSync(temporary, target);
    } finally { try { fs.unlinkSync(temporary); } catch {} }
  }
  function readJob(id) {
    try {
      const target = jobPath(id);
      if (fs.lstatSync(target).isSymbolicLink()) throw workerError('Invalid worker job file.', 500);
      return JSON.parse(fs.readFileSync(target, 'utf8'));
    } catch (error) { if (error.code === 'ENOENT') return null; throw error; }
  }
  function listJobs() {
    return fs.readdirSync(jobsDir).filter((name) => JOB_ID.test(name.replace(/\.json$/, '')) && name.endsWith('.json'))
      .map((name) => readJob(name.slice(0, -5))).filter(Boolean).sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));
  }
  return { root, tenantRoot, encodePath, decodePath, encodeResult: (shop, result) => rewritePaths(shop, result, 'encode'),
    decodePayload: (shop, payload) => rewritePaths(shop, payload, 'decode'), saveJob, readJob, listJobs };
}

module.exports = { createPreformWorkerStorage, workerError, normalizeShop, normalizeJobId, tenantHash, payloadDigest };
