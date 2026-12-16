const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createRequire } = require('node:module');
const test = require('node:test');
const vm = require('node:vm');

async function parseSheet(headers, values) {
  const filename = path.join(__dirname, '../pickListService.js');
  const localRequire = createRequire(filename);
  const context = vm.createContext({ process: { env: {} }, module: { exports: {} }, console,
    require: name => name === 'node-fetch' ? async () => ({ ok: true, text: async () => JSON.stringify({ table: {
      cols: headers.map(label => ({ label })), rows: values.map(row => ({ c: row.map(v => ({ v })) })),
    } }) }) : localRequire(name),
  });
  vm.runInContext(fs.readFileSync(filename, 'utf8'), context);
  const service = context.module.exports;
  return { service, sheet: await service.fetchPickListSheet() };
}

test('SKIP FDM LOOKAHEAD parses trimmed case-insensitive Yes/True and checkbox cells as booleans', async () => {
  const enabled = ['Yes', ' yEs ', 'TRUE', ' true ', true];
  const disabled = ['No', ' no ', '', 'False', false, 0, 1, '1', 'Sometimes', null];
  const { sheet } = await parseSheet(['SKU', 'TYPE', ' Skip FDM Lookahead '],
    [...enabled, ...disabled].map((value, index) => [`PART-${index}`, 'FDM', value]));
  for (let index = 0; index < enabled.length + disabled.length; index++) {
    assert.equal(sheet.skuMap.get(`PART-${index}`).skipFdmLookahead, index < enabled.length);
  }
});

test('an absent flag column defaults every SKU to normal FDM lookahead', async () => {
  const { sheet } = await parseSheet(['SKU', 'TYPE'], [['NORMAL', 'FDM']]);
  assert.equal(sheet.skuMap.get('NORMAL').skipFdmLookahead, false);
});

test('the flag follows its own SKU through picking and explorer metadata without being inherited by components', async () => {
  const { service, sheet } = await parseSheet(['SKU', 'TYPE', 'PICK', 'PL1', 'SKIP FDM LOOKAHEAD'], [
    ['PARENT', 'FDM', 'RACKED', 'CHILD', 'Yes'],
    ['CHILD', 'FDM', 'RACKED', '', 'No'],
  ]);
  const pick = service.buildPickListForOrder({ skuMap: sheet.skuMap, lineItems: [{ sku: 'PARENT', quantity: 2 }] });
  assert.equal(pick.lineItems[0].ownPickRow.skipFdmLookahead, true);
  assert.equal(pick.lineItems[0].mustPick.find(row => row.sku === 'PARENT').skipFdmLookahead, true);
  assert.equal(pick.lineItems[0].mustPick.find(row => row.sku === 'CHILD').skipFdmLookahead, false);
  assert.equal(pick.lineItems[0].builderItems.find(row => row.sku === 'CHILD').skipFdmLookahead, false);
  const lookup = service.buildPutAwaySkuLookup({ skuMap: sheet.skuMap, sku: 'PARENT' });
  assert.equal(lookup.skipFdmLookahead, true);
  assert.equal(lookup.components[0].skipFdmLookahead, false);
  const catalog = service.buildPartExplorerCatalogFromSheet({ skuMap: sheet.skuMap });
  assert.equal(catalog.find(row => row.sku === 'PARENT').skipFdmLookahead, true);
  assert.equal(catalog.find(row => row.sku === 'CHILD').skipFdmLookahead, false);
});

test('flagged sub-SKUs remain pickable with quantities intact for explicit Awaiting Parts', async () => {
  const { service, sheet } = await parseSheet(['SKU', 'TYPE', 'PICK', 'PL1', 'SKIP FDM LOOKAHEAD'], [
    ['PARENT', 'FDM', 'RACKED', 'CHILD', 'No'],
    ['CHILD', 'FDM', 'RACKED', '', true],
  ]);
  const pick = service.buildPickListForOrder({ skuMap: sheet.skuMap, lineItems: [{ sku: 'PARENT', quantity: 3 }] });
  const child = pick.lineItems[0].mustPick.find(row => row.sku === 'CHILD');
  assert.equal(child.skipFdmLookahead, true);
  assert.equal(child.quantity, 3);
  assert.equal(pick.lineItems[0].ownPickRow.skipFdmLookahead, false);
  assert.equal(pick.totals.mustPick.find(row => row.sku === 'CHILD').skipFdmLookahead, true);
});

test('unknown pick-list SKUs do not acquire a skip flag', async () => {
  const { service, sheet } = await parseSheet(['SKU', 'TYPE', 'PICK', 'SKIP FDM LOOKAHEAD'], [['KNOWN', 'FDM', 'RACKED', 'Yes']]);
  const pick = service.buildPickListForOrder({ skuMap: sheet.skuMap, lineItems: [{ sku: 'UNKNOWN', quantity: 1 }] });
  assert.equal(pick.lineItems[0].ownPickRow.skipFdmLookahead, false);
});
