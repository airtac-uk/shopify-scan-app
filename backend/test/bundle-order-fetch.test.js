'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { normalizeSku } = require('../pickListService');
const { buildFdmLookaheadDemand, bundleFieldFallback, fetchFdmUnpickedOrders, remainingLineItems } = require('../fdmLookaheadService');

const group = { id: 'group-1', title: 'Kit', quantity: 2, variantSku: 'KIT' };
const line = (sku, quantity, unfulfilledQuantity = quantity) => ({
  id: sku, sku, quantity, currentQuantity: quantity, unfulfilledQuantity, lineItemGroup: group,
});
const connection = (nodes, endCursor = null) => ({
  edges: nodes.map(node => ({ node })), pageInfo: { hasNextPage: Boolean(endCursor), endCursor },
});

// Exercise the actual query builder and normalizer without starting the app.
function picker() {
  const source = fs.readFileSync(path.join(__dirname, '../routes.js'), 'utf8');
  const context = vm.createContext({
    ORDER_LOOKUP_CANDIDATE_LIMIT: 10, ORDER_WORKFLOW_STATUS_FIELDS: '', ORDER_TRACKER_METAFIELD_FIELD: '',
    normalizeSku, bundleFieldFallback, normalizeShopifyLineItemMoney: () => ({}), normalizeShopifyImage: () => ({}),
  });
  vm.runInContext(source.slice(source.indexOf('function includesMissingPurchasingEntityFieldError('),
    source.indexOf('async function ensureGeckoboardDataset(')), context);
  vm.runInContext(source.slice(source.indexOf('function buildCurrentOrderLineItems('),
    source.indexOf('function normalizeOrderShippingDestination(')), context);
  return context;
}

test('picker requests the bundle SKU and keeps it separate from the ordered child SKU', async () => {
  const { fetchPickListOrderResponse, buildCurrentOrderLineItems } = picker();
  const client = { graphql: async query => {
    assert.match(query, /lineItemGroup\s*{[^}]*variantSku/);
    return { data: { orders: connection([{ lineItems: connection([line('A', 2)]) }]) } };
  } };
  const { response } = await fetchPickListOrderResponse({ client });
  const [child] = buildCurrentOrderLineItems(response.data.orders.edges[0].node.lineItems.edges);
  assert.equal(child.sku, 'A');
  assert.deepEqual({ ...child.bundleGroup }, group);
});

test('older Shopify schemas retain all supported group and image fields', async () => {
  const { fetchPickListOrderResponse } = picker();
  for (const missing of ['variantSku', 'lineItemGroup']) {
    const calls = [];
    const client = { graphql: async query => {
      calls.push(query);
      if (calls.length === 1) throw new Error(missing === 'variantSku'
        ? "Field 'variantSku' doesn't exist on type 'LineItemGroup'"
        : 'Cannot query field "lineItemGroup" on type "LineItem".');
      return { data: {} };
    } };
    const result = await fetchPickListOrderResponse({ client, includeProductImages: true });
    assert.equal(calls.length, 2);
    assert.doesNotMatch(calls[1], /variantSku/);
    assert.match(calls[1], /featuredImage/);
    assert.equal(result.bundleMetadataSupported, missing === 'variantSku');
    if (missing === 'variantSku') assert.match(calls[1], /lineItemGroup\s*{\s*id\s+title\s+quantity\s*}/);
    else assert.doesNotMatch(calls[1], /lineItemGroup/);
  }
  await assert.rejects(fetchPickListOrderResponse({ client: { graphql: async () => {
    throw new Error('Access denied to lineItemGroup');
  } } }), /Access denied/);
});

test('FDM uses the same group selection for initial and paginated lines, including schema fallback', async () => {
  for (const legacy of [false, true]) {
    const calls = [];
    const client = { graphql: async query => {
      calls.push(query);
      if (legacy && calls.length === 1) return { errors: [{ extensions: { code: 'undefinedField', fieldName: 'variantSku' } }] };
      const more = query.includes('FdmLookaheadOrderLines');
      const child = line(more ? 'B' : 'A', 2);
      if (legacy) child.lineItemGroup = { id: group.id, quantity: group.quantity, title: group.title };
      const order = { id: 'order', name: '#1', tags: ['new_order'],
        lineItems: connection([child], more ? null : 'next') };
      return { data: more ? { order } : { orders: connection([order]) } };
    } };
    const { orders } = await fetchFdmUnpickedOrders({ client, maxPages: 2, throttleRetries: 0 });
    assert.equal(calls.length, legacy ? 3 : 2);
    for (const query of calls.slice(-2)) {
      assert.match(query, /lineItemGroup\s*{\s*id\s+title\s+quantity/);
      assert.equal(query.includes('variantSku'), !legacy);
    }
    const lines = remainingLineItems(orders[0]);
    assert.deepEqual(lines.map(item => item.bundleGroup.variantSku), legacy ? ['', ''] : ['KIT', 'KIT']);
    assert.deepEqual(lines.map(item => item.bundleGroup.id), ['group-1', 'group-1']);
  }
});

test('FDM infers remaining whole bundles only when all member quantities agree', () => {
  const remaining = (a, b) => remainingLineItems({ lineItems: [line('A', 2, a), line('B', 4, b)] });
  const half = remaining(1, 2);
  assert.deepEqual(half.map(item => item.bundleGroup), Array(2).fill({ ...group, quantity: 1 }));
  assert.equal(group.quantity, 2);
  for (const lines of [remaining(0, 2), remaining(1, 4), remaining(1, 1)]) {
    assert.ok(lines.every(item => !item.bundleGroup.variantSku));
  }
  assert.deepEqual(remaining(0, 2).map(item => [item.sku, item.quantity]), [['B', 2]]);
});

test('FDM adds parent extras once per outstanding kit without re-adding fulfilled children', () => {
  const skuMap = new Map(['KIT', 'A', 'B', 'EXTRA'].map(sku => [sku, { sku, type: 'FDM', pickType: 'DESK ITEM', components: [] }]));
  skuMap.get('KIT').components = ['A', 'B', 'EXTRA'];
  skuMap.get('KIT').componentItems = [
    { sku: 'A', quantityMultiplier: 1 }, { sku: 'B', quantityMultiplier: 2 },
    { sku: 'EXTRA', quantityMultiplier: 1, note: '2PCS' },
  ];
  const demand = (a, b) => {
    const lineItems = connection([line('A', 2, a), line('B', 4, b)]);
    const orders = [{ id: 'order', name: '#1', tags: ['new_order'], lineItems }];
    return buildFdmLookaheadDemand({ skuMap, orders }).totals.map(item => [item.sku, item.quantity]);
  };
  assert.deepEqual(demand(2, 4), [['A', 2], ['B', 4], ['EXTRA', 4]]);
  assert.deepEqual(demand(1, 2), [['A', 1], ['B', 2], ['EXTRA', 2]]);
  assert.deepEqual(demand(0, 2), [['B', 2]]);
});
