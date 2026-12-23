'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const frontend = filename => fs.readFileSync(path.join(__dirname, '../../frontend/public', filename), 'utf8');
const queueSource = frontend('js/print-queue.js');
const previewSource = frontend('js/print-model-preview.js');
const part = { id: 1, sku: 'PART', sourceType: 'catalog', quantity: 1,
  childItems: [{ sku: 'SMALL', quantity: 2, preformBuildExcluded: true }] };

function queue(key) {
  const context = vm.createContext({
    URL, document: { body: { dataset: { printQueueKey: key } }, addEventListener() {} },
    window: { localStorage: { getItem: () => null } },
  });
  vm.runInContext(queueSource, context);
  return {
    render: item => context.renderQueueCard(item),
    putAway: item => context.getPutAwayPartsForItem(item),
  };
}

for (const key of ['sls', 'fdm']) {
  test(`${key} cards have lazy parent and sub-SKU previews in every stage`, () => {
    const page = frontend(key === 'sls' ? 'print_queue.html' : 'fdm_print_queue.html');
    assert.match(page, /print-model-preview\.js[\s\S]*print-queue\.js/);
    const { render } = queue(key);
    const stages = key === 'sls' ? ['needs_printed', 'in_build', 'pre_dye', 'post_dye', 'complete']
      : ['needs_printed', 'in_build', 'complete'];
    for (const stageKey of stages) {
      const html = render({ ...part, stageKey });
      assert.match(html, /data-print-preview="PART"/);
      assert.match(html, /data-print-preview="SMALL"/);
      assert.doesNotMatch(html, /<canvas|\?preview=1/);
    }
  });
}

test('assemblies with no parent model open the first model-bearing child', () => {
  const { render, putAway } = queue('sls');
  const job = { ...part, stageKey: 'complete', requiresModelFile: false,
    childItems: [{ sku: 'HIDDEN', requiresModelFile: false }, { sku: 'SMALL' }] };
  const html = render(job);
  assert.doesNotMatch(html, /data-print-preview="(?:PART|HIDDEN)"/);
  assert.match(html, /print-queue-card__foot[\s\S]*data-print-preview="SMALL"/);
  assert.deepEqual(Array.from(putAway(job), row => row.previewKey), ['', '', 'SMALL']);
});

test('custom models use the case-sensitive Drive ID even when an identically named SKU exists', () => {
  const { render, putAway } = queue('sls');
  const job = { ...part, sourceType: 'custom', stageKey: 'complete', customFileName: 'PART.stl',
    customFileUrl: 'https://drive.google.com/file/d/Ab_c-123/view' };
  const html = render(job);
  assert.match(html, /data-print-preview="DRIVEFILE:41625F632D313233" data-preview-label="PART.stl"/);
  assert.doesNotMatch(html, /data-print-preview="(?:PART|SMALL)"/);
  assert.equal(putAway(job)[0].previewKey, 'DRIVEFILE:41625F632D313233');
  assert.doesNotMatch(render({ ...job, customFileUrl: '' }), /data-print-preview=/);
  for (const ext of ['3mf', 'stp', 'step']) {
    assert.doesNotMatch(render({ ...job, customFileName: 'PART.' + ext }), /data-print-preview=/);
  }
});

function viewer() {
  let now = 0, parses = 0, bytes = 1024;
  const calls = [], renders = [], destroyed = [], listeners = {};
  const document = { cookie: 'shop=one', addEventListener(name, callback) { listeners[name] = callback; } };
  class STLLoader {
    parse() {
      parses++;
      return { center() {}, computeVertexNormals() {}, computeBoundingSphere() {},
        attributes: { position: { array: { byteLength: bytes } } }, boundingSphere: { radius: 1 } };
    }
  }
  const context = vm.createContext({
    document, window: document, TextDecoder, Date: { now: () => now },
    fetch: url => {
      calls.push(url);
      return api.response();
    },
    fixtureImport: async () => ({ STLLoader, createPrintPreviewRenderer({ canvas }) {
      renders.push(canvas);
      return { destroy() { destroyed.push(canvas); } };
    } }),
  });
  // Supply local stand-ins for the dynamically loaded Three modules.
  vm.runInContext(previewSource.replaceAll('import(', 'fixtureImport('), context);
  const viewer = vm.runInContext('PrintModelPreview', context);
  const api = {
    calls, renders, destroyed, listeners, document,
    get parses() { return parses; },
    advance: ms => { now += ms; },
    setBytes: size => { bytes = size; },
    response: async () => ({ ok: true, headers: { get: name => name === 'X-Print-Orientation-Applied' ? 'true' : null },
      arrayBuffer: async () => {
        const stl = new ArrayBuffer(134);
        new DataView(stl).setUint32(80, 1, true);
        return stl;
      } }),
    show(...keys) {
      const rows = keys.map(key => ({
        dataset: { stlPreviewSku: key }, canvas: { isConnected: true }, status: { dataset: {} },
        querySelector(sel) { return sel === 'canvas' ? this.canvas : this.status; },
      }));
      viewer.showPutAway({ querySelectorAll: () => rows });
      return rows;
    },
    close: viewer.clearPutAway,
  };
  return api;
}
const settle = () => new Promise(resolve => setImmediate(resolve));

test('concurrent views share the parsed mesh, but closed views cannot mount and renderers are released', async () => {
  const f = viewer();
  const [closed] = f.show('A/B');
  const [a, b] = f.show('a/b', 'A/B');
  await settle();
  assert.deepEqual(f.calls, ['/api/print-queue/stl/A%2FB/download?preview=1']);
  assert.equal(f.parses, 1);
  assert.deepEqual(f.renders, [a.canvas, b.canvas]);
  assert.equal(closed.canvas.hidden, true);
  assert.match(a.status.textContent, /Saved orientation/);
  f.close();
  assert.deepEqual(f.destroyed, [a.canvas, b.canvas]);
  f.show('A/B'); await settle();
  assert.equal(f.parses, 1);
});

test('cached meshes expire, respect shop changes, and refresh after orientation saves or manual refresh', async () => {
  const f = viewer();
  f.show('A'); await settle();
  f.advance(300001);
  f.show('A'); await settle();
  f.listeners.storage({ key: 'printModelOrientationUpdatedAt' });
  f.show('A'); await settle();
  f.listeners.click({ target: { closest: sel => sel === '#printQueueRefreshBtn' } });
  f.show('A'); await settle();
  f.document.cookie = 'shop=two';
  f.show('A'); await settle();
  assert.equal(f.calls.length, 5);
});

test('the browser memory budget evicts least recently used geometry', async () => {
  const f = viewer();
  f.setBytes(30 * 1024 * 1024);
  for (const sku of ['A', 'B', 'A', 'C', 'A', 'B']) { f.show(sku); await settle(); }
  assert.equal(f.calls.length, 4);
  assert.equal(f.parses, 4);
});

test('a missing or invalid model can be retried without reloading the queue', async () => {
  const f = viewer();
  const valid = f.response;
  f.response = async () => ({ ok: false, status: 404 });
  const [missing] = f.show('A'); await settle();
  assert.equal(missing.status.dataset.type, 'error');
  f.response = async () => ({ ...await valid(), arrayBuffer: async () => new ArrayBuffer(10) });
  const [bad] = f.show('A'); await settle();
  assert.equal(bad.status.dataset.type, 'error');
  f.response = async () => ({ ...await valid(), arrayBuffer: async () => new TextEncoder().encode('     solid' + ' '.repeat(100)).buffer });
  const [invalidHeader] = f.show('A'); await settle();
  assert.equal(invalidHeader.status.dataset.type, 'error');
  f.response = valid;
  const [ok] = f.show('A'); await settle();
  assert.equal(ok.status.dataset.type, 'ready');
  assert.equal(f.parses, 1);
});
