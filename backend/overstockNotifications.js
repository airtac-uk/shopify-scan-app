function formatOverstockAction({ operation, before, after, outcome, staff, orderNumber }) {
  if (!before.isOverstock) return null;
  if (operation === 'save' && before.location === after.location) return null;
  const checking = operation === 'check';
  let heading;
  if (checking) heading = outcome === 'found' ? '📦 Parts found in overstock' : '🔎 Overstock checked — parts not found';
  else heading = !after.location ? '📦 Overstock location cleared'
    : before.location ? '📦 Overstock location changed' : '📦 Overstock location added';
  const lines = [heading, `Part: ${after.sku}`, `Operator: ${staff}`];
  if (orderNumber) lines.push(`Order: ${String(orderNumber).trim().slice(0, 100)}`);
  lines.push(`Action: ${checking ? 'Racking / picking stock check' : 'Part Explorer'}`);
  if (checking) {
    lines.push(`Checked overstock: ${before.location}`);
    if (outcome === 'found') {
      lines.push(`Stock movement reported: ${before.location} → ${before.primaryLocation || 'main stock'}`);
    }
    lines.push(after.location
      ? `Overstock location retained: ${after.location} (not confirmed empty).`
      : 'Overstock confirmed empty; location cleared.');
  } else {
    lines.push(`Previous overstock: ${before.location || 'not set'}`, `New overstock: ${after.location || 'cleared'}`);
  }
  return lines.join('\n');
}

module.exports = { formatOverstockAction };
