'use strict';

const { buildPickListForOrder, getNoteQuantityMultiplier, normalizeSku } = require('./pickListService');
const { isPrintableSheetType } = require('./printQueueService');
const { deriveTrackerStage } = require('./orderTrackerService');

const MAX_PAGE_SIZE = 250;
const UNPICKED_QUERY = 'tag:new_order status:open';
const ALLOWED_TRACKER_STAGES = new Set(['', 'received', 'new_order', 'monitor']);
const fail = (message, code = 'FDM_LOOKAHEAD_INVALID', status = 422) => Object.assign(new Error(message), { code, status });
const clean = value => String(value || '').trim();
const whole = value => Number.isSafeInteger(value) && value >= 0;

function tags(value) {
  return (Array.isArray(value) ? value : String(value || '').split(',')).map(tag => clean(tag).toLowerCase()).filter(Boolean);
}

function trackerMap(value) {
  if (value instanceof Map) return value;
  const rows = Array.isArray(value) ? value : Array.isArray(value?.trackers) ? value.trackers : [];
  return new Map(rows.map(row => [clean(row.orderId || row.id), row]));
}

function isUnpickedOrder(order, tracker = null, excluded = new Set()) {
  const id = clean(order?.id);
  if (!id || excluded.has(id) || order.cancelledAt || order.closedAt || order.test === true) return false;
  const orderTags = tags(order.tags);
  if (!orderTags.includes('new_order')) return false;
  if (['FULFILLED', 'RESTOCKED'].includes(clean(order.displayFulfillmentStatus || order.fulfillmentStatus).toUpperCase())) return false;
  if (['VOIDED', 'REFUNDED', 'EXPIRED'].includes(clean(order.displayFinancialStatus || order.financialStatus).toUpperCase())) return false;
  if (tracker?.cancelledAt || ['CANCELLED', 'FULFILLED', 'RESTOCKED'].includes(clean(tracker?.workflowStatus).toUpperCase())) return false;
  if (!ALLOWED_TRACKER_STAGES.has(clean(tracker?.currentStageKey).toLowerCase())) return false;
  // Tags and app note events can show that picking moved on even if an old
  // new_order tag remains. Partial Shopify fulfilment is handled per line.
  const stage = deriveTrackerStage({ tags: orderTags, orderNote: order.note || order.orderNote || '', displayFulfillmentStatus: '' });
  return stage.key === 'received';
}

function remainingLineItems(order) {
  const raw = Array.isArray(order.lineItems) ? order.lineItems
    : Array.isArray(order.lineItems?.edges) ? order.lineItems.edges.map(edge => edge?.node) : [];
  const result = [];
  const seen = new Set();
  const remainingBundles = new Map();
  for (let index = 0; index < raw.length; index++) {
    const line = raw[index];
    if (!line) throw fail('An order contains an incomplete line item.', 'FDM_LOOKAHEAD_INCOMPLETE');
    const id = clean(line.id || `ORDER_LINE_${index + 1}`);
    if (seen.has(id)) throw fail('An order contains duplicate line items.', 'FDM_LOOKAHEAD_INCOMPLETE');
    seen.add(id);
    const current = Number(line.currentQuantity ?? line.quantity);
    const unfulfilled = Number(line.unfulfilledQuantity ?? current);
    if (!whole(current) || !whole(unfulfilled)) throw fail('An order contains an invalid remaining quantity.', 'FDM_LOOKAHEAD_INCOMPLETE');
    const quantity = Math.min(current, unfulfilled);
    const group = line.bundleGroup || line.lineItemGroup;
    const bundleGroup = group ? { id: clean(group.id), title: clean(group.title),
      quantity: Number(group.quantity) || null, variantSku: normalizeSku(group.variantSku) } : null;
    if (bundleGroup?.id && bundleGroup.variantSku) {
      // Include fulfilled lines in this check. Only expand a parent when every
      // member implies the same whole number of outstanding bundles.
      const ordered = Number(line.quantity ?? current);
      const count = ordered > 0 ? bundleGroup.quantity * quantity / ordered : 0;
      const previous = remainingBundles.get(bundleGroup.id);
      remainingBundles.set(bundleGroup.id, whole(count) && (previous === undefined || previous === count) ? count : 0);
    }
    if (!quantity) continue;
    result.push({ id, title: clean(line.title), sku: clean(line.sku), quantity,
      variantId: clean(line.variantId || line.variant?.id), variantTitle: clean(line.variantTitle),
      productId: clean(line.productId || line.product?.id || line.variant?.product?.id),
      selectedOptions: (line.selectedOptions || line.variant?.selectedOptions || []).map(option => ({ name: clean(option.name), value: clean(option.value) })),
      bundleGroup });
  }
  for (const { bundleGroup } of result) {
    if (!bundleGroup?.variantSku) continue;
    const count = remainingBundles.get(bundleGroup.id);
    if (count) bundleGroup.quantity = count;
    else bundleGroup.variantSku = '';
  }
  return result;
}

function variantDescription(line) {
  const title = clean(line?.variantTitle);
  if (title && !/^default title$/i.test(title)) return title;
  return (Array.isArray(line?.selectedOptions) ? line.selectedOptions : [])
    .map(option => clean(option?.value)).filter(value => value && !/^default title$/i.test(value)).join(' / ');
}

function mergeVariantQuantities(previous = [], incoming = []) {
  const entries = new Map();
  for (const variant of [...previous, ...incoming]) {
    const id = JSON.stringify([variant.context, variant.sourceSku, variant.variantId, variant.variantTitle]);
    const entry = entries.get(id);
    if (entry) entry.quantity += variant.quantity;
    else entries.set(id, { ...variant });
    if (!whole(entries.get(id).quantity)) throw fail('A combined part variant quantity is too large.', 'FDM_LOOKAHEAD_INCOMPLETE');
  }
  return [...entries.values()].sort((a, b) => a.context.localeCompare(b.context)
    || a.sourceSku.localeCompare(b.sourceSku) || a.variantTitle.localeCompare(b.variantTitle) || a.variantId.localeCompare(b.variantId));
}

function partVariantBreakdowns({ skuMap, lineItems, pick }) {
  const sourceLines = new Map(lineItems.map(line => [line.id, line]));
  const variants = new Map();
  for (const line of Array.isArray(pick?.lineItems) ? pick.lineItems : []) {
    const sourceLine = sourceLines.get(clean(line.hypGripSource?.orderLineId || line.orderLineId));
    const variantTitle = variantDescription(sourceLine) || variantDescription(line) || clean(line.hypGripSource?.variantTitle);
    if (!variantTitle || /^default title$/i.test(variantTitle)) continue;
    const variantId = clean(sourceLine?.variantId || line.variantId);
    const sourceSku = normalizeSku(sourceLine?.sku || line.hypGripSource?.sku || line.originalSku || line.sku);
    const sourceTitle = clean(sourceLine?.title || line.title);
    for (const row of [...(line.mustPick || []), ...(line.deskItems || []), ...(line.reviewItems || [])]) {
      const sku = normalizeSku(row.sku), source = skuMap.get(sku);
      if (!sku || !isPrintableSheetType(source?.type || source?.pickType || row.typeRaw, 'fdm')) continue;
      const quantity = Number(row.quantity) * getNoteQuantityMultiplier(row.note);
      if (!whole(quantity) || !quantity) throw fail('A part variant has an invalid manufacturing quantity.', 'FDM_LOOKAHEAD_INCOMPLETE');
      variants.set(sku, mergeVariantQuantities(variants.get(sku), [{ variantId, variantTitle, quantity,
        context: sku === normalizeSku(line.sku) && !line.hypGripSource ? 'part' : 'parent', sourceSku, sourceTitle }]));
    }
  }
  return variants;
}

// Explicit Awaiting Parts uses the same order variants even for parts excluded
// from automatic lookahead. A component retains its ordered parent's context.
function buildFdmOrderPartVariants({ skuMap, lineItems, buildPickList = buildPickListForOrder } = {}) {
  if (!(skuMap instanceof Map)) throw fail('The pick-list sheet is required for order variants.');
  const remaining = remainingLineItems({ lineItems });
  const manufacturingSheet = new Map([...skuMap].map(([sku, row]) => [sku, { ...row, hideOwnPickRow: false }]));
  const pick = buildPickList({ skuMap: manufacturingSheet, lineItems: remaining });
  return partVariantBreakdowns({ skuMap, lineItems: remaining, pick });
}

function buildFdmLookaheadDemand({ orders, skuMap, trackers = [], excludedOrderIds = [], buildPickList = buildPickListForOrder } = {}) {
  if (!Array.isArray(orders) || !(skuMap instanceof Map)) throw fail('A complete order snapshot and pick-list sheet are required.');
  const localTrackers = trackerMap(trackers), excluded = new Set(excludedOrderIds.map(clean));
  // SHOW PICK controls the picker display, not manufacturing requirements.
  // Keep the existing expansion and parent-cell notes, including HYP grips.
  const manufacturingSheet = new Map([...skuMap].map(([sku, row]) => [sku, { ...row, hideOwnPickRow: false }]));
  const seenOrders = new Set(), demandOrders = [], totals = new Map(), demands = [];
  for (const order of orders) {
    const orderId = clean(order?.id);
    if (!orderId || seenOrders.has(orderId)) throw fail('The order snapshot contains missing or repeated order IDs.', 'FDM_LOOKAHEAD_INCOMPLETE');
    seenOrders.add(orderId);
    if (!isUnpickedOrder(order, localTrackers.get(orderId), excluded)) continue;
    const remaining = remainingLineItems(order);
    const pick = buildPickList({ skuMap: manufacturingSheet, lineItems: remaining });
    const parts = new Map();
    const rows = [...(pick?.totals?.mustPick || []), ...(pick?.totals?.deskItems || []), ...(pick?.totals?.reviewItems || [])];
    for (const row of rows) {
      const sku = normalizeSku(row.sku), source = skuMap.get(sku);
      if (!sku || !isPrintableSheetType(source?.type || source?.pickType || row.typeRaw, 'fdm')) continue;
      // Batch-stock parts opt out only of automatic forecasts. Check each
      // expanded part, so its parent and other components keep their demand.
      if (source?.skipFdmLookahead === true) continue;
      const quantity = Number(row.quantity) * getNoteQuantityMultiplier(row.note);
      if (!whole(quantity) || !quantity) throw fail('A pick-list component has an invalid manufacturing quantity.', 'FDM_LOOKAHEAD_INCOMPLETE');
      const part = parts.get(sku) || { sku, title: clean(source?.title || sku), quantity: 0,
        isRework: /^yes$/i.test(clean(source?.rework)), location: clean(source?.location), variants: [] };
      part.quantity += quantity;
      if (!whole(part.quantity)) throw fail('The order demand is too large.', 'FDM_LOOKAHEAD_INCOMPLETE');
      parts.set(sku, part);
    }
    const variants = partVariantBreakdowns({ skuMap, lineItems: remaining, pick });
    for (const part of parts.values()) {
      part.variants = variants.get(part.sku) || [];
      const quantity = part.variants.reduce((sum, variant) => sum + variant.quantity, 0);
      if (!whole(quantity) || quantity > part.quantity) throw fail('Part variants exceed the required manufacturing quantity.', 'FDM_LOOKAHEAD_INCOMPLETE');
    }
    if (!parts.size) continue;
    const summary = { orderId, orderNumber: clean(order.name || order.orderNumber || orderId), createdAt: clean(order.createdAt),
      parts: [...parts.values()].sort((a, b) => a.sku.localeCompare(b.sku)) };
    demandOrders.push(summary);
    for (const part of summary.parts) {
      demands.push({ orderId, orderNumber: summary.orderNumber, createdAt: summary.createdAt, ...part });
      const total = totals.get(part.sku) || { ...part, quantity: 0, variants: [], orderCount: 0, oldestOrderAt: summary.createdAt };
      total.quantity += part.quantity; total.orderCount++;
      total.variants = mergeVariantQuantities(total.variants, part.variants);
      if (summary.createdAt < total.oldestOrderAt) total.oldestOrderAt = summary.createdAt;
      if (!whole(total.quantity)) throw fail('The combined demand is too large.', 'FDM_LOOKAHEAD_INCOMPLETE');
      totals.set(part.sku, total);
    }
  }
  const partQuantity = demands.reduce((sum, part) => sum + part.quantity, 0);
  if (!whole(partQuantity)) throw fail('The combined demand is too large.', 'FDM_LOOKAHEAD_INCOMPLETE');
  return { orders: demandOrders, demands, totals: [...totals.values()].sort((a, b) => a.sku.localeCompare(b.sku)),
    scannedOrderCount: orders.length, orderCount: demandOrders.length, partQuantity, warnings: [] };
}

// The picker and lookahead must use the same bundle metadata. Some Shopify
// schemas have groups but no parent SKU. Keep the group in that case.
function bundleFieldFallback(options, error) {
  if (!options.includeBundleGroup) return null;
  const errors = error?.body?.errors || error?.response?.body?.errors || error?.response?.errors || error?.errors;
  const entries = errors?.graphQLErrors || errors;
  for (const entry of [error, ...(Array.isArray(entries) ? entries : [])]) {
    const message = clean(entry?.message);
    const match = message.match(/cannot query field ["']?(\w+)|field ["']?(\w+)["']? (?:doesn't|does not) exist/i);
    const field = match?.[1] || match?.[2] || (entry?.extensions?.code === 'undefinedField' && entry.extensions.fieldName);
    if (field === 'variantSku' && options.includeBundleVariantSku) return { ...options, includeBundleVariantSku: false };
    if (field === 'lineItemGroup') return { includeBundleGroup: false, includeBundleVariantSku: false };
  }
  return null;
}

// Initial nested pages stay small enough for Shopify's requested-cost limit.
function lineFields({ includeBundleGroup, includeBundleVariantSku }) {
  return `id title sku quantity currentQuantity unfulfilledQuantity variantTitle
    product { id } variant { id selectedOptions { name value } }
    ${includeBundleGroup ? `lineItemGroup { id title quantity ${includeBundleVariantSku ? 'variantSku' : ''} }` : ''}`;
}
const orderQuery = options => `query FdmLookaheadOrders($first: Int!, $after: String, $lineFirst: Int!) {
  orders(first: $first, after: $after, query: "${UNPICKED_QUERY}", sortKey: CREATED_AT, reverse: false) {
    edges { cursor node { id name createdAt updatedAt tags note cancelledAt closedAt test displayFulfillmentStatus displayFinancialStatus
      lineItems(first: $lineFirst) { edges { cursor node { ${lineFields(options)} } } pageInfo { hasNextPage endCursor } }
    } } pageInfo { hasNextPage endCursor }
  }
}`;
const lineQuery = options => `query FdmLookaheadOrderLines($id: ID!, $first: Int!, $after: String) {
  order(id: $id) { id updatedAt lineItems(first: $first, after: $after) {
    edges { cursor node { ${lineFields(options)} } } pageInfo { hasNextPage endCursor }
  } }
}`;
const ACCESS_SCOPE_QUERY = `query FdmLookaheadAccessScope {
  currentAppInstallation { accessScopes { handle } }
}`;
const LIMITED_HISTORY_WARNING = 'Shopify currently allows this app to read only the last 60 days of orders. Older unpicked orders may be missing from this lookahead.';

function checkedConnection(connection, label) {
  if (!connection || !Array.isArray(connection.edges) || !connection.pageInfo
    || typeof connection.pageInfo.hasNextPage !== 'boolean' || connection.edges.some(edge => !edge?.node?.id)) {
    throw fail(`The ${label} response is incomplete. No lookahead changes were applied.`, 'FDM_LOOKAHEAD_INCOMPLETE', 502);
  }
  if (connection.pageInfo.hasNextPage && (!connection.edges.length || !clean(connection.pageInfo.endCursor))) {
    throw fail(`The ${label} pagination is incomplete. No lookahead changes were applied.`, 'FDM_LOOKAHEAD_INCOMPLETE', 502);
  }
  if (label === 'line-item' && connection.edges.some(edge => !whole(edge.node.currentQuantity) || !whole(edge.node.unfulfilledQuantity))) {
    throw fail('Shopify did not provide complete remaining line quantities. No changes were applied.', 'FDM_LOOKAHEAD_INCOMPLETE', 502);
  }
  return connection;
}

async function fetchFdmUnpickedOrders({ client, pageSize = 20, linePageSize = 10, linePaginationPageSize = 100, maxPages = 10000,
  throttleRetries = 2, verifyAccessScope = false,
  wait = milliseconds => new Promise(resolve => setTimeout(resolve, milliseconds)) } = {}) {
  if (!client || typeof client.graphql !== 'function') throw fail('A Shopify order connection is required.');
  if (![pageSize, linePageSize, linePaginationPageSize].every(value => Number.isSafeInteger(value) && value > 0 && value <= MAX_PAGE_SIZE)
    || !Number.isSafeInteger(maxPages) || maxPages < 1 || !Number.isSafeInteger(throttleRetries) || throttleRetries < 0 || throttleRetries > 3
    || typeof verifyAccessScope !== 'boolean') throw fail('Invalid lookahead pagination settings.');
  const orders = [], orderIds = new Set(), orderCursors = new Set();
  let after = null, pagesFetched = 0, linePagesFetched = 0, requests = 0;
  let bundleOptions = { includeBundleGroup: true, includeBundleVariantSku: true };
  async function fetchData(query, variables, countPage = true) {
    if (countPage && ++requests > maxPages) throw fail('The lookahead reached its safety limit before all orders were loaded. No changes were applied.', 'FDM_LOOKAHEAD_INCOMPLETE', 502);
    let attempt = 0;
    while (true) {
      let response, thrown;
      const source = typeof query === 'function' ? query(bundleOptions) : query;
      try { response = await client.graphql(source, { variables }); } catch (error) { thrown = error; }
      const errors = response?.errors?.graphQLErrors || response?.errors || thrown?.body?.errors?.graphQLErrors
        || thrown?.body?.errors || thrown?.response?.errors || [];
      const errorList = Array.isArray(errors) ? errors : [];
      const throttled = errorList.some(entry => entry?.extensions?.code === 'THROTTLED')
        || thrown?.code === 'THROTTLED' || thrown?.response?.status === 429 || thrown?.code === 429;
      if (throttled && attempt < throttleRetries) {
        const cost = response?.extensions?.cost || thrown?.body?.extensions?.cost;
        const available = Number(cost?.throttleStatus?.currentlyAvailable), restore = Number(cost?.throttleStatus?.restoreRate);
        const requested = Number(cost?.requestedQueryCost);
        const estimated = Number.isFinite(available) && restore > 0 && requested > available
          ? Math.ceil((requested - available) / restore * 1000) : 1000 * (attempt + 1);
        attempt++;
        await wait(Math.max(250, Math.min(30000, estimated))); continue;
      }
      if (thrown || !response?.data || errorList.length || response?.data?.errors?.length) {
        const fallback = countPage && bundleFieldFallback(bundleOptions, thrown || response);
        if (fallback) {
          bundleOptions = fallback;
          continue;
        }
        throw fail('Shopify orders could not be fully loaded. Previous lookahead work is unchanged.', 'FDM_LOOKAHEAD_FETCH_FAILED', 502);
      }
      return response.data;
    }
  }
  let historyScope = null, historyWarning = '';
  if (verifyAccessScope) {
    // This reads the installed app's existing grants; it never requests or
    // modifies permissions and no credentials or scope list are persisted.
    const data = await fetchData(ACCESS_SCOPE_QUERY, {}, false);
    const scopes = data.currentAppInstallation?.accessScopes;
    if (!Array.isArray(scopes) || scopes.some(scope => !clean(scope?.handle))) {
      throw fail('Shopify order-history access could not be verified. Previous lookahead work is unchanged.', 'FDM_LOOKAHEAD_SCOPE_UNVERIFIED', 502);
    }
    const granted = new Set(scopes.map(scope => clean(scope.handle)));
    if (!granted.has('read_orders') && !granted.has('write_orders')) {
      throw fail('This app does not currently have Shopify order-read access. Previous lookahead work is unchanged.', 'FDM_LOOKAHEAD_SCOPE_MISSING', 403);
    }
    historyScope = granted.has('read_all_orders') ? 'all' : 'last_60_days';
    historyWarning = historyScope === 'last_60_days' ? LIMITED_HISTORY_WARNING : '';
  }
  while (true) {
    const data = await fetchData(orderQuery, { first: pageSize, after, lineFirst: linePageSize }); pagesFetched++;
    const page = checkedConnection(data.orders, 'order');
    for (const edge of page.edges) {
      const order = edge.node, id = clean(order.id);
      if (!Array.isArray(order.tags) || typeof order.name !== 'string') throw fail('Shopify returned an incomplete order record.', 'FDM_LOOKAHEAD_INCOMPLETE', 502);
      if (orderIds.has(id)) throw fail('The Shopify order pages repeated an order. No changes were applied.', 'FDM_LOOKAHEAD_INCOMPLETE', 502);
      orderIds.add(id);
      const lines = checkedConnection(order.lineItems, 'line-item');
      const allLines = [...lines.edges], lineIds = new Set();
      for (const line of allLines) {
        if (lineIds.has(line.node.id)) throw fail('The order repeats a line item. No changes were applied.', 'FDM_LOOKAHEAD_INCOMPLETE', 502);
        lineIds.add(line.node.id);
      }
      let linePage = lines, lineAfter = null; const lineCursors = new Set();
      while (linePage.pageInfo.hasNextPage) {
        lineAfter = clean(linePage.pageInfo.endCursor);
        if (lineCursors.has(lineAfter)) throw fail('Line-item pagination did not advance. No changes were applied.', 'FDM_LOOKAHEAD_INCOMPLETE', 502);
        lineCursors.add(lineAfter);
        const more = await fetchData(lineQuery, { id, first: linePaginationPageSize, after: lineAfter }); linePagesFetched++;
        if (!more.order || more.order.id !== id || clean(more.order.updatedAt) !== clean(order.updatedAt)) {
          throw fail('An order changed while its items were being loaded. Retry the lookahead.', 'FDM_LOOKAHEAD_INCOMPLETE', 409);
        }
        linePage = checkedConnection(more.order.lineItems, 'line-item');
        for (const line of linePage.edges) {
          if (lineIds.has(line.node.id)) throw fail('Line-item pages repeated an item. No changes were applied.', 'FDM_LOOKAHEAD_INCOMPLETE', 502);
          lineIds.add(line.node.id); allLines.push(line);
        }
      }
      orders.push({ ...order, lineItems: { edges: allLines, pageInfo: { hasNextPage: false, endCursor: linePage.pageInfo.endCursor || null } } });
    }
    if (!page.pageInfo.hasNextPage) break;
    after = clean(page.pageInfo.endCursor);
    if (orderCursors.has(after)) throw fail('Order pagination did not advance. No changes were applied.', 'FDM_LOOKAHEAD_INCOMPLETE', 502);
    orderCursors.add(after);
  }
  return { orders, complete: true, pagesFetched, linePagesFetched,
    ...(historyScope ? { historyScope, historyWarning } : {}) };
}

function awaitingDemands(value) {
  const rows = Array.isArray(value) ? value : Array.isArray(value?.items) ? value.items : [];
  const demands = new Map();
  for (const row of rows) {
    const sku = normalizeSku(row.partSku || row.sku);
    if (!sku) throw fail('An awaiting-parts entry is missing its SKU.', 'FDM_LOOKAHEAD_INCOMPLETE');
    const orders = Array.isArray(row.orders) ? row.orders : row.orderId ? [row] : [];
    if (!orders.length) throw fail('Awaiting-parts demand is missing its order references.', 'FDM_LOOKAHEAD_INCOMPLETE');
    for (const order of orders) {
      const orderId = clean(order.orderId || order.id), quantity = Number(order.quantity);
      if (!orderId || !whole(quantity) || quantity < 1) throw fail('An awaiting-parts entry has an invalid order or quantity.', 'FDM_LOOKAHEAD_INCOMPLETE');
      const key = JSON.stringify([orderId, sku]), entry = demands.get(key) || { orderId,
        orderNumber: clean(order.orderNumber || orderId), createdAt: clean(order.createdAt || row.oldestOpenAt),
        sku, title: clean(row.title || sku), quantity: 0, location: clean(row.location), isRework: row.isRework === true,
        demandType: 'awaiting', requestedBy: clean(order.reportedBy || row.reportedBy) };
      entry.quantity += quantity;
      if (Array.isArray(order.variants)) entry.variants = order.variants;
      if (!whole(entry.quantity)) throw fail('Awaiting-parts quantities are too large.', 'FDM_LOOKAHEAD_INCOMPLETE');
      demands.set(key, entry);
    }
  }
  return [...demands.values()];
}

function createFdmLookaheadService({ store, fetchOrders, fetchSheet, getTrackers = async () => [], getAwaitingParts = async () => [], buildPickList = buildPickListForOrder,
  now = () => new Date(), minIntervalMs = 120000 } = {}) {
  if (!store || typeof store.reconcileFdmLookahead !== 'function' || typeof fetchOrders !== 'function' || typeof fetchSheet !== 'function') {
    throw new Error('FDM lookahead needs a store, order loader and sheet loader.');
  }
  const statuses = new Map(), running = new Map();
  const timestamp = () => new Date(now()).toISOString();
  function getStatus({ shop }) {
    const persisted = typeof store.getFdmLookaheadStatus === 'function' ? store.getFdmLookaheadStatus({ shop }) : null;
    const memory = statuses.get(clean(shop)) || {};
    const newerLocalRequest = persisted?.snapshotStartedAt
      && (!memory.snapshotStartedAt || persisted.snapshotStartedAt > memory.snapshotStartedAt);
    return { error: null, ...(persisted || {}), state: persisted?.state || (persisted?.error ? 'error' : 'idle'),
      lastSuccessAt: persisted?.lastSuccessAt || persisted?.scannedAt || persisted?.lastScannedAt || null,
      ...memory, ...(newerLocalRequest ? { ...persisted, state: persisted?.error ? 'error' : 'idle',
        lastSuccessAt: persisted.lastScannedAt } : {}) };
  }
  function refresh({ shop, userId = '', force = false } = {}) {
    const tenant = clean(shop);
    if (!tenant) return Promise.reject(fail('An authenticated shop is required.', 'FDM_LOOKAHEAD_INVALID', 400));
    if (running.has(tenant)) return running.get(tenant);
    const previous = getStatus({ shop: tenant });
    const age = new Date(now()).getTime() - Date.parse(previous.lastSuccessAt);
    if (!force && Number.isFinite(age) && age >= 0 && age < minIntervalMs) return Promise.resolve({ ...previous, throttled: true });
    const startedAt = timestamp(); statuses.set(tenant, { ...previous, state: 'running', startedAt, error: null });
    const operation = Promise.resolve().then(async () => {
      try {
        const [snapshot, sheet] = await Promise.all([fetchOrders({ shop: tenant }), fetchSheet({ shop: tenant, force })]);
        if (snapshot?.complete !== true || !Array.isArray(snapshot.orders)) throw fail('The order snapshot was incomplete.', 'FDM_LOOKAHEAD_INCOMPLETE', 502);
        if (!(sheet?.skuMap instanceof Map) || sheet.notesEnabled === true && sheet.notesLoaded === false) {
          throw fail('The pick-list sheet and its quantity notes could not be loaded.', 'FDM_LOOKAHEAD_INCOMPLETE', 502);
        }
        // Shopify can take several pages. Read the local workflow only after
        // that work, so an operator racking an order mid-scan is respected.
        const [trackers, awaiting] = await Promise.all([getTrackers({ shop: tenant }), getAwaitingParts({ shop: tenant })]);
        const built = buildFdmLookaheadDemand({ orders: snapshot.orders, skuMap: sheet.skuMap, trackers, buildPickList });
        const actual = awaitingDemands(awaiting), awaitingOrderIds = new Set(actual.map(part => part.orderId));
        // An operator's missing-parts selection overrides batch-stock policy:
        // SKIP FDM LOOKAHEAD never blocks an explicit Awaiting Parts request.
        const demands = [...built.demands.filter(part => !awaitingOrderIds.has(part.orderId)).map(part => ({ ...part, demandType: 'unpicked' })), ...actual];
        const orderSnapshots = new Map(snapshot.orders.map(order => [clean(order.id), order]));
        const localTrackers = trackerMap(trackers), orderVariants = new Map();
        for (const part of actual) {
          const row = sheet.skuMap.get(part.sku);
          part.title = clean(row?.title || part.title);
          part.location = clean(row?.location || part.location);
          part.isRework = row ? /^yes$/i.test(clean(row.rework)) : part.isRework;
          if (!orderVariants.has(part.orderId)) {
            const candidates = [orderSnapshots.get(part.orderId)?.lineItems, localTrackers.get(part.orderId)?.lineItems];
            const lines = candidates.find(value => Array.isArray(value) ? value.length > 0 : value?.edges?.length > 0);
            orderVariants.set(part.orderId, lines ? buildFdmOrderPartVariants({ skuMap: sheet.skuMap, lineItems: lines, buildPickList }) : null);
          }
          const variants = orderVariants.get(part.orderId);
          if (variants) part.variants = variants.get(part.sku) || [];
        }
        const orderCount = new Set(demands.map(part => part.orderId)).size;
        const unpickedOrderCount = new Set(demands.filter(part => part.demandType === 'unpicked').map(part => part.orderId)).size;
        const generatedAt = timestamp();
        const result = await store.reconcileFdmLookahead({ shop: tenant, demands, scannedAt: generatedAt,
          snapshotStartedAt: startedAt, orderCount, createdBy: clean(userId) || 'FDM lookahead',
          historyScope: snapshot.historyScope || null, historyWarning: snapshot.historyWarning || '' });
        const status = { ...result, state: 'idle', startedAt, lastSuccessAt: generatedAt,
          lastScannedAt: result?.lastScannedAt || result?.scannedAt || generatedAt, error: null,
          scannedOrderCount: built.scannedOrderCount, orderCount, unpickedOrderCount,
          awaitingOrderCount: awaitingOrderIds.size, partQuantity: demands.reduce((sum, part) => sum + part.quantity, 0),
          pagesFetched: snapshot.pagesFetched || 0, linePagesFetched: snapshot.linePagesFetched || 0,
          historyScope: snapshot.historyScope || null, historyWarning: snapshot.historyWarning || '' };
        statuses.set(tenant, status); return status;
      } catch (error) {
        // Awaiting Parts can atomically advance the demand snapshot while
        // Shopify is loading. That is a successful newer operator update,
        // not a failed refresh or permission to restore the older demand.
        if (error?.code === 'FDM_LOOKAHEAD_STALE' && typeof store.getFdmLookaheadStatus === 'function') {
          const latest = await store.getFdmLookaheadStatus({ shop: tenant });
          const status = { ...latest, state: latest.error ? 'error' : 'idle', lastSuccessAt: latest.lastScannedAt };
          statuses.set(tenant, status); return status;
        }
        const message = 'FDM lookahead could not refresh. Previous queued work is unchanged.';
        const errorCode = /^FDM_LOOKAHEAD_[A-Z_]+$/.test(error?.code || '') ? error.code : 'FDM_LOOKAHEAD_REFRESH_FAILED';
        if (typeof store.recordFdmLookaheadFailure === 'function') {
          try { await store.recordFdmLookaheadFailure({ shop: tenant, error: message }); } catch (_) { /* Preserve the in-memory failure too. */ }
        }
        statuses.set(tenant, { ...previous, state: 'error', startedAt, error: message, errorCode });
        throw fail(message, 'FDM_LOOKAHEAD_REFRESH_FAILED', 502);
      } finally { running.delete(tenant); }
    });
    running.set(tenant, operation); return operation;
  }
  return { refresh, getStatus };
}

module.exports = { buildFdmLookaheadDemand, fetchFdmUnpickedOrders, createFdmLookaheadService, isUnpickedOrder, bundleFieldFallback,
  remainingLineItems, awaitingDemands, buildFdmOrderPartVariants, UNPICKED_QUERY };
