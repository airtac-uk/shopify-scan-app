const express = require('express');
const { inspectFdmRecipeFile } = require('./fdmRecipeInspection');

function driveFileId(value) {
  let url;
  try { url = new URL(value); } catch (_) { return null; }
  if (url.protocol !== 'https:' || url.username || url.password
    || !['drive.google.com', 'docs.google.com'].includes(url.hostname)) return null;
  if ([...url.searchParams.keys()].some(key => /^(?:access_token|refresh_token|token|api_?key|password|secret|authorization|x-amz-signature|x-goog-signature)$/i.test(key))) return null;
  const id = url.pathname.match(/^\/file\/d\/([A-Za-z0-9_-]+)(?:\/|$)/)?.[1] || url.searchParams.get('id');
  return /^[A-Za-z0-9_-]{10,200}$/.test(id || '') ? id : null;
}

function createFdmPrinterRouter({ store, resolveAuth, openFile, refreshQueue = async () => {}, lookahead = null,
  inspectRecipe = inspectFdmRecipeFile, validateRecipeTarget = null, findPreparedFiles = null, resolveDriveFileMetadata = null }) {
  const router = express.Router();
  const fail = (res, error) => {
    const status = Number.isInteger(error.status) && error.status >= 400 && error.status <= 599 ? error.status : 500;
    return res.status(status).json({ success: false,
      error: status < 500 ? error.message : 'The FDM operation could not be completed.',
      code: /^FDM_[A-Z_]+$/.test(error.code || '') ? error.code : undefined });
  };
  const invalid = (message, status = 400) => Object.assign(new Error(message), { status });
  function employee(req, res, next) {
    try {
    const origin = req.get('origin');
    if (req.method !== 'GET' && origin) {
      let host;
      try { host = new URL(origin).host; } catch (_) { return fail(res, invalid('Invalid request origin.', 403)); }
      if (host !== req.get('host')) return fail(res, invalid('Use the app to control printers.', 403));
    }
    const auth = resolveAuth(req, res, { requireUser: req.method !== 'GET' });
    if (!auth) return;
    req.fdmAuth = auth; next();
    } catch (error) { fail(res, error); }
  }
  function bridge(req, res, next) {
    try {
    const token = /^Bearer (\S{20,200})$/.exec(req.get('authorization') || '')?.[1];
    const auth = token && store.authenticateFdmBridge(token);
    if (!auth) return fail(res, invalid('Bridge authentication required.', 401));
    req.fdmAuth = auth; next();
    } catch (error) { fail(res, error); }
  }
  const wrap = callback => async (req, res) => { try { await callback(req, res); } catch (error) { fail(res, error); } };
  async function sourceFile(shop, sourceFileUrl) {
    const fileId = driveFileId(sourceFileUrl);
    if (!fileId) throw Object.assign(invalid('Choose a permanent Google Drive model file link without credentials.'), { code: 'FDM_SOURCE_FILE_INVALID' });
    if (typeof resolveDriveFileMetadata !== 'function') {
      throw Object.assign(invalid('Google Drive file lookup is unavailable. Try again after the app connection is configured.', 503), { code: 'FDM_SOURCE_FILE_UNAVAILABLE' });
    }
    let file;
    try { file = await resolveDriveFileMetadata({ fileId, shop }); }
    catch (_) {
      throw Object.assign(invalid('The app cannot read this Google Drive file. Check the link and grant the app access to the file or its shared folder, then try again.', 422),
        { code: 'FDM_SOURCE_FILE_UNAVAILABLE' });
    }
    if (!file || file.id !== fileId || file.trashed || file.capabilities?.canDownload === false) {
      throw Object.assign(invalid('This Google Drive file is unavailable for download. Restore it if needed and grant the app access to the file or its shared folder.', 422),
        { code: 'FDM_SOURCE_FILE_UNAVAILABLE' });
    }
    const name = typeof file.name === 'string' ? file.name.trim() : '';
    if (String(file.mimeType || '').startsWith('application/vnd.google-apps.') || !name || name.length > 255
      || /[\\/\x00-\x1f\x7f]/.test(name) || !/\.(?:stl|3mf)$/i.test(name)) {
      throw Object.assign(invalid('Choose an STL or 3MF model file in Google Drive, rather than a folder or document.', 422),
        { code: 'FDM_SOURCE_FILE_INVALID' });
    }
    return { name };
  }
  async function inspectSource(shop, recipe) {
    const fileId = driveFileId(recipe.sourceFileUrl);
    if (!fileId) throw invalid('Choose a Google Drive model file link.');
    const inspection = await inspectRecipe({ recipe, fileId, openFile, findPreparedFiles });
    return store.saveFdmRecipeInspection({ shop, recipeId: recipe.id, recipeRevision: recipe.revision,
      sourceFileUrl: recipe.sourceFileUrl, plateIndex: recipe.plateIndex, ...inspection });
  }
  function lookaheadStatus(shop) {
    if (!lookahead) throw invalid('Order lookahead is unavailable.', 503);
    const { parts, orders, ...status } = lookahead.getStatus({ shop });
    return status;
  }
  router.get('/api/fdm/lookahead', employee, wrap(async (req, res) => {
    res.set('Cache-Control', 'no-store');
    res.json({ success: true, status: lookaheadStatus(req.fdmAuth.shop) });
  }));
  router.post('/api/fdm/lookahead/refresh', employee, wrap(async (req, res) => {
    if (!lookahead) throw invalid('Order lookahead is unavailable.', 503);
    // The accepted scan continues after the browser disconnects. GET status
    // reconnects to it; only a complete snapshot may alter queue quantities.
    lookahead.refresh({ shop: req.fdmAuth.shop, userId: req.fdmAuth.userId, force: true }).catch(() => {});
    res.set('Cache-Control', 'no-store');
    res.status(202).json({ success: true, status: lookaheadStatus(req.fdmAuth.shop) });
  }));
  router.post('/api/fdm/lookahead/queue/:id/close', employee, wrap(async (req, res) => {
    if (!lookahead) throw invalid('Order lookahead is unavailable.', 503);
    await lookahead.refresh({ shop: req.fdmAuth.shop, userId: req.fdmAuth.userId, force: true });
    const result = store.closeFdmLookaheadRemainder({ shop: req.fdmAuth.shop, id: req.params.id, userId: req.fdmAuth.userId });
    res.json({ success: true, ...result });
  }));
  router.get('/api/fdm/printers', employee, wrap(async (req, res) => {
    await refreshQueue(req.fdmAuth);
    res.set('Cache-Control', 'no-store');
    res.json({ success: true, ...store.getFdmDashboard(req.fdmAuth), bridges: store.listFdmBridges(req.fdmAuth) });
  }));
  router.post('/api/fdm/printers', employee, wrap(async (req, res) => {
    const printer = store.saveFdmPrinter({ ...req.body, shop: req.fdmAuth.shop });
    res.json({ success: true, printer });
  }));
  router.post('/api/fdm/recipes/source-file', employee, wrap(async (req, res) => {
    const file = await sourceFile(req.fdmAuth.shop, req.body?.sourceFileUrl);
    res.set('Cache-Control', 'no-store');
    res.json({ success: true, file });
  }));
  router.post('/api/fdm/recipes', employee, wrap(async (req, res) => {
    if (!driveFileId(req.body?.sourceFileUrl)) throw invalid('Choose a Google Drive model file link.');
    if (validateRecipeTarget) {
      const existingRecipe = store.getFdmDashboard(req.fdmAuth).recipes.find(recipe => recipe.id === req.body?.id) || null;
      const accepted = await validateRecipeTarget({ shop: req.fdmAuth.shop, sku: req.body?.sku,
        queueItemId: req.body?.queueItemId, existingRecipe });
      if (accepted === false) throw invalid('Choose an FDM part from the queue or sheet catalogue before setting up its recipe.');
    }
    const file = await sourceFile(req.fdmAuth.shop, req.body?.sourceFileUrl);
    const recipe = store.saveFdmRecipe({ ...req.body, sourceFileName: file.name, shop: req.fdmAuth.shop });
    res.json({ success: true, recipe });
  }));
  router.post('/api/fdm/recipes/:id/inspect', employee, wrap(async (req, res) => {
    const recipe = store.getFdmDashboard(req.fdmAuth).recipes.find(entry => entry.id === req.params.id);
    if (!recipe) throw invalid('Recipe not found.', 404);
    const fileId = driveFileId(recipe.sourceFileUrl);
    if (!fileId) throw invalid('Choose a Google Drive model file link.');
    const inspection = await inspectRecipe({ recipe, fileId, openFile, findPreparedFiles });
    const saved = store.saveFdmRecipeInspection({ shop: req.fdmAuth.shop, recipeId: recipe.id,
      recipeRevision: recipe.revision, sourceFileUrl: recipe.sourceFileUrl, plateIndex: recipe.plateIndex, ...inspection });
    res.set('Cache-Control', 'no-store'); res.json({ success: true, inspection: saved });
  }));
  router.post('/api/fdm/queue/:id/rework-complete', employee, wrap(async (req, res) => {
    await refreshQueue({ ...req.fdmAuth, force: true });
    const result = store.completeFdmManualRework({ shop: req.fdmAuth.shop, id: req.params.id, userId: req.fdmAuth.userId });
    res.json({ success: true, ...result });
  }));
  router.post('/api/fdm/bridges', employee, wrap(async (req, res) => {
    const result = store.createFdmBridge({ shop: req.fdmAuth.shop, id: req.body?.id, name: req.body?.name });
    res.set('Cache-Control', 'no-store');
    res.json({ success: true, ...result, bridgeId: result.bridge.id });
  }));
  router.delete('/api/fdm/bridges/:id', employee, wrap(async (req, res) => {
    store.revokeFdmBridge({ shop: req.fdmAuth.shop, id: req.params.id });
    res.json({ success: true });
  }));
  router.post('/api/fdm/printers/:id/clear-next', employee, wrap(async (req, res) => {
    await refreshQueue({ ...req.fdmAuth, force: true });
    const result = store.requestFdmClearAndNext({ shop: req.fdmAuth.shop, userId: req.fdmAuth.userId,
      printerId: req.params.id, expectedCycle: req.body?.expectedCycle, idempotencyKey: req.body?.idempotencyKey,
      goodQuantity: req.body?.goodQuantity, reviewId: req.body?.reviewId, bedClear: req.body?.bedClear });
    res.json({ success: true, ...result });
  }));
  router.post('/api/fdm/printers/:id/send-next', employee, wrap(async (req, res) => {
    const prior = store.getFdmClearanceReceipt({ shop: req.fdmAuth.shop, printerId: req.params.id,
      expectedCycle: req.body?.expectedCycle, idempotencyKey: req.body?.idempotencyKey });
    if (prior) return res.json({ success: true, ...prior });
    await refreshQueue({ ...req.fdmAuth, force: true });
    const preview = store.getFdmNextJobReview({ shop: req.fdmAuth.shop, printerId: req.params.id });
    const automatic = req.body?.startAutomatically === true, options = automatic ? preview.startNext : preview.sendNext;
    if (req.body?.expectedFingerprint && req.body.expectedFingerprint !== options.fingerprint) {
      throw Object.assign(new Error('The next request changed. Refresh before sending its file.'), { status: 409, code: 'FDM_SEND_STALE' });
    }
    if (!(automatic ? options.canStart : options.canSend)) throw Object.assign(new Error(options.blockReason), { status: 409, code: 'FDM_PRINTER_UNAVAILABLE' });
    const choices = options.recipes;
    const recipe = req.body?.recipeId ? choices.find(entry => entry.id === req.body.recipeId) : choices.length === 1 ? choices[0] : null;
    if (recipe && recipe.inspection?.hasGcode !== true) await inspectSource(req.fdmAuth.shop, recipe);
    const request = { shop: req.fdmAuth.shop, userId: req.fdmAuth.userId, printerId: req.params.id,
      expectedCycle: req.body?.expectedCycle, idempotencyKey: req.body?.idempotencyKey, goodQuantity: req.body?.goodQuantity,
      recipeId: req.body?.recipeId, variantKey: req.body?.variantKey, expectedFingerprint: req.body?.expectedFingerprint,
      ...(automatic ? { startAutomatically: true, filamentRouting: req.body?.filamentRouting } : {}) };
    let result;
    try { result = store.requestFdmSendNext(request); } catch (error) {
      if (error.code !== 'FDM_INSPECTION_REQUIRED' || !error.recipeId || !error.uploadFingerprint) throw error;
      // Clearing a failed reservation can reveal a previously hidden request.
      // The failed transaction has rolled back; inspect only its trusted recipe
      // and bind the single retry to that exact post-clear request snapshot.
      const revealed = store.getFdmDashboard(req.fdmAuth).recipes.find(entry => entry.id === error.recipeId);
      if (!revealed || revealed.revision !== error.recipeRevision) {
        throw Object.assign(new Error('The next request changed. Refresh before sending its file.'), { status: 409, code: 'FDM_SEND_STALE' });
      }
      if (!revealed.inspection) await inspectSource(req.fdmAuth.shop, revealed);
      result = store.requestFdmSendNext({ ...request, expectedUploadFingerprint: error.uploadFingerprint });
    }
    res.json({ success: true, ...result });
  }));
  router.post('/api/fdm/printers/:id/start-uploaded', employee, wrap(async (req, res) => {
    const request = { shop: req.fdmAuth.shop, userId: req.fdmAuth.userId, printerId: req.params.id,
      runId: req.body?.runId, expectedCycle: req.body?.expectedCycle, idempotencyKey: req.body?.idempotencyKey,
      expectedFingerprint: req.body?.expectedFingerprint, filamentRouting: req.body?.filamentRouting };
    const prior = store.getFdmStartUploadedReceipt(request);
    if (prior) return res.json({ success: true, ...prior });
    await refreshQueue({ ...req.fdmAuth, force: true });
    res.json({ success: true, ...store.requestFdmStartUploaded(request) });
  }));
  router.post('/api/fdm/printers/:id/clear-finished', employee, wrap(async (req, res) => {
    await refreshQueue({ ...req.fdmAuth, force: true });
    const result = store.requestFdmClearAndNext({ shop: req.fdmAuth.shop, userId: req.fdmAuth.userId,
      printerId: req.params.id, expectedCycle: req.body?.expectedCycle, idempotencyKey: req.body?.idempotencyKey,
      goodQuantity: req.body?.goodQuantity, bedClear: req.body?.bedClear, clearOnly: true });
    res.json({ success: true, ...result });
  }));
  router.post('/api/fdm/printers/:id/failure', employee, wrap(async (req, res) => {
    const body = req.body;
    if (!body || typeof body !== 'object' || Array.isArray(body)
      || !['requeue', 'retry'].includes(body.action)
      || !['runId', 'expectedCycle', 'idempotencyKey'].every(key => typeof body[key] === 'string'
        && /^[A-Za-z0-9][A-Za-z0-9._:@-]{0,199}$/.test(body[key]))
      || !Number.isSafeInteger(body.goodQuantity) || body.goodQuantity < 0
      || body.bedClear !== true
      || body.reason != null && (typeof body.reason !== 'string' || body.reason.length > 1000)
      || body.allowSurplus != null && typeof body.allowSurplus !== 'boolean') {
      throw invalid('Choose a failure recovery action, enter the good quantity and confirm the bed is clear.');
    }
    const request = { shop: req.fdmAuth.shop, userId: req.fdmAuth.userId, printerId: req.params.id,
      runId: body.runId, expectedCycle: body.expectedCycle, idempotencyKey: body.idempotencyKey,
      goodQuantity: body.goodQuantity, reason: body.reason, action: body.action,
      bedClear: true, allowSurplus: body.allowSurplus === true };
    const prior = store.getFdmFailureReceipt(request);
    res.set('Cache-Control', 'no-store');
    if (prior) return res.json({ success: true, ...prior });
    await refreshQueue({ ...req.fdmAuth, force: true });
    res.json({ success: true, ...store.reportFdmRunFailure(request) });
  }));
  router.get('/api/fdm/printers/:id/next-review', employee, wrap(async (req, res) => {
    const review = store.getFdmNextJobReview({ shop: req.fdmAuth.shop, printerId: req.params.id });
    res.set('Cache-Control', 'no-store'); res.json({ success: true, review });
  }));
  router.post('/api/fdm/printers/:id/next-review', employee, wrap(async (req, res) => {
    await refreshQueue({ ...req.fdmAuth, force: true });
    const review = store.saveFdmNextJobReview({ shop: req.fdmAuth.shop, userId: req.fdmAuth.userId, printerId: req.params.id,
      expectedCycle: req.body?.expectedCycle, expectedFingerprint: req.body?.expectedFingerprint,
      queueItemId: req.body?.queueItemId, componentKey: req.body?.componentKey, recipeId: req.body?.recipeId,
      colour: req.body?.colour, colourHex: req.body?.colourHex, quantity: req.body?.quantity,
      variantKey: req.body?.variantKey, materialConfirmed: req.body?.materialConfirmed,
      mode: req.body?.mode, filamentSlot: req.body?.filamentSlot, filamentSlotVerified: req.body?.filamentSlotVerified,
      singleColourPlateConfirmed: req.body?.singleColourPlateConfirmed, filamentRouting: req.body?.filamentRouting });
    res.set('Cache-Control', 'no-store'); res.json({ success: true, review });
  }));
  router.post('/api/fdm/printers/:id/reconcile', employee, wrap(async (req, res) => {
    const result = store.resolveFdmUnknownRun({ shop: req.fdmAuth.shop, userId: req.fdmAuth.userId,
      printerId: req.params.id, runId: req.body?.runId, resolution: req.body?.resolution,
      goodQuantity: req.body?.goodQuantity });
    res.json({ success: true, ...result });
  }));
  router.get('/api/fdm/bridge/config', bridge, wrap(async (req, res) => {
    const { printers } = store.getFdmDashboard(req.fdmAuth);
    res.set('Cache-Control', 'no-store');
    res.json({ success: true, bridgeId: req.fdmAuth.bridgeId,
      printers: printers.filter(printer => printer.bridgeId === req.fdmAuth.bridgeId) });
  }));
  router.post('/api/fdm/bridge/printers/:id/status', bridge, wrap(async (req, res) => {
    const dashboard = store.getFdmDashboard(req.fdmAuth);
    if (!dashboard.printers.some(printer => printer.id === req.params.id && printer.bridgeId === req.fdmAuth.bridgeId)) {
      throw invalid('Printer not found for this bridge.', 404);
    }
    res.json({ success: true, ...store.reportFdmPrinter({ shop: req.fdmAuth.shop,
      printerId: req.params.id, status: req.body?.status }) });
  }));
  router.post('/api/fdm/bridge/commands/claim', bridge, wrap(async (req, res) => {
    await refreshQueue(req.fdmAuth);
    res.json({ success: true, command: store.claimFdmCommand({ ...req.fdmAuth, workerId: req.body?.workerId }) });
  }));
  router.post('/api/fdm/bridge/restart', bridge, wrap(async (req, res) => {
    res.json({ success: true, ...store.failFdmBridgePendingCommands({ ...req.fdmAuth, workerId: req.body?.workerId }) });
  }));
  router.get('/api/fdm/bridge/commands', bridge, wrap(async (req, res) => {
    res.set('Cache-Control', 'no-store');
    res.json({ success: true, commands: store.listFdmBridgeCommands({ ...req.fdmAuth, workerId: req.query.workerId }) });
  }));
  function owned(req) {
    return store.getFdmBridgeCommand({ ...req.fdmAuth, id: req.params.id,
      workerId: req.body?.workerId || req.query.workerId });
  }
  router.get('/api/fdm/bridge/commands/:id', bridge, wrap(async (req, res) => {
    const command = owned(req);
    res.set('Cache-Control', 'no-store'); res.json({ success: true, command });
  }));
  router.post('/api/fdm/bridge/commands/:id/validate', bridge, wrap(async (req, res) => {
    await refreshQueue({ ...req.fdmAuth, force: true });
    const command = store.validateFdmCommandForStart({ ...req.fdmAuth, id: req.params.id, workerId: req.body?.workerId });
    res.json({ success: true, command });
  }));
  router.post('/api/fdm/bridge/commands/:id/result', bridge, wrap(async (req, res) => {
    owned(req);
    const command = store.markFdmCommand({ shop: req.fdmAuth.shop, id: req.params.id,
      workerId: req.body?.workerId, status: req.body?.status, jobKey: req.body?.jobKey, fileName: req.body?.fileName,
      confirmationTimeoutMs: req.body?.confirmationTimeoutMs, error: req.body?.error });
    res.json({ success: true, command });
  }));
  router.get('/api/fdm/bridge/commands/:id/file', bridge, wrap(async (req, res) => {
    const command = owned(req), id = driveFileId(command.recipe?.sourceFileUrl);
    if (!id || !['claimed'].includes(command.status)) throw invalid('This print file is not available.', 409);
    const source = await openFile({ fileId: id });
    res.set('Cache-Control', 'no-store');
    res.set('Content-Type', 'application/octet-stream');
    if (source.size) res.set('Content-Length', String(source.size));
    source.body.on('error', () => res.destroy());
    req.on('aborted', () => source.body.destroy());
    source.body.pipe(res);
  }));
  return router;
}
module.exports = { createFdmPrinterRouter, driveFileId };
