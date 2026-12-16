const crypto = require('node:crypto');

const VERSION = 1;
const BATCH_SIZE = 4;
const SNAPSHOT_STATUSES = new Set(['queued', 'running', 'recovering', 'failed', 'interrupted']);
const skuKey = value => String(value || '').trim().toUpperCase();

function waitingDate(value) {
  if (!value) return null;
  const timestamp = Date.parse(value);
  return Number.isFinite(timestamp) ? new Date(timestamp).toISOString() : null;
}

function getPreformPlanningSkus(items = []) {
  // Keep the source card's complete recorded component set. Parts excluded
  // from geometry can still be outstanding dependencies of an awaiting order.
  return [...new Set((Array.isArray(items) ? items : []).flatMap(item => [item,
    ...(Array.isArray(item?.childItems) ? item.childItems : [])])
    .map(part => skuKey(part?.sku)).filter(Boolean))].sort();
}

function normalizePlanning(context) {
  if (context?.version !== VERSION || context.batchSize !== BATCH_SIZE || !Array.isArray(context.awaiting)) return null;
  const byOrderPart = new Map();
  for (const entry of context.awaiting) {
    const sku = skuKey(entry?.sku);
    const quantity = Math.floor(Number(entry?.quantity));
    if (!/^[a-f0-9]{64}$/.test(entry?.orderKey || '') || !sku || !Number.isSafeInteger(quantity) || quantity < 1) continue;
    const waitingSince = waitingDate(entry.waitingSince);
    const key = `${entry.orderKey}:${sku}`;
    const previous = byOrderPart.get(key);
    // Awaiting storage records one open row per order/SKU. Repeated source-card
    // matches must not multiply that row's demand.
    byOrderPart.set(key, { orderKey: entry.orderKey, sku,
      quantity: Math.max(previous?.quantity || 0, quantity),
      waitingSince: previous?.waitingSince && (!waitingSince || previous.waitingSince < waitingSince)
        ? previous.waitingSince : waitingSince });
  }
  const awaiting = [...byOrderPart.values()].sort((left, right) => left.sku.localeCompare(right.sku)
    || String(left.waitingSince || '9999').localeCompare(String(right.waitingSince || '9999'))
    || left.orderKey.localeCompare(right.orderKey));
  return { version: VERSION, batchSize: BATCH_SIZE, awaiting };
}

function createPreformPlanningContext({ shop, items = [], awaitingRows = [] }) {
  const skus = new Set(getPreformPlanningSkus(items));
  const tenant = String(shop || '').trim().toLowerCase();
  const awaiting = [];
  for (const row of Array.isArray(awaitingRows) ? awaitingRows : []) {
    const sku = skuKey(row?.partSku || row?.sku);
    const orderId = String(row?.orderId || '').trim();
    if (!tenant || !orderId || !skus.has(sku)) continue;
    awaiting.push({ orderKey: crypto.createHash('sha256').update(JSON.stringify([tenant, orderId])).digest('hex'),
      sku, quantity: row.quantity, waitingSince: row.createdAt });
  }
  return normalizePlanning({ version: VERSION, batchSize: BATCH_SIZE, awaiting });
}

function stableSelection(value) {
  const snapshot = JSON.parse(JSON.stringify(value || {}));
  delete snapshot.planning;
  delete snapshot.async;
  // File-check receipts travel with a durable task, but do not change its
  // order-demand selection. Keep using the captured demand while it runs.
  delete snapshot.preflight;
  delete snapshot.acceptedFilePreflight;
  const stable = entry => {
    if (Array.isArray(entry)) return entry.map(stable);
    if (entry && typeof entry === 'object') return Object.fromEntries(Object.keys(entry).sort().map(key => [key, stable(entry[key])]));
    return entry;
  };
  return JSON.stringify(stable(snapshot));
}

function reusePreformPlanningContext({ task, shop, operation, projectId = null, input = {} }) {
  if (!task || !SNAPSHOT_STATUSES.has(task.status) || task.operation !== operation
    || (task.shop != null && task.shop !== shop) || (task.projectId || null) !== (projectId || null)
    || stableSelection(task.input) !== stableSelection(input)) return null;
  if (task.status === 'failed' && (task.error?.mayStillBeRunning === false
    || task.error?.code === 'PRINT_ORIENTATION_REQUIRED'
    || task.error?.code === 'PREFORM_PACKING_INVALID'
    || (Number(task.error?.status) >= 400 && Number(task.error?.status) < 500 && !task.error?.workerJobId))) return null;
  return normalizePlanning(task.input?.planning);
}

function getPreformPlanningContext({ store, shop, items = [], operation = 'prepare', projectId = null,
  input = {}, taskId = null }) {
  const task = (taskId && store.getPreformTask?.({ shop, id: taskId, includeInput: true }))
    || store.getCurrentPreformTask?.({ shop, includeInput: true });
  const saved = reusePreformPlanningContext({ task, shop, operation, projectId, input });
  if (saved) return saved;
  const skus = getPreformPlanningSkus(items);
  const awaitingRows = skus.length ? store.getOpenAwaitingPartsItemsForSkus?.({ shop, skus }) || [] : [];
  return createPreformPlanningContext({ shop, items, awaitingRows });
}

function getPreformProjectPlanningItems(project, incoming = []) {
  const manifest = project?.manifest || {};
  return [...(manifest.sourceQueueItems || []), ...(manifest.parts || []), ...(manifest.missingFiles || []),
    ...(manifest.preformBuilds || []).flatMap(build => [...(build.jobs || []), ...(build.parts || [])]), ...incoming];
}

module.exports = { createPreformPlanningContext, getPreformPlanningContext, getPreformPlanningSkus,
  getPreformProjectPlanningItems, reusePreformPlanningContext };
