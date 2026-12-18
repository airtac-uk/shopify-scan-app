const { projectError } = require('./preformProjects');
const { normalizePreformFileCheck } = require('./preformFilePreflight');

const FILE_CHECK_OPERATIONS = new Set(['prepare', 'repack', 'rebuild', 'fill_queue', 'overstock']);

function setPreformSheetFileRequirements(settings, skuMap) {
  if (skuMap instanceof Map) settings.partFileRequirements = Object.fromEntries([...skuMap]
    .map(([sku, row]) => [String(sku || '').trim().toUpperCase(), row?.hideOwnPickRow !== true]));
  return settings;
}

function projectPreflightParts(project, service, settings = {}) {
  if (!project) return [];
  const manifest = project.manifest;
  const saved = (manifest.preformBuilds || []).flatMap(build => build.jobs?.length
    ? build.jobs.map(job => ({ ...job, quantity: 1, _preflightSaved: true }))
    : (build.parts || []).map(part => ({ ...part, _preflightSaved: true })));
  return [...saved, ...service.getPendingPreformProjectParts(manifest, settings)].map(part => ({ ...part,
    sourceType: part.sourceType || (part.customFileUrl ? 'custom' : 'catalog') }));
}

async function checkPreformOperationFiles({ store, service, auth, operation, project, items = [], parts = [],
  settings = {}, input = {}, acknowledgment, acceptedPreflight, enforce = true }) {
  if (!FILE_CHECK_OPERATIONS.has(operation)) return null;
  const requestedParts = [...projectPreflightParts(project, service, settings), ...parts];
  const keys = service.getPrintQueueOrientationKeys([...items, ...requestedParts]);
  settings.partOrientations = store.getPrintPartOrientationsForSkus({ shop: auth.shop, skus: keys });
  // The exact action, queue quantities and saved project revision are part of
  // the receipt; permission to skip one missing file cannot leak to another job.
  const scope = { shop: auth.shop, operation, projectId: project?.id || null, revision: project?.revision || null,
    sceneKey: input.sceneKey || '', sku: input.sku || '', queueItemIds: input.queueItemIds || null,
    requestedParts: parts.map(part => ({ sku: part.sku, quantity: part.quantity, fillRemaining: part.fillRemaining === true })),
    queueItems: items,
    settings: { driveFolderIds: settings.driveFolderIds, stlExtensions: settings.stlExtensions,
      partOrientations: settings.partOrientations, partFileRequirements: settings.partFileRequirements } };
  const checked = await service.getPreformBuildPreflight({ items, parts: requestedParts, settings, scope });
  let check = normalizePreformFileCheck(checked);
  // A worker may resolve metadata but fail to download the bytes. Keep that
  // exact failure visible on the next check until the file snapshot changes.
  const previousTask = store.getCurrentPreformTask?.({ shop: auth.shop });
  const previous = previousTask?.status === 'failed' && previousTask.error?.code === 'PREFORM_FILES_CONFIRMATION_REQUIRED'
    ? normalizePreformFileCheck(previousTask.error.preflight) : null;
  if (previous?.fingerprint === check.fingerprint) {
    const failures = new Map(previous.missingFiles.map(part => [part.key, part]));
    check = normalizePreformFileCheck({ ...check, entries: check.entries.map(entry => failures.has(entry.key)
      ? { ...entry, status: 'missing', reason: failures.get(entry.key).reason } : entry) });
  }
  // A task keeps the server-validated download-failure receipt accepted at
  // submission, even though it is now the current running task itself.
  if (acceptedPreflight?.fingerprint === check.fingerprint && Array.isArray(acceptedPreflight.allowedMissingKeys)) {
    const skipped = new Set(acceptedPreflight.allowedMissingKeys);
    check = normalizePreformFileCheck({ ...check, entries: check.entries.map(entry => skipped.has(entry.key)
      ? { ...entry, status: 'missing', reason: entry.reason || 'Unavailable file explicitly excluded when this task was submitted.' } : entry) });
  }
  const requirements = check.orientationRequired;
  if (requirements.length) {
    store.flagPrintOrientationRequests({ shop: auth.shop, requirements,
      ...(project ? { projectId: project.id, projectRevision: project.revision } : {}), requestedBy: auth.userId });
    if (enforce) {
      const error = projectError('Save the required model orientations before packing. No PreForm work has started.', 409);
      Object.assign(error, { code: 'PRINT_ORIENTATION_REQUIRED', orientationRequired: requirements, preflight: check });
      throw error;
    }
  }
  const permitted = acknowledgment?.allowMissing === true && acknowledgment.fingerprint === check.fingerprint
    && Array.isArray(acknowledgment.missingKeys) ? new Set(acknowledgment.missingKeys) : new Set();
  if (enforce && (acknowledgment?.fingerprint && acknowledgment.fingerprint !== check.fingerprint
    || check.missingFiles.some(part => !permitted.has(part.key)))) {
    const error = projectError('Some model files are unavailable or the file check changed. Decide whether to continue before packing.', 409);
    Object.assign(error, { code: 'PREFORM_FILES_CONFIRMATION_REQUIRED', preflight: check });
    throw error;
  }
  settings.filePreflight = { fingerprint: check.fingerprint, scope, entries: checked.entries,
    allowedMissingKeys: check.missingFiles.filter(part => permitted.has(part.key)).map(part => part.key) };
  return check;
}

module.exports = { FILE_CHECK_OPERATIONS, projectPreflightParts, checkPreformOperationFiles, setPreformSheetFileRequirements };
