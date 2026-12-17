function formatAwaitingPartsChat({ orderNumber, staff, items = [], printQueueUpdate } = {}) {
  const normalizeSku = (value) => String(value || '').trim().toUpperCase();
  const statuses = new Map();
  const update = printQueueUpdate || {};
  const queueResults = Object.values(update.queues || {}).filter(Boolean);

  // Prefer a fresh addition when a repeated SKU appears in both outcome lists.
  for (const [field, message] of [
    ['addedSkus', 'Added to print list (Needs Printed)'],
    ['dismissedSkus', 'Previously removed from print list; not added again'],
    ['existingOrderSkus', 'Already requested for this order'],
    ['alreadyQueuedSkus', 'Already on print list'],
  ]) {
    for (const result of [...queueResults, update]) {
      for (const value of Array.isArray(result[field]) ? result[field] : []) {
        const sku = normalizeSku(value);
        if (sku && !statuses.has(sku)) {
          statuses.set(sku, `${message}${result.queueKey === 'fdm' ? ' (FDM)' : ''}`);
        }
      }
    }
  }

  for (const result of [...queueResults, update]) {
    for (const entry of Array.isArray(result.blockedByQueued) ? result.blockedByQueued : []) {
      const sku = normalizeSku(entry?.sku);
      const queuedSkus = [...new Set((entry?.queuedSkus || []).map(normalizeSku).filter(Boolean))];
      if (sku && !statuses.has(sku)) {
        statuses.set(sku, `Already covered by print list${queuedSkus.length ? `: ${queuedSkus.join(', ')}` : ''}`);
      }
    }
  }
  for (const [field, message] of [
    ['notPrintableSkus', 'Not added to print list: not a printable part'],
    ['missingSkus', 'Not added to print list: SKU not found in the pick list'],
  ]) {
    for (const value of Array.isArray(update[field]) ? update[field] : []) {
      const sku = normalizeSku(value);
      if (sku && !statuses.has(sku)) statuses.set(sku, message);
    }
  }

  const lines = [
    `⏳ Awaiting parts for order ${String(orderNumber || '').trim()}`,
    `Reported by: ${String(staff || 'Unknown').trim()}`,
    '',
    'Parts needed for this order:',
  ];
  for (const item of Array.isArray(items) ? items : []) {
    const sku = normalizeSku(item?.sku || item?.partSku);
    if (!sku) continue;
    const quantity = Math.max(1, Number(item?.quantity) || 1);
    const status = update.error
      ? 'Print list update failed; check manually'
      : statuses.get(sku) || 'Print list status unavailable; check manually';
    lines.push(`- ${sku}${quantity > 1 ? ` x${quantity}` : ''} — ${status}`);
  }
  return lines.join('\n');
}

module.exports = { formatAwaitingPartsChat };
