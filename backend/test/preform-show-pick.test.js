const test = require('node:test');
const assert = require('node:assert/strict');
const {
  applySheetPackingFlags, buildPrintCatalogFromSheet, buildPrintQueueItemsForCatalogSku,
  isPreformPartFileRequired, isPreformQueueItemEligible,
} = require('../printQueueService');

function fixture(queueKey = 'sls') {
  const type = queueKey === 'fdm' ? 'FDM' : 'SLS';
  const skuMap = new Map([
    ['KIT', { sku: 'KIT', type, hideOwnPickRow: true,
      componentItems: [{ sku: 'LIP', quantityMultiplier: 1, note: '2PCS' }, { sku: 'HIDDEN' }] }],
    ['LIP', { sku: 'LIP', type, hideOwnPickRow: false, cage: 'Yes' }],
    ['HIDDEN', { sku: 'HIDDEN', type, hideOwnPickRow: true, components: ['PIN'] }],
    ['PIN', { sku: 'PIN', type, rework: 'Yes' }],
  ]);
  const [item] = buildPrintQueueItemsForCatalogSku({ skuMap, sku: 'KIT', quantity: 3, queueKey });
  return { item, skuMap };
}

test('SHOW PICK No skips only that catalogue SLS model and retains printable descendants and row-note quantities', () => {
  const { item, skuMap } = fixture();
  assert.equal(item.requiresModelFile, false);
  assert.deepEqual(item.childItems.map(part => [part.sku, part.requiresModelFile, part.quantity]), [
    ['LIP', true, 6], ['HIDDEN', false, 3], ['PIN', true, 3],
  ]);
  assert.equal(item.childItems[0].requiresCage, true);
  assert.equal(item.childItems[2].isRework, true);
  assert.equal(isPreformQueueItemEligible(item), true, 'visible child remains buildable below a hidden parent');
  assert.equal(buildPrintCatalogFromSheet({ skuMap }).find(part => part.sku === 'KIT').requiresModelFile, false);
  skuMap.get('PIN').rework = 'No';
  skuMap.get('LIP').hideOwnPickRow = true;
  const [withGrandchild] = applySheetPackingFlags({ items: [item], skuMap });
  assert.equal(isPreformQueueItemEligible(withGrandchild), true, 'a visible grandchild is not lost below hidden ancestors');
});

test('eligibility needs a selected non-rework file-bearing root or child', () => {
  const root = { sourceType: 'catalog', requiresModelFile: false, childItems: [] };
  assert.equal(isPreformQueueItemEligible(root), false);
  const unavailable = [
    { requiresModelFile: false, quantity: 2 },
    { hideOwnPickRow: true, quantity: 2 },
    { isRework: true, quantity: 2 },
    { quantity: 2, preformBuildExcluded: true },
    { quantity: 2, preformBuildQuantity: 0 },
  ];
  assert.equal(isPreformQueueItemEligible({ ...root, childItems: unavailable }), false);
  assert.equal(isPreformQueueItemEligible({ ...root, childItems: [...unavailable,
    { requiresModelFile: true, quantity: 2, preformBuildQuantity: 1 }] }), true);
  assert.equal(isPreformQueueItemEligible({ ...root, requiresModelFile: true, childItems: unavailable }), true);
  assert.equal(isPreformQueueItemEligible({ ...root, requiresModelFile: true, isRework: true }), false);
});

test('current SHOW PICK values override stored SLS flags without rewriting historical quantities', () => {
  const { item, skuMap } = fixture();
  const historical = { ...item, savedBuild: { id: 1 }, requiresModelFile: true,
    childItems: item.childItems.map(part => ({ ...part, quantity: 99,
      requiresModelFile: false, hideOwnPickRow: true })) };
  const [current] = applySheetPackingFlags({ items: [historical], skuMap, refreshComponentQuantities: true });
  assert.equal(current.requiresModelFile, false);
  assert.equal(current.childItems[0].requiresModelFile, true);
  assert.equal(current.childItems[0].hideOwnPickRow, false, 'legacy hidden metadata must not override the fresh sheet');
  assert.equal(isPreformPartFileRequired(current.childItems[0]), true);
  assert.deepEqual(current.childItems.map(part => part.quantity), [99, 99, 99]);
  assert.equal(historical.childItems[0].requiresModelFile, false);
  skuMap.get('KIT').hideOwnPickRow = false;
  assert.equal(applySheetPackingFlags({ items: [current], skuMap })[0].requiresModelFile, true);
});

test('absent sheet rows preserve explicit file requirements and legacy rows default to a required model', () => {
  assert.equal(isPreformPartFileRequired({ sku: 'OLD' }), true);
  assert.equal(isPreformPartFileRequired({ requiresModelFile: false }), false);
  assert.equal(isPreformPartFileRequired({ hideOwnPickRow: true }), false);
  const items = [{ sku: 'OLD', requiresModelFile: false, childItems: [{ sku: 'CHILD' }] }];
  const [current] = applySheetPackingFlags({ items, skuMap: new Map() });
  assert.equal(current.requiresModelFile, false);
  assert.equal(current.childItems[0].requiresModelFile, true);
});

test('custom uploads ignore matching catalogue SHOW PICK and rework flags while CAD stays manual', () => {
  const { skuMap } = fixture();
  const custom = { sourceType: 'custom', sku: 'KIT', quantity: 7, customFileName: 'KIT.3mf',
    requiresModelFile: false, hideOwnPickRow: true, isRework: true, requiresCage: true,
    childItems: [{ sku: 'LIP', quantity: 99, requiresModelFile: false, isRework: true }] };
  assert.equal(isPreformPartFileRequired(custom), true);
  assert.equal(isPreformQueueItemEligible(custom), true);
  const [current] = applySheetPackingFlags({ items: [custom], skuMap, refreshComponentQuantities: true });
  assert.equal(current.requiresModelFile, true);
  assert.equal(current.isRework, false);
  assert.equal(current.requiresCage, true);
  assert.equal(current.quantity, 7);
  assert.strictEqual(current.childItems, custom.childItems, 'retain raw source metadata for snapshot validation');
  assert.equal(isPreformQueueItemEligible({ ...current, customFileName: 'KIT.STEP' }), false);
});

test('SHOW PICK does not remove FDM manufacturing models or descendants', () => {
  const { item, skuMap } = fixture('fdm');
  assert.equal(item.requiresModelFile, true);
  assert.deepEqual(item.childItems.map(part => part.requiresModelFile), [true, true, true]);
  const [current] = applySheetPackingFlags({ items: [{ ...item, requiresModelFile: false, hideOwnPickRow: true,
    childItems: item.childItems.map(part => ({ ...part, requiresModelFile: false, hideOwnPickRow: true })) }], skuMap });
  assert.equal(isPreformPartFileRequired(current), true);
  assert.equal(current.hideOwnPickRow, false);
  assert.deepEqual(current.childItems.map(part => part.requiresModelFile), [true, true, true]);
  assert.equal(current.childItems[0].quantity, 6);
});
