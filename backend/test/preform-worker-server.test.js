const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { createPreformWorker } = require('../preformWorkerServer');
const { createPreformWorkerStorage, payloadDigest, tenantHash } = require('../preformWorkerStorage');
const token = 'fixture-worker-token-at-least-32-characters';
const shop = 'fixture.myshopify.com';
const clone = (value) => JSON.parse(JSON.stringify(value));
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function fakeService() {
  const calls = [];
  let active = 0, maxActive = 0;
  const operate = async (operation, payload, fn) => {
    active += 1; maxActive = Math.max(maxActive, active);
    calls.push({ operation, payload: clone(payload), root: process.env.PRINT_STL_DOWNLOAD_DIR });
    assert.equal(process.env.PREFORM_MODE, 'local');
    assert.equal(process.env.PREFORM_OUTPUT_DIR, undefined);
    try { await delay(10); return fn(); } finally { active -= 1; }
  };
  return {
    calls, maxActive: () => maxActive,
    preparePreformBuildFromQueueItems: (items, settings) => operate('prepare', { items, settings }, () => {
      const id = `sls-build-${crypto.randomUUID()}`;
      const directory = path.join(process.env.PRINT_STL_DOWNLOAD_DIR, id);
      fs.mkdirSync(directory, { recursive: true });
      const localPath = path.join(directory, 'model.stl'); fs.writeFileSync(localPath, 'solid mesh\nendsolid mesh');
      const formFilePath = path.join(directory, 'project.form'); fs.writeFileSync(formFilePath, 'native textured FORM fixture');
      const preview = path.join(directory, 'preview.stl'); fs.writeFileSync(preview, 'solid preview\nendsolid preview');
      const manifest = { buildId: id, buildDir: directory, preformFormFilePath: formFilePath,
        parts: [{ sku: items[0].sku, localPath }],
        preformBuilds: [{ buildId: `${id}-scene`, jobs: [{ localPath }], previews: { queued: preview } }] };
      const manifestPath = path.join(directory, 'manifest.json'); fs.writeFileSync(manifestPath, JSON.stringify(manifest));
      return { manifest, manifestPath, preform: { formFilePath }, mode: 'preform' };
    }),
    updateSavedPreformProject: (payload) => operate('update', payload, () => {
      assert.ok(path.isAbsolute(payload.project.manifest.buildDir));
      assert.ok(fs.existsSync(payload.project.manifest.preformFormFilePath));
      const directory = path.join(payload.project.manifest.buildDir, `revision-${payload.project.revision + 1}`);
      fs.mkdirSync(directory, { recursive: true });
      const file = path.join(directory, 'updated.form'); fs.writeFileSync(file, `updated ${payload.operation} FORM`);
      return { manifest: { ...payload.project.manifest, preformFormFilePath: file, exportFilePath: file }, addedCount: 2 };
    }),
    openDriveModelFileStreamForSku: (sku, settings, options) => operate('preview', { sku, settings, options }, () => {
      const directory = path.join(process.env.PRINT_STL_DOWNLOAD_DIR, '.model-previews', sku);
      fs.mkdirSync(directory, { recursive: true });
      const previewFile = path.join(directory, 'base-mesh.stl'); fs.writeFileSync(previewFile, 'solid native preview\nendsolid native preview');
      return { file: { id: 'drive-file', name: `${sku}.form` }, previewFile, response: { mustNotSerialize: true } };
    }),
  };
}
async function fixture(t, { service = fakeService(), seed, healthCheck } = {}) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'preform-worker-'));
  const storage = createPreformWorkerStorage(directory);
  if (seed) seed(storage);
  const app = createPreformWorker({ dataDir: directory, token, service, healthCheck });
  const server = await new Promise((resolve) => { const listening = app.listen(0, '127.0.0.1', () => resolve(listening)); });
  const base = `http://127.0.0.1:${server.address().port}`;
  t.after(async () => {
    await app.locals.preformWorker.whenIdle();
    app.locals.preformWorker.stop();
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(directory, { recursive: true, force: true });
  });
  const request = async (route, { method = 'GET', body, authorized = true } = {}) => {
    const response = await fetch(`${base}${route}`, { method, headers: {
      ...(authorized ? { Authorization: `Bearer ${token}` } : {}),
      ...(body ? { 'Content-Type': 'application/json' } : {}),
    }, ...(body ? { body: JSON.stringify(body) } : {}) });
    return { response, status: response.status, data: response.headers.get('content-type')?.includes('application/json') ? await response.json() : await response.text() };
  };
  const submit = (operation = 'prepare', payload = { items: [{ sku: 'PART', quantity: 2 }], settings: {} }, options = {}) => request('/v1/jobs', {
    method: 'POST', body: { id: crypto.randomUUID(), shop, operation, payload, ...options },
  });
  const finish = async (id) => { await app.locals.preformWorker.whenIdle(); return (await request(`/v1/jobs/${id}?shop=${shop}`)).data.job; };
  return { directory, storage, app, service, request, submit, finish };
}

test('worker requires strong configuration and authenticates all jobs and artifacts', async (t) => {
  assert.throws(() => createPreformWorker({ token: 'short' }), /at least 32/);
  const f = await fixture(t);
  assert.equal((await f.request('/healthz', { authorized: false })).status, 200);
  assert.equal((await f.request('/v1/jobs', { method: 'POST', body: {}, authorized: false })).status, 401);
  assert.equal((await f.request('/v1/artifacts?shop=fixture', { authorized: false })).status, 401);
  const bad = await f.submit('prepare', { items: [], env: { GOOGLE_PRIVATE_KEY: 'no' } });
  assert.equal(bad.status, 400);
});

test('component-selection, custom-file isolation and model-file eligibility capabilities require authentication without changing jobs', async t => {
  const f = await fixture(t);
  assert.equal((await f.request('/v1/capabilities', { authorized: false })).status, 401);
  const capabilities = await f.request('/v1/capabilities');
  assert.equal(capabilities.status, 200);
  assert.deepEqual(capabilities.data, { success: true,
    capabilities: { componentSelection: 2, customFileIsolation: 1, modelFileEligibility: 1 } });
  assert.match(capabilities.response.headers.get('cache-control'), /no-store/);
  assert.deepEqual(f.storage.listJobs(), []);
  assert.equal(f.service.calls.length, 0);
});

test('prepare persists a remote manifest and streams original FORM/JSON artifacts without absolute paths', async (t) => {
  const f = await fixture(t);
  const accepted = await f.submit(); assert.equal(accepted.status, 202);
  const job = await f.finish(accepted.data.job.id);
  assert.equal(job.status, 'succeeded');
  assert.deepEqual(job.result.manifest.execution, { mode: 'remote', protocol: 1 });
  assert.ok(!JSON.stringify(job.result).includes(f.directory));
  const form = job.result.preform.formFilePath;
  assert.match(form, new RegExp(`^preform-worker://${tenantHash(shop)}/`));
  const download = await f.request(`/v1/artifacts?shop=${shop}&file=${encodeURIComponent(form)}`);
  assert.equal(download.status, 200); assert.equal(download.data, 'native textured FORM fixture');
  const manifest = await f.request(`/v1/artifacts?shop=${shop}&file=${encodeURIComponent(job.result.manifestPath)}`);
  assert.equal(manifest.status, 200); assert.equal(manifest.data.buildId, job.result.manifest.buildId);
  assert.ok(!JSON.stringify(manifest.data).includes(f.storage.root));
  const otherShop = await f.request(`/v1/jobs/${job.id}?shop=other.myshopify.com`);
  assert.equal(otherShop.status, 404);
  assert.equal((await f.request(`/v1/artifacts?shop=other.myshopify.com&file=${encodeURIComponent(form)}`)).status, 403);
});

test('job IDs are idempotent across property ordering and reject different requests', async (t) => {
  const f = await fixture(t);
  const id = crypto.randomUUID(), payload = { items: [{ sku: 'PART', quantity: 2 }], settings: {} };
  const first = await f.submit('prepare', payload, { id });
  const repeat = await f.submit('prepare', { settings: {}, items: [{ quantity: 2, sku: 'PART' }] }, { id });
  assert.equal(first.status, 202); assert.equal(repeat.status, 200);
  assert.equal((await f.submit('prepare', { items: [{ sku: 'OTHER' }] }, { id })).status, 409);
  await f.finish(id);
  assert.equal(f.service.calls.length, 1);
});

test('prepared manifests retain the original source queue cards for later app restart recovery', async (t) => {
  const normal = fakeService();
  const f = await fixture(t, { service: { ...normal, preparePreformBuildFromQueueItems: async (...args) => {
    const result = await normal.preparePreformBuildFromQueueItems(...args);
    result.manifest.sourceQueueItems = [{ id: 999, sku: 'UNRELATED' }];
    return result;
  } } });
  const originalItems = [{ id: 42, sku: 'ORIGINAL', quantity: 2, childItems: [
    { sku: 'CHILD', quantity: 4, preformBuildExcluded: false, preformBuildQuantity: 1 },
    { sku: 'SKIPPED', quantity: 6, preformBuildExcluded: true },
  ] }];
  const accepted = await f.submit('prepare', { items: originalItems, settings: {} });
  const completed = await f.finish(accepted.data.job.id);
  assert.equal(completed.status, 'succeeded');
  assert.deepEqual(completed.result.manifest.sourceQueueItems, originalItems);
  assert.deepEqual(f.storage.readJob(accepted.data.job.id).result.manifest.sourceQueueItems, originalItems);
  const replay = await f.request(`/v1/jobs/${accepted.data.job.id}?shop=${shop}`);
  assert.deepEqual(replay.data.job.result.manifest.sourceQueueItems, originalItems);
  assert.deepEqual(f.service.calls[0].payload.items, originalItems);
  assert.equal(f.service.calls.length, 1);
});

test('running progress survives independent status reads and persists only safe stage counters', async t => {
  const normal = fakeService();
  let release, markStarted, starts = 0;
  const gate = new Promise(resolve => { release = resolve; });
  const started = new Promise(resolve => { markStarted = resolve; });
  const f = await fixture(t, { service: { ...normal,
    preparePreformBuildFromQueueItems: async (items, settings, { onProgress }) => {
      starts += 1;
      onProgress({ stage: 'importing', completed: 3, total: 20, unit: 'models', label: token,
        message: '/private/worker/model.stl', privatePath: '/private/worker/model.stl' });
      markStarted();
      await gate;
      return normal.preparePreformBuildFromQueueItems(items, settings);
    },
  } });
  const accepted = await f.submit();
  await started;
  try {
    const route = `/v1/jobs/${accepted.data.job.id}?shop=${shop}`;
    const first = (await f.request(route)).data.job;
    const refreshed = (await f.request(route)).data.job;
    assert.equal(first.status, 'running');
    assert.deepEqual(first.progress, refreshed.progress);
    assert.equal(first.progress.stage, 'importing');
    assert.equal(first.progress.completed, 3);
    assert.equal(first.progress.total, 20);
    assert.equal(starts, 1);
    const reopenedStorage = createPreformWorkerStorage(f.directory);
    assert.deepEqual(reopenedStorage.readJob(first.id).progress, first.progress);
    assert.doesNotMatch(JSON.stringify(first.progress), /private|\.stl|fixture-worker-token/);
  } finally { release(); }
  assert.equal((await f.finish(accepted.data.job.id)).status, 'succeeded');
});

test('updates decode only this tenant’s saved paths and serialize against all other PreForm operations', async (t) => {
  const f = await fixture(t);
  const prepared = await f.submit();
  const manifest = (await f.finish(prepared.data.job.id)).result.manifest;
  const oldRoot = process.env.PRINT_STL_DOWNLOAD_DIR;
  const update = await f.submit('update', { project: { id: manifest.buildId, revision: 1, manifest },
    operation: 'overstock', sceneKey: `${manifest.buildId}-scene`, parts: [{ sku: 'MORE', quantity: 2 }], settings: {} });
  const preview = await f.submit('preview', { sku: 'TEXTURED', settings: {} });
  const jobs = await Promise.all([f.finish(update.data.job.id), f.finish(preview.data.job.id)]);
  assert.ok(jobs.every((job) => job.status === 'succeeded'));
  assert.equal(jobs[0].result.addedCount, 2);
  assert.equal(jobs[1].result.response, undefined);
  assert.equal(f.service.maxActive(), 1);
  assert.equal(process.env.PRINT_STL_DOWNLOAD_DIR, oldRoot);
  const decoded = f.service.calls.find((call) => call.operation === 'update').payload.project.manifest;
  assert.ok(decoded.buildDir.startsWith(f.storage.root));
  assert.ok(path.isAbsolute(decoded.preformBuilds[0].jobs[0].localPath));
});

test('worker rejects traversal, cross-tenant paths, raw local paths, directories and symlink artifacts', async (t) => {
  const f = await fixture(t);
  const accepted = await f.submit();
  const manifest = (await f.finish(accepted.data.job.id)).result.manifest;
  const prefix = `preform-worker://${tenantHash(shop)}/`;
  for (const handle of [`${prefix}../jobs/file.json`, `${prefix}%2E%2E/file.json`, `${prefix}nested%2Ffile.form`, `${prefix}%2Fetc/passwd`, 'file:///etc/passwd']) {
    assert.ok((await f.request(`/v1/artifacts?shop=${shop}&file=${encodeURIComponent(handle)}`)).status >= 400, handle);
  }
  const input = { project: { id: manifest.buildId, revision: 1, manifest: { ...manifest, preformFormFilePath: '/etc/passwd' } }, operation: 'repack' };
  assert.equal((await f.submit('update', input)).status, 400);
  input.project.manifest.preformFormFilePath = { path: '/etc/passwd' };
  assert.equal((await f.submit('update', input)).status, 400);
  const outside = path.join(f.directory, 'secret.txt'); fs.writeFileSync(outside, 'secret');
  const symlink = path.join(f.storage.tenantRoot(shop), 'symlink.form'); fs.symlinkSync(outside, symlink);
  assert.equal((await f.request(`/v1/artifacts?shop=${shop}&file=${encodeURIComponent(`${prefix}symlink.form`)}`)).status, 403);
  assert.equal((await f.request(`/v1/artifacts?shop=${shop}&file=${encodeURIComponent(manifest.buildDir)}`)).status, 404);
});

test('saved project and scene identifiers cannot become paths before the local service runs', async (t) => {
  const f = await fixture(t);
  const prepared = await f.submit();
  const manifest = (await f.finish(prepared.data.job.id)).result.manifest;
  const payload = () => ({ project: { id: manifest.buildId, revision: 1, manifest: clone(manifest) },
    operation: 'repack', sceneKey: manifest.preformBuilds[0].buildId });
  for (const invalid of ['../../jobs/injected', '/tmp/outside', 'sls-build-a/b', 'sls-build-a\\b',
    'sls-build-a%2Foutside', 'sls-build-a\n', 'sls-build-..\u0000', `sls-build-${'a'.repeat(250)}`, { path: 'sls-build-object' }]) {
    for (const field of ['projectId', 'manifestId', 'sceneId', 'sceneKey']) {
      const input = payload();
      if (field === 'projectId') input.project.id = invalid;
      if (field === 'manifestId') input.project.manifest.buildId = invalid;
      if (field === 'sceneId') input.project.manifest.preformBuilds[0].buildId = invalid;
      if (field === 'sceneKey') input.sceneKey = invalid;
      assert.equal((await f.submit('update', input)).status, 400, `${field}: ${JSON.stringify(invalid)}`);
    }
  }
  const mismatch = payload(); mismatch.project.id = 'sls-build-another-valid-id';
  assert.equal((await f.submit('update', mismatch)).status, 400);
  for (const field of ['localPath', 'buildDir', 'preformFormFilePath', 'exportFilePath', 'formFilePath',
    'manifestPath', 'previewFile', 'filePath']) {
    for (const invalid of ['/tmp/outside', '../outside', 'https://outside/file.form', { path: '/tmp/outside' }]) {
      const input = payload(); input.project.manifest[field] = invalid;
      assert.equal((await f.submit('update', input)).status, 400, `${field}: ${JSON.stringify(invalid)}`);
    }
  }
  assert.equal(f.service.calls.length, 1, 'rejected inputs must never reach the filesystem service');
  assert.deepEqual(fs.readdirSync(path.join(f.storage.tenantRoot(shop), manifest.buildId)),
    ['manifest.json', 'model.stl', 'preview.stl', 'project.form']);
});

test('structured orientation errors persist while a subsequent queued job still runs', async (t) => {
  const normal = fakeService();
  let fail = true;
  const f = await fixture(t, { service: { ...normal, preparePreformBuildFromQueueItems: async (...args) => {
    if (fail) { fail = false; throw Object.assign(new Error('Save model orientation first'), {
      status: 409, code: 'PRINT_ORIENTATION_REQUIRED', orientationRequired: [{ sku: 'PART', status: 'missing' }],
    }); }
    return normal.preparePreformBuildFromQueueItems(...args);
  } } });
  const first = await f.submit(), second = await f.submit();
  const failed = await f.finish(first.data.job.id), completed = await f.finish(second.data.job.id);
  assert.equal(failed.status, 'failed');
  assert.deepEqual(failed.error, { message: 'Save model orientation first', status: 409,
    code: 'PRINT_ORIENTATION_REQUIRED', orientationRequired: [{ sku: 'PART', status: 'missing' }] });
  assert.equal(completed.status, 'succeeded');
});

test('missing-file decisions persist a bounded public preflight without starting a replacement job', async t => {
  const normal = fakeService();
  const missing = { key: 'queued:missing', sku: 'MISSING', title: `Missing part ${token}`, quantity: 2,
    status: 'missing', reason: `Unavailable /private/worker/source.stl ${token}`,
    localPath: '/private/worker/source.stl', rawBody: { token } };
  const ready = { key: 'queued:ready', sku: 'READY', title: 'Ready part', quantity: 1, status: 'ready',
    driveFile: { id: 'drive-ready', name: 'READY.form', modifiedTime: '', localPath: '/private/worker/ready.form' } };
  let calls = 0;
  const f = await fixture(t, { service: { ...normal, preparePreformBuildFromQueueItems: async () => {
    calls++;
    throw Object.assign(new Error('Decide whether to continue without missing files'), {
      status: 409, code: 'PREFORM_FILES_CONFIRMATION_REQUIRED',
      preflight: { fingerprint: 'f'.repeat(64), checkedCount: 2, readyCount: 1,
        missingFiles: [missing], orientationRequired: [], entries: [ready, missing], localPath: '/private/worker' },
    });
  } } });
  const submitted = await f.submit();
  const failed = await f.finish(submitted.data.job.id);
  assert.equal(failed.status, 'failed');
  assert.equal(failed.error.code, 'PREFORM_FILES_CONFIRMATION_REQUIRED');
  assert.equal(failed.error.preflight.fingerprint, 'f'.repeat(64));
  assert.equal(failed.error.preflight.missingFiles[0].sku, 'MISSING');
  assert.equal(calls, 1);
  for (const preflight of [failed.error.preflight, f.storage.readJob(failed.id).error.preflight]) {
    assert.doesNotMatch(JSON.stringify(preflight), /localPath|rawBody|\/private\/|fixture-worker-token/);
  }
});

test('packing errors persist bounded collision diagnostics without raw scenes, paths or credentials', async t => {
  const normal = fakeService();
  const f = await fixture(t, { service: { ...normal, preparePreformBuildFromQueueItems: async () => {
    throw Object.assign(new Error('Cage collision detected'), { status: 502, code: 'PREFORM_PACKING_INVALID',
      packingValidation: { valid: false, version: 2, stage: 'cage-physical-clearance', cageCount: 1,
        collisionPairCount: 20, rawScene: { localPath: '/private/worker/model.form', token },
        collisionPairs: Array.from({ length: 20 }, () => ({ kind: 'external', rawBody: 'do not forward', models: [
          { id: 'cage-a', type: 'cage', name: `SHIM x20 ${token}`, localPath: '/private/worker/cage.form' },
          { id: 'model-a', type: 'part', name: '/private/worker/model.stl' },
        ] })),
      },
    });
  } } });
  const submitted = await f.submit();
  const failed = await f.finish(submitted.data.job.id);
  assert.equal(failed.error.packingValidation.collisionPairs.length, 12);
  assert.equal(failed.error.packingValidation.collisionPairCount, 20);
  assert.equal(failed.error.packingValidation.collisionPairsTruncated, true);
  assert.equal(failed.error.packingValidation.collisionPairs[0].models[1].name, 'Part');
  for (const error of [failed.error, f.storage.readJob(failed.id).error]) {
    const text = JSON.stringify(error);
    assert.doesNotMatch(text, /private|localPath|rawScene|rawBody/);
    assert.ok(!text.includes(token));
    assert.match(text, /\[redacted\]/);
  }
});

test('a preserved failed FORM is encoded as a tenant artifact without becoming a successful build', async t => {
  const normal = fakeService();
  const f = await fixture(t, { service: { ...normal, preparePreformBuildFromQueueItems: async () => {
    const directory = path.join(process.env.PRINT_STL_DOWNLOAD_DIR, 'sls-build-failed');
    fs.mkdirSync(directory, { recursive: true });
    const formFilePath = path.join(directory, 'failed.form');
    fs.writeFileSync(formFilePath, 'failed geometry for review only');
    throw Object.assign(new Error('Cage collision detected'), { status: 502, code: 'PREFORM_PACKING_INVALID',
      buildDiagnostics: { formFilePath, filename: 'WARNING-REVIEW-ONLY-failed.form', rawScene: 'not allowed' } });
  } } });
  const accepted = await f.submit();
  const failed = await f.finish(accepted.data.job.id);
  assert.equal(failed.status, 'failed');
  assert.equal(failed.result, undefined);
  assert.equal(failed.error.buildDiagnostics.filename, 'WARNING-REVIEW-ONLY-failed.form');
  assert.match(failed.error.buildDiagnostics.formFilePath, new RegExp(`^preform-worker://${tenantHash(shop)}/`));
  assert.ok(!JSON.stringify(failed.error).includes(f.directory));
  assert.equal(failed.error.buildDiagnostics.rawScene, undefined);
  const file = encodeURIComponent(failed.error.buildDiagnostics.formFilePath);
  const downloaded = await f.request(`/v1/artifacts?shop=${shop}&file=${file}`);
  assert.equal(downloaded.status, 200);
  assert.equal(downloaded.data, 'failed geometry for review only');
  assert.equal((await f.request(`/v1/artifacts?shop=other-shop&file=${file}`)).status, 403);
});

test('failed-layout error metadata cannot publish files outside its tenant', async t => {
  const normal = fakeService();
  const f = await fixture(t, { service: { ...normal, preparePreformBuildFromQueueItems: async () => {
    throw Object.assign(new Error('Cage collision detected'), { code: 'PREFORM_PACKING_INVALID',
      buildDiagnostics: { formFilePath: '/private/outside-tenant.form', filename: 'WARNING-REVIEW-ONLY-failed.form' } });
  } } });
  const accepted = await f.submit();
  const failed = await f.finish(accepted.data.job.id);
  assert.equal(failed.error.buildDiagnostics, undefined);
  assert.doesNotMatch(JSON.stringify(failed.error), /outside-tenant/);
});

test('restart resumes queued work but marks running work interrupted instead of repeating it', async (t) => {
  const queuedId = crypto.randomUUID(), runningId = crypto.randomUUID();
  const payload = { items: [{ sku: 'PART' }], settings: {} };
  const f = await fixture(t, { seed(storage) {
    for (const [id, status] of [[runningId, 'running'], [queuedId, 'queued']]) storage.saveJob({ id, shop, operation: 'prepare', payload,
      digest: payloadDigest({ shop, operation: 'prepare', payload }), status, createdAt: '2026-12-14T12:00:00.000Z' });
  } });
  const queued = await f.finish(queuedId), interrupted = await f.finish(runningId);
  assert.equal(queued.status, 'succeeded');
  assert.equal(interrupted.status, 'failed');
  assert.equal(interrupted.error.code, 'PREFORM_WORKER_INTERRUPTED');
  assert.equal(f.service.calls.length, 1);
  assert.equal(f.storage.readJob(runningId).status, 'failed');
});

test('health check reports unavailable PreForm without exposing jobs or credentials', async (t) => {
  const f = await fixture(t, { healthCheck: async () => false });
  const health = await f.request('/healthz', { authorized: false });
  assert.equal(health.status, 503);
  assert.deepEqual(health.data, { success: false, status: 'unavailable' });
});

test('worker redacts credentials from errors and successful missing-file metadata before returning or persisting them', async (t) => {
  const normal = fakeService();
  let shouldFail = true;
  const f = await fixture(t, { service: { ...normal, preparePreformBuildFromQueueItems: async (...args) => {
    const reason = `Drive request failed https://drive.fixture/file?key=secret-drive-key&token=another-secret Bearer ${token}`;
    if (shouldFail) { shouldFail = false; throw new Error(reason); }
    const result = await normal.preparePreformBuildFromQueueItems(...args);
    result.manifest.missingFiles = [{ sku: 'MISSING', reason }];
    return result;
  } } });
  const failed = await f.submit(), succeeded = await f.submit();
  for (const id of [failed.data.job.id, succeeded.data.job.id]) {
    const job = await f.finish(id);
    const publicText = JSON.stringify(job), saved = JSON.stringify(f.storage.readJob(id));
    for (const text of [publicText, saved]) {
      assert.ok(!text.includes(token));
      assert.ok(!text.includes('secret-drive-key'));
      assert.ok(!text.includes('another-secret'));
      assert.ok(text.includes('[redacted]'));
    }
  }
});
