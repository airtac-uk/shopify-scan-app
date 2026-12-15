'use strict';

function startFdmLookaheadScheduler({ service, listShops, intervalMs = 15000, initialDelayMs = 1000,
  timers = { setInterval, clearInterval, setTimeout, clearTimeout }, log = message => console.warn(message) }) {
  let busy = false, stopped = false;
  async function tick() {
    if (busy || stopped) return;
    busy = true;
    try {
      const shops = await listShops();
      for (const entry of shops) {
        if (stopped) break;
        const shop = typeof entry === 'string' ? entry : entry.shop;
        if (!shop) continue;
        try { await service.refresh({ shop, userId: 'FDM lookahead' }); }
        catch (_) { log('FDM order lookahead could not complete. Previous queue coverage has been retained.'); }
      }
    } catch (_) { log('FDM order lookahead could not load its shop list.'); }
    finally { busy = false; }
  }
  const first = timers.setTimeout(tick, initialDelayMs);
  const interval = timers.setInterval(tick, intervalMs);
  first?.unref?.(); interval?.unref?.();
  return { tick, stop() { stopped = true; timers.clearTimeout(first); timers.clearInterval(interval); } };
}
module.exports = { startFdmLookaheadScheduler };
