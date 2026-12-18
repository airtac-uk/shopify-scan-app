const express = require('express');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { createPreformWorkerStorage, workerError, normalizeShop, normalizeJobId, payloadDigest } = require('./preformWorkerStorage');
const { normalizePreformProgress } = require('./preformProgress');
const { normalizePreformFileCheck } = require('./preformFilePreflight');

const UPDATE_OPERATIONS = new Set(['release', 'rebuild', 'repack', 'overstock', 'fill_queue', 'remove_overstock']);
// IDs become FORM filenames in the local service, so validate them before any
// scene is opened or output directory is created.
const BUILD_ID = /^sls-build-[A-Za-z0-9][A-Za-z0-9._-]{0,199}$/;
const validBuildId = (value) => typeof value === 'string' && value === value.trim() && BUILD_ID.test(value);
function validatePayload(operation, payload) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) throw workerError('A job payload is required.');
  let properties = 0;
  function inspect(value, depth = 0) {
    if (depth > 60 || ++properties > 250000) throw workerError('Job payload is too complex.');
    if (Array.isArray(value)) {
      if (value.length > 10000) throw workerError('A job array is too large.');
      value.forEach((entry) => inspect(entry, depth + 1));
    } else if (value && typeof value === 'object') {
      for (const [key, entry] of Object.entries(value)) {
        if (['__proto__', 'constructor', 'prototype', 'env', 'environment', 'credentials', 'authorization',
          'private_key', 'privateKey', 'client_email', 'clientEmail', 'access_token', 'refresh_token', 'workerToken'].includes(key)
          || /^(?:GOOGLE_|PREFORM_|PRINT_STL_DOWNLOAD_DIR$)/.test(key)) throw workerError('Credentials and environment settings are not accepted in worker jobs.');
        if (operation === 'update' && key === 'buildId' && !validBuildId(entry)) throw workerError('Invalid saved build identifier.');
        inspect(entry, depth + 1);
      }
    }
  }
  inspect(payload);
  if (operation === 'prepare') {
    if (!Array.isArray(payload.items) || !payload.items.length) throw workerError('Prepare jobs need queue items.');
  } else if (operation === 'update') {
    if (!payload.project || typeof payload.project !== 'object' || !payload.project.manifest
      || !validBuildId(payload.project.id) || payload.project.manifest.buildId !== payload.project.id
      || !Number.isSafeInteger(payload.project.revision) || payload.project.revision < 1
      || !UPDATE_OPERATIONS.has(payload.operation)) throw workerError('A saved project, revision and valid update operation are required.');
    if (payload.sceneKey != null && payload.sceneKey !== '' && !validBuildId(payload.sceneKey)) throw workerError('Invalid saved scene identifier.');
  } else if (operation === 'preview') {
    if (typeof payload.sku !== 'string' || !payload.sku.trim() || payload.sku.length > 2048) throw workerError('A preview SKU is required.');
  } else throw workerError('Unknown worker operation.');
  if (payload.settings != null && (typeof payload.settings !== 'object' || Array.isArray(payload.settings))) throw workerError('Invalid job settings.');
}
function publicJob(job) {
  const { id, shop, operation, status, createdAt, startedAt, completedAt, result, error, progress } = job;
  return { id, shop, operation, status, createdAt, startedAt, completedAt, result, error,
    ...(progress ? { progress: normalizePreformProgress(progress) } : {}) };
}
function structuredError(error, { storage, shop } = {}) {
  const status = Number(error.status);
  const preflight = normalizePreformFileCheck(error.preflight);
  const packingValidation = require('./preformPackingDiagnostics').normalizePreformPackingDiagnostics(error.packingValidation);
  let buildDiagnostics;
  if (error.code === 'PREFORM_PACKING_INVALID' && storage && shop) {
    const source = require('./preformPackingDiagnostics').normalizePreformBuildDiagnostics(error.buildDiagnostics, { allowLocal: true });
    if (source) {
      try {
        buildDiagnostics = storage.encodeResult(shop, source);
        storage.decodePath(shop, buildDiagnostics.formFilePath, { mustExist: true, regularFile: true });
      } catch (_) { buildDiagnostics = undefined; }
    }
  }
  return { message: String(error.message || 'PreForm worker operation failed.'), status: status >= 400 && status <= 599 ? status : 500,
    ...(error.code ? { code: String(error.code) } : {}),
    ...(packingValidation ? { packingValidation } : {}),
    ...(buildDiagnostics ? { buildDiagnostics } : {}),
    ...(preflight ? { preflight } : {}),
    ...(Array.isArray(error.orientationRequired) ? { orientationRequired: error.orientationRequired } : {}) };
}
function redactWorkerData(value, token) {
  const secrets = [token, token?.trim()];
  for (const [key, secret] of Object.entries(process.env)) {
    if (secret && /TOKEN|SECRET|PASSWORD|PRIVATE_KEY|API_KEY|CREDENTIAL|SERVICE_ACCOUNT_JSON/i.test(key)) {
      secrets.push(secret);
      if (/SERVICE_ACCOUNT_JSON/i.test(key)) {
        try {
          const account = JSON.parse(secret);
          if (account.private_key) secrets.push(account.private_key, JSON.stringify(account.private_key).slice(1, -1));
        } catch {}
      }
    }
  }
  const redact = (input) => {
    if (typeof input === 'string') {
      let output = input;
      for (const secret of secrets.filter((entry) => entry && entry.length >= 8)) output = output.split(secret).join('[redacted]');
      return output.replace(/([?&](?:key|api_key|access_token|refresh_token|token|secret)=)[^&\s"'<>]+/gi, '$1[redacted]')
        .replace(/\bBearer\s+[A-Za-z0-9._~+\/-]+/gi, 'Bearer [redacted]');
    }
    if (Array.isArray(input)) return input.map(redact);
    if (input && typeof input === 'object') return Object.fromEntries(Object.entries(input).map(([key, entry]) => [key, redact(entry)]));
    return input;
  };
  return redact(value);
}

function createPreformWorker({ dataDir = process.env.PREFORM_WORKER_DATA_DIR || '/var/data/preform-worker',
  token = process.env.PREFORM_WORKER_TOKEN, service, healthCheck, jsonLimit = '10mb' } = {}) {
  if (typeof token !== 'string' || token.trim().length < 32) throw workerError('PREFORM_WORKER_TOKEN must contain at least 32 characters.', 500);
  const expectedToken = crypto.createHash('sha256').update(token.trim()).digest();
  const storage = createPreformWorkerStorage(dataDir);
  let localService = service;
  const getService = () => localService || (localService = require('./preformBuildService'));
  const app = express();
  app.disable('x-powered-by');
  const queued = [];
  let running = false;
  let stopped = false;
  let storageFailed = false;
  const idle = new Set();
  const settleIdle = () => { if (!running && (!queued.length || stopped)) { for (const resolve of idle) resolve(); idle.clear(); } };
  function notifyWork() { setImmediate(() => { drain().catch(() => { storageFailed = true; stopped = true; settleIdle(); }); }); }
  async function execute(job) {
    const keys = ['PRINT_STL_DOWNLOAD_DIR', 'PREFORM_OUTPUT_DIR', 'PREFORM_MODE', 'PREFORM_EXECUTION_MODE'];
    const previous = new Map(keys.map((key) => [key, process.env[key]]));
    process.env.PRINT_STL_DOWNLOAD_DIR = storage.tenantRoot(job.shop);
    delete process.env.PREFORM_OUTPUT_DIR;
    process.env.PREFORM_MODE = 'local';
    process.env.PREFORM_EXECUTION_MODE = 'local';
    try {
      validatePayload(job.operation, job.payload);
      const local = getService();
      const payload = job.operation === 'update' ? storage.decodePayload(job.shop, job.payload) : job.payload;
      const onProgress = value => {
        const progress = normalizePreformProgress(value);
        if (!progress) return;
        const previous = job.progress;
        if (previous && previous.stage === progress.stage && previous.completed === progress.completed
          && previous.total === progress.total && previous.unit === progress.unit) return;
        job.progress = progress;
        storage.saveJob(job);
      };
      let result;
      if (job.operation === 'prepare') {
        const originalItems = JSON.parse(JSON.stringify(payload.items));
        result = await local.preparePreformBuildFromQueueItems(payload.items, payload.settings || {}, { onProgress });
        // A later retry may have newer queue cards. The saved result must keep
        // the source cards that were actually used for this build.
        if (result?.manifest) result.manifest.sourceQueueItems = originalItems;
      }
      else if (job.operation === 'update') result = await local.updateSavedPreformProject({ ...payload, onProgress });
      else {
        const preview = await local.openDriveModelFileStreamForSku(payload.sku, payload.settings || {}, { preview: true });
        if (!preview?.previewFile || !/\.form$/i.test(preview.file?.name || '')) {
          throw workerError('A native FORM preview could not be generated for this SKU.', 422);
        }
        result = { file: preview.file, previewFile: preview.previewFile };
      }
      const encoded = storage.encodeResult(job.shop, result);
      if (encoded.manifest) encoded.manifest.execution = { mode: 'remote', protocol: 1 };
      return redactWorkerData(encoded, token);
    } finally {
      for (const [key, value] of previous) {
        if (value === undefined) delete process.env[key]; else process.env[key] = value;
      }
    }
  }
  async function drain() {
    if (running || stopped) return;
    running = true;
    try {
      while (queued.length && !stopped) {
        const job = queued.shift();
        job.status = 'running'; job.startedAt = new Date().toISOString();
        job.progress = normalizePreformProgress({ stage: 'starting' });
        storage.saveJob(job);
        try { job.result = await execute(job); job.status = 'succeeded'; }
        catch (error) { job.error = redactWorkerData(structuredError(error, { storage, shop: job.shop }), token); job.status = 'failed'; }
        job.completedAt = new Date().toISOString();
        storage.saveJob(job);
      }
    } finally { running = false; settleIdle(); }
  }
  for (const job of storage.listJobs()) {
    if (job.status === 'running') {
      job.status = 'failed'; job.completedAt = new Date().toISOString();
      job.error = { message: 'This build was interrupted by a worker restart. Submit a new job to retry.', status: 409, code: 'PREFORM_WORKER_INTERRUPTED' };
      storage.saveJob(job);
    } else if (job.status === 'queued') queued.push(job);
  }
  if (queued.length) notifyWork();
  app.get('/healthz', async (_req, res) => {
    try {
      if (stopped || (healthCheck && !await healthCheck())) return res.status(503).json({ success: false, status: 'unavailable' });
      return res.json({ success: true, status: 'ok' });
    } catch { return res.status(503).json({ success: false, status: 'unavailable' }); }
  });
  app.use((req, res, next) => {
    const match = String(req.headers.authorization || '').match(/^Bearer (\S+)$/);
    const actual = crypto.createHash('sha256').update(match?.[1] || '').digest();
    if (!match || !crypto.timingSafeEqual(expectedToken, actual)) return res.status(401).json({ success: false, error: 'Unauthorized.' });
    res.setHeader('Cache-Control', 'private, no-store');
    return next();
  });
  app.get('/v1/capabilities', (_req, res) => res.json({ success: true,
    capabilities: { componentSelection: 2, customFileIsolation: 1, modelFileEligibility: 1 } }));
  app.use(express.json({ limit: jsonLimit, strict: true }));
  app.post('/v1/jobs', (req, res, next) => {
    try {
      if (stopped) throw workerError('The worker is shutting down.', 503);
      const id = normalizeJobId(req.body?.id);
      const shop = normalizeShop(req.body?.shop);
      const operation = req.body?.operation;
      const payload = req.body?.payload;
      validatePayload(operation, payload);
      const digest = payloadDigest({ shop, operation, payload });
      const existing = storage.readJob(id);
      if (existing) {
        if (existing.digest !== digest) throw workerError('This job ID already belongs to a different request.', 409);
        return res.json({ success: true, job: publicJob(existing) });
      }
      if (operation === 'update') storage.decodePayload(shop, payload);
      const job = { id, shop, operation, payload, digest, status: 'queued', createdAt: new Date().toISOString(),
        progress: normalizePreformProgress({ stage: 'queued' }) };
      storage.saveJob(job); queued.push(job); notifyWork();
      return res.status(202).json({ success: true, job: publicJob(job) });
    } catch (error) { return next(error); }
  });
  app.get('/v1/jobs/:id', (req, res, next) => {
    try {
      const shop = normalizeShop(req.query.shop);
      const job = storage.readJob(normalizeJobId(req.params.id));
      if (!job || job.shop !== shop) throw workerError('Worker job not found.', 404);
      if (storageFailed && ['queued', 'running'].includes(job.status)) throw workerError('Worker storage is unavailable. Retry after the service recovers.', 503);
      return res.json({ success: true, job: publicJob(job) });
    } catch (error) { return next(error); }
  });
  app.get('/v1/artifacts', (req, res, next) => {
    try {
      const shop = normalizeShop(req.query.shop);
      const file = storage.decodePath(shop, req.query.file, { regularFile: true });
      res.type(path.extname(file) === '.stl' ? 'model/stl' : path.extname(file) === '.json' ? 'application/json' : 'application/octet-stream');
      res.setHeader('Content-Disposition', `attachment; filename="${path.basename(file).replace(/[\r\n"]/g, '_')}"`);
      if (path.extname(file) === '.json') {
        const result = storage.encodeResult(shop, JSON.parse(fs.readFileSync(file, 'utf8')));
        return res.json(redactWorkerData(result, token));
      }
      res.setHeader('Content-Length', String(fs.statSync(file).size));
      const stream = fs.createReadStream(file);
      stream.on('error', (error) => { if (res.headersSent) res.destroy(error); else next(error); });
      return stream.pipe(res);
    } catch (error) { return next(error); }
  });
  app.use((_req, res) => res.status(404).json({ success: false, error: 'Worker endpoint not found.' }));
  app.use((error, _req, res, _next) => {
    if (res.headersSent) return res.end();
    const status = error.type === 'entity.too.large' ? 413 : error instanceof SyntaxError && error.status === 400 ? 400 : Number(error.status) || 500;
    return res.status(status).json({ success: false, error: status === 413 ? 'Worker job exceeds the request size limit.' : error.message || 'Worker request failed.' });
  });
  app.locals.preformWorker = {
    storage,
    whenIdle: () => !running && (!queued.length || stopped) ? Promise.resolve() : new Promise((resolve) => idle.add(resolve)),
    stop: () => { stopped = true; settleIdle(); },
  };
  return app;
}

if (require.main === module) {
  require('dotenv').config();
  const fetch = require('node-fetch');
  const preformUrl = String(process.env.PREFORM_SERVER_URL || 'http://127.0.0.1:3010').replace(/\/+$/, '');
  const app = createPreformWorker({ healthCheck: async () => {
    const response = await fetch(`${preformUrl}/v1/`, { timeout: 3000 });
    return response.ok;
  } });
  const port = Number(process.env.PORT || 10000);
  const server = app.listen(port, '0.0.0.0', () => console.log(`PreForm worker listening on ${port}`));
  for (const signal of ['SIGTERM', 'SIGINT']) process.once(signal, () => {
    app.locals.preformWorker.stop();
    Promise.all([new Promise((resolve) => server.close(resolve)), app.locals.preformWorker.whenIdle()]).then(() => process.exit(0));
    setTimeout(() => process.exit(0), 20000).unref();
  });
}

module.exports = { createPreformWorker };
