const express = require('express');
const fs = require('fs');
const path = require('path');
const { getBuildReadiness, projectError } = require('./preformProjects');
const { getPreformReviewStatus, getPreformReviewFilename } = require('./preformReviewStatus');
const { applySheetPackingFlags, canCageSheetRow, isPreformQueueItemEligible, isPreformPartFileRequired } = require('./printQueueService');
const { preformErrorDiagnostics } = require('./preformPackingDiagnostics');
const { getPreformPlanningContext, getPreformProjectPlanningItems } = require('./preformPlanningContext');
const { FILE_CHECK_OPERATIONS, checkPreformOperationFiles, setPreformSheetFileRequirements } = require('./preformBuildPreflight');
const { preformBuildName, preformProjectName, preformDownloadName } = require('./preformBuildNames');
const { createPreformComponentReview, applyPreformComponentSelection, getPreformComponentScope } = require('./preformComponentSelection');

const PLANNING_OPERATIONS = new Set(['repack', 'rebuild', 'fill_queue']);
function projectActionInput(body, revision) {
  return { operation: String(body?.operation || ''), revision, sceneKey: body?.sceneKey,
    sku: body?.sku, queueItemIds: body?.queueItemIds, preflight: body?.preflight,
    componentSelection: body?.componentSelection,
    parts: Array.isArray(body?.parts) ? body.parts.map(part => ({ sku: part.sku,
      quantity: part.quantity, fillRemaining: part.fillRemaining === true })) : undefined };
}

function serializeBuildPlanning(build, index) {
  const planning = build.planning;
  if (planning?.batchSize !== 4 || !Number.isSafeInteger(planning.batchIndex)
    || planning.batchIndex !== Math.floor(index / 4)) return undefined;
  const result = { batchIndex: planning.batchIndex, batchSize: 4 };
  for (const key of ['candidateCount', 'deferredCount', 'awaitingCount']) {
    const count = planning[key];
    if (Number.isSafeInteger(count) && count >= 0
      && (key !== 'awaitingCount' || count <= build.importedCount)) result[key] = count;
  }
  return result;
}

function serializePreformProject(project, { recovery } = {}) {
  const manifest = project.manifest;
  const namedManifest = { ...manifest, buildId: project.id, createdAt: manifest.createdAt || project.createdAt };
  return {
    id: project.id, revision: project.revision, createdAt: project.createdAt, updatedAt: project.updatedAt,
    displayName: preformProjectName(namedManifest),
    approvedAt: manifest.approvedAt || null,
    returnedToQueueAt: manifest.returnedToQueueAt || null,
    isRedundant: Boolean(manifest.returnedToQueueAt),
    statusLabel: manifest.returnedToQueueAt ? 'Redundant — parts returned to queue' : manifest.approvedAt ? 'Builds approved' : null,
    canReturnToQueue: !manifest.returnedToQueueAt,
    reviewUrl: `/print_build.html?project=${encodeURIComponent(project.id)}`,
    reviewDownloadUrl: manifest.preformFormFilePath ? `/api/preform-projects/${encodeURIComponent(project.id)}/review` : null,
    exportUrl: manifest.exportFilePath ? `/api/preform-projects/${encodeURIComponent(project.id)}/export` : null,
    missingFiles: manifest.missingFiles || [], skippedCustomItems: manifest.skippedCustomItems || [],
    hasIssues: Boolean(manifest.missingFiles?.length || manifest.skippedCustomItems?.length),
    reviewStatus: getPreformReviewStatus(project, { recovery }),
    builds: (manifest.preformBuilds || []).map((build, index) => ({
      key: build.buildId, index: index + 1, releasedAt: build.releasedAt || null,
      displayName: preformBuildName({ id: build.buildId, createdAt: namedManifest.createdAt,
        index: index + 1, total: manifest.preformBuilds.length }),
      readiness: getBuildReadiness(build), parts: build.parts,
      count: build.importedCount, buildHeightMm: build.buildHeightMm, dimensions: build.buildDimensions,
      ...(serializeBuildPlanning(build, index) ? { planning: serializeBuildPlanning(build, index) } : {}),
      cageCount: Array.isArray(build.cages) ? build.cages.length : 0,
      cages: Array.isArray(build.cages) ? build.cages : [],
      hasNativeFormParts: (build.jobs || []).some((job) => job.nativeForm || /\.form$/i.test(job.localPath || '')),
      previewWarnings: build.previewWarnings || [],
      previews: Object.fromEntries(Object.keys(build.previews || {}).map((purpose) => [purpose,
        `/api/preform-projects/${encodeURIComponent(project.id)}/scenes/${encodeURIComponent(build.buildId)}/preview/${purpose}?revision=${project.revision}`])),
    })),
  };
}

function savePreparedPreformProject({ store, shop, userId, items, buildResult }) {
  if (!buildResult.preform?.formFilePath) return null;
  if (buildResult.manifest.execution?.mode === 'remote') {
    // The app can commit a worker result before its request receipt is cleared.
    // Recover that committed project without replacing any later operator edits.
    const existing = store.getPreformProject({ shop, id: buildResult.manifest.buildId });
    if (existing) {
      if (existing.manifest.returnedToQueueAt) {
        const error = projectError('This saved project was returned to the queue. Prepare the current queued work again.');
        error.code = 'PREFORM_PROJECT_RETURNED';
        throw error;
      }
      buildResult.manifest = existing.manifest;
      if (existing.manifest.preformFormFilePath) buildResult.preform.formFilePath = existing.manifest.preformFormFilePath;
      if (Array.isArray(existing.manifest.preformBuilds)) buildResult.preform.builds = existing.manifest.preformBuilds;
      if (existing.manifest.preformSceneCount != null) buildResult.preform.sceneCount = existing.manifest.preformSceneCount;
      buildResult.hasBuildIssues = Boolean(existing.manifest.missingFiles?.length || existing.manifest.skippedCustomItems?.length);
      buildResult.partialBuild = Boolean(buildResult.preform && buildResult.hasBuildIssues);
      buildResult.mode = buildResult.hasBuildIssues ? 'partial-preform' : 'preform';
      return existing;
    }
  }
  // A resumed remote preparation can predate the current queue. Reserve the
  // original cards the worker packed, including their original quantities.
  if (buildResult.manifest.execution?.mode !== 'remote' || !Array.isArray(buildResult.manifest.sourceQueueItems)) {
    buildResult.manifest.sourceQueueItems = items;
  }
  return store.savePreformProjectRecord({
    shop, id: buildResult.manifest.buildId, manifest: buildResult.manifest, createdBy: String(userId || ''),
  });
}

async function prepareAndSavePreformProject({ store, shop, userId, items, settings, service, onProgress }) {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const buildResult = await service.preparePreformBuildFromQueueItems(items, settings, { shop, onProgress });
    let project;
    try {
      project = savePreparedPreformProject({ store, shop, userId, items, buildResult });
    } catch (error) {
      if (error.code !== 'PREFORM_PROJECT_RETURNED' || !buildResult.workerRequest) throw error;
      // A completed remote request can outlive its old project if receipt
      // cleanup failed. Retire it, then prepare the current queue once.
      service.completePreformWorkerRequest(buildResult);
      if (attempt === 0) continue;
      throw error;
    }
    service.completePreformWorkerRequest(buildResult);
    return { buildResult, project };
  }
}

function createPreformProjectRouter({ store, resolveAuth, fetchSheet, fetchComponentSheet, buildCatalog, service, taskRunner }) {
  const router = express.Router();
  const updating = new Set();
  const recoveryChecks = new Map();
  const componentSheet = async shop => {
    const sheet = await (fetchComponentSheet ? fetchComponentSheet({ shop }) : fetchSheet());
    store.syncPreformQueueRequirements?.({ shop, skuMap: sheet.skuMap, notesLoaded: sheet.notesLoaded });
    return sheet;
  };
  function queueComponentReview(auth, operation, project, items, sheet) {
    return createPreformComponentReview({ items, skuMap: sheet.skuMap,
      choices: store.getPreformComponentChoices?.({ shop: auth.shop, items }) || {},
      scope: getPreformComponentScope({ shop: auth.shop, operation, project, items }) });
  }
  function load(shop, id) {
    const project = store.getPreformProject({ shop, id });
    if (!project) throw projectError('Saved build project not found.', 404);
    return project;
  }
  function safeFile(manifest, file) {
    if (!file || !path.resolve(file).startsWith(`${path.resolve(manifest.buildDir)}${path.sep}`) || !fs.existsSync(file)) {
      throw projectError('Saved build file not found.', 404);
    }
    return file;
  }
  async function checkRecovery(shop, project, force = false) {
    const settings = store.getPrintQueueSettings({ shop });
    const sheet = await fetchSheet();
    setPreformSheetFileRequirements(settings, sheet.skuMap);
    const pending = service.getPendingPreformProjectParts(project.manifest, settings);
    const skus = service.getPrintQueueOrientationKeys(pending.map((part) => ({ ...part,
      sourceType: part.sourceType || (part.customFileUrl ? 'custom' : 'catalog'),
    })));
    settings.partOrientations = store.getPrintPartOrientationsForSkus({ shop, skus });
    const cacheKey = JSON.stringify([shop, project.id]);
    const signature = JSON.stringify([project.revision, settings]);
    const previous = recoveryChecks.get(cacheKey);
    if (previous?.signature === signature) {
      if (previous.promise) return previous.promise;
      if (!force && Date.now() - previous.completedAt < 15000) return previous.value;
    }
    const entry = { signature };
    recoveryChecks.set(cacheKey, entry);
    entry.promise = service.getPreformProjectRecoveryStatus({ manifest: project.manifest, settings });
    try {
      entry.value = await entry.promise;
      entry.completedAt = Date.now();
      return entry.value;
    } catch (err) {
      if (recoveryChecks.get(cacheKey) === entry) recoveryChecks.delete(cacheKey);
      throw err;
    } finally { entry.promise = null; }
  }
  function recoveryRequirements(recovery) {
    return (recovery?.entries || []).filter(entry => entry.status === 'orientation_required')
      .map(entry => ({ sku: entry.orientationKey || entry.sku,
        status: entry.orientationStatus === 'stale' ? 'stale' : 'missing', driveFile: entry.driveFile }))
      .filter(entry => entry.sku && entry.driveFile?.id);
  }
  function syncRecoveryOrientations(auth, recovery) {
    const requirements = recoveryRequirements(recovery);
    const changed = requirements.filter(requirement => {
      const existing = store.getPrintOrientationRequest?.({ shop: auth.shop, sku: requirement.sku });
      return !existing || existing.status !== requirement.status
        || existing.driveFile?.id !== requirement.driveFile.id
        || String(existing.driveFile?.modifiedTime || '') !== String(requirement.driveFile.modifiedTime || '');
    });
    // Polling the recovery notice must not keep changing a flag's timestamp
    // while another operator is saving the matching orientation.
    if (changed.length) store.flagPrintOrientationRequests({ shop: auth.shop,
      requirements: changed, requestedBy: auth.userId });
    return store.listPrintOrientationRequests?.({ shop: auth.shop }) || requirements;
  }
  function downloadInfo(project, kind) {
    const reviewStatus = getPreformReviewStatus(project);
    const filename = preformDownloadName({ ...project.manifest, buildId: project.id,
      createdAt: project.manifest.createdAt || project.createdAt }, kind);
    return { reviewStatus, filename: reviewStatus.level === 'ok'
      ? filename : getPreformReviewFilename(filename, reviewStatus) };
  }
  function setDownloadStatus(res, reviewStatus) {
    res.setHeader('X-PreForm-Review-Status', reviewStatus.level);
    if (reviewStatus.level !== 'ok') {
      res.setHeader('X-PreForm-Review-Warning', reviewStatus.issues.some(issue => issue.code === 'RETURNED_TO_QUEUE')
        ? 'Redundant build: its parts were returned to the queue. Do not print this file.'
        : 'Review only: this saved file has unresolved build warnings.');
    }
  }
  function fail(res, err, auth, projectId, projectRevision, project, recovery, taskId) {
    if (res.headersSent) { res.destroy(err); return; }
    const projectStatus = project ? { project: serializePreformProject(project, { recovery }),
      reviewStatus: getPreformReviewStatus(project, { recovery }), ...(recovery ? { recovery } : {}) } : {};
    if (err.code === 'PRINT_ORIENTATION_REQUIRED' && auth) {
      const requirements = store.flagPrintOrientationRequests({ shop: auth.shop, projectId, projectRevision,
        requirements: err.orientationRequired || [], requestedBy: auth.userId });
      return res.status(409).json({ success: false, code: err.code, error: err.message,
        orientationRequired: requirements, ...projectStatus });
    }
    return res.status(err.status || 500).json({ success: false, error: err.message || 'Saved build operation failed.',
      ...(err.code ? { code: err.code } : {}),
      ...(err.preflight ? { preflight: err.preflight } : {}),
      ...preformErrorDiagnostics(err, { includeArtifact: Boolean(taskId) }),
      ...(err.workerJobId ? { workerJobId: err.workerJobId, mayStillBeRunning: err.mayStillBeRunning === true } : {}),
      ...projectStatus });
  }
  router.post('/api/print-queue/preform-components', async (req, res) => {
    let auth;
    try {
      auth = resolveAuth(req, res, { requireUser: true });
      if (!auth) return;
      const operation = String(req.body?.operation || 'prepare');
      if (!['prepare', 'fill_queue'].includes(operation)) throw projectError('Choose new builds or incoming queued work to review.', 400);
      const project = operation === 'prepare' ? null : load(auth.shop, req.body?.projectId);
      if (project && (project.manifest.returnedToQueueAt || Number(req.body?.revision) !== project.revision)) {
        throw projectError('This saved build changed. Refresh it before reviewing its parts.');
      }
      const sheet = await componentSheet(auth.shop);
      const reservations = store.getPrintBuildReservations({ shop: auth.shop });
      const requestedIds = operation === 'fill_queue' && Array.isArray(req.body?.queueItemIds)
        ? new Set(req.body.queueItemIds.map(Number)) : null;
      const items = applySheetPackingFlags({ items: store.getActivePrintQueueItems({ shop: auth.shop, queueKey: 'sls' }), skuMap: sheet.skuMap })
        .filter(item => isPreformQueueItemEligible(item) && item.stageKey === 'needs_printed'
          && !reservations[item.id] && (!requestedIds || requestedIds.has(Number(item.id))));
      if (!items.length) throw projectError('No unallocated print jobs are eligible for PreForm.', 400);
      const componentReview = queueComponentReview(auth, operation, project, items, sheet);
      res.setHeader('Cache-Control', 'private, no-store');
      return res.json({ success: true, componentReview });
    } catch (err) { return fail(res, err, auth); }
  });
  router.post('/api/print-queue/preform-preflight', async (req, res) => {
    let auth;
    try {
      auth = resolveAuth(req, res, { requireUser: true });
      if (!auth) return;
      const operation = String(req.body?.operation || 'prepare');
      if (!FILE_CHECK_OPERATIONS.has(operation)) throw projectError('Unknown build operation.', 400);
      let project = operation === 'prepare' ? null : load(auth.shop, req.body?.projectId);
      if (project && (project.manifest.returnedToQueueAt || Number(req.body?.revision) !== project.revision)) {
        throw projectError('This saved build changed. Refresh it before checking its files.');
      }
      const settings = store.getPrintQueueSettings({ shop: auth.shop });
      const sheet = ['prepare', 'fill_queue'].includes(operation) ? await componentSheet(auth.shop) : await fetchSheet();
      setPreformSheetFileRequirements(settings, sheet.skuMap);
      if (project && ['repack', 'rebuild'].includes(operation)) {
        project = { ...project, manifest: { ...project.manifest,
          sourceQueueItems: applySheetPackingFlags({ items: project.manifest.sourceQueueItems || [], skuMap: sheet.skuMap }) } };
      }
      const reservations = store.getPrintBuildReservations({ shop: auth.shop });
      const requestedIds = operation === 'fill_queue' && Array.isArray(req.body?.queueItemIds) ? new Set(req.body.queueItemIds.map(Number)) : null;
      let items = ['prepare', 'fill_queue'].includes(operation)
        ? applySheetPackingFlags({ items: store.getActivePrintQueueItems({ shop: auth.shop, queueKey: 'sls' }), skuMap: sheet.skuMap })
          .filter(item => isPreformQueueItemEligible(item) && item.stageKey === 'needs_printed'
            && !reservations[item.id] && (!requestedIds || requestedIds.has(Number(item.id)))) : [];
      if (['prepare', 'fill_queue'].includes(operation)) {
        const review = queueComponentReview(auth, operation, project, items, sheet);
        const sourceItems = items;
        items = applyPreformComponentSelection({ items, review, selection: req.body?.componentSelection });
        store.savePreformComponentChoices?.({ shop: auth.shop, items: sourceItems, review,
          selection: req.body?.componentSelection, userId: auth.userId });
        if (!items.length) throw projectError('No printable parts were selected. Select the sub-parts you need before continuing.', 400);
      }
      let parts = [];
      if (operation === 'overstock') {
        const requested = Array.isArray(req.body?.parts) ? req.body.parts : [];
        if (!requested.length || requested.length > 100) throw projectError('Choose the overstock parts to add.', 400);
        const catalog = new Map(buildCatalog({ skuMap: sheet.skuMap, queueKey: 'sls' })
          .filter(item => !item.isRework && isPreformPartFileRequired(item)).map(item => [item.sku, item]));
        parts = requested.map(entry => {
          const sku = String(entry.sku || '').trim().toUpperCase(), item = catalog.get(sku);
          const quantity = entry.fillRemaining === true ? 1 : Number(entry.quantity);
          if (!item || !Number.isInteger(quantity) || quantity < 1 || quantity > 1000) throw projectError('Choose an SLS catalog part and a valid quantity.', 400);
          return { sku, quantity, title: item.title || sku, sourceType: 'catalog', purpose: 'overstock',
            requiresCage: item.requiresCage === true, ...(entry.fillRemaining === true ? { fillRemaining: true } : {}) };
        });
      }
      if (operation === 'prepare' && !items.length) throw projectError('No unallocated print jobs are eligible for PreForm.', 400);
      const preflight = await checkPreformOperationFiles({ store, service, auth, operation, project, items, parts,
        settings, input: projectActionInput(req.body, project?.revision), enforce: false });
      res.setHeader('Cache-Control', 'private, no-store');
      return res.json({ success: true, preflight });
    } catch (err) { return fail(res, err, auth); }
  });
  router.get('/api/preform-projects', (req, res) => {
    try {
      const auth = resolveAuth(req, res);
      if (!auth) return;
      return res.json({ success: true, projects: store.listPreformProjects({ shop: auth.shop }) });
    } catch (err) { return fail(res, err); }
  });
  router.get('/api/preform-projects/:id', (req, res) => {
    try {
      const auth = resolveAuth(req, res);
      if (!auth) return;
      return res.json({ success: true, project: serializePreformProject(load(auth.shop, req.params.id)) });
    } catch (err) { return fail(res, err); }
  });
  router.get('/api/preform-projects/:id/manifest', (req, res) => {
    try {
      const auth = resolveAuth(req, res);
      if (!auth) return;
      const project = load(auth.shop, req.params.id);
      res.setHeader('Content-Disposition', `attachment; filename="${project.id}-manifest.json"`);
      return res.json(project.manifest);
    } catch (err) { return fail(res, err); }
  });
  router.get('/api/preform-projects/:id/recovery', async (req, res) => {
    try {
      const auth = resolveAuth(req, res);
      if (!auth) return;
      const project = load(auth.shop, req.params.id);
      if (project.manifest.returnedToQueueAt) {
        return res.json({ success: true, revision: project.revision,
          recovery: { entries: [], readyCount: 0, orientationRequiredCount: 0, canRegenerate: false },
          orientationRequired: [], reviewStatus: getPreformReviewStatus(project) });
      }
      const recovery = await checkRecovery(auth.shop, project, req.query.refresh === '1');
      const orientationRequired = syncRecoveryOrientations(auth, recovery);
      res.setHeader('Cache-Control', 'private, no-store');
      return res.json({ success: true, revision: project.revision, recovery, orientationRequired,
        reviewStatus: getPreformReviewStatus(project, { recovery }) });
    } catch (err) { return fail(res, err); }
  });
  router.get('/api/preform-projects/:id/export', async (req, res) => {
    try {
      const auth = resolveAuth(req, res);
      if (!auth) return;
      const project = load(auth.shop, req.params.id);
      if (!project.manifest.exportFilePath) throw projectError('Review and release a full build before downloading a print project.');
      const download = downloadInfo(project, 'ready');
      setDownloadStatus(res, download.reviewStatus);
      if (service.isRemotePreformManifest?.(project.manifest)) return await service.sendPreformArtifact({
        shop: auth.shop, manifest: project.manifest, file: project.manifest.exportFilePath, filename: download.filename, res,
      });
      return res.download(safeFile(project.manifest, project.manifest.exportFilePath), download.filename);
    } catch (err) { return fail(res, err); }
  });
  router.get('/api/preform-projects/:id/review', async (req, res) => {
    try {
      const auth = resolveAuth(req, res);
      if (!auth) return;
      const project = load(auth.shop, req.params.id);
      res.setHeader('Cache-Control', 'private, no-store');
      const download = downloadInfo(project, 'review');
      setDownloadStatus(res, download.reviewStatus);
      if (service.isRemotePreformManifest?.(project.manifest)) return await service.sendPreformArtifact({
        shop: auth.shop, manifest: project.manifest, file: project.manifest.preformFormFilePath, filename: download.filename, res,
      });
      return res.download(safeFile(project.manifest, project.manifest.preformFormFilePath), download.filename);
    } catch (err) { return fail(res, err); }
  });
  router.get('/api/preform-projects/:id/scenes/:scene/preview/:purpose', async (req, res) => {
    try {
      const auth = resolveAuth(req, res);
      if (!auth) return;
      const project = load(auth.shop, req.params.id);
      if (req.query.revision && Number(req.query.revision) !== project.revision) throw projectError('This build changed. Refresh the 3D view.');
      const build = project.manifest.preformBuilds.find((entry) => entry.buildId === req.params.scene);
      if (!build || !['queued', 'overstock'].includes(req.params.purpose)) throw projectError('Preview not found.', 404);
      res.setHeader('Cache-Control', 'private, no-store');
      if (service.isRemotePreformManifest?.(project.manifest)) return await service.sendPreformArtifact({
        shop: auth.shop, manifest: project.manifest, file: build.previews?.[req.params.purpose], filename: `${build.buildId}-${req.params.purpose}.stl`, res,
      });
      return res.sendFile(safeFile(project.manifest, build.previews?.[req.params.purpose]));
    } catch (err) { return fail(res, err); }
  });
  router.post('/api/preform-projects/:id/actions', async function actOnPreformProject(req, res) {
    let auth;
    let lock;
    let attemptedProject;
    let attemptedOperation;
    let recovery;
    try {
      auth = req.preformTaskAuth || resolveAuth(req, res, { requireUser: true });
      if (!auth) return;
      let project = load(auth.shop, req.params.id);
      if (project.manifest.returnedToQueueAt) throw projectError('These parts were returned to the queue. Prepare a new build from Needs Printed.');
      if (Number(req.body?.revision) !== project.revision) throw projectError('This build changed in another session. Refresh it before trying again.');
      const operation = String(req.body?.operation || '');
      const currentTask = store.getCurrentPreformTask?.({ shop: auth.shop });
      if (currentTask && ['queued', 'running', 'recovering'].includes(currentTask.status)
        && currentTask.id !== req.preformTaskId) {
        if (req.body?.async === true && currentTask.operation === operation && currentTask.projectId === project.id) {
          return res.status(202).json({ success: true, task: currentTask });
        }
        return res.status(409).json({ success: false, task: currentTask,
          error: 'A build operation is already running. Follow its progress before changing saved builds.' });
      }
      lock = `${auth.shop}:${project.id}`;
      if (updating.has(lock)) { lock = null; throw projectError('This build is already being updated. Wait for it to finish.'); }
      updating.add(lock);
      if (operation === 'approve') {
        const updated = store.approvePreformProject({ shop: auth.shop, id: project.id,
          expectedRevision: project.revision, userId: auth.userId });
        recoveryChecks.delete(JSON.stringify([auth.shop, project.id]));
        return res.json({ success: true, project: serializePreformProject(updated), movedItemIds: updated.movedItemIds || [] });
      }
      if (operation === 'return_to_queue') {
        const result = store.returnPreformProjectToQueue({ shop: auth.shop, id: project.id,
          expectedRevision: project.revision, userId: auth.userId });
        recoveryChecks.delete(JSON.stringify([auth.shop, project.id]));
        try { store.prunePrintOrientationRequests?.({ shop: auth.shop }); }
        catch (_) { console.warn('Orientation flags will be checked on the next queue refresh.'); }
        return res.json({ success: true, project: serializePreformProject(result.project),
          returnedItemCount: result.returnedItemCount, returnedQuantity: result.returnedQuantity });
      }
      const settings = store.getPrintQueueSettings({ shop: auth.shop });
      let pendingOrientationItems = [];
      if (['repack', 'rebuild'].includes(operation)) {
        attemptedProject = project;
        attemptedOperation = operation;
        const sheet = await fetchSheet();
        setPreformSheetFileRequirements(settings, sheet.skuMap);
        const manifest = project.manifest;
        const savedParts = [
          ...(manifest.parts || []), ...(manifest.missingFiles || []),
          ...(manifest.preformBuilds || []).flatMap(build => [...(build.jobs || []), ...(build.parts || [])]),
          ...(manifest.sourceQueueItems || []).flatMap(item => [item, ...(item.childItems || [])]),
        ];
        const keys = [...new Set(savedParts.map(part => String(part.sku || '').trim().toUpperCase()).filter(Boolean))];
        // Missing sheet rows retain their saved packing choice. Explicitly
        // repacking/rebuilding adopts current flags for rows still in the sheet.
        settings.cageFlags = Object.fromEntries(keys.filter(sku => sheet.skuMap.has(sku))
          .map(sku => [sku, canCageSheetRow(sheet.skuMap.get(sku))]));
        project = { ...project, manifest: { ...manifest,
          sourceQueueItems: applySheetPackingFlags({ items: manifest.sourceQueueItems || [], skuMap: sheet.skuMap }),
        } };
        if (manifest.missingFiles?.length || manifest.skippedCustomItems?.length) {
          pendingOrientationItems = service.getPendingPreformProjectParts(project.manifest, settings).map(part => ({ ...part,
            sourceType: part.sourceType || (part.customFileUrl ? 'custom' : 'catalog') }));
          recovery = await checkRecovery(auth.shop, project, true);
          if (Number(recovery.orientationRequiredCount) > 0) {
            const error = projectError('Recovered model files need saved orientations before regenerating the builds. The previous saved file is unchanged and is available for review only.');
            error.code = 'PRINT_ORIENTATION_REQUIRED';
            error.orientationRequired = recoveryRequirements(recovery);
            throw error;
          }
          if (operation === 'repack' && Number(recovery.readyCount) > 0) settings.recoverMissingParts = true;
        }
      }
      let parts = [];
      let queueItems = [];
      if (operation === 'overstock') {
        const requested = Array.isArray(req.body.parts) ? req.body.parts : [];
        if (!requested.length || requested.length > 100) throw projectError('Choose the overstock parts to add.', 400);
        const sheet = await fetchSheet();
        setPreformSheetFileRequirements(settings, sheet.skuMap);
        const catalog = new Map(buildCatalog({ skuMap: sheet.skuMap, queueKey: 'sls' })
          .filter(item => !item.isRework && isPreformPartFileRequired(item)).map(item => [item.sku, item]));
        parts = requested.map((entry) => {
          const sku = String(entry.sku || '').trim().toUpperCase();
          const fillRemaining = entry.fillRemaining === true;
          const quantity = fillRemaining ? 1 : Number(entry.quantity);
          const item = catalog.get(sku);
          if (!item || !Number.isInteger(quantity) || quantity < 1 || quantity > 1000) throw projectError('Choose an SLS catalog part and a valid quantity.', 400);
          return { sku, quantity, ...(fillRemaining ? { fillRemaining: true } : {}), title: item.title || sku,
            typeRaw: item.typeRaw, location: item.location || '', notes: item.note || '',
            requiresCage: item.requiresCage === true };
        });
        if (parts.filter((part) => part.fillRemaining).length > 1) throw projectError('Choose one overstock part to fill the remaining space.', 400);
        if (parts.filter((part) => !part.fillRemaining).reduce((sum, item) => sum + item.quantity, 0) > 1000) throw projectError('Add at most 1000 overstock parts in one packing attempt.', 400);
      } else if (operation === 'remove_overstock') {
        parts = [{ sku: String(req.body?.sku || '').trim().toUpperCase() }];
      } else if (operation === 'fill_queue') {
        const reservations = store.getPrintBuildReservations({ shop: auth.shop });
        const requestedIds = Array.isArray(req.body.queueItemIds) ? new Set(req.body.queueItemIds.map(Number)) : null;
        const sheet = await componentSheet(auth.shop);
        setPreformSheetFileRequirements(settings, sheet.skuMap);
        queueItems = applySheetPackingFlags({ items: store.getActivePrintQueueItems({ shop: auth.shop, queueKey: 'sls' }), skuMap: sheet.skuMap })
          .filter((item) => isPreformQueueItemEligible(item) && item.stageKey === 'needs_printed' && !reservations[item.id] && (!requestedIds || requestedIds.has(Number(item.id))));
        if (!queueItems.length) throw projectError('There are no unallocated queued jobs to add to this build.', 400);
        const review = queueComponentReview(auth, operation, project, queueItems, sheet);
        const sourceItems = queueItems;
        queueItems = applyPreformComponentSelection({ items: queueItems, review, selection: req.body?.componentSelection });
        store.savePreformComponentChoices?.({ shop: auth.shop, items: sourceItems, review,
          selection: req.body?.componentSelection, userId: auth.userId });
        if (!queueItems.length) throw projectError('No printable parts were selected. Select the sub-parts you need before continuing.', 400);
      } else if (!['release', 'rebuild', 'repack'].includes(operation)) throw projectError('Unknown build operation.', 400);
      if (operation === 'release' && getPreformReviewStatus(project).issues.some(issue => issue.code === 'PACKING_INVALID')) {
        attemptedProject = project;
        attemptedOperation = operation;
        const error = projectError('Packing validation failed. Download this file for investigation only, then repack successfully before releasing it.');
        error.code = 'PREFORM_PACKING_INVALID';
        throw error;
      }
      const skus = new Set([
        ...parts.map((part) => part.sku),
        ...service.getPrintQueueOrientationKeys(['repack', 'rebuild'].includes(operation) ? project.manifest.sourceQueueItems : queueItems),
        ...service.getPrintQueueOrientationKeys(pendingOrientationItems),
        ...(['repack', 'rebuild'].includes(operation) ? (project.manifest.missingFiles || []).filter((part) => part.purpose === 'overstock').map((part) => part.sku) : []),
      ]);
      settings.partOrientations = store.getPrintPartOrientationsForSkus({ shop: auth.shop, skus: [...skus] });
      if (PLANNING_OPERATIONS.has(operation)) {
        settings.planning = getPreformPlanningContext({ store, shop: auth.shop, operation, projectId: project.id,
          items: getPreformProjectPlanningItems(project, queueItems), input: projectActionInput(req.body, project.revision),
          taskId: req.preformTaskId });
      }
      await checkPreformOperationFiles({ store, service, auth, operation, project, items: queueItems,
        parts: parts.filter(part => operation === 'overstock').map(part => ({ ...part, sourceType: 'catalog', purpose: 'overstock' })),
        settings, input: projectActionInput(req.body, project.revision), acknowledgment: req.body?.preflight,
        acceptedPreflight: req.preformTaskId && req.preformTaskAuth ? req.body?.acceptedFilePreflight : undefined });
      if (req.body?.async === true && !['return_to_queue', 'approve'].includes(operation)) {
        if (!['repack', 'rebuild', 'overstock', 'fill_queue', 'remove_overstock', 'release'].includes(operation)) throw projectError('Unknown build operation.', 400);
        const input = projectActionInput(req.body, project.revision);
        input.acceptedFilePreflight = settings.filePreflight;
        if (PLANNING_OPERATIONS.has(operation)) input.planning = settings.planning;
        return await taskRunner.respond({ res, auth, operation, projectId: project.id, input, handler: actOnPreformProject });
      }
      attemptedProject = project;
      attemptedOperation = operation;
      const result = await service.updateSavedPreformProject({ shop: auth.shop, project, sceneKey: String(req.body.sceneKey || ''), operation, parts, queueItems, settings,
        onProgress: req.preformTaskProgress });
      const updated = store.savePreformProjectRecord({ shop: auth.shop, id: project.id, manifest: result.manifest,
        expectedRevision: project.revision, createdBy: String(auth.userId || '') });
      service.completePreformWorkerRequest?.(result);
      return res.json({ success: true, project: serializePreformProject(updated),
        reviewStatus: getPreformReviewStatus(updated), repackedBuildCount: result.repackedBuildCount || 0, addedCount: result.addedCount || 0,
        notFitCount: result.notFitCount || 0, createdBuildCount: result.createdBuildCount || 0,
        cageFillLimitReached: result.cageFillLimitReached === true,
        layoutRepacked: result.layoutRepacked === true,
        acceptedParts: result.acceptedParts || [], notFitParts: result.notFitParts || [],
        unavailableParts: result.unavailableParts || [], recoveredParts: result.recoveredParts || [] });
    } catch (err) {
      let project;
      if (attemptedProject && err.status !== 400) {
        const preflightOnly = ['PRINT_ORIENTATION_REQUIRED', 'PREFORM_FILES_CONFIRMATION_REQUIRED',
          'PREFORM_COMPONENT_WORKER_UPDATE_REQUIRED'].includes(err.code);
        try {
          if (!preflightOnly) project = store.recordPreformProjectFailure?.({ shop: auth.shop, id: attemptedProject.id,
            expectedRevision: attemptedProject.revision, operation: attemptedOperation, error: err });
        } catch (_) { /* Preserve the original operation error if its receipt cannot be stored. */ }
        project ||= store.getPreformProject({ shop: auth.shop, id: attemptedProject.id });
      }
      return fail(res, err, auth, req.body?.operation === 'overstock' ? req.params.id : null,
        req.body?.revision, project, recovery, req.preformTaskId);
    }
    finally { if (lock) updating.delete(lock); }
  });
  return router;
}

module.exports = { createPreformProjectRouter, serializePreformProject, savePreparedPreformProject, prepareAndSavePreformProject };
