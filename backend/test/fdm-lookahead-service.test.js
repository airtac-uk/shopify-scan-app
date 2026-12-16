'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { buildFdmLookaheadDemand, fetchFdmUnpickedOrders, createFdmLookaheadService, isUnpickedOrder, awaitingDemands,
  buildFdmOrderPartVariants } = require('../fdmLookaheadService');

const shop = 'lookahead-shop';
const row = (sku, options = {}) => [sku, { sku, title: sku, type: 'FDM', pickType: 'DESK ITEM', components: [], ...options }];
const line = (sku, quantity = 1, extra = {}) => ({ id: `line-${sku}`, sku, title: sku, quantity, currentQuantity: quantity, unfulfilledQuantity: quantity, ...extra });
const order = (id = 'order-1', lines = [line('PART')], extra = {}) => ({ id, name: `#${id}`, createdAt: '2026-12-15T10:00:00Z',
  updatedAt: '2026-12-15T10:00:00Z', tags: ['new_order'], displayFulfillmentStatus: 'UNFULFILLED', lineItems: lines, ...extra });
const sheet = () => new Map([row('PART', { rsq: 50 }), row('OTHER'), row('REWORK', { rework: 'Yes' })]);
const connection = (nodes, next = false, cursor = null) => ({ edges: nodes.map(node => ({ node, cursor: node.id })), pageInfo: { hasNextPage: next, endCursor: cursor } });
const wireOrder = (value, { next = false, cursor = null } = {}) => ({ ...value, lineItems: connection(value.lineItems, next, cursor) });

test('unpicked demand is exact remaining ordered quantity, not RSQ or original refunded/fulfilled quantity', () => {
  const built = buildFdmLookaheadDemand({ skuMap: sheet(), orders: [order('one', [line('PART', 12, { currentQuantity: 7, unfulfilledQuantity: 2 })]),
    order('two', [line('PART', 3)]), order('zero', [line('PART', 5, { currentQuantity: 0, unfulfilledQuantity: 4 })])] });
  assert.equal(built.totals[0].quantity, 5); assert.equal(built.totals[0].orderCount, 2);
  assert.equal(built.partQuantity, 5); assert.equal(built.scannedOrderCount, 3);
  assert.equal(built.orders.find(entry => entry.orderId === 'one').parts[0].quantity, 2);
});

test('hidden FDM roots and nested components use the same explicit and parent-row note multipliers as picking', () => {
  const skuMap = new Map([
    row('ASSEMBLY', { type: 'ADAPTER', pickType: 'RACKED', hideOwnPickRow: true,
      components: ['MID', 'SHARED'], componentItems: [{ sku: 'MID', quantityMultiplier: 2, note: '' }, { sku: 'SHARED', quantityMultiplier: 1, note: '2PCS' }] }),
    row('MID', { hideOwnPickRow: true, components: ['SHARED'], componentItems: [{ sku: 'SHARED', quantityMultiplier: 3, note: '4PCS' }] }),
    row('SHARED', { note: '99PCS' }), row('DIRECT', { hideOwnPickRow: true, note: '2PCS' }),
  ]);
  const before = JSON.stringify([...skuMap]);
  const built = buildFdmLookaheadDemand({ skuMap, orders: [order('one', [line('ASSEMBLY', 2), line('DIRECT', 3)])] });
  const amounts = new Map(built.totals.map(part => [part.sku, part.quantity]));
  assert.equal(amounts.get('MID'), 4);
  assert.equal(amounts.get('SHARED'), 52, '2 × 2 × 3 × 4PCS plus 2 × 2PCS, never own-row 99PCS');
  assert.equal(amounts.get('DIRECT'), 6); assert.equal(amounts.has('ASSEMBLY'), false);
  assert.equal(JSON.stringify([...skuMap]), before, 'manufacturing expansion does not unhide the picker sheet');
});

test('HYP grip variants expand their independently pickable FDM components without duplicating a receiver BOM grip', () => {
  const skuMap = new Map([
    row('TM-MWS-HYP-556-S2', { type: 'ADAPTER', pickType: 'RACKED', components: ['T2-GRIP'], hideOwnPickRow: true }),
    row('T2-GRIP', { type: 'SLS', pickType: 'DROP IN', components: ['GRIP-INSERT'] }),
    row('T1P-DDTG', { type: 'SLS', components: ['OTHER-INSERT'] }), row('GRIP-INSERT'), row('OTHER-INSERT'),
  ]);
  const hyp = (id, grip, quantity) => line('TM-MWS-HYP-556-S2', quantity, { id, title: 'HYP-AR receiver', variantTitle: `Black / ${grip}`,
    selectedOptions: [{ name: 'Grip Type', value: grip }] });
  const duplicate = buildFdmLookaheadDemand({ skuMap, orders: [order('one', [hyp('k2', 'K2 Style Grip', 2)])] });
  assert.deepEqual(duplicate.totals.map(part => [part.sku, part.quantity]), [['GRIP-INSERT', 2]]);
  skuMap.get('TM-MWS-HYP-556-S2').components = [];
  const built = buildFdmLookaheadDemand({ skuMap, orders: [order('one', [hyp('k2', 'K2 Style Grip', 2), hyp('dd', 'Textured Dead Drop Grip', 3)])] });
  assert.deepEqual(built.totals.map(part => [part.sku, part.quantity]), [['GRIP-INSERT', 2], ['OTHER-INSERT', 3]]);
});

test('shared-SKU variants retain exact per-variant remaining quantities without duplicating demand', () => {
  const built = buildFdmLookaheadDemand({ skuMap: sheet(), orders: [order('one', [
    line('PART', 4, { id: 'black', variantId: 'variant-black', variantTitle: 'Black', unfulfilledQuantity: 2 }),
    line('PART', 3, { id: 'tan', variantId: 'variant-tan', variantTitle: 'Tan' }),
    line('PART', 1, { id: 'black-again', variantId: 'variant-black', variantTitle: 'Black' }),
  ])] });
  assert.equal(built.demands.length, 1);
  assert.equal(built.demands[0].quantity, 6);
  assert.deepEqual(built.demands[0].variants, [
    { variantId: 'variant-black', variantTitle: 'Black', quantity: 3, context: 'part', sourceSku: 'PART', sourceTitle: 'PART' },
    { variantId: 'variant-tan', variantTitle: 'Tan', quantity: 3, context: 'part', sourceSku: 'PART', sourceTitle: 'PART' },
  ]);
});

test('sub-SKU variants describe their ordered parent and use the correct BOM and parent-cell note multipliers', () => {
  const skuMap = new Map([
    row('ASSEMBLY', { type: 'ADAPTER', components: ['PART'], componentItems: [{ sku: 'PART', quantityMultiplier: 2, note: '3PCS' }] }),
    row('PART'),
  ]);
  const built = buildFdmLookaheadDemand({ skuMap, orders: [order('one', [
    line('ASSEMBLY', 2, { id: 'black', title: 'Assembly', variantId: 'black', variantTitle: 'Black' }),
    line('ASSEMBLY', 1, { id: 'tan', title: 'Assembly', variantId: 'tan', variantTitle: 'Tan' }),
    line('PART', 2, { id: 'red', title: 'Loose part', variantId: 'red', variantTitle: 'Red' }),
  ])] });
  const part = built.demands[0];
  assert.equal(part.quantity, 20);
  assert.deepEqual(part.variants.map(variant => [variant.context, variant.sourceSku, variant.variantTitle, variant.quantity]),
    [['parent', 'ASSEMBLY', 'Black', 12], ['parent', 'ASSEMBLY', 'Tan', 6], ['part', 'PART', 'Red', 2]]);
  assert.equal(part.variants.reduce((sum, variant) => sum + variant.quantity, 0), part.quantity);
});

test('derived HYP grip parts keep the original HYP variant as parent context', () => {
  const skuMap = new Map([
    row('TM-MWS-HYP-556-S2', { type: 'ADAPTER', pickType: 'RACKED', components: ['T2-GRIP'] }),
    row('T2-GRIP', { type: 'SLS', components: ['GRIP-INSERT'] }), row('GRIP-INSERT'),
  ]);
  const built = buildFdmLookaheadDemand({ skuMap, orders: [order('one', [line('TM-MWS-HYP-556-S2', 2, {
    id: 'hyp', title: 'HYP-AR receiver', variantId: 'hyp-black', variantTitle: 'Black / K2 Style Grip',
    selectedOptions: [{ name: 'Grip Type', value: 'K2 Style Grip' }],
  })])] });
  assert.equal(built.demands.length, 1);
  assert.equal(built.demands[0].quantity, 2);
  assert.deepEqual(built.demands[0].variants, [{ variantId: 'hyp-black', variantTitle: 'Black / K2 Style Grip',
    quantity: 2, context: 'parent', sourceSku: 'TM-MWS-HYP-556-S2', sourceTitle: 'HYP-AR receiver' }]);
});

test('default variants are quiet while meaningful selected options and cross-order totals retain their quantities', () => {
  const built = buildFdmLookaheadDemand({ skuMap: sheet(), orders: [order('one', [
    line('PART', 2, { id: 'default', variantId: 'default', variantTitle: 'Default Title', selectedOptions: [{ name: 'Title', value: 'Default Title' }] }),
    line('PART', 3, { id: 'black', variantId: 'black', selectedOptions: [{ name: 'Colour', value: 'Black' }] }),
  ]), order('two', [line('PART', 4, { variantId: 'black', variantTitle: 'Black' })])] });
  assert.equal(built.demands[0].quantity, 5);
  assert.equal(built.demands[0].variants.length, 1);
  assert.equal(built.demands[0].variants[0].quantity, 3);
  assert.equal(built.totals[0].quantity, 9);
  assert.equal(built.totals[0].variants[0].quantity, 7);
});

test('explicit order variant lookup accepts GraphQL lines and includes parts excluded from automatic lookahead', () => {
  const skuMap = new Map([row('PART', { skipFdmLookahead: true })]);
  const value = order('one', [line('PART', 3, { variantId: 'tan', variantTitle: 'Tan' })]);
  assert.equal(buildFdmLookaheadDemand({ skuMap, orders: [value] }).demands.length, 0);
  const variants = buildFdmOrderPartVariants({ skuMap, lineItems: connection(value.lineItems) });
  assert.equal(variants.get('PART')[0].variantTitle, 'Tan');
  assert.equal(variants.get('PART')[0].quantity, 3);
});

test('inconsistent expanded variant quantities fail instead of overstating a part’s provenance', () => {
  assert.throws(() => buildFdmLookaheadDemand({ skuMap: sheet(), orders: [order()], buildPickList: () => ({
    totals: { deskItems: [{ sku: 'PART', quantity: 1 }] },
    lineItems: [{ orderLineId: 'line-PART', sku: 'PART', variantTitle: 'Black', deskItems: [{ sku: 'PART', quantity: 2 }] }],
  }) }), /variants exceed/);
});

test('rework FDM requirements stay in demand while non-FDM sheet types stay out', () => {
  const skuMap = new Map([...sheet(), row('METAL', { type: 'CNC' }), row('RESIN', { type: 'SLS' })]);
  const built = buildFdmLookaheadDemand({ skuMap, orders: [order('one', [line('REWORK', 2), line('METAL'), line('RESIN')])] });
  assert.deepEqual(built.demands.map(part => [part.sku, part.quantity, part.isRework]), [['REWORK', 2, true]]);
});

test('SKIP FDM LOOKAHEAD suppresses the flagged expanded part without suppressing its parent or other components', () => {
  const skuMap = new Map([
    row('ADAPTER', { type: 'ADAPTER', pickType: 'RACKED', components: ['PARENT'] }),
    row('PARENT', { components: ['BATCHED', 'FRESH'] }),
    row('BATCHED', { skipFdmLookahead: true, components: ['INSERT'] }), row('INSERT'), row('FRESH'),
  ]);
  const built = buildFdmLookaheadDemand({ skuMap, orders: [order('one', [line('ADAPTER', 2)])] });
  assert.deepEqual(built.demands.map(part => [part.sku, part.quantity]), [['FRESH', 2], ['INSERT', 2], ['PARENT', 2]]);
  assert.equal(skuMap.get('BATCHED').skipFdmLookahead, true);
});

test('direct flagged FDM products are skipped while blank, No and other unflagged parts still look ahead', () => {
  const skuMap = new Map([row('BATCHED', { skipFdmLookahead: true }), row('NO', { skipFdmLookahead: false }), row('BLANK')]);
  const built = buildFdmLookaheadDemand({ skuMap, orders: [order('one', [line('BATCHED', 3), line('NO', 2), line('BLANK')]),
    order('batched-only', [line('BATCHED', 10)])] });
  assert.deepEqual(built.totals.map(part => [part.sku, part.quantity]), [['BLANK', 1], ['NO', 2]]);
  assert.equal(built.orderCount, 1); assert.equal(built.partQuantity, 3);
});

test('an operator can request a skipped FDM part through Awaiting Parts while other orders still skip it', async () => {
  const f = serviceFixture({ fetchSheet: async () => ({ skuMap: new Map([row('PART', { skipFdmLookahead: true })]) }),
    getAwaitingParts: async () => [{ partSku: 'PART', orders: [{ orderId: 'awaiting', orderNumber: '#awaiting', quantity: 3,
      createdAt: '2026-12-15T11:00:00Z', reportedBy: 'Operator' }] }] });
  f.setOrders([order('forecast', [line('PART', 5)]), order('awaiting', [line('PART', 8)])]);
  const result = await f.service.refresh({ shop });
  assert.deepEqual(f.calls[0].demands.map(part => [part.orderId, part.sku, part.quantity, part.demandType]),
    [['awaiting', 'PART', 3, 'awaiting']]);
  assert.equal(f.calls[0].demands[0].requestedBy, 'Operator');
  assert.equal(result.unpickedOrderCount, 0); assert.equal(result.awaitingOrderCount, 1);
});

test('cancelled, closed, fulfilled, held or already picked orders cannot generate lookahead demand even with a stale new_order tag', () => {
  const rejected = [order('cancel', undefined, { cancelledAt: 'today' }), order('closed', undefined, { closedAt: 'today' }),
    order('fulfil', undefined, { displayFulfillmentStatus: 'FULFILLED' }), order('refund', undefined, { displayFinancialStatus: 'REFUNDED' }),
    order('held', undefined, { tags: ['new_order', 'on_hold'] }), order('racked', undefined, { tags: ['new_order', 'racked_up'] }),
    order('await', undefined, { tags: ['new_order', 'awaiting_parts'] }), order('nonew', undefined, { tags: [] })];
  const built = buildFdmLookaheadDemand({ skuMap: sheet(), orders: [...rejected, order('local-picked'), order('valid')],
    trackers: [{ orderId: 'local-picked', currentStageKey: 'queued' }] });
  assert.deepEqual(built.orders.map(entry => entry.orderId), ['valid']);
  assert.equal(isUnpickedOrder(order(), { currentStageKey: 'received', workflowStatus: 'CANCELLED' }), false);
  assert.equal(isUnpickedOrder(order(), null, new Set(['order-1'])), false);
});

test('duplicate order IDs, duplicate line IDs and invalid quantities fail the complete snapshot instead of silently undercounting', () => {
  assert.throws(() => buildFdmLookaheadDemand({ skuMap: sheet(), orders: [order(), order()] }), /repeated order/);
  assert.throws(() => buildFdmLookaheadDemand({ skuMap: sheet(), orders: [order('one', [line('PART'), line('PART')])] }), /duplicate line/);
  assert.throws(() => buildFdmLookaheadDemand({ skuMap: sheet(), orders: [order('one', [line('PART', 1, { unfulfilledQuantity: -1 })])] }), /invalid remaining/);
});

test('all order and line-item pages are fetched with bounded request-cost defaults before a complete snapshot is returned', async () => {
  const first = wireOrder(order('one', [line('PART')] ), { next: true, cursor: 'line-cursor' });
  const second = wireOrder(order('two', [line('OTHER', 2)]));
  const calls = [];
  const client = { graphql: async (query, { variables }) => {
    calls.push({ query, variables });
    if (query.includes('FdmLookaheadOrderLines')) return { data: { order: { id: 'one', updatedAt: first.updatedAt,
      lineItems: connection([line('OTHER', 3)]) } } };
    return { data: { orders: variables.after ? connection([second]) : connection([first], true, 'order-cursor') } };
  } };
  const snapshot = await fetchFdmUnpickedOrders({ client });
  assert.equal(snapshot.complete, true); assert.equal(snapshot.pagesFetched, 2); assert.equal(snapshot.linePagesFetched, 1);
  assert.equal(snapshot.orders[0].lineItems.edges.length, 2);
  assert.deepEqual(calls[0].variables, { first: 20, after: null, lineFirst: 10 });
  assert.equal(calls[1].variables.first, 100); assert.match(calls[0].query, /tag:new_order status:open/);
  const built = buildFdmLookaheadDemand({ orders: snapshot.orders, skuMap: sheet() });
  assert.equal(built.totals.find(part => part.sku === 'OTHER').quantity, 5);
});

test('a changing paginated order is rejected rather than mixing quantities from two order versions', async () => {
  const first = wireOrder(order('one'), { next: true, cursor: 'cursor' });
  const client = { graphql: async query => query.includes('FdmLookaheadOrderLines')
    ? { data: { order: { id: 'one', updatedAt: 'changed', lineItems: connection([line('OTHER')]) } } }
    : { data: { orders: connection([first]) } } };
  await assert.rejects(fetchFdmUnpickedOrders({ client }), /changed while/);
});

test('malformed pages, repeated cursors and truncated remaining quantities never become a complete snapshot', async () => {
  await assert.rejects(fetchFdmUnpickedOrders({ client: { graphql: async () => ({ data: { orders: connection([], true, 'still-more') } }) } }), /pagination is incomplete/);
  const incomplete = wireOrder(order()); delete incomplete.lineItems.edges[0].node.unfulfilledQuantity;
  await assert.rejects(fetchFdmUnpickedOrders({ client: { graphql: async () => ({ data: { orders: connection([incomplete]) } }) } }), /remaining line quantities/);
  await assert.rejects(fetchFdmUnpickedOrders({ maxPages: 1, client: { graphql: async () => ({ data: { orders: connection([wireOrder(order())], true, 'next') } }) } }), /safety limit/);
  let count = 0;
  await assert.rejects(fetchFdmUnpickedOrders({ client: { graphql: async () => ({ data: { orders: connection([wireOrder(order(`page-${++count}`))], true, 'unchanged') } }) } }), /pagination did not advance/);
});

test('bounded Shopify throttle retries preserve cursor and fail closed if retries are exhausted', async () => {
  const waits = [], variables = []; let requests = 0;
  const throttled = { errors: [{ message: 'Throttled', extensions: { code: 'THROTTLED' } }],
    extensions: { cost: { requestedQueryCost: 80, throttleStatus: { currentlyAvailable: 30, restoreRate: 50 } } } };
  const client = { graphql: async (_query, args) => { variables.push(args.variables); return ++requests < 3 ? throttled : { data: { orders: connection([]) } }; } };
  const result = await fetchFdmUnpickedOrders({ client, wait: async ms => waits.push(ms) });
  assert.equal(result.complete, true); assert.deepEqual(waits, [1000, 1000]); assert.deepEqual(variables[0], variables[2]);
  await assert.rejects(fetchFdmUnpickedOrders({ client: { graphql: async () => throttled }, wait: async () => {} }), { code: 'FDM_LOOKAHEAD_FETCH_FAILED' });
});

test('optional access verification reads existing grants before pagination and reports all-order access without exposing scopes', async () => {
  const calls = [];
  const client = { graphql: async (query, { variables }) => {
    calls.push({ query, variables });
    if (query.includes('FdmLookaheadAccessScope')) return { data: { currentAppInstallation: { accessScopes:
      ['read_orders', 'read_all_orders', 'private_unused_handle'].map(handle => ({ handle })) } } };
    return { data: { orders: connection([]) } };
  } };
  const verified = await fetchFdmUnpickedOrders({ client, verifyAccessScope: true, maxPages: 1 });
  assert.equal(calls.length, 2); assert.match(calls[0].query, /currentAppInstallation\s*\{\s*accessScopes/);
  assert.equal(verified.historyScope, 'all'); assert.equal(verified.historyWarning, '');
  assert.doesNotMatch(JSON.stringify(verified), /private_unused_handle|accessScopes/);
  calls.length = 0;
  const ordinary = await fetchFdmUnpickedOrders({ client });
  assert.equal(calls.length, 1); assert.equal(ordinary.historyScope, undefined, 'unchecked access must not be described as all-order access');
});

test('write-order access without read_all_orders explicitly reports the 60-day history window', async () => {
  const result = await fetchFdmUnpickedOrders({ verifyAccessScope: true, client: { graphql: async query =>
    query.includes('FdmLookaheadAccessScope')
      ? { data: { currentAppInstallation: { accessScopes: [{ handle: 'write_orders' }] } } }
      : { data: { orders: connection([]) } } } });
  assert.equal(result.complete, true); assert.equal(result.historyScope, 'last_60_days');
  assert.match(result.historyWarning, /last 60 days/); assert.match(result.historyWarning, /Older unpicked orders may be missing/);
});

test('unverified or missing order access fails before fetching order pages instead of implying an empty complete history', async () => {
  for (const [installation, code] of [[null, 'FDM_LOOKAHEAD_SCOPE_UNVERIFIED'],
    [{ accessScopes: [{ handle: 'read_products' }] }, 'FDM_LOOKAHEAD_SCOPE_MISSING']]) {
    let requests = 0;
    await assert.rejects(fetchFdmUnpickedOrders({ verifyAccessScope: true, client: { graphql: async query => {
      requests++; assert.match(query, /FdmLookaheadAccessScope/); return { data: { currentAppInstallation: installation } };
    } } }), { code });
    assert.equal(requests, 1);
  }
});

function serviceFixture(options = {}) {
  let time = Date.parse('2026-12-15T12:00:00Z'), currentOrders = [order()], failure = false, snapshotComplete = true;
  const calls = [], store = { reconcileFdmLookahead: args => { calls.push(args); return { required: args.demands.reduce((sum, part) => sum + part.quantity, 0), queued: 1 }; } };
  const service = createFdmLookaheadService({ store, now: () => new Date(time),
    fetchOrders: async () => { if (failure) throw new Error('private token=do-not-show'); return { orders: currentOrders, complete: snapshotComplete, pagesFetched: 1 }; },
    fetchSheet: async () => ({ skuMap: sheet(), notesEnabled: true, notesLoaded: true }), ...options });
  return { service, calls, store, advance: ms => { time += ms; }, setOrders: value => { currentOrders = value; },
    setFailure: value => { failure = value; }, setComplete: value => { snapshotComplete = value; } };
}

test('successful refresh reconciles the complete exact demand once and throttles subsequent automatic reads', async () => {
  const f = serviceFixture();
  const result = await f.service.refresh({ shop, userId: 'Operator' });
  assert.equal(f.calls.length, 1); assert.equal(f.calls[0].demands[0].demandType, 'unpicked');
  assert.equal(f.calls[0].scannedAt, result.lastSuccessAt); assert.equal(f.calls[0].snapshotStartedAt, result.startedAt);
  assert.equal(f.calls[0].createdBy, 'Operator');
  assert.equal(result.orderCount, 1); assert.equal(result.required, 1);
  assert.equal((await f.service.refresh({ shop })).throttled, true); assert.equal(f.calls.length, 1);
  f.advance(120001); await f.service.refresh({ shop }); assert.equal(f.calls.length, 2);
  await f.service.refresh({ shop, force: true }); assert.equal(f.calls.length, 3);
});

test('verified order-history scope and its warning reach the durable reconciliation and public status', async () => {
  const warning = 'Older unpicked orders may be missing.';
  const f = serviceFixture({ fetchOrders: async () => ({ complete: true, orders: [order()], historyScope: 'last_60_days', historyWarning: warning }) });
  const status = await f.service.refresh({ shop });
  assert.equal(f.calls[0].historyScope, 'last_60_days'); assert.equal(f.calls[0].historyWarning, warning);
  assert.equal(status.historyScope, 'last_60_days'); assert.equal(f.service.getStatus({ shop }).historyWarning, warning);
});

test('concurrent refreshes for one shop share the same in-flight snapshot, while another shop can refresh independently', async () => {
  let release;
  const waiting = new Promise(resolve => { release = resolve; });
  const f = serviceFixture({ fetchOrders: async ({ shop: tenant }) => { if (tenant === shop) await waiting; return { orders: [order()], complete: true }; } });
  const first = f.service.refresh({ shop }), same = f.service.refresh({ shop, force: true });
  assert.equal(first, same); assert.equal(f.service.getStatus({ shop }).state, 'running');
  await f.service.refresh({ shop: 'other-shop' }); assert.equal(f.calls.length, 1);
  release(); await first; assert.equal(f.calls.length, 2);
});

test('failed or incomplete provider snapshots leave prior queued demand intact and do not consume the refresh cooldown', async () => {
  const f = serviceFixture(); await f.service.refresh({ shop });
  const success = f.service.getStatus({ shop }).lastSuccessAt;
  f.setFailure(true);
  await assert.rejects(f.service.refresh({ shop, force: true }), { code: 'FDM_LOOKAHEAD_REFRESH_FAILED' });
  assert.equal(f.calls.length, 1); assert.equal(f.service.getStatus({ shop }).lastSuccessAt, success);
  assert.doesNotMatch(JSON.stringify(f.service.getStatus({ shop })), /do-not-show/);
  f.setFailure(false); f.setComplete(false);
  await assert.rejects(f.service.refresh({ shop, force: true })); assert.equal(f.calls.length, 1);
  f.setComplete(true); await f.service.refresh({ shop, force: true }); assert.equal(f.calls.length, 2);
});

test('a synchronous loader exception cannot strand an in-flight refresh forever', async () => {
  let fail = true;
  const f = serviceFixture({ fetchOrders: () => { if (fail) throw new Error('temporary'); return { orders: [], complete: true }; } });
  await assert.rejects(f.service.refresh({ shop })); fail = false;
  await f.service.refresh({ shop }); assert.equal(f.calls.length, 1);
});

test('quantity-note loading failures cannot silently replace a complete previous demand snapshot', async () => {
  const f = serviceFixture({ fetchSheet: async () => ({ skuMap: sheet(), notesEnabled: true, notesLoaded: false }) });
  await assert.rejects(f.service.refresh({ shop })); assert.equal(f.calls.length, 0);
});

test('local picking transitions are read after slow Shopify pagination, before applying the snapshot', async () => {
  let release, picked = false, localReads = 0;
  const ready = new Promise(resolve => { release = resolve; });
  const f = serviceFixture({ fetchOrders: async () => { await ready; return { orders: [order()], complete: true }; },
    getTrackers: () => { localReads++; return picked ? [{ orderId: 'order-1', currentStageKey: 'queued' }] : []; } });
  const refreshing = f.service.refresh({ shop });
  await Promise.resolve(); assert.equal(localReads, 0);
  picked = true; release(); await refreshing;
  assert.equal(localReads, 1); assert.deepEqual(f.calls[0].demands, []);
});

test('failure status is persisted with a safe message and persisted successes retain their cooldown after restart', async () => {
  const failures = [];
  const f = serviceFixture();
  f.store.recordFdmLookaheadFailure = value => failures.push(value);
  f.setFailure(true); await assert.rejects(f.service.refresh({ shop }));
  assert.equal(failures.length, 1); assert.equal(failures[0].shop, shop);
  assert.doesNotMatch(failures[0].error, /do-not-show/);
  f.store.getFdmLookaheadStatus = () => ({ lastScannedAt: '2026-12-15T12:00:00.000Z', required: 3 });
  const restarted = createFdmLookaheadService({ store: f.store, now: () => new Date('2026-12-15T12:00:30Z'),
    fetchOrders: () => { throw new Error('Should use persisted cooldown'); }, fetchSheet: async () => ({ skuMap: sheet() }) });
  const result = await restarted.refresh({ shop });
  assert.equal(result.throttled, true); assert.equal(result.required, 3); assert.equal(result.lastSuccessAt, '2026-12-15T12:00:00.000Z');
  f.store.getFdmLookaheadStatus = () => ({ lastScannedAt: '2026-12-15T12:00:00.000Z', error: 'Previous queued work is unchanged.' });
  assert.equal(restarted.getStatus({ shop }).state, 'error', 'persisted failures remain visible after a process restart');
});

test('an order moving to Awaiting Parts preserves explicit demand and stops forecasting its other already-found parts', async () => {
  const f = serviceFixture({ getAwaitingParts: async () => ({ items: [{ partSku: 'PART', orders: [{ orderId: 'order-1', orderNumber: '#one', quantity: 2,
    createdAt: '2026-12-15T11:00:00Z' }] }] }) });
  f.setOrders([order('order-1', [line('PART', 5), line('OTHER', 3)]), order('new-order', [line('OTHER', 2)])]);
  const result = await f.service.refresh({ shop });
  assert.deepEqual(f.calls[0].demands.map(part => [part.orderId, part.sku, part.quantity, part.demandType]),
    [['new-order', 'OTHER', 2, 'unpicked'], ['order-1', 'PART', 2, 'awaiting']]);
  assert.equal(result.orderCount, 2); assert.equal(result.unpickedOrderCount, 1); assert.equal(result.awaitingOrderCount, 1); assert.equal(result.partQuantity, 4);
});

test('awaiting-parts conversion validates attribution and merges duplicate order/SKU entries without RSQ', () => {
  assert.deepEqual(awaitingDemands([{ partSku: 'PART', orders: [{ orderId: 'one', quantity: 2 }, { orderId: 'one', quantity: 3 }] }]).map(part => [part.sku, part.quantity]), [['PART', 5]]);
  assert.throws(() => awaitingDemands([{ partSku: 'PART', totalQuantity: 5 }]), /order references/);
  assert.throws(() => awaitingDemands([{ partSku: 'PART', orders: [{ orderId: 'one', quantity: -2 }] }]), /invalid order or quantity/);
});

test('an immediate Awaiting Parts update replaces cached status and supersedes a slow scan without an error banner', async () => {
  let release, failures = 0;
  const waiting = new Promise(resolve => { release = resolve; });
  let persisted = { snapshotStartedAt: '2026-12-15T11:59:00.000Z', lastScannedAt: '2026-12-15T11:59:00.000Z',
    requiredQuantity: 1, unpickedOrderCount: 1, awaitingOrderCount: 0, error: null };
  const store = {
    getFdmLookaheadStatus: () => persisted,
    reconcileFdmLookahead: () => { throw Object.assign(new Error('Newer local request'), { code: 'FDM_LOOKAHEAD_STALE' }); },
    recordFdmLookaheadFailure: () => { failures++; },
  };
  const service = createFdmLookaheadService({ store, now: () => new Date('2026-12-15T12:00:00.000Z'),
    fetchOrders: async () => { await waiting; return { complete: true, orders: [order()] }; },
    fetchSheet: async () => ({ skuMap: sheet() }) });
  const scanning = service.refresh({ shop, force: true });
  await Promise.resolve();
  persisted = { ...persisted, snapshotStartedAt: '2026-12-15T12:00:00.001Z', lastScannedAt: '2026-12-15T12:00:00.001Z',
    requiredQuantity: 2, unpickedOrderCount: 0, awaitingOrderCount: 1 };
  assert.equal(service.getStatus({ shop }).requiredQuantity, 2);
  assert.equal(service.getStatus({ shop }).awaitingOrderCount, 1);
  release();
  const latest = await scanning;
  assert.equal(latest.requiredQuantity, 2); assert.equal(latest.state, 'idle'); assert.equal(latest.error, null);
  assert.equal(failures, 0); assert.equal(service.getStatus({ shop }).requiredQuantity, 2);
});

test('Awaiting Parts provenance carries the reporting operator from the local order request', () => {
  const demands = awaitingDemands([{ partSku: 'PART', orders: [{ orderId: 'one', quantity: 2, reportedBy: 'Operator' }] }]);
  assert.equal(demands[0].requestedBy, 'Operator');
});

test('Awaiting Parts keeps full order variant context from cached lines without expanding the selected print quantity', async () => {
  const f = serviceFixture({
    fetchSheet: async () => ({ skuMap: new Map([row('PART', { skipFdmLookahead: true })]) }),
    getTrackers: async () => [{ orderId: 'awaiting', currentStageKey: 'awaiting_parts', lineItems: [
      line('PART', 2, { id: 'black', variantId: 'black', variantTitle: 'Black' }),
      line('PART', 3, { id: 'tan', variantId: 'tan', variantTitle: 'Tan' }),
    ] }],
    getAwaitingParts: async () => [{ partSku: 'PART', orders: [{ orderId: 'awaiting', quantity: 1 }] }],
  });
  f.setOrders([]); await f.service.refresh({ shop });
  const demand = f.calls[0].demands[0];
  assert.equal(demand.quantity, 1);
  assert.equal(demand.demandType, 'awaiting');
  assert.deepEqual(demand.variants.map(variant => [variant.variantTitle, variant.quantity]), [['Black', 2], ['Tan', 3]]);
});

test('fresh Shopify order lines take precedence over cached variant descriptions for awaiting requests', async () => {
  const f = serviceFixture({
    getTrackers: async () => [{ orderId: 'order-1', currentStageKey: 'awaiting_parts', lineItems: [line('PART', 1, { variantTitle: 'Stale colour' })] }],
    getAwaitingParts: async () => [{ partSku: 'PART', orders: [{ orderId: 'order-1', quantity: 1 }] }],
  });
  f.setOrders([order('order-1', [line('PART', 2, { variantId: 'tan', variantTitle: 'Tan' })])]);
  await f.service.refresh({ shop });
  assert.deepEqual(f.calls[0].demands[0].variants.map(variant => [variant.variantTitle, variant.quantity]), [['Tan', 2]]);
});

test('unavailable order lines omit variant updates while explicit awaiting metadata passes through', async () => {
  const variants = [{ variantId: 'tan', variantTitle: 'Tan', quantity: 2, context: 'part', sourceSku: 'PART', sourceTitle: 'Part' }];
  const f = serviceFixture({ getAwaitingParts: async () => [{ partSku: 'PART', orders: [
    { orderId: 'with-context', quantity: 1, variants }, { orderId: 'without-context', quantity: 1 },
  ] }] });
  f.setOrders([]); await f.service.refresh({ shop });
  const withContext = f.calls[0].demands.find(part => part.orderId === 'with-context');
  const withoutContext = f.calls[0].demands.find(part => part.orderId === 'without-context');
  assert.deepEqual(withContext.variants, variants);
  assert.equal(Object.hasOwn(withoutContext, 'variants'), false);
});
