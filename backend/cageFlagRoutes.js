const express = require('express');

function createCageFlagRouter({ resolveAuth, service }) {
  const router = express.Router();
  const handler = changing => async (req, res) => {
    try {
      const auth = resolveAuth(req, res, { requireUser: changing });
      if (!auth) return;
      const args = { sku: req.params.sku };
      const cage = changing
        ? await service.set({ ...args, requiresCage: req.body?.requiresCage, expectedToken: req.body?.token })
        : await service.read(args);
      res.setHeader('Cache-Control', 'private, no-store');
      return res.json({ success: true, cage });
    } catch (error) {
      return res.status(error.status || 500).json({ success: false, error: error.message || 'Could not update CAGE.' });
    }
  };
  router.get('/api/parts/:sku/cage', handler(false));
  router.post('/api/parts/:sku/cage', handler(true));
  return router;
}
module.exports = { createCageFlagRouter };
