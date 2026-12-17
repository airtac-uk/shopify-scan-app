const test = require('node:test');
const assert = require('node:assert/strict');
const { findFdmSlicedCandidates } = require('../fdmDriveFiles');

const sourceId = 'oriented-source-123';
const request = { fileId: sourceId, sku: 'SIDEWINDER-GLK', quantityPerPlate: 4, model: 'X1C' };
const file = (id, name, extra = {}) => ({ id: `candidate-${id}-123`, name, size: '1024',
  mimeType: 'application/octet-stream', trashed: false, ...extra });
function fixture(pages = [{ files: [] }]) {
  const calls = [], scopes = [];
  const options = {
    getAccessToken: async scope => { scopes.push(scope); return 'synthetic-test-token'; },
    fetchImpl: async (url, options) => {
      calls.push({ url: new URL(url), options });
      const data = pages[calls.length - 1];
      if (data instanceof Error) throw data;
      return { ok: data?.status == null || data.status < 400, json: async () => data };
    },
  };
  return { calls, scopes, options, search: extra => findFdmSlicedCandidates({ ...request, ...extra }, options) };
}

test('Drive candidate discovery searches accessible Shared Drives with a narrow read-only query and exact quantity', async () => {
  const f = fixture([{ files: [file('plain', 'SIDEWINDER-GLKx4.gcode.3mf'),
    file('model', 'SIDEWINDER-GLK-X1C-x4.gcode.3mf'), file('wrongmodel', 'SIDEWINDER-GLK-H2S-x4.gcode.3mf'),
    file('wrongcount', 'SIDEWINDER-GLKx40.gcode.3mf'), file('otherpart', 'SIDEWINDER-GLK-OTHERx4.gcode.3mf')] }]);
  const result = await f.search();
  assert.deepEqual(result.map(entry => entry.id), ['candidate-model-123', 'candidate-plain-123']);
  assert.equal(result[0].modelHint, 'X1C'); assert.equal(result[1].modelHint, null);
  assert.equal(result[0].quantityPerPlate, 4);
  assert.equal(result[0].sourceFileUrl, 'https://drive.google.com/file/d/candidate-model-123/view');
  assert.deepEqual(f.scopes, ['https://www.googleapis.com/auth/drive.readonly']);
  const { url, options } = f.calls[0];
  assert.equal(url.origin, 'https://www.googleapis.com');
  assert.equal(url.searchParams.get('q'), "trashed = false and name contains 'SIDEWINDER-GLK'");
  assert.equal(url.searchParams.get('corpora'), 'allDrives');
  assert.equal(url.searchParams.get('supportsAllDrives'), 'true');
  assert.equal(url.searchParams.get('includeItemsFromAllDrives'), 'true');
  assert.equal(url.searchParams.get('pageSize'), '100');
  assert.equal(options.headers.Authorization, 'Bearer synthetic-test-token');
  assert.equal(options.method, undefined); assert.equal(options.redirect, 'error');
  assert.equal(options.timeout, 15000); assert.equal(options.size, 2 * 1024 * 1024);
});

test('strict names accept case and explicit model suffixes but never loose quantity, SKU or printer guesses', async () => {
  const good = ['sidewinder-glkx4.GCODE.3MF', 'SIDEWINDER-GLK x4 X1C.gcode.3mf', 'SIDEWINDER-GLK_X1C_x4.gcode.3mf'];
  const bad = ['COPY-SIDEWINDER-GLKx4.gcode.3mf', 'SIDEWINDER-GLKx04.gcode.3mf', 'SIDEWINDER-GLKx4-old.gcode.3mf',
    'SIDEWINDER-GLKx4.3mf', 'SIDEWINDER-GLKx4.gcode', 'SIDEWINDER-GLKX1Cx4.gcode.3mf',
    'SIDEWINDER-GLK-H2D-x4-X1C.gcode.3mf', 'SIDEWINDER-GLKx4-H2D.gcode.3mf'];
  const f = fixture([{ files: [...good, ...bad].map((name, index) => file(String(index), name)) }]);
  const result = await f.search();
  assert.deepEqual(new Set(result.map(entry => entry.name)), new Set(good));
  const dots = fixture([{ files: [file('dot', 'PART.1x4.gcode.3mf'), file('wildcard', 'PARTX1x4.gcode.3mf')] }]);
  assert.deepEqual((await dots.search({ sku: 'PART.1' })).map(entry => entry.id), ['candidate-dot-123']);
});

test('trashed, oversized, empty, invalid, folder and original source entries are excluded', async () => {
  const name = 'SIDEWINDER-GLKx4.gcode.3mf';
  const f = fixture([{ files: [file('good', name), file('trashed', name, { trashed: true }),
    file('oversize', name, { size: String(100 * 1024 * 1024 + 1) }), file('empty', name, { size: '0' }),
    file('unknown', name, { size: undefined }), file('fraction', name, { size: '1.5' }),
    file('invalidid', name, { id: 'not/a/file' }), file('folder', name, { mimeType: 'application/vnd.google-apps.folder' }),
    file('source', name, { id: sourceId })] }]);
  assert.deepEqual((await f.search()).map(entry => entry.id), ['candidate-good-123']);
});

test('bounded pagination includes later matches, deduplicates file IDs and passes through cancellation', async () => {
  const candidate = file('same', 'SIDEWINDER-GLKx4.gcode.3mf');
  const f = fixture([{ files: [candidate], nextPageToken: 'next-page' }, { files: [candidate, file('later', 'SIDEWINDER-GLK-X1C-x4.gcode.3mf')] }]);
  const controller = new AbortController();
  assert.equal((await f.search({ signal: controller.signal })).length, 2);
  assert.equal(f.calls.length, 2); assert.equal(f.calls[1].url.searchParams.get('pageToken'), 'next-page');
  assert.equal(f.calls[1].options.signal, controller.signal);
});

test('search failure or incomplete results never masquerade as no sliced file being available', async () => {
  for (const pages of [[Error('network failure')], [{ status: 403 }], [{ incompleteSearch: true, files: [] }],
    [{ files: 'malformed' }], [{ nextPageToken: {} }],
    Array.from({ length: 3 }, () => ({ files: [], nextPageToken: 'another-page' }))]) {
    const f = fixture(pages);
    await assert.rejects(f.search(), error => ['FDM_DRIVE_SEARCH_UNAVAILABLE', 'FDM_DRIVE_SEARCH_INCOMPLETE'].includes(error.code));
    assert.ok(f.calls.length <= 3);
  }
  const f = fixture(); f.options.getAccessToken = async () => { throw Error('no credentials'); };
  await assert.rejects(f.search(), { code: 'FDM_DRIVE_SEARCH_UNAVAILABLE' });
  assert.equal(f.calls.length, 0);
});

test('excess matching candidates require an operator choice rather than silently discarding possibilities', async () => {
  const f = fixture([{ files: Array.from({ length: 13 }, (_, i) => file(String(i), 'SIDEWINDER-GLKx4.gcode.3mf')) }]);
  await assert.rejects(f.search(), { code: 'FDM_DRIVE_SEARCH_AMBIGUOUS', status: 409 });
  assert.equal(f.calls.length, 1);
});

test('invalid part, plate quantity and printer inputs do not open Drive', async () => {
  const f = fixture();
  for (const input of [{ sku: "PART' or trashed = true" }, { sku: '' }, { fileId: 'invalid/id' },
    { quantityPerPlate: 0 }, { quantityPerPlate: '4' }, { quantityPerPlate: 1001 }, { model: 'P1S' }]) {
    await assert.rejects(f.search(input), { code: 'FDM_DRIVE_SEARCH_INVALID', status: 422 });
  }
  assert.equal(f.calls.length, 0); assert.equal(f.scopes.length, 0);
});
