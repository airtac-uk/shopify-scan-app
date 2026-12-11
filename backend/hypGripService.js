const { isHypArLineItem } = require('./hypArProductionService');

// These option names differ from the stock names; mappings confirmed by the operator.
const GRIP_SKU_ALIASES = new Map([
  ['TEXTURED DEAD DROP GRIP', 'T1P-DDTG'],
  ['K2 STYLE GRIP', 'T2-GRIP'],
]);

function normalize(value) {
  return String(value || '').trim().toUpperCase().replace(/\s+/g, ' ');
}

function gripTokens(value) {
  return [...new Set(normalize(value)
    .replace(/MOE[ -]?DERN/g, 'MOE')
    .replace(/\bDDG\b/g, 'DEAD DROP')
    .replace(/[^A-Z0-9]+/g, ' ')
    .split(' ')
    .filter((token) => token && !['T1P', 'AIRTAC', 'HPA', 'STYLE', 'GRIP', 'GRIPS'].includes(token)))];
}

function resolveHypGrip({ item, skuMap }) {
  if (!isHypArLineItem(item)) return null;
  const options = item.selectedOptions || item.variant?.selectedOptions || [];
  const gripOption = options.find((option) => /^(?:pistol\s+)?grip(?:\s+type)?$/i.test(String(option?.name || '').trim()));
  // The order's historical variant title also covers deleted Shopify variants.
  const titleChoices = String(item.variantTitle || '').split('/').map((value) => value.trim());
  const value = String(gripOption?.value ?? titleChoices.find((choice) => /\bgrip\b/i.test(choice)) ?? '').trim();
  if (!value) return null;
  if (/^(?:none|no(?: grip)?|without(?: grip)?|not required|n\/?a)$/i.test(value)) {
    return { value, sku: '', status: 'none' };
  }

  const explicitSku = GRIP_SKU_ALIASES.get(normalize(value));
  if (explicitSku) return { value, sku: explicitSku, status: skuMap.has(explicitSku) ? 'matched' : 'missing' };
  if (skuMap.has(normalize(value))) return { value, sku: normalize(value), status: 'matched' };

  const wanted = gripTokens(value);
  if (!wanted.length) return { value, sku: '', status: 'unmatched' };
  const candidates = [];
  for (const row of skuMap.values()) {
    const description = `${row.sku} ${row.title || ''}`;
    if (!/\bGRIP\b/i.test(description.replace(/-/g, ' ')) && !/\bDDG\b/i.test(description.replace(/-/g, ' '))) continue;
    // Match complete grips, never similarly named tangs, baseplates or conversion kits.
    if (/BASE[ -]?PLATE|\bTANG\b|\bGUARD\b|\bAEG\b|\bSAIGA\b|\bVFC\b/i.test(description.replace(/-/g, ' '))) continue;
    const tokens = gripTokens(description);
    if (!wanted.every((token) => tokens.includes(token))) continue;
    candidates.push({ sku: row.sku, extra: tokens.filter((token) => !wanted.includes(token)).length });
  }
  candidates.sort((a, b) => a.extra - b.extra || a.sku.localeCompare(b.sku));
  // Extra stock descriptors (e.g. Tan) must be requested, not inferred from receiver colour.
  const closest = candidates.filter((candidate) => candidate.extra === 0);
  if (closest.length === 1) return { value, sku: closest[0].sku, status: 'matched' };
  return { value, sku: '', status: closest.length > 1 ? 'ambiguous' : 'unmatched' };
}

module.exports = { resolveHypGrip };
