const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const frontend = path.join(__dirname, '../../frontend/public');
const source = fs.readFileSync(path.join(frontend, 'js/print-config.js'), 'utf8');

function deferred() {
  let resolve, reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

function fixture(name = 'FIXTURE.stl') {
  const elements = new Map();
  function element(id) {
    if (!elements.has(id)) elements.set(id, {
      hidden: id === 'printOrientationLoading' || id === 'printOrientationWorkspace',
      disabled: false, value: '', textContent: '', innerHTML: '', dataset: {}, style: {}, attributes: {},
      setAttribute(key, value) { this.attributes[key] = String(value); },
      removeAttribute(key) { delete this.attributes[key]; },
      querySelector: selector => element(`${id} ${selector}`),
    });
    return elements.get(id);
  }
  element('printOrientationSku').value = 'FIXTURE';
  const metadata = deferred(), bytes = deferred(), viewer = deferred();
  const downloadEntered = deferred(), viewerEntered = deferred();
  const requests = [], viewerCalls = [];
  const context = vm.createContext({
    console, URL, URLSearchParams,
    document: {
      addEventListener() {}, getElementById: element, querySelector: element, querySelectorAll: () => [],
    },
    window: {
      location: { href: 'http://fixture/print_config.html', search: '' },
      history: { replaceState() {} }, removeEventListener() {},
    },
    fetch: async (url, options = {}) => {
      requests.push({ url, method: options.method || 'GET' });
      if (url === '/api/print-queue/orientations/FIXTURE') return metadata.promise;
      assert.equal(url, '/api/print-queue/stl/FIXTURE/download?raw=1&preview=1');
      downloadEntered.resolve();
      return { ok: true, arrayBuffer: () => bytes.promise };
    },
    viewerStub: async (...args) => {
      viewerCalls.push(args); viewerEntered.resolve();
      await viewer.promise;
    },
  });
  vm.runInContext(source, context);
  vm.runInContext('createOrientationViewer = (...args) => viewerStub(...args);', context);
  const load = () => context.loadOrientationSku();
  const resolveMetadata = () => metadata.resolve({ ok: true, json: async () => ({
    success: true, driveFile: { id: 'fixture-file', name, modifiedTime: 'fixture-version' },
    orientation: null, status: 'missing',
  }) });
  const assertLoading = () => {
    assert.equal(element('printOrientationLoading').hidden, false);
    assert.ok(element('printOrientationLoadingText').textContent.trim());
    assert.equal(element('printOrientationCanvas').ariaBusy, 'true');
    assert.equal(element('printOrientationCanvas').style.visibility, 'hidden');
    assert.equal(element('printOrientationWorkspace').hidden, false);
    assert.equal(element('printOrientationSku').disabled, true);
    assert.equal(vm.runInContext('orientationLoading', context), true);
  };
  const assertFinished = () => {
    assert.equal(element('printOrientationLoading').hidden, true);
    assert.equal(element('printOrientationCanvas').ariaBusy, 'false');
    assert.equal(element('printOrientationSku').disabled, false);
    assert.equal(vm.runInContext('orientationLoading', context), false);
    assert.ok(requests.every(request => request.method === 'GET'), 'loading never writes settings or starts work');
  };
  return { context, element, requests, viewerCalls, metadata, bytes, viewer,
    downloadEntered, viewerEntered, load, resolveMetadata, assertLoading, assertFinished };
}

test('orientation markup includes an initially hidden loading status and a text element', () => {
  const html = fs.readFileSync(path.join(frontend, 'print_config.html'), 'utf8');
  const overlay = html.match(/<[^>]+\bid="printOrientationLoading"[^>]*>/)?.[0];
  assert.ok(overlay);
  assert.match(overlay, /\bhidden(?:\s|=|>)/);
  assert.match(html, /\bid="printOrientationLoadingText"/);
});

for (const extension of ['stl', '3mf', 'form']) {
  test(`${extension.toUpperCase()} loading remains visible through lookup, download and viewer creation, then clears`, async () => {
    const f = fixture(`FIXTURE.${extension}`);
    assert.equal(f.element('printOrientationLoading').hidden, true);
    const loading = f.load();
    f.assertLoading();
    const stage = () => f.element('printOrientationLoadingText').textContent;
    const lookupStage = stage();
    f.resolveMetadata();
    await f.downloadEntered.promise;
    f.assertLoading();
    assert.equal(f.element('printOrientationLoadingFile').textContent, `FIXTURE.${extension}`);
    const downloadStage = stage();
    f.bytes.resolve(new ArrayBuffer(8));
    await f.viewerEntered.promise;
    f.assertLoading();
    assert.equal(new Set([lookupStage, downloadStage, stage()]).size, 3);
    assert.equal(f.viewerCalls.length, 1);
    assert.equal(f.viewerCalls[0][2], `FIXTURE.${extension}`);
    f.viewer.resolve();
    await loading;
    f.assertFinished();
    assert.equal(f.element('printOrientationCanvas').style.visibility, '');
    if (extension === 'form') {
      assert.equal(f.element('printOrientationSaveBtn').disabled, true, 'FORM retains its embedded orientation');
      assert.equal(f.element('printOrientationResetBtn').disabled, true);
    }
  });
}

for (const stage of ['lookup', 'download', 'viewer']) {
  test(`a ${stage} failure clears the loading state and allows another lookup`, async () => {
    const f = fixture();
    const loading = f.load();
    f.assertLoading();
    if (stage === 'lookup') f.metadata.reject(new Error('Fixture lookup failed'));
    else {
      f.resolveMetadata();
      await f.downloadEntered.promise;
      f.assertLoading();
      if (stage === 'download') f.bytes.reject(new Error('Fixture download failed'));
      else {
        f.bytes.resolve(new ArrayBuffer(8));
        await f.viewerEntered.promise;
        f.assertLoading();
        f.viewer.reject(new Error('Fixture viewer failed'));
      }
    }
    await loading;
    f.assertFinished();
    assert.equal(f.element('printOrientationCanvas').style.visibility, 'hidden');
    assert.equal(f.element('printOrientationSaveBtn').disabled, true);
    assert.equal(f.element('printOrientationViewerStatus').dataset.type, 'error');
  });
}
