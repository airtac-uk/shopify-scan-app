'use strict';

const fetch = require('node-fetch');

const BASE = 'https://api.formlabs.com/developer/v1/';
const RECENT_RUNS = 5;
const text = value => typeof value === 'string' ? value.trim() : '';
const timestamp = value => Number.isFinite(Date.parse(text(value))) ? new Date(value).toISOString() : null;
const layer = value => Number.isSafeInteger(value) && value >= 0 ? value : null;
const error = (message, status = 502) => Object.assign(new Error(message), { status, publicMessage: message });
const TERMINAL = new Set(['FINISHED', 'ABORTED', 'ERROR']);

// PreForm's print-setting catalog lists these machine families for the Fuse 1,
// 1+ and X1. A Dashboard alias is user-editable and cannot identify the model.
function isFuse(printer) {
  const serial = text(printer?.serial);
  const type = text(printer?.machine_type_id);
  if (!/^[a-z0-9][\w+ -]*$/i.test(serial) || /^(unknown|string|none|null)$/i.test(serial)
    || printer.is_virtual || printer.is_simulated
    || /virtual|simulated|dummy/i.test([serial, type, printer.connection_type].join(' '))) return false;
  return /^(?:PILK|FS30|FUSX|FUSL)(?:-|$)|^FUSE(?:$|[ _-]?X?1|[-_]\d)/i.test(type || serial);
}

function normalizeRun(raw, serial) {
  const guid = text(raw?.guid);
  if (!guid || (text(raw.printer) && text(raw.printer).toLowerCase() !== serial.toLowerCase())) return null;
  return {
    guid, printer: serial, name: text(raw.name), status: text(raw.status).toUpperCase() || 'UNKNOWN',
    startedAt: timestamp(raw.print_started_at), finishedAt: timestamp(raw.print_finished_at),
    createdAt: timestamp(raw.created_at), layer: layer(raw.currently_printing_layer),
    layerCount: layer(raw.layer_count) || null,
    // Retain even unidentifiable copies so a partial list cannot match a smaller build.
    parts: (Array.isArray(raw.parts) ? raw.parts : []).map(part => ({
      guid: text(part?.guid) || null, name: text(part?.name), displayName: text(part?.display_name),
      startLayer: layer(part?.start_layer), endLayer: layer(part?.end_layer), rawMeshHash: text(part?.raw_mesh_hash) || null,
    })),
  };
}

function createFuseDashboardClient({ env = process.env, fetchImpl = fetch, now = Date.now, includePreviousPage = false } = {}) {
  const clientId = text(env.FORMLABS_CLIENT_ID);
  const secret = text(env.FORMLABS_CLIENT_SECRET);
  const configured = Boolean(clientId && secret);
  const pinned = text(env.FORMLABS_FUSE_SERIALS).split(',').map(text).filter(Boolean);
  let token, expiresAt = 0, retryAt = 0, pending;

  function throttled() {
    return Object.assign(error('Formlabs is rate limiting requests. Tracking will retry automatically.', 429),
      { retryAfterMs: retryAt - now() });
  }

  async function request(path, options) {
    if (now() < retryAt) throw throttled();
    let response;
    try {
      response = await fetchImpl(BASE + path, { timeout: 25000, size: 16 * 1024 * 1024, redirect: 'error', ...options });
    } catch (err) {
      if (err.type === 'request-timeout') throw error('Formlabs Dashboard timed out. Retrying automatically.', 504);
      throw error('Could not reach Formlabs Dashboard. Check the connection.', 503);
    }
    if (!response.ok) {
      response.body?.destroy?.();
      if (response.status === 429) {
        const after = text(response.headers?.get?.('retry-after'));
        const delay = /^\d+$/.test(after) ? Number(after) * 1000 : Date.parse(after) - now();
        retryAt = now() + (Number.isFinite(delay) && delay > 0 ? delay : 60000);
        throw throttled();
      }
      if ([401, 403].includes(response.status) || (path === 'o/token/' && response.status === 400)) {
        throw error('Formlabs rejected access. Check the Dashboard developer credentials.', response.status);
      }
      throw error('Formlabs Dashboard could not supply printer data.');
    }
    try { return await response.json(); }
    catch (_) { throw error('Formlabs Dashboard returned unreadable data.'); }
  }

  async function get(path, refresh = true) {
    if (!token || now() >= expiresAt) {
      const data = await request('o/token/', {
        method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ grant_type: 'client_credentials', client_id: clientId, client_secret: secret }).toString(),
      });
      token = text(data?.access_token);
      if (!token) throw error('Formlabs did not return an access token.');
      const seconds = Number(data.expires_in);
      const ttl = Number.isFinite(seconds) && seconds > 0 ? seconds : 3600;
      expiresAt = now() + (ttl - Math.min(300, ttl / 10)) * 1000;
    }
    try {
      return await request(path, { method: 'GET', headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' } });
    } catch (err) {
      if (err.status !== 401) throw err;
      token = null;
      if (!refresh) throw err;
      return get(path, false);
    }
  }

  async function discover() {
    if (!configured) throw error('Connect Formlabs Dashboard to enable Fuse tracking.', 503);
    if (pinned.length > 4 || new Set(pinned.map(serial => serial.toLowerCase())).size !== pinned.length) {
      throw error('Set FORMLABS_FUSE_SERIALS to up to four distinct printer serials.', 503);
    }
    const devices = await get('printers/');
    if (!Array.isArray(devices)) throw error('Formlabs returned an invalid printer list.');
    const bySerial = new Map(devices.filter(isFuse).map(device => [text(device.serial).toLowerCase(), device]));
    if (!pinned.length && bySerial.size > 4) throw error('Select your four Fuse printers using FORMLABS_FUSE_SERIALS.', 503);
    if (!pinned.length && !bySerial.size) throw error('No physical Fuse printers found on this Dashboard account.', 503);
    const serials = pinned.length ? pinned : [...bySerial.keys()].sort();
    return new Map(serials.map(key => [key, bySerial.get(key.toLowerCase())]));
  }

  async function getHistory(serial, page = 1) {
    const path = `printers/${encodeURIComponent(serial)}/prints/?per_page=${RECENT_RUNS}`;
    const history = await get(page === 1 ? path : path + '&page=' + page);
    if (!Array.isArray(history?.results)) throw error('Formlabs returned an invalid print history.');
    return history.results.slice(0, RECENT_RUNS).map(raw => normalizeRun(raw, serial)).filter(Boolean);
  }

  async function loadFleet() {
    let devices = await discover();
    const earlier = new Map();
    if (includePreviousPage) {
      // Read older runs first so catch-up still ends with fresh live telemetry.
      // Reject incomplete snapshots instead of applying partial historical data.
      for (const [key, device] of devices) {
        if (!device) throw error('A selected Fuse printer is missing during catch-up.');
        const runs = await getHistory(text(device.serial), 2);
        earlier.set(key, runs.filter(run => TERMINAL.has(run.status)
          && (run.startedAt || run.createdAt || run.finishedAt)));
      }
      devices = await discover();
      if (devices.size !== earlier.size || [...devices].some(([key, device]) => !device || !earlier.has(key))) {
        throw error('The Fuse printer list changed during catch-up.');
      }
    }
    const printers = [], runs = [];
    for (const [key, device] of devices) {
      if (!device) {
        printers.push({ serial: key, name: key, status: 'MISSING', online: false, missing: true,
          lastSeenAt: null, activeRunGuid: null });
        continue;
      }
      const serial = text(device.serial);
      const state = device.printer_status;
      const status = text(state?.status).toUpperCase() || 'UNKNOWN';
      const lastSeenAt = timestamp(state?.last_pinged_at);
      const online = /^(OFFLINE|DISCONNECTED)$/.test(status) ? false
        : lastSeenAt ? Math.abs(now() - Date.parse(lastSeenAt)) < 300000 : null;
      const active = normalizeRun(state?.current_print_run, serial);
      // Poll each printer separately so a busy queue cannot crowd out the others.
      // Only the history response includes individual parts' start and end layers.
      // Full Fuse beds can contain hundreds of models. Keep the response
      // small and retain live printer status if one history request times out.
      let history = [], historyUnavailable = false;
      try {
        history = await getHistory(serial);
      } catch (err) {
        if (includePreviousPage || err.status !== 504) throw err;
        historyUnavailable = true;
      }
      const records = new Map();
      const previous = normalizeRun(device.previous_print_run, serial);
      if (previous) records.set(previous.guid, previous);
      // Detailed history supersedes the printer summary. Prefer page one on overlap.
      for (const run of earlier.get(key) || []) records.set(run.guid, run);
      for (const run of history) records.set(run.guid, run);
      const matching = records.get(active?.guid);
      if (active && !TERMINAL.has(matching?.status)) {
        records.set(active.guid, { ...active, name: active.name || matching?.name || '',
          status: active.status === 'UNKNOWN' && matching ? matching.status : active.status,
          startedAt: active.startedAt ?? matching?.startedAt ?? null, createdAt: active.createdAt ?? matching?.createdAt ?? null,
          layer: active.layer ?? matching?.layer ?? null, layerCount: active.layerCount ?? matching?.layerCount ?? null,
          parts: matching?.parts.length ? matching.parts : active.parts });
      }
      printers.push({ serial, name: text(device.alias) || serial, status, online, lastSeenAt, missing: false, historyUnavailable,
        activeRunGuid: active && !TERMINAL.has(records.get(active.guid).status) ? active.guid : null });
      runs.push(...records.values());
    }
    if (includePreviousPage && new Set(runs.map(run => run.guid)).size !== runs.length) {
      throw error('A Formlabs run appeared on multiple printers during catch-up.');
    }
    return { printers, runs };
  }

  return { configured, fetchFleet() {
    if (!pending) pending = loadFleet().finally(() => { pending = null; });
    return pending;
  } };
}

module.exports = { createFuseDashboardClient };
