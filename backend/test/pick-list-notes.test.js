const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const { isHypArLineItem } = require('../hypArProductionService');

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
