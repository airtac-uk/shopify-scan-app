'use strict';

const { createFuseDashboardClient } = require('./fuseDashboard');

const POLL_MS = 60_000;

function createFuseTracking({ store, env = process.env, now = Date.now, log = console.info,
  client = createFuseDashboardClient({ env, now }) }) {
  const configuredShop = String(env.FORMLABS_SHOP || '').trim().toLowerCase();
  let timer, inFlight, retryAt = 0, lastError, lastSuccess, previousReport;

  function report(message) {
    if (message !== previousReport) log('Fuse tracking — ' + message);
    previousReport = message;
  }

  // Dashboard credentials represent one fleet. Never fan it out to multiple
  // shops, or silently transfer it if the original shop gets disconnected.
  function targetShop() {
    if (!client.configured) return null;
    const shops = store.list().filter(s => s.accessToken).map(s => s.shop);
    if (configuredShop) return shops.find(shop => shop.toLowerCase() === configuredShop);
    return shops.length === 1 && store.getFuseShops().every(shop => shop === shops[0]) ? shops[0] : null;
  }

  async function sync() {
    try {
      const shop = targetShop();
      if (!client.configured || now() < retryAt) return;
      if (!shop) return report('Waiting for a connected shop. Check FORMLABS_SHOP.');
      const snapshot = await client.fetchFleet();
      if (shop !== targetShop()) return;
      const result = store.saveFuseFleet({ shop, ...snapshot, syncedAt: new Date(now()).toISOString() });
      lastSuccess = shop;
      lastError = null;
      const found = snapshot.printers.filter(p => !p.missing).length;
      report(`${found} printers found, ${result.active} current runs, ${result.matched} matched to builds.`);
      if (result.preDye) log(`Fuse tracking — moved ${result.preDye} finished jobs to Pre Dye.`);
    } catch (err) {
      retryAt = now() + (Number(err.retryAfterMs) || POLL_MS);
      lastError = err.publicMessage || 'Unable to refresh Fuse printers. Retrying automatically.';
      report(lastError);
    }
  }

  function refresh() {
    if (!inFlight) inFlight = sync().finally(() => { inFlight = null; });
    return inFlight;
  }

  function start() {
    if (timer || !client.configured) return;
    timer = setInterval(refresh, POLL_MS);
    timer.unref();
    refresh();
  }

  function getQueue({ shop }) {
    const { fleet, items } = store.getFuseQueue({ shop });
    const connected = shop === targetShop();
    let status, message = '';
    if (!connected || lastError) {
      status = fleet.syncedAt ? 'stale' : connected ? 'error' : 'unconfigured';
      message = connected ? lastError : !client.configured
        ? 'Connect Formlabs Dashboard to track printers automatically.'
        : 'Select the shop for this fleet using FORMLABS_SHOP.';
    } else if (!fleet.syncedAt) {
      status = 'syncing';
    } else if (lastSuccess !== shop || now() - Date.parse(fleet.syncedAt) > POLL_MS * 3) {
      status = 'stale';
      message = 'Waiting for a fresh printer update.';
    } else {
      status = 'live';
      if (fleet.printers.length < 4 || fleet.printers.some(p => p.missing)) {
        message = 'Found ' + fleet.printers.filter(p => !p.missing).length + ' of 4 Fuse printers. Check Dashboard access and serials.';
      }
      const delayed = fleet.printers.filter(p => p.historyUnavailable).map(p => p.name || p.serial);
      if (delayed.length) message = (message + ' Print history delayed for ' + delayed.join(', ') + '.').trim();
    }
    return { fleet: { ...fleet, status, message }, items };
  }

  return { start, refresh, getQueue };
}

module.exports = { createFuseTracking };
