const express = require('express');
const { locationError } = require('./secondaryLocations');

function createSecondaryLocationRouter({ store, resolveAuth, fetchSheet, syncToSheet = false, sync = async () => {}, notify = async () => false }) {
  const router = express.Router();
  const argsFor = async (auth, sku) => {
    const sheet = await fetchSheet();
    const key = String(sku || '').trim().toUpperCase();
    const row = sheet.skuMap.get(key);
    if (!row) throw locationError('SKU not found in the pick list.', 404);
    return { shop: auth.shop, sku: key, row, syncToSheet, staff: auth.userId };
  };
  const handler = (operation) => async (req, res) => {
    try {
      const auth = resolveAuth(req, res, { requireUser: operation !== 'read' });
      if (!auth) return;
      const args = await argsFor(auth, req.params.sku);
      const before = operation === 'read' ? null : store.getSecondaryLocation(args);
      let result;
      if (operation === 'read') result = store.getSecondaryLocation(args);
      else if (operation === 'check') result = store.recordSecondaryLocationCheck({ ...args, expectedToken: req.body?.token,
        outcome: req.body?.outcome, clear: req.body?.clear === true, orderNumber: req.body?.orderNumber });
      else result = store.setSecondaryLocation({ ...args, expectedToken: req.body?.token, location: req.body?.location });
      let notificationSent = false;
      let notificationError = null;
      if (operation !== 'read') {
        try {
          notificationSent = Boolean(await notify({ operation, before, after: result, staff: auth.userId,
            outcome: req.body?.outcome, orderNumber: operation === 'check' ? req.body?.orderNumber : '' }));
        } catch (error) { notificationError = error.message || 'Could not send the overstock Google Chat message.'; }
      }
      if (operation !== 'read' && syncToSheet) {
        await sync();
        const fresh = await argsFor(auth, req.params.sku);
        result = store.getSecondaryLocation(fresh);
      }
      return res.json({ success: true, secondaryLocation: result, notificationSent, notificationError });
    } catch (error) { return res.status(error.status || 500).json({ success: false, error: error.message || 'Could not update secondary location.' }); }
  };
  router.post('/api/secondary-locations/check-required', async (req, res) => {
    try {
      const auth = resolveAuth(req, res);
      if (!auth) return;
      const skus = req.body?.skus;
      if (!Array.isArray(skus) || skus.length > 1000 || skus.some((sku) => typeof sku !== 'string')) throw locationError('Select valid part SKUs.');
      const sheet = await fetchSheet();
      const states = [...new Set(skus.map((sku) => sku.trim().toUpperCase()))].filter((sku) => sheet.skuMap.has(sku))
        .map((sku) => store.getSecondaryLocation({ shop: auth.shop, sku, row: sheet.skuMap.get(sku), syncToSheet }));
      return res.json({ success: true, secondaryLocations: states });
    } catch (error) { return res.status(error.status || 500).json({ success: false, error: error.message }); }
  });
  router.get('/api/parts/:sku/secondary-location', handler('read'));
  router.post('/api/parts/:sku/secondary-location', handler('save'));
  router.post('/api/parts/:sku/secondary-location/check', handler('check'));
  return router;
}
module.exports = { createSecondaryLocationRouter };
