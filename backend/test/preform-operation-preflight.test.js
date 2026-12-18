const test = require('node:test');
const assert = require('node:assert/strict');
const { checkPreformOperationFiles } = require('../preformBuildPreflight');
const { setPreformSheetFileRequirements, projectPreflightParts } = require('../preformBuildPreflight');
const { createPreformFileCheck, filePartKey, normalizePreformFileCheck } = require('../preformFilePreflight');

function fixture() {
  const f = { flags: [], checks: 0, previousTask: null, orientations: {},
    items: [{ id: 1, sku: 'A', quantity: 2, stageKey: 'needs_printed' }],
    entries: ['A', 'B'].map(sku => ({ key: filePartKey({ sku }), sku, title: sku, orientationKey: sku,
      quantity: 2, status: sku === 'B' ? 'missing' : 'ready',
      driveFile: sku === 'B' ? null : { id: sku, name: `${sku}.stl`, modifiedTime: 'one', size: '10' } })) };
  f.store = {
    getPrintPartOrientationsForSkus: () => f.orientations,
    getCurrentPreformTask: () => f.previousTask,
    flagPrintOrientationRequests: args => { f.flags.push(args); return args.requirements; },
  };
  f.service = {
    getPendingPreformProjectParts: () => [],
    getPrintQueueOrientationKeys: parts => parts.map(part => part.sku).filter(Boolean),
    getPreformBuildPreflight: async ({ scope }) => { f.checks++; return createPreformFileCheck({ scope, entries: f.entries }); },
    preparePreformBuildFromQueueItems: () => assert.fail('The file check must never call PreForm'),
    updateSavedPreformProject: () => assert.fail('The file check must never open a saved scene'),
  };
  f.check = (options = {}) => checkPreformOperationFiles({ store: f.store, service: f.service,
    auth: { shop: 'one.myshopify.com', userId: 'operator' }, operation: 'prepare',
    items: f.items, settings: {}, input: { queueKey: 'sls' }, ...options });
  return f;
}

test('an unavailable file blocks work until that exact file is acknowledged', async () => {
  const f = fixture(), settings = {};
  await assert.rejects(f.check({ settings }), error => error.code === 'PREFORM_FILES_CONFIRMATION_REQUIRED'
    && error.status === 409 && error.preflight.missingFiles[0].sku === 'B');
  assert.equal(settings.filePreflight, undefined);
  const preview = await f.check({ enforce: false });
  await assert.rejects(f.check({ acknowledgment: { fingerprint: preview.fingerprint, allowMissing: true,
    missingKeys: [filePartKey({ sku: 'A' })] } }), error => error.code === 'PREFORM_FILES_CONFIRMATION_REQUIRED');
  const check = await f.check({ settings, acknowledgment: { fingerprint: preview.fingerprint, allowMissing: true,
    missingKeys: preview.missingFiles.map(part => part.key) } });
  assert.equal(check.fingerprint, preview.fingerprint);
  assert.deepEqual(settings.filePreflight.allowedMissingKeys, [filePartKey({ sku: 'B' })]);
  assert.equal(f.flags.length, 0);
});

test('file metadata, order quantities and saved revisions invalidate an earlier missing-file decision', async () => {
  const f = fixture();
  const project = { id: 'sls-build-one', revision: 1, manifest: { preformBuilds: [] } };
  const options = { operation: 'repack', project, input: { sceneKey: 'scene' }, enforce: false };
  const preview = await f.check(options);
  const acknowledgment = { fingerprint: preview.fingerprint, allowMissing: true,
    missingKeys: preview.missingFiles.map(part => part.key) };
  for (const changed of [
    { project: { ...project, revision: 2 } },
    { input: { sceneKey: 'different' } },
    { items: [{ ...f.items[0], quantity: 3 }] },
  ]) await assert.rejects(f.check({ ...options, ...changed, enforce: true, acknowledgment }),
    error => error.code === 'PREFORM_FILES_CONFIRMATION_REQUIRED');
  f.entries[0].driveFile.modifiedTime = 'two';
  await assert.rejects(f.check({ ...options, enforce: true, acknowledgment }),
    error => error.code === 'PREFORM_FILES_CONFIRMATION_REQUIRED');
});

test('orientation requirements are flagged before packing regardless of permission to skip missing files', async () => {
  const f = fixture();
  f.entries[0].status = 'orientation_required'; f.entries[0].orientationStatus = 'stale';
  const preview = await f.check({ enforce: false });
  assert.equal(preview.orientationRequired[0].sku, 'A');
  assert.equal(f.flags.length, 1);
  await assert.rejects(f.check({ acknowledgment: { fingerprint: preview.fingerprint, allowMissing: true,
    missingKeys: preview.missingFiles.map(part => part.key) } }), error => error.code === 'PRINT_ORIENTATION_REQUIRED'
      && error.orientationRequired[0].driveFile.id === 'A');
});

test('download failures remain visible and skippable only for the same file snapshot', async () => {
  const f = fixture();
  f.entries[1] = { ...f.entries[1], status: 'ready', driveFile: { id: 'B', name: 'B.stl', modifiedTime: 'one', size: '20' } };
  const available = await f.check({ enforce: false });
  const failedEntries = available.entries.map(entry => entry.sku === 'B'
    ? { ...entry, status: 'missing', reason: 'Download failed on worker' } : entry);
  const failure = createPreformFileCheck({ scope: {}, entries: failedEntries });
  failure.fingerprint = available.fingerprint;
  f.previousTask = { status: 'failed', error: { code: 'PREFORM_FILES_CONFIRMATION_REQUIRED', preflight: failure } };
  const preview = await f.check({ enforce: false });
  assert.deepEqual(preview.missingFiles.map(part => part.sku), ['B']);
  assert.deepEqual(normalizePreformFileCheck(preview).missingFiles.map(part => part.sku), ['B'],
    'worker transport must retain the missing-file overlay');
  const settings = {};
  await f.check({ settings, acknowledgment: { fingerprint: preview.fingerprint, allowMissing: true,
    missingKeys: preview.missingFiles.map(part => part.key) } });
  assert.deepEqual(settings.filePreflight.allowedMissingKeys, [filePartKey({ sku: 'B' })]);
  f.entries[1].driveFile.modifiedTime = 'two';
  const recovered = await f.check({ enforce: false });
  assert.equal(recovered.missingFiles.length, 0);
  assert.notEqual(recovered.fingerprint, available.fingerprint);
});

test('packing-only settings do not make endpoint and action file checks disagree', async () => {
  const f = fixture();
  const first = await f.check({ settings: { driveFolderIds: ['drive'], stlExtensions: ['stl', 'form'] }, enforce: false });
  const second = await f.check({ settings: { driveFolderIds: ['drive'], stlExtensions: ['stl', 'form'],
    cageFlags: { A: true }, recoverMissingParts: true, planning: { ignored: true } }, enforce: false });
  assert.equal(second.fingerprint, first.fingerprint);
});

test('current sheet own-file requirements reach pending recovery and invalidate an earlier file-check receipt', async () => {
  const f = fixture();
  const project = { id: 'sls-build-one', revision: 1, manifest: {
    preformBuilds: [{ parts: [{ sku: 'SAVED', quantity: 1 }] }],
  } };
  const settings = {};
  setPreformSheetFileRequirements(settings, new Map([['assembly', { hideOwnPickRow: true }], ['LIPS', {}]]));
  assert.deepEqual(settings.partFileRequirements, { ASSEMBLY: false, LIPS: true });
  f.service.getPendingPreformProjectParts = (_manifest, current) => {
    assert.equal(current.partFileRequirements.ASSEMBLY, false);
    return [{ sku: 'LIPS', quantity: 2 }];
  };
  assert.equal(projectPreflightParts(project, f.service, settings)[0]._preflightSaved, true);
  const first = await f.check({ operation: 'repack', project, settings, enforce: false });
  f.service.getPendingPreformProjectParts = () => [];
  const changed = { ...settings, partFileRequirements: { ASSEMBLY: true, LIPS: true } };
  const second = await f.check({ operation: 'repack', project, settings: changed, enforce: false });
  assert.notEqual(first.fingerprint, second.fingerprint);
});

test('a background task retains an accepted download-failure exclusion after replacing the failed task', async () => {
  const f = fixture();
  f.entries[1] = { ...f.entries[1], status: 'ready', driveFile: { id: 'B', name: 'B.stl', modifiedTime: 'one', size: '20' } };
  const original = await f.check({ enforce: false });
  f.previousTask = { status: 'failed', error: { code: 'PREFORM_FILES_CONFIRMATION_REQUIRED',
    preflight: { ...original, entries: original.entries.map(entry => entry.sku === 'B'
      ? { ...entry, status: 'missing', reason: 'Download failed' } : entry) } } };
  const acknowledgment = { fingerprint: original.fingerprint, allowMissing: true,
    missingKeys: [filePartKey({ sku: 'B' })] };
  const submission = {};
  await f.check({ settings: submission, acknowledgment });
  assert.deepEqual(submission.filePreflight.allowedMissingKeys, acknowledgment.missingKeys);
  f.previousTask = { status: 'running' };
  const execution = {};
  await f.check({ settings: execution, acknowledgment, acceptedPreflight: submission.filePreflight });
  assert.deepEqual(execution.filePreflight.allowedMissingKeys, acknowledgment.missingKeys);
  f.entries[1].driveFile.modifiedTime = 'two';
  await assert.rejects(f.check({ acknowledgment, acceptedPreflight: submission.filePreflight }),
    error => error.code === 'PREFORM_FILES_CONFIRMATION_REQUIRED');
});
