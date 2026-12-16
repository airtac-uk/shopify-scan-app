const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Readable, Writable } = require('node:stream');
const { createPreformExecutionService } = require('../preformExecutionService');
const { createPreformWorkerRequests } = require('../preformWorkerRequests');

const shop = 'shop-a.myshopify.com';
const root = `preform-worker://${crypto.createHash('sha256').update(shop).digest('hex')}/sls-build-fixture`;
const manifest = () => ({ buildId: 'sls-build-fixture', buildDir: root,
  preformFormFilePath: `${root}/sls-build-fixture.form`, execution: { mode: 'remote', protocol: 1 } });
function fixture(t, { mode, fail = false } = {}) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'preform-execution-'));
  const requestDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'preform-request-'));
  const requestEnv = { PREFORM_WORKER_REQUEST_DIR: requestDirectory };
  const requestJournal = createPreformWorkerRequests({ env: requestEnv });
  t.after(() => { requestJournal.close(); fs.rmSync(requestDirectory, { recursive: true, force: true }); });
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const calls = [];
  const result = { manifest: manifest(), preform: { formFilePath: `${root}/sls-build-fixture.form` } };
  const local = {
    preparePreformBuildFromQueueItems: async (...args) => { calls.push(['local-prepare', args]); return { local: true }; },
    updateSavedPreformProject: async (...args) => { calls.push(['local-update', args]); return { local: true }; },
    getDriveModelFileForSku: async () => ({ id: 'drive-file', name: 'Native.form' }),
    openDriveModelFileStreamForSku: async (...args) => { calls.push(['local-download', args]); return { raw: true }; },
  };
  const client = {
    runJob: async (job) => {
      calls.push(['job', job]);
      if (fail) throw Object.assign(new Error('Orient this model'), { status: 409, code: 'PRINT_ORIENTATION_REQUIRED', orientationRequired: [{ sku: 'A' }] });
      if (job.operation === 'preview') return { file: { id: 'drive-file', name: 'Native.form' }, previewFile: `${root}/preview.stl` };
      return result;
    },
    openArtifact: async (args) => {
      calls.push(['artifact', args]);
      return { body: Readable.from(['native FORM bytes']), headers: { get: () => '17' }, buffer: async () => Buffer.from('preview STL') };
    },
  };
  const env = { ...requestEnv, ...(mode ? { PREFORM_EXECUTION_MODE: mode } : {}), PRINT_STL_DOWNLOAD_DIR: directory };
  const service = createPreformExecutionService({ localService: local, workerClient: client, requestJournal, env });
  return { directory, requestDirectory, calls, result, service, client, env, local, requestJournal };
}

test('default local mode keeps preparation and previews direct, with no worker requests or extra storage', async t => {
  const f = fixture(t);
  assert.deepEqual(await f.service.preparePreformBuildFromQueueItems([{ id: 1 }], {}), { local: true });
  assert.deepEqual(await f.service.openDriveModelFileStreamForSku('A', {}, { preview: true }), { raw: true });
  assert.deepEqual(f.calls.map(entry => entry[0]), ['local-prepare', 'local-download']);
  assert.deepEqual(fs.readdirSync(f.directory), []);
  assert.deepEqual(fs.readdirSync(f.requestDirectory), []);
});

test('remote preparation sends scoped jobs and caches only manifest metadata on the app', async t => {
  const f = fixture(t, { mode: 'remote' });
  const items = [{ id: 1, quantity: 2 }], settings = { partOrientations: { A: { orientation: { x: 0, y: 90, z: 0 } } } };
  const result = await f.service.preparePreformBuildFromQueueItems(items, settings, { shop });
  assert.deepEqual(f.calls[0], ['job', { shop, operation: 'prepare', payload: { items, settings }, jobId: result.workerRequest.jobId }]);
  assert.deepEqual(JSON.parse(fs.readFileSync(result.manifestPath, 'utf8')), f.result.manifest);
  assert.deepEqual(fs.readdirSync(path.dirname(result.manifestPath)), ['manifest.json']);
  assert.ok(result.preform.formFilePath.startsWith('preform-worker://'));
});

test('progress callbacks stay outside worker payloads and request identities in local and remote modes', async t => {
  const onProgress = () => {};
  const local = fixture(t);
  await local.service.preparePreformBuildFromQueueItems([{ id: 1 }], {}, { onProgress });
  assert.equal(local.calls[0][1][2].onProgress, onProgress);
  const remote = fixture(t, { mode: 'remote' });
  const items = [{ id: 1 }];
  const first = await remote.service.preparePreformBuildFromQueueItems(items, {}, { shop, onProgress });
  const retry = await remote.service.preparePreformBuildFromQueueItems(items, {}, { shop, onProgress: () => {} });
  assert.equal(remote.calls[0][1].onProgress, onProgress);
  assert.equal(remote.calls[0][1].payload.onProgress, undefined);
  assert.equal(first.workerRequest.jobId, retry.workerRequest.jobId);
  await remote.service.updateSavedPreformProject({ shop, operation: 'repack',
    project: { id: 'sls-build-fixture', manifest: manifest() }, onProgress });
  const update = remote.calls.at(-1)[1];
  assert.equal(update.onProgress, onProgress);
  assert.equal(update.payload.onProgress, undefined);
});

test('remote errors preserve urgent orientation details and leave no misleading saved metadata', async t => {
  const f = fixture(t, { mode: 'remote', fail: true });
  await assert.rejects(f.service.preparePreformBuildFromQueueItems([{ id: 1 }], {}, { shop }), error => {
    assert.equal(error.code, 'PRINT_ORIENTATION_REQUIRED');
    assert.deepEqual(error.orientationRequired, [{ sku: 'A' }]); return true;
  });
  assert.deepEqual(fs.readdirSync(f.directory), []);
});

test('saved project origin controls edits; local builds remain local and remote builds require explicit remote mode', async t => {
  const local = fixture(t);
  const remoteProject = { id: 'sls-build-fixture', revision: 1, manifest: manifest() };
  await assert.rejects(local.service.updateSavedPreformProject({ shop, project: remoteProject }), /Enable remote mode/);
  assert.deepEqual(local.calls, []);
  const remote = fixture(t, { mode: 'remote' });
  const args = { shop, project: remoteProject, operation: 'repack', settings: {} };
  const updated = await remote.service.updateSavedPreformProject(args);
  const { shop: ignored, ...payload } = args;
  assert.deepEqual(remote.calls[0], ['job', { shop, operation: 'update', payload, jobId: updated.workerRequest.jobId }]);
  await remote.service.updateSavedPreformProject({ shop, project: { id: 'old-local', manifest: {} }, operation: 'release' });
  assert.equal(remote.calls[1][0], 'local-update');
});

test('native FORM previews are produced by the remote worker while original downloads remain direct', async t => {
  const f = fixture(t, { mode: 'remote' });
  const preview = await f.service.openDriveModelFileStreamForSku('A', {}, { shop, preview: true });
  assert.equal(preview.file.name, 'Native.form');
  assert.equal(preview.previewBuffer.toString(), 'preview STL');
  assert.equal(f.calls[0][1].operation, 'preview');
  assert.deepEqual(await f.service.openDriveModelFileStreamForSku('A', {}, { preview: false }), { raw: true });
});

test('remote downloads stream native bytes and reject traversal, other projects and other shops', async t => {
  const f = fixture(t, { mode: 'remote' });
  const chunks = [], headers = {};
  const response = new Writable({ write(chunk, encoding, done) { chunks.push(chunk); done(); } });
  response.setHeader = (key, value) => { headers[key] = value; };
  await f.service.sendPreformArtifact({ shop, manifest: manifest(), file: manifest().preformFormFilePath, filename: '16-12 1 of 4 - review.form', res: response });
  assert.equal(Buffer.concat(chunks).toString(), 'native FORM bytes');
  assert.equal(headers['Content-Disposition'], 'attachment; filename="16-12 1 of 4 - review.form"');
  for (const file of [`${root}/../other/form.form`, `${root}/%2e%2e/other.form`, `${root}-other/file.form`, 'https://unexpected/file.form']) {
    await assert.rejects(f.service.sendPreformArtifact({ shop, manifest: manifest(), file, res: response }));
  }
  await assert.rejects(f.service.sendPreformArtifact({ shop: 'other-shop', manifest: manifest(), file: manifest().preformFormFilePath, res: response }));
  assert.equal(f.calls.filter(entry => entry[0] === 'artifact').length, 1);
});

test('failed task diagnostics stream only the stored FORM with warning headers', async t => {
  const f = fixture(t, { mode: 'remote' });
  const chunks = [], headers = {};
  const response = new Writable({ write(chunk, encoding, done) { chunks.push(chunk); done(); } });
  response.setHeader = (key, value) => { headers[key] = value; };
  const task = { status: 'failed', error: { code: 'PREFORM_PACKING_INVALID', buildDiagnostics: {
    formFilePath: `${root}/failed.form`, filename: 'untrusted-print-ready.form',
  } } };
  await f.service.sendPreformTaskDiagnostic({ shop, task, res: response });
  assert.equal(Buffer.concat(chunks).toString(), 'native FORM bytes');
  assert.equal(f.calls.at(-1)[1].file, `${root}/failed.form`);
  assert.match(headers['Content-Disposition'], /WARNING-REVIEW-ONLY/);
  assert.equal(headers['X-PreForm-Review-Status'], 'invalid');
  assert.match(headers['X-PreForm-Review-Warning'], /Do not print/);
  assert.equal(headers['Cache-Control'], 'private, no-store');
  await assert.rejects(f.service.sendPreformTaskDiagnostic({ shop: 'other-shop', task, res: response }));
  for (const invalid of [{ ...task, status: 'running' }, { ...task, error: { ...task.error, code: 'OTHER_ERROR' } }]) {
    await assert.rejects(f.service.sendPreformTaskDiagnostic({ shop, task: invalid, res: response }), error => error.status === 404);
  }
  assert.equal(f.calls.filter(call => call[0] === 'artifact').length, 1);
});

test('local failed-layout downloads require a real regular FORM inside the configured build directory', async t => {
  const f = fixture(t);
  const file = path.join(f.directory, 'failed.form'); fs.writeFileSync(file, 'local failed geometry');
  const task = formFilePath => ({ status: 'failed', error: { code: 'PREFORM_PACKING_INVALID',
    buildDiagnostics: { formFilePath, filename: 'WARNING-REVIEW-ONLY-failed.form' } } });
  const chunks = [], headers = {};
  const response = new Writable({ write(chunk, encoding, done) { chunks.push(chunk); done(); } });
  response.setHeader = (key, value) => { headers[key] = value; };
  await f.service.sendPreformTaskDiagnostic({ shop, task: task(file), res: response });
  assert.equal(Buffer.concat(chunks).toString(), 'local failed geometry');
  assert.match(headers['Content-Disposition'], /WARNING-REVIEW-ONLY/);
  const outside = path.join(f.requestDirectory, 'outside.form'); fs.writeFileSync(outside, 'private outside file');
  const symlink = path.join(f.directory, 'symlink.form'); fs.symlinkSync(outside, symlink);
  const directory = path.join(f.directory, 'folder.form'); fs.mkdirSync(directory);
  for (const invalid of [outside, symlink, directory, path.join(f.directory, 'missing.form'), 'https://outside.example/file.form']) {
    await assert.rejects(f.service.sendPreformTaskDiagnostic({ shop, task: task(invalid), res: response }), error => error.status === 404);
  }
  assert.deepEqual(f.calls, []);
});

test('unknown execution modes and missing remote shop context fail before sending jobs', async t => {
  const invalid = fixture(t, { mode: 'typo' });
  await assert.rejects(invalid.service.preparePreformBuildFromQueueItems([], {}), /must be local or remote/);
  const remote = fixture(t, { mode: 'remote' });
  await assert.rejects(remote.service.preparePreformBuildFromQueueItems([], {}), /shop is required/);
  assert.equal(remote.calls.length, 0);
});

test('restarting the app or retrying before a database commit resumes the same worker job', async t => {
  const f = fixture(t, { mode: 'remote' });
  let unavailable = true;
  f.client.runJob = async args => {
    f.calls.push(['job', args]);
    if (unavailable) throw Object.assign(new Error('Connection lost'), { workerJobId: args.jobId, mayStillBeRunning: true });
    return f.result;
  };
  const items = [{ id: 1, quantity: 2 }];
  await assert.rejects(f.service.preparePreformBuildFromQueueItems(items, {}, { shop }), /Connection lost/);
  unavailable = false;
  const restartedJournal = createPreformWorkerRequests({ env: f.env });
  t.after(() => restartedJournal.close());
  const restarted = createPreformExecutionService({ localService: f.local, workerClient: f.client, env: f.env, requestJournal: restartedJournal });
  const first = await restarted.preparePreformBuildFromQueueItems(items, {}, { shop });
  const retry = await restarted.preparePreformBuildFromQueueItems(items, {}, { shop });
  assert.equal(f.calls[0][1].jobId, first.workerRequest.jobId);
  assert.equal(retry.workerRequest.jobId, first.workerRequest.jobId);
  const changed = await restarted.preparePreformBuildFromQueueItems([...items, { id: 2, quantity: 1 }], {}, { shop });
  assert.equal(changed.workerRequest.jobId, first.workerRequest.jobId);
  assert.equal(changed.workerRequest.inputChanged, true);
  assert.equal(f.calls.at(-1)[1].resumeExisting, true);
  restarted.completePreformWorkerRequest(first);
  const next = await restarted.preparePreformBuildFromQueueItems(items, {}, { shop });
  assert.notEqual(next.workerRequest.jobId, first.workerRequest.jobId);
});

test('terminal worker failures allow a new attempt and journal cleanup cannot undo committed work', async t => {
  const f = fixture(t, { mode: 'remote' });
  f.client.runJob = async args => {
    f.calls.push(['job', args]);
    throw Object.assign(new Error('Packing failed'), { mayStillBeRunning: false });
  };
  for (let attempt = 0; attempt < 2; attempt++) {
    await assert.rejects(f.service.preparePreformBuildFromQueueItems([{ id: 1 }], {}, { shop }), /Packing failed/);
  }
  assert.notEqual(f.calls[0][1].jobId, f.calls[1][1].jobId);
  const broken = createPreformExecutionService({ localService: f.local, workerClient: f.client, env: f.env,
    requestJournal: { acknowledge() { throw new Error('Disk read-only'); } } });
  const previous = console.warn;
  const warnings = [];
  console.warn = message => warnings.push(message);
  try { assert.doesNotThrow(() => broken.completePreformWorkerRequest({ workerRequest: { jobId: 'saved' } })); }
  finally { console.warn = previous; }
  assert.equal(warnings.length, 1);
  assert.doesNotThrow(() => f.service.completePreformWorkerRequest({ local: true }));
});
