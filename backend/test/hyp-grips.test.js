const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { buildPickListForOrder } = require('../pickListService');
const { resolveHypGrip } = require('../hypGripService');

const clean = (value) => JSON.parse(JSON.stringify(value));
const hyp = (grip, quantity = 1, options = {}) => ({
  id: 'hyp-line', sku: 'TM-MWS-HYP-556-S2', title: 'HYP-AR receiver', quantity,
  variantId: `variant-${grip}`, variantTitle: `Tokyo Marui / Black / ${grip}`,
  selectedOptions: [{ name: 'Grip', value: grip }], ...options,
});
function row(sku, title = '', options = {}) {
  return [sku, { sku, title, pickType: 'RACKED', type: 'ADAPTER', components: [], ...options }];
}
function sheet() {
  return new Map([
    row('TM-MWS-HYP-556-S2'),
    row('T1P-MOE-GRIP', 'T1P Moe-dern HPA Grip', {
      components: ['BASE', 'PIN'], componentItems: [
        { sku: 'BASE', quantityMultiplier: 1, note: '' },
        { sku: 'PIN', quantityMultiplier: 3, note: '2PCS' },
      ],
    }),
    row('T1P-MOE-GRIP-TAN', 'T1P Moe-dern HPA Grip'),
    row('MOE-GRIP-TANG', 'T1P Moe-dern HPA Grip Tang'),
    row('MOE-GRIP-BASEPLATE', 'T1P Moe-dern HPA Grip Baseplate'),
    row('T1P-DDG', 'T1P Dead Drop HPA Grip (DDG)'),
    row('T1P-DDTG', '', { components: ['BASE'] }),
    row('T2-GRIP', 'AIRTAC T2 GRIP', { components: ['BASE'] }),
    row('RETRO-HPA-GRIP', 'AIRTAC Retro Grip'),
    row('TAC-GRIP', 'T1P TAC Grip'),
    row('BASE', '', { type: 'SLS', pickType: 'DROP IN', components: ['CLIP'] }),
    row('CLIP', '', { type: 'SLS', pickType: 'DROP IN', rework: 'YES', secondaryLocation: 'Rack 2' }),
    row('PIN', '', { type: 'HARDWARE', pickType: 'DESK ITEM', note: '4PCS' }),
  ]);
}
const rows = (line) => [...line.mustPick, ...line.deskItems, ...line.reviewItems];
const build = (skuMap, ...lineItems) => buildPickListForOrder({ skuMap, lineItems });

for (const [grip, sku] of [
  ['MOE Style Grip', 'T1P-MOE-GRIP'], ['T1P Dead Drop Grip', 'T1P-DDG'],
  ['Textured Dead Drop Grip', 'T1P-DDTG'], ['K2 Style Grip', 'T2-GRIP'],
  ['Retro Grip', 'RETRO-HPA-GRIP'], ['TAC Grip', 'TAC-GRIP'],
]) {
  test(`${grip} adds the correct grip SKU to its receiver pick list`, () => {
    const item = hyp(grip, 2);
    const before = clean(item);
    const result = build(sheet(), item);
    assert.equal(result.lineItems.length, 1);
    const line = result.lineItems[0];
    assert.deepEqual(line.selectedGrip, { value: grip, sku, status: 'matched' });
    assert.equal(rows(line).find((part) => part.sku === sku).quantity, 2);
    assert.deepEqual(item, before, 'Shopify order contents must remain unchanged');
  });
}

test('nested grip parts preserve quantities, parent-cell notes, rework and secondary locations', () => {
  const result = build(sheet(), hyp('MOE Style Grip', 2));
  const line = result.lineItems[0];
  const pin = line.deskItems.find((part) => part.sku === 'PIN');
  assert.equal(pin.quantity, 6);
  assert.equal(pin.note, '2PCS');
  const clip = line.mustPick.find((part) => part.sku === 'CLIP');
  assert.equal(clip.quantity, 2);
  assert.equal(clip.rework, 'YES');
  assert.equal(clip.secondaryLocation, 'Rack 2');
  assert.equal(result.totals.deskItems.find((part) => part.sku === 'PIN').quantity, 6);
});

test('different grip variants sharing a receiver SKU stay separate while totals accumulate', () => {
  const result = build(sheet(), hyp('MOE Style Grip', 2, { id: 'moe' }), hyp('K2 Style Grip', 3, { id: 'k2' }));
  assert.deepEqual(result.lineItems.map((line) => [line.orderLineId, line.selectedGrip.sku]), [['moe', 'T1P-MOE-GRIP'], ['k2', 'T2-GRIP']]);
  assert.equal(rows(result.lineItems[0]).find((part) => part.sku === 'CLIP').quantity, 2);
  assert.equal(rows(result.lineItems[1]).find((part) => part.sku === 'CLIP').quantity, 3);
  assert.equal(result.totals.mustPick.find((part) => part.sku === 'CLIP').quantity, 5);
});

test('a grip already in a hidden receiver BOM is not added twice and SHOW-PICK remains respected', () => {
  const skuMap = sheet();
  Object.assign(skuMap.get('TM-MWS-HYP-556-S2'), { components: ['T1P-MOE-GRIP'], hideOwnPickRow: true });
  skuMap.get('T1P-MOE-GRIP').hideOwnPickRow = true;
  const line = build(skuMap, hyp('MOE Style Grip', 2)).lineItems[0];
  assert.ok(!rows(line).some((part) => part.sku === 'T1P-MOE-GRIP'));
  assert.equal(rows(line).find((part) => part.sku === 'CLIP').quantity, 2);
  assert.equal(line.builderItems.find((part) => part.sku === 'T1P-MOE-GRIP').quantity, 2);
});

test('named grip options take precedence and historical variant titles work without a Shopify variant', () => {
  const skuMap = sheet();
  assert.equal(resolveHypGrip({ skuMap, item: hyp('TAC Grip', 1, { selectedOptions: [{ name: 'Grip Type', value: 'Retro Grip' }] }) }).sku, 'RETRO-HPA-GRIP');
  assert.equal(resolveHypGrip({ skuMap, item: hyp('TAC Grip', 1, { selectedOptions: [] }) }).sku, 'TAC-GRIP');
  assert.equal(resolveHypGrip({ skuMap, item: hyp('T1P-DDG') }).sku, 'T1P-DDG');
});

test('unknown or ambiguous grips never select a different grip, a spare part or an unrequested colour', () => {
  const skuMap = sheet();
  assert.equal(resolveHypGrip({ skuMap, item: hyp('Unknown Grip') }).status, 'unmatched');
  skuMap.delete('T1P-MOE-GRIP');
  assert.equal(resolveHypGrip({ skuMap, item: hyp('MOE Style Grip') }).status, 'unmatched');
  skuMap.set(...row('T1P-MOE-GRIP', 'T1P Moe-dern HPA Grip'));
  skuMap.set(...row('OTHER', 'T1P Moe-dern HPA Grip'));
  // A second complete grip with the same normalized name is deliberately ambiguous.
  skuMap.set(...row('MOE', 'T1P Moe-dern HPA Grip'));
  const match = resolveHypGrip({ skuMap, item: hyp('MOE Style Grip') });
  assert.equal(match.status, 'ambiguous');
  assert.equal(match.sku, '');
});

test('confirmed grip SKU missing from the sheet is still listed for review', () => {
  const skuMap = sheet();
  skuMap.delete('T1P-DDTG');
  const line = build(skuMap, hyp('Textured Dead Drop Grip', 2)).lineItems[0];
  assert.equal(line.selectedGrip.status, 'missing');
  assert.equal(line.reviewItems.find((part) => part.sku === 'T1P-DDTG').quantity, 2);
});

test('non-HYP products, no-grip options, old colour-only variants and zero quantity add no grip parts', () => {
  const skuMap = sheet();
  assert.equal(resolveHypGrip({ skuMap, item: { sku: 'OTHER', selectedOptions: [{ name: 'Grip', value: 'MOE Style Grip' }] } }), null);
  assert.equal(resolveHypGrip({ skuMap, item: hyp('No Grip') }).status, 'none');
  assert.equal(resolveHypGrip({ skuMap, item: hyp('', 1, { variantTitle: 'Tan', selectedOptions: [] }) }), null);
  assert.equal(build(skuMap, hyp('MOE Style Grip', 0)).lineItems.length, 0);
});

test('grip picking rows reach picker mode without becoming extra QC or shipping order lines', () => {
  const item = hyp('MOE Style Grip', 2, { isHypArReceiver: true });
  const result = build(sheet(), item);
  const context = vm.createContext({ console, URL, document: { cookie: '', addEventListener() {} },
    window: { location: { origin: 'http://fixture' } }, item, lines: result.lineItems });
  vm.runInContext(fs.readFileSync(path.join(__dirname, '../../frontend/public/js/pick-list.js'), 'utf8'), context);
  vm.runInContext(`lastRenderedLineItems = lines; pickerModeEnabled = true;`, context);
  const pickRows = clean(vm.runInContext('getPickRowsFromLineSummary(lines[0])', context));
  assert.ok(pickRows.some((part) => part.sku === 'T1P-MOE-GRIP'));
  assert.equal(vm.runInContext('getPickRowRequiredCount(getPickRowsFromLineSummary(lines[0]).find(part => part.sku === "PIN"))', context), 12);
  vm.runInContext('pickerModeEnabled = false; qcModeEnabled = true; buildVerifyState([item], {});', context);
  assert.deepEqual(clean(vm.runInContext('verifyItems.map(row => ({ sku:row.sku, qty:row.requiredQty }))', context)), [{ sku: item.sku, qty: 2 }]);
});

test('pick-list order lookup fetches named options and preserves them on normalized order items', () => {
  const source = fs.readFileSync(path.join(__dirname, '../routes.js'), 'utf8');
  const context = vm.createContext({ ORDER_LOOKUP_CANDIDATE_LIMIT: 10, ORDER_WORKFLOW_STATUS_FIELDS: '', ORDER_TRACKER_METAFIELD_FIELD: '',
    normalizeShopifyLineItemMoney: () => ({ amount: 0, currency: 'GBP' }), normalizeShopifyImage: () => ({ url: '', altText: '' }) });
  vm.runInContext(source.slice(source.indexOf('function getPickListOrderQuery('), source.indexOf('async function fetchPickListOrderResponse(')), context);
  assert.match(vm.runInContext('getPickListOrderQuery({includeBundleGroup:true})', context), /selectedOptions\s*{\s*name\s*value\s*}/);
  vm.runInContext(source.slice(source.indexOf('function buildCurrentOrderLineItems('), source.indexOf('function normalizeOrderShippingDestination(')), context);
  const options = [{ name: 'Grip', value: 'K2 Style Grip' }];
  context.edges = [{ node: { id: 'hyp', title: 'HYP-AR', sku: 'HYP-AR', currentQuantity: 1, variant: { selectedOptions: options } } }];
  assert.deepEqual(clean(vm.runInContext('buildCurrentOrderLineItems(edges)[0].selectedOptions', context)), options);
});
