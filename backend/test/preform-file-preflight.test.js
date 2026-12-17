const test = require('node:test');
const assert = require('node:assert/strict');
const { filePartKey, createPreformFileCheck, normalizePreformFileCheck } = require('../preformFilePreflight');

const file = { id: 'source-A', name: 'A.stl', modifiedTime: '2026-12-16T12:00:00Z', size: '100' };
const part = (sku, extra = {}) => ({ key: filePartKey({ sku }), sku, title: sku, quantity: 2,
  orientationKey: sku, status: 'ready', driveFile: { ...file, id: `source-${sku}`, name: `${sku}.stl` }, ...extra });

test('file-check consent binds source metadata, quantities and operation scope independently of entry order', () => {
  const scope = { shop: 'one', operation: 'prepare', inputs: { b: 2, a: 1 } };
  const first = createPreformFileCheck({ scope, entries: [part('A'), part('B')] });
  const reordered = createPreformFileCheck({ scope: { inputs: { a: 1, b: 2 }, operation: 'prepare', shop: 'one' }, entries: [part('B'), part('A')] });
  assert.equal(first.fingerprint, reordered.fingerprint);
  for (const changed of [
    createPreformFileCheck({ scope: { ...scope, shop: 'two' }, entries: [part('A'), part('B')] }),
    createPreformFileCheck({ scope: { ...scope, operation: 'repack' }, entries: [part('A'), part('B')] }),
    createPreformFileCheck({ scope, entries: [part('A', { quantity: 3 }), part('B')] }),
    createPreformFileCheck({ scope, entries: [part('A', { driveFile: { ...file, modifiedTime: 'new' } }), part('B')] }),
  ]) assert.notEqual(first.fingerprint, changed.fingerprint);
});

test('a download failure retains its source fingerprint and exposes only the unavailable part', () => {
  const scope = { operation: 'prepare' };
  const first = createPreformFileCheck({ scope, entries: [part('A'), part('B')] });
  const failed = createPreformFileCheck({ scope, entries: [part('A'), part('B', { status: 'missing', reason: 'Transfer failed' })] });
  assert.equal(first.fingerprint, failed.fingerprint);
  assert.equal(failed.canProceed, false);
  assert.equal(failed.readyCount, 1);
  assert.deepEqual(failed.missingFiles.map(entry => entry.sku), ['B']);
  const missing = createPreformFileCheck({ scope, entries: [part('A'), part('B', { status: 'missing', driveFile: null })] });
  assert.notEqual(first.fingerprint, missing.fingerprint, 'a different lookup snapshot needs fresh consent');
});

test('new or stale orientations are deduplicated by current file and remain separate from missing files', () => {
  const first = part('A', { status: 'orientation_required', orientationStatus: 'stale' });
  const check = createPreformFileCheck({ entries: [first, { ...first, purpose: 'overstock', key: filePartKey({ sku: 'A', purpose: 'overstock' }) },
    part('B', { status: 'missing', driveFile: null }), part('C')] });
  assert.equal(check.checkedCount, 4);
  assert.equal(check.orientationRequiredCount, 1);
  assert.equal(check.orientationRequired[0].status, 'stale');
  assert.equal(check.missingCount, 1);
  assert.equal(check.readyCount, 1);
});

test('part keys distinguish overstock and custom files without exposing URL credentials', () => {
  assert.notEqual(filePartKey({ sku: 'A' }), filePartKey({ sku: 'A', purpose: 'overstock' }));
  assert.equal(filePartKey({ sku: 'a' }), filePartKey({ sku: ' A ' }));
  assert.equal(filePartKey({ sourceType: 'custom', customFileUrl: 'https://drive.google.com/file/d/abc/view' }),
    filePartKey({ sourceType: 'custom', orientationKey: `DRIVEFILE:${Buffer.from('abc').toString('hex').toUpperCase()}` }));
  assert.doesNotMatch(filePartKey({ sourceType: 'custom', customFileUrl: 'https://example.com?token=private' }), /private|https/);
});

test('an uploaded file identity overrides matching catalogue SKU, basename and stale orientation labels', () => {
  const uploaded = { sourceType: 'custom', sku: 'A', title: 'A.stl', orientationKey: 'A',
    driveFileId: 'catalogue-file-A', customFileUrl: 'https://drive.google.com/file/d/Upload_Case_1/view' };
  const expected = `DRIVEFILE:${Buffer.from('Upload_Case_1').toString('hex').toUpperCase()}`;
  assert.equal(JSON.parse(filePartKey(uploaded))[1], expected);
  assert.notEqual(filePartKey(uploaded), filePartKey({ sku: 'A' }));
  assert.notEqual(filePartKey(uploaded), filePartKey({ ...uploaded, customFileUrl: 'https://drive.google.com/file/d/Upload_Case_2/view' }));
  assert.equal(filePartKey(uploaded), filePartKey({ ...uploaded, sourceType: ' CUSTOM ', customFileUrl: 'https://drive.google.com/open?id=Upload_Case_1' }));
  const entry = createPreformFileCheck({ entries: [{ ...uploaded, quantity: 3, status: 'ready', driveFile: { id: 'Upload_Case_1', name: 'A.stl' } }] }).entries[0];
  assert.equal(entry.sku, ''); assert.equal(entry.orientationKey, expected); assert.equal(entry.quantity, 3);
  assert.notEqual(filePartKey({ sourceType: 'custom', title: 'A.stl', queueItemIds: [1] }),
    filePartKey({ sourceType: 'custom', title: 'A.stl', queueItemIds: [2] }));
});

test('worker normalization bounds data, rebuilds summaries and strips paths, tokens and unknown fields', () => {
  const original = createPreformFileCheck({ entries: [part('A', { status: 'missing', reason: 'Download denied' })] });
  const result = normalizePreformFileCheck({ ...original, entries: [{ ...original.entries[0],
    reason: 'Failed /private/tmp/secret/file.stl Bearer abcdefgh https://example.com?token=private&ok=1 controller-secret',
    localPath: '/private/tmp/secret', credentials: { password: 'private' } }], readyCount: 999,
    settings: { privateKey: 'private' } }, { redact: text => text.replaceAll('controller-secret', '[redacted]') });
  assert.equal(result.readyCount, 0);
  assert.equal(result.missingCount, 1);
  assert.doesNotMatch(JSON.stringify(result), /\/private\/tmp|abcdefgh|token=private|controller-secret|localPath|privateKey|password/);
  assert.match(result.missingFiles[0].reason, /\[local path\]/);
  for (const invalid of [null, [], {}, { ...original, fingerprint: 'bad' }, { ...original, entries: Array(10001).fill(part('A')) }]) {
    assert.equal(normalizePreformFileCheck(invalid), undefined);
  }
});
