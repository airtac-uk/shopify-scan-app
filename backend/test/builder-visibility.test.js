const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const { buildPickListForOrder } = require('../pickListService');
const { isHypArLineItem, HYP_AR_RECEIVER_PRODUCT_IDS } = require('../hypArProductionService');

const pickListSource = fs.readFileSync(path.join(__dirname, '../../frontend/public/js/pick-list.js'), 'utf8');

function sheetRow(sku, options = {}) {
  return [sku, {
    sku,
    title: `${sku} product`,
    pickType: 'DROP IN',
    type: 'SLS',
    location: 'B3-B5',
    hideOwnPickRow: true,
    components: [],
    ...options,
  }];
}

function orderItem(sku, quantity = 1, options = {}) {
  return { id: `line-${sku}`, sku, title: `${sku} order item`, quantity, ...options };
}

function buildState(skuMap, items, { mode = 'builder', progress = {} } = {}) {
  const pickList = buildPickListForOrder({ skuMap, lineItems: items });
  const context = vm.createContext({
    console,
    URL,
    document: { addEventListener() {}, cookie: '' },
    window: { location: { origin: 'http://test.local' } },
    items: items.map((item) => ({ ...item, isHypArReceiver: isHypArLineItem(item) })),
    lines: pickList.lineItems,
    progress,
    mode,
  });
  vm.runInContext(pickListSource, context);
  vm.runInContext(`
    wholesaleModeEnabled = mode === 'builder';
    qcModeEnabled = mode === 'qc';
    pickerModeEnabled = mode === 'picker';
    verifyModeEnabled = mode === 'verify';
    lastRenderedLineItems = lines;
    buildVerifyState(items, progress);
  `, context);
  const rows = JSON.parse(vm.runInContext(`JSON.stringify(verifyItems.map((row) => ({
    sku: row.sku, key: row.key, productName: row.productName, requiredQty: row.requiredQty,
    scannedQty: row.scannedQty, passedQty: row.passedQty, failedQty: row.failedQty,
    pickRows: row.pickRows, isWholesaleBundle: row.isWholesaleBundle,
    bundleParts: row.bundleParts, codes: [...row.codes],
  })))`, context));
  return { pickList, rows, context };
}

test('hidden RACKED items appear in builder mode without appearing in the picking list', () => {
  const skuMap = new Map([sheetRow('RACKED-ITEM', { pickType: 'RACKED' })]);
  const { pickList, rows } = buildState(skuMap, [orderItem('RACKED-ITEM', 3)]);
  assert.deepEqual(pickList.lineItems[0].mustPick, []);
  assert.deepEqual(pickList.totals.mustPick, []);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].sku, 'RACKED-ITEM');
  assert.equal(rows[0].requiredQty, 3);
  assert.equal(rows[0].pickRows[0].hiddenByShowPick, true);
});

test('Type Adapter qualifies independently of the Pick column and SHOW PICK', () => {
  const skuMap = new Map([sheetRow('ADAPTER-ITEM', { pickType: '', type: 'Adapter' })]);
  const { rows, pickList } = buildState(skuMap, [orderItem('ADAPTER-ITEM', 2)]);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].sku, 'ADAPTER-ITEM');
  assert.equal(rows[0].requiredQty, 2);
  assert.deepEqual(pickList.lineItems[0].reviewItems, []);
  assert.equal(buildState(skuMap, [orderItem('ADAPTER-ITEM')], { mode: 'qc' }).rows.length, 0);
});

test('an ineligible parent exposes its eligible sub-SKUs with multiplied quantities', () => {
  const skuMap = new Map([
    sheetRow('PARENT', { components: ['BUILD-PART'], componentItems: [{ sku: 'BUILD-PART', quantityMultiplier: 3 }] }),
    sheetRow('BUILD-PART', { pickType: 'RACKED', title: 'Buildable component', hideOwnPickRow: false }),
  ]);
  const { rows } = buildState(skuMap, [orderItem('PARENT', 2, { upc: 'PARENT-BARCODE' })]);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].sku, 'BUILD-PART');
  assert.equal(rows[0].productName, 'Buildable component');
  assert.equal(rows[0].requiredQty, 6);
  assert.ok(rows[0].codes.includes('BUILD-PART'));
  assert.ok(!rows[0].codes.includes('PARENT-BARCODE'));
});

test('eligible hidden sub-SKUs survive nested hidden parents', () => {
  const skuMap = new Map([
    sheetRow('ROOT', { components: ['MIDDLE'], componentItems: [{ sku: 'MIDDLE', quantityMultiplier: 3 }] }),
    sheetRow('MIDDLE', { components: ['ADAPTER-PART', 'FDM-PART'], componentItems: [{ sku: 'ADAPTER-PART', quantityMultiplier: 4 }, { sku: 'FDM-PART', quantityMultiplier: 1 }] }),
    sheetRow('ADAPTER-PART', { type: 'GROUP ADAPTER / SLS' }),
    sheetRow('FDM-PART', { type: 'FDM' }),
  ]);
  const { rows, pickList } = buildState(skuMap, [orderItem('ROOT', 2)]);
  assert.deepEqual(rows.map((row) => row.sku), ['ADAPTER-PART']);
  assert.equal(rows[0].requiredQty, 24);
  assert.deepEqual(pickList.lineItems[0].mustPick, []);
});

test('an eligible parent is built once without duplicating its buildable components', () => {
  const skuMap = new Map([
    sheetRow('ADAPTER', { type: 'ADAPTER', components: ['CHILD'], componentItems: [{ sku: 'CHILD', quantityMultiplier: 4 }] }),
    sheetRow('CHILD', { pickType: 'RACKED' }),
  ]);
  const { rows } = buildState(skuMap, [orderItem('ADAPTER', 2)], { progress: { 'ungrouped::SKU:ADAPTER': 1 } });
  assert.equal(rows.length, 1);
  assert.equal(rows[0].sku, 'ADAPTER');
  assert.equal(rows[0].requiredQty, 2);
  assert.equal(rows[0].scannedQty, 1);
});

test('ordinary visible RACKED items keep their existing builder rows and progress keys', () => {
  const skuMap = new Map([sheetRow('VISIBLE', { pickType: 'RACKED', hideOwnPickRow: false })]);
  const { rows } = buildState(skuMap, [orderItem('VISIBLE', 2)]);
  assert.equal(rows[0].key, 'ungrouped::SKU:VISIBLE');
  assert.equal(rows[0].requiredQty, 2);
});

test('an Adapter word in a SKU or product name does not bypass the column rules', () => {
  const skuMap = new Map([sheetRow('ADAPTER-SPARE', { title: 'Adapter spare', type: 'CNC' })]);
  assert.deepEqual(buildState(skuMap, [orderItem('ADAPTER-SPARE')]).rows, []);
});

test('repeated parent line items add each component quantity once', () => {
  const skuMap = new Map([
    sheetRow('PARENT', { components: ['CHILD'], componentItems: [{ sku: 'CHILD', quantityMultiplier: 3 }] }),
    sheetRow('CHILD', { pickType: 'RACKED' }),
  ]);
  const items = [orderItem('PARENT', 2, { id: 'line-1' }), orderItem('PARENT', 3, { id: 'line-2' })];
  const { rows } = buildState(skuMap, items);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].requiredQty, 15);
  assert.equal(rows[0].pickRows[0].quantity, 15);
});

test('bundles retain their build count and show eligible component parts', () => {
  const skuMap = new Map([
    sheetRow('PARENT', { components: ['CHILD'], componentItems: [{ sku: 'CHILD', quantityMultiplier: 3 }] }),
    sheetRow('CHILD', { type: 'ADAPTER' }),
  ]);
  const item = orderItem('PARENT', 2, { bundleGroup: { id: 'bundle-1', title: 'Build kit', quantity: 2 } });
  const { rows } = buildState(skuMap, [item]);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].key, 'bundle:bundle-1');
  assert.equal(rows[0].requiredQty, 2);
  assert.equal(rows[0].bundleParts[0].sku, 'CHILD');
  assert.equal(rows[0].bundleParts[0].quantity, 6);
});

test('HYP-AR colour variants stay separate in builder and QC modes', () => {
  const productId = [...HYP_AR_RECEIVER_PRODUCT_IDS][0];
  const skuMap = new Map([sheetRow('HYP-AR', { type: 'ADAPTER' })]);
  const items = [
    orderItem('HYP-AR', 1, { id: 'line-tan', productId, variantId: 'tan', variantTitle: 'Tan' }),
    orderItem('HYP-AR', 2, { id: 'line-black', productId, variantId: 'black', variantTitle: 'Black' }),
  ];
  for (const mode of ['builder', 'qc']) {
    const { rows } = buildState(skuMap, items, { mode });
    assert.equal(rows.length, 2);
    assert.equal(rows.find((row) => row.productName.endsWith('Tan')).requiredQty, 1);
    assert.equal(rows.find((row) => row.productName.endsWith('Black')).requiredQty, 2);
    assert.notEqual(rows[0].key, rows[1].key);
  }
});

test('QC still includes hidden RACKED rows and retains its saved pass/fail counts', () => {
  const skuMap = new Map([sheetRow('QC-ITEM', { pickType: 'RACKED' })]);
  const { rows } = buildState(skuMap, [orderItem('QC-ITEM', 3)], {
    mode: 'qc', progress: { 'ungrouped::SKU:QC-ITEM': { passedQty: 1, failedQty: 1 } },
  });
  assert.equal(rows.length, 1);
  assert.equal(rows[0].passedQty, 1);
  assert.equal(rows[0].failedQty, 1);
});

test('picker mode does not inject hidden builder-only rows', () => {
  const skuMap = new Map([sheetRow('HIDDEN', { pickType: 'RACKED' })]);
  const { context } = buildState(skuMap, [orderItem('HIDDEN')], { mode: 'picker' });
  const pickRows = JSON.parse(vm.runInContext('JSON.stringify(getPickRowsFromLineSummary(lines[0]))', context));
  assert.deepEqual(pickRows, []);
});
