const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const { createRequire } = require('node:module');
const Database = require('better-sqlite3');
const { isHypArLineItem } = require('../hypArProductionService');
const { buildPrintQueueItemsForCatalogSku, applySheetPackingFlags } = require('../printQueueService');
const { createPreformComponentReview, applyPreformComponentSelection } = require('../preformComponentSelection');

const serviceSource = fs.readFileSync(path.join(__dirname, '../pickListService.js'), 'utf8');
const frontendSource = fs.readFileSync(path.join(__dirname, '../../frontend/public/js/pick-list.js'), 'utf8');
const frontend = vm.createContext({
  console, URL, document: { cookie: '', addEventListener() {} },
  window: { location: { origin: 'http://test.local' } },
});
vm.runInContext(frontendSource, frontend);

const cell = (value, note) => ({ value, note });
const parent = (sku, components = {}) => ({ SKU: sku, 'SHOW PICK': 'No', ...components });
const part = (sku, options = {}) => ({ SKU: sku, TYPE: 'Adapter', PICK: 'RACKED', LOCATION: 'B3', ...options });
const clean = (value) => JSON.parse(JSON.stringify(value));

async function loadSheet(rows) {
  const headers = ['SKU', 'TYPE', 'PICK', 'LOCATION', 'SHOW PICK', 'PL1', 'PL2', 'PL3', 'REWORK', 'Secondary Location'];
  const cells = rows.map((row) => headers.map((header) => {
    const input = row[header];
    return typeof input === 'object' ? input : { value: input || '' };
  }));
  const table = {
    cols: headers.map((label) => ({ label })),
    rows: cells.map((values) => ({ c: values.map(({ value }) => ({ v: value })) })),
  };
  const sheetApi = { sheets: [{ data: [{ rowData: [
    { values: headers.map((header) => ({ effectiveValue: { stringValue: header } })) },
    ...cells.map((values) => ({ values: values.map(({ value, note }) => ({ effectiveValue: { stringValue: value }, note })) })),
  ] }] }] };
  const context = vm.createContext({
    console,
    process: { env: { GOOGLE_API_KEY: 'fixture-key' } },
    module: { exports: {} },
    require: (name) => {
      if (name === './hypArProductionService') return { isHypArLineItem };
      if (name === './hypGripService') return require('../hypGripService');
      if (name === 'node-fetch') return async (url) => ({
        ok: true,
        text: async () => `google.visualization.Query.setResponse(${JSON.stringify({ table })});`,
        json: async () => sheetApi,
      });
      throw new Error(`Unexpected test dependency: ${name}`);
    },
  });
  vm.runInContext(serviceSource, context);
  const service = context.module.exports;
  const sheet = await service.fetchPickListSheet();
  assert.equal(sheet.notesLoaded, true);
  const pick = (...items) => service.buildPickListForOrder({
    skuMap: sheet.skuMap,
    lineItems: items.map((item) => typeof item === 'string' ? { sku: item, quantity: 1 } : item),
  });
  return { ...sheet, service, pick };
}

function memoryQueue(t) {
  let db;
  const backend = path.join(__dirname, '..'), localRequire = createRequire(path.join(backend, 'sessionsStore.js'));
  const context = vm.createContext({ Buffer, __dirname: backend, console: { log() {} }, module: { exports: {} }, process: { env: {} },
    require: name => name === 'better-sqlite3' ? function MemoryDatabase() { db = new Database(':memory:'); return db; } : localRequire(name),
  });
  vm.runInContext(fs.readFileSync(path.join(backend, 'sessionsStore.js'), 'utf8'), context);
  t.after(() => db.close());
  return context.module.exports;
}

for (const reverse of [false, true]) {
  test(`print-queue lips use only the parent's 2PCS note (${reverse ? 'reversed' : 'original'})`, async () => {
    const rows = [
      part('UNRELATED', { PL1: cell('LIPS', '4PCS') }),
      part('ADAPTER', { PL1: cell('LIPS', '2PCS'), LOCATION: cell('A-01-A', 'Parent handling instructions') }),
      part('LIPS', { LOCATION: cell('B-02-B', '6PCS') }),
    ];
    const { skuMap } = await loadSheet(reverse ? rows.reverse() : rows);
    const [item] = buildPrintQueueItemsForCatalogSku({ skuMap: new Map(skuMap), sku: 'ADAPTER', quantity: 3 });
    assert.equal(item.quantity, 3); assert.equal(item.notes, 'Parent handling instructions');
    assert.equal(item.childItems.length, 1); assert.equal(item.childItems[0].quantity, 6);
    assert.equal(item.childItems[0].quantityMultiplier, 2); assert.equal(item.childItems[0].notes, '2PCS');
  });
}

test('print-queue expansion combines explicit PL quantities with only that occurrence note and keeps repeated cells', async () => {
  const { skuMap } = await loadSheet([
    part('ADAPTER', { PL1: cell('LIPS x3', '2PCS'), PL2: cell('LIPS', '4PCS'), PL3: cell('LIPS', '2PCS') }),
    part('LIPS', { LOCATION: cell('B-02-B', '99PCS') }),
  ]);
  const [item] = buildPrintQueueItemsForCatalogSku({ skuMap: new Map(skuMap), sku: 'ADAPTER', quantity: 2 });
  assert.deepEqual(item.childItems.map(child => [child.sku, child.quantity, child.quantityMultiplier, child.notes]), [
    ['LIPS', 12, 6, '2PCS'], ['LIPS', 8, 4, '4PCS'], ['LIPS', 4, 2, '2PCS'],
  ]);
});

test('print-queue nested BOM paths retain explicit quantities without inheriting unrelated or intermediate notes', async () => {
  const { skuMap } = await loadSheet([
    part('ADAPTER', { PL1: cell('MIDDLE x2', '5PCS'), PL2: cell('LIPS', '2PCS') }),
    part('MIDDLE', { PL1: cell('LIPS x3', '4PCS') }),
    part('LIPS', { LOCATION: cell('B-02-B', '99PCS'), PL1: 'ADAPTER' }),
  ]);
  const [item] = buildPrintQueueItemsForCatalogSku({ skuMap: new Map(skuMap), sku: 'ADAPTER', quantity: 2 });
  assert.deepEqual(item.childItems.map(child => [child.sku, child.parentSku, child.quantity, child.quantityMultiplier, child.notes]), [
    ['MIDDLE', 'ADAPTER', 20, 10, '5PCS'], ['LIPS', 'MIDDLE', 48, 24, '4PCS'], ['LIPS', 'ADAPTER', 4, 2, '2PCS'],
  ]);
  assert.equal(item.childItems.filter(child => child.sku === 'LIPS').reduce((sum, child) => sum + child.quantity, 0), 52);
  assert.equal(item.childItems.some(child => child.sku === 'ADAPTER'), false, 'cycles do not create another root or suppress sibling occurrences');
});

test('print-queue missing PL notes never borrow a component own-row or another parent note', async () => {
  const { skuMap } = await loadSheet([
    part('UNRELATED', { PL1: cell('LIPS', '4PCS') }),
    part('ADAPTER', { PL1: 'LIPS' }), part('LIPS', { LOCATION: cell('B-02-B', '6PCS') }),
  ]);
  const [item] = buildPrintQueueItemsForCatalogSku({ skuMap: new Map(skuMap), sku: 'ADAPTER', quantity: 3 });
  assert.equal(item.childItems[0].quantity, 3); assert.equal(item.childItems[0].quantityMultiplier, 1); assert.equal(item.childItems[0].notes, '');
});

test('note-derived child quantities persist through queue storage, parent quantity edits and build review', async t => {
  const { skuMap } = await loadSheet([part('ADAPTER', { PL1: cell('LIPS', '2PCS') }), part('LIPS')]);
  const sheet = new Map(skuMap), [item] = buildPrintQueueItemsForCatalogSku({ skuMap: sheet, sku: 'ADAPTER', quantity: 3 });
  const store = memoryQueue(t);
  const [saved] = store.addPrintQueueItems({ shop: 'note-shop', items: [item], createdBy: 'Operator' });
  assert.equal(saved.childItems[0].quantity, 6); assert.equal(saved.childItems[0].notes, '2PCS');
  const changed = store.updatePrintQueueItemQuantity({ shop: 'note-shop', id: saved.id, quantity: 5 });
  assert.equal(changed.childItems[0].quantity, 10); assert.equal(changed.childItems[0].quantityMultiplier, 2);
  const review = createPreformComponentReview({ items: [changed], skuMap: sheet, scope: { shop: 'note-shop', operation: 'prepare' } });
  assert.equal(review.groups[0].parts[0].quantity, 10);
  const selected = applyPreformComponentSelection({ items: [changed], review,
    selection: { fingerprint: review.fingerprint, selectedKeys: [review.groups[0].parts[0].key] } });
  assert.equal(selected[0].childItems[0].quantity, 10); assert.equal(selected[0].childItems[0].preformBuildQuantity, 10);
  assert.equal(selected[0].childItems[0].notes, '2PCS');
});

test('fresh queued quantity refresh corrects existing lips while preserving child identity and saved build snapshots', async () => {
  const { skuMap } = await loadSheet([part('ADAPTER', { PL1: cell('LIPS', '2PCS'), PL2: cell('NEW-PART', '4PCS') }), part('LIPS'), part('NEW-PART')]);
  const sheet = new Map(skuMap), old = { id: 9, sourceType: 'catalog', queueKey: 'sls', stageKey: 'needs_printed',
    sku: 'ADAPTER', rootSku: 'ADAPTER', quantity: 3, childItems: [{ sku: 'LIPS', parentSku: 'ADAPTER', quantity: 3,
      quantityMultiplier: 1, notes: 'Old note', customMarker: 'same source child' }] };
  const historical = applySheetPackingFlags({ items: [old], skuMap: sheet })[0];
  assert.equal(historical.childItems[0].quantity, 3); assert.equal(historical.childItems[0].notes, 'Old note');
  const fresh = applySheetPackingFlags({ items: [old], skuMap: sheet, refreshComponentQuantities: true })[0];
  assert.equal(fresh.id, 9); assert.equal(fresh.childItems.length, 1, 'a refresh never adds/reorders source children');
  assert.equal(fresh.childItems[0].quantity, 6); assert.equal(fresh.childItems[0].quantityMultiplier, 2);
  assert.equal(fresh.childItems[0].notes, '2PCS'); assert.equal(fresh.childItems[0].customMarker, 'same source child');
  assert.equal(old.childItems[0].quantity, 3, 'source snapshot remains immutable');
  for (const protectedItem of [{ ...old, stageKey: 'in_build' }, { ...old, savedBuild: { projectId: 'saved' } }]) {
    assert.equal(applySheetPackingFlags({ items: [protectedItem], skuMap: sheet, refreshComponentQuantities: true })[0].childItems[0].quantity, 3);
  }
});

test('fresh quantity refresh matches repeated children by parent and occurrence without moving their source indices', async () => {
  const { skuMap } = await loadSheet([part('ADAPTER', { PL1: cell('LIPS', '2PCS'), PL2: cell('LIPS', '4PCS') }), part('LIPS')]);
  const old = { id: 14, sourceType: 'catalog', queueKey: 'sls', stageKey: 'needs_printed', sku: 'ADAPTER', rootSku: 'ADAPTER', quantity: 3,
    childItems: [{ sku: 'LIPS', parentSku: 'ADAPTER', quantity: 3, marker: 'first' },
      { sku: 'EXISTING-PART', parentSku: 'ADAPTER', quantity: 8, marker: 'unmatched' },
      { sku: 'LIPS', parentSku: 'ADAPTER', quantity: 3, marker: 'second' }] };
  const [fresh] = applySheetPackingFlags({ items: [old], skuMap: new Map(skuMap), refreshComponentQuantities: true });
  assert.deepEqual(fresh.childItems.map(child => [child.marker, child.sku, child.quantity, child.notes]), [
    ['first', 'LIPS', 6, '2PCS'], ['unmatched', 'EXISTING-PART', 8, undefined], ['second', 'LIPS', 12, '4PCS'],
  ]);
  assert.deepEqual(old.childItems.map(child => child.quantity), [3, 8, 3]);
});

test('custom uploads never receive catalogue note quantities or rework overlays from a matching name', async () => {
  const { skuMap } = await loadSheet([part('ADAPTER', { REWORK: 'Yes', PL1: cell('LIPS', '2PCS') }), part('LIPS')]);
  const item = { id: 12, sourceType: 'custom', sku: 'ADAPTER', rootSku: 'ADAPTER', quantity: 7, stageKey: 'needs_printed',
    customFileName: 'ADAPTER.3mf', customFileUrl: 'https://drive.google.com/file/d/custom-file/view', requiresCage: true,
    childItems: [{ sku: 'LIPS', quantity: 99 }], isRework: true };
  const [custom] = applySheetPackingFlags({ items: [item], skuMap: new Map(skuMap), refreshComponentQuantities: true });
  assert.equal(custom.quantity, 7); assert.equal(custom.customFileUrl, item.customFileUrl); assert.equal(custom.customFileName, item.customFileName);
  assert.equal(custom.isRework, false); assert.equal(custom.requiresCage, true); assert.deepEqual(custom.childItems, item.childItems);
  assert.equal(custom.childItems[0].quantity, 99, 'raw child metadata stays unchanged for source validation, while build paths ignore it');
  assert.equal(item.childItems.length, 1, 'catalogue cleanup does not mutate the stored upload object');
});

for (const reverse of [false, true]) {
  test(`2PCS comes from the relevant parent row regardless of sheet order (${reverse ? 'reversed' : 'original'})`, async () => {
    const rows = [
      parent('UNRELATED', { PL1: cell('SHARED', '4PCS') }),
      parent('RELEVANT', { PL1: cell('SHARED', '2PCS') }),
      part('SHARED', { LOCATION: cell('B3', '6PCS') }),
    ];
    const { pick, skuMap } = await loadSheet(reverse ? rows.reverse() : rows);
    const result = pick({ sku: 'RELEVANT', quantity: 3 });
    const [row] = result.lineItems[0].mustPick;
    assert.equal(row.note, '2PCS');
    assert.equal(row.quantity, 3);
    assert.equal(frontend.getPickRowRequiredCount(row), 6);
    assert.equal(result.lineItems[0].builderItems[0].note, '2PCS');
    assert.equal(skuMap.get('SHARED').note, '6PCS');
    assert.equal(pick('UNRELATED').lineItems[0].mustPick[0].note, '4PCS');
    assert.equal(pick('SHARED').lineItems[0].mustPick[0].note, '6PCS');
  });
}

test('two parents using the same subSKU retain independent notes in line items and totals', async () => {
  const { pick } = await loadSheet([
    parent('PARENT-A', { PL1: cell('SHARED', '4PCS') }),
    parent('PARENT-B', { PL1: cell('SHARED', '2PCS') }),
    part('SHARED'),
  ]);
  const result = pick('PARENT-A', 'PARENT-B');
  const notes = result.lineItems.map((line) => line.mustPick[0].note);
  assert.deepEqual(clean(notes), ['4PCS', '2PCS']);
  assert.deepEqual(clean(result.totals.mustPick.map((row) => row.note)).sort(), ['2PCS', '4PCS']);
  assert.equal(result.totals.mustPick.reduce((sum, row) => sum + frontend.getPickRowRequiredCount(row), 0), 6);
});

test('a missing parent-cell note never falls back to another row or the subSKU’s own note', async () => {
  const { pick, service, skuMap } = await loadSheet([
    parent('UNRELATED', { PL1: cell('SHARED', '4PCS') }),
    parent('RELEVANT', { PL1: 'SHARED' }),
    part('SHARED', { LOCATION: cell('B3', '6PCS') }),
  ]);
  const [row] = pick('RELEVANT').lineItems[0].mustPick;
  assert.equal(row.note, '');
  assert.equal(frontend.getPickRowRequiredCount(row), 1);
  assert.equal(service.buildPutAwaySkuLookup({ skuMap, sku: 'RELEVANT' }).components[0].note, '');
});

test('nested hidden subSKUs use the note in their immediate parent’s PL cell', async () => {
  const { pick, service, skuMap } = await loadSheet([
    parent('ROOT', { PL1: cell('MIDDLE', '5PCS') }),
    parent('MIDDLE', { PL1: cell('SHARED', '2PCS') }),
    parent('UNRELATED', { PL1: cell('SHARED', '4PCS') }),
    part('SHARED', { LOCATION: cell('B3', '6PCS') }),
  ]);
  const [row] = pick('ROOT').lineItems[0].mustPick;
  assert.equal(row.sku, 'SHARED');
  assert.equal(row.note, '2PCS');
  assert.equal(frontend.getPickRowRequiredCount(row), 2);
  assert.equal(service.buildPutAwaySkuLookup({ skuMap, sku: 'ROOT' }).components[0].note, '2PCS');
});

test('repeated subSKUs in distinct PL cells retain their quantities and notes', async () => {
  const { pick } = await loadSheet([
    parent('PARENT', { PL1: cell('SHARED', '2PCS'), PL2: cell('SHARED', '4PCS'), PL3: cell('SHARED', '2PCS') }),
    part('SHARED'),
  ]);
  const rows = pick('PARENT').lineItems[0].mustPick;
  assert.deepEqual(clean(rows.map(({ quantity, note }) => ({ quantity, note }))), [
    { quantity: 2, note: '2PCS' }, { quantity: 1, note: '4PCS' },
  ]);
  assert.equal(rows.reduce((sum, row) => sum + frontend.getPickRowRequiredCount(row), 0), 8);
});

test('PL-column matching survives blank cells and explicit quantity suffixes', async () => {
  const { pick } = await loadSheet([
    parent('PARENT', { PL1: cell('SHARED x3', 'Bag together'), PL2: cell('', '99PCS'), PL3: cell('OTHER', '2PCS') }),
    part('SHARED'), part('OTHER'),
  ]);
  const rows = pick({ sku: 'PARENT', quantity: 2 }).lineItems[0].mustPick;
  const shared = rows.find((row) => row.sku === 'SHARED');
  const other = rows.find((row) => row.sku === 'OTHER');
  assert.equal(shared.note, 'Bag together');
  assert.equal(shared.quantity, 6);
  assert.equal(other.note, '2PCS');
  assert.equal(frontend.getPickRowRequiredCount(other), 4);
});

test('duplicate parent SKUs use notes from the same last row as their component list', async () => {
  const { pick } = await loadSheet([
    parent('PARENT', { PL1: cell('SHARED', '4PCS') }),
    parent('PARENT', { PL1: 'SHARED' }),
    part('SHARED'),
  ]);
  assert.equal(pick('PARENT').lineItems[0].mustPick[0].note, '');
});

test('parent handling notes stay on the parent and do not replace component-cell notes', async () => {
  const { pick } = await loadSheet([
    part('PARENT', { LOCATION: cell('A1', 'Parent handling instructions'), PL1: cell('SHARED', '2PCS') }),
    part('SHARED'),
  ]);
  const rows = pick('PARENT').lineItems[0].mustPick;
  assert.equal(rows.find((row) => row.sku === 'PARENT').note, 'Parent handling instructions');
  assert.equal(rows.find((row) => row.sku === 'SHARED').note, '2PCS');
});

test('REWORK eligibility follows each SKU sheet row through parent and component pick rows', async () => {
  const { pick } = await loadSheet([
    part('PARENT', { REWORK: 'No', PL1: 'PART' }),
    part('PART', { REWORK: 'Yes' }),
  ]);
  const line = pick('PARENT').lineItems[0];
  assert.equal(line.ownPickRow.rework, 'No');
  assert.equal(line.mustPick.find((row) => row.sku === 'PART').rework, 'Yes');
  assert.equal(line.builderItems.find((row) => row.sku === 'PART').rework, 'Yes');
});

test('Secondary Location is read from the sheet for parent, component and Part Explorer rows', async () => {
  const { pick, service, skuMap } = await loadSheet([
    part('PARENT', { 'Secondary Location': 'RACK 4', PL1: 'PART' }),
    part('PART', { 'Secondary Location': 'SHELF 2' }),
  ]);
  const line = pick('PARENT').lineItems[0];
  assert.equal(line.ownPickRow.secondaryLocation, 'RACK 4');
  assert.equal(line.mustPick.find((row) => row.sku === 'PART').secondaryLocation, 'SHELF 2');
  const explorer = service.buildPutAwaySkuLookup({ skuMap, sku: 'PARENT' });
  assert.equal(explorer.secondaryLocation, 'RACK 4');
  assert.equal(explorer.components[0].secondaryLocation, 'SHELF 2');
});
