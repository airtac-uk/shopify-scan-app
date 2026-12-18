const crypto = require('node:crypto');
const fetch = require('node-fetch');
const { normalizePreformProgress, notifyPreformProgress } = require('./preformProgress');
const { normalizePreformPackingDiagnostics, normalizePreformBuildDiagnostics } = require('./preformPackingDiagnostics');
const { normalizePreformFileCheck } = require('./preformFilePreflight');

const OPERATIONS = new Set(['prepare', 'update', 'preview']);
const JOB_STATUSES = new Set(['queued', 'running', 'succeeded', 'failed']);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const delay = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds));

function workerError(message, status = 502, code = 'PREFORM_WORKER_ERROR') {
  const error = new Error(message);
  error.status = status;
  error.code = code;
  Object.defineProperty(error, 'isWorkerClientError', { value: true });
  return error;
}

function positiveNumber(value, fallback) {
  const number = Number(value);
  return Number.isFinite(number) && number >= 1 ? Math.floor(number) : fallback;
}

function validateArtifactHandle({ shop, file }) {
  const tenant = crypto.createHash('sha256').update(String(shop || '').trim()).digest('hex');
  const match = typeof file === 'string' && file.match(/^preform-worker:\/\/([a-f0-9]{64})\/(.+)$/);
  if (!String(shop || '').trim() || !match || match[1] !== tenant) {
    throw workerError('This remote build file does not belong to the current shop.', 404, 'PREFORM_WORKER_ARTIFACT_INVALID');
  }
  try {
    const segments = match[2].split('/');
    for (const segment of segments) {
      const decoded = decodeURIComponent(segment);
      if (!decoded || decoded === '.' || decoded === '..' || /[\/\\\x00-\x1f\x7f]/.test(decoded)
          || encodeURIComponent(decoded) !== segment) throw new Error('Invalid path');
    }
  } catch (_) {
    throw workerError('The remote build file reference is invalid.', 404, 'PREFORM_WORKER_ARTIFACT_INVALID');
  }
  return file;
}

function createPreformWorkerClient({ fetchImpl = fetch, env = process.env, sleep = delay, now = Date.now,
  createJobId = crypto.randomUUID, requestTimeoutMs, jobTimeoutMs, pollIntervalMs, artifactTimeoutMs,
  maxRequestAttempts = 3, retryBaseMs = 250 } = {}) {
  function configuration() {
    const token = String(env.PREFORM_WORKER_TOKEN || '').trim();
    const baseUrl = String(env.PREFORM_WORKER_URL || '').trim().replace(/\/+$/, '');
    let parsed;
    try { parsed = new URL(baseUrl); } catch (_) { /* Report without exposing configured values. */ }
    if (!parsed || !['http:', 'https:'].includes(parsed.protocol) || !parsed.hostname
        || parsed.username || parsed.password || parsed.search || parsed.hash) {
      throw workerError('Configure PREFORM_WORKER_URL with an HTTP or HTTPS worker address.', 503, 'PREFORM_WORKER_CONFIG');
    }
    if (!/^\S{32,}$/.test(token)) {
      throw workerError('Configure PREFORM_WORKER_TOKEN with at least 32 non-whitespace characters.', 503, 'PREFORM_WORKER_CONFIG');
    }
    return {
      baseUrl, token,
      requestTimeoutMs: positiveNumber(requestTimeoutMs ?? env.PREFORM_WORKER_REQUEST_TIMEOUT_MS, 30000),
      jobTimeoutMs: positiveNumber(jobTimeoutMs ?? env.PREFORM_WORKER_JOB_TIMEOUT_MS, 2 * 60 * 60 * 1000),
      pollIntervalMs: positiveNumber(pollIntervalMs ?? env.PREFORM_WORKER_POLL_INTERVAL_MS, 1000),
      artifactTimeoutMs: positiveNumber(artifactTimeoutMs ?? env.PREFORM_WORKER_ARTIFACT_TIMEOUT_MS, 10 * 60 * 1000),
    };
  }

  function timeoutError() {
    return workerError('Timed out waiting for the PreForm worker. The build may still be running; check its status before starting another.',
      504, 'PREFORM_WORKER_TIMEOUT');
  }

  function redact(message, config) {
    return String(message || 'PreForm worker request failed.').split(config.token).join('[redacted]');
  }

  function responseError(data, response, config) {
    const details = data?.error;
    const message = typeof details === 'string' ? details : details?.message;
    const status = response.ok ? 502 : (Number(response.status) || 502);
    const error = workerError(redact(message || `PreForm worker request failed (${status}).`, config), status,
      details?.code || data?.code || 'PREFORM_WORKER_ERROR');
    error.retryable = status === 429 || status >= 500;
    error.responseStatus = Number(response.status);
    return error;
  }

  async function request(path, { method = 'GET', body, config, deadline, binary = false, allowJson = false }) {
    const attempts = Math.min(5, Math.max(1, Number(maxRequestAttempts) || 3));
    for (let attempt = 0; attempt < attempts; attempt += 1) {
      if (now() >= deadline) throw timeoutError();
      try {
        const response = await fetchImpl(`${config.baseUrl}${path}`, {
          method,
          headers: { Authorization: `Bearer ${config.token}`, Accept: binary ? 'application/octet-stream' : 'application/json',
            ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
          timeout: Math.max(1, Math.min(config.requestTimeoutMs, deadline - now())),
          redirect: 'error',
        });
        if (binary && response.ok) {
          const type = String(response.headers?.get('content-type') || '').split(';')[0].trim().toLowerCase();
          if (!response.body || !type || (type.includes('json') && !allowJson) || type.startsWith('text/')) {
            response.body?.destroy?.();
            throw workerError('The PreForm worker returned an invalid build file.', 502, 'PREFORM_WORKER_INVALID_RESPONSE');
          }
          return response;
        }
        let data;
        try { data = await response.json(); }
        catch (_) {
          const error = workerError('The PreForm worker returned an unreadable response.', 502, 'PREFORM_WORKER_INVALID_RESPONSE');
          error.retryable = response.status === 429 || response.status >= 500;
          error.responseStatus = Number(response.status);
          throw error;
        }
        if (!response.ok || data?.success !== true) throw responseError(data, response, config);
        return data;
      } catch (caught) {
        const error = caught?.isWorkerClientError ? caught
          : workerError('The PreForm worker could not be reached. Check its connection and retry.', 503, 'PREFORM_WORKER_UNAVAILABLE');
        if (error !== caught) error.retryable = true;
        if (!error.retryable || attempt + 1 >= attempts) throw error;
        const remaining = deadline - now();
        if (remaining <= 0) throw timeoutError();
        await sleep(Math.min(Math.max(1, Number(retryBaseMs) || 250) * (2 ** attempt), remaining));
      }
    }
    throw timeoutError();
  }

  return {
    async runJob({ shop, operation, payload, jobId, resumeExisting = false, onProgress } = {}) {
      const key = String(shop || '').trim();
      if (!key || !OPERATIONS.has(operation) || !payload || typeof payload !== 'object' || Array.isArray(payload)) {
        throw workerError('Select a valid shop, build operation and job payload.', 400, 'PREFORM_WORKER_JOB_INVALID');
      }
      let encoded;
      try { encoded = JSON.stringify(payload); }
      catch (_) { throw workerError('The remote build payload must contain only JSON-compatible values.', 400, 'PREFORM_WORKER_JOB_INVALID'); }
      if (!encoded || encoded === 'null') throw workerError('The remote build payload is invalid.', 400, 'PREFORM_WORKER_JOB_INVALID');
      const requestedId = jobId || createJobId();
      if (typeof requestedId !== 'string' || !UUID.test(requestedId)) throw workerError('The remote build job reference is invalid.', 400, 'PREFORM_WORKER_JOB_INVALID');
      const id = requestedId.toLowerCase();
      const config = configuration();
      const deadline = now() + config.jobTimeoutMs;
      const snapshot = JSON.parse(encoded);
      const hasComponentExclusions = [snapshot.items, snapshot.queueItems, snapshot.project?.manifest?.sourceQueueItems]
        .some(items => Array.isArray(items) && items.some(item => Array.isArray(item?.childItems)
          && item.childItems.some(child => child?.preformBuildExcluded === true)));
      const hasComponentQuantityReductions = [snapshot.items, snapshot.queueItems, snapshot.project?.manifest?.sourceQueueItems]
        .some(items => Array.isArray(items) && items.some(item => Array.isArray(item?.childItems)
          && item.childItems.some(child => child && Object.prototype.hasOwnProperty.call(child, 'preformBuildQuantity')
            && Number(child.preformBuildQuantity) !== Number(child.quantity))));
      // Saved scenes and update/overstock payloads can retain a custom source
      // even without an items array. Check the exact submitted JSON snapshot,
      // including its manifest, before any job can reach an older worker.
      const pending = [snapshot];
      let hasCustomFile = false;
      let hasModelFileExclusions = false;
      while (pending.length) {
        const value = pending.pop();
        if (!value || typeof value !== 'object') continue;
        if (String(value.sourceType || '').toLowerCase() === 'custom'
          || typeof value.customFileUrl === 'string' && value.customFileUrl.trim()
          || typeof value.customFileName === 'string' && value.customFileName.trim()) hasCustomFile = true;
        if (value.requiresModelFile === false || value.hideOwnPickRow === true
          || value.partFileRequirements && typeof value.partFileRequirements === 'object'
            && Object.values(value.partFileRequirements).some(required => required === false)) hasModelFileExclusions = true;
        for (const entry of Object.values(value)) if (entry && typeof entry === 'object') pending.push(entry);
      }
      async function requireWorkerCapabilities() {
        if (!hasComponentExclusions && !hasComponentQuantityReductions && !hasCustomFile && !hasModelFileExclusions) return;
        const requiredVersion = hasComponentQuantityReductions ? 2 : 1;
        const unsupported = (feature = hasCustomFile ? 'custom' : hasModelFileExclusions ? 'model' : 'component') => {
          const error = feature === 'custom'
            ? workerError('Update the PreForm worker before preparing uploaded custom files. The worker must keep each upload separate from catalogue parts. No build job was submitted.',
              409, 'PREFORM_CUSTOM_FILE_WORKER_UPDATE_REQUIRED')
            : feature === 'model'
              ? workerError('Update the PreForm worker before preparing builds with SHOW PICK model-file exclusions. No build job was submitted.',
                409, 'PREFORM_MODEL_FILE_WORKER_UPDATE_REQUIRED')
              : workerError('Update the PreForm worker before preparing builds with selected sub-SKU quantities. No build job was submitted.',
              409, 'PREFORM_COMPONENT_WORKER_UPDATE_REQUIRED');
          error.mayStillBeRunning = false;
          return error;
        };
        let data;
        try { data = await request('/v1/capabilities', { config, deadline }); }
        catch (error) {
          if (error.status === 404 || error.responseStatus === 404 || error.responseStatus === 200) throw unsupported();
          error.mayStillBeRunning = false;
          throw error;
        }
        if (hasCustomFile && (!Number.isSafeInteger(data?.capabilities?.customFileIsolation)
          || data.capabilities.customFileIsolation < 1)) throw unsupported('custom');
        if (hasModelFileExclusions && (!Number.isSafeInteger(data?.capabilities?.modelFileEligibility)
          || data.capabilities.modelFileEligibility < 1)) throw unsupported('model');
        if ((hasComponentExclusions || hasComponentQuantityReductions)
          && (!Number.isSafeInteger(data?.capabilities?.componentSelection)
            || data.capabilities.componentSelection < requiredVersion)) throw unsupported('component');
      }
      const statusPath = `/v1/jobs/${encodeURIComponent(id)}?${new URLSearchParams({ shop: key })}`;
      async function readStatus() {
        let reconnects = 0;
        while (true) {
          try { return await request(statusPath, { config, deadline }); }
          catch (error) {
            // A lost status response does not prove that an accepted job has
            // stopped. Reconnect to its UUID, without submitting another POST,
            // until the original job deadline or a definitive response.
            if (!error.retryable) throw error;
            const remaining = deadline - now();
            if (remaining <= 0) throw timeoutError();
            notifyPreformProgress(onProgress, { stage: 'reconnecting' });
            const pause = Math.min(10000, Math.max(1000, config.pollIntervalMs)
              * (2 ** Math.min(reconnects++, 4)));
            await sleep(Math.min(pause, remaining));
          }
        }
      }
      try {
        let data;
        if (resumeExisting) {
          try { data = await readStatus(); }
          catch (error) { if (error.status !== 404) throw error; }
        }
        if (!data) {
          await requireWorkerCapabilities();
          try {
            data = await request('/v1/jobs', { method: 'POST', body: { id, shop: key, operation, payload: snapshot }, config, deadline });
          } catch (error) {
            // Another app request can submit the original payload after our
            // status read returned 404. Recover that UUID instead of packing
            // the newer queue contents as an independent job.
            if (!resumeExisting || error.status !== 409) throw error;
            data = await readStatus();
          }
        }
        while (true) {
          const job = data?.job;
          if (!job || job.id !== id || !JOB_STATUSES.has(job.status)
              || (resumeExisting ? job.shop !== key || job.operation !== operation
                : (job.shop && job.shop !== key) || (job.operation && job.operation !== operation))) {
            throw workerError('The PreForm worker returned an invalid job status.', 502, 'PREFORM_WORKER_INVALID_RESPONSE');
          }
          if (['queued', 'running'].includes(job.status)) {
            notifyPreformProgress(onProgress, normalizePreformProgress(job.progress)
              || { stage: job.status === 'queued' ? 'queued' : 'packing' });
          }
          if (job.status === 'succeeded') {
            if (!job.result || typeof job.result !== 'object' || Array.isArray(job.result)) {
              throw workerError('The PreForm worker returned no build result.', 502, 'PREFORM_WORKER_INVALID_RESPONSE');
            }
            return job.result;
          }
          if (job.status === 'failed') {
            const details = job.error || {};
            const error = workerError(redact(details.message || 'The remote build failed.', config),
              Number(details.status) || 502, details.code || 'PREFORM_WORKER_JOB_FAILED');
            if (Array.isArray(details.orientationRequired)) error.orientationRequired = details.orientationRequired;
            const preflight = normalizePreformFileCheck(details.preflight, { redact: value => redact(value, config) });
            if (preflight) error.preflight = preflight;
            const packingValidation = normalizePreformPackingDiagnostics(details.packingValidation, { redact: value => redact(value, config) });
            if (packingValidation) error.packingValidation = packingValidation;
            if (details.code === 'PREFORM_PACKING_INVALID') {
              const buildDiagnostics = normalizePreformBuildDiagnostics(details.buildDiagnostics);
              if (buildDiagnostics) {
                try {
                  validateArtifactHandle({ shop: key, file: buildDiagnostics.formFilePath });
                  error.buildDiagnostics = buildDiagnostics;
                } catch (_) { /* An invalid artifact cannot replace the original packing failure. */ }
              }
            }
            error.mayStillBeRunning = false;
            throw error;
          }
          const remaining = deadline - now();
          if (remaining <= 0) throw timeoutError();
          await sleep(Math.min(config.pollIntervalMs, remaining));
          data = await readStatus();
        }
      } catch (error) {
        error.workerJobId = id;
        if (error.mayStillBeRunning === undefined) error.mayStillBeRunning = true;
        throw error;
      }
    },

    async openArtifact({ shop, file } = {}) {
      const key = String(shop || '').trim();
      validateArtifactHandle({ shop: key, file });
      const config = configuration();
      config.requestTimeoutMs = config.artifactTimeoutMs;
      return request(`/v1/artifacts?${new URLSearchParams({ shop: key, file })}`, {
        config, deadline: now() + config.requestTimeoutMs * Math.min(5, Math.max(1, Number(maxRequestAttempts) || 3)),
        binary: true, allowJson: /\.json$/i.test(file),
      });
    },
  };
}

module.exports = {
  createPreformWorkerClient, validateArtifactHandle,
  runJob: (args) => createPreformWorkerClient().runJob(args),
  openArtifact: (args) => createPreformWorkerClient().openArtifact(args),
};
