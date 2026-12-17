const crypto = require('node:crypto');
const { canReworkSheetRow } = require('./printQueueService');
const { availableFeeds, suggestSlots } = require('./fdmFilamentRouting');
const { FDM_FILAMENT_USAGE_VERSION } = require('./fdmSlicer');

const MODELS = new Set(['H2S', 'H2D', 'X1C']);
const TELEMETRY_STATES = new Set(['idle', 'printing', 'paused', 'finished', 'failed', 'offline']);
const TERMINAL_RUNS = new Set(['finished', 'failed', 'cleared']);
const encode = value => JSON.stringify(value);
const decode = value => value == null ? null : JSON.parse(value);
const upper = value => String(value || '').trim().toUpperCase();
const text = (value, limit = 200) => String(value || '').trim().slice(0, limit);
const safeErrorText = value => text(value, 1000)
  .replace(/fdmb_[A-Za-z0-9_-]{43}/g, '[redacted]')
  .replace(/(bblp:)[^@\s]+@/gi, '$1[redacted]@')
  .replace(/((?:password|access[_ ]?code|access[_ ]?token|authorization|secret)\s*[:=]\s*)[^\s,;]+/gi, '$1[redacted]').slice(0, 500);
const positive = value => typeof value === 'number' && Number.isFinite(value) && value > 0;
const whole = value => Number.isSafeInteger(value) && value >= 0;
const error = (message, code = 'FDM_DISPATCH_CONFLICT', status = 409) => Object.assign(new Error(message), { code, status });
function required(value, label) {
  const result = text(value);
  if (!result || !/^[A-Za-z0-9][A-Za-z0-9._:@-]{0,199}$/.test(result)) throw error(`A valid ${label} is required.`, 'FDM_INVALID', 400);
  return result;
}
function preparedFileReference(value, recipe, hasGcode) {
  if (value === undefined) return undefined;
  const invalid = () => error('The inspected prepared file must match this recipe and use a permanent Google Drive file link.', 'FDM_INSPECTION_INVALID', 422);
  if (hasGcode !== true || !value || typeof value !== 'object' || Array.isArray(value)) throw invalid();
  let source;
  try { source = new URL(value.sourceFileUrl); } catch (_) { throw invalid(); }
  const fileId = source.pathname.match(/^\/file\/d\/([A-Za-z0-9_-]+)(?:\/|$)/)?.[1] || source.searchParams.get('id');
  if (source.protocol !== 'https:' || source.username || source.password || source.port
    || !['drive.google.com', 'docs.google.com'].includes(source.hostname) || !/^[A-Za-z0-9_-]{10,200}$/.test(fileId || '')
    || [...source.searchParams.keys()].some(key => /^(?:access_token|refresh_token|token|api_?key|password|secret|authorization|x-amz-signature|x-goog-signature)$/i.test(key))) throw invalid();
  if (typeof value.sourceFileName !== 'string' || value.sourceFileName.length > 255
    || /[\\/\x00-\x1f]/.test(value.sourceFileName) || !/\.gcode\.3mf$/i.test(value.sourceFileName.trim())
    || !whole(value.quantityPerPlate) || value.quantityPerPlate !== recipe.quantityPerPlate
    || !whole(value.plateIndex) || value.plateIndex !== recipe.plateIndex) throw invalid();
  return { sourceFileUrl: source.href, sourceFileName: value.sourceFileName.trim(),
    quantityPerPlate: value.quantityPerPlate, plateIndex: value.plateIndex };
}
function model(value) {
  const result = upper(value);
  if (!MODELS.has(result)) throw error('Choose an H2S, H2D or X1C printer model.', 'FDM_INVALID', 400);
  return result;
}
function nozzle(value) {
  const result = Number(value);
  if (!positive(result) || result < .1 || result > 2) throw error('Enter the configured nozzle size in millimetres.', 'FDM_INVALID', 400);
  return result;
}
function material(value) {
  const raw = upper(value), result = /^PLA[\s_-]+BASIC$/.test(raw) ? 'PLA' : raw;
  if (!result || result.length > 80) throw error('Enter the configured material.', 'FDM_INVALID', 400);
  return result;
}
function colourHex(value) {
  const result = String(value || '').trim().replace(/^#/, '').toUpperCase();
  if (!/^[0-9A-F]{6}(?:FF)?$/.test(result)) throw error('Choose a verified filament colour.', 'FDM_INVALID', 400);
  const rgb = result.slice(0, 6);
  return `#${rgb === '161616' ? '000000' : rgb}`;
}
function colourLabel(value) {
  const result = String(value || '').trim();
  if (!result || result.length > 80 || /[\x00-\x1f\x7f]/.test(result)) throw error('Choose the filament colour explicitly.', 'FDM_INVALID', 400);
  return result;
}
function recipeMappings(value) {
  const output = {};
  if (value.filamentSlots != null) {
    if (!Array.isArray(value.filamentSlots) || value.filamentSlots.length > 16
      || value.filamentSlots.some(slot => !whole(slot?.amsId) || !whole(slot?.slotId) || slot.amsId > 255 || slot.slotId > 255)) {
      throw error('Filament slots need non-negative AMS and slot IDs.', 'FDM_INVALID', 400);
    }
    output.filamentSlots = value.filamentSlots.map(({ amsId, slotId }) => ({ amsId, slotId }));
  }
  if (value.extruderMapping != null) {
    if (!Array.isArray(value.extruderMapping) || value.extruderMapping.length > 16
      || value.extruderMapping.some(entry => !whole(entry) || entry > 255)) {
      throw error('Extruder mappings need non-negative extruder IDs.', 'FDM_INVALID', 400);
    }
    output.extruderMapping = [...value.extruderMapping];
  }
  return output;
}

function createFdmDispatchStore(db, { now = () => new Date(), createId = crypto.randomUUID,
  telemetryMaxAgeMs = 90000, commandMaxAgeMs = 120000, getPrintRequestSources = null,
  getLookaheadQueueAllowance = null, getLookaheadQueueAllowances = null } = {}) {
  db.exec(`CREATE TABLE IF NOT EXISTS fdm_printers (
    shop TEXT NOT NULL, id TEXT NOT NULL, name TEXT NOT NULL, model TEXT NOT NULL,
    nozzleMm REAL NOT NULL, material TEXT NOT NULL, bridgeId TEXT NOT NULL, enabled INTEGER NOT NULL,
    statusJson TEXT NOT NULL, cycleId TEXT NOT NULL, createdAt TEXT NOT NULL, updatedAt TEXT NOT NULL,
    PRIMARY KEY (shop,id)
  );
  CREATE TABLE IF NOT EXISTS fdm_recipes (
    shop TEXT NOT NULL, id TEXT NOT NULL, revision INTEGER NOT NULL,
    recipeJson TEXT NOT NULL, createdAt TEXT NOT NULL, updatedAt TEXT NOT NULL, PRIMARY KEY(shop,id)
  );
  CREATE TABLE IF NOT EXISTS fdm_runs (
    shop TEXT NOT NULL, id TEXT NOT NULL, printerId TEXT NOT NULL, recipeId TEXT NOT NULL,
    recipeJson TEXT NOT NULL, state TEXT NOT NULL, jobKey TEXT NOT NULL, clearanceJobKey TEXT,
    createdBy TEXT, createdAt TEXT NOT NULL, startedAt TEXT, finishedAt TEXT, clearedAt TEXT,
    goodQuantity INTEGER, surplusQuantity INTEGER NOT NULL DEFAULT 0, surplusQueueItemId INTEGER, error TEXT,
    reconciledAt TEXT, reconciledBy TEXT, reconciliationResolution TEXT, reconciledGoodQuantity INTEGER,
    PRIMARY KEY(shop,id)
  );
  CREATE UNIQUE INDEX IF NOT EXISTS fdm_one_active_printer ON fdm_runs(shop,printerId) WHERE state != 'cleared';
  CREATE TABLE IF NOT EXISTS fdm_run_allocations (
    shop TEXT NOT NULL, runId TEXT NOT NULL, queueItemId INTEGER NOT NULL, componentKey TEXT NOT NULL,
    sku TEXT NOT NULL, quantity INTEGER NOT NULL, goodQuantity INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY(shop,runId,queueItemId,componentKey)
  );
  CREATE TABLE IF NOT EXISTS fdm_commands (
    shop TEXT NOT NULL, id TEXT NOT NULL, runId TEXT NOT NULL, printerId TEXT NOT NULL,
    bridgeId TEXT NOT NULL, status TEXT NOT NULL, workerId TEXT, createdAt TEXT NOT NULL,
    claimedAt TEXT, updatedAt TEXT NOT NULL, error TEXT, PRIMARY KEY(shop,id), UNIQUE(shop,runId)
  );
  CREATE TABLE IF NOT EXISTS fdm_clearance_requests (
    shop TEXT NOT NULL, id TEXT NOT NULL, printerId TEXT NOT NULL, cycleId TEXT NOT NULL,
    idempotencyKey TEXT NOT NULL, resultJson TEXT NOT NULL, createdAt TEXT NOT NULL,
    PRIMARY KEY(shop,id), UNIQUE(shop,idempotencyKey), UNIQUE(shop,printerId,cycleId)
  );
  CREATE TABLE IF NOT EXISTS fdm_bridges (
    shop TEXT NOT NULL,id TEXT NOT NULL,name TEXT NOT NULL,tokenHash TEXT NOT NULL UNIQUE,
    createdAt TEXT NOT NULL,lastSeenAt TEXT,revokedAt TEXT,PRIMARY KEY(shop,id)
  );
  CREATE TABLE IF NOT EXISTS fdm_manual_rework_completions (
    shop TEXT NOT NULL,queueItemId INTEGER NOT NULL,componentKey TEXT NOT NULL,sku TEXT NOT NULL,
    quantity INTEGER NOT NULL CHECK(quantity > 0),completedBy TEXT NOT NULL,completedAt TEXT NOT NULL,
    PRIMARY KEY(shop,queueItemId,componentKey)
  );
  CREATE TABLE IF NOT EXISTS fdm_next_job_reviews (
    shop TEXT NOT NULL,id TEXT NOT NULL,printerId TEXT NOT NULL,cycleId TEXT NOT NULL,
    reviewJson TEXT NOT NULL,createdAt TEXT NOT NULL,consumedAt TEXT,runId TEXT,
    PRIMARY KEY(shop,id)
  );
  CREATE TABLE IF NOT EXISTS fdm_recipe_inspections (
    shop TEXT NOT NULL,recipeId TEXT NOT NULL,id TEXT NOT NULL,recipeRevision INTEGER NOT NULL,
    sourceFileUrl TEXT NOT NULL,plateIndex INTEGER NOT NULL,inspectionJson TEXT NOT NULL,createdAt TEXT NOT NULL,
    PRIMARY KEY(shop,recipeId)
  );
  CREATE INDEX IF NOT EXISTS fdm_allocations_card ON fdm_run_allocations(shop,queueItemId);
  CREATE INDEX IF NOT EXISTS fdm_commands_bridge ON fdm_commands(shop,bridgeId,status,createdAt);`);
  if (!db.prepare('PRAGMA table_info(fdm_runs)').all().some(column => column.name === 'clearanceJobKey')) {
    db.exec('ALTER TABLE fdm_runs ADD COLUMN clearanceJobKey TEXT');
  }
  for (const [name, type] of Object.entries({ reconciledAt: 'TEXT', reconciledBy: 'TEXT',
    reconciliationResolution: 'TEXT', reconciledGoodQuantity: 'INTEGER', uploadedFileName: 'TEXT', uploadedAt: 'TEXT',
    failedAt: 'TEXT', failedBy: 'TEXT', failureReason: 'TEXT', failureAction: 'TEXT', retryOfRunId: 'TEXT',
    confirmationStartedAt: 'TEXT', confirmationDeadlineAt: 'TEXT' })) {
    if (!db.prepare('PRAGMA table_info(fdm_runs)').all().some(column => column.name === name)) {
      db.exec(`ALTER TABLE fdm_runs ADD COLUMN ${name} ${type}`);
    }
  }
  db.exec(`CREATE TABLE IF NOT EXISTS fdm_start_requests (
    shop TEXT NOT NULL, idempotencyKey TEXT NOT NULL, printerId TEXT NOT NULL,
    runId TEXT NOT NULL, cycleId TEXT NOT NULL, resultJson TEXT NOT NULL, createdAt TEXT NOT NULL,
    PRIMARY KEY(shop,idempotencyKey), UNIQUE(shop,runId)
  )`);
  db.exec(`CREATE TABLE IF NOT EXISTS fdm_failure_requests (
    shop TEXT NOT NULL, idempotencyKey TEXT NOT NULL, printerId TEXT NOT NULL,
    runId TEXT NOT NULL, cycleId TEXT NOT NULL, requestJson TEXT NOT NULL, resultJson TEXT NOT NULL, createdAt TEXT NOT NULL,
    PRIMARY KEY(shop,idempotencyKey), UNIQUE(shop,runId)
  )`);
  const time = () => new Date(now()).toISOString();
  const clock = () => new Date(now()).getTime();
  const normalizeShop = shop => required(shop, 'shop');
  const printerRow = (shop, id) => db.prepare('SELECT * FROM fdm_printers WHERE shop = ? AND id = ?').get(shop, id);
  const runRow = (shop, id) => db.prepare('SELECT * FROM fdm_runs WHERE shop = ? AND id = ?').get(shop, id);
  const activeRun = (shop, printerId) => db.prepare("SELECT * FROM fdm_runs WHERE shop = ? AND printerId = ? AND state != 'cleared'").get(shop, printerId);
  const bridgeRow = (shop, id) => db.prepare('SELECT * FROM fdm_bridges WHERE shop=? AND id=?').get(shop, id);
  const publicBridge = row => row ? { id: row.id, name: row.name, createdAt: row.createdAt,
    lastSeenAt: row.lastSeenAt, revokedAt: row.revokedAt } : null;
  const allocations = (shop, runId) => db.prepare('SELECT queueItemId,componentKey,sku,quantity,goodQuantity FROM fdm_run_allocations WHERE shop = ? AND runId = ? ORDER BY rowid').all(shop, runId);
  const readRun = row => row ? { id: row.id, printerId: row.printerId, recipeId: row.recipeId,
    recipe: decode(row.recipeJson), state: row.state, jobKey: row.jobKey, createdBy: row.createdBy,
    dispatchMode: decode(row.recipeJson)?.dispatchMode || 'lan_start', uploadedFileName: row.uploadedFileName || null, fileName: row.uploadedFileName || null,
    uploadedAt: row.uploadedAt || null,
    createdAt: row.createdAt, startedAt: row.startedAt, finishedAt: row.finishedAt, clearedAt: row.clearedAt,
    confirmationStartedAt: row.confirmationStartedAt || null, confirmationDeadlineAt: row.confirmationDeadlineAt || null,
    goodQuantity: row.goodQuantity, surplusQuantity: row.surplusQuantity,
    surplusQueueItemId: row.surplusQueueItemId, error: row.error,
    failedAt: row.failedAt || null, failedBy: row.failedBy || null, failureReason: row.failureReason || null,
    failureAction: row.failureAction || null, retryOfRunId: row.retryOfRunId || null,
    reconciliation: row.reconciledAt ? { at: row.reconciledAt, by: row.reconciledBy,
      resolution: row.reconciliationResolution, goodQuantity: row.reconciledGoodQuantity } : null,
    allocations: allocations(row.shop, row.id) } : null;
  const readCommand = row => row ? { id: row.id, runId: row.runId, printerId: row.printerId,
    bridgeId: row.bridgeId, status: row.status, workerId: row.workerId,
    createdAt: row.createdAt, claimedAt: row.claimedAt, updatedAt: row.updatedAt, error: row.error,
    jobKey: runRow(row.shop, row.runId)?.jobKey, clearanceJobKey: runRow(row.shop, row.runId)?.clearanceJobKey,
    recipe: decode(runRow(row.shop, row.runId)?.recipeJson),
    dispatchMode: decode(runRow(row.shop, row.runId)?.recipeJson)?.dispatchMode || 'lan_start',
    fileName: runRow(row.shop, row.runId)?.uploadedFileName || null,
    startUploaded: decode(runRow(row.shop, row.runId)?.recipeJson)?.startUploaded === true } : null;
  function fresh(status) {
    const age = clock() - Date.parse(status?.observedAt);
    return Number.isFinite(age) && age >= -5000 && age <= telemetryMaxAgeMs && status.state !== 'offline';
  }
  function awaitingStartIdentity(run, status) {
    if (run.state !== 'sent' || !Number.isFinite(Date.parse(run.confirmationDeadlineAt))
      || clock() >= Date.parse(run.confirmationDeadlineAt)) return false;
    // PREPARE can arrive before Bambu reports the new subtask UUID. A stale
    // previous ID or an archive's generic inner path is not a different job.
    // An actual different job name/UUID must still stop this request at once.
    return !status.jobKey || status.jobKey === run.clearanceJobKey
      || /(?:^|[\\/])(?:Metadata[\\/])?plate_\d+\.gcode$/i.test(status.jobKey);
  }
  function controllerBlock(status) {
    if (status?.controllerAvailable !== false) return null;
    return status.controllerOwner ? `${status.controllerOwner} currently controls this printer. Finish its work there before using this queue.`
      : 'Shared printer control is unavailable. Wait for the workshop controller to make it available.';
  }
  function printerBlock(row) {
    const status = decode(row.statusJson), run = activeRun(row.shop, row.id);
    if (!row.enabled) return 'Printer is disabled.';
    if (bridgeRow(row.shop, row.bridgeId)?.revokedAt) return 'The local bridge connection was revoked.';
    if (!fresh(status)) return 'Waiting for fresh printer status.';
    const controllerError = controllerBlock(status);
    if (controllerError) return controllerError;
    if (status.dispatchEnabled === false) return 'The local bridge is in status-only mode. Enable printing locally after setup.';
    if (!positive(status.nozzleMm) || !status.material) return 'Waiting for verified nozzle and loaded filament information.';
    if (Math.abs(Number(status.nozzleMm) - Number(row.nozzleMm)) > 1e-6 || status.material !== row.material) return 'The loaded filament or nozzle does not match this printer configuration.';
    if (!['idle', 'finished', 'failed'].includes(status.state)) return 'Printer is busy.';
    if (run && !['finished', 'failed'].includes(run.state)) return run.state === 'unknown'
      ? 'The previous start is uncertain. Reconcile it before starting another print.' : 'A print request is already active.';
    return null;
  }
  function uploadBlock(row) {
    const status = decode(row.statusJson), run = activeRun(row.shop, row.id);
    if (!row.enabled) return 'Printer is disabled.';
    if (bridgeRow(row.shop, row.bridgeId)?.revokedAt) return 'The local bridge connection was revoked.';
    if (!fresh(status)) return 'Waiting for fresh printer status.';
    const controllerError = controllerBlock(status); if (controllerError) return controllerError;
    if (status.uploadEnabled !== true) return 'File transfer is disabled on the workshop bridge.';
    if (!['idle', 'finished', 'failed'].includes(status.state)) return 'Printer is busy.';
    if (run && !['finished', 'failed'].includes(run.state)) return run.state === 'awaiting_start'
      ? 'The file is on this printer. Choose the filament and start it on the printer screen.'
      : run.state === 'unknown' ? 'The previous file handoff is uncertain. Check the printer before continuing.' : 'A file handoff is already active.';
    return null;
  }
  function failureBlock(row) {
    const run = activeRun(row.shop, row.id), status = decode(row.statusJson);
    if (!run) return 'There is no current printer job to mark as failed.';
    if (['queued', 'claimed', 'preparing', 'sent'].includes(run.state)) return 'Wait for the current file preparation or start request to finish before recording its outcome.';
    if (!['running', 'paused', 'finished', 'failed', 'unknown', 'awaiting_start'].includes(run.state)) return 'This printer job cannot be recovered.';
    if (!fresh(status)) return 'Wait for fresh printer status before recording the failed print.';
    const controllerError = controllerBlock(status); if (controllerError) return controllerError;
    if (['printing', 'paused'].includes(status.state)) return 'Stop the print on the printer, then clear its bed before recording the failure.';
    if (!(status.state === 'idle' || ['finished', 'failed'].includes(status.state) && status.jobKey === run.jobKey
      || failureBeforeStart(row, run, status))) {
      return 'The stopped job on this printer does not match this run. Check the printer before recording its outcome.';
    }
    return null;
  }
  function failureBeforeStart(printer, run = activeRun(printer.shop, printer.id), status = decode(printer.statusJson)) {
    if (!run || run.state !== 'failed' || run.startedAt || run.uploadedAt || run.uploadedFileName
      || run.confirmationStartedAt || run.confirmationDeadlineAt || !run.clearanceJobKey
      || !fresh(status) || controllerBlock(status) || !['finished', 'failed'].includes(status.state)
      || status.jobKey !== run.clearanceJobKey) return false;
    // A failed result from the worker means it never issued Start; an issued
    // but unconfirmed start is reported as unknown. Require its claimed
    // command as proof, and tie the stopped telemetry to the previously
    // cleared run rather than crediting that old physical plate again.
    const command = db.prepare(`SELECT 1 FROM fdm_commands WHERE shop=? AND runId=? AND printerId=? AND bridgeId=?
      AND status='failed' AND claimedAt IS NOT NULL AND workerId IS NOT NULL AND workerId != ''`).get(printer.shop, run.id, printer.id, printer.bridgeId);
    if (!command) return false;
    const previous = db.prepare(`SELECT clearedAt FROM fdm_runs WHERE shop=? AND printerId=? AND jobKey=?
      AND state='cleared' AND clearedAt IS NOT NULL AND clearedAt<=? LIMIT 1`)
      .get(printer.shop, printer.id, run.clearanceJobKey, run.createdAt);
    const clearedAt = Date.parse(previous?.clearedAt), createdAt = Date.parse(run.createdAt);
    return Number.isFinite(clearedAt) && Number.isFinite(createdAt) && clearedAt <= createdAt;
  }
  function readPrinter(row) {
    if (!row) return null;
    const blockReason = printerBlock(row), run = activeRun(row.shop, row.id);
    return { id: row.id, name: row.name, model: row.model, nozzleMm: row.nozzleMm,
      material: row.material, bridgeId: row.bridgeId, enabled: Boolean(row.enabled),
      status: decode(row.statusJson), cycleId: row.cycleId, expectedCycle: row.cycleId,
      activeRun: readRun(run), ...(failureBeforeStart(row, run) ? { failureBeforeStart: true } : {}), canClearAndNext: !blockReason,
      canSendNext: !uploadBlock(row), sendBlockReason: uploadBlock(row),
      canReportFailure: !failureBlock(row), failureBlockReason: failureBlock(row),
      blockReason, createdAt: row.createdAt, updatedAt: row.updatedAt };
  }
  function cardTargets(row) {
    const root = { queueItemId: row.id, componentKey: 'root', sku: upper(row.sku), quantity: Number(row.quantity),
      isRework: Boolean(row.isRework), sourceType: row.sourceType, title: row.title, createdAt: row.createdAt,
      customFileUrl: row.customFileUrl || '', customFileName: row.customFileName || '' };
    const children = decode(row.childItemsJson || '[]');
    return [root, ...(Array.isArray(children) ? children : []).map((child, index) => ({ queueItemId: row.id,
      componentKey: `child:${index}:${upper(child.sku)}`, sku: upper(child.sku), quantity: Number(child.quantity),
      isRework: child.isRework === true, sourceType: 'catalog', title: child.title || child.sku,
      createdAt: row.createdAt }))].filter(target => whole(target.quantity) && target.quantity > 0);
  }
  function cardProgress(shop, row) {
    const totals = db.prepare(`SELECT a.componentKey, SUM(a.goodQuantity) AS good,
      SUM(CASE WHEN r.state != 'cleared' THEN a.quantity ELSE 0 END) AS reserved
      FROM fdm_run_allocations a JOIN fdm_runs r ON r.shop = a.shop AND r.id = a.runId
      WHERE a.shop = ? AND a.queueItemId = ? GROUP BY a.componentKey`).all(shop, row.id);
    const byKey = new Map(totals.map(entry => [entry.componentKey, entry]));
    const manual = db.prepare('SELECT componentKey,quantity,completedBy,completedAt FROM fdm_manual_rework_completions WHERE shop=? AND queueItemId=?')
      .all(shop, row.id);
    const manualByKey = new Map(manual.map(entry => [entry.componentKey, entry]));
    const stockGood = db.prepare("SELECT COALESCE(SUM(surplusQuantity),0) AS good FROM fdm_runs WHERE shop=? AND surplusQueueItemId=? AND state='cleared'")
      .get(shop, row.id).good;
    const components = cardTargets(row).map(target => {
      const total = byKey.get(target.componentKey), manualCompletion = manualByKey.get(target.componentKey);
      const manualGood = Number(manualCompletion?.quantity) || 0;
      const good = (Number(total?.good) || 0) + manualGood + (target.componentKey === 'root' ? stockGood : 0), reserved = Number(total?.reserved) || 0;
      return { ...target, required: target.quantity, good, reserved, manualGood,
        ...(manualCompletion ? { manualReworkCompletedBy: manualCompletion.completedBy, manualReworkCompletedAt: manualCompletion.completedAt } : {}),
        remaining: Math.max(0, target.quantity - good - reserved),
        outstanding: Math.max(0, target.quantity - good) };
    });
    const outstanding = components.filter(part => part.outstanding > 0);
    const good = components.reduce((sum, part) => sum + part.good, 0), reserved = components.reduce((sum, part) => sum + part.reserved, 0);
    return { queueItemId: row.id, id: row.id, sku: row.sku || '', title: row.title,
      quantity: row.quantity, sourceType: row.sourceType, stageKey: row.stageKey,
      customFileUrl: row.customFileUrl || '', customFileName: row.customFileName || '',
      components, good, reserved,
      manualReworkCompletionAllowed: !row.putAwayAt && ['needs_printed', 'in_build'].includes(row.stageKey)
        && good > 0 && reserved === 0 && outstanding.length > 0 && outstanding.every(part => part.isRework),
      remaining: components.reduce((sum, part) => sum + part.remaining, 0),
      complete: components.length > 0 && components.every(part => part.good >= part.required) };
  }
  const activeCards = shop => db.prepare(`SELECT * FROM print_queue_items WHERE shop = ? AND queueKey = 'fdm'
    AND removedAt IS NULL AND putAwayAt IS NULL AND stageKey IN ('needs_printed','in_build')
    ORDER BY createdAt,id`).all(shop);
  const readRecipes = shop => db.prepare('SELECT * FROM fdm_recipes WHERE shop = ? ORDER BY createdAt,id').all(shop)
    .map(row => {
      const recipe = { ...decode(row.recipeJson), revision: row.revision, createdAt: row.createdAt, updatedAt: row.updatedAt };
      const inspected = db.prepare('SELECT * FROM fdm_recipe_inspections WHERE shop=? AND recipeId=?').get(shop, row.id);
      if (inspected && inspected.recipeRevision === row.revision && inspected.sourceFileUrl === recipe.sourceFileUrl
        && inspected.plateIndex === recipe.plateIndex) {
        const inspection = decode(inspected.inspectionJson);
        // Old unknown palette usage must be read again before a future dispatch.
        // Existing runs retain their frozen recipe and physical spool mapping.
        const needsRefresh = inspection.filamentDefinitions?.some(entry => entry.used == null)
          && inspection.filamentUsageVersion !== FDM_FILAMENT_USAGE_VERSION;
        if (needsRefresh) recipe.inspectionNeedsRefresh = true;
        else recipe.inspection = { ...inspection, id: inspected.id, createdAt: inspected.createdAt };
      }
      return recipe;
    });
  function withPreparedSource(recipe) {
    const selected = preparedFileReference(recipe.inspection?.preparedFile, recipe, recipe.inspection?.hasGcode);
    return selected ? { ...recipe, ...selected, layoutMode: 'saved_plate',
      sourceSha256: recipe.inspection.sourceSha256, filamentDefinitions: recipe.inspection.filamentDefinitions } : recipe;
  }
  function recipeMatches(recipe, target) {
    if (!recipe.enabled || !recipe.processProfile || !recipe.filamentProfile || target.isRework || target.remaining <= 0) return false;
    return recipe.queueItemId != null ? Number(recipe.queueItemId) === target.queueItemId && target.componentKey === 'root'
      : target.sourceType !== 'custom' && Boolean(target.sku) && recipe.sku === target.sku;
  }
  function plateAllocationQuantity(recipe, target, variant = null) {
    const capacity = Math.min(target.remaining, variant ? variant.remaining : Infinity);
    if (!whole(capacity) || capacity < 1) return 0;
    const overstockAllowed = recipe.allowOverstock === true && recipe.queueItemId == null && target.sourceType !== 'custom';
    return recipe.quantityPerPlate <= capacity || overstockAllowed ? Math.min(recipe.quantityPerPlate, capacity) : 0;
  }
  function compatible(recipe, printer) {
    const observed = decode(printer.statusJson);
    if (observed.dispatchEnabled === false || controllerBlock(observed)) return false;
    return recipe.compatibleModels.includes(printer.model)
      && positive(observed.nozzleMm) && Math.abs(recipe.nozzleMm - observed.nozzleMm) < 1e-6
      && Boolean(observed.material) && recipe.material === observed.material
      && Boolean(recipe.processProfile && recipe.filamentProfile) && loadedColourMatches(recipe, observed);
  }
  function uploadCompatible(recipe, printer) {
    return recipe.compatibleModels.includes(printer.model) && recipe.nozzleMm === printer.nozzleMm
      && recipe.material === printer.material && Boolean(recipe.enabled && recipe.processProfile && recipe.filamentProfile);
  }
  function automaticStartBlock(printer, heldRun = null) {
    const status = decode(printer.statusJson);
    if (!heldRun) return status.dispatchEnabled !== true
      ? 'Automatic printing is disabled on the workshop Mac.' : printerBlock(printer);
    if (!printer.enabled || bridgeRow(printer.shop, printer.bridgeId)?.revokedAt) return 'This printer is disabled or its bridge connection was revoked.';
    if (!fresh(status)) return 'Waiting for fresh printer status.';
    const controllerError = controllerBlock(status); if (controllerError) return controllerError;
    if (status.dispatchEnabled !== true) return 'Automatic printing is disabled on the workshop Mac.';
    if (!['idle', 'finished', 'failed'].includes(status.state)) return 'Printer is busy.';
    if ((status.jobKey || null) !== heldRun.clearanceJobKey) return 'Another job has used this printer since the file was sent. Check the printer before continuing.';
    if (!positive(status.nozzleMm) || Math.abs(status.nozzleMm - printer.nozzleMm) > 1e-6
      || status.material !== printer.material) return 'The fitted nozzle or loaded material does not match this printer configuration.';
    return null;
  }
  function startFilamentOptions(recipe, variant, status) {
    const definitions = recipe.inspection?.filamentDefinitions || recipe.filamentDefinitions;
    if (!Array.isArray(definitions) || !definitions.length) return { recipeId: recipe.id,
      ...(variant ? { variantKey: variant.key } : {}), requiresInspection: true, requiresMapping: false, requiredFilaments: [] };
    const used = definitions.filter(definition => definition.used !== false);
    const required = used.length ? used : definitions;
    const usageKnown = definitions.every(definition => typeof definition.used === 'boolean');
    const single = required.length === 1 && required[0].used === true && usageKnown;
    const feeds = availableFeeds(status, clock()).filter(feed => feed.verified && feed.material === recipe.material);
    const requestedName = single ? variant?.variantTitle || recipe.colour || '' : '';
    const requestedHex = requestedName ? null : single ? recipe.colourHex || required[0].colourHex : null;
    const requested = single ? suggestSlots({ name: requestedName, colourHex: requestedHex }, feeds) : null;
    const requiredFilaments = required.map(definition => {
      const suggestions = (single ? requested : suggestSlots({ colourHex: definition.colourHex }, feeds)).suggestedSlots;
      const suggestion = suggestions.length === 1 ? suggestions[0] : null;
      const automatic = single && requested.requestedColourHex === '#000000' && suggestion
        && feeds.some(feed => feed.amsId === suggestion.amsId && feed.slotId === suggestion.slotId && feed.colourHex === '#000000');
      return { filamentIndex: definition.filamentIndex,
        fileLabel: `File filament ${definition.filamentIndex}`, material: definition.material, colourHex: definition.colourHex,
        label: single ? variant?.variantTitle || recipe.colour || (definition.colourHex === '#000000' ? 'Black' : definition.colourHex) || 'Print filament'
          : `File filament ${definition.filamentIndex}${definition.colourHex ? ` · ${definition.colourHex}` : ''}`,
        ...(suggestion ? { suggestedSlot: suggestion } : {}), ...(automatic ? { automaticSlot: suggestion } : {}), choices: feeds.map(feed => ({
          amsId: feed.amsId, slotId: feed.slotId, slotLabel: feed.slotLabel, name: feed.name,
          material: feed.material, colourHex: feed.colourHex })) };
    });
    return { recipeId: recipe.id, ...(variant ? { variantKey: variant.key } : {}),
      mode: single ? 'single_colour' : 'multi_colour', usageKnown, requiresInspection: false,
      ...(single ? { requestedColour: requested.requestedColour, requestedColourHex: requested.requestedColourHex } : {}),
      requiresMapping: !single || requiredFilaments.some(entry => !entry.automaticSlot), requiredFilaments,
      ...(feeds.length ? {} : { blockReason: 'Load PLA in the required AMS slots and wait for fresh filament information.' }) };
  }
  function withStartRouting(recipe, variant, status, routing, printerModel) {
    const definitions = recipe.inspection?.filamentDefinitions || recipe.filamentDefinitions;
    if (!definitions?.length || !recipe.inspection?.sourceSha256 && !recipe.sourceSha256) {
      throw Object.assign(error('Read this recipe’s source file before starting it.', 'FDM_INSPECTION_REQUIRED'), {
        recipeId: recipe.id, recipeRevision: recipe.revision,
      });
    }
    const options = startFilamentOptions(recipe, variant, status);
    const supplied = routing != null;
    if (supplied && (!Array.isArray(routing) || routing.length !== options.requiredFilaments.length
      || new Set(routing.map(entry => entry?.filamentIndex)).size !== routing.length)) {
      throw error('Choose one AMS slot for each required file filament.', 'FDM_MAPPING_REQUIRED', 400);
    }
    if (!supplied && options.requiresMapping) throw error('Choose the filament slots for this print.', 'FDM_MAPPING_REQUIRED', 400);
    const selected = new Map();
    for (const required of options.requiredFilaments) {
      const slot = supplied ? routing.find(entry => entry?.filamentIndex === required.filamentIndex) : required.automaticSlot;
      const feed = required.choices.find(entry => entry.amsId === slot?.amsId && entry.slotId === slot?.slotId);
      if (!feed) throw error('A selected filament slot is empty, stale or has changed. Refresh its reported filament information.', 'FDM_FILAMENT_CHANGED');
      selected.set(required.filamentIndex, { filamentIndex: required.filamentIndex, amsId: feed.amsId,
        slotId: feed.slotId, material: feed.material, colourHex: feed.colourHex });
    }
    const first = selected.values().next().value;
    const filamentRouting = definitions.map(definition => selected.get(definition.filamentIndex)
      || { ...first, filamentIndex: definition.filamentIndex });
    const result = { ...withPreparedSource(recipe), dispatchMode: 'lan_start', routingSource: supplied ? 'operator' : 'reported',
      mode: options.mode, sourceSha256: recipe.inspection?.sourceSha256 || recipe.sourceSha256,
      filamentDefinitions: definitions, filamentRouting,
      filamentSlots: filamentRouting.map(({ amsId, slotId }) => ({ amsId, slotId })),
      ...(options.mode === 'single_colour' ? { colour: options.requiredFilaments[0].label, colourHex: first.colourHex } : {}) };
    if (options.mode !== 'single_colour') delete result.colourHex;
    if (printerModel === 'H2D') {
      const extruders = recipe.extruderMapping || definitions.map(definition => definition.extruder);
      if (!Array.isArray(extruders) || extruders.length !== definitions.length || extruders.some(id => ![0, 1].includes(id))) {
        throw error('Save the H2D physical extruder mapping in this recipe.', 'FDM_MAPPING_REQUIRED', 400);
      }
      result.extruderMapping = extruders;
    }
    for (const field of ['inspection', 'reviewId', 'filamentSlotVerified', 'singleColourPlateConfirmed']) delete result[field];
    return result;
  }
  function loadedColourMatches(recipe, status) {
    if (recipe.mode === 'single_colour' || recipe.mode === 'multi_colour') {
      const feeds = availableFeeds(status, clock());
      return Array.isArray(recipe.filamentRouting) && recipe.filamentRouting.length > 0
        && recipe.filamentRouting.every(route => feeds.some(feed => feed.verified && feed.amsId === route.amsId
          && feed.slotId === route.slotId && feed.material === route.material && feed.colourHex === route.colourHex));
    }
    let expected;
    try { expected = colourHex(recipe.colourHex || '#000000'); } catch (_) { return false; }
    if (recipe.colour && !recipe.colourHex && !/^black$/i.test(recipe.colour)) return false;
    if (Array.isArray(recipe.filamentSlots) && recipe.filamentSlots.length) {
      const feeds = Array.isArray(status.filamentFeeds) ? status.filamentFeeds : [];
      if (feeds.length) return recipe.filamentSlots.every(slot => {
        const feed = feeds.find(entry => entry.amsId === slot.amsId && entry.slotId === slot.slotId);
        return feed?.material === recipe.material && feed.colourHex === expected;
      });
      if (recipe.reviewId || recipe.colourHex) return false;
    }
    if (status.colourHex) return status.colourHex === expected;
    // Older independently queued black jobs remain compatible with old status
    // reports. Reviewed jobs always require verified colour telemetry.
    return !recipe.reviewId && !recipe.colourHex && (!recipe.colour || /^black$/i.test(recipe.colour));
  }
  function dispatchTargets(shop) {
    const progress = activeCards(shop).map(row => cardProgress(shop, row));
    const lookaheadAllowances = getLookaheadQueueAllowances?.({ shop });
    const requestSources = getPrintRequestSources?.({ shop }) || {};
    function priority(part, allowance) {
      if (part.sourceType === 'custom') return { rank: 0, date: part.createdAt };
      const supplied = requestSources instanceof Map ? requestSources.get(part.queueItemId) : requestSources[part.queueItemId];
      const sources = (Array.isArray(supplied) ? supplied : []).filter(source => upper(source?.sku) === part.sku
        && (!source.componentKey || source.componentKey === part.componentKey)
        && whole(Number(source.quantity)) && Number(source.quantity) > 0);
      if (part.componentKey === 'root' && allowance?.requestOrderId && Number(allowance.remainingAllowed) > 0
        && ['awaiting', 'unpicked'].includes(allowance.demandType)) {
        const source = sources.find(entry => entry.orderId === allowance.requestOrderId && entry.active === true);
        return { rank: allowance.demandType === 'awaiting' ? 1 : 2,
          date: allowance.orderCreatedAt || source?.orderCreatedAt || source?.createdAt || part.createdAt };
      }
      // Existing order-linked requests retain their identity. Goods and printer
      // reservations on unrelated cards cannot erase or inherit their urgency.
      let committed = Math.max(0, part.good + part.reserved
        - sources.filter(source => source.active !== true).reduce((sum, source) => sum + Number(source.quantity), 0));
      const active = sources.filter(source => source.active === true && source.orderId
        && ['awaiting', 'unpicked'].includes(source.type)).sort((a, b) =>
        Number(a.type !== 'awaiting') - Number(b.type !== 'awaiting')
        || String(a.orderCreatedAt || a.createdAt || part.createdAt).localeCompare(String(b.orderCreatedAt || b.createdAt || part.createdAt))
        || String(a.orderId).localeCompare(String(b.orderId)));
      for (const source of active) {
        const covered = Math.min(committed, Number(source.quantity));
        committed -= covered;
        const requested = source.priorityQuantity == null ? Number(source.quantity) - covered : Number(source.priorityQuantity);
        if (whole(requested) && requested > 0) return { rank: source.type === 'awaiting' ? 1 : 2,
          date: source.orderCreatedAt || source.createdAt || part.createdAt };
      }
      return { rank: 3, date: part.createdAt };
    }
    const targets = progress.flatMap(card => {
      // A manual move to Printing claims this card outside the printer bridge.
      // Native runs already have reserved/credited ledger quantities instead.
      if (card.stageKey === 'in_build' && card.good === 0 && card.reserved === 0) return [];
      const allowance = lookaheadAllowances ? lookaheadAllowances[card.queueItemId]
        : getLookaheadQueueAllowance?.({ shop, id: card.queueItemId });
      return card.components.map(part => {
        const supplied = requestSources instanceof Map ? requestSources.get(part.queueItemId) : requestSources[part.queueItemId];
        const sources = (Array.isArray(supplied) ? supplied : []).filter(source => upper(source?.sku) === part.sku
          && (!source.componentKey || source.componentKey === part.componentKey));
        return { ...part, requestSources: sources,
        requiresReview: sources.some(source => source.active !== false && source.orderId),
        ...(allowance && part.componentKey === 'root'
          ? { remaining: Math.min(part.remaining, Math.max(0, Number(allowance.remainingAllowed) || 0)) } : {}),
        requestPriority: priority(part, allowance) };
      })
        .filter(part => !part.isRework && part.remaining > 0);
    });
    targets.sort((a, b) => a.requestPriority.rank - b.requestPriority.rank
      || String(a.requestPriority.date).localeCompare(String(b.requestPriority.date))
      || a.queueItemId - b.queueItemId || Number(a.componentKey !== 'root') - Number(b.componentKey !== 'root')
      || a.componentKey.localeCompare(b.componentKey));
    return targets;
  }
  function candidates(shop, printer) {
    const targets = dispatchTargets(shop).filter(target => !target.requiresReview);
    const recipes = readRecipes(shop).filter(recipe => compatible(recipe, printer));
    for (const first of targets) {
      for (const recipe of recipes.filter(entry => recipeMatches(entry, first))) {
        const matching = targets.filter(target => recipeMatches(recipe, target));
        const total = matching.reduce((sum, target) => sum + target.remaining, 0);
        if (total < recipe.quantityPerPlate && !recipe.allowOverstock) continue;
        let remaining = recipe.quantityPerPlate;
        const proposed = [];
        for (const target of matching) {
          const quantity = Math.min(remaining, target.remaining);
          if (quantity) proposed.push({ queueItemId: target.queueItemId, componentKey: target.componentKey,
            sku: target.sku, quantity });
          remaining -= quantity;
          if (!remaining) break;
        }
        return { recipe: withPreparedSource(recipe), allocations: proposed };
      }
    }
    return null;
  }
  function colourProgress(shop, target) {
    const totals = new Map();
    for (const row of db.prepare(`SELECT r.recipeJson,r.state,a.quantity,a.goodQuantity FROM fdm_run_allocations a
      JOIN fdm_runs r ON r.shop=a.shop AND r.id=a.runId WHERE a.shop=? AND a.queueItemId=? AND a.componentKey=?`)
      .all(shop, target.queueItemId, target.componentKey)) {
      const recipe = decode(row.recipeJson);
      if (!recipe?.colourHex) continue;
      const hex = colourHex(recipe.colourHex), entry = totals.get(hex) || { colour: recipe.colour || hex, colourHex: hex, good: 0, reserved: 0 };
      entry.good += row.goodQuantity;
      if (row.state !== 'cleared') entry.reserved += row.quantity;
      totals.set(hex, entry);
    }
    return [...totals.values()];
  }
  function matchingSources(sources, queueItemId, componentKey, sku) {
    const supplied = sources instanceof Map ? sources.get(queueItemId) : sources[queueItemId];
    return (Array.isArray(supplied) ? supplied : []).filter(source => upper(source?.sku) === sku
      && (!source.componentKey || source.componentKey === componentKey));
  }
  function sourceSignature(sources) {
    const values = sources.map(source => ({ orderId: source.orderId || '', sku: upper(source.sku),
      componentKey: source.componentKey || 'root', active: source.active !== false,
      variants: (Array.isArray(source.variants) ? source.variants : []).map(variant => ({ variantId: variant.variantId || '',
        variantTitle: variant.variantTitle || '', context: variant.context || '', sourceSku: upper(variant.sourceSku),
        sourceTitle: variant.sourceTitle || '', quantity: Number(variant.quantity) }))
        .sort((a, b) => encode(a).localeCompare(encode(b))) })).sort((a, b) => encode(a).localeCompare(encode(b)));
    return crypto.createHash('sha256').update(encode(values)).digest('hex');
  }
  function variantChoices(shop, target) {
    const choices = new Map(), allSources = getPrintRequestSources?.({ shop }) || {};
    const active = target.requestSources.filter(source => source.active !== false && source.orderId);
    for (const source of active) for (const variant of Array.isArray(source.variants) ? source.variants : []) {
      const count = Number(variant.quantity);
      if (!whole(count) || count < 1) return { variantChoices: [], variantBlockReason: 'Ordered variant quantities could not be verified. Check the order before printing.' };
      const id = crypto.createHash('sha256').update(encode([source.orderId, target.sku, variant.variantId || '', variant.variantTitle || '',
        variant.context || '', upper(variant.sourceSku)])).digest('hex');
      const existing = choices.get(id);
      if (existing) existing.required = Math.max(existing.required, count);
      else choices.set(id, { key: id, orderId: source.orderId, orderNumber: source.orderNumber || source.orderId,
        variantId: variant.variantId || '', variantTitle: variant.variantTitle || '', context: variant.context || '',
        sourceSku: upper(variant.sourceSku), sourceTitle: variant.sourceTitle || '', required: count, good: 0, reserved: 0, remaining: count });
    }
    if (!choices.size) return { variantChoices: [], variantBlockReason: null };
    let unattributed = false;
    for (const row of db.prepare(`SELECT r.recipeJson,r.state,a.queueItemId,a.componentKey,a.quantity,a.goodQuantity
      FROM fdm_run_allocations a JOIN fdm_runs r ON r.shop=a.shop AND r.id=a.runId WHERE a.shop=? AND a.sku=?`)
      .all(shop, target.sku)) {
      const recipe = decode(row.recipeJson), selected = recipe?.selectedVariant;
      const reserved = row.state !== 'cleared' ? row.quantity : 0;
      if (!row.goodQuantity && !reserved) continue;
      const choice = selected && choices.get(selected.key);
      if (choice && selected.orderId === choice.orderId && selected.sku === target.sku) {
        choice.good += row.goodQuantity; choice.reserved += reserved;
      } else if (selected?.key && selected.orderId && selected.sku === target.sku) {
        // Another separately attributed variant does not consume this colour
        // and is not unknown legacy output for the same order.
        continue;
      } else {
        const linked = matchingSources(allSources, row.queueItemId, row.componentKey, target.sku);
        if (linked.some(source => active.some(order => order.orderId === source.orderId))) unattributed = true;
      }
    }
    for (const choice of choices.values()) choice.remaining = Math.max(0, choice.required - choice.good - choice.reserved);
    return { variantChoices: [...choices.values()], variantBlockReason: unattributed
      ? 'Earlier printed or reserved units have no matching variant attribution. Check and reconcile those parts before printing more variants.' : null };
  }
  function nextReview(shop, printer) {
    const target = dispatchTargets(shop)[0] || null, status = decode(printer.statusJson);
    const filamentFeeds = fresh(status) ? availableFeeds(status, clock()) : [];
    const variantTitles = [...new Set((target?.requestSources || []).filter(source => source.active !== false)
      .flatMap(source => source.variants || []).map(variant => variant.variantTitle).filter(Boolean))];
    const requestedColour = variantTitles.length === 1 ? variantTitles[0] : target?.sku || '';
    const colourMatch = suggestSlots({ name: requestedColour }, filamentFeeds);
    const recipes = target ? readRecipes(shop).filter(recipe => recipeMatches(recipe, target)
      && recipe.compatibleModels.includes(printer.model) && recipe.nozzleMm === printer.nozzleMm && recipe.material === printer.material) : [];
    for (const recipe of recipes) {
      const definitions = recipe.inspection?.filamentDefinitions || [];
      recipe.filamentSuggestions = definitions.map(definition => ({ filamentIndex: definition.filamentIndex,
        ...suggestSlots({ colourHex: definition.colourHex, name: `File filament ${definition.filamentIndex}` }, filamentFeeds) }));
      const used = definitions.find(definition => definition.used === true) || definitions[0];
      recipe.colourMatch = colourMatch.suggestedSlots.length || variantTitles.length
        ? colourMatch : suggestSlots({ colourHex: used?.colourHex, name: requestedColour }, filamentFeeds);
    }
    const colours = new Map();
    if (fresh(status)) {
      const observed = [...(Array.isArray(status.filamentFeeds) ? status.filamentFeeds : []),
        { material: status.material, colourHex: status.colourHex }];
      for (const feed of observed) if (feed.material === printer.material && feed.colourHex) {
        const hex = colourHex(feed.colourHex); colours.set(hex, { name: hex === '#000000' ? 'Black' : hex, hex });
      }
    }
    const targetInfo = target ? { queueItemId: target.queueItemId, componentKey: target.componentKey, sku: target.sku,
      title: target.title, remaining: target.remaining, required: target.required, requestSources: target.requestSources,
      sourceType: target.sourceType, customFileUrl: target.customFileUrl || '', customFileName: target.customFileName || '',
      colourProgress: colourProgress(shop, target), ...variantChoices(shop, target) } : null;
    for (const variant of targetInfo?.variantChoices || []) {
      variant.colourMatch = suggestSlots({ name: variant.variantTitle }, filamentFeeds);
    }
    const fingerprint = crypto.createHash('sha256').update(encode({ printer: { id: printer.id, cycleId: printer.cycleId,
      model: printer.model, nozzleMm: printer.nozzleMm, material: printer.material, bridgeId: printer.bridgeId },
      target: targetInfo && { ...targetInfo, colourProgress: undefined, variantChoices: undefined, variantBlockReason: undefined },
      recipes: recipes.map(recipe => [recipe.id, recipe.revision, recipe.inspection?.id || null]) })).digest('hex');
    const currentRun = activeRun(shop, printer.id);
    const sendRecipes = recipes.filter(recipe => /\.3mf$/i.test(recipe.sourceFileName)
      && (targetInfo.variantChoices.length ? targetInfo.variantChoices.some(variant => plateAllocationQuantity(recipe, targetInfo, variant) > 0)
        : plateAllocationQuantity(recipe, targetInfo) > 0));
    const sendFingerprint = crypto.createHash('sha256').update(encode({ printerId: printer.id, cycleId: printer.cycleId,
      target: targetInfo && { ...targetInfo, colourProgress: undefined, variantChoices: undefined, variantBlockReason: undefined },
      recipes: sendRecipes.map(recipe => [recipe.id, recipe.revision]) })).digest('hex');
    const clearable = currentRun && ['finished', 'failed'].includes(currentRun.state);
    const sendReason = uploadBlock(printer) || (!targetInfo && !clearable ? 'No FDM request is waiting.' : targetInfo?.variantBlockReason)
      || (targetInfo && !sendRecipes.length ? 'Set up a prepared 3MF recipe with a plate quantity that fits this request.' : null);
    const sendVariants = targetInfo?.variantChoices.filter(variant => variant.remaining > 0) || [];
    const feedSnapshot = filamentFeeds.filter(feed => feed.verified).map(feed => [feed.amsId, feed.slotId, feed.material, feed.colourHex])
      .sort((a, b) => a[0] - b[0] || a[1] - b[1]);
    const startFingerprint = crypto.createHash('sha256').update(encode({ selection: sendFingerprint, feeds: feedSnapshot })).digest('hex');
    const startReason = automaticStartBlock(printer) || (!targetInfo && !clearable ? 'No FDM request is waiting.' : targetInfo?.variantBlockReason)
      || (targetInfo && !sendRecipes.length ? 'Set up a prepared 3MF recipe with a plate quantity that fits this request.' : null);
    const startOptions = sendRecipes.flatMap(recipe => sendVariants.length
      ? sendVariants.filter(variant => plateAllocationQuantity(recipe, targetInfo, variant) > 0).map(variant => startFilamentOptions(recipe, variant, status))
      : [startFilamentOptions(recipe, null, status)]);
    let startUploaded = null;
    if (currentRun?.state === 'awaiting_start' && currentRun.uploadedFileName) {
      const heldRecipe = decode(currentRun.recipeJson);
      const heldReason = automaticStartBlock(printer, currentRun);
      startUploaded = { runId: currentRun.id, fileName: currentRun.uploadedFileName,
        canStart: !heldReason, blockReason: heldReason,
        fingerprint: crypto.createHash('sha256').update(encode({ printerId: printer.id, cycleId: printer.cycleId,
          runId: currentRun.id, fileName: currentRun.uploadedFileName, recipe: heldRecipe, feeds: feedSnapshot })).digest('hex'),
        filamentOptions: [startFilamentOptions(heldRecipe, heldRecipe.selectedVariant, status)] };
    }
    return { printerId: printer.id, cycleId: printer.cycleId, fingerprint, target: targetInfo, recipes,
      activeRun: readRun(currentRun), canClearOnly: Boolean(currentRun && ['finished', 'failed'].includes(currentRun.state)),
      sendNext: { canSend: !sendReason, blockReason: sendReason, fingerprint: sendFingerprint, recipes: sendRecipes, variantChoices: sendVariants,
        requiresRecipeChoice: sendRecipes.length > 1, requiresVariantChoice: sendVariants.length > 1 },
      startNext: { canStart: !startReason, blockReason: startReason, fingerprint: startFingerprint,
        recipes: sendRecipes, variantChoices: sendVariants, filamentOptions: startOptions,
        requiresRecipeChoice: sendRecipes.length > 1, requiresVariantChoice: sendVariants.length > 1 }, startUploaded,
      colours: [...colours.values()], filamentFeeds, colourMatch, printerBlockReason: printerBlock(printer) };
  }
  function uploadCandidate(shop, printer, selection = {}) {
    const preview = nextReview(shop, printer), target = preview.target,
      options = selection.startAutomatically ? preview.startNext : preview.sendNext;
    if (!target) return null;
    if (target.variantBlockReason) throw error(target.variantBlockReason, 'FDM_SEND_VARIANT');
    if (selection.expectedFingerprint && options.fingerprint !== selection.expectedFingerprint) {
      throw error('The next request changed. Refresh before sending its file.', 'FDM_SEND_STALE');
    }
    const recipe = selection.recipeId ? options.recipes.find(entry => entry.id === selection.recipeId)
      : options.recipes.length === 1 ? options.recipes[0] : null;
    if (!recipe) throw error(options.recipes.length ? 'Choose the prepared recipe to send.'
      : 'Set up a fitting prepared 3MF recipe for this request.', 'FDM_SEND_RECIPE');
    const variants = options.variantChoices.filter(variant => plateAllocationQuantity(recipe, target, variant) > 0);
    const variant = selection.variantKey ? variants.find(entry => entry.key === selection.variantKey) : variants.length === 1 ? variants[0] : null;
    if (target.variantChoices.length && !variant) throw error('Choose the ordered variant whose file should be sent.', 'FDM_SEND_VARIANT');
    if (!recipe.inspection?.sourceSha256) throw Object.assign(error('Read this recipe’s source file before sending it.', 'FDM_INSPECTION_REQUIRED'), {
      recipeId: recipe.id, recipeRevision: recipe.revision, uploadFingerprint: options.fingerprint,
    });
    const selected = { ...withPreparedSource(recipe), dispatchMode: 'printer_screen', sourceSha256: recipe.inspection.sourceSha256,
      filamentDefinitions: recipe.inspection.filamentDefinitions,
      reviewedRequest: { queueItemId: target.queueItemId, componentKey: target.componentKey, sku: target.sku,
        sourcesSignature: sourceSignature(target.requestSources) }, ...(variant ? { selectedVariant: { ...variant, sku: target.sku } } : {}) };
    for (const field of ['colour', 'colourHex', 'mode', 'filamentSlots', 'filamentRouting', 'extruderMapping',
      'filamentSlotVerified', 'singleColourPlateConfirmed', 'inspection', 'reviewId']) delete selected[field];
    return { recipe: selection.startAutomatically ? withStartRouting({ ...recipe, ...selected }, variant,
      decode(printer.statusJson), selection.filamentRouting, printer.model) : selected,
      allocations: [{ queueItemId: target.queueItemId, componentKey: target.componentKey,
      sku: target.sku, quantity: plateAllocationQuantity(recipe, target, variant) }] };
  }
  function reviewedCandidate(shop, printer, reviewId, cycle) {
    const row = db.prepare('SELECT * FROM fdm_next_job_reviews WHERE shop=? AND id=? AND printerId=? AND cycleId=?')
      .get(shop, reviewId, printer.id, cycle);
    if (!row || row.consumedAt) throw error('Review the next job again before confirming the bed.', 'FDM_REVIEW_STALE');
    const review = decode(row.reviewJson), current = nextReview(shop, printer);
    if (review.fingerprint !== current.fingerprint || !current.target || current.target.queueItemId !== review.queueItemId
      || current.target.componentKey !== review.componentKey) throw error('The next job changed. Review its recipe and colour again.', 'FDM_REVIEW_STALE');
    if (!review.recipe?.reviewedRequest || current.target.variantChoices.length && !review.recipe.selectedVariant) {
      throw error('This saved review needs current request and variant details. Review the next job again.', 'FDM_REVIEW_STALE');
    }
    const recipe = current.recipes.find(entry => entry.id === review.recipe.id && entry.revision === review.recipe.revision);
    if (!recipe || !compatible(review.recipe, printer)) throw error('The selected recipe, loaded material or colour changed. Review the job again.', 'FDM_REVIEW_STALE');
    const allocationQuantity = review.allocationQuantity ?? review.quantity;
    const variant = review.recipe.selectedVariant
      ? current.target.variantChoices.find(entry => entry.key === review.recipe.selectedVariant.key) : null;
    if (allocationQuantity !== plateAllocationQuantity(recipe, current.target, variant)) {
      throw error('The remaining quantity changed. Review the job again.', 'FDM_REVIEW_STALE');
    }
    if (current.target.variantBlockReason) throw error(current.target.variantBlockReason, 'FDM_REVIEW_VARIANT');
    if (review.recipe.selectedVariant) {
      const variant = current.target.variantChoices.find(entry => entry.key === review.recipe.selectedVariant.key);
      if (!variant || allocationQuantity > variant.remaining) throw error('The selected variant quantity changed. Review the job again.', 'FDM_REVIEW_VARIANT');
    }
    return { reviewId: row.id, recipe: review.recipe, allocations: [{ queueItemId: review.queueItemId,
      componentKey: review.componentKey, sku: current.target.sku, quantity: allocationQuantity }] };
  }
  function finishCardProgress(shop, queueItemIds, timestamp) {
    for (const id of new Set(queueItemIds)) {
      const row = db.prepare('SELECT * FROM print_queue_items WHERE shop = ? AND id = ? AND removedAt IS NULL').get(shop, id);
      if (!row || row.putAwayAt || row.queueKey !== 'fdm') continue;
      const progress = cardProgress(shop, row);
      const stage = progress.complete ? 'complete' : progress.reserved > 0 ? 'in_build' : 'needs_printed';
      db.prepare('UPDATE print_queue_items SET stageKey = ?, completedAt = ?, updatedAt = ? WHERE shop = ? AND id = ?')
        .run(stage, stage === 'complete' ? timestamp : null, timestamp, shop, id);
    }
  }
  function surplusCard(shop, run, count, timestamp, userId) {
    if (!count) return null;
    const recipe = decode(run.recipeJson);
    const variant = text(recipe.selectedVariant?.variantTitle, 500);
    const colour = text(recipe.colour, 200), hex = recipe.colourHex;
    const title = [recipe.title || recipe.sku, variant || colour].filter(Boolean).join(' · ');
    const notes = [`Overstock produced by FDM run ${run.id}`, ...(variant ? [`Variant: ${variant}`] : []),
      ...(colour || hex ? [`Printed colour: ${[colour, hex].filter(Boolean).join(' ')}`] : [])].join('\n');
    const result = db.prepare(`INSERT INTO print_queue_items
      (shop,queueKey,sourceType,sku,rootSku,title,typeRaw,quantity,stageKey,childItemsJson,notes,createdBy,createdAt,updatedAt,completedAt,isRework)
      VALUES (?,'fdm','catalog',?,?,?,'FDM',?,'complete','[]',?,?,?,?,?,0)`)
      .run(shop, recipe.sku, recipe.sku, title, count, notes, userId || null, timestamp, timestamp, timestamp);
    return Number(result.lastInsertRowid);
  }
  function clearRunOutput(shop, run, count, timestamp, userId) {
    let remaining = count;
    const assigned = allocations(shop, run.id);
    for (const allocation of assigned) {
      const credited = Math.min(remaining, allocation.quantity);
      db.prepare('UPDATE fdm_run_allocations SET goodQuantity=? WHERE shop=? AND runId=? AND queueItemId=? AND componentKey=?')
        .run(credited, shop, run.id, allocation.queueItemId, allocation.componentKey);
      remaining -= credited;
    }
    const stockId = surplusCard(shop, run, remaining, timestamp, text(userId));
    db.prepare("UPDATE fdm_runs SET state='cleared',clearedAt=?,goodQuantity=?,surplusQuantity=?,surplusQueueItemId=? WHERE shop=? AND id=?")
      .run(timestamp, count, remaining, stockId, shop, run.id);
    finishCardProgress(shop, assigned.map(entry => entry.queueItemId), timestamp);
    return assigned;
  }
  function failureRequest(args) {
    const shop = normalizeShop(args.shop), printerId = required(args.printerId, 'printer ID'),
      runId = required(args.runId, 'run ID'), cycleId = required(args.expectedCycle, 'printer cycle'),
      idempotencyKey = required(args.idempotencyKey, 'request ID');
    if (!['requeue', 'retry'].includes(args.action)) throw error('Choose return to queue or retry on this printer.', 'FDM_INVALID', 400);
    if (!whole(args.goodQuantity)) throw error('Enter the exact number of good parts, including zero.', 'FDM_GOOD_QUANTITY_REQUIRED', 400);
    if (args.bedClear !== true) throw error('Confirm the failed print has stopped and the printer bed is clear.', 'FDM_REVIEW_CONFIRMATION_REQUIRED', 400);
    if (args.allowSurplus != null && typeof args.allowSurplus !== 'boolean'
      || args.reason != null && typeof args.reason !== 'string') throw error('The failure details are invalid.', 'FDM_INVALID', 400);
    const request = { printerId, runId, cycleId, action: args.action, goodQuantity: args.goodQuantity,
      reason: safeErrorText(args.reason), allowSurplus: args.allowSurplus === true };
    return { shop, printerId, runId, cycleId, idempotencyKey, request, requestJson: encode(request) };
  }
  function failureReceipt(value) {
    const previous = db.prepare('SELECT * FROM fdm_failure_requests WHERE shop=? AND idempotencyKey=?').get(value.shop, value.idempotencyKey)
      || db.prepare('SELECT * FROM fdm_failure_requests WHERE shop=? AND runId=?').get(value.shop, value.runId);
    if (!previous) return null;
    if (previous.requestJson !== value.requestJson) throw error('This printer failure has already been recorded with different details.', 'FDM_FAILURE_CONFLICT');
    return { ...decode(previous.resultJson), replayed: true };
  }
  function retryFailedCandidate(shop, printer, oldRun, oldAllocations, allowSurplus) {
    const original = decode(oldRun.recipeJson), status = decode(printer.statusJson);
    const configured = readRecipes(shop).find(recipe => recipe.id === oldRun.recipeId && recipe.revision === original.revision);
    const candidate = configured && withPreparedSource(configured);
    if (!candidate?.enabled || !candidate.inspection?.sourceSha256 || !original.sourceSha256
      || candidate.inspection.sourceSha256 !== original.sourceSha256 || candidate.sourceFileUrl !== original.sourceFileUrl
      || candidate.sourceFileName !== original.sourceFileName || candidate.plateIndex !== original.plateIndex
      || candidate.quantityPerPlate !== original.quantityPerPlate || candidate.layoutMode !== original.layoutMode) {
      throw error('The original prepared recipe has changed or needs its file checked. Return the parts to the queue and select a current recipe.', 'FDM_RETRY_RECIPE');
    }
    const targets = dispatchTargets(shop), proposed = [], sourceSnapshot = original.reviewedRequest;
    let remaining = original.quantityPerPlate, selectedVariant = null;
    for (const assigned of oldAllocations) {
      const credited = db.prepare('SELECT goodQuantity FROM fdm_run_allocations WHERE shop=? AND runId=? AND queueItemId=? AND componentKey=?')
        .get(shop, oldRun.id, assigned.queueItemId, assigned.componentKey)?.goodQuantity || 0;
      const shortage = assigned.quantity - credited;
      if (shortage <= 0) continue;
      const target = targets.find(part => part.queueItemId === assigned.queueItemId && part.componentKey === assigned.componentKey && part.sku === assigned.sku);
      if (!target || !recipeMatches(candidate, target)) continue;
      if (target.requiresReview && !sourceSnapshot) throw error('This order needs its current recipe and variant reviewed. Return the parts to the queue first.', 'FDM_RETRY_REQUEST_CHANGED');
      if (sourceSnapshot && (sourceSnapshot.queueItemId !== target.queueItemId || sourceSnapshot.componentKey !== target.componentKey
        || sourceSnapshot.sku !== target.sku || sourceSnapshot.sourcesSignature !== sourceSignature(target.requestSources))) {
        throw error('The original order or variant changed. Return the remaining parts to the queue and review the current request.', 'FDM_RETRY_REQUEST_CHANGED');
      }
      let available = target.remaining;
      if (original.selectedVariant) {
        const currentVariants = variantChoices(shop, target);
        const variant = currentVariants.variantChoices.find(entry => entry.key === original.selectedVariant.key
          && entry.orderId === original.selectedVariant.orderId);
        if (currentVariants.variantBlockReason || !variant) throw error('The failed print’s ordered variant is no longer available. Return its parts to the queue.', 'FDM_RETRY_REQUEST_CHANGED');
        selectedVariant = { ...variant, sku: target.sku };
        available = Math.min(available, variant.remaining);
      }
      // Pending units on the same original request/variant can use the rest
      // of the repeated plate too. Never replace them with a different global
      // queue target or call needed units surplus merely because the old
      // allocation was smaller than the request's outstanding quantity.
      const quantity = Math.min(remaining, available);
      if (quantity > 0) proposed.push({ queueItemId: target.queueItemId, componentKey: target.componentKey, sku: target.sku, quantity });
      remaining -= quantity;
      if (!remaining) break;
    }
    if (!proposed.length) throw error('None of the failed print’s parts are still required. Return its outcome to the queue without starting a retry.', 'FDM_RETRY_NOT_REQUIRED');
    const approvedSurplus = whole(original.approvedSurplusQuantity) ? original.approvedSurplusQuantity
      : original.allowOverstock === true ? Math.max(0, original.quantityPerPlate - oldAllocations.reduce((sum, entry) => sum + entry.quantity, 0)) : 0;
    if (remaining > approvedSurplus && !allowSurplus) throw error('Retrying this file prints its full plate quantity. Confirm that extra parts may become overstock, or return the shortage to the queue for a smaller recipe.', 'FDM_RETRY_SURPLUS_REQUIRED');
    const ready = automaticStartBlock(printer);
    if (ready) throw error(ready, 'FDM_PRINTER_UNAVAILABLE');
    let routing;
    const options = startFilamentOptions(candidate, selectedVariant, status);
    if (original.filamentRouting?.length) {
      if (!loadedColourMatches(original, status)) throw error('The original filament slots or colours have changed. Return the parts to the queue and choose the current slots.', 'FDM_FILAMENT_CHANGED');
      routing = options.requiredFilaments.map(required => original.filamentRouting.find(entry => entry.filamentIndex === required.filamentIndex));
    }
    const recipe = withStartRouting({ ...candidate, ...(sourceSnapshot ? { reviewedRequest: sourceSnapshot } : {}),
      ...(selectedVariant ? { selectedVariant } : {}), ...(original.colour ? { colour: original.colour } : {}),
      ...(original.colourHex ? { colourHex: original.colourHex } : {}), retryOfRunId: oldRun.id,
      ...(remaining > 0 ? { allowOverstock: true, retrySurplusApproved: true, approvedSurplusQuantity: remaining } : {}) }, selectedVariant, status, routing, printer.model);
    if (!compatible(recipe, printer)) throw error('The printer, nozzle or loaded material no longer matches this recipe.', 'FDM_PRINTER_UNAVAILABLE');
    return { recipe, allocations: proposed };
  }
  function ownedCommand({ shop, bridgeId, id, workerId }) {
    const tenant = normalizeShop(shop), bridge = required(bridgeId, 'bridge ID'), key = required(id, 'command ID');
    const worker = required(workerId, 'worker ID'), connection = bridgeRow(tenant, bridge);
    if (!connection || connection.revokedAt) throw error('The bridge connection is not authorized.', 'FDM_BRIDGE_UNAUTHORIZED', 401);
    const command = db.prepare('SELECT * FROM fdm_commands WHERE shop=? AND id=? AND bridgeId=? AND workerId=?')
      .get(tenant, key, bridge, worker);
    if (!command) throw error('Print command not found for this bridge and worker.', 'FDM_NOT_FOUND', 404);
    return command;
  }
  function allocationBlock(run) {
    const recipe = decode(run.recipeJson), reviewed = recipe?.reviewedRequest;
    const snapshotRequired = recipe?.reviewId || recipe?.reviewedRequest || recipe?.dispatchMode === 'printer_screen';
    const sources = snapshotRequired ? getPrintRequestSources?.({ shop: run.shop }) || {} : null;
    if (snapshotRequired && !reviewed) return 'This request has no valid source snapshot. Refresh the next job before sending it.';
    for (const allocation of allocations(run.shop, run.id)) {
      const card = db.prepare("SELECT * FROM print_queue_items WHERE shop=? AND id=? AND queueKey='fdm' AND removedAt IS NULL AND putAwayAt IS NULL")
        .get(run.shop, allocation.queueItemId);
      if (!card) return 'An allocated FDM queue card is no longer available.';
      const target = cardTargets(card).find(part => part.componentKey === allocation.componentKey);
      if (!target || target.isRework) return 'An allocated part is now flagged for rework or no longer belongs to this print card.';
      if (reviewed) {
        const current = matchingSources(sources, allocation.queueItemId, allocation.componentKey, allocation.sku);
        if (reviewed.queueItemId !== allocation.queueItemId || reviewed.componentKey !== allocation.componentKey
          || reviewed.sku !== allocation.sku || reviewed.sourcesSignature !== sourceSignature(current)) {
          return 'The order or its variants changed while this plate was being prepared. Review its recipe and colour again.';
        }
        if (recipe.selectedVariant) {
          const variants = variantChoices(run.shop, { ...target, requestSources: current });
          const choice = variants.variantChoices.find(entry => entry.key === recipe.selectedVariant.key);
          if (variants.variantBlockReason || !choice || choice.good + choice.reserved > choice.required) {
            return 'The selected order variant is no longer available in this quantity. Review the job again.';
          }
        }
      }
    }
    return null;
  }
  function startBlock(command) {
    const run = runRow(command.shop, command.runId), printer = printerRow(command.shop, command.printerId);
    const recipe = decode(run.recipeJson), uploadOnly = recipe.dispatchMode === 'printer_screen';
    const connection = bridgeRow(command.shop, command.bridgeId), status = decode(printer.statusJson);
    if (!connection || connection.revokedAt) return 'The bridge connection is not authorized.';
    if (command.status !== 'claimed' || run.state !== 'claimed') return 'This command is no longer an unissued, claimed print request.';
    const allocationError = allocationBlock(run);
    if (allocationError) return allocationError;
    if (printer.bridgeId !== command.bridgeId || !printer.enabled) return 'The printer is no longer enabled on this bridge.';
    if (!fresh(status)) return 'The printer must report a fresh idle or stopped state before starting.';
    const controllerError = controllerBlock(status);
    if (controllerError) return controllerError;
    if (!['idle', 'finished', 'failed'].includes(status.state)) return 'The printer must report a fresh idle or stopped state before starting.';
    if ((status.jobKey || null) !== run.clearanceJobKey) return 'Printer bed activity changed after the operator confirmed clearance.';
    if (uploadOnly && status.uploadEnabled !== true) return 'File transfer is disabled on the workshop bridge.';
    if (!(uploadOnly ? uploadCompatible(recipe, printer) : compatible(recipe, printer))) return uploadOnly
      ? 'The printer configuration no longer matches this recipe.' : 'The current material or nozzle no longer matches this recipe.';
    for (const allocation of allocations(command.shop, command.runId)) {
      const allowance = getLookaheadQueueAllowance?.({ shop: command.shop, id: allocation.queueItemId });
      if (allowance) {
        const card = db.prepare('SELECT * FROM print_queue_items WHERE shop=? AND id=?').get(command.shop, allocation.queueItemId);
        const part = card && cardProgress(command.shop, card).components.find(entry => entry.componentKey === allocation.componentKey);
        const committed = Number(allowance.committedRequiredQuantity ?? allowance.activeRequiredQuantity);
        if (!part || !Number.isFinite(committed) || committed < part.good + part.reserved) {
          return 'Order demand changed after this plate was queued. Check the lookahead and confirm the printer bed again.';
        }
      }
    }
    return null;
  }
  function commandDetails(command) {
    const blockReason = startBlock(command);
    return { ...readCommand(command), run: readRun(runRow(command.shop, command.runId)),
      printer: readPrinter(printerRow(command.shop, command.printerId)), canStart: !blockReason, blockReason };
  }

  const api = {
    syncFdmReworkFlags({ shop, skuMap }) {
      const tenant = normalizeShop(shop);
      if (!(skuMap instanceof Map)) throw error('Current pick-list flags are required before automatic FDM printing.', 'FDM_SHEET_UNAVAILABLE');
      return db.transaction(() => {
        let updatedCount = 0;
        for (const row of activeCards(tenant)) {
          const source = row.sourceType === 'custom' ? null : skuMap.get(upper(row.sku));
          const isRework = source ? canReworkSheetRow(source) : Boolean(row.isRework);
          const children = decode(row.childItemsJson || '[]');
          const updated = (Array.isArray(children) ? children : []).map(child => {
            const sheet = skuMap.get(upper(child.sku));
            return sheet ? { ...child, isRework: canReworkSheetRow(sheet) } : child;
          });
          if (isRework !== Boolean(row.isRework) || encode(updated) !== encode(children)) {
            db.prepare('UPDATE print_queue_items SET isRework=?,childItemsJson=?,updatedAt=? WHERE shop=? AND id=?')
              .run(isRework ? 1 : 0, encode(updated), time(), tenant, row.id);
            updatedCount++;
          }
        }
        return { updatedCount };
      }).immediate();
    },
    createFdmBridge({ shop, id, name }) {
      const tenant = normalizeShop(shop), key = required(id, 'bridge ID'), label = text(name);
      if (!label) throw error('Enter a bridge name.', 'FDM_INVALID', 400);
      return db.transaction(() => {
        const existing = bridgeRow(tenant, key);
        if (existing && !existing.revokedAt) throw error('This bridge is already paired. Revoke it before creating another token.', 'FDM_BRIDGE_EXISTS');
        const token = `fdmb_${crypto.randomBytes(32).toString('base64url')}`;
        const tokenHash = crypto.createHash('sha256').update(token).digest('hex'), timestamp = time();
        db.prepare(`INSERT INTO fdm_bridges(shop,id,name,tokenHash,createdAt,lastSeenAt,revokedAt) VALUES(?,?,?,?,?,NULL,NULL)
          ON CONFLICT(shop,id) DO UPDATE SET name=excluded.name,tokenHash=excluded.tokenHash,createdAt=excluded.createdAt,lastSeenAt=NULL,revokedAt=NULL`)
          .run(tenant, key, label, tokenHash, timestamp);
        return { bridge: publicBridge(bridgeRow(tenant, key)), token };
      }).immediate();
    },
    authenticateFdmBridge(token) {
      if (typeof token !== 'string' || !/^fdmb_[A-Za-z0-9_-]{43}$/.test(token)) return null;
      const candidate = crypto.createHash('sha256').update(token).digest();
      const row = db.prepare('SELECT * FROM fdm_bridges WHERE tokenHash=?').get(candidate.toString('hex'));
      const equal = crypto.timingSafeEqual(candidate, row ? Buffer.from(row.tokenHash, 'hex') : Buffer.alloc(32));
      if (!equal || !row || row.revokedAt) return null;
      db.prepare('UPDATE fdm_bridges SET lastSeenAt=? WHERE shop=? AND id=?').run(time(), row.shop, row.id);
      return { shop: row.shop, bridgeId: row.id };
    },
    listFdmBridges({ shop }) {
      return db.prepare('SELECT * FROM fdm_bridges WHERE shop=? ORDER BY createdAt,id').all(normalizeShop(shop)).map(publicBridge);
    },
    revokeFdmBridge({ shop, id }) {
      const tenant = normalizeShop(shop), key = required(id, 'bridge ID');
      return db.transaction(() => {
        const bridge = bridgeRow(tenant, key);
        if (!bridge) throw error('Bridge not found.', 'FDM_NOT_FOUND', 404);
        if (bridge.revokedAt) return publicBridge(bridge);
        const timestamp = time();
        db.prepare('UPDATE fdm_bridges SET revokedAt=? WHERE shop=? AND id=?').run(timestamp, tenant, key);
        for (const command of db.prepare("SELECT * FROM fdm_commands WHERE shop=? AND bridgeId=? AND status IN ('pending','claimed','sent')").all(tenant, key)) {
          const state = command.status === 'pending' ? 'failed' : 'unknown';
          const message = 'The local bridge was revoked before this print start was confirmed.';
          db.prepare('UPDATE fdm_commands SET status=?,error=?,updatedAt=? WHERE shop=? AND id=?').run(state, message, timestamp, tenant, command.id);
          db.prepare('UPDATE fdm_runs SET state=?,error=?,finishedAt=? WHERE shop=? AND id=?')
            .run(state, message, state === 'failed' ? timestamp : null, tenant, command.runId);
          if (state === 'failed') db.prepare('UPDATE fdm_printers SET cycleId=?,updatedAt=? WHERE shop=? AND id=?').run(createId(), timestamp, tenant, command.printerId);
        }
        return publicBridge(bridgeRow(tenant, key));
      }).immediate();
    },
    saveFdmPrinter({ shop, id, name, model: selectedModel, nozzleMm, material: selectedMaterial, bridgeId, enabled = true }) {
      const tenant = normalizeShop(shop), key = required(id, 'printer ID'), bridge = required(bridgeId, 'bridge ID');
      const config = { name: text(name), model: model(selectedModel), nozzleMm: nozzle(nozzleMm),
        material: material(selectedMaterial), bridgeId: bridge };
      if (!config.name) throw error('Enter a printer name.', 'FDM_INVALID', 400);
      return db.transaction(() => {
        const previous = printerRow(tenant, key);
        const run = activeRun(tenant, key);
        if (previous && run && !TERMINAL_RUNS.has(run.state)
          && ['model', 'nozzleMm', 'material', 'bridgeId'].some(field => previous[field] !== config[field])) {
          throw error('Finish or reconcile the active print before changing this printer configuration.');
        }
        const timestamp = time();
        db.prepare(`INSERT INTO fdm_printers (shop,id,name,model,nozzleMm,material,bridgeId,enabled,statusJson,cycleId,createdAt,updatedAt)
          VALUES (?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(shop,id) DO UPDATE SET name=excluded.name,model=excluded.model,
          nozzleMm=excluded.nozzleMm,material=excluded.material,bridgeId=excluded.bridgeId,enabled=excluded.enabled,updatedAt=excluded.updatedAt`)
          .run(tenant, key, config.name, config.model, config.nozzleMm, config.material, bridge, enabled === true ? 1 : 0,
            encode({ state: 'offline', observedAt: null }), createId(), timestamp, timestamp);
        return readPrinter(printerRow(tenant, key));
      }).immediate();
    },
    saveFdmRecipe(value) {
      const tenant = normalizeShop(value.shop), id = required(value.id, 'recipe ID');
      const sku = upper(value.sku), queueItemId = value.queueItemId == null ? null : Number(value.queueItemId);
      if ((!sku && queueItemId == null) || (queueItemId != null && (!whole(queueItemId) || queueItemId < 1))) {
        throw error('Associate the recipe with a catalogue SKU or an uploaded queue item.', 'FDM_INVALID', 400);
      }
      const quantity = Number(value.quantityPerPlate), plateIndex = Number(value.plateIndex ?? 1);
      if (!whole(quantity) || quantity < 1 || quantity > 1000 || !whole(plateIndex) || plateIndex < 1 || plateIndex > 100) {
        throw error('Enter valid plate copies and plate index.', 'FDM_INVALID', 400);
      }
      let source;
      try { source = new URL(value.sourceFileUrl); } catch (_) { throw error('Choose a model file URL.', 'FDM_INVALID', 400); }
      if (source.protocol !== 'https:' || source.username || source.password) throw error('Model file URLs must use HTTPS without embedded credentials.', 'FDM_INVALID', 400);
      if ([...source.searchParams.keys()].some(key => /^(?:access_token|refresh_token|token|api_?key|password|secret|authorization|x-amz-signature|x-goog-signature)$/i.test(key))) {
        throw error('Use a permanent file link without tokens or credentials.', 'FDM_INVALID', 400);
      }
      const sourceFileName = text(value.sourceFileName, 255);
      if (!sourceFileName || /[\\/\x00-\x1f]/.test(sourceFileName) || !/\.(?:stl|3mf)$/i.test(sourceFileName)) {
        throw error('Choose an STL or 3MF model file for this recipe.', 'FDM_INVALID', 400);
      }
      const layoutMode = value.layoutMode === undefined ? 'saved_plate' : value.layoutMode;
      if (!['saved_plate', 'repeat_oriented'].includes(layoutMode)) {
        throw error('Choose a saved plate or repeated oriented 3MF layout.', 'FDM_INVALID', 400);
      }
      if (layoutMode === 'repeat_oriented' && (!/\.3mf$/i.test(sourceFileName) || /\.gcode\.3mf$/i.test(sourceFileName) || plateIndex !== 1)) {
        throw error('Repeating an oriented model needs an unsliced 3MF with plate 1 selected. Use saved plate mode for sliced files.', 'FDM_INVALID', 400);
      }
      if (!Array.isArray(value.compatibleModels) || value.compatibleModels.length !== 1) {
        throw error('Choose exactly one printer model for this recipe.', 'FDM_INVALID', 400);
      }
      if (queueItemId != null && value.allowOverstock === true) throw error('Uploaded-job recipes cannot create overstock.', 'FDM_INVALID', 400);
      const recipe = { id, sku, queueItemId, title: text(value.title || sku || sourceFileName), sourceFileUrl: source.href,
        sourceFileName, layoutMode, quantityPerPlate: quantity, compatibleModels: [...new Set(value.compatibleModels.map(model))],
        nozzleMm: nozzle(value.nozzleMm), material: material(value.material),
        processProfile: text(value.processProfile, 500), filamentProfile: text(value.filamentProfile, 500), plateIndex,
        enabled: value.enabled !== false, allowOverstock: value.allowOverstock === true, ...recipeMappings(value) };
      if (value.colour != null || value.colourHex != null) {
        recipe.colour = colourLabel(value.colour);
        recipe.colourHex = colourHex(value.colourHex || (/^black$/i.test(recipe.colour) ? '#000000' : ''));
      }
      return db.transaction(() => {
        const previous = db.prepare('SELECT recipeJson FROM fdm_recipes WHERE shop=? AND id=?').get(tenant, id);
        if (previous) {
          const identity = decode(previous.recipeJson);
          if (upper(identity.sku) !== sku || (identity.queueItemId == null ? null : Number(identity.queueItemId)) !== queueItemId) {
            throw error('This recipe belongs to its selected part. Create a recipe from another SKU or uploaded job to change the part.',
              'FDM_RECIPE_IDENTITY_LOCKED', 400);
          }
        }
        if (queueItemId != null) {
          const item = db.prepare("SELECT sourceType FROM print_queue_items WHERE shop = ? AND id = ? AND queueKey = 'fdm' AND removedAt IS NULL").get(tenant, queueItemId);
          if (!item || item.sourceType !== 'custom') throw error('Choose an uploaded FDM queue item from this shop.', 'FDM_INVALID', 400);
        }
        const timestamp = time();
        db.prepare(`INSERT INTO fdm_recipes (shop,id,revision,recipeJson,createdAt,updatedAt) VALUES (?,?,1,?,?,?)
          ON CONFLICT(shop,id) DO UPDATE SET revision=revision+1,recipeJson=excluded.recipeJson,updatedAt=excluded.updatedAt`)
          .run(tenant, id, encode(recipe), timestamp, timestamp);
        return readRecipes(tenant).find(entry => entry.id === id);
      }).immediate();
    },
    saveFdmRecipeInspection({ shop, recipeId, recipeRevision, sourceFileUrl, plateIndex, sourceSha256, hasGcode, preparedFile, filamentDefinitions,
      filamentUsageVersion = FDM_FILAMENT_USAGE_VERSION }) {
      const tenant = normalizeShop(shop), id = required(recipeId, 'recipe ID');
      if (hasGcode !== undefined && typeof hasGcode !== 'boolean') {
        throw error('The file does not provide valid sliced-file metadata.', 'FDM_INSPECTION_INVALID', 422);
      }
      if (filamentUsageVersion !== FDM_FILAMENT_USAGE_VERSION) {
        throw error('Read this file again to refresh its filament usage.', 'FDM_INSPECTION_INVALID', 422);
      }
      if (!/^[a-f0-9]{64}$/.test(sourceSha256 || '') || !Array.isArray(filamentDefinitions)
        || filamentDefinitions.length < 1 || filamentDefinitions.length > 16
        || filamentDefinitions.some((entry, index) => entry.filamentIndex !== index + 1
          || entry.material != null && (typeof entry.material !== 'string' || entry.material.length > 80)
          || entry.colourHex != null && !/^#[a-f0-9]{6}$/i.test(entry.colourHex)
          || ![true, false, null].includes(entry.used)
          || entry.extruder != null && ![0, 1].includes(entry.extruder))) {
        throw error('The file does not provide valid filament definitions.', 'FDM_INSPECTION_INVALID', 422);
      }
      return db.transaction(() => {
        const recipe = readRecipes(tenant).find(entry => entry.id === id);
        if (!recipe) throw error('Recipe not found.', 'FDM_NOT_FOUND', 404);
        if (recipe.revision !== recipeRevision || recipe.sourceFileUrl !== sourceFileUrl || recipe.plateIndex !== plateIndex) {
          throw error('The recipe changed while its file was being read. Inspect it again.', 'FDM_INSPECTION_STALE');
        }
        const selectedFile = preparedFileReference(preparedFile, recipe, hasGcode);
        const inspection = { sourceSha256, filamentUsageVersion, ...(hasGcode === undefined ? {} : { hasGcode }),
          ...(selectedFile ? { preparedFile: selectedFile } : {}), filamentCount: filamentDefinitions.length,
          filamentDefinitions: filamentDefinitions.map(entry => ({ filamentIndex: entry.filamentIndex,
            material: entry.material == null ? null : material(entry.material),
            colourHex: entry.colourHex == null ? null : colourHex(entry.colourHex), used: entry.used,
            ...(entry.extruder != null ? { extruder: entry.extruder } : {}) })) };
        const inspectionId = createId(), at = time();
        db.prepare(`INSERT INTO fdm_recipe_inspections(shop,recipeId,id,recipeRevision,sourceFileUrl,plateIndex,inspectionJson,createdAt)
          VALUES(?,?,?,?,?,?,?,?) ON CONFLICT(shop,recipeId) DO UPDATE SET id=excluded.id,
          recipeRevision=excluded.recipeRevision,sourceFileUrl=excluded.sourceFileUrl,plateIndex=excluded.plateIndex,
          inspectionJson=excluded.inspectionJson,createdAt=excluded.createdAt`)
          .run(tenant, id, inspectionId, recipeRevision, sourceFileUrl, plateIndex, encode(inspection), at);
        return { ...inspection, id: inspectionId, createdAt: at };
      }).immediate();
    },
    getFdmNextJobReview({ shop, printerId }) {
      const tenant = normalizeShop(shop), printer = printerRow(tenant, required(printerId, 'printer ID'));
      if (!printer) throw error('Printer not found.', 'FDM_NOT_FOUND', 404);
      return nextReview(tenant, printer);
    },
    saveFdmNextJobReview({ shop, printerId, expectedCycle, expectedFingerprint, queueItemId, componentKey,
      recipeId, colour, colourHex: selectedHex, quantity, variantKey, materialConfirmed, userId,
      mode, filamentSlot, filamentSlotVerified, singleColourPlateConfirmed, filamentRouting }) {
      const tenant = normalizeShop(shop), id = required(printerId, 'printer ID'), cycle = required(expectedCycle, 'bed-clearance cycle');
      if (materialConfirmed !== true) throw error('Confirm the loaded material and colour before reviewing this print.', 'FDM_REVIEW_CONFIRMATION_REQUIRED', 400);
      if (mode != null && !['single_colour', 'multi_colour'].includes(mode)) throw error('Choose single-colour or multicolour printing.', 'FDM_INVALID', 400);
      const label = mode === 'multi_colour' ? 'Multiple colours' : colourLabel(colour);
      const hex = mode === 'multi_colour' ? null : colourHex(selectedHex), count = Number(quantity), itemId = Number(queueItemId);
      if (!whole(itemId) || itemId < 1 || !whole(count) || count < 1 || !text(userId)) throw error('Choose a valid next job and print quantity.', 'FDM_INVALID', 400);
      return db.transaction(() => {
        const printer = printerRow(tenant, id);
        if (!printer) throw error('Printer not found.', 'FDM_NOT_FOUND', 404);
        const preview = nextReview(tenant, printer), target = preview.target;
        if (preview.cycleId !== cycle || preview.fingerprint !== expectedFingerprint || !target || target.queueItemId !== itemId
          || target.componentKey !== componentKey) throw error('The next job changed. Refresh its recipe and colour choices.', 'FDM_REVIEW_STALE');
        const recipe = preview.recipes.find(entry => entry.id === recipeId);
        if (!recipe) throw error('Choose a compatible prepared recipe for this part.', 'FDM_INVALID', 400);
        if (count !== recipe.quantityPerPlate) {
          throw error('The prepared plate quantity must fit this request. Save a matching recipe before printing.', 'FDM_REVIEW_QUANTITY', 400);
        }
        if (target.variantBlockReason) throw error(target.variantBlockReason, 'FDM_REVIEW_VARIANT', 400);
        const variant = target.variantChoices.find(entry => entry.key === variantKey);
        if (target.variantChoices.length && !variant) {
          throw error('Choose the ordered variant and a plate that fits its remaining quantity.', 'FDM_REVIEW_VARIANT', 400);
        }
        const allocationQuantity = plateAllocationQuantity(recipe, target, variant);
        if (!allocationQuantity) throw error('The prepared plate quantity must fit this request unless extra parts are allowed for overstock.',
          variant ? 'FDM_REVIEW_VARIANT' : 'FDM_REVIEW_QUANTITY', 400);
        const choice = mode === 'multi_colour' ? { name: 'Multiple colours' } : preview.colours.find(entry => entry.hex === hex);
        if (!choice || mode !== 'multi_colour' && choice.name.toLowerCase() !== label.toLowerCase()) {
          throw error('Choose a colour reported by the verified loaded filament feed, then refresh if it changed.', 'FDM_REVIEW_COLOUR', 400);
        }
        const reviewId = createId(), at = time(), selectedRecipe = { ...withPreparedSource(recipe), colour: choice.name, colourHex: hex, reviewId,
          reviewedRequest: { queueItemId: itemId, componentKey, sku: target.sku, sourcesSignature: sourceSignature(target.requestSources) },
          ...(variant ? { selectedVariant: { ...variant, sku: target.sku } } : {}) };
        // Inspection and routing are server-derived snapshots. The operator
        // chooses feeds; no colour suggestion can select or confirm a feed.
        if (mode) {
          const inspected = recipe.inspection;
          if (!inspected) throw error('Read this recipe’s file filaments before choosing AMS slots.', 'FDM_INSPECTION_REQUIRED', 400);
          if (filamentSlotVerified !== true) throw error('Verify the actual filament in every selected AMS slot.', 'FDM_FILAMENT_CONFIRMATION_REQUIRED', 400);
          if (inspected.filamentDefinitions.some(definition => definition.material !== recipe.material)) {
            throw error('Every file filament must match this recipe’s material.', 'FDM_FILAMENT_MATERIAL', 400);
          }
          const feeds = preview.filamentFeeds.filter(feed => feed.verified && feed.material === recipe.material);
          const routeFor = (selection, filamentIndex) => {
            const feed = feeds.find(entry => entry.amsId === selection?.amsId && entry.slotId === selection?.slotId);
            if (!feed || selection?.colourHex != null && colourHex(selection.colourHex) !== feed.colourHex
              || selection?.material != null && material(selection.material) !== feed.material) {
              throw error('A selected AMS slot is empty, stale or has changed material or colour. Refresh and verify it again.', 'FDM_FILAMENT_CHANGED', 400);
            }
            return { filamentIndex, amsId: feed.amsId, slotId: feed.slotId, material: feed.material, colourHex: feed.colourHex };
          };
          let routing;
          if (mode === 'single_colour') {
            if (printer.model === 'H2D') throw error('Use the complete per-filament and extruder mapping for H2D recipes.', 'FDM_MAPPING_REQUIRED', 400);
            if (singleColourPlateConfirmed !== true) throw error('Confirm that the entire plate should use one colour.', 'FDM_FILAMENT_CONFIRMATION_REQUIRED', 400);
            routing = inspected.filamentDefinitions.map(definition => routeFor(filamentSlot, definition.filamentIndex));
            if (routing[0].colourHex !== hex) throw error('The chosen slot colour changed. Refresh and verify it again.', 'FDM_FILAMENT_CHANGED', 400);
          } else {
            if (!Array.isArray(filamentRouting) || filamentRouting.length !== inspected.filamentCount
              || filamentRouting.some((entry, index) => entry?.filamentIndex !== index + 1)) {
              throw error('Choose an AMS slot for every filament declared in this file.', 'FDM_MAPPING_REQUIRED', 400);
            }
            routing = filamentRouting.map(entry => routeFor(entry, entry.filamentIndex));
            if (printer.model === 'H2D' && (!Array.isArray(recipe.extruderMapping)
              || recipe.extruderMapping.length !== inspected.filamentCount
              || recipe.extruderMapping.some((extruder, index) => ![0, 1].includes(extruder)
                || inspected.filamentDefinitions[index].extruder != null && inspected.filamentDefinitions[index].extruder !== extruder))) {
              throw error('Confirm the H2D physical extruder mapping for every file filament in its recipe.', 'FDM_MAPPING_REQUIRED', 400);
            }
          }
          Object.assign(selectedRecipe, { mode, sourceSha256: inspected.sourceSha256,
            filamentDefinitions: inspected.filamentDefinitions, filamentRouting: routing,
            filamentSlots: routing.map(({ amsId, slotId }) => ({ amsId, slotId })),
            filamentSlotVerified: true, ...(mode === 'single_colour' ? { singleColourPlateConfirmed: true } : {}) });
          if (mode === 'multi_colour') delete selectedRecipe.colourHex;
        }
        if (!loadedColourMatches(selectedRecipe, decode(printer.statusJson))) {
          throw error('The selected recipe feed does not report this loaded colour.', 'FDM_REVIEW_COLOUR', 400);
        }
        const review = { id: reviewId, printerId: id, cycleId: cycle, fingerprint: preview.fingerprint,
          queueItemId: itemId, componentKey, quantity: count, allocationQuantity, colour: choice.name, colourHex: hex,
          recipe: selectedRecipe, reviewedBy: text(userId), materialConfirmed: true, createdAt: at };
        db.prepare('INSERT INTO fdm_next_job_reviews(shop,id,printerId,cycleId,reviewJson,createdAt) VALUES(?,?,?,?,?,?)')
          .run(tenant, reviewId, id, cycle, encode(review), at);
        return review;
      }).immediate();
    },
    getFdmDashboard({ shop }) {
      const tenant = normalizeShop(shop), recipes = readRecipes(tenant);
      const progress = activeCards(tenant).map(row => cardProgress(tenant, row));
      const runs = db.prepare('SELECT * FROM fdm_runs WHERE shop = ? ORDER BY createdAt DESC,rowid DESC LIMIT 100').all(tenant).map(readRun);
      return { printers: db.prepare('SELECT * FROM fdm_printers WHERE shop = ? ORDER BY name,id').all(tenant).map(readPrinter),
        bridges: db.prepare('SELECT * FROM fdm_bridges WHERE shop=? ORDER BY createdAt,id').all(tenant).map(publicBridge),
        recipes, runs, activeRuns: runs.filter(run => run.state !== 'cleared'), recentRuns: runs,
        progress, unconfiguredItems: progress.filter(card => card.components.some(part => !part.isRework && part.remaining > 0
          && !recipes.some(recipe => recipeMatches(recipe, part))))
          .map(card => ({ ...card, reason: 'No enabled recipe matches one or more remaining parts.' })) };
    },
    reportFdmPrinter({ shop, printerId, status }) {
      const tenant = normalizeShop(shop), id = required(printerId, 'printer ID');
      if (!status || !TELEMETRY_STATES.has(status.state)) throw error('Invalid printer status.', 'FDM_INVALID', 400);
      const observed = new Date(status.observedAt || time());
      const age = clock() - observed.getTime();
      if (!Number.isFinite(age) || age < -5000 || age > telemetryMaxAgeMs) return { accepted: false, reason: 'stale', printer: readPrinter(printerRow(tenant, id)) };
      const normalized = { state: status.state, observedAt: observed.toISOString(), jobKey: text(status.jobKey, 255) || null };
      if (status.controllerAvailable != null && typeof status.controllerAvailable !== 'boolean') {
        throw error('Shared controller availability must be a boolean.', 'FDM_INVALID', 400);
      }
      if (status.controllerOwner != null && typeof status.controllerOwner !== 'string') {
        throw error('Shared controller owner must be a name.', 'FDM_INVALID', 400);
      }
      if (typeof status.controllerAvailable === 'boolean') normalized.controllerAvailable = status.controllerAvailable;
      if (Object.hasOwn(status, 'controllerOwner')) normalized.controllerOwner = safeErrorText(status.controllerOwner).slice(0, 80) || null;
      if (typeof status.dispatchEnabled === 'boolean') normalized.dispatchEnabled = status.dispatchEnabled;
      if (typeof status.uploadEnabled === 'boolean') normalized.uploadEnabled = status.uploadEnabled;
      for (const field of ['lanConnected', 'developerModeConfirmed', 'printingEnabled']) {
        if (!Object.hasOwn(status, field)) continue;
        if (typeof status[field] !== 'boolean') throw error('Printer connection capabilities must be boolean.', 'FDM_INVALID', 400);
        normalized[field] = status[field];
      }
      if (status.progress != null && Number.isFinite(Number(status.progress))) normalized.progress = Math.max(0, Math.min(100, Number(status.progress)));
      if (status.remainingSeconds != null && Number.isFinite(Number(status.remainingSeconds))) normalized.remainingSeconds = Math.max(0, Math.min(2678400, Number(status.remainingSeconds)));
      if (status.material != null) normalized.material = material(status.material);
      if (status.nozzleMm != null) normalized.nozzleMm = nozzle(status.nozzleMm);
      if (status.colourHex != null) normalized.colourHex = colourHex(status.colourHex);
      if (status.filamentFeeds != null) {
        if (!Array.isArray(status.filamentFeeds) || status.filamentFeeds.length > 32 || status.filamentFeeds.some(feed =>
          !whole(feed?.amsId) || !whole(feed?.slotId) || feed.amsId > 255 || feed.slotId > 255
          || feed.verified != null && typeof feed.verified !== 'boolean'
          || feed.observedAt != null && !Number.isFinite(Date.parse(feed.observedAt)))) {
          throw error('Loaded filament feeds need valid AMS and slot IDs.', 'FDM_INVALID', 400);
        }
        normalized.filamentFeeds = status.filamentFeeds.map(feed => ({ amsId: feed.amsId, slotId: feed.slotId,
          material: feed.material == null ? null : material(feed.material), colourHex: feed.colourHex == null ? null : colourHex(feed.colourHex),
          ...(typeof feed.verified === 'boolean' ? { verified: feed.verified } : {}),
          ...(feed.observedAt != null ? { observedAt: new Date(feed.observedAt).toISOString() } : {}) }));
      }
      return db.transaction(() => {
        const row = printerRow(tenant, id);
        if (!row) throw error('Printer not found.', 'FDM_NOT_FOUND', 404);
        const previous = decode(row.statusJson);
        if (Date.parse(previous.observedAt) >= observed.getTime()) return { accepted: false, reason: 'out_of_order', printer: readPrinter(row) };
        // Once a shared controller has reported an interlock, a legacy or
        // partial status frame cannot silently erase it. Single-app printers
        // that never report these fields retain their existing behaviour.
        for (const field of ['controllerAvailable', 'controllerOwner', 'lanConnected', 'developerModeConfirmed', 'printingEnabled']) {
          if (!Object.hasOwn(normalized, field) && Object.hasOwn(previous, field)) normalized[field] = previous[field];
        }
        const run = activeRun(tenant, id), timestamp = time();
        let cycleId = row.cycleId;
        const controlsPrinter = normalized.controllerAvailable !== false;
        if (controlsPrinter && run && normalized.jobKey === run.jobKey && !TERMINAL_RUNS.has(run.state)) {
          if (['printing', 'paused', 'finished', 'failed'].includes(normalized.state)) {
            const state = normalized.state === 'printing' ? 'running' : normalized.state;
            const terminal = state === 'finished' || state === 'failed';
            db.prepare("UPDATE fdm_runs SET state = ?, startedAt = COALESCE(startedAt,?), finishedAt = ?, error = CASE WHEN ? = 'failed' THEN error ELSE NULL END WHERE shop = ? AND id = ?")
              .run(state, timestamp, terminal ? timestamp : null, state, tenant, run.id);
            db.prepare("UPDATE fdm_commands SET status = ?,updatedAt = ?,error = CASE WHEN ? = 'failed' THEN error ELSE NULL END WHERE shop = ? AND runId = ? AND status != 'finished'")
              .run(terminal ? state : 'running', timestamp, state, tenant, run.id);
            if (terminal) cycleId = createId();
          }
        } else if (controlsPrinter && run && !TERMINAL_RUNS.has(run.state) && !awaitingStartIdentity(run, normalized) && (['printing', 'paused'].includes(normalized.state)
          || ['finished', 'failed'].includes(normalized.state) && normalized.jobKey !== run.clearanceJobKey)) {
          const message = 'Printer is running a different or unidentifiable job. Reconcile the pending print before continuing.';
          const state = run.state === 'queued' ? 'failed' : 'unknown';
          db.prepare('UPDATE fdm_runs SET state = ?,error = ?,finishedAt = ? WHERE shop = ? AND id = ?')
            .run(state, message, state === 'failed' ? timestamp : null, tenant, run.id);
          db.prepare('UPDATE fdm_commands SET status = ?,error = ?,updatedAt = ? WHERE shop = ? AND runId = ?')
            .run(state, message, timestamp, tenant, run.id);
          if (state === 'failed') cycleId = createId();
        }
        db.prepare('UPDATE fdm_printers SET statusJson = ?,cycleId = ?,updatedAt = ? WHERE shop = ? AND id = ?')
          .run(encode(normalized), cycleId, timestamp, tenant, id);
        return { accepted: true, printer: readPrinter(printerRow(tenant, id)) };
      }).immediate();
    },
    requestFdmSendNext(args) {
      return api.requestFdmClearAndNext({ ...args, dispatchMode: args.startAutomatically === true ? 'auto_start' : 'printer_screen', reviewId: null, clearOnly: false });
    },
    requestFdmStartUploaded({ shop, printerId, runId, expectedCycle, idempotencyKey, expectedFingerprint, filamentRouting, userId }) {
      const tenant = normalizeShop(shop), id = required(printerId, 'printer ID'), key = required(runId, 'run ID');
      const cycle = required(expectedCycle, 'printer cycle'), requestKey = required(idempotencyKey, 'request ID');
      return db.transaction(() => {
        const prior = db.prepare('SELECT * FROM fdm_start_requests WHERE shop=? AND idempotencyKey=?').get(tenant, requestKey)
          || db.prepare('SELECT * FROM fdm_start_requests WHERE shop=? AND runId=?').get(tenant, key);
        if (prior) {
          if (prior.printerId !== id || prior.runId !== key || prior.cycleId !== cycle) throw error('This start request belongs to another printer run.');
          return { ...decode(prior.resultJson), replayed: true };
        }
        const printer = printerRow(tenant, id), run = runRow(tenant, key);
        if (!printer || !run || run.printerId !== id || activeRun(tenant, id)?.id !== key) throw error('Uploaded printer job not found.', 'FDM_NOT_FOUND', 404);
        if (printer.cycleId !== cycle || run.state !== 'awaiting_start' || !run.uploadedFileName) throw error('This uploaded job changed. Refresh before starting it.', 'FDM_SEND_STALE');
        const preview = nextReview(tenant, printer).startUploaded;
        if (!expectedFingerprint || preview?.fingerprint !== expectedFingerprint) throw error('The job or reported filament changed. Refresh before starting it.', 'FDM_SEND_STALE');
        if (!preview.canStart) throw error(preview.blockReason, 'FDM_PRINTER_UNAVAILABLE');
        const allocationError = allocationBlock(run); if (allocationError) throw error(allocationError, 'FDM_START_BLOCKED');
        const original = decode(run.recipeJson), at = time();
        const recipe = { ...withStartRouting(original, original.selectedVariant, decode(printer.statusJson), filamentRouting, printer.model),
          startUploaded: true, startRequestedBy: text(userId), startRequestedAt: at };
        db.prepare("UPDATE fdm_runs SET recipeJson=?,state='queued',error=NULL WHERE shop=? AND id=?").run(encode(recipe), tenant, key);
        db.prepare("UPDATE fdm_commands SET status='pending',createdAt=?,claimedAt=NULL,updatedAt=?,error=NULL WHERE shop=? AND runId=?")
          .run(at, at, tenant, key);
        const command = readCommand(db.prepare('SELECT * FROM fdm_commands WHERE shop=? AND runId=?').get(tenant, key));
        const result = { requestId: createId(), dispatchMode: 'lan_start', run: readRun(runRow(tenant, key)), command,
          printer: readPrinter(printerRow(tenant, id)), replayed: false, message: 'Starting the uploaded job. Waiting for the printer to confirm printing.' };
        db.prepare('INSERT INTO fdm_start_requests(shop,idempotencyKey,printerId,runId,cycleId,resultJson,createdAt) VALUES(?,?,?,?,?,?,?)')
          .run(tenant, requestKey, id, key, cycle, encode(result), at);
        return result;
      }).immediate();
    },
    getFdmStartUploadedReceipt({ shop, printerId, runId, expectedCycle, idempotencyKey }) {
      const tenant = normalizeShop(shop), id = required(printerId, 'printer ID'), key = required(runId, 'run ID');
      const cycle = required(expectedCycle, 'printer cycle'), requestKey = required(idempotencyKey, 'request ID');
      const prior = db.prepare('SELECT * FROM fdm_start_requests WHERE shop=? AND idempotencyKey=?').get(tenant, requestKey)
        || db.prepare('SELECT * FROM fdm_start_requests WHERE shop=? AND runId=?').get(tenant, key);
      if (!prior) return null;
      if (prior.printerId !== id || prior.runId !== key || prior.cycleId !== cycle) throw error('This start request belongs to another printer run.');
      return { ...decode(prior.resultJson), replayed: true };
    },
    getFdmClearanceReceipt({ shop, printerId, expectedCycle, idempotencyKey }) {
      const tenant = normalizeShop(shop), id = required(printerId, 'printer ID'), cycle = required(expectedCycle, 'bed-clearance cycle');
      const key = required(idempotencyKey, 'request ID');
      const previous = db.prepare('SELECT * FROM fdm_clearance_requests WHERE shop=? AND idempotencyKey=?').get(tenant, key);
      if (previous && (previous.printerId !== id || previous.cycleId !== cycle)) throw error('This request ID belongs to another printer cycle.');
      const record = previous || db.prepare('SELECT * FROM fdm_clearance_requests WHERE shop=? AND printerId=? AND cycleId=?').get(tenant, id, cycle);
      return record ? { ...decode(record.resultJson), replayed: true } : null;
    },
    getFdmFailureReceipt(args) {
      return failureReceipt(failureRequest(args));
    },
    reportFdmRunFailure(args) {
      const value = failureRequest(args), { shop: tenant, printerId, runId, cycleId, request } = value;
      const operator = text(args.userId);
      if (!operator) throw error('An operator is required to record the print failure.', 'FDM_INVALID', 400);
      return db.transaction(() => {
        const previous = failureReceipt(value);
        if (previous) return previous;
        const printer = printerRow(tenant, printerId), failed = runRow(tenant, runId);
        if (!printer || !failed || failed.printerId !== printerId || activeRun(tenant, printerId)?.id !== runId) {
          throw error('The current printer run was not found.', 'FDM_NOT_FOUND', 404);
        }
        if (printer.cycleId !== cycleId) throw error('The printer bed cycle changed. Refresh before recording this failure.', 'FDM_STALE_CYCLE');
        const blockReason = failureBlock(printer);
        if (blockReason) throw error(blockReason, 'FDM_FAILURE_BLOCKED');
        if (failureBeforeStart(printer, failed) && request.goodQuantity !== 0) {
          throw error('This job failed before starting. Its recovered good quantity must be zero; the previous plate was already counted.', 'FDM_GOOD_QUANTITY_REQUIRED', 400);
        }
        if (request.goodQuantity > decode(failed.recipeJson).quantityPerPlate) {
          throw error('Good quantity cannot exceed this plate’s printed quantity.', 'FDM_GOOD_QUANTITY_REQUIRED', 400);
        }
        const timestamp = time();
        // Keep a failed outcome in history even though its reservation is now
        // cleared. Recovery never edits the old command back into a new start.
        db.prepare(`UPDATE fdm_runs SET failedAt=?,failedBy=?,failureReason=?,failureAction=?,
          finishedAt=COALESCE(finishedAt,?),error=? WHERE shop=? AND id=?`)
          .run(timestamp, operator, request.reason || null, request.action, timestamp,
            request.reason || 'Operator marked this print as failed.', tenant, runId);
        const assigned = clearRunOutput(tenant, failed, request.goodQuantity, timestamp, operator);
        db.prepare("UPDATE fdm_commands SET status='failed',error=?,updatedAt=? WHERE shop=? AND runId=?")
          .run('This print was marked failed and its output was reconciled by an operator.', timestamp, tenant, runId);
        let run = null, command = null;
        if (request.action === 'retry') {
          const proposed = retryFailedCandidate(tenant, printer, failed, assigned, request.allowSurplus);
          const retryId = createId(), commandId = createId();
          db.prepare(`INSERT INTO fdm_runs(shop,id,printerId,recipeId,recipeJson,state,jobKey,clearanceJobKey,createdBy,createdAt,retryOfRunId)
            VALUES(?,?,?,?,?,'queued',?,?,?,?,?)`).run(tenant, retryId, printerId, proposed.recipe.id, encode(proposed.recipe),
              retryId, decode(printer.statusJson).jobKey || null, operator, timestamp, runId);
          for (const allocation of proposed.allocations) db.prepare(`INSERT INTO fdm_run_allocations(shop,runId,queueItemId,componentKey,sku,quantity)
            VALUES(?,?,?,?,?,?)`).run(tenant, retryId, allocation.queueItemId, allocation.componentKey, allocation.sku, allocation.quantity);
          db.prepare(`INSERT INTO fdm_commands(shop,id,runId,printerId,bridgeId,status,createdAt,updatedAt)
            VALUES(?,?,?,?,?,'pending',?,?)`).run(tenant, commandId, retryId, printerId, printer.bridgeId, timestamp, timestamp);
          finishCardProgress(tenant, proposed.allocations.map(entry => entry.queueItemId), timestamp);
          run = readRun(runRow(tenant, retryId));
          command = readCommand(db.prepare('SELECT * FROM fdm_commands WHERE shop=? AND id=?').get(tenant, commandId));
        }
        // Consume this physical clearance for both choices. A future request
        // must use a fresh cycle, even if it arrived with another browser key.
        db.prepare('UPDATE fdm_printers SET cycleId=?,updatedAt=? WHERE shop=? AND id=?').run(createId(), timestamp, tenant, printerId);
        const result = { requestId: createId(), action: request.action,
          failedRun: readRun(runRow(tenant, runId)), run, command,
          printer: readPrinter(printerRow(tenant, printerId)), replayed: false,
          message: run ? 'Failure recorded. The same job is queued to print again on this printer.'
            : 'Failure recorded. Good parts were kept and the remaining parts are back in the print queue.' };
        db.prepare(`INSERT INTO fdm_failure_requests(shop,idempotencyKey,printerId,runId,cycleId,requestJson,resultJson,createdAt)
          VALUES(?,?,?,?,?,?,?,?)`).run(tenant, value.idempotencyKey, printerId, runId, cycleId, value.requestJson, encode(result), timestamp);
        return result;
      }).immediate();
    },
    requestFdmClearAndNext({ shop, printerId, expectedCycle, idempotencyKey, userId, goodQuantity, reviewId, bedClear, clearOnly = false,
      dispatchMode, recipeId, variantKey, expectedFingerprint, expectedUploadFingerprint, filamentRouting }) {
      const tenant = normalizeShop(shop), id = required(printerId, 'printer ID'), requestKey = required(idempotencyKey, 'request ID');
      const cycle = required(expectedCycle, 'bed-clearance cycle');
      const uploadOnly = dispatchMode === 'printer_screen';
      const automatic = dispatchMode === 'auto_start', compact = uploadOnly || automatic;
      return db.transaction(() => {
        const previous = db.prepare('SELECT * FROM fdm_clearance_requests WHERE shop = ? AND idempotencyKey = ?').get(tenant, requestKey);
        if (previous) {
          if (previous.printerId !== id || previous.cycleId !== cycle) throw error('This request ID belongs to another printer cycle.');
          return { ...decode(previous.resultJson), replayed: true };
        }
        const repeated = db.prepare('SELECT * FROM fdm_clearance_requests WHERE shop = ? AND printerId = ? AND cycleId = ?').get(tenant, id, cycle);
        if (repeated) return { ...decode(repeated.resultJson), replayed: true };
        const printer = printerRow(tenant, id);
        if (!printer) throw error('Printer not found.', 'FDM_NOT_FOUND', 404);
        if (printer.cycleId !== cycle) throw error('The printer bed cycle changed. Refresh before confirming it is clear.', 'FDM_STALE_CYCLE');
        const blockReason = uploadOnly ? uploadBlock(printer) : automatic ? automaticStartBlock(printer) : printerBlock(printer);
        if (blockReason) throw error(blockReason, 'FDM_PRINTER_UNAVAILABLE');
        const timestamp = time(), current = activeRun(tenant, id);
        let reviewed = null;
        if (compact) {
          const snapshot = nextReview(tenant, printer);
          if (expectedFingerprint && (automatic ? snapshot.startNext : snapshot.sendNext).fingerprint !== expectedFingerprint) {
            throw error('The next request changed. Refresh before sending its file.', 'FDM_SEND_STALE');
          }
        } else if (clearOnly === true) {
          if (bedClear !== true || !current || !['finished', 'failed'].includes(current.state)) {
            throw error('Confirm the bed is clear after a finished or failed run.', 'FDM_REVIEW_CONFIRMATION_REQUIRED', 400);
          }
        } else if (reviewId != null) {
          if (bedClear !== true) throw error('Confirm that this physical printer bed is clear.', 'FDM_REVIEW_CONFIRMATION_REQUIRED', 400);
          reviewed = reviewedCandidate(tenant, printer, required(reviewId, 'review ID'), cycle);
        } else if (dispatchTargets(tenant)[0]?.requiresReview) {
          throw error('Review the next order request’s recipe and colour before printing.', 'FDM_REVIEW_REQUIRED');
        }
        if (current) {
          if (current.state === 'failed' && goodQuantity == null && current.reconciledGoodQuantity == null) throw error('Enter how many good parts were recovered from the failed print, including zero.', 'FDM_GOOD_QUANTITY_REQUIRED', 400);
          const count = goodQuantity == null ? current.reconciledGoodQuantity ?? decode(current.recipeJson).quantityPerPlate : Number(goodQuantity);
          if (!whole(count) || count > decode(current.recipeJson).quantityPerPlate) throw error('Good quantity must be between zero and the plate quantity.', 'FDM_INVALID', 400);
          clearRunOutput(tenant, current, count, timestamp, userId);
        }
        const proposed = compact ? uploadCandidate(tenant, printer, { recipeId, variantKey, startAutomatically: automatic, filamentRouting,
          expectedFingerprint: expectedUploadFingerprint || (current?.state === 'failed' ? undefined : expectedFingerprint) })
          : clearOnly === true ? null : reviewed || candidates(tenant, printer);
        let run = null, command = null;
        if (proposed) {
          const runId = createId(), commandId = createId();
          const surplus = proposed.recipe.quantityPerPlate - proposed.allocations.reduce((sum, allocation) => sum + allocation.quantity, 0);
          const runRecipe = { ...proposed.recipe, ...(surplus > 0 ? { approvedSurplusQuantity: surplus } : {}) };
          db.prepare(`INSERT INTO fdm_runs (shop,id,printerId,recipeId,recipeJson,state,jobKey,clearanceJobKey,createdBy,createdAt)
            VALUES (?,?,?,?,?,'queued',?,?,?,?)`).run(tenant, runId, id, proposed.recipe.id, encode(runRecipe), runId,
              decode(printer.statusJson).jobKey || null, text(userId) || null, timestamp);
          for (const allocation of proposed.allocations) db.prepare(`INSERT INTO fdm_run_allocations
            (shop,runId,queueItemId,componentKey,sku,quantity) VALUES (?,?,?,?,?,?)`)
            .run(tenant, runId, allocation.queueItemId, allocation.componentKey, allocation.sku, allocation.quantity);
          db.prepare(`INSERT INTO fdm_commands (shop,id,runId,printerId,bridgeId,status,createdAt,updatedAt)
            VALUES (?,?,?,?,?,'pending',?,?)`).run(tenant, commandId, runId, id, printer.bridgeId, timestamp, timestamp);
          finishCardProgress(tenant, proposed.allocations.map(entry => entry.queueItemId), timestamp);
          run = readRun(runRow(tenant, runId));
          command = readCommand(db.prepare('SELECT * FROM fdm_commands WHERE shop = ? AND id = ?').get(tenant, commandId));
          if (proposed.reviewId) db.prepare('UPDATE fdm_next_job_reviews SET consumedAt=?,runId=? WHERE shop=? AND id=? AND consumedAt IS NULL')
            .run(timestamp, runId, tenant, proposed.reviewId);
        }
        // A no-work confirmation is also consumed. Work arriving later needs
        // another operator action, never an automatic start from an old click.
        if (!proposed) db.prepare('UPDATE fdm_printers SET cycleId = ?,updatedAt = ? WHERE shop = ? AND id = ?').run(createId(), timestamp, tenant, id);
        const result = { requestId: createId(), cycleId: cycle, run, command,
          ...(compact ? { dispatchMode: uploadOnly ? 'printer_screen' : 'lan_start' } : {}),
          ...(clearOnly === true ? { clearedOnly: true } : {}),
          printer: readPrinter(printerRow(tenant, id)), replayed: false,
          message: automatic ? proposed ? 'Job queued. The workshop Mac will send the file and start printing.' : 'Previous plate cleared. No next prepared job is waiting.'
            : uploadOnly ? proposed ? 'File queued for sending. Choose the filament and start it on the printer screen.'
            : 'Previous plate cleared. No next prepared file is waiting.'
            : proposed ? 'Bed clearance confirmed. One compatible print has been queued.' : 'Bed clearance confirmed. No compatible full plate is waiting.' };
        db.prepare('INSERT INTO fdm_clearance_requests (shop,id,printerId,cycleId,idempotencyKey,resultJson,createdAt) VALUES (?,?,?,?,?,?,?)')
          .run(tenant, result.requestId, id, cycle, requestKey, encode(result), timestamp);
        return result;
      }).immediate();
    },
    claimFdmCommand({ shop, bridgeId, workerId }) {
      const tenant = normalizeShop(shop), bridge = required(bridgeId, 'bridge ID'), worker = required(workerId, 'worker ID');
      return db.transaction(() => {
        const pending = db.prepare("SELECT * FROM fdm_commands WHERE shop = ? AND bridgeId = ? AND status = 'pending' ORDER BY createdAt,rowid").all(tenant, bridge);
        for (const command of pending) {
          const printer = printerRow(tenant, command.printerId), status = decode(printer.statusJson);
          const timestamp = time();
          if (clock() - Date.parse(command.createdAt) > commandMaxAgeMs) {
            const message = 'Bed clearance expired before the print request was claimed. Confirm the bed again.';
            db.prepare("UPDATE fdm_commands SET status='failed',error=?,updatedAt=? WHERE shop=? AND id=?").run(message, timestamp, tenant, command.id);
            db.prepare("UPDATE fdm_runs SET state='failed',finishedAt=?,error=? WHERE shop=? AND id=?").run(timestamp, message, tenant, command.runId);
            db.prepare('UPDATE fdm_printers SET cycleId=?,updatedAt=? WHERE shop=? AND id=?').run(createId(), timestamp, tenant, command.printerId);
            continue;
          }
          if (!printer.enabled || !fresh(status) || controllerBlock(status) || !['idle', 'finished', 'failed'].includes(status.state)) continue;
          const run = runRow(tenant, command.runId);
          const allocationError = allocationBlock(run);
          const recipe = decode(run.recipeJson), uploadOnly = recipe.dispatchMode === 'printer_screen';
          if (allocationError || !(uploadOnly ? status.uploadEnabled === true && uploadCompatible(recipe, printer) : compatible(recipe, printer))
            || (status.jobKey || null) !== run.clearanceJobKey) {
            const message = allocationError || 'The printer configuration or last job changed after bed clearance. Confirm its bed and settings again.';
            db.prepare("UPDATE fdm_commands SET status='failed',error=?,updatedAt=? WHERE shop=? AND id=?").run(message, timestamp, tenant, command.id);
            db.prepare("UPDATE fdm_runs SET state='failed',finishedAt=?,error=? WHERE shop=? AND id=?").run(timestamp, message, tenant, command.runId);
            db.prepare('UPDATE fdm_printers SET cycleId=?,updatedAt=? WHERE shop=? AND id=?').run(createId(), timestamp, tenant, command.printerId);
            continue;
          }
          const changed = db.prepare("UPDATE fdm_commands SET status='claimed',workerId=?,claimedAt=?,updatedAt=? WHERE shop=? AND id=? AND status='pending'")
            .run(worker, timestamp, timestamp, tenant, command.id);
          if (!changed.changes) continue;
          db.prepare("UPDATE fdm_runs SET state='claimed' WHERE shop=? AND id=? AND state='queued'").run(tenant, command.runId);
          return readCommand(db.prepare('SELECT * FROM fdm_commands WHERE shop=? AND id=?').get(tenant, command.id));
        }
        return null;
      }).immediate();
    },
    getFdmBridgeCommand(args) {
      return commandDetails(ownedCommand(args));
    },
    failFdmBridgePendingCommands({ shop, bridgeId, workerId }) {
      const tenant = normalizeShop(shop), bridge = required(bridgeId, 'bridge ID');
      required(workerId, 'worker ID');
      return db.transaction(() => {
        const connection = bridgeRow(tenant, bridge);
        if (!connection || connection.revokedAt) throw error('The bridge connection is not authorized.', 'FDM_BRIDGE_UNAUTHORIZED', 401);
        const pending = db.prepare(`SELECT c.* FROM fdm_commands c JOIN fdm_runs r ON r.shop=c.shop AND r.id=c.runId
          WHERE c.shop=? AND c.bridgeId=? AND c.status='pending' AND r.state='queued' ORDER BY c.createdAt,c.rowid`)
          .all(tenant, bridge);
        const timestamp = time(), message = 'Bridge restarted before command was claimed; confirm the bed again.';
        const commandIds = [], printerIds = [];
        for (const command of pending) {
          db.prepare("UPDATE fdm_commands SET status='failed',error=?,updatedAt=? WHERE shop=? AND id=? AND status='pending'")
            .run(message, timestamp, tenant, command.id);
          db.prepare("UPDATE fdm_runs SET state='failed',finishedAt=?,error=? WHERE shop=? AND id=? AND state='queued'")
            .run(timestamp, message, tenant, command.runId);
          db.prepare('UPDATE fdm_printers SET cycleId=?,updatedAt=? WHERE shop=? AND id=?')
            .run(createId(), timestamp, tenant, command.printerId);
          commandIds.push(command.id); printerIds.push(command.printerId);
        }
        // Failed runs keep their exact allocations until an operator explicitly
        // clears them. Restarting never credits, releases or reissues a plate.
        return { failedCount: commandIds.length, commandIds, printerIds };
      }).immediate();
    },
    listFdmBridgeCommands({ shop, bridgeId, workerId }) {
      const tenant = normalizeShop(shop), bridge = required(bridgeId, 'bridge ID'), worker = required(workerId, 'worker ID');
      const connection = bridgeRow(tenant, bridge);
      if (!connection || connection.revokedAt) throw error('The bridge connection is not authorized.', 'FDM_BRIDGE_UNAUTHORIZED', 401);
      return db.prepare(`SELECT c.* FROM fdm_commands c JOIN fdm_runs r ON r.shop=c.shop AND r.id=c.runId
        WHERE c.shop=? AND c.bridgeId=? AND c.workerId=? AND r.state != 'cleared'
        AND c.status IN ('claimed','sent','unknown','running','uploaded') ORDER BY c.createdAt,c.rowid`)
        .all(tenant, bridge, worker).map(commandDetails);
    },
    validateFdmCommandForStart(args) {
      const command = ownedCommand(args), blockReason = startBlock(command);
      if (blockReason) throw error(blockReason, 'FDM_START_BLOCKED');
      return commandDetails(command);
    },
    markFdmCommand({ shop, id, workerId, status, jobKey, fileName, confirmationTimeoutMs, error: message }) {
      const tenant = normalizeShop(shop), commandId = required(id, 'command ID'), worker = required(workerId, 'worker ID');
      if (!['sent', 'running', 'failed', 'unknown', 'uploaded'].includes(status)) throw error('Invalid command result.', 'FDM_INVALID', 400);
      if (status === 'sent' && confirmationTimeoutMs != null
        && (!Number.isSafeInteger(confirmationTimeoutMs) || confirmationTimeoutMs < 10000 || confirmationTimeoutMs > 600000)) {
        throw error('Printer confirmation timeout must be between 10 seconds and 10 minutes.', 'FDM_INVALID', 400);
      }
      return db.transaction(() => {
        const command = db.prepare('SELECT * FROM fdm_commands WHERE shop=? AND id=?').get(tenant, commandId);
        if (!command) throw error('Print command not found.', 'FDM_NOT_FOUND', 404);
        if (command.workerId !== worker || command.status === 'pending') throw error('This worker does not own the print command.', 'FDM_COMMAND_OWNER');
        const run = runRow(tenant, command.runId);
        const uploadOnly = decode(run.recipeJson)?.dispatchMode === 'printer_screen';
        if (status === 'uploaded') {
          const name = String(fileName || '');
          const named = /^airtac-[A-Za-z0-9._-]{1,60}--/.test(name) && name.endsWith(`--${run.id}.gcode.3mf`);
          if (!uploadOnly || !/^[A-Za-z0-9._-]{1,160}\.gcode\.3mf$/.test(name)
            || !(name === `airtac-${run.id}.gcode.3mf` || named) || jobKey != null && jobKey !== run.id
            || run.uploadedFileName && run.uploadedFileName !== name) {
            throw error('The uploaded file does not match this printer-screen request.', 'FDM_UPLOAD_INVALID', 400);
          }
          const at = time();
          db.prepare('UPDATE fdm_runs SET uploadedFileName=?,uploadedAt=COALESCE(uploadedAt,?) WHERE shop=? AND id=?').run(name, at, tenant, run.id);
          if (['claimed', 'awaiting_start'].includes(run.state)) {
            db.prepare("UPDATE fdm_runs SET state='awaiting_start' WHERE shop=? AND id=?").run(tenant, run.id);
            db.prepare("UPDATE fdm_commands SET status='uploaded',updatedAt=? WHERE shop=? AND id=?").run(at, tenant, commandId);
          }
          return readCommand(db.prepare('SELECT * FROM fdm_commands WHERE shop=? AND id=?').get(tenant, commandId));
        }
        if (uploadOnly && ['sent', 'running'].includes(status)) {
          throw error('Start this file on the printer screen. Matching printer telemetry confirms printing.', 'FDM_PRINTER_SCREEN_ONLY', 400);
        }
        if (TERMINAL_RUNS.has(run.state)) return readCommand(command);
        if (status === 'unknown' && ['running', 'paused'].includes(run.state)) {
          const printerStatus = decode(printerRow(tenant, command.printerId).statusJson);
          if (fresh(printerStatus) && printerStatus.controllerAvailable !== false
            && printerStatus.jobKey === run.jobKey && ['printing', 'paused'].includes(printerStatus.state)) {
            // A timeout/callback can finish after an independent status poll
            // already confirmed this exact job. Keep that stronger evidence.
            return readCommand(command);
          }
        }
        if (status === 'sent' && ['running', 'paused', 'unknown'].includes(run.state)) {
          // A late send acknowledgement may identify the printer's filename,
          // but cannot establish that an uncertain command actually started.
          if (run.state === 'unknown' && text(jobKey, 255)) db.prepare('UPDATE fdm_runs SET jobKey=? WHERE shop=? AND id=?')
            .run(text(jobKey, 255), tenant, run.id);
          return readCommand(command);
        }
        const timestamp = time(), nextKey = text(jobKey, 255) || run.jobKey;
        if (status === 'sent') {
          db.prepare(`UPDATE fdm_runs SET confirmationStartedAt=COALESCE(confirmationStartedAt,?),
            confirmationDeadlineAt=COALESCE(confirmationDeadlineAt,?) WHERE shop=? AND id=?`)
            .run(timestamp, new Date(clock() + (confirmationTimeoutMs ?? 180000)).toISOString(), tenant, run.id);
        }
        db.prepare('UPDATE fdm_commands SET status=?,updatedAt=?,error=? WHERE shop=? AND id=?')
          .run(status, timestamp, safeErrorText(message) || null, tenant, commandId);
        db.prepare('UPDATE fdm_runs SET state=?,jobKey=?,startedAt=COALESCE(startedAt,?),finishedAt=?,error=? WHERE shop=? AND id=?')
          .run(status, nextKey, status === 'running' ? timestamp : null, status === 'failed' ? timestamp : null,
            safeErrorText(message) || null, tenant, run.id);
        if (status === 'failed') db.prepare('UPDATE fdm_printers SET cycleId=?,updatedAt=? WHERE shop=? AND id=?').run(createId(), timestamp, tenant, command.printerId);
        return readCommand(db.prepare('SELECT * FROM fdm_commands WHERE shop=? AND id=?').get(tenant, commandId));
      }).immediate();
    },
    resolveFdmUnknownRun({ shop, printerId, runId, resolution, goodQuantity, userId }) {
      const tenant = normalizeShop(shop), printerKey = required(printerId, 'printer ID'), key = required(runId, 'run ID');
      const operator = text(userId);
      if (!operator || !['not_started', 'printed'].includes(resolution)) throw error('An operator and explicit print outcome are required.', 'FDM_INVALID', 400);
      return db.transaction(() => {
        const row = printerRow(tenant, printerKey), run = runRow(tenant, key);
        if (!row || !run || run.printerId !== printerKey) throw error('Printer run not found.', 'FDM_NOT_FOUND', 404);
        const count = resolution === 'not_started' ? 0 : Number(goodQuantity);
        if ((resolution === 'not_started' && goodQuantity != null && Number(goodQuantity) !== 0)
          || !whole(count) || count > decode(run.recipeJson).quantityPerPlate || resolution === 'printed' && goodQuantity == null) {
          throw error('Confirm the exact good quantity from zero to the plate quantity.', 'FDM_GOOD_QUANTITY_REQUIRED', 400);
        }
        if (run.reconciledAt) {
          if (run.reconciliationResolution !== resolution || run.reconciledGoodQuantity !== count) throw error('This uncertain run has already been reconciled.');
          return { run: readRun(run), printer: readPrinter(row), replayed: true };
        }
        if (run.state !== 'unknown' || activeRun(tenant, printerKey)?.id !== key) throw error('Only the current uncertain printer run can be reconciled.');
        const status = decode(row.statusJson);
        const controllerError = controllerBlock(status);
        if (controllerError) throw error(controllerError, 'FDM_PRINTER_UNAVAILABLE');
        if (!fresh(status) || !(status.state === 'idle' || ['finished', 'failed'].includes(status.state) && status.jobKey === run.jobKey)) {
          throw error('Confirm the printer is freshly idle, or that its stopped job matches this run, before reconciling it.', 'FDM_PRINTER_UNAVAILABLE');
        }
        const timestamp = time(), state = resolution === 'printed' ? 'finished' : 'failed';
        db.prepare(`UPDATE fdm_runs SET state=?,finishedAt=?,reconciledAt=?,reconciledBy=?,reconciliationResolution=?,reconciledGoodQuantity=?
          WHERE shop=? AND id=?`).run(state, timestamp, timestamp, operator, resolution, count, tenant, key);
        db.prepare('UPDATE fdm_commands SET status=?,updatedAt=? WHERE shop=? AND runId=?').run(state, timestamp, tenant, key);
        db.prepare('UPDATE fdm_printers SET cycleId=?,updatedAt=? WHERE shop=? AND id=?').run(createId(), timestamp, tenant, printerKey);
        return { run: readRun(runRow(tenant, key)), printer: readPrinter(printerRow(tenant, printerKey)), replayed: false };
      }).immediate();
    },
    getFdmReservations({ shop }) {
      const tenant = normalizeShop(shop);
      const rows = db.prepare(`SELECT DISTINCT a.queueItemId,r.id AS runId,r.printerId,r.state
        FROM fdm_run_allocations a JOIN fdm_runs r ON r.shop=a.shop AND r.id=a.runId
        WHERE a.shop=? AND r.state != 'cleared'`).all(tenant);
      const result = {};
      for (const row of rows) {
        if (!result[row.queueItemId]) result[row.queueItemId] = { runIds: [], printerIds: [], managed: true };
        result[row.queueItemId].runIds.push(row.runId);
        if (!result[row.queueItemId].printerIds.includes(row.printerId)) result[row.queueItemId].printerIds.push(row.printerId);
      }
      return result;
    },
    getFdmProgress({ shop, id }) {
      const tenant = normalizeShop(shop);
      const row = db.prepare("SELECT * FROM print_queue_items WHERE shop=? AND id=? AND queueKey='fdm' AND removedAt IS NULL").get(tenant, Number(id));
      return row ? cardProgress(tenant, row) : null;
    },
    completeFdmManualRework({ shop, id, userId }) {
      const tenant = normalizeShop(shop), key = Number(id), operator = text(userId);
      if (!operator) throw error('An operator is required to confirm rework completion.', 'FDM_INVALID', 400);
      return db.transaction(() => {
        const row = db.prepare("SELECT * FROM print_queue_items WHERE shop=? AND id=? AND queueKey='fdm' AND removedAt IS NULL")
          .get(tenant, key);
        if (!row) throw error('FDM queue card not found.', 'FDM_NOT_FOUND', 404);
        const progress = cardProgress(tenant, row);
        if (progress.complete && progress.components.some(part => part.manualGood > 0)) return { progress, replayed: true };
        if (!progress.manualReworkCompletionAllowed) throw error('Only outstanding rework parts can be confirmed after all printer allocations are cleared and ordinary parts are complete.', 'FDM_REWORK_NOT_READY');
        const timestamp = time();
        for (const part of progress.components.filter(part => part.outstanding > 0)) {
          db.prepare(`INSERT INTO fdm_manual_rework_completions(shop,queueItemId,componentKey,sku,quantity,completedBy,completedAt)
            VALUES(?,?,?,?,?,?,?)`).run(tenant, key, part.componentKey, part.sku, part.outstanding, operator, timestamp);
        }
        db.prepare("UPDATE print_queue_items SET stageKey='complete',completedAt=?,updatedAt=? WHERE shop=? AND id=?")
          .run(timestamp, timestamp, tenant, key);
        return { progress: cardProgress(tenant, { ...row, stageKey: 'complete' }), replayed: false };
      }).immediate();
    },
    assertFdmQueueItemUnallocated({ shop, id }) {
      const tenant = normalizeShop(shop);
      const exists = db.prepare(`SELECT 1 FROM fdm_run_allocations a JOIN fdm_runs r ON r.shop=a.shop AND r.id=a.runId
        WHERE a.shop=? AND a.queueItemId=? AND (r.state != 'cleared' OR a.goodQuantity > 0) LIMIT 1`).get(tenant, Number(id));
      const manual = db.prepare('SELECT 1 FROM fdm_manual_rework_completions WHERE shop=? AND queueItemId=? LIMIT 1').get(tenant, Number(id));
      if (exists || manual) throw error('This FDM card has allocated or completed print quantities. Reconcile its printer work before changing the card.', 'FDM_QUEUE_ALLOCATED');
    },
  };
  return api;
}

module.exports = { createFdmDispatchStore };
