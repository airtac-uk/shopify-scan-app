const crypto = require('node:crypto');
const { canReworkSheetRow, isManualCadQueueItem, isPreformQueueItemEligible, isPreformPartFileRequired } = require('./printQueueService');
const { isOverstockType } = require('./secondaryLocations');

const skuKey = value => String(value || '').trim().toUpperCase();
const quantity = value => Math.max(1, Number(value) || 1);
const componentKey = (item, index, child) => JSON.stringify([Number(item.id), index, skuKey(child.sku)]);
const selectionError = (message, code) => Object.assign(new Error(message), { status: 409, code });
function stable(value) {
  if (Array.isArray(value)) return value.map(stable);
  if (value && typeof value === 'object') return Object.fromEntries(Object.keys(value).sort()
    .filter(key => value[key] !== undefined).map(key => [key, stable(value[key])]));
  return value;
}
function locations(row, fallback = {}) {
  const primaryLocation = String(row?.location ?? fallback.location ?? '').trim();
  const secondaryLocation = String(row?.secondaryLocation || '').trim();
  return { primaryLocation, secondaryLocation, hasSecondaryLocation: Boolean(secondaryLocation),
    isOverstock: isOverstockType(row?.type || row?.typeRaw || fallback.typeRaw) };
}
function requiresModelFile(part, row) {
  return isPreformPartFileRequired(row ? { ...part, requiresModelFile: row.hideOwnPickRow !== true,
    hideOwnPickRow: row.hideOwnPickRow === true } : part);
}
function sourceSnapshot(item, skuMap) {
  const custom = String(item.sourceType || '').trim().toLowerCase() === 'custom';
  const part = value => ({ sku: skuKey(value.sku), parentSku: skuKey(value.parentSku),
    quantity: quantity(value.quantity), isRework: Boolean(value.isRework),
    ...(!custom ? { requiresModelFile: requiresModelFile(value, skuMap.get(skuKey(value.sku))) } : {}) });
  return { ...part(item), id: Number(item.id), rootSku: skuKey(item.rootSku), sourceType: item.sourceType,
    stageKey: item.stageKey, customFileName: item.customFileName, customFileUrl: item.customFileUrl,
    childItems: (item.childItems || []).map(part) };
}
function getPreformComponentSourceSignature(item) {
  const part = value => ({ sku: skuKey(value.sku), parentSku: skuKey(value.parentSku), quantity: quantity(value.quantity) });
  return crypto.createHash('sha256').update(JSON.stringify(stable({ id: Number(item.id), ...part(item),
    rootSku: skuKey(item.rootSku), ...(String(item.sourceType || '').trim().toLowerCase() === 'custom'
      ? { sourceType: 'custom', customFileName: item.customFileName || '', customFileUrl: item.customFileUrl || '' } : {}),
    childItems: (item.childItems || []).map(part) }))).digest('hex');
}

function getPreformComponentScope({ shop, operation = 'prepare', project = null, items = [] } = {}) {
  return { shop, operation, projectId: project?.id || null, revision: project?.revision || null,
    queueItemIds: items.map(item => Number(item.id)).sort((a, b) => a - b) };
}

function createPreformComponentReview({ items = [], skuMap = new Map(), scope = {}, choices = {} } = {}) {
  const groups = new Map();
  for (const item of items) {
    if (isManualCadQueueItem(item) || String(item.sourceType || '').trim().toLowerCase() === 'custom') continue;
    const sku = skuKey(item.rootSku || item.sku), parentRow = skuMap.get(sku);
    const parts = (item.childItems || []).flatMap((child, childIndex) => {
      const childSku = skuKey(child.sku), row = skuMap.get(childSku);
      if (!childSku || !requiresModelFile(child, row) || (row ? canReworkSheetRow(row) : child.isRework)) return [];
      return [{ key: componentKey(item, childIndex, child), queueItemId: Number(item.id), childIndex,
        sku: childSku, title: String(row?.title || child.title || childSku).trim(), quantity: quantity(child.quantity),
        ...(Object.prototype.hasOwnProperty.call(choices, componentKey(item, childIndex, child))
          ? { suggestedQuantity: choices[componentKey(item, childIndex, child)] } : {}),
        ...locations(row, child) }];
    });
    if (!parts.length) continue;
    const group = groups.get(sku) || { sku, title: String(parentRow?.title || (skuKey(item.sku) === sku ? item.title : '') || sku).trim(),
      quantity: 0, queueItemIds: [], ...locations(parentRow, item), parts: [] };
    group.quantity += quantity(item.quantity);
    if (!group.queueItemIds.includes(Number(item.id))) group.queueItemIds.push(Number(item.id));
    group.parts.push(...parts); groups.set(sku, group);
  }
  const grouped = [...groups.values()].sort((a, b) => a.sku.localeCompare(b.sku));
  for (const group of grouped) {
    group.queueItemIds.sort((a, b) => a - b);
    group.parts.sort((a, b) => a.sku.localeCompare(b.sku) || a.queueItemId - b.queueItemId || a.childIndex - b.childIndex);
  }
  const sources = items.map(item => sourceSnapshot(item, skuMap)).sort((a, b) => a.id - b.id);
  const receiptGroups = grouped.map(group => ({ ...group,
    parts: group.parts.map(({ suggestedQuantity, ...part }) => part) }));
  const fingerprint = crypto.createHash('sha256').update(JSON.stringify(stable({ version: 1, scope, sources, groups: receiptGroups }))).digest('hex');
  return { fingerprint, quantitySelectionVersion: 1, groups: grouped, componentCount: grouped.reduce((sum, group) => sum + group.parts.length, 0),
    componentQuantity: grouped.reduce((sum, group) => sum + group.parts.reduce((total, part) => total + part.quantity, 0), 0) };
}

function resolvePreformComponentQuantities({ review, selection } = {}) {
  if (!review || !/^[a-f0-9]{64}$/.test(review.fingerprint || '') || !Array.isArray(review.groups)) {
    throw selectionError('Review the sub-SKUs before preparing builds.', 'PREFORM_COMPONENT_SELECTION_REQUIRED');
  }
  const candidates = new Map((review?.groups || []).flatMap(group => group.parts || []).map(part => [part.key, part]));
  if (candidates.size && (!selection || !Array.isArray(selection.selectedKeys) || !selection.fingerprint)) {
    throw selectionError('Review the sub-SKUs and choose which parts to print before preparing builds.', 'PREFORM_COMPONENT_SELECTION_REQUIRED');
  }
  if (selection && (selection.fingerprint !== review?.fingerprint || !Array.isArray(selection.selectedKeys)
    || selection.selectedKeys.length > candidates.size || selection.selectedKeys.some(key => typeof key !== 'string' || !candidates.has(key))
    || new Set(selection.selectedKeys).size !== selection.selectedKeys.length)) {
    throw selectionError('The parts review changed. Refresh the review and choose the sub-SKUs again.', 'PREFORM_COMPONENT_SELECTION_STALE');
  }
  const selected = new Set(selection?.selectedKeys || []);
  const result = new Map([...candidates].map(([key, part]) => [key, selected.has(key) ? part.quantity : 0]));
  if (selection?.quantities !== undefined) {
    const invalid = () => Object.assign(new Error('Enter a whole print quantity between zero and the requested quantity for each sub-SKU. Selected parts must have a positive quantity.'),
      { status: 400, code: 'PREFORM_COMPONENT_QUANTITY_INVALID' });
    if (!Array.isArray(selection.quantities) || selection.quantities.length > candidates.size) throw invalid();
    const seen = new Set();
    for (const entry of selection.quantities) {
      if (!entry || typeof entry.key !== 'string' || !candidates.has(entry.key) || seen.has(entry.key)
        || !Number.isSafeInteger(entry.quantity) || entry.quantity < 0 || entry.quantity > candidates.get(entry.key).quantity
        || selected.has(entry.key) !== (entry.quantity > 0)) throw invalid();
      seen.add(entry.key); result.set(entry.key, entry.quantity);
    }
  }
  return result;
}

function applyPreformComponentSelection({ items = [], review, selection } = {}) {
  const chosen = resolvePreformComponentQuantities({ review, selection });
  return items.map(item => String(item.sourceType || '').trim().toLowerCase() === 'custom' ? { ...item } : ({ ...item, childItems: (item.childItems || []).map((child, index) => {
    const preformBuildQuantity = chosen.get(componentKey(item, index, child)) || 0;
    return { ...child, preformBuildQuantity, preformBuildExcluded: preformBuildQuantity === 0 };
  }) })).filter(isPreformQueueItemEligible);
}

module.exports = { getPreformComponentScope, createPreformComponentReview, applyPreformComponentSelection,
  getPreformComponentSourceSignature, resolvePreformComponentQuantities };
