const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const source = fs.readFileSync(path.join(__dirname, '../../frontend/public/js/print-queue.js'), 'utf8');

function fixture() {
  let now = Date.parse('2026-12-14T12:00:00Z');
  let buttons = [];
  const timers = [];
  const holds = new Map();
  const requests = [];
  const serverQueue = [{ id: 1, sku: 'EXISTING', sourceType: 'catalog', title: 'Existing job', quantity: 1,
    stageKey: 'needs_printed', childItems: [] }];
  let nextId = 2;
  const search = { value: 'GLK-MP5' };
  const status = { textContent: '', dataset: {} };
  let html = '';
  const catalog = {
    get innerHTML() { return html; },
    set innerHTML(value) {
      html = value;
      buttons = [...String(value).matchAll(/<button\b([^>]*data-print-add-sku="([^"]+)"[^>]*)>/g)]
        .map(([, attributes, sku]) => ({
          disabled: /\bdisabled\b/.test(attributes),
          getAttribute: name => name === 'data-print-add-sku' ? sku : null,
        }));
    },
  };
  const response = (data, ok = true) => ({ ok, json: async () => data });
  const context = vm.createContext({
    console, URL, URLSearchParams, Map, Set,
    Date: class FixtureDate extends Date { static now() { return now; } },
    document: {
      body: { dataset: { printQueueKey: 'sls' } }, addEventListener() {},
      getElementById: id => ({ printCatalogList: catalog, printCatalogSearch: search, printQueueStatus: status })[id] || null,
      querySelectorAll: selector => selector === '[data-print-add-sku]' ? buttons : [],
    },
    window: {
      location: { origin: 'http://catalog.fixture', search: '' },
      localStorage: { getItem: () => null },
      setTimeout: (callback, delay) => { timers.push({ callback, at: now + delay }); },
    },
    fetch: async (url, options = {}) => {
      const pathname = new URL(url, 'http://catalog.fixture').pathname;
      const body = options.body ? JSON.parse(options.body) : null;
      const queueSnapshot = JSON.parse(JSON.stringify(serverQueue));
      requests.push({ pathname, method: options.method || 'GET', body,
        ...(pathname === '/api/print-queue/preform-build' ? { preparedIds: queueSnapshot.map(item => item.id) } : {}) });
      const held = holds.get(pathname);
      if (held) {
        holds.delete(pathname);
        await held.promise;
        if (held.fail) return response({ success: false, error: 'Queue temporarily unavailable' }, false);
      }
      if (pathname === '/api/print-catalog') return response({ success: true, items: [
        { sku: 'GLK-MP5', typeRaw: 'ADAPTER', title: 'GLK/AAP-01 to MP5 HPA Adapter', rsq: 20 },
        { sku: 'OTHER-ADAPTER', typeRaw: 'ADAPTER', title: 'Another adapter', rsq: 10 },
      ] });
      if (pathname === '/api/print-queue/catalog') {
        const item = { id: nextId++, sku: body.sku, sourceType: 'catalog', title: body.sku,
          quantity: body.quantity, queueKey: body.queueKey, stageKey: 'needs_printed', childItems: [] };
        serverQueue.push(item);
        return response({ success: true, createdCount: 1, createdPartCount: 1, createdItems: [item] });
      }
      if (pathname === '/api/print-queue') return response({ success: true, items: queueSnapshot });
      if (pathname === '/api/print-queue/preform-build') return response({ success: true,
        manifest: { missingFiles: [], skippedCustomItems: [], modelInstanceCount: queueSnapshot.length } });
      return response({ success: true, items: [], requirements: [], projects: [] });
    },
  });
  vm.runInContext(source, context);
  return {
    requests, status,
    run: code => vm.runInContext(code, context),
    button: sku => buttons.find(button => button.getAttribute('data-print-add-sku') === sku),
    hold(pathname, { fail = false } = {}) {
      let finish;
      const promise = new Promise(resolve => { finish = resolve; });
      holds.set(pathname, { promise, fail });
      return finish;
    },
    search(value) { search.value = value; vm.runInContext('renderCatalog()', context); },
    advance(milliseconds) {
      now += milliseconds;
      for (const timer of timers.splice(0)) {
        if (timer.at <= now) timer.callback();
        else timers.push(timer);
      }
    },
  };
}

test('catalogue quantities are accepted during a poll and survive its older queue response', async () => {
  const f = fixture();
  await f.run('fetchPrintQueue({ silent: true, includeCatalog: true })');
  assert.ok(f.button('GLK-MP5'));
  assert.equal(f.button('GLK-MP5').disabled, false);

  for (const options of ['{ includeCatalog: true }', '{ silent: true, includeCatalog: false }']) {
    const finish = f.hold('/api/print-queue');
    const refresh = f.run(`fetchPrintQueue(${options})`);
    assert.equal(f.button('GLK-MP5').disabled, false);
    finish();
    await refresh;
    assert.equal(f.run('printQueueLoading'), false);
    assert.equal(f.button('GLK-MP5').disabled, false);
  }

  const finish = f.hold('/api/print-queue');
  const polling = f.run('fetchPrintQueue({ silent: true })');
  await f.run('addCatalogSkuToQueue("GLK-MP5", 7)');
  const addition = f.requests.find(request => request.pathname === '/api/print-queue/catalog');
  assert.deepEqual(addition.body, { sku: 'GLK-MP5', quantity: 7, queueKey: 'sls' });
  assert.equal(f.run('printQueueItems.find(item => item.sku === "GLK-MP5").quantity'), 7);
  assert.equal(f.run('printQueueLoading'), true);
  finish();
  await polling;
  assert.equal(f.run('printQueueLoading'), false);
  assert.equal(f.run('printQueueItems.find(item => item.sku === "GLK-MP5").quantity'), 7);
  assert.equal(f.requests.filter(request => request.pathname === '/api/print-queue/catalog').length, 1);
});

test('a failed refresh restores catalogue controls so the operator can try again', async () => {
  const f = fixture();
  await f.run('fetchPrintQueue({ silent: true, includeCatalog: true })');
  const finish = f.hold('/api/print-queue', { fail: true });
  const refresh = f.run('fetchPrintQueue({ silent: true })');
  assert.equal(f.button('GLK-MP5').disabled, false);
  finish();
  await refresh;
  assert.match(f.status.textContent, /Queue temporarily unavailable/);
  assert.equal(f.run('printQueueLoading'), false);
  assert.equal(f.button('GLK-MP5').disabled, false);
});

test('catalogue additions remain independent of an active PreForm preparation', async () => {
  const f = fixture();
  await f.run('fetchPrintQueue({ silent: true, includeCatalog: true })');
  const finish = f.hold('/api/print-queue/preform-build');
  const preparing = f.run('preparePreformBuild()');
  assert.equal(f.run('printQueueLoading'), true);
  assert.equal(f.button('GLK-MP5').disabled, false);
  await f.run('addCatalogSkuToQueue("GLK-MP5", 12)');
  assert.equal(f.run('printQueueLoading'), true);
  assert.equal(f.run('printQueueItems.find(item => item.sku === "GLK-MP5").quantity'), 12);
  await f.run('preparePreformBuild()');
  const preparations = f.requests.filter(request => request.pathname === '/api/print-queue/preform-build');
  assert.equal(preparations.length, 1);
  assert.deepEqual(preparations[0].body, { moveToInBuild: true, queueKey: 'sls' });
  assert.deepEqual(preparations[0].preparedIds, [1]);
  const addition = f.requests.find(request => request.pathname === '/api/print-queue/catalog');
  assert.deepEqual(addition.body, { sku: 'GLK-MP5', quantity: 12, queueKey: 'sls' });
  finish();
  await preparing;
  assert.equal(f.run('printQueueLoading'), false);
  assert.equal(f.run('printQueueItems.find(item => item.sku === "GLK-MP5").stageKey'), 'needs_printed');
  assert.equal(f.run('printQueueItems.find(item => item.sku === "GLK-MP5").quantity'), 12);
  assert.equal(f.requests.filter(request => request.pathname === '/api/print-queue/preform-build').length, 1);
});

test('an in-flight add prevents duplicate submissions and keeps only recent-success feedback disabled until expiry', async () => {
  const f = fixture();
  await f.run('fetchPrintQueue({ silent: true, includeCatalog: true })');
  f.search('adapter');
  const finish = f.hold('/api/print-queue/catalog');
  const adding = f.run('addCatalogSkuToQueue("GLK-MP5", 2)');
  assert.equal(f.button('GLK-MP5').disabled, true);
  assert.equal(f.button('OTHER-ADAPTER').disabled, true);
  assert.equal(f.run('printQueueLoading'), false);
  await f.run('addCatalogSkuToQueue("GLK-MP5", 2)');
  assert.equal(f.requests.filter(request => request.pathname === '/api/print-queue/catalog').length, 1);
  finish();
  await adding;
  assert.equal(f.run('printQueueLoading'), false);
  assert.equal(f.button('GLK-MP5').disabled, true);
  assert.equal(f.button('OTHER-ADAPTER').disabled, false);

  await f.run('fetchPrintQueue({ silent: true })');
  assert.equal(f.button('GLK-MP5').disabled, true);
  assert.equal(f.button('OTHER-ADAPTER').disabled, false);
  f.advance(3551);
  assert.equal(f.button('GLK-MP5').disabled, false);
  assert.equal(f.button('OTHER-ADAPTER').disabled, false);
});
