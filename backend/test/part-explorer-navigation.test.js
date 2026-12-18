const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

function fixture({ compact = true } = {}) {
  const events = new Map(), focus = [], scroll = [];
  const element = () => ({ value: '', dataset: {}, style: {}, attributes: {}, handlers: new Map(),
    addEventListener(name, handler) { this.handlers.set(name, handler); },
    setAttribute(name, value) { this.attributes[name] = value; },
  });
  const ids = Object.fromEntries(['putAwaySkuInput', 'putAwayLookupBtn', 'putAwayClearBtn', 'putAwaySpinner',
    'putAwayStatus', 'partExplorerCatalogList', 'partExplorerBrowseBtn', 'partExplorerWorkspace', 'partExplorerDetails']
    .map(id => [id, element()]));
  const input = ids.putAwaySkuInput;
  input.value = 'SHIM'; input.focus = options => focus.push(options); input.select = () => {};
  input.blur = () => { input.blurred = true; };
  const details = ids.partExplorerDetails;
  details.scrollTop = 900; details.scrollIntoView = options => scroll.push(options);
  const classes = new Set();
  ids.partExplorerWorkspace.classList = { toggle(name, on) { if (on) classes.add(name); else classes.delete(name); } };
  const context = vm.createContext({ console, URL, Map, Set,
    setTimeout: () => 0, clearTimeout() {},
    window: { addEventListener() {}, location: {}, matchMedia: query => ({ matches: query.includes('min-width') ? !compact : compact }) },
    document: { cookie: 'shop=fixture', body: { dataset: { enableHidScan: 'true' } },
      addEventListener: (name, handler) => events.set(name, handler),
      getElementById: id => ids[id] || null },
    fetch: async () => ({ ok: true, json: async () => ({ success: true, item: { sku: 'SHIM', components: [] } }) }),
  });
  vm.runInContext(fs.readFileSync(path.join(__dirname, '../../frontend/public/js/putting-away.js'), 'utf8'), context);
  context.renderScannedItems = () => {};
  context.fetchPartExplorerCatalog = () => {};
  vm.runInContext('partExplorerCatalogItems = [{ sku: "SHIM", title: "Adapter shims" }]', context);
  events.get('DOMContentLoaded')();
  return { context, ids, input, details, classes, focus, scroll, events };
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
