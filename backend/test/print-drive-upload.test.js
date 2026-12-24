const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const crypto = require('node:crypto');
const source = fs.readFileSync(path.join(__dirname, '../preformBuildService.js'), 'utf8');
const content = Buffer.from('solid upload\nendsolid upload');
const checksum = crypto.createHash('md5').update(content).digest('hex');
const uploaded = { id: 'native-upload-id', name: 'part.stl', size: String(content.length), md5Checksum: checksum, modifiedTime: 'v1', webViewLink: 'https://drive.google.com/file/d/native-upload-id/view', appProperties: { printQueueUpload: 'true' } };

function fixture({ existing = [], failStart = false, badChecksum = false, badSession = false, fileName = 'part.stl' } = {}) {
  const calls = [];
  const private_key = crypto.generateKeyPairSync('rsa', { modulusLength: 1024, privateKeyEncoding: { type: 'pkcs8', format: 'pem' }, publicKeyEncoding: { type: 'spki', format: 'pem' } }).privateKey;
  const response = (data, status = 200, headers = {}) => ({ ok: status < 400, status, headers: new Map(Object.entries(headers)), json: async () => data });
  const fetch = async (url, options = {}) => {
    calls.push({ url, ...options });
    const parsed = new URL(url);
    if (url === 'https://oauth2.googleapis.com/token') {
      const assertion = options.body.get('assertion');
      const payload = JSON.parse(Buffer.from(assertion.split('.')[1], 'base64url'));
      return response({ access_token: payload.scope.includes('drive.file') ? 'write-token' : 'read-token', expires_in: 3600 });
    }
    if (parsed.pathname === '/drive/v3/files') return response({ files: existing });
    if (parsed.searchParams.get('uploadType') === 'resumable' && options.method === 'POST') {
      assert.equal(options.headers.Authorization, 'Bearer write-token');
      if (failStart) return response({ error: { errors: [{ reason: 'storageQuotaExceeded' }], message: 'Quota exceeded' } }, 403);
      return response({}, 200, { location: badSession ? 'https://untrusted.example/upload' : 'https://www.googleapis.com/upload-session' });
    }
    if (parsed.pathname === '/upload-session') {
      assert.equal(options.method, 'PUT'); assert.equal(options.headers.Authorization, 'Bearer write-token');
      assert.deepEqual(options.body, content); assert.equal(options.headers['Content-Length'], String(content.length));
      return response({ ...uploaded, md5Checksum: badChecksum ? 'wrong' : checksum });
    }
    if (parsed.pathname.endsWith('/native-upload-id')) return response({ ...uploaded, name: fileName });
    throw new Error(`Unexpected request: ${url}`);
  };
  const context = vm.createContext({ Buffer, URL, URLSearchParams, __dirname: path.join(__dirname, '..'), console: { info() {}, warn() {} },
    process: { env: { GOOGLE_SERVICE_ACCOUNT_JSON: JSON.stringify({ client_email: 'fixture@example.invalid', private_key }), PREFORM_VERBOSE_LOGS: '0', PREFORM_LOG_FULL_RESPONSES: '0' } }, module: { exports: {} },
    require: (name) => name === './preformProgress' ? require('../preformProgress')
      : name === './preformNativeValidation' ? require('../preformNativeValidation')
      : name === './preformPackingValidation' ? require('../preformPackingValidation')
      : name === './preformCaging' ? require('../preformCaging')
      : name === './preformNativeCage' ? require('../preformNativeCage')
      : name === './preformCageTopUp' ? require('../preformCageTopUp')
      : name === './preformCagePolicy' ? require('../preformCagePolicy')
      : name === './preformPartMetrics' ? require('../preformPartMetrics')
      : name === './preformModelImporter' ? require('../preformModelImporter')
      : name === './preformCandidatePlanner' ? require('../preformCandidatePlanner')
      : name === './preformFilePreflight' ? require('../preformFilePreflight')
      : name === './preformBuildNames' ? require('../preformBuildNames')
        : name === 'node-fetch' ? fetch : name === './pickListService' ? { normalizeSku: (s) => String(s || '').trim().toUpperCase() } : name === './preformProjects' ? require('../preformProjects') : name === './printQueueService' ? require('../printQueueService') : require(name),
  });
  vm.runInContext(source, context);
  return { calls, service: context.module.exports,
    upload: () => context.module.exports.uploadPrintModelToDrive({ fileName: 'part.stl', buffer: content, folderId: 'shared-folder', uploadId: 'upload-reference', shop: 'fixture-shop' }) };
}

test('Drive uploads use a separate write-scoped token and verify the complete file checksum', async () => {
  const f = fixture();
  const result = await f.upload(); assert.equal(result.id, uploaded.id);
  const tokens = f.calls.filter((call) => call.url === 'https://oauth2.googleapis.com/token');
  assert.equal(tokens.length, 2);
  const scopes = tokens.map((call) => JSON.parse(Buffer.from(call.body.get('assertion').split('.')[1], 'base64url')).scope);
  assert.equal(scopes[0], 'https://www.googleapis.com/auth/drive.readonly');
  assert.match(scopes[1], /drive\.file/);
  const start = f.calls.find((call) => call.method === 'POST' && call.url.includes('uploadType=resumable'));
  const metadata = JSON.parse(start.body); assert.deepEqual(metadata.parents, ['shared-folder']);
  assert.equal(metadata.appProperties.printQueueUpload, 'true'); assert.equal(metadata.appProperties.printUploadId, 'upload-reference');
  assert.equal(metadata.appProperties.printUploadShop.length, 64);
});

test('retrying a completed Drive upload finds its checksum and does not upload another file', async () => {
  const f = fixture({ existing: [uploaded] });
  assert.equal((await f.upload()).id, uploaded.id);
  assert.equal(f.calls.some((call) => call.url.includes('/upload/')), false);
});

test('Drive retry identifiers cannot silently reuse different file content', async () => {
  const f = fixture({ existing: [{ ...uploaded, md5Checksum: 'different' }] });
  await assert.rejects(f.upload(), /different file contents/);
});

test('Drive quota, invalid session destinations and incomplete checksums return actionable errors', async () => {
  for (const [options, message] of [
    [{ failStart: true }, /Shared Drive folder/],
    [{ badChecksum: true }, /verify the complete uploaded file/],
    [{ badSession: true }, /invalid upload session/],
  ]) {
    const f = fixture(options); await assert.rejects(f.upload(), message);
    assert.equal(f.calls.some((call) => call.url.includes('untrusted.example')), false);
  }
});

test('custom uploads never replace catalog SKU files but remain available by their exact Drive file key', async () => {
  const f = fixture({ existing: [uploaded] });
  assert.equal(await f.service.getDriveModelFileForSku('part'), null);
  const key = `DRIVEFILE:${Buffer.from(uploaded.id).toString('hex').toUpperCase()}`;
  assert.equal((await f.service.getDriveModelFileForSku(key)).id, uploaded.id);
});

for (const fileName of ['part.step', 'part.STP']) {
  test(`the original ${fileName} remains downloadable even with legacy STL-only library settings`, async () => {
    const f = fixture({ fileName });
    const key = `DRIVEFILE:${Buffer.from(uploaded.id).toString('hex').toUpperCase()}`;
    const result = await f.service.getDriveModelFileForSku(key, { stlExtensions: 'stl' });
    assert.equal(result.id, uploaded.id); assert.equal(result.name, fileName);
  });
}
