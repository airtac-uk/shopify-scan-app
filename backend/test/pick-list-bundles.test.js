'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { buildPickListForOrder, getNoteQuantityMultiplier } = require('../pickListService');

function sheetRow(sku, parts = [], options = {}) {
  const componentItems = parts.map(part => typeof part === 'string' ? { sku: part } : part);
  return [sku, { sku, pickType: 'DROP IN', components: componentItems.map(part => part.sku), componentItems, ...options }];
}

function orderLine(sku, group, quantity = 1) {
  return { id: `${group?.id || 'single'}-${sku}`, sku, quantity, bundleGroup: group };
}

function pieces(rows) {
  const result = {};
  for (const row of [...rows.mustPick, ...rows.deskItems, ...rows.reviewItems]) {
    result[row.sku] = (result[row.sku] || 0) + row.quantity * getNoteQuantityMultiplier(row.note);
  }
  return result;
}

// AT38664's two Shopify children and the relevant columns from their sheet rows.
const group = { id: 'bundle-1', variantSku: 'CLONE-MK23-M4', quantity: 1 };
const hidden = { hideOwnPickRow: true, type: 'ADAPTER', pickType: 'RACKED' };
const sheet = new Map([
  sheetRow('CLONE-MK23-M4', ['MK23-BASE', 'MOD-BASE-M4', 'MK23-M4-PLATE',
    { sku: 'M2-16MM-SCREW', note: '2pcs' }, { sku: 'M2X10MM-COUNTERSUNK', note: '6pcs' }], hidden),
  sheetRow('CLONE-MK23-BASE', ['MK23-BASE', 'MK23-GR-SHIM-1', { sku: 'MK23-GR-SHIM-2', note: '4PCS' }], hidden),
  sheetRow('MK23-BASE', [{ sku: 'MK23-FL', note: '2PCS' }, 'MK23-GR'], { pickType: 'RACKED' }),
  sheetRow('MOD-BASE-M4', ['MOD-BASE-M4-SHIM-2'], { pickType: 'RACKED' }),
  sheetRow('MK23-M4-PLATE', [], { location: 'A1-D-4' }),
  sheetRow('M2-16MM-SCREW', [], { pickType: 'DESK ITEM' }),
  sheetRow('M2X10MM-COUNTERSUNK', [], { pickType: 'DESK ITEM', location: 'B3-I-7' }),
  ...['MK23-FL', 'MK23-GR', 'MK23-GR-SHIM-1', 'MK23-GR-SHIM-2', 'MOD-BASE-M4-SHIM-2'].map(sku => sheetRow(sku)),
]);
const childParts = {
  'MK23-BASE': 1, 'MK23-FL': 2, 'MK23-GR': 1, 'MK23-GR-SHIM-1': 1, 'MK23-GR-SHIM-2': 4,
  'MOD-BASE-M4': 1, 'MOD-BASE-M4-SHIM-2': 1,
};
const extraParts = { 'MK23-M4-PLATE': 1, 'M2-16MM-SCREW': 2, 'M2X10MM-COUNTERSUNK': 6 };
const children = bundle => ['CLONE-MK23-BASE', 'MOD-BASE-M4'].map(sku => orderLine(sku, bundle, bundle.quantity));

test('AT38664 adds just the missing plate and desk items while preserving both child lists', () => {
  const lines = children(group);
  const pick = buildPickListForOrder({ skuMap: sheet, lineItems: lines });
  assert.deepEqual(lines, children(group));
  assert.deepEqual(pick.lineItems.map(line => line.sku), ['CLONE-MK23-BASE', 'MOD-BASE-M4', 'CLONE-MK23-M4']);
  const extras = pick.lineItems[2];
  assert.equal(extras.bundleExtras, true);
  assert.equal(extras.ownPickRow, null);
  assert.equal(extras.bundleGroupId, group.id);
  assert.deepEqual(extras.builderItems, []);
  assert.deepEqual(pieces(extras), extraParts);
  assert.deepEqual(extras.mustPick.map(row => row.location), ['A1-D-4']);
  assert.deepEqual(extras.deskItems.map(row => row.note), ['2pcs', '6pcs']);
  assert.deepEqual(pieces(pick.totals), { ...childParts, ...extraParts });
});

test('missing, blank or unknown parent SKU still expands both children and their nested rows', () => {
  for (const variantSku of [undefined, null, '  ', 'NOT-IN-SHEET']) {
    const lineItems = children({ ...group, title: group.variantSku, variantSku });
    const pick = buildPickListForOrder({ skuMap: sheet, lineItems });
    assert.equal(pick.lineItems.length, 2);
    assert.deepEqual(pieces(pick.totals), childParts);
  }
});

test('without a parent SKU, a part supplied as a Shopify child and on another child row is picked once', () => {
  const skuMap = new Map([
    sheetRow('A', ['B', 'A-ONLY', { sku: 'PIN', note: '4PCS' }], hidden),
    sheetRow('B', ['B-ONLY']), sheetRow('A-ONLY'), sheetRow('B-ONLY'), sheetRow('PIN'),
  ]);
  const bundle = { id: 'no-sku', quantity: 1 };
  const lines = ['A', 'B', 'PIN'].map(sku => orderLine(sku, bundle));
  for (const lineItems of [lines, [...lines].reverse()]) {
    const pick = buildPickListForOrder({ skuMap, lineItems });
    assert.deepEqual(pieces(pick.totals), { B: 1, 'B-ONLY': 1, 'A-ONLY': 1, PIN: 4 });
    assert.deepEqual(pieces(pick.lineItems.find(line => line.sku === 'A')), { 'A-ONLY': 1, PIN: 3 });
    assert.equal(pick.lineItems.length, 3);
  }
});

test('a second child on its own order line outside a bundle still needs all its parts', () => {
  const skuMap = new Map([sheetRow('A', ['B']), sheetRow('B', ['C']), sheetRow('C')]);
  const bundle = { id: 'no-sku', quantity: 1 };
  const lineItems = [orderLine('A', bundle), orderLine('B', bundle, 2), orderLine('B', null, 3)];
  const pick = buildPickListForOrder({ skuMap, lineItems });
  assert.deepEqual(pieces(pick.totals), { A: 1, B: 5, C: 5 });
});

test('overlapping parent and child rows cannot recreate a covered subtree', () => {
  const skuMap = new Map([
    sheetRow('KIT', ['A', 'B', 'PLATE']), sheetRow('A', ['B']), sheetRow('B', ['PIN']),
    sheetRow('PIN'), sheetRow('PLATE'),
  ]);
  const bundle = { ...group, variantSku: 'KIT' };
  const pick = buildPickListForOrder({ skuMap, lineItems: [orderLine('A', bundle), orderLine('B', bundle)] });
  assert.deepEqual(pieces(pick.totals), { A: 1, B: 1, PIN: 1, PLATE: 1 });
  assert.deepEqual(pieces(pick.lineItems.find(line => line.bundleExtras)), { PLATE: 1 });
});

test('bundle quantities, other bundles and standalone parts remain independent', () => {
  const second = { ...group, id: 'bundle-2', variantSku: ' clone-mk23-m4 ', quantity: 2 };
  const lineItems = [...children(second), orderLine('MK23-M4-PLATE', null, 5), ...children(group)].reverse();
  const pick = buildPickListForOrder({ skuMap: sheet, lineItems });
  const extras = pick.lineItems.filter(line => line.bundleExtras);
  assert.equal(extras.length, 2);
  assert.deepEqual(pieces(extras.find(line => line.bundleGroupId === group.id)), extraParts);
  assert.deepEqual(pieces(extras.find(line => line.bundleGroupId === second.id)), {
    'MK23-M4-PLATE': 2, 'M2-16MM-SCREW': 4, 'M2X10MM-COUNTERSUNK': 12,
  });
  assert.equal(pieces(pick.totals)['MK23-M4-PLATE'], 8);
  assert.equal(pieces(pick.totals)['MK23-FL'], 6);
});

test('consume child coverage once across repeated cells, preserving only the missing pieces and instructions', () => {
  const skuMap = new Map([
    sheetRow('KIT', [{ sku: 'BOLT', note: '2pcs' }, { sku: 'BOLT', note: '6PCS use brass' }, 'PIN']),
    sheetRow('CHILD', [{ sku: 'BOLT', quantityMultiplier: 3 }, { sku: 'PIN', note: 'x4' }], hidden),
    sheetRow('BOLT'), sheetRow('PIN'),
  ]);
  const lineItems = [orderLine('CHILD', { ...group, variantSku: 'KIT' })];
  const pick = buildPickListForOrder({ skuMap, lineItems });
  assert.deepEqual(pieces(pick.totals), { BOLT: 8, PIN: 4 });
  const extras = pick.lineItems.find(line => line.bundleExtras);
  assert.deepEqual(pieces(extras), { BOLT: 5 });
  assert.equal(extras.mustPick[0].note, 'use brass');
});

test('a visible parent is never picked as an extra and fully covered groups have no extra card', () => {
  const skuMap = new Map([
    sheetRow('KIT', [{ sku: 'PIN', note: 'Qty: 4' }]),
    sheetRow('A', [{ sku: 'PIN', note: '2pcs' }]), sheetRow('B', [{ sku: 'PIN', quantityMultiplier: 2 }]),
    sheetRow('PIN'),
  ]);
  const bundle = { ...group, variantSku: 'KIT' };
  const pick = buildPickListForOrder({ skuMap, lineItems: [orderLine('A', bundle), orderLine('B', bundle)] });
  assert.deepEqual(pieces(pick.totals), { A: 1, B: 1, PIN: 4 });
  assert.equal(pick.lineItems.length, 2);
});
