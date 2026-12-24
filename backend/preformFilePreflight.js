const crypto = require('node:crypto');

const MAX_ENTRIES = 10000;
const STATUSES = new Set(['ready', 'missing', 'orientation_required']);
const sha256 = value => crypto.createHash('sha256').update(value).digest('hex');

function stable(value) {
  if (Array.isArray(value)) return value.map(stable);
  if (value && typeof value === 'object') return Object.fromEntries(Object.keys(value).sort()
    .filter(key => value[key] !== undefined).map(key => [key, stable(value[key])]));
  return value;
}

function isCustomPreformFile(part = {}) {
  const type = String(part?.sourceType || '').trim().toLowerCase();
  // Older uploaded jobs can have only a Drive URL. A catalogue model can
  // also have a Drive URL, so always respect an explicit catalogue source.
  return type === 'custom' || type === 'proto' || type === 'prototype'
    || (!type && Boolean(String(part?.customFileUrl || '').trim()));
}

function getCustomPreformFileKey(part = {}) {
  const url = String(part.customFileUrl || '').trim();
  const match = /\/file\/d\/([^/?#]+)|[?&]id=([^&#]+)/i.exec(url);
  let id = match?.[1] || match?.[2] || '';
  try { id = decodeURIComponent(id); } catch (_) { id = ''; }
  if (!url && !id) id = String(part.driveFileId || part.driveFile?.id || '').trim();
  if (id) return `DRIVEFILE:${Buffer.from(id).toString('hex').toUpperCase()}`;
  if (!url && /^DRIVEFILE:(?:[0-9A-F]{2})+$/i.test(part.orientationKey || '')) return String(part.orientationKey).toUpperCase();
  // Missing uploads stay separate by their source cards; a basename or SKU
  // must never substitute for the exact file selected by an operator.
  return `CUSTOM:${sha256(JSON.stringify([url, part.queueItemIds || [], part.title || '']))}`;
}

function filePartKey(part = {}) {
  const sourceType = isCustomPreformFile(part) ? 'custom' : 'catalog';
  const sku = String(part.sku || '').trim().toUpperCase();
  const identity = sourceType === 'custom' ? getCustomPreformFileKey(part) : String(part.orientationKey || sku).trim();
  return JSON.stringify([sourceType, identity, part.purpose === 'overstock' ? 'overstock' : 'queued']);
}

function publicText(value, limit, redact) {
  let text = String(value ?? '');
  if (typeof redact === 'function') text = String(redact(text));
  return text.replace(/\bBearer\s+[A-Za-z0-9._~+\/-]+/gi, 'Bearer [redacted]')
    .replace(/([?&](?:key|api_key|access_token|refresh_token|token|secret)=)[^&\s"'<>]+/gi, '$1[redacted]')
    .replace(/(?:\/(?:Users|private|var|tmp|home|opt|app|data|mnt|srv)\/|[A-Za-z]:\\)[^\s"'<>;,)]*/g, '[local path]')
    .replace(/[\u0000-\u001f\u007f]/g, ' ').slice(0, limit);
}

function publicEntry(value, { redact } = {}) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const key = publicText(value.key || filePartKey(value), 4096, redact);
  if (!key) return null;
  const quantity = Number(value.quantity);
  const driveFile = value.driveFile && typeof value.driveFile === 'object' && !Array.isArray(value.driveFile)
    ? { id: publicText(value.driveFile.id, 1024, redact), name: publicText(value.driveFile.name, 1024, redact),
      modifiedTime: publicText(value.driveFile.modifiedTime, 100, redact), size: publicText(value.driveFile.size, 100, redact) } : null;
  const status = STATUSES.has(value.status) ? value.status : 'missing';
  const custom = isCustomPreformFile(value), customKey = custom ? getCustomPreformFileKey(value) : '';
  return { key, sku: custom ? '' : publicText(value.sku, 2048, redact), title: publicText(value.title || value.sku, 2048, redact),
    quantity: Number.isSafeInteger(quantity) && quantity > 0 ? quantity : 1,
    sourceType: custom ? 'custom' : 'catalog',
    purpose: value.purpose === 'overstock' ? 'overstock' : 'queued',
    orientationKey: publicText(custom ? customKey.startsWith('DRIVEFILE:') ? customKey : '' : value.orientationKey || value.sku, 2048, redact), status,
    ...(value.reason ? { reason: publicText(value.reason, 1000, redact) } : {}),
    ...(value.orientationStatus ? { orientationStatus: value.orientationStatus === 'stale' ? 'stale'
      : value.orientationStatus === 'current' ? 'current' : 'missing' } : {}),
    driveFile: driveFile?.id ? driveFile : null };
}

function summarize(fingerprint, entries) {
  const missingFiles = entries.filter(entry => entry.status === 'missing');
  const orientationRequired = [...new Map(entries.filter(entry => entry.status === 'orientation_required')
    .map(entry => { const requirement = { sku: entry.orientationKey || entry.sku, title: entry.title,
      status: entry.orientationStatus === 'stale' ? 'stale' : 'missing', driveFile: entry.driveFile };
    return [JSON.stringify([requirement.sku, requirement.driveFile]), requirement]; })).values()];
  return { fingerprint, entries, checkedCount: entries.length,
    readyCount: entries.filter(entry => entry.status === 'ready').length,
    missingCount: missingFiles.length, orientationRequiredCount: orientationRequired.length,
    missingFiles, orientationRequired, canProceed: !missingFiles.length && !orientationRequired.length };
}

function createPreformFileCheck({ scope = {}, entries = [] } = {}) {
  if (!Array.isArray(entries) || entries.length > MAX_ENTRIES) throw new Error('Too many model files to check at once.');
  const normalized = entries.map(entry => publicEntry(entry)).filter(Boolean);
  const snapshot = normalized.map(entry => ({ key: entry.key, sku: entry.sku, quantity: entry.quantity,
    driveFile: entry.driveFile })).sort((a, b) => {
    const left = JSON.stringify(a), right = JSON.stringify(b);
    return left < right ? -1 : left > right ? 1 : 0;
  });
  // Availability can change from a successful metadata lookup to a failed media
  // transfer. Bind consent to the same source snapshot, while the caller also
  // checks the exact missing keys the operator agreed to leave out.
  return summarize(sha256(JSON.stringify(stable({ scope, entries: snapshot }))), normalized);
}

function normalizePreformFileCheck(value, options = {}) {
  if (!value || typeof value !== 'object' || Array.isArray(value)
    || !/^[a-f0-9]{64}$/i.test(value.fingerprint || '') || !Array.isArray(value.entries)
    || value.entries.length > MAX_ENTRIES) return undefined;
  const entries = value.entries.map(entry => publicEntry(entry, options)).filter(Boolean);
  return summarize(value.fingerprint.toLowerCase(), entries);
}

module.exports = { filePartKey, createPreformFileCheck, normalizePreformFileCheck, isCustomPreformFile, getCustomPreformFileKey };
