const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const Database = require('better-sqlite3');
const { createPartStageNoteStore } = require('../partStageNotes');
const { normalizeSku, buildPutAwaySkuLookup, buildPickListForOrder } = require('../pickListService');

const skuMap = new Map([
  ['TOP', { sku: 'TOP', pickType: 'RACKED', note: '2pcs', components: ['PIN'], componentItems: [{ sku: 'PIN' }] }],
  ['PIN', { sku: 'PIN', pickType: 'DESK ITEM', hideOwnPickRow: true, components: [] }],
  ['KIT', { sku: 'KIT', components: [] }],
]);
const notes = { build: 'Fit <both> pins\nCheck the cover', shipping: 'Pack flat', qc: 'Inspect finish' };
const empty = { build: '', shipping: '', qc: '' };

test('Part Explorer saves only known SKUs for authenticated staff and reloads the notes separately from the sheet', async t => {
  const db = new Database(':memory:');
  t.after(() => db.close());
  const source = fs.readFileSync(path.join(__dirname, '../routes.js'), 'utf8');
  const handlers = new Map();
  const sheet = async () => ({ skuMap });
  const context = vm.createContext({
    router: { post: (url, fn) => handlers.set(url, fn) },
    sessionsStore: { ...createPartStageNoteStore(db), get: shop => shop === 'shop-a' && {} },
    normalizeSku, buildPutAwaySkuLookup, fetchPickListSheet: sheet, fetchPickListSheetWithSecondaryLocations: sheet,
    sendAuthRequired: res => res.status(401).json({ success: false }),
  });
  vm.runInContext(source.slice(source.indexOf('function resolveAuthenticatedRequest('),
    source.indexOf('function hasWholesaleAdapterBuiltNote(')), context);
  vm.runInContext(source.slice(source.indexOf("router.post('/api/parts/:sku/stage-notes'"),
    source.indexOf("router.get('/api/order-tracker/:token'")), context);

  async function call(url, { sku = 'top', cookies = { shop: 'shop-a', userId: 'staff' } } = {}) {
    const res = { code: 200, status(n) { this.code = n; return this; }, json(data) { this.data = data; } };
    await handlers.get(url)({ params: { sku }, cookies, body: { sku, notes, expected: empty } }, res);
    return res;
  }
  const save = '/api/parts/:sku/stage-notes';
  assert.equal((await call(save, { cookies: {} })).code, 401);
  assert.equal((await call(save, { cookies: { shop: 'shop-a' } })).code, 401);
  assert.equal((await call(save, { sku: 'MISSING' })).code, 404);
  assert.deepEqual((await call('/api/put-away-sku')).data.item.stageNotes, empty);
  assert.deepEqual((await call(save)).data.stageNotes, notes);
  const { item } = (await call('/api/put-away-sku')).data;
  assert.deepEqual(item.stageNotes, notes);
  assert.equal(item.note, '2pcs');
  const stale = await call(save);
  assert.equal(stale.code, 409);
  assert.deepEqual(stale.data.stageNotes, notes);
});

test('mode changes display just the active instructions for bundles, repeated SKUs and hidden parts', () => {
  const bundleGroup = { id: 'kit-1', variantSku: 'kit', title: 'Cover kit', quantity: 1 };
  const items = ['a', 'b'].map(id => ({ id, sku: 'top', title: 'Cover', quantity: 1, bundleGroup }));
  const pick = buildPickListForOrder({ skuMap, lineItems: items });
  assert.deepEqual(pick.partSkus, ['KIT', 'TOP', 'PIN']);
  assert.deepEqual(pick.totals.deskItems, []);
  assert.equal(pick.totals.mustPick[0].note, '2pcs');

  function element() {
    return {
      children: [], dataset: {}, classList: { add() {}, toggle() {} },
      addEventListener() {}, setAttribute() {},
      append(...nodes) { this.children.push(...nodes); },
      appendChild(node) { this.children.push(node); },
      set innerHTML(value) { this.children = []; },
    };
  }
  const container = element();
  const document = {
    createElement: element, createTextNode: textContent => ({ textContent, children: [] }),
    getElementById: id => id === 'pickListLineItems' ? container : null,
    cookie: '', addEventListener() {}, querySelectorAll: () => [],
  };
  const context = vm.createContext({ document, window: {}, lines: pick.lineItems, items, notes });
  const run = code => vm.runInContext(code, context);
  run(fs.readFileSync(path.join(__dirname, '../../frontend/public/js/pick-list.js'), 'utf8'));
  run(`lastRenderedLineItems = lines;
    currentPartStageNotesBySku = new Map([
      ['TOP', notes], ['KIT', { build: 'Assemble the kit' }], ['PIN', { qc: 'Check pins', shipping: 'Seal bag' }]
    ]);`);
  function entries(node) {
    return node.className === 'order-part-notes__entry'
      ? [node.children.map(child => child.textContent)]
      : node.children.flatMap(entries);
  }
  function render(mode) {
    context.mode = mode;
    run(`wholesaleModeEnabled = mode === 'build'; verifyModeEnabled = mode === 'shipping';
      qcModeEnabled = mode === 'qc'; pickerModeEnabled = mode === 'picker';
      buildVerifyState(items); renderCurrentOrderSection();`);
    return entries(container);
  }
  assert.deepEqual(render('build'), [['KIT', 'Assemble the kit'], ['TOP', notes.build]]);
  assert.deepEqual(render('qc'), [['PIN', 'Check pins'], ['TOP', notes.qc]]);
  assert.deepEqual(render('shipping'), [['PIN', 'Seal bag'], ['TOP', notes.shipping]]);
  const dialog = element();
  context.renderVerifyShippingPanel(dialog, { includeHeader: false });
  assert.deepEqual(entries(dialog), [['TOP', notes.shipping], ['PIN', 'Seal bag']]);
  assert.deepEqual(render('picker'), []);
  run('currentPartStageNotesBySku.clear()');
  assert.deepEqual(render('build'), []);
});
