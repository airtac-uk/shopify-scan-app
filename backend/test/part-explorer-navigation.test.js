const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

function fixture({ compact = true, coarse = compact } = {}) {
  const events = new Map(), focus = [], scroll = [];
  function element(tag = 'div') {
    const node = { tag, value: '', dataset: {}, style: {}, attributes: {}, handlers: new Map(), children: [],
      addEventListener(name, handler) { this.handlers.set(name, handler); },
      setAttribute(name, value) { this.attributes[name] = value; },
      append(...children) { this.children.push(...children); },
      appendChild(child) { this.children.push(child); return child; },
    };
    Object.defineProperty(node, 'innerHTML', {
      set(value) { this.html = value; this.children = []; }, get() { return this.html || ''; },
    });
    return node;
  }
  const ids = Object.fromEntries(['putAwaySkuInput', 'putAwayLookupBtn', 'putAwayClearBtn', 'putAwaySpinner',
    'putAwayStatus', 'putAwayResults', 'partExplorerCatalogList', 'partExplorerBrowseBtn', 'partExplorerWorkspace', 'partExplorerDetails']
    .map(id => [id, element()]));
  function cageControls() {
    const found = [];
    function visit(node) {
      if (node.tag === 'input' && node.type === 'checkbox') found.push(node);
      for (const child of node.children || []) visit(child);
    }
    visit(ids.putAwayResults);
    return found;
  }
  const input = ids.putAwaySkuInput;
  input.value = 'SHIM'; input.focus = options => focus.push(options); input.select = () => {};
  input.blur = () => { input.blurred = true; };
  const details = ids.partExplorerDetails;
  details.scrollTop = 900; details.scrollIntoView = options => scroll.push(options);
  const classes = new Set();
  ids.partExplorerWorkspace.classList = { toggle(name, on) { if (on) classes.add(name); else classes.delete(name); } };
  const context = vm.createContext({ console, URL, Map, Set,
    setTimeout: () => 0, clearTimeout() {},
    window: { addEventListener() {}, location: {}, matchMedia: query => ({ matches: query.includes('min-width')
      ? !compact && !coarse : compact || query.includes('pointer: coarse') && coarse }) },
    document: { cookie: 'shop=fixture', body: { dataset: { enableHidScan: 'true' } },
      addEventListener: (name, handler) => events.set(name, handler),
      getElementById: id => ids[id] || null,
      createElement: element, createTextNode: text => ({ text }),
      querySelectorAll: selector => { assert.equal(selector, '[data-cage-sku]'); return cageControls().filter(node => node.dataset.cageSku); } },
    fetch: async () => ({ ok: true, json: async () => ({ success: true, item: { sku: 'SHIM', components: [] } }) }),
  });
  vm.runInContext(fs.readFileSync(path.join(__dirname, '../../frontend/public/js/putting-away.js'), 'utf8'), context);
  context.renderLocation = () => element('span');
  context.renderComponentList = () => element('div');
  context.updateSummary = () => {};
  context.fetchPartExplorerCatalog = () => {};
  vm.runInContext('partExplorerCatalogItems = [{ sku: "SHIM", title: "Adapter shims" }]', context);
  events.get('DOMContentLoaded')();
  return { context, ids, input, details, classes, focus, scroll, events,
    cage: () => cageControls()[0], selectedItem: () => vm.runInContext('scannedItems.values().next().value?.item', context) };
}

test('narrow selection reveals the selected part and keeps matches collapsed across loading rerenders', async () => {
  const f = fixture();
  await f.context.lookupSku('SHIM');
  assert(f.classes.has('is-catalog-collapsed'));
  assert.equal(f.ids.partExplorerBrowseBtn.textContent, 'Show matches');
  assert.equal(f.ids.partExplorerBrowseBtn.attributes['aria-expanded'], 'false');
  assert.equal(f.details.scrollTop, 0);
  assert.equal(f.input.blurred, true, 'The touchscreen keyboard must not obscure the selected details');
  assert.equal(f.focus.length, 0, 'Successful touch selection must not focus search again');
  assert.equal(f.scroll.length, 1);
  assert.equal(f.scroll[0].block, 'start');
  f.context.setLoading(false);
  assert(f.classes.has('is-catalog-collapsed'));
  f.ids.partExplorerBrowseBtn.handlers.get('click')();
  assert(!f.classes.has('is-catalog-collapsed'));
  assert.equal(f.ids.partExplorerBrowseBtn.attributes['aria-expanded'], 'true');
  f.ids.partExplorerBrowseBtn.handlers.get('click')();
  f.input.handlers.get('input')();
  assert(!f.classes.has('is-catalog-collapsed'), 'A fresh query reopens its matches');
});

test('wide selection keeps matches alongside details and returns scanner focus without moving the page', async () => {
  const f = fixture({ compact: false });
  await f.context.lookupSku('SHIM');
  assert(!f.classes.has('is-catalog-collapsed'));
  assert.equal(f.details.scrollTop, 0);
  assert.equal(f.scroll.length, 0);
  assert.equal(f.focus.length, 1);
  assert.equal(f.focus[0].preventScroll, true);
});

test('landscape tablet selection reveals details without bringing back the touchscreen keyboard', async () => {
  const f = fixture({ compact: false, coarse: true });
  await f.context.lookupSku('SHIM');
  assert(f.classes.has('is-catalog-collapsed'));
  assert.equal(f.input.blurred, true);
  assert.equal(f.focus.length, 0);
  assert.equal(f.scroll.length, 1);
  f.ids.partExplorerBrowseBtn.handlers.get('click')();
  assert(!f.classes.has('is-catalog-collapsed'), 'Tablet users can reopen Search results after selection');
});

test('HID scanning outside search still loads a part without reopening the touchscreen keyboard', async () => {
  const f = fixture();
  const handler = f.events.get('keydown');
  for (const key of ['S', 'H', 'I', 'M', 'Enter']) handler({ key, target: { tagName: 'SECTION' } });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.ids.putAwayStatus.dataset.type, 'success');
  assert.match(f.ids.putAwayStatus.textContent, /SHIM loaded/);
  assert.equal(f.input.blurred, true);
  assert.equal(f.focus.length, 0);
  assert(f.classes.has('is-catalog-collapsed'));
});

for (const compact of [true, false]) {
  test(`a completed ${compact ? 'compact' : 'wide'} lookup enables its actual small-part cage checkbox`, async () => {
    const f = fixture({ compact });
    await f.context.lookupSku('SHIM');
    assert.equal(f.cage().attributes['aria-label'], 'Cage small parts for SHIM');
    assert.equal(f.cage().disabled, false, 'A finished lookup must not leave its newly rendered checkbox disabled');
    assert.equal(f.ids.putAwayLookupBtn.disabled, false);
    assert.equal(f.ids.putAwayClearBtn.disabled, false);
    assert.equal(f.ids.putAwaySpinner.style.display, 'none');
  });
}

test('pending CAGE writes remain disabled after lookup loading clears and enable after the save completes', async () => {
  const f = fixture();
  await f.context.lookupSku('SHIM');
  let finishRead, finishSave;
  f.context.fetch = (_url, options) => new Promise(resolve => {
    if (options?.method === 'POST') finishSave = resolve;
    else finishRead = resolve;
  });
  const save = f.context.changeCageFlag(f.selectedItem(), true);
  assert.equal(f.cage().checked, true);
  assert.equal(f.cage().disabled, true);
  f.context.setLoading(false);
  assert.equal(f.cage().disabled, true, 'A sheet write owns its disabled state independently of lookup loading');
  finishRead({ ok: true, json: async () => ({ success: true, cage: { sku: 'SHIM', requiresCage: false, token: 'current' } }) });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(typeof finishSave, 'function');
  assert.equal(f.cage().disabled, true);
  finishSave({ ok: true, json: async () => ({ success: true, cage: { sku: 'SHIM', requiresCage: true } }) });
  await save;
  assert.equal(f.cage().checked, true);
  assert.equal(f.cage().disabled, false);
  assert.equal(f.ids.putAwayStatus.dataset.type, 'success');
});

test('a failed lookup leaves the previously selected cage control usable without rebuilding its details', async () => {
  const f = fixture();
  await f.context.lookupSku('SHIM');
  const oldControl = f.cage();
  f.context.fetch = async () => { throw new Error('Lookup connection failed'); };
  const failed = f.context.lookupSku('MISSING');
  assert.equal(oldControl.disabled, true);
  await failed;
  assert.equal(f.cage(), oldControl);
  assert.equal(oldControl.disabled, false);
  assert.equal(f.selectedItem().sku, 'SHIM');
  assert.equal(f.ids.putAwayStatus.dataset.type, 'error');
  assert.match(f.ids.putAwayStatus.textContent, /Lookup connection failed/);
});

for (const hasSelection of [false, true]) {
  test(`rendering ${hasSelection ? 'selected' : 'empty'} details cannot unlock another in-flight lookup`, async () => {
    const f = fixture();
    if (hasSelection) await f.context.lookupSku('SHIM');
    let finishLookup, requestCount = 0;
    f.context.fetch = () => { requestCount++; return new Promise(resolve => { finishLookup = resolve; }); };
    const lookup = f.context.lookupSku('NEXT');
    f.context.renderScannedItems();
    assert.equal(f.ids.putAwayLookupBtn.disabled, true);
    assert.equal(f.ids.putAwayClearBtn.disabled, true);
    if (hasSelection) assert.equal(f.cage().disabled, true);
    await f.context.lookupSku('DUPLICATE');
    assert.equal(requestCount, 1, 'An unrelated rerender must not allow concurrent lookups');
    finishLookup({ ok: true, json: async () => ({ success: true, item: { sku: 'NEXT', components: [] } }) });
    await lookup;
    assert.equal(f.cage().attributes['aria-label'], 'Cage small parts for NEXT');
    assert.equal(f.cage().disabled, false);
    assert.equal(f.ids.putAwayLookupBtn.disabled, false);
  });
}
