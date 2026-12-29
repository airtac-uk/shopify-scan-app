// sessionsStore.js (better-sqlite3 version)
const Database = require('better-sqlite3');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const { createOrderSummaryStore } = require('./orderPageSummaryService');
const { createPrintOrientationRequestStore } = require('./printOrientationRequests');
const { getPrintOrientationDemand } = require('./printOrientationDemand');
const { createPreformProjectStore } = require('./preformProjects');
const { isCustomPreformFile } = require('./preformFilePreflight');
const { createFuseTrackingStore } = require('./fuseTrackingStore');
const { createPreformComponentChoicesStore } = require('./preformComponentChoicesStore');
const { createPreformQueueRequirementsStore } = require('./preformQueueRequirementsStore');
const { createPreformTaskStore } = require('./preformTasks');
const { createPrintQueueUploadStore } = require('./printQueueUploads');
const { createSecondaryLocationStore } = require('./secondaryLocations');
const { createPartStageNoteStore } = require('./partStageNotes');
const { createFdmDispatchStore } = require('./fdmDispatchStore');
const { createFdmLookaheadStore } = require('./fdmLookaheadStore');

const PRINTED_PROTOTYPE_RETENTION_MS = 48 * 60 * 60 * 1000;

function resolveSessionDbPath() {
  const configuredPath = String(process.env.SESSION_DB || '').trim();
  if (!configuredPath) return path.resolve(__dirname, './db/sessions.db');
  return path.isAbsolute(configuredPath)
    ? configuredPath
    : path.resolve(__dirname, configuredPath);
}

const dbPath = resolveSessionDbPath();

// Ensure DB folder exists
if (!fs.existsSync(path.dirname(dbPath))) {
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
}

// Open database
const db = new Database(dbPath);
const printOrientationRequestStore = createPrintOrientationRequestStore(db, {
  getDemand: ({ shop, partFileRequirements }) => {
    const { getPrintQueueOrientationKeys, getPendingPreformProjectParts } = require('./preformBuildService');
    return getPrintOrientationDemand({ db, shop, partFileRequirements,
      getQueueOrientationKeys: getPrintQueueOrientationKeys, getPendingParts: getPendingPreformProjectParts,
      getComponentSelections: args => preformProjectStore.getPreformQueueItemComponentSelections(args) });
  },
});
const preformProjectStore = createPreformProjectStore(db);
const preformComponentChoicesStore = createPreformComponentChoicesStore(db);
const preformQueueRequirementsStore = createPreformQueueRequirementsStore(db);
const preformTaskStore = createPreformTaskStore(db);
const printQueueUploadStore = createPrintQueueUploadStore(db);
const secondaryLocationStore = createSecondaryLocationStore(db);
const partStageNoteStore = createPartStageNoteStore(db);
const fdmDispatchStore = createFdmDispatchStore(db, {
  getAwaitingParts: ({ shop }) => module.exports.getAwaitingPartsSummary({ shop, typeGroup: 'FDM' }).items,
  getLookaheadDemand: (args) => module.exports.getFdmLookaheadDemand(args),
  getLookaheadQueueAllowance: (args) => module.exports.getFdmLookaheadQueueAllowance(args),
  getLookaheadQueueAllowances: (args) => module.exports.getFdmLookaheadQueueAllowances(args),
  getPrintRequestSources: (args) => module.exports.getFdmPrintRequestSources(args),
});
const fdmLookaheadStore = createFdmLookaheadStore(db, {
  createQueueItems: (args) => module.exports.addPrintQueueItems(args),
});
console.log('Better-SQLite3 DB connected at', dbPath);

function normalizePrintQueueKey(value) {
  const normalized = String(value || '').trim().toLowerCase();
  return normalized === 'fdm' ? 'fdm' : 'sls';
}

function assertFdmLookaheadTargetEditable({ shop, id }) {
  if (fdmLookaheadStore.isFdmLookaheadQueueItem({ shop, id })) {
    throw Object.assign(new Error('Order lookahead manages this card’s required quantity. Refresh the lookahead after changing the order, or close an unused remainder when offered.'),
      { code: 'FDM_LOOKAHEAD_MANAGED', status: 409 });
  }
}

function normalizeOrderFlowExceptionStack(value) {
  const normalized = String(value || '').trim().toLowerCase();
  if (normalized === 'wholesale') return 'wholesale';
  if (normalized === 'proto' || normalized === 'prototype') return 'proto';
  return 'snoozed';
}

// Create table if not exists
db.prepare(`
  CREATE TABLE IF NOT EXISTS sessions (
    shop TEXT PRIMARY KEY,
    accessToken TEXT,
    scope TEXT,
    isOnline INTEGER,
    expires TEXT,
    associatedUser TEXT
  )
`).run();

db.prepare(`
  CREATE TABLE IF NOT EXISTS waiting_qc_events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    barcode TEXT NOT NULL,
    staff TEXT NOT NULL,
    createdAt TEXT NOT NULL
  )
`).run();

db.prepare(`
  CREATE INDEX IF NOT EXISTS idx_waiting_qc_events_barcode_createdAt
  ON waiting_qc_events (barcode, createdAt DESC, id DESC)
`).run();

db.prepare(`
  CREATE TABLE IF NOT EXISTS qc_fail_reasons (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    shop TEXT NOT NULL,
    barcode TEXT NOT NULL,
    orderId TEXT,
    orderNumber TEXT,
    sku TEXT NOT NULL,
    reason TEXT NOT NULL,
    reportedBy TEXT,
    builtBy TEXT,
    createdAt TEXT NOT NULL
  )
`).run();

db.prepare(`
  CREATE INDEX IF NOT EXISTS idx_qc_fail_reasons_shop_barcode_createdAt
  ON qc_fail_reasons (shop, barcode, createdAt DESC, id DESC)
`).run();

db.prepare(`
  CREATE INDEX IF NOT EXISTS idx_qc_fail_reasons_shop_order_createdAt
  ON qc_fail_reasons (shop, orderId, createdAt DESC, id DESC)
`).run();

db.prepare(`
  CREATE TABLE IF NOT EXISTS wholesale_build_progress (
    shop TEXT NOT NULL,
    barcode TEXT NOT NULL,
    itemKey TEXT NOT NULL,
    scannedQty INTEGER NOT NULL,
    updatedAt TEXT NOT NULL,
    PRIMARY KEY (shop, barcode, itemKey)
  )
`).run();

db.prepare(`
  CREATE INDEX IF NOT EXISTS idx_wholesale_build_progress_shop_barcode
  ON wholesale_build_progress (shop, barcode)
`).run();

db.prepare(`
  CREATE TABLE IF NOT EXISTS pick_list_picked_progress (
    shop TEXT NOT NULL,
    barcode TEXT NOT NULL,
    rowKey TEXT NOT NULL,
    pickedCount INTEGER NOT NULL,
    updatedAt TEXT NOT NULL,
    PRIMARY KEY (shop, barcode, rowKey)
  )
`).run();

db.prepare(`
  CREATE INDEX IF NOT EXISTS idx_pick_list_picked_progress_shop_barcode
  ON pick_list_picked_progress (shop, barcode)
`).run();

db.prepare(`
  CREATE TABLE IF NOT EXISTS verify_order_progress (
    shop TEXT NOT NULL,
    barcode TEXT NOT NULL,
    itemKey TEXT NOT NULL,
    scannedQty INTEGER NOT NULL,
    updatedAt TEXT NOT NULL,
    PRIMARY KEY (shop, barcode, itemKey)
  )
`).run();

db.prepare(`
  CREATE INDEX IF NOT EXISTS idx_verify_order_progress_shop_barcode
  ON verify_order_progress (shop, barcode)
`).run();

db.prepare(`
  CREATE TABLE IF NOT EXISTS qc_order_progress (
    shop TEXT NOT NULL,
    barcode TEXT NOT NULL,
    itemKey TEXT NOT NULL,
    passedQty INTEGER NOT NULL,
    failedQty INTEGER NOT NULL,
    updatedAt TEXT NOT NULL,
    PRIMARY KEY (shop, barcode, itemKey)
  )
`).run();

db.prepare(`
  CREATE INDEX IF NOT EXISTS idx_qc_order_progress_shop_barcode
  ON qc_order_progress (shop, barcode)
`).run();

db.prepare(`
  CREATE TABLE IF NOT EXISTS wholesale_build_events (
    shop TEXT NOT NULL,
    barcode TEXT NOT NULL,
    orderId TEXT,
    orderNumber TEXT,
    staff TEXT,
    createdAt TEXT NOT NULL,
    PRIMARY KEY (shop, barcode)
  )
`).run();

const orderSummaryStore = createOrderSummaryStore(db);

db.prepare(`
  CREATE TABLE IF NOT EXISTS builder_time_sessions (
    shop TEXT NOT NULL,
    sessionId TEXT NOT NULL,
    barcode TEXT NOT NULL,
    orderId TEXT,
    orderNumber TEXT,
    itemKey TEXT NOT NULL,
    itemLabel TEXT,
    sku TEXT,
    staff TEXT,
    startedAt TEXT NOT NULL,
    lastSeenAt TEXT NOT NULL,
    endedAt TEXT,
    elapsedMs INTEGER NOT NULL DEFAULT 0,
    stopReason TEXT,
    PRIMARY KEY (shop, sessionId)
  )
`).run();

db.prepare(`
  CREATE INDEX IF NOT EXISTS idx_builder_time_sessions_shop_barcode
  ON builder_time_sessions (shop, barcode, startedAt DESC)
`).run();

db.prepare(`
  CREATE INDEX IF NOT EXISTS idx_builder_time_sessions_shop_started
  ON builder_time_sessions (shop, startedAt DESC)
`).run();

db.prepare(`
  CREATE INDEX IF NOT EXISTS idx_builder_time_sessions_shop_active
  ON builder_time_sessions (shop, endedAt, lastSeenAt DESC)
`).run();

db.prepare(`
  CREATE TABLE IF NOT EXISTS order_trackers (
    shop TEXT NOT NULL,
    orderId TEXT NOT NULL,
    barcode TEXT NOT NULL,
    orderNumber TEXT NOT NULL,
    publicToken TEXT NOT NULL UNIQUE,
    currentStageKey TEXT NOT NULL,
    currentStageLabel TEXT NOT NULL,
    currentStageDescription TEXT NOT NULL,
    currentStageTone TEXT NOT NULL,
    currentStageProgress REAL NOT NULL,
    currentStageIsTerminal INTEGER NOT NULL,
    workflowStatus TEXT,
    orderCreatedAt TEXT,
    lineItemsJson TEXT NOT NULL,
    updatedAt TEXT NOT NULL,
    lastEventAt TEXT NOT NULL,
    PRIMARY KEY (shop, orderId)
  )
`).run();

db.prepare(`
  CREATE INDEX IF NOT EXISTS idx_order_trackers_publicToken
  ON order_trackers (publicToken)
`).run();

db.prepare(`
  CREATE INDEX IF NOT EXISTS idx_order_trackers_shop_barcode
  ON order_trackers (shop, barcode)
`).run();

db.prepare(`
  CREATE INDEX IF NOT EXISTS idx_order_trackers_shop_stage_last_event
  ON order_trackers (shop, currentStageKey, currentStageIsTerminal, lastEventAt ASC)
`).run();

db.prepare(`
  CREATE INDEX IF NOT EXISTS idx_order_trackers_shop_updated
  ON order_trackers (shop, updatedAt DESC)
`).run();

db.prepare(`
  CREATE TABLE IF NOT EXISTS order_tracker_events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    shop TEXT NOT NULL,
    orderId TEXT NOT NULL,
    stageKey TEXT NOT NULL,
    stageLabel TEXT NOT NULL,
    stageDescription TEXT NOT NULL,
    sourceTag TEXT,
    staff TEXT,
    createdAt TEXT NOT NULL
  )
`).run();

db.prepare(`
  CREATE INDEX IF NOT EXISTS idx_order_tracker_events_shop_order_createdAt
  ON order_tracker_events (shop, orderId, createdAt ASC, id ASC)
`).run();

db.prepare(`
  CREATE INDEX IF NOT EXISTS idx_order_tracker_events_shop_stage_createdAt
  ON order_tracker_events (shop, stageKey, createdAt DESC, id DESC)
`).run();

const orderTrackerEventColumns = db.prepare(`
  PRAGMA table_info(order_tracker_events)
`).all();

if (!orderTrackerEventColumns.some((column) => column?.name === 'staff')) {
  db.prepare(`
    ALTER TABLE order_tracker_events
    ADD COLUMN staff TEXT
  `).run();
}

db.prepare(`
  CREATE TABLE IF NOT EXISTS awaiting_parts_items (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    shop TEXT NOT NULL,
    orderId TEXT NOT NULL,
    orderNumber TEXT NOT NULL,
    partSku TEXT NOT NULL,
    partTypeRaw TEXT NOT NULL,
    partTypeGroup TEXT NOT NULL,
    quantity INTEGER NOT NULL,
    reportedBy TEXT,
    createdAt TEXT NOT NULL,
    updatedAt TEXT NOT NULL,
    resolvedAt TEXT
  )
`).run();

db.prepare(`
  CREATE INDEX IF NOT EXISTS idx_awaiting_parts_items_shop_open
  ON awaiting_parts_items (shop, resolvedAt, partTypeGroup, partSku, createdAt)
`).run();

db.prepare(`
  CREATE UNIQUE INDEX IF NOT EXISTS idx_awaiting_parts_items_open_unique
  ON awaiting_parts_items (shop, orderId, partSku)
  WHERE resolvedAt IS NULL
`).run();

db.prepare(`
  CREATE TABLE IF NOT EXISTS order_flow_snoozes (
    shop TEXT NOT NULL,
    issueKey TEXT NOT NULL,
    orderId TEXT,
    orderNumber TEXT,
    issueType TEXT,
    stageKey TEXT,
    reason TEXT,
    snoozedBy TEXT,
    snoozedAt TEXT NOT NULL,
    stack TEXT NOT NULL DEFAULT 'snoozed',
    deletedBy TEXT,
    deletedAt TEXT,
    PRIMARY KEY (shop, issueKey)
  )
`).run();

const orderFlowSnoozeColumns = db.prepare(`
  PRAGMA table_info(order_flow_snoozes)
`).all();

if (!orderFlowSnoozeColumns.some((column) => column?.name === 'deletedBy')) {
  db.prepare(`
    ALTER TABLE order_flow_snoozes
    ADD COLUMN deletedBy TEXT
  `).run();
}

if (!orderFlowSnoozeColumns.some((column) => column?.name === 'deletedAt')) {
  db.prepare(`
    ALTER TABLE order_flow_snoozes
    ADD COLUMN deletedAt TEXT
  `).run();
}

if (!orderFlowSnoozeColumns.some((column) => column?.name === 'stack')) {
  db.prepare(`
    ALTER TABLE order_flow_snoozes
    ADD COLUMN stack TEXT NOT NULL DEFAULT 'snoozed'
  `).run();
}

db.prepare(`
  CREATE INDEX IF NOT EXISTS idx_order_flow_snoozes_shop_snoozedAt
  ON order_flow_snoozes (shop, snoozedAt DESC)
`).run();

db.prepare(`
  CREATE INDEX IF NOT EXISTS idx_order_flow_snoozes_shop_stack_snoozedAt
  ON order_flow_snoozes (shop, stack, snoozedAt DESC)
`).run();

db.prepare(`
  CREATE TABLE IF NOT EXISTS print_queue_items (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    shop TEXT NOT NULL,
    queueKey TEXT NOT NULL DEFAULT 'sls',
    sourceType TEXT NOT NULL,
    sku TEXT,
    rootSku TEXT,
    parentSku TEXT,
    title TEXT NOT NULL,
    typeRaw TEXT,
    location TEXT,
    quantity INTEGER NOT NULL,
    rsq INTEGER,
    stageKey TEXT NOT NULL,
    childItemsJson TEXT,
    customFileName TEXT,
    customFileUrl TEXT,
    notes TEXT,
    createdBy TEXT,
    createdAt TEXT NOT NULL,
    updatedAt TEXT NOT NULL,
    preDyeAt TEXT,
    completedAt TEXT,
    putAwayAt TEXT,
    removedAt TEXT,
    removedBy TEXT
  )
`).run();

const printQueueItemColumns = db.prepare(`
  PRAGMA table_info(print_queue_items)
`).all();

if (!printQueueItemColumns.some((column) => column?.name === 'isRework')) {
  db.prepare('ALTER TABLE print_queue_items ADD COLUMN isRework INTEGER NOT NULL DEFAULT 0').run();
}

if (!printQueueItemColumns.some((column) => column?.name === 'requiresModelFile')) {
  db.prepare('ALTER TABLE print_queue_items ADD COLUMN requiresModelFile INTEGER NOT NULL DEFAULT 1').run();
}

if (!printQueueItemColumns.some((column) => column?.name === 'putAwayAt')) {
  db.prepare(`
    ALTER TABLE print_queue_items
    ADD COLUMN putAwayAt TEXT
  `).run();
}

if (!printQueueItemColumns.some((column) => column?.name === 'childItemsJson')) {
  db.prepare(`
    ALTER TABLE print_queue_items
    ADD COLUMN childItemsJson TEXT
  `).run();
}

if (!printQueueItemColumns.some((column) => column?.name === 'location')) {
  db.prepare(`
    ALTER TABLE print_queue_items
    ADD COLUMN location TEXT
  `).run();
}

if (!printQueueItemColumns.some((column) => column?.name === 'removedAt')) {
  db.prepare(`
    ALTER TABLE print_queue_items
    ADD COLUMN removedAt TEXT
  `).run();
}

if (!printQueueItemColumns.some((column) => column?.name === 'removedBy')) {
  db.prepare(`
    ALTER TABLE print_queue_items
    ADD COLUMN removedBy TEXT
  `).run();
}

if (!printQueueItemColumns.some((column) => column?.name === 'queueKey')) {
  db.prepare(`
    ALTER TABLE print_queue_items
    ADD COLUMN queueKey TEXT NOT NULL DEFAULT 'sls'
  `).run();
}

db.prepare(`
  UPDATE print_queue_items
  SET queueKey = 'sls'
  WHERE queueKey IS NULL OR TRIM(queueKey) = ''
`).run();

db.prepare(`
  UPDATE print_queue_items
  SET stageKey = 'in_build'
  WHERE queueKey = 'fdm'
    AND stageKey IN ('pre_dye', 'post_dye')
    AND removedAt IS NULL
`).run();

if (!printQueueItemColumns.some(column => column.name === 'preDyeAt')) {
  db.transaction(() => {
    db.exec('ALTER TABLE print_queue_items ADD COLUMN preDyeAt TEXT');
    // For existing cards the last edit is a conservative estimate of entry.
    db.exec(`UPDATE print_queue_items SET preDyeAt = updatedAt
      WHERE queueKey = 'sls' AND stageKey = 'pre_dye' AND removedAt IS NULL AND putAwayAt IS NULL`);
  })();
}

db.exec(`CREATE INDEX IF NOT EXISTS idx_print_queue_pre_dye ON print_queue_items(julianday(preDyeAt))
  WHERE queueKey = 'sls' AND stageKey = 'pre_dye' AND removedAt IS NULL AND putAwayAt IS NULL`);

db.prepare(`
  CREATE INDEX IF NOT EXISTS idx_print_queue_items_shop_stage
  ON print_queue_items (shop, queueKey, stageKey, updatedAt DESC)
`).run();

db.prepare(`
  CREATE INDEX IF NOT EXISTS idx_print_queue_items_shop_open
  ON print_queue_items (shop, queueKey, completedAt, updatedAt DESC)
`).run();

db.prepare(`
  CREATE INDEX IF NOT EXISTS idx_print_queue_items_shop_put_away
  ON print_queue_items (shop, queueKey, putAwayAt, completedAt, updatedAt DESC)
`).run();

db.prepare(`
  CREATE INDEX IF NOT EXISTS idx_print_queue_items_shop_removed
  ON print_queue_items (shop, queueKey, removedAt, updatedAt DESC)
`).run();

preformProjectStore.reconcileApprovedPreformCards();

db.prepare(`
  CREATE INDEX IF NOT EXISTS idx_print_queue_items_shop_queue_stage
  ON print_queue_items (shop, queueKey, stageKey, updatedAt DESC)
`).run();

db.prepare(`
  CREATE INDEX IF NOT EXISTS idx_print_queue_items_shop_queue_open
  ON print_queue_items (shop, queueKey, completedAt, updatedAt DESC)
`).run();

db.prepare(`
  CREATE INDEX IF NOT EXISTS idx_print_queue_items_shop_queue_put_away
  ON print_queue_items (shop, queueKey, putAwayAt, completedAt, updatedAt DESC)
`).run();

db.prepare(`
  CREATE INDEX IF NOT EXISTS idx_print_queue_items_shop_queue_removed
  ON print_queue_items (shop, queueKey, removedAt, updatedAt DESC)
`).run();

db.prepare(`
  CREATE TABLE IF NOT EXISTS print_queue_settings (
    shop TEXT PRIMARY KEY,
    driveFolderIdsJson TEXT NOT NULL,
    stlExtensions TEXT NOT NULL,
    updatedBy TEXT,
    updatedAt TEXT NOT NULL
  )
`).run();

db.prepare(`
  CREATE TABLE IF NOT EXISTS print_part_orientations (
    shop TEXT NOT NULL,
    sku TEXT NOT NULL,
    driveFileId TEXT,
    driveFileName TEXT,
    driveModifiedTime TEXT,
    driveSize TEXT,
    orientationJson TEXT NOT NULL,
    lockMode TEXT NOT NULL,
    updatedBy TEXT,
    updatedAt TEXT NOT NULL,
    PRIMARY KEY (shop, sku)
  )
`).run();

db.prepare(`
  CREATE INDEX IF NOT EXISTS idx_print_part_orientations_shop_updated
  ON print_part_orientations (shop, updatedAt DESC)
`).run();

db.prepare(`
  CREATE TABLE IF NOT EXISTS shipping_label_quotes (
    quoteId TEXT PRIMARY KEY,
    shop TEXT NOT NULL,
    barcode TEXT NOT NULL,
    orderNumber TEXT,
    shipmentId TEXT NOT NULL,
    rateId TEXT NOT NULL,
    weightGrams INTEGER NOT NULL,
    serviceCode TEXT,
    serviceName TEXT,
    carrierCode TEXT,
    carrierName TEXT,
    priceAmount REAL,
    priceCurrency TEXT,
    rateJson TEXT NOT NULL,
    shipmentJson TEXT,
    createdAt TEXT NOT NULL,
    expiresAt TEXT NOT NULL,
    purchasedLabelId TEXT
  )
`).run();

db.prepare(`
  CREATE INDEX IF NOT EXISTS idx_shipping_label_quotes_shop_barcode
  ON shipping_label_quotes (shop, barcode, createdAt DESC)
`).run();

db.prepare(`
  CREATE INDEX IF NOT EXISTS idx_shipping_label_quotes_shop_shipment
  ON shipping_label_quotes (shop, shipmentId, createdAt DESC)
`).run();

db.prepare(`
  CREATE INDEX IF NOT EXISTS idx_shipping_label_quotes_expires
  ON shipping_label_quotes (expiresAt)
`).run();

db.prepare(`
  CREATE TABLE IF NOT EXISTS shipping_labels (
    shop TEXT NOT NULL,
    labelId TEXT NOT NULL,
    barcode TEXT NOT NULL,
    orderNumber TEXT,
    shipmentId TEXT NOT NULL,
    rateId TEXT,
    quoteId TEXT,
    trackingNumber TEXT,
    labelUrl TEXT,
    status TEXT,
    priceAmount REAL,
    priceCurrency TEXT,
    printNodeJobId TEXT,
    printStatus TEXT,
    printError TEXT,
    labelJson TEXT,
    createdAt TEXT NOT NULL,
    updatedAt TEXT NOT NULL,
    printedAt TEXT,
    PRIMARY KEY (shop, labelId)
  )
`).run();

db.prepare(`
  CREATE INDEX IF NOT EXISTS idx_shipping_labels_shop_shipment
  ON shipping_labels (shop, shipmentId, createdAt DESC)
`).run();

db.prepare(`
  CREATE INDEX IF NOT EXISTS idx_shipping_labels_shop_barcode
  ON shipping_labels (shop, barcode, createdAt DESC)
`).run();

db.prepare(`
  CREATE TABLE IF NOT EXISTS hyp_receivers (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    shop TEXT NOT NULL,
    orderId TEXT NOT NULL,
    orderNumber TEXT NOT NULL,
    orderCreatedAt TEXT,
    sourceKey TEXT NOT NULL,
    lineItemId TEXT,
    unitIndex INTEGER NOT NULL,
    receiverCode TEXT NOT NULL UNIQUE,
    productId TEXT,
    sku TEXT NOT NULL,
    title TEXT,
    variantTitle TEXT,
    isB2bOrder INTEGER NOT NULL DEFAULT 0,
    b2bCompanyName TEXT,
    b2bLocationName TEXT,
    currentStageKey TEXT NOT NULL,
    currentStageLabel TEXT NOT NULL,
    workflowStatus TEXT,
    createdAt TEXT NOT NULL,
    updatedAt TEXT NOT NULL,
    stageStartedAt TEXT NOT NULL,
    archivedAt TEXT,
    archiveReason TEXT,
    UNIQUE (shop, orderId, sourceKey)
  )
`).run();

db.prepare(`
  CREATE INDEX IF NOT EXISTS idx_hyp_receivers_shop_active_stage
  ON hyp_receivers (shop, archivedAt, currentStageKey, updatedAt DESC)
`).run();

db.prepare(`
  CREATE INDEX IF NOT EXISTS idx_hyp_receivers_shop_order
  ON hyp_receivers (shop, orderId, id ASC)
`).run();

db.prepare(`
  CREATE INDEX IF NOT EXISTS idx_hyp_receivers_shop_code
  ON hyp_receivers (shop, receiverCode)
`).run();

const hypReceiverColumns = db.prepare(`
  PRAGMA table_info(hyp_receivers)
`).all();

if (!hypReceiverColumns.some((column) => column?.name === 'productId')) {
  db.prepare(`
    ALTER TABLE hyp_receivers
    ADD COLUMN productId TEXT
  `).run();
}

if (!hypReceiverColumns.some((column) => column?.name === 'isB2bOrder')) {
  db.prepare(`
    ALTER TABLE hyp_receivers
    ADD COLUMN isB2bOrder INTEGER NOT NULL DEFAULT 0
  `).run();
}

if (!hypReceiverColumns.some((column) => column?.name === 'b2bCompanyName')) {
  db.prepare(`
    ALTER TABLE hyp_receivers
    ADD COLUMN b2bCompanyName TEXT
  `).run();
}

if (!hypReceiverColumns.some((column) => column?.name === 'b2bLocationName')) {
  db.prepare(`
    ALTER TABLE hyp_receivers
    ADD COLUMN b2bLocationName TEXT
  `).run();
}

db.prepare(`
  CREATE TABLE IF NOT EXISTS hyp_receiver_events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    shop TEXT NOT NULL,
    receiverId INTEGER NOT NULL,
    receiverCode TEXT NOT NULL,
    orderId TEXT NOT NULL,
    orderNumber TEXT NOT NULL,
    stageKey TEXT NOT NULL,
    stageLabel TEXT NOT NULL,
    staff TEXT,
    createdAt TEXT NOT NULL
  )
`).run();

const hypReceiverEventColumns = db.prepare(`
  PRAGMA table_info(hyp_receiver_events)
`).all();

if (!hypReceiverEventColumns.some((column) => column?.name === 'actionType')) {
  db.prepare(`
    ALTER TABLE hyp_receiver_events
    ADD COLUMN actionType TEXT
  `).run();
}

if (!hypReceiverEventColumns.some((column) => column?.name === 'previousStageKey')) {
  db.prepare(`
    ALTER TABLE hyp_receiver_events
    ADD COLUMN previousStageKey TEXT
  `).run();
}

if (!hypReceiverEventColumns.some((column) => column?.name === 'previousStageLabel')) {
  db.prepare(`
    ALTER TABLE hyp_receiver_events
    ADD COLUMN previousStageLabel TEXT
  `).run();
}

if (!hypReceiverEventColumns.some((column) => column?.name === 'note')) {
  db.prepare(`
    ALTER TABLE hyp_receiver_events
    ADD COLUMN note TEXT
  `).run();
}

db.prepare(`
  CREATE INDEX IF NOT EXISTS idx_hyp_receiver_events_shop_order_created
  ON hyp_receiver_events (shop, orderId, createdAt ASC, id ASC)
`).run();

db.prepare(`
  CREATE INDEX IF NOT EXISTS idx_hyp_receiver_events_shop_receiver_created
  ON hyp_receiver_events (shop, receiverId, createdAt ASC, id ASC)
`).run();

db.prepare(`
  CREATE INDEX IF NOT EXISTS idx_hyp_receiver_events_shop_created
  ON hyp_receiver_events (shop, createdAt DESC, id DESC)
`).run();

function normalizeBarcode(barcode) {
  return String(barcode || '').trim().toUpperCase();
}

function safeJsonParse(value, fallback) {
  try {
    return JSON.parse(value);
  } catch (err) {
    return fallback;
  }
}

function generatePublicToken() {
  return crypto.randomBytes(18).toString('hex');
}

const DAILY_OPERATION_METRICS = [
  {
    key: 'adapter_built',
    label: 'Adapters Built',
    stageKeys: ['building'],
    countMode: 'orders',
  },
  {
    key: 'packages_racked',
    label: 'Packages Racked',
    stageKeys: ['queued'],
    countMode: 'orders',
  },
  {
    key: 'packages_shipped',
    label: 'Packages Shipped',
    stageKeys: ['fulfilled', 'partially_fulfilled'],
    countMode: 'orders',
  },
  {
    key: 'qc_passed',
    label: 'QC Passes',
    stageKeys: ['passed_qc'],
    countMode: 'orders',
  },
  {
    key: 'qc_failed',
    label: 'QC Fails',
    stageKeys: ['rebuild'],
    countMode: 'orders',
  },
  {
    key: 'avg_adapter_build_time',
    label: 'Avg Adapter Build',
    source: 'builder_time_average',
    valueType: 'duration_ms',
    lowerIsBetter: true,
  },
];

function parseDailyOperationDate(value, fallbackDate = new Date()) {
  const rawValue = String(value || '').trim();
  const fallback = fallbackDate instanceof Date && !Number.isNaN(fallbackDate.getTime())
    ? fallbackDate
    : new Date();
  if (!rawValue) {
    return new Date(fallback.getFullYear(), fallback.getMonth(), fallback.getDate());
  }

  const match = rawValue.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (match) {
    const year = Number(match[1]);
    const month = Number(match[2]);
    const day = Number(match[3]);
    const parsed = new Date(year, month - 1, day);
    if (
      parsed.getFullYear() === year &&
      parsed.getMonth() === month - 1 &&
      parsed.getDate() === day
    ) {
      return parsed;
    }
  }

  const parsed = new Date(rawValue);
  if (!Number.isNaN(parsed.getTime())) {
    return new Date(parsed.getFullYear(), parsed.getMonth(), parsed.getDate());
  }

  return new Date(fallback.getFullYear(), fallback.getMonth(), fallback.getDate());
}

function getDailyOperationPeriodBounds({ date = null, now = new Date() } = {}) {
  const nowDate = now instanceof Date ? now : new Date(now);
  const safeNow = Number.isNaN(nowDate.getTime()) ? new Date() : nowDate;
  const selectedStart = parseDailyOperationDate(date, safeNow);
  const selectedEnd = new Date(selectedStart);
  selectedEnd.setDate(selectedStart.getDate() + 1);

  const todayStart = new Date(
    safeNow.getFullYear(),
    safeNow.getMonth(),
    safeNow.getDate()
  );
  const isToday = selectedStart.getTime() === todayStart.getTime();
  const periodEnd = isToday && safeNow < selectedEnd ? safeNow : selectedEnd;
  const yesterdayStart = new Date(selectedStart);
  yesterdayStart.setDate(selectedStart.getDate() - 1);

  const weekStart = new Date(selectedStart);
  const daysSinceMonday = (selectedStart.getDay() + 6) % 7;
  weekStart.setDate(selectedStart.getDate() - daysSinceMonday);

  return {
    generatedAtIso: safeNow.toISOString(),
    selectedDate: [
      selectedStart.getFullYear(),
      String(selectedStart.getMonth() + 1).padStart(2, '0'),
      String(selectedStart.getDate()).padStart(2, '0'),
    ].join('-'),
    todayStartIso: selectedStart.toISOString(),
    todayEndIso: periodEnd.toISOString(),
    yesterdayStartIso: yesterdayStart.toISOString(),
    yesterdayEndIso: selectedStart.toISOString(),
    weekStartIso: weekStart.toISOString(),
  };
}

function parseTimeMs(value) {
  const parsed = Date.parse(value || '');
  return Number.isFinite(parsed) ? parsed : null;
}

function normalizeBuilderTimeSessionRecord(row, { now = new Date(), activeStaleMs = 90000 } = {}) {
  if (!row) return null;
  const nowMs = now instanceof Date && !Number.isNaN(now.getTime()) ? now.getTime() : Date.now();
  const startedMs = parseTimeMs(row.startedAt) ?? nowMs;
  const lastSeenMs = parseTimeMs(row.lastSeenAt) ?? startedMs;
  const endedMs = parseTimeMs(row.endedAt);
  const storedElapsedMs = Math.max(0, Math.floor(Number(row.elapsedMs) || 0));
  const isEnded = Number.isFinite(endedMs);
  const isFreshActive = !isEnded && nowMs - lastSeenMs <= activeStaleMs;
  const elapsedMs = isEnded
    ? (storedElapsedMs || Math.max(0, endedMs - startedMs))
    : Math.max(0, (isFreshActive ? nowMs : lastSeenMs) - startedMs);

  return {
    sessionId: String(row.sessionId || '').trim(),
    barcode: normalizeBarcode(row.barcode),
    orderId: String(row.orderId || '').trim(),
    orderNumber: String(row.orderNumber || '').trim(),
    itemKey: String(row.itemKey || '').trim(),
    itemLabel: String(row.itemLabel || '').trim(),
    sku: normalizeBarcode(row.sku),
    staff: String(row.staff || '').trim() || 'Unknown',
    startedAt: row.startedAt || null,
    lastSeenAt: row.lastSeenAt || null,
    endedAt: row.endedAt || null,
    elapsedMs,
    stopReason: String(row.stopReason || '').trim(),
    status: isEnded ? 'stopped' : (isFreshActive ? 'active' : 'stale'),
  };
}

function summarizeBuilderTimeSessions(rows, { now = new Date() } = {}) {
  const sessions = (Array.isArray(rows) ? rows : [])
    .map((row) => normalizeBuilderTimeSessionRecord(row, { now }))
    .filter(Boolean);
  const activeSessions = sessions.filter((session) => session.status === 'active');
  const completedSessions = sessions.filter((session) => session.status === 'stopped');
  const totalElapsedMs = sessions.reduce((sum, session) => sum + Math.max(0, Number(session.elapsedMs) || 0), 0);

  const aggregateBy = (keyFn) => {
    const map = new Map();
    sessions.forEach((session) => {
      const key = keyFn(session);
      if (!key) return;
      const current = map.get(key) || {
        key,
        label: key,
        elapsedMs: 0,
        sessionCount: 0,
        activeCount: 0,
      };
      current.elapsedMs += Math.max(0, Number(session.elapsedMs) || 0);
      current.sessionCount += 1;
      if (session.status === 'active') current.activeCount += 1;
      map.set(key, current);
    });
    return Array.from(map.values())
      .sort((left, right) => {
        const elapsedDiff = right.elapsedMs - left.elapsedMs;
        return elapsedDiff || left.label.localeCompare(right.label);
      });
  };

  return {
    generatedAt: (now instanceof Date && !Number.isNaN(now.getTime()) ? now : new Date()).toISOString(),
    summary: {
      sessionCount: sessions.length,
      completedSessionCount: completedSessions.length,
      activeCount: activeSessions.length,
      totalElapsedMs,
      averageElapsedMs: completedSessions.length
        ? Math.round(completedSessions.reduce((sum, session) => sum + session.elapsedMs, 0) / completedSessions.length)
        : 0,
    },
    activeSessions,
    recentSessions: sessions.slice(0, 50),
    staffTotals: aggregateBy((session) => session.staff),
    itemTotals: aggregateBy((session) => session.itemLabel || session.sku || session.itemKey).slice(0, 20),
  };
}

function buildOrderTrackerRecord(tracker) {
  if (!tracker) return null;

  const events = db.prepare(`
    SELECT stageKey, stageLabel, stageDescription, sourceTag, staff, createdAt
    FROM order_tracker_events
    WHERE shop = ? AND orderId = ?
    ORDER BY createdAt ASC, id ASC
  `).all(tracker.shop, tracker.orderId);

  return {
    ...tracker,
    currentStageIsTerminal: Boolean(tracker.currentStageIsTerminal),
    lineItems: safeJsonParse(tracker.lineItemsJson || '[]', []),
    events,
  };
}

function buildPrintQueueItemRecord(row) {
  if (!row) return null;
  const prototype = normalizePrintQueueKey(row.queueKey) === 'sls' && isCustomPreformFile(row);

  return {
    id: Number(row.id),
    shop: String(row.shop || ''),
    queueKey: normalizePrintQueueKey(row.queueKey),
    sourceType: prototype ? 'custom' : String(row.sourceType || ''),
    isRework: !prototype && Boolean(row.isRework),
    requiresModelFile: prototype || row.sourceType === 'custom' || row.requiresModelFile !== 0,
    sku: normalizeBarcode(row.sku),
    rootSku: normalizeBarcode(row.rootSku),
    parentSku: normalizeBarcode(row.parentSku),
    title: String(row.title || '').trim(),
    typeRaw: String(row.typeRaw || '').trim().toUpperCase(),
    location: String(row.location || '').trim(),
    quantity: Math.max(1, Number(row.quantity) || 1),
    rsq: Number(row.rsq) > 0 ? Number(row.rsq) : null,
    stageKey: String(row.stageKey || '').trim(),
    childItems: safeJsonParse(row.childItemsJson || '[]', [])
      .map((item) => ({
        sku: normalizeBarcode(item?.sku),
        parentSku: normalizeBarcode(item?.parentSku),
        title: String(item?.title || item?.sku || '').trim(),
        typeRaw: String(item?.typeRaw || 'UNKNOWN').trim().toUpperCase(),
        isRework: item?.isRework === true,
        requiresModelFile: item?.requiresModelFile !== false,
        location: String(item?.location || '').trim(),
        quantity: Math.max(1, Number(item?.quantity) || 1),
        rsq: Number(item?.rsq) > 0 ? Number(item.rsq) : null,
        quantityMultiplier: Math.max(1, Number(item?.quantityMultiplier) || 1),
        notes: String(item?.notes || '').trim(),
      }))
      .filter((item) => item.sku),
    customFileName: String(row.customFileName || '').trim(),
    customFileUrl: String(row.customFileUrl || '').trim(),
    notes: String(row.notes || '').trim(),
    createdBy: String(row.createdBy || '').trim(),
    createdAt: row.createdAt || null,
    updatedAt: row.updatedAt || null,
    completedAt: row.completedAt || null,
    putAwayAt: row.putAwayAt || null,
    removedAt: row.removedAt || null,
    removedBy: String(row.removedBy || '').trim(),
  };
}

function normalizePrintQueueSettings(row) {
  const extensions = String(row?.stlExtensions || 'form,stl,3mf').split(',')
    .map((ext) => ext.trim().replace(/^\./, '').toLowerCase()).filter(Boolean);
  return {
    driveFolderIds: safeJsonParse(row?.driveFolderIdsJson || '[]', [])
      .map((folderId) => String(folderId || '').trim())
      .filter(Boolean),
    stlExtensions: [...new Set([...extensions, 'form'])].join(','),
    updatedBy: String(row?.updatedBy || '').trim(),
    updatedAt: row?.updatedAt || null,
  };
}

function normalizeOrientationValue(value) {
  const parsed = typeof value === 'string' ? safeJsonParse(value || '{}', {}) : (value || {});
  const x = Number(parsed?.x || 0);
  const y = Number(parsed?.y || 0);
  const z = Number(parsed?.z || 0);
  return {
    x: Number.isFinite(x) ? x : 0,
    y: Number.isFinite(y) ? y : 0,
    z: Number.isFinite(z) ? z : 0,
  };
}

function normalizePrintPartOrientationRecord(row) {
  if (!row) return null;

  return {
    shop: String(row.shop || '').trim(),
    sku: normalizeBarcode(row.sku),
    driveFileId: String(row.driveFileId || '').trim(),
    driveFileName: String(row.driveFileName || '').trim(),
    driveModifiedTime: String(row.driveModifiedTime || '').trim(),
    driveSize: String(row.driveSize || '').trim(),
    orientation: normalizeOrientationValue(row.orientationJson),
    lockMode: String(row.lockMode || 'LOCKED_XY_ROTATION_FREE_TRANSLATION').trim() || 'LOCKED_XY_ROTATION_FREE_TRANSLATION',
    updatedBy: String(row.updatedBy || '').trim(),
    updatedAt: row.updatedAt || null,
  };
}

function generateShippingQuoteId() {
  return `ship_quote_${crypto.randomBytes(16).toString('hex')}`;
}

function normalizeShippingMoneyFromRate(rate) {
  const total = rate?.totalAmount || rate?.shipmentCost || rate?.shipment_cost || {};
  return {
    amount: Number(total.amount || 0),
    currency: String(total.currency || '').trim().toUpperCase(),
  };
}

function normalizeShippingQuoteRecord(row) {
  if (!row) return null;
  const rate = safeJsonParse(row.rateJson || '{}', {});
  const shipment = safeJsonParse(row.shipmentJson || '{}', {});

  return {
    quoteId: String(row.quoteId || '').trim(),
    shop: String(row.shop || '').trim(),
    barcode: normalizeBarcode(row.barcode),
    orderNumber: String(row.orderNumber || '').trim(),
    shipmentId: String(row.shipmentId || '').trim(),
    rateId: String(row.rateId || '').trim(),
    weightGrams: Math.max(1, Math.floor(Number(row.weightGrams) || 1)),
    serviceCode: String(row.serviceCode || '').trim(),
    serviceName: String(row.serviceName || '').trim(),
    carrierCode: String(row.carrierCode || '').trim(),
    carrierName: String(row.carrierName || '').trim(),
    priceAmount: Number(row.priceAmount || 0),
    priceCurrency: String(row.priceCurrency || '').trim().toUpperCase(),
    rate,
    shipment,
    createdAt: row.createdAt || null,
    expiresAt: row.expiresAt || null,
    purchasedLabelId: String(row.purchasedLabelId || '').trim(),
    isExpired: row.expiresAt ? new Date(row.expiresAt).getTime() <= Date.now() : true,
  };
}

function normalizeShippingLabelRecord(row) {
  if (!row) return null;
  const label = safeJsonParse(row.labelJson || '{}', {});

  return {
    shop: String(row.shop || '').trim(),
    labelId: String(row.labelId || '').trim(),
    barcode: normalizeBarcode(row.barcode),
    orderNumber: String(row.orderNumber || '').trim(),
    shipmentId: String(row.shipmentId || '').trim(),
    rateId: String(row.rateId || '').trim(),
    quoteId: String(row.quoteId || '').trim(),
    trackingNumber: String(row.trackingNumber || '').trim(),
    labelUrl: String(row.labelUrl || '').trim(),
    status: String(row.status || '').trim(),
    priceAmount: Number(row.priceAmount || 0),
    priceCurrency: String(row.priceCurrency || '').trim().toUpperCase(),
    printNodeJobId: String(row.printNodeJobId || '').trim(),
    printStatus: String(row.printStatus || '').trim(),
    printError: String(row.printError || '').trim(),
    label,
    createdAt: row.createdAt || null,
    updatedAt: row.updatedAt || null,
    printedAt: row.printedAt || null,
  };
}

function normalizeQcFailReasonRecord(row) {
  if (!row) return null;

  return {
    id: Number(row.id),
    shop: String(row.shop || '').trim(),
    barcode: normalizeBarcode(row.barcode),
    orderId: String(row.orderId || '').trim(),
    orderNumber: String(row.orderNumber || '').trim(),
    sku: normalizeBarcode(row.sku),
    reason: String(row.reason || '').trim(),
    reportedBy: String(row.reportedBy || '').trim(),
    builtBy: String(row.builtBy || '').trim(),
    createdAt: row.createdAt || null,
  };
}

function normalizeHypReceiverRecord(row) {
  if (!row) return null;

  return {
    id: Number(row.id),
    shop: String(row.shop || '').trim(),
    orderId: String(row.orderId || '').trim(),
    orderNumber: String(row.orderNumber || '').trim(),
    orderCreatedAt: row.orderCreatedAt || null,
    sourceKey: String(row.sourceKey || '').trim(),
    lineItemId: String(row.lineItemId || '').trim(),
    unitIndex: Math.max(1, Number(row.unitIndex) || 1),
    receiverCode: String(row.receiverCode || '').trim(),
    productId: String(row.productId || '').trim(),
    sku: normalizeBarcode(row.sku),
    title: String(row.title || '').trim(),
    variantTitle: String(row.variantTitle || '').trim(),
    isB2bOrder: Boolean(Number(row.isB2bOrder) || row.isB2bOrder === true),
    b2bCompanyName: String(row.b2bCompanyName || '').trim(),
    b2bLocationName: String(row.b2bLocationName || '').trim(),
    currentStageKey: String(row.currentStageKey || 'op1').trim(),
    currentStageLabel: String(row.currentStageLabel || 'OP1').trim(),
    workflowStatus: String(row.workflowStatus || '').trim(),
    createdAt: row.createdAt || null,
    updatedAt: row.updatedAt || null,
    stageStartedAt: row.stageStartedAt || null,
    archivedAt: row.archivedAt || null,
    archiveReason: String(row.archiveReason || '').trim(),
  };
}

function normalizeHypReceiverEventRecord(row) {
  if (!row) return null;

  const staff = String(row.staff || '').trim();
  const actionType = String(row.actionType || '').trim()
    || (staff ? 'stage_changed' : 'created');

  return {
    id: Number(row.id),
    shop: String(row.shop || '').trim(),
    receiverId: Number(row.receiverId),
    receiverCode: String(row.receiverCode || '').trim(),
    orderId: String(row.orderId || '').trim(),
    orderNumber: String(row.orderNumber || '').trim(),
    stageKey: String(row.stageKey || '').trim(),
    stageLabel: String(row.stageLabel || '').trim(),
    staff,
    actionType,
    previousStageKey: String(row.previousStageKey || '').trim(),
    previousStageLabel: String(row.previousStageLabel || '').trim(),
    note: String(row.note || '').trim(),
    createdAt: row.createdAt || null,
  };
}

function getMaxHypReceiverCodeNumber() {
  const row = db.prepare(`
    SELECT receiverCode
    FROM hyp_receivers
    WHERE receiverCode GLOB 'HYP-[0-9]*'
    ORDER BY CAST(SUBSTR(receiverCode, 5) AS INTEGER) DESC
    LIMIT 1
  `).get();

  const match = String(row?.receiverCode || '').match(/^HYP-(\d+)$/);
  return Math.max(0, Number(match?.[1]) || 0);
}

function buildHypReceiverCode(number) {
  const safeNumber = Math.max(1, Math.floor(Number(number) || 1));
  return `HYP-${String(safeNumber).padStart(4, '0')}`;
}

function tableExists(tableName) {
  const normalized = String(tableName || '').trim();
  if (!normalized) return false;
  return Boolean(db.prepare(`
    SELECT 1
    FROM sqlite_master
    WHERE type = 'table'
      AND name = ?
    LIMIT 1
  `).get(normalized));
}

function getExistingTableColumns(tableName) {
  if (!tableExists(tableName)) return new Set();
  return new Set(db.prepare(`PRAGMA table_info(${tableName})`).all().map((column) => column.name));
}

function addKnownUser(users, value) {
  const normalized = String(value || '').trim();
  if (!normalized) return;
  const key = normalized.toLowerCase();
  if (key === 'unknown' || key === 'system') return;
  if (!users.has(key)) users.set(key, normalized);
}

function addKnownSessionUser(users, value) {
  const parsed = safeJsonParse(value, value);
  if (typeof parsed === 'string') {
    addKnownUser(users, parsed);
    return;
  }
  if (!parsed || typeof parsed !== 'object') return;
  const fullName = [parsed.first_name, parsed.last_name].map((item) => String(item || '').trim()).filter(Boolean).join(' ');
  addKnownUser(users, fullName || parsed.name || parsed.email);
}

function addKnownUsersFromColumn(users, { table, column, shop = null } = {}) {
  const columns = getExistingTableColumns(table);
  if (!columns.has(column)) return;
  const shopScoped = shop && columns.has('shop');
  const rows = db.prepare(`
    SELECT DISTINCT ${column} AS userName
    FROM ${table}
    WHERE ${shopScoped ? 'shop = ? AND' : ''} ${column} IS NOT NULL
      AND TRIM(${column}) != ''
    ORDER BY ${column} ASC
  `).all(...(shopScoped ? [shop] : []));
  rows.forEach((row) => addKnownUser(users, row.userName));
}

module.exports = {
  ...fdmLookaheadStore,
  ...fdmDispatchStore,
  ...secondaryLocationStore,
  ...partStageNoteStore,
  ...printOrientationRequestStore,
  ...preformProjectStore,
  ...createFuseTrackingStore(db),
  ...preformComponentChoicesStore,
  ...preformQueueRequirementsStore,
  ...preformTaskStore,
  ...printQueueUploadStore,
  /**
   * Save session for a shop
   * @param {string} shop 
   * @param {object} session - { accessToken, scope, isOnline, expires, associated_user }
   */
  set(shop, session) {
    const { accessToken, scope, isOnline, expires, associated_user } = session;

    const expiresStr = expires ? new Date(expires).toISOString() : null;
    const associatedUserStr = associated_user ? JSON.stringify(associated_user) : null;

    const stmt = db.prepare(`
      INSERT OR REPLACE INTO sessions
      (shop, accessToken, scope, isOnline, expires, associatedUser)
      VALUES (?, ?, ?, ?, ?, ?)
    `);
    stmt.run(shop, accessToken, scope, isOnline ? 1 : 0, expiresStr, associatedUserStr);

    console.log(`Saving session for shop ${shop}:`, session);
    console.log(`Session stored for shop ${shop}`);
  },

  /**
   * Retrieve session for a shop
   * @param {string} shop 
   * @returns {object|null} session
   */
  get(shop) {
    const row = db.prepare('SELECT * FROM sessions WHERE shop = ?').get(shop);
    if (!row) return null;

    return {
      shop: shop,
      accessToken: row.accessToken,
      scope: row.scope,
      isOnline: !!row.isOnline,
      expires: row.expires ? new Date(row.expires) : null,
      associated_user: row.associatedUser ? JSON.parse(row.associatedUser) : null
    };
  },

  list() {
    return db.prepare('SELECT * FROM sessions ORDER BY shop ASC').all().map((row) => ({
      shop: row.shop,
      accessToken: row.accessToken,
      scope: row.scope,
      isOnline: !!row.isOnline,
      expires: row.expires ? new Date(row.expires) : null,
      associated_user: row.associatedUser ? JSON.parse(row.associatedUser) : null,
    }));
  },

  listKnownUsers({ shop } = {}) {
    const normalizedShop = String(shop || '').trim();
    const users = new Map();
    const sessionRows = normalizedShop
      ? db.prepare('SELECT associatedUser FROM sessions WHERE shop = ?').all(normalizedShop)
      : db.prepare('SELECT associatedUser FROM sessions').all();
    sessionRows.forEach((row) => addKnownSessionUser(users, row.associatedUser));

    [
      ['waiting_qc_events', 'staff', false],
      ['wholesale_build_events', 'staff', true],
      ['order_build_units', 'staff', true],
      ['order_tracker_events', 'staff', true],
      ['hyp_receiver_events', 'staff', true],
      ['awaiting_parts_items', 'reportedBy', true],
      ['qc_fail_reasons', 'reportedBy', true],
      ['qc_fail_reasons', 'builtBy', true],
      ['print_queue_items', 'createdBy', true],
      ['order_flow_snoozes', 'snoozedBy', true],
      ['order_flow_snoozes', 'deletedBy', true],
      ['maintenance_task_templates', 'assignedTo', true],
      ['maintenance_task_templates', 'createdBy', true],
      ['maintenance_task_templates', 'updatedBy', true],
      ['maintenance_scheduled_instances', 'assignedToSnapshot', true],
      ['maintenance_scheduled_instances', 'skippedBy', true],
      ['maintenance_completion_records', 'completedBy', true],
      ['maintenance_faults', 'reportedBy', true],
      ['maintenance_faults', 'assignedTo', true],
      ['maintenance_faults', 'resolvedBy', true],
      ['maintenance_corrective_tasks', 'assignedTo', true],
      ['maintenance_corrective_tasks', 'completedBy', true],
    ].forEach(([table, column, scoped]) => {
      addKnownUsersFromColumn(users, { table, column, shop: scoped ? normalizedShop : null });
    });

    return Array.from(users.values()).sort((left, right) => left.localeCompare(right));
  },

  upsertHypReceiversForOrder({
    shop,
    orderId,
    orderNumber,
    orderCreatedAt = null,
    workflowStatus = null,
    receivers = [],
    initialStageKey = 'op1',
    initialStageLabel = 'OP1',
    reactivateArchived = true,
    isB2bOrder = false,
    b2bCompanyName = '',
    b2bLocationName = '',
  } = {}) {
    const normalizedShop = String(shop || '').trim();
    const normalizedOrderId = String(orderId || '').trim();
    const normalizedOrderNumber = String(orderNumber || '').trim();
    if (!normalizedShop || !normalizedOrderId || !normalizedOrderNumber) return [];

    const nowIso = new Date().toISOString();
    const safeWorkflowStatus = workflowStatus ? String(workflowStatus).trim() : null;
    const safeIsB2bOrder = isB2bOrder ? 1 : 0;
    const safeB2bCompanyName = String(b2bCompanyName || '').trim() || null;
    const safeB2bLocationName = String(b2bLocationName || '').trim() || null;
    const normalizedReceivers = (Array.isArray(receivers) ? receivers : [])
      .map((receiver) => ({
        sourceKey: String(receiver?.sourceKey || '').trim(),
        lineItemId: String(receiver?.lineItemId || '').trim() || null,
        unitIndex: Math.max(1, Math.floor(Number(receiver?.unitIndex) || 1)),
        productId: String(receiver?.productId || '').trim() || null,
        sku: normalizeBarcode(
          receiver?.sku
          || String(receiver?.productId || '').replace(/^gid:\/\/shopify\/Product\//i, 'NO-SKU-')
          || receiver?.title
          || 'HYP-AR'
        ),
        title: String(receiver?.title || '').trim(),
        variantTitle: String(receiver?.variantTitle || '').trim(),
      }))
      .filter((receiver) => receiver.sourceKey);

    if (!normalizedReceivers.length) return [];

    const existingRows = db.prepare(`
      SELECT *
      FROM hyp_receivers
      WHERE shop = ?
        AND orderId = ?
    `).all(normalizedShop, normalizedOrderId);
    const existingBySourceKey = new Map(
      existingRows.map((row) => [String(row.sourceKey || '').trim(), row])
    );

    const insertStmt = db.prepare(`
      INSERT INTO hyp_receivers (
        shop, orderId, orderNumber, orderCreatedAt, sourceKey, lineItemId, unitIndex,
        receiverCode, productId, sku, title, variantTitle, isB2bOrder, b2bCompanyName,
        b2bLocationName, currentStageKey, currentStageLabel,
        workflowStatus, createdAt, updatedAt, stageStartedAt, archivedAt, archiveReason
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL)
    `);
    const updateStmt = db.prepare(`
      UPDATE hyp_receivers
      SET orderNumber = ?,
          orderCreatedAt = COALESCE(orderCreatedAt, ?),
          lineItemId = ?,
          unitIndex = ?,
          productId = ?,
          sku = ?,
          title = ?,
          variantTitle = ?,
          isB2bOrder = ?,
          b2bCompanyName = ?,
          b2bLocationName = ?,
          workflowStatus = ?,
          updatedAt = ?,
          archivedAt = CASE
            WHEN ? AND COALESCE(archiveReason, '') NOT IN ('manual_deleted', 'excluded_accessory') THEN NULL
            ELSE archivedAt
          END,
          archiveReason = CASE
            WHEN ? AND COALESCE(archiveReason, '') NOT IN ('manual_deleted', 'excluded_accessory') THEN NULL
            ELSE archiveReason
          END
      WHERE shop = ?
        AND orderId = ?
        AND sourceKey = ?
    `);
    const insertEventStmt = db.prepare(`
      INSERT INTO hyp_receiver_events (
        shop, receiverId, receiverCode, orderId, orderNumber, stageKey, stageLabel,
        staff, actionType, previousStageKey, previousStageLabel, note, createdAt
      ) VALUES (?, ?, ?, ?, ?, ?, ?, NULL, 'created', NULL, NULL, ?, ?)
    `);

    const tx = db.transaction(() => {
      let nextCodeNumber = getMaxHypReceiverCodeNumber() + 1;

      normalizedReceivers.forEach((receiver) => {
        const existing = existingBySourceKey.get(receiver.sourceKey);
        if (existing) {
          updateStmt.run(
            normalizedOrderNumber,
            orderCreatedAt || null,
            receiver.lineItemId,
            receiver.unitIndex,
            receiver.productId,
            receiver.sku,
            receiver.title || null,
            receiver.variantTitle || null,
            safeIsB2bOrder,
            safeB2bCompanyName,
            safeB2bLocationName,
            safeWorkflowStatus,
            nowIso,
            reactivateArchived ? 1 : 0,
            reactivateArchived ? 1 : 0,
            normalizedShop,
            normalizedOrderId,
            receiver.sourceKey
          );
          return;
        }

        let inserted = false;
        let insertedId = null;
        let receiverCode = '';
        while (!inserted) {
          receiverCode = buildHypReceiverCode(nextCodeNumber);
          nextCodeNumber += 1;

          try {
            const result = insertStmt.run(
              normalizedShop,
              normalizedOrderId,
              normalizedOrderNumber,
              orderCreatedAt || null,
              receiver.sourceKey,
              receiver.lineItemId,
              receiver.unitIndex,
              receiverCode,
              receiver.productId,
              receiver.sku,
              receiver.title || null,
              receiver.variantTitle || null,
              safeIsB2bOrder,
              safeB2bCompanyName,
              safeB2bLocationName,
              initialStageKey,
              initialStageLabel,
              safeWorkflowStatus,
              nowIso,
              nowIso,
              nowIso
            );
            insertedId = Number(result.lastInsertRowid);
            inserted = true;
          } catch (err) {
            if (!String(err?.message || '').includes('UNIQUE constraint failed: hyp_receivers.receiverCode')) {
              throw err;
            }
          }
        }

        insertEventStmt.run(
          normalizedShop,
          insertedId,
          receiverCode,
          normalizedOrderId,
          normalizedOrderNumber,
          initialStageKey,
          initialStageLabel,
          'Receiver added from Shopify sync.',
          nowIso
        );
      });
    });

    tx();

    return this.getHypReceiversForOrder({
      shop: normalizedShop,
      orderId: normalizedOrderId,
      includeArchived: true,
    });
  },

  archiveMissingHypReceiversForOrder({
    shop,
    orderId,
    activeSourceKeys = [],
    reason = 'removed',
    archivedAt = null,
  } = {}) {
    const normalizedShop = String(shop || '').trim();
    const normalizedOrderId = String(orderId || '').trim();
    if (!normalizedShop || !normalizedOrderId) return 0;

    const sourceKeys = Array.from(new Set((Array.isArray(activeSourceKeys) ? activeSourceKeys : [])
      .map((sourceKey) => String(sourceKey || '').trim())
      .filter(Boolean)));
    const nowIso = archivedAt || new Date().toISOString();
    const safeReason = String(reason || 'removed').trim() || 'removed';

    if (sourceKeys.length === 0) {
      const result = db.prepare(`
        UPDATE hyp_receivers
        SET archivedAt = ?,
            archiveReason = ?,
            updatedAt = ?
        WHERE shop = ?
          AND orderId = ?
          AND archivedAt IS NULL
      `).run(nowIso, safeReason, nowIso, normalizedShop, normalizedOrderId);
      return Number(result?.changes || 0);
    }

    const placeholders = sourceKeys.map(() => '?').join(', ');
    const result = db.prepare(`
      UPDATE hyp_receivers
      SET archivedAt = ?,
          archiveReason = ?,
          updatedAt = ?
      WHERE shop = ?
        AND orderId = ?
        AND archivedAt IS NULL
        AND sourceKey NOT IN (${placeholders})
    `).run(nowIso, safeReason, nowIso, normalizedShop, normalizedOrderId, ...sourceKeys);

    return Number(result?.changes || 0);
  },

  archiveHypReceiversBySourceKeys({
    shop,
    orderId,
    sourceKeys = [],
    reason = 'excluded_accessory',
    archivedAt = null,
  } = {}) {
    const normalizedShop = String(shop || '').trim();
    const normalizedOrderId = String(orderId || '').trim();
    const normalizedSourceKeys = Array.from(new Set((Array.isArray(sourceKeys) ? sourceKeys : [])
      .map((sourceKey) => String(sourceKey || '').trim())
      .filter(Boolean)));
    if (!normalizedShop || !normalizedOrderId || normalizedSourceKeys.length === 0) return 0;

    const nowIso = archivedAt || new Date().toISOString();
    const safeReason = String(reason || 'excluded_accessory').trim() || 'excluded_accessory';
    const placeholders = normalizedSourceKeys.map(() => '?').join(', ');
    const result = db.prepare(`
      UPDATE hyp_receivers
      SET archivedAt = COALESCE(archivedAt, ?),
          archiveReason = ?,
          updatedAt = ?
      WHERE shop = ?
        AND orderId = ?
        AND sourceKey IN (${placeholders})
    `).run(nowIso, safeReason, nowIso, normalizedShop, normalizedOrderId, ...normalizedSourceKeys);

    return Number(result?.changes || 0);
  },

  archiveHypReceiversForOrder({
    shop,
    orderId,
    reason = 'fulfilled',
    workflowStatus = null,
    archivedAt = null,
  } = {}) {
    const normalizedShop = String(shop || '').trim();
    const normalizedOrderId = String(orderId || '').trim();
    if (!normalizedShop || !normalizedOrderId) return 0;

    const nowIso = archivedAt || new Date().toISOString();
    const safeReason = String(reason || 'fulfilled').trim() || 'fulfilled';
    const safeWorkflowStatus = workflowStatus ? String(workflowStatus).trim() : null;

    const result = db.prepare(`
      UPDATE hyp_receivers
      SET archivedAt = COALESCE(archivedAt, ?),
          archiveReason = COALESCE(NULLIF(archiveReason, ''), ?),
          workflowStatus = COALESCE(?, workflowStatus),
          updatedAt = ?
      WHERE shop = ?
        AND orderId = ?
        AND archivedAt IS NULL
    `).run(nowIso, safeReason, safeWorkflowStatus, nowIso, normalizedShop, normalizedOrderId);

    return Number(result?.changes || 0);
  },

  listHypReceivers({ shop, includeArchived = false, limit = 2000 } = {}) {
    const normalizedShop = String(shop || '').trim();
    const safeLimit = Math.max(1, Math.min(5000, Math.floor(Number(limit) || 2000)));
    if (!normalizedShop) return [];

    const archivedClause = includeArchived ? '' : 'AND archivedAt IS NULL';
    const rows = db.prepare(`
      SELECT *
      FROM hyp_receivers
      WHERE shop = ?
        ${archivedClause}
      ORDER BY
        CASE WHEN archivedAt IS NULL THEN 0 ELSE 1 END ASC,
        orderCreatedAt ASC,
        orderNumber ASC,
        id ASC
      LIMIT ?
    `).all(normalizedShop, safeLimit);

    return rows.map(normalizeHypReceiverRecord).filter(Boolean);
  },

  getHypReceiverById({ shop, id } = {}) {
    const normalizedShop = String(shop || '').trim();
    const normalizedId = Number(id);
    if (!normalizedShop || !Number.isInteger(normalizedId) || normalizedId <= 0) return null;

    const row = db.prepare(`
      SELECT *
      FROM hyp_receivers
      WHERE shop = ?
        AND id = ?
      LIMIT 1
    `).get(normalizedShop, normalizedId);

    return normalizeHypReceiverRecord(row);
  },

  archiveHypReceiverById({
    shop,
    id,
    reason = 'manual_deleted',
    archivedAt = null,
    staff = null,
  } = {}) {
    const normalizedShop = String(shop || '').trim();
    const normalizedId = Number(id);
    if (!normalizedShop || !Number.isInteger(normalizedId) || normalizedId <= 0) return null;

    const nowIso = archivedAt || new Date().toISOString();
    const safeReason = String(reason || 'manual_deleted').trim() || 'manual_deleted';
    const safeStaff = staff ? String(staff).trim() : null;
    const existing = this.getHypReceiverById({ shop: normalizedShop, id: normalizedId });
    if (!existing) return null;

    const tx = db.transaction(() => {
      const result = db.prepare(`
        UPDATE hyp_receivers
        SET archivedAt = COALESCE(archivedAt, ?),
            archiveReason = ?,
            updatedAt = ?
        WHERE shop = ?
          AND id = ?
      `).run(nowIso, safeReason, nowIso, normalizedShop, normalizedId);

      if (!result?.changes) return false;

      db.prepare(`
        INSERT INTO hyp_receiver_events (
          shop, receiverId, receiverCode, orderId, orderNumber, stageKey, stageLabel,
          staff, actionType, previousStageKey, previousStageLabel, note, createdAt
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'deleted', ?, ?, ?, ?)
      `).run(
        normalizedShop,
        normalizedId,
        existing.receiverCode,
        existing.orderId,
        existing.orderNumber,
        existing.currentStageKey,
        existing.currentStageLabel,
        safeStaff,
        existing.currentStageKey,
        existing.currentStageLabel,
        safeReason,
        nowIso
      );

      return true;
    });

    if (!tx()) return null;
    return this.getHypReceiverById({ shop: normalizedShop, id: normalizedId });
  },

  getHypReceiversForOrder({ shop, orderId, includeArchived = false } = {}) {
    const normalizedShop = String(shop || '').trim();
    const normalizedOrderId = String(orderId || '').trim();
    if (!normalizedShop || !normalizedOrderId) return [];

    const archivedClause = includeArchived ? '' : 'AND archivedAt IS NULL';
    const rows = db.prepare(`
      SELECT *
      FROM hyp_receivers
      WHERE shop = ?
        AND orderId = ?
        ${archivedClause}
      ORDER BY id ASC
    `).all(normalizedShop, normalizedOrderId);

    return rows.map(normalizeHypReceiverRecord).filter(Boolean);
  },

  getHypReceiverEventsForOrder({ shop, orderId } = {}) {
    const normalizedShop = String(shop || '').trim();
    const normalizedOrderId = String(orderId || '').trim();
    if (!normalizedShop || !normalizedOrderId) return [];

    return db.prepare(`
      SELECT *
      FROM hyp_receiver_events
      WHERE shop = ?
        AND orderId = ?
      ORDER BY createdAt ASC, id ASC
    `).all(normalizedShop, normalizedOrderId)
      .map(normalizeHypReceiverEventRecord)
      .filter(Boolean);
  },

  listHypReceiverEvents({ shop, limit = 100 } = {}) {
    const normalizedShop = String(shop || '').trim();
    const safeLimit = Math.max(1, Math.min(500, Math.floor(Number(limit) || 100)));
    if (!normalizedShop) return [];

    return db.prepare(`
      SELECT *
      FROM hyp_receiver_events
      WHERE shop = ?
      ORDER BY createdAt DESC, id DESC
      LIMIT ?
    `).all(normalizedShop, safeLimit)
      .map(normalizeHypReceiverEventRecord)
      .filter(Boolean);
  },

  updateHypReceiverStage({
    shop,
    id,
    stageKey,
    stageLabel,
    staff = null,
  } = {}) {
    const normalizedShop = String(shop || '').trim();
    const normalizedId = Number(id);
    const normalizedStageKey = String(stageKey || '').trim();
    const normalizedStageLabel = String(stageLabel || '').trim();
    if (!normalizedShop || !Number.isInteger(normalizedId) || normalizedId <= 0 || !normalizedStageKey || !normalizedStageLabel) {
      return null;
    }

    const existing = this.getHypReceiverById({ shop: normalizedShop, id: normalizedId });
    if (!existing || existing.archivedAt) return null;

    if (existing.currentStageKey === normalizedStageKey) {
      return existing;
    }

    const nowIso = new Date().toISOString();
    const safeStaff = staff ? String(staff).trim() : null;
    const tx = db.transaction(() => {
      db.prepare(`
        UPDATE hyp_receivers
        SET currentStageKey = ?,
            currentStageLabel = ?,
            updatedAt = ?,
            stageStartedAt = ?
        WHERE shop = ?
          AND id = ?
          AND archivedAt IS NULL
      `).run(
        normalizedStageKey,
        normalizedStageLabel,
        nowIso,
        nowIso,
        normalizedShop,
        normalizedId
      );

      db.prepare(`
        INSERT INTO hyp_receiver_events (
          shop, receiverId, receiverCode, orderId, orderNumber, stageKey, stageLabel,
          staff, actionType, previousStageKey, previousStageLabel, note, createdAt
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'stage_changed', ?, ?, NULL, ?)
      `).run(
        normalizedShop,
        normalizedId,
        existing.receiverCode,
        existing.orderId,
        existing.orderNumber,
        normalizedStageKey,
        normalizedStageLabel,
        safeStaff,
        existing.currentStageKey,
        existing.currentStageLabel,
        nowIso
      );
    });

    tx();
    return this.getHypReceiverById({ shop: normalizedShop, id: normalizedId });
  },

  recordWaitingQcEvent({ barcode, staff, createdAt }) {
    const normalizedBarcode = normalizeBarcode(barcode);
    if (!normalizedBarcode || !staff) return;

    const stmt = db.prepare(`
      INSERT INTO waiting_qc_events (barcode, staff, createdAt)
      VALUES (?, ?, ?)
    `);
    stmt.run(normalizedBarcode, String(staff), createdAt || new Date().toISOString());
  },

  getLatestWaitingQcStaffByBarcode(barcode) {
    const normalizedBarcode = normalizeBarcode(barcode);
    if (!normalizedBarcode) return null;

    const row = db.prepare(`
      SELECT staff
      FROM waiting_qc_events
      WHERE barcode = ?
      ORDER BY createdAt DESC, id DESC
      LIMIT 1
    `).get(normalizedBarcode);

    return row?.staff || null;
  },

  recordQcFailReason({
    shop,
    barcode,
    orderId = null,
    orderNumber = null,
    sku,
    reason,
    reportedBy = null,
    builtBy = null,
    createdAt = null,
  }) {
    const normalizedShop = String(shop || '').trim();
    const normalizedBarcode = normalizeBarcode(barcode);
    const normalizedSku = normalizeBarcode(sku);
    const normalizedReason = String(reason || '').trim();
    if (!normalizedShop || !normalizedBarcode || !normalizedSku || !normalizedReason) return null;

    const createdAtValue = createdAt || new Date().toISOString();
    const result = db.prepare(`
      INSERT INTO qc_fail_reasons
      (shop, barcode, orderId, orderNumber, sku, reason, reportedBy, builtBy, createdAt)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      normalizedShop,
      normalizedBarcode,
      orderId ? String(orderId).trim() : null,
      orderNumber ? String(orderNumber).trim() : null,
      normalizedSku,
      normalizedReason,
      reportedBy ? String(reportedBy).trim() : null,
      builtBy ? String(builtBy).trim() : null,
      createdAtValue
    );

    const row = db.prepare(`
      SELECT *
      FROM qc_fail_reasons
      WHERE id = ?
      LIMIT 1
    `).get(result.lastInsertRowid);

    return normalizeQcFailReasonRecord(row);
  },

  getQcFailReasonsForOrder({ shop, barcode = '', orderId = '', limit = 20 }) {
    const normalizedShop = String(shop || '').trim();
    const normalizedBarcode = normalizeBarcode(barcode);
    const normalizedOrderId = String(orderId || '').trim();
    if (!normalizedShop || (!normalizedBarcode && !normalizedOrderId)) return [];

    const filters = [];
    const params = [normalizedShop];
    if (normalizedBarcode) {
      filters.push('barcode = ?');
      params.push(normalizedBarcode);
    }
    if (normalizedOrderId) {
      filters.push('orderId = ?');
      params.push(normalizedOrderId);
    }
    params.push(Math.max(1, Math.min(50, Math.floor(Number(limit) || 20))));

    return db.prepare(`
      SELECT *
      FROM qc_fail_reasons
      WHERE shop = ?
        AND (${filters.join(' OR ')})
      ORDER BY createdAt DESC, id DESC
      LIMIT ?
    `).all(...params).map(normalizeQcFailReasonRecord).filter(Boolean);
  },

  getWholesaleBuildProgress({ shop, barcode }) {
    const normalizedBarcode = normalizeBarcode(barcode);
    if (!shop || !normalizedBarcode) return {};

    const rows = db.prepare(`
      SELECT itemKey, scannedQty
      FROM wholesale_build_progress
      WHERE shop = ? AND barcode = ?
    `).all(String(shop), normalizedBarcode);

    const progressByItemKey = {};
    rows.forEach((row) => {
      if (!row?.itemKey) return;
      const qty = Math.max(0, Number(row.scannedQty) || 0);
      progressByItemKey[String(row.itemKey)] = qty;
    });

    return progressByItemKey;
  },

  getWholesaleBuildEvent({ shop, barcode }) {
    const normalizedBarcode = normalizeBarcode(barcode);
    if (!shop || !normalizedBarcode) return null;

    return db.prepare(`
      SELECT shop, barcode, orderId, orderNumber, staff, createdAt
      FROM wholesale_build_events
      WHERE shop = ? AND barcode = ?
      LIMIT 1
    `).get(String(shop), normalizedBarcode) || null;
  },

  recordWholesaleBuildEvent({
    shop,
    barcode,
    orderId = null,
    orderNumber = null,
    staff = null,
    createdAt = null,
    countUnit = false,
    itemKey = null,
    unitNumber = null,
  }) {
    const normalizedBarcode = normalizeBarcode(barcode);
    if (!shop || !normalizedBarcode) return false;

    const timestamp = createdAt || new Date().toISOString();
    const insertMarker = db.prepare(`
      INSERT OR IGNORE INTO wholesale_build_events
      (shop, barcode, orderId, orderNumber, staff, createdAt)
      VALUES (?, ?, ?, ?, ?, ?)
    `);
    const result = db.transaction(() => {
      const marker = insertMarker.run(
        String(shop), normalizedBarcode,
        orderId ? String(orderId) : null,
        orderNumber ? String(orderNumber) : null,
        staff ? String(staff) : null, timestamp
      );
      if (countUnit) {
        orderSummaryStore.recordUnit({
          shop: String(shop), barcode: normalizedBarcode, itemKey, unitNumber, staff, createdAt: timestamp,
        });
      }
      return marker;
    })();

    return Number(result?.changes || 0) > 0;
  },

  startBuilderTimeSession({
    shop,
    sessionId,
    barcode,
    orderId = null,
    orderNumber = null,
    itemKey,
    itemLabel = '',
    sku = '',
    staff = null,
    startedAt = null,
    lastSeenAt = null,
  }) {
    const normalizedBarcode = normalizeBarcode(barcode);
    const normalizedSessionId = String(sessionId || '').trim();
    const normalizedItemKey = String(itemKey || '').trim();
    if (!shop || !normalizedSessionId || !normalizedBarcode || !normalizedItemKey) return false;

    const nowIso = new Date().toISOString();
    const safeStartedAt = startedAt || nowIso;
    const safeLastSeenAt = lastSeenAt || safeStartedAt;

    db.prepare(`
      INSERT OR REPLACE INTO builder_time_sessions
      (
        shop, sessionId, barcode, orderId, orderNumber, itemKey, itemLabel, sku, staff,
        startedAt, lastSeenAt, endedAt, elapsedMs, stopReason
      )
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, 0, NULL)
    `).run(
      String(shop),
      normalizedSessionId,
      normalizedBarcode,
      orderId ? String(orderId).trim() : null,
      orderNumber ? String(orderNumber).trim() : null,
      normalizedItemKey,
      String(itemLabel || '').trim(),
      normalizeBarcode(sku),
      staff ? String(staff).trim() : null,
      safeStartedAt,
      safeLastSeenAt
    );

    return true;
  },

  heartbeatBuilderTimeSession({ shop, sessionId, lastSeenAt = null }) {
    const normalizedSessionId = String(sessionId || '').trim();
    if (!shop || !normalizedSessionId) return false;

    const result = db.prepare(`
      UPDATE builder_time_sessions
      SET lastSeenAt = ?
      WHERE shop = ?
        AND sessionId = ?
        AND endedAt IS NULL
    `).run(lastSeenAt || new Date().toISOString(), String(shop), normalizedSessionId);

    return Number(result?.changes || 0) > 0;
  },

  stopBuilderTimeSession({
    shop,
    sessionId,
    elapsedMs = 0,
    endedAt = null,
    stopReason = '',
  }) {
    const normalizedSessionId = String(sessionId || '').trim();
    if (!shop || !normalizedSessionId) return false;

    const endedAtValue = endedAt || new Date().toISOString();
    const safeElapsedMs = Math.max(0, Math.floor(Number(elapsedMs) || 0));
    const result = db.prepare(`
      UPDATE builder_time_sessions
      SET
        endedAt = ?,
        lastSeenAt = ?,
        elapsedMs = ?,
        stopReason = ?
      WHERE shop = ?
        AND sessionId = ?
        AND endedAt IS NULL
    `).run(
      endedAtValue,
      endedAtValue,
      safeElapsedMs,
      String(stopReason || '').trim(),
      String(shop),
      normalizedSessionId
    );

    return Number(result?.changes || 0) > 0;
  },

  getBuilderTimeByItemKey({ shop, barcode, now = new Date() }) {
    const normalizedBarcode = normalizeBarcode(barcode);
    if (!shop || !normalizedBarcode) return {};

    const rows = db.prepare(`
      SELECT *
      FROM builder_time_sessions
      WHERE shop = ? AND barcode = ?
      ORDER BY startedAt ASC
    `).all(String(shop), normalizedBarcode);
    const totals = {};
    rows
      .map((row) => normalizeBuilderTimeSessionRecord(row, { now }))
      .filter(Boolean)
      .forEach((session) => {
        if (!session.itemKey) return;
        totals[session.itemKey] = (totals[session.itemKey] || 0) + Math.max(0, Number(session.elapsedMs) || 0);
      });

    return totals;
  },

  getBuilderTimeSummary({ shop, limit = 120, now = new Date() } = {}) {
    const normalizedShop = String(shop || '').trim();
    if (!normalizedShop) return summarizeBuilderTimeSessions([], { now });

    const safeLimit = Math.max(1, Math.min(500, Math.floor(Number(limit) || 120)));
    const rows = db.prepare(`
      SELECT *
      FROM builder_time_sessions
      WHERE shop = ?
      ORDER BY startedAt DESC
      LIMIT ?
    `).all(normalizedShop, safeLimit);

    return summarizeBuilderTimeSessions(rows, { now });
  },

  getPickListPickedProgress({ shop, barcode }) {
    const normalizedBarcode = normalizeBarcode(barcode);
    if (!shop || !normalizedBarcode) return {};

    const rows = db.prepare(`
      SELECT rowKey, pickedCount
      FROM pick_list_picked_progress
      WHERE shop = ? AND barcode = ?
    `).all(String(shop), normalizedBarcode);

    const pickedRowCounts = {};
    rows.forEach((row) => {
      if (!row?.rowKey) return;
      const pickedCount = Math.max(0, Number(row.pickedCount) || 0);
      if (pickedCount <= 0) return;
      pickedRowCounts[String(row.rowKey)] = pickedCount;
    });

    return pickedRowCounts;
  },

  setPickListPickedProgress({ shop, barcode, pickedRowCounts }) {
    const normalizedBarcode = normalizeBarcode(barcode);
    if (!shop || !normalizedBarcode) return;

    const entries = Object.entries(pickedRowCounts || {})
      .map(([rowKey, pickedCount]) => ({
        rowKey: String(rowKey || '').trim(),
        pickedCount: Math.max(0, Math.floor(Number(pickedCount) || 0)),
      }))
      .filter((entry) => entry.rowKey && entry.pickedCount > 0);

    const nowIso = new Date().toISOString();
    const deleteStmt = db.prepare(`
      DELETE FROM pick_list_picked_progress
      WHERE shop = ? AND barcode = ?
    `);
    const insertStmt = db.prepare(`
      INSERT OR REPLACE INTO pick_list_picked_progress
      (shop, barcode, rowKey, pickedCount, updatedAt)
      VALUES (?, ?, ?, ?, ?)
    `);

    const tx = db.transaction(() => {
      deleteStmt.run(String(shop), normalizedBarcode);
      entries.forEach((entry) => {
        insertStmt.run(String(shop), normalizedBarcode, entry.rowKey, entry.pickedCount, nowIso);
      });
    });

    tx();
  },

  getVerifyOrderProgress({ shop, barcode }) {
    const normalizedBarcode = normalizeBarcode(barcode);
    if (!shop || !normalizedBarcode) return {};

    const rows = db.prepare(`
      SELECT itemKey, scannedQty
      FROM verify_order_progress
      WHERE shop = ? AND barcode = ?
    `).all(String(shop), normalizedBarcode);

    const progressByItemKey = {};
    rows.forEach((row) => {
      if (!row?.itemKey) return;
      const qty = Math.max(0, Number(row.scannedQty) || 0);
      if (qty <= 0) return;
      progressByItemKey[String(row.itemKey)] = qty;
    });

    return progressByItemKey;
  },

  setVerifyOrderProgress({ shop, barcode, progressByItemKey }) {
    const normalizedBarcode = normalizeBarcode(barcode);
    if (!shop || !normalizedBarcode) return;

    const entries = Object.entries(progressByItemKey || {})
      .map(([itemKey, scannedQty]) => ({
        itemKey: String(itemKey || '').trim(),
        scannedQty: Math.max(0, Math.floor(Number(scannedQty) || 0)),
      }))
      .filter((entry) => entry.itemKey && entry.scannedQty > 0);

    const nowIso = new Date().toISOString();
    const deleteStmt = db.prepare(`
      DELETE FROM verify_order_progress
      WHERE shop = ? AND barcode = ?
    `);
    const insertStmt = db.prepare(`
      INSERT OR REPLACE INTO verify_order_progress
      (shop, barcode, itemKey, scannedQty, updatedAt)
      VALUES (?, ?, ?, ?, ?)
    `);

    const tx = db.transaction(() => {
      deleteStmt.run(String(shop), normalizedBarcode);
      entries.forEach((entry) => {
        insertStmt.run(String(shop), normalizedBarcode, entry.itemKey, entry.scannedQty, nowIso);
      });
    });

    tx();
  },

  getQcOrderProgress({ shop, barcode }) {
    const normalizedBarcode = normalizeBarcode(barcode);
    if (!shop || !normalizedBarcode) return {};

    const rows = db.prepare(`
      SELECT itemKey, passedQty, failedQty
      FROM qc_order_progress
      WHERE shop = ? AND barcode = ?
    `).all(String(shop), normalizedBarcode);

    const progressByItemKey = {};
    rows.forEach((row) => {
      if (!row?.itemKey) return;
      const passedQty = Math.max(0, Number(row.passedQty) || 0);
      const failedQty = Math.max(0, Number(row.failedQty) || 0);
      if (passedQty <= 0 && failedQty <= 0) return;
      progressByItemKey[String(row.itemKey)] = { passedQty, failedQty };
    });

    return progressByItemKey;
  },

  setQcOrderProgress({ shop, barcode, progressByItemKey }) {
    const normalizedBarcode = normalizeBarcode(barcode);
    if (!shop || !normalizedBarcode) return;

    const entries = Object.entries(progressByItemKey || {})
      .map(([itemKey, value]) => {
        const source = value && typeof value === 'object' ? value : {};
        return {
          itemKey: String(itemKey || '').trim(),
          passedQty: Math.max(0, Math.floor(Number(source.passedQty) || 0)),
          failedQty: Math.max(0, Math.floor(Number(source.failedQty) || 0)),
        };
      })
      .filter((entry) => entry.itemKey && (entry.passedQty > 0 || entry.failedQty > 0));

    const nowIso = new Date().toISOString();
    const deleteStmt = db.prepare(`
      DELETE FROM qc_order_progress
      WHERE shop = ? AND barcode = ?
    `);
    const insertStmt = db.prepare(`
      INSERT OR REPLACE INTO qc_order_progress
      (shop, barcode, itemKey, passedQty, failedQty, updatedAt)
      VALUES (?, ?, ?, ?, ?, ?)
    `);

    const tx = db.transaction(() => {
      deleteStmt.run(String(shop), normalizedBarcode);
      entries.forEach((entry) => {
        insertStmt.run(
          String(shop),
          normalizedBarcode,
          entry.itemKey,
          entry.passedQty,
          entry.failedQty,
          nowIso
        );
      });
    });

    tx();
  },

  setWholesaleBuildProgress({ shop, barcode, progressByItemKey }) {
    const normalizedBarcode = normalizeBarcode(barcode);
    if (!shop || !normalizedBarcode) return;

    const entries = Object.entries(progressByItemKey || {})
      .map(([itemKey, scannedQty]) => ({
        itemKey: String(itemKey || '').trim(),
        scannedQty: Math.max(0, Number(scannedQty) || 0),
      }))
      .filter((entry) => entry.itemKey && entry.scannedQty > 0);

    const nowIso = new Date().toISOString();
    const deleteStmt = db.prepare(`
      DELETE FROM wholesale_build_progress
      WHERE shop = ? AND barcode = ?
    `);
    const insertStmt = db.prepare(`
      INSERT OR REPLACE INTO wholesale_build_progress
      (shop, barcode, itemKey, scannedQty, updatedAt)
      VALUES (?, ?, ?, ?, ?)
    `);

    const tx = db.transaction(() => {
      deleteStmt.run(String(shop), normalizedBarcode);
      entries.forEach((entry) => {
        insertStmt.run(String(shop), normalizedBarcode, entry.itemKey, entry.scannedQty, nowIso);
      });
    });

    tx();
  },

  saveOrderTrackerSnapshot({
    shop,
    orderId,
    barcode,
    orderNumber,
    orderCreatedAt,
    currentStage,
    workflowStatus,
    lineItems,
    legacyEvents = [],
    appendEventIfStageChanged = false,
    sourceTag = null,
    staff = null,
  }) {
    const normalizedBarcode = normalizeBarcode(barcode);
    const normalizedOrderId = String(orderId || '').trim();
    const normalizedOrderNumber = String(orderNumber || '').trim();
    const stageKey = String(currentStage?.key || '').trim();

    if (!shop || !normalizedOrderId || !normalizedBarcode || !normalizedOrderNumber || !stageKey) {
      return null;
    }

    const nowIso = new Date().toISOString();
    const safeLineItems = Array.isArray(lineItems) ? lineItems : [];
    const serializedLineItems = JSON.stringify(safeLineItems);
    const stageLabel = String(currentStage?.label || stageKey).trim();
    const stageDescription = String(currentStage?.description || '').trim();
    const stageTone = String(currentStage?.tone || 'info').trim();
    const stageProgress = Number.isFinite(Number(currentStage?.progress))
      ? Number(currentStage.progress)
      : 0;
    const stageIsTerminal = currentStage?.isTerminal ? 1 : 0;
    const normalizedWorkflowStatus = String(workflowStatus || '').trim() || null;
    const normalizedStaff = String(staff || '').trim() || null;
    const safeLegacyEvents = Array.isArray(legacyEvents)
      ? legacyEvents
          .map((event) => ({
            stageKey: String(event?.stageKey || '').trim(),
            stageLabel: String(event?.stageLabel || '').trim(),
            stageDescription: String(event?.stageDescription || '').trim(),
            sourceTag: String(event?.sourceTag || '').trim() || null,
            staff: String(event?.staff || '').trim() || null,
            createdAt: String(event?.createdAt || '').trim() || null,
          }))
          .filter((event) => event.stageKey && event.stageLabel)
      : [];

    const existing = db.prepare(`
      SELECT publicToken, currentStageKey, lastEventAt
      FROM order_trackers
      WHERE shop = ? AND orderId = ?
    `).get(String(shop), normalizedOrderId);

    const publicToken = existing?.publicToken || generatePublicToken();

    const countRow = db.prepare(`
      SELECT COUNT(*) AS count
      FROM order_tracker_events
      WHERE shop = ? AND orderId = ?
    `).get(String(shop), normalizedOrderId);
    const existingEventCount = Number(countRow?.count || 0);
    const hasEvents = existingEventCount > 0;
    const shouldSeedLegacyEvents = safeLegacyEvents.length > 0 && (
      !hasEvents ||
      (existingEventCount === 1 && existing?.currentStageKey === 'received')
    );

    const insertOrUpdateStmt = db.prepare(`
      INSERT INTO order_trackers (
        shop, orderId, barcode, orderNumber, publicToken,
        currentStageKey, currentStageLabel, currentStageDescription,
        currentStageTone, currentStageProgress, currentStageIsTerminal,
        workflowStatus, orderCreatedAt, lineItemsJson, updatedAt, lastEventAt
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(shop, orderId) DO UPDATE SET
        barcode = excluded.barcode,
        orderNumber = excluded.orderNumber,
        currentStageKey = excluded.currentStageKey,
        currentStageLabel = excluded.currentStageLabel,
        currentStageDescription = excluded.currentStageDescription,
        currentStageTone = excluded.currentStageTone,
        currentStageProgress = excluded.currentStageProgress,
        currentStageIsTerminal = excluded.currentStageIsTerminal,
        workflowStatus = excluded.workflowStatus,
        orderCreatedAt = COALESCE(order_trackers.orderCreatedAt, excluded.orderCreatedAt),
        lineItemsJson = excluded.lineItemsJson,
        updatedAt = excluded.updatedAt,
        lastEventAt = excluded.lastEventAt
    `);

    const insertEventStmt = db.prepare(`
      INSERT INTO order_tracker_events (
        shop, orderId, stageKey, stageLabel, stageDescription, sourceTag, staff, createdAt
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `);

    const tx = db.transaction(() => {
      let lastEventAt = existing?.lastEventAt || nowIso;
      let priorStageKey = existing?.currentStageKey || 'received';

      if (!hasEvents) {
        const initialCreatedAt = orderCreatedAt || nowIso;
        insertEventStmt.run(
          String(shop),
          normalizedOrderId,
          'received',
          'Order received',
          'We have your order and it is in the queue.',
          null,
          null,
          initialCreatedAt
        );
        lastEventAt = initialCreatedAt;
      }

      if (shouldSeedLegacyEvents) {
        safeLegacyEvents.forEach((event) => {
          const eventCreatedAt = event.createdAt || nowIso;
          insertEventStmt.run(
            String(shop),
            normalizedOrderId,
            event.stageKey,
            event.stageLabel,
            event.stageDescription,
            event.sourceTag,
            event.staff,
            eventCreatedAt
          );
          priorStageKey = event.stageKey;
          lastEventAt = eventCreatedAt;
        });
      }

      if (
        appendEventIfStageChanged &&
        stageKey !== 'received' &&
        stageKey !== priorStageKey
      ) {
        insertEventStmt.run(
          String(shop),
          normalizedOrderId,
          stageKey,
          stageLabel,
          stageDescription,
          sourceTag ? String(sourceTag) : null,
          normalizedStaff,
          nowIso
        );
        lastEventAt = nowIso;
      }

      insertOrUpdateStmt.run(
        String(shop),
        normalizedOrderId,
        normalizedBarcode,
        normalizedOrderNumber,
        publicToken,
        stageKey,
        stageLabel,
        stageDescription,
        stageTone,
        stageProgress,
        stageIsTerminal,
        normalizedWorkflowStatus,
        orderCreatedAt || null,
        serializedLineItems,
        nowIso,
        lastEventAt
      );
    });

    tx();

    return {
      publicToken,
      lastEventAt: existing?.lastEventAt || nowIso,
    };
  },

  upsertAwaitingPartsItems({
    shop,
    orderId,
    orderNumber,
    reportedBy,
    items = [],
    createdAt,
  }) {
    const normalizedOrderId = String(orderId || '').trim();
    const normalizedOrderNumber = String(orderNumber || '').trim();
    if (!shop || !normalizedOrderId || !normalizedOrderNumber) {
      return { openItemCount: 0 };
    }

    const nowIso = createdAt || new Date().toISOString();
    const normalizedItems = Object.values((items || []).reduce((acc, item) => {
      const partSku = normalizeBarcode(item?.partSku || item?.sku);
      if (!partSku) return acc;

      const key = partSku;
      const quantity = Math.max(1, Number(item?.quantity) || 1);
      if (!acc[key]) {
        acc[key] = {
          partSku,
          partTypeRaw: String(item?.partTypeRaw || item?.type || 'UNKNOWN').trim().toUpperCase() || 'UNKNOWN',
          partTypeGroup: String(item?.partTypeGroup || 'UNKNOWN').trim().toUpperCase() || 'UNKNOWN',
          quantity: 0,
        };
      }

      acc[key].quantity += quantity;
      return acc;
    }, {}));

    const existingOpenRows = db.prepare(`
      SELECT id, partSku
      FROM awaiting_parts_items
      WHERE shop = ? AND orderId = ? AND resolvedAt IS NULL
    `).all(String(shop), normalizedOrderId);

    const existingBySku = new Map(
      existingOpenRows.map((row) => [String(row.partSku || '').trim().toUpperCase(), row])
    );
    const nextSkuSet = new Set(normalizedItems.map((item) => item.partSku));

    const insertStmt = db.prepare(`
      INSERT INTO awaiting_parts_items (
        shop, orderId, orderNumber, partSku, partTypeRaw, partTypeGroup,
        quantity, reportedBy, createdAt, updatedAt, resolvedAt
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)
    `);

    const updateStmt = db.prepare(`
      UPDATE awaiting_parts_items
      SET orderNumber = ?, partTypeRaw = ?, partTypeGroup = ?, quantity = ?, reportedBy = ?, updatedAt = ?
      WHERE id = ?
    `);

    const resolveStmt = db.prepare(`
      UPDATE awaiting_parts_items
      SET resolvedAt = ?, updatedAt = ?
      WHERE id = ?
    `);

    const tx = db.transaction(() => {
      normalizedItems.forEach((item) => {
        const existing = existingBySku.get(item.partSku);
        if (existing) {
          updateStmt.run(
            normalizedOrderNumber,
            item.partTypeRaw,
            item.partTypeGroup,
            item.quantity,
            reportedBy ? String(reportedBy) : null,
            nowIso,
            existing.id
          );
          return;
        }

        insertStmt.run(
          String(shop),
          normalizedOrderId,
          normalizedOrderNumber,
          item.partSku,
          item.partTypeRaw,
          item.partTypeGroup,
          item.quantity,
          reportedBy ? String(reportedBy) : null,
          nowIso,
          nowIso
        );
      });

      existingOpenRows.forEach((row) => {
        const partSku = String(row.partSku || '').trim().toUpperCase();
        if (nextSkuSet.has(partSku)) return;
        resolveStmt.run(nowIso, nowIso, row.id);
      });
    });

    tx();

    return { openItemCount: normalizedItems.length };
  },

  resolveAwaitingPartsForOrder({ shop, orderId, resolvedAt }) {
    const normalizedOrderId = String(orderId || '').trim();
    if (!shop || !normalizedOrderId) {
      return 0;
    }

    const nowIso = resolvedAt || new Date().toISOString();
    const result = db.prepare(`
      UPDATE awaiting_parts_items
      SET resolvedAt = ?, updatedAt = ?
      WHERE shop = ? AND orderId = ? AND resolvedAt IS NULL
    `).run(nowIso, nowIso, String(shop), normalizedOrderId);

    return Number(result?.changes || 0);
  },

  resolveAwaitingPartItem({ shop, orderId, partSku, resolvedAt }) {
    const normalizedOrderId = String(orderId || '').trim();
    const normalizedPartSku = normalizeBarcode(partSku);
    if (!shop || !normalizedOrderId || !normalizedPartSku) {
      return 0;
    }

    const nowIso = resolvedAt || new Date().toISOString();
    const result = db.prepare(`
      UPDATE awaiting_parts_items
      SET resolvedAt = ?, updatedAt = ?
      WHERE shop = ?
        AND orderId = ?
        AND partSku = ?
        AND resolvedAt IS NULL
    `).run(nowIso, nowIso, String(shop), normalizedOrderId, normalizedPartSku);

    return Number(result?.changes || 0);
  },

  getOpenAwaitingPartsItemsForOrder({ shop, orderId }) {
    const normalizedOrderId = String(orderId || '').trim();
    if (!shop || !normalizedOrderId) {
      return [];
    }

    const rows = db.prepare(`
      SELECT partSku, quantity
      FROM awaiting_parts_items
      WHERE shop = ? AND orderId = ? AND resolvedAt IS NULL
      ORDER BY partSku ASC
    `).all(String(shop), normalizedOrderId);

    return rows.map((row) => ({
      partSku: normalizeBarcode(row?.partSku),
      quantity: Math.max(1, Number(row?.quantity) || 1),
    })).filter((row) => row.partSku);
  },

  getOpenAwaitingPartsSkusForOrder({ shop, orderId }) {
    return this.getOpenAwaitingPartsItemsForOrder({ shop, orderId })
      .map((item) => item.partSku);
  },

  getPrintQueueSettings({ shop } = {}) {
    const normalizedShop = String(shop || '').trim();
    if (!normalizedShop) {
      return normalizePrintQueueSettings(null);
    }

    const row = db.prepare(`
      SELECT *
      FROM print_queue_settings
      WHERE shop = ?
      LIMIT 1
    `).get(normalizedShop);

    return normalizePrintQueueSettings(row);
  },

  updatePrintQueueSettings({ shop, driveFolderIds = [], stlExtensions = 'form,stl,3mf', updatedBy = null } = {}) {
    const normalizedShop = String(shop || '').trim();
    if (!normalizedShop) {
      return normalizePrintQueueSettings(null);
    }

    const normalizedFolderIds = Array.from(new Set((Array.isArray(driveFolderIds) ? driveFolderIds : [])
      .map((folderId) => String(folderId || '').trim())
      .filter(Boolean)));
    const normalizedExtensions = String(stlExtensions || 'form,stl,3mf')
      .split(',')
      .map((extension) => extension.trim().replace(/^\./, '').toLowerCase())
      .filter(Boolean)
      .join(',') || 'form,stl,3mf';
    const nowIso = new Date().toISOString();

    db.prepare(`
      INSERT INTO print_queue_settings (
        shop, driveFolderIdsJson, stlExtensions, updatedBy, updatedAt
      ) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(shop) DO UPDATE SET
        driveFolderIdsJson = excluded.driveFolderIdsJson,
        stlExtensions = excluded.stlExtensions,
        updatedBy = excluded.updatedBy,
        updatedAt = excluded.updatedAt
    `).run(
      normalizedShop,
      JSON.stringify(normalizedFolderIds),
      normalizedExtensions,
      updatedBy ? String(updatedBy).trim() : null,
      nowIso
    );

    return this.getPrintQueueSettings({ shop: normalizedShop });
  },

  getPrintPartOrientation({ shop, sku } = {}) {
    const normalizedShop = String(shop || '').trim();
    const normalizedSku = normalizeBarcode(sku);
    if (!normalizedShop || !normalizedSku) return null;

    const row = db.prepare(`
      SELECT *
      FROM print_part_orientations
      WHERE shop = ?
        AND sku = ?
      LIMIT 1
    `).get(normalizedShop, normalizedSku);

    return normalizePrintPartOrientationRecord(row);
  },

  getPrintPartOrientationsForSkus({ shop, skus = [] } = {}) {
    const normalizedShop = String(shop || '').trim();
    const normalizedSkus = Array.from(new Set((Array.isArray(skus) ? skus : [])
      .map(normalizeBarcode)
      .filter(Boolean)));
    if (!normalizedShop || normalizedSkus.length === 0) return {};

    const placeholders = normalizedSkus.map(() => '?').join(', ');
    const rows = db.prepare(`
      SELECT *
      FROM print_part_orientations
      WHERE shop = ?
        AND sku IN (${placeholders})
    `).all(normalizedShop, ...normalizedSkus);

    return rows.reduce((acc, row) => {
      const record = normalizePrintPartOrientationRecord(row);
      if (record?.sku) acc[record.sku] = record;
      return acc;
    }, {});
  },

  listPrintPartOrientations({ shop, limit = 50 } = {}) {
    const normalizedShop = String(shop || '').trim();
    const safeLimit = Math.min(200, Math.max(1, Number(limit) || 50));
    if (!normalizedShop) return [];

    return db.prepare(`
      SELECT *
      FROM print_part_orientations
      WHERE shop = ?
      ORDER BY updatedAt DESC
      LIMIT ?
    `).all(normalizedShop, safeLimit).map(normalizePrintPartOrientationRecord).filter(Boolean);
  },

  savePrintPartOrientation({
    shop,
    sku,
    driveFile = null,
    orientation = {},
    lockMode = 'LOCKED_XY_ROTATION_FREE_TRANSLATION',
    updatedBy = null,
  } = {}) {
    const normalizedShop = String(shop || '').trim();
    const normalizedSku = normalizeBarcode(sku);
    if (!normalizedShop || !normalizedSku) return null;

    const normalizedOrientation = normalizeOrientationValue(orientation);
    const normalizedLockMode = String(lockMode || 'LOCKED_XY_ROTATION_FREE_TRANSLATION').trim()
      || 'LOCKED_XY_ROTATION_FREE_TRANSLATION';
    const nowIso = new Date().toISOString();

    db.prepare(`
      INSERT INTO print_part_orientations (
        shop, sku, driveFileId, driveFileName, driveModifiedTime, driveSize,
        orientationJson, lockMode, updatedBy, updatedAt
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(shop, sku) DO UPDATE SET
        driveFileId = excluded.driveFileId,
        driveFileName = excluded.driveFileName,
        driveModifiedTime = excluded.driveModifiedTime,
        driveSize = excluded.driveSize,
        orientationJson = excluded.orientationJson,
        lockMode = excluded.lockMode,
        updatedBy = excluded.updatedBy,
        updatedAt = excluded.updatedAt
    `).run(
      normalizedShop,
      normalizedSku,
      String(driveFile?.id || '').trim(),
      String(driveFile?.name || '').trim(),
      String(driveFile?.modifiedTime || '').trim(),
      String(driveFile?.size || '').trim(),
      JSON.stringify(normalizedOrientation),
      normalizedLockMode,
      updatedBy ? String(updatedBy).trim() : null,
      nowIso
    );

    return this.getPrintPartOrientation({ shop: normalizedShop, sku: normalizedSku });
  },

  createShippingQuote({
    shop,
    barcode,
    orderNumber = null,
    shipment = null,
    rate = null,
    weightGrams,
    expiresAt = null,
  } = {}) {
    const normalizedShop = String(shop || '').trim();
    const normalizedBarcode = normalizeBarcode(barcode);
    const normalizedShipmentId = String(shipment?.shipmentId || rate?.shipmentId || '').trim();
    const normalizedRateId = String(rate?.rateId || '').trim();
    const safeWeightGrams = Math.max(1, Math.floor(Number(weightGrams) || 0));
    if (!normalizedShop || !normalizedBarcode || !normalizedShipmentId || !normalizedRateId || !safeWeightGrams) {
      return null;
    }

    const money = normalizeShippingMoneyFromRate(rate);
    const quoteId = generateShippingQuoteId();
    const nowIso = new Date().toISOString();
    const expiresIso = expiresAt || new Date(Date.now() + 10 * 60 * 1000).toISOString();

    db.prepare(`
      INSERT INTO shipping_label_quotes (
        quoteId, shop, barcode, orderNumber, shipmentId, rateId, weightGrams,
        serviceCode, serviceName, carrierCode, carrierName, priceAmount, priceCurrency,
        rateJson, shipmentJson, createdAt, expiresAt, purchasedLabelId
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)
    `).run(
      quoteId,
      normalizedShop,
      normalizedBarcode,
      orderNumber ? String(orderNumber).trim() : null,
      normalizedShipmentId,
      normalizedRateId,
      safeWeightGrams,
      String(rate?.serviceCode || '').trim() || null,
      String(rate?.serviceName || '').trim() || null,
      String(rate?.carrierCode || '').trim() || null,
      String(rate?.carrierName || '').trim() || null,
      Number(money.amount || 0),
      money.currency || null,
      JSON.stringify(rate || {}),
      JSON.stringify(shipment || {}),
      nowIso,
      expiresIso
    );

    return this.getShippingQuote({ shop: normalizedShop, quoteId });
  },

  getShippingQuote({ shop, quoteId } = {}) {
    const normalizedShop = String(shop || '').trim();
    const normalizedQuoteId = String(quoteId || '').trim();
    if (!normalizedShop || !normalizedQuoteId) return null;

    const row = db.prepare(`
      SELECT *
      FROM shipping_label_quotes
      WHERE shop = ?
        AND quoteId = ?
      LIMIT 1
    `).get(normalizedShop, normalizedQuoteId);

    return normalizeShippingQuoteRecord(row);
  },

  markShippingQuotePurchased({ shop, quoteId, labelId } = {}) {
    const normalizedShop = String(shop || '').trim();
    const normalizedQuoteId = String(quoteId || '').trim();
    const normalizedLabelId = String(labelId || '').trim();
    if (!normalizedShop || !normalizedQuoteId || !normalizedLabelId) return false;

    const result = db.prepare(`
      UPDATE shipping_label_quotes
      SET purchasedLabelId = ?
      WHERE shop = ?
        AND quoteId = ?
    `).run(normalizedLabelId, normalizedShop, normalizedQuoteId);

    return Number(result?.changes || 0) > 0;
  },

  upsertShippingLabel({
    shop,
    barcode,
    orderNumber = null,
    quoteId = null,
    label = null,
    rate = null,
  } = {}) {
    const normalizedShop = String(shop || '').trim();
    const normalizedBarcode = normalizeBarcode(barcode);
    const normalizedLabelId = String(label?.labelId || '').trim();
    const normalizedShipmentId = String(label?.shipmentId || rate?.shipmentId || '').trim();
    if (!normalizedShop || !normalizedBarcode || !normalizedLabelId || !normalizedShipmentId) {
      return null;
    }

    const money = normalizeShippingMoneyFromRate(label?.shipmentCost ? { totalAmount: label.shipmentCost } : rate);
    const nowIso = new Date().toISOString();
    db.prepare(`
      INSERT INTO shipping_labels (
        shop, labelId, barcode, orderNumber, shipmentId, rateId, quoteId,
        trackingNumber, labelUrl, status, priceAmount, priceCurrency,
        printNodeJobId, printStatus, printError, labelJson, createdAt, updatedAt, printedAt
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, NULL, ?, ?, ?, NULL)
      ON CONFLICT(shop, labelId) DO UPDATE SET
        barcode = excluded.barcode,
        orderNumber = COALESCE(excluded.orderNumber, shipping_labels.orderNumber),
        shipmentId = excluded.shipmentId,
        rateId = COALESCE(excluded.rateId, shipping_labels.rateId),
        quoteId = COALESCE(excluded.quoteId, shipping_labels.quoteId),
        trackingNumber = COALESCE(excluded.trackingNumber, shipping_labels.trackingNumber),
        labelUrl = COALESCE(excluded.labelUrl, shipping_labels.labelUrl),
        status = COALESCE(excluded.status, shipping_labels.status),
        priceAmount = CASE WHEN excluded.priceAmount > 0 THEN excluded.priceAmount ELSE shipping_labels.priceAmount END,
        priceCurrency = COALESCE(excluded.priceCurrency, shipping_labels.priceCurrency),
        labelJson = excluded.labelJson,
        updatedAt = excluded.updatedAt
    `).run(
      normalizedShop,
      normalizedLabelId,
      normalizedBarcode,
      orderNumber ? String(orderNumber).trim() : null,
      normalizedShipmentId,
      String(label?.rateId || rate?.rateId || '').trim() || null,
      quoteId ? String(quoteId).trim() : null,
      String(label?.trackingNumber || '').trim() || null,
      String(label?.labelUrl || '').trim() || null,
      String(label?.status || '').trim() || null,
      Number(money.amount || 0),
      money.currency || null,
      JSON.stringify(label || {}),
      nowIso,
      nowIso
    );

    return this.getShippingLabel({ shop: normalizedShop, labelId: normalizedLabelId });
  },

  getShippingLabel({ shop, labelId } = {}) {
    const normalizedShop = String(shop || '').trim();
    const normalizedLabelId = String(labelId || '').trim();
    if (!normalizedShop || !normalizedLabelId) return null;

    const row = db.prepare(`
      SELECT *
      FROM shipping_labels
      WHERE shop = ?
        AND labelId = ?
      LIMIT 1
    `).get(normalizedShop, normalizedLabelId);

    return normalizeShippingLabelRecord(row);
  },

  getShippingLabelsForShipment({ shop, shipmentId } = {}) {
    const normalizedShop = String(shop || '').trim();
    const normalizedShipmentId = String(shipmentId || '').trim();
    if (!normalizedShop || !normalizedShipmentId) return [];

    return db.prepare(`
      SELECT *
      FROM shipping_labels
      WHERE shop = ?
        AND shipmentId = ?
      ORDER BY createdAt DESC
    `).all(normalizedShop, normalizedShipmentId)
      .map(normalizeShippingLabelRecord)
      .filter(Boolean);
  },

  updateShippingLabelPrintResult({
    shop,
    labelId,
    printNodeJobId = null,
    printStatus = null,
    printError = null,
  } = {}) {
    const normalizedShop = String(shop || '').trim();
    const normalizedLabelId = String(labelId || '').trim();
    if (!normalizedShop || !normalizedLabelId) return null;

    const normalizedPrintStatus = String(printStatus || '').trim() || null;
    const normalizedPrintError = String(printError || '').trim() || null;
    const nowIso = new Date().toISOString();
    const printedAt = normalizedPrintStatus === 'submitted' || normalizedPrintStatus === 'already_submitted'
      ? nowIso
      : null;

    db.prepare(`
      UPDATE shipping_labels
      SET printNodeJobId = ?,
          printStatus = ?,
          printError = ?,
          printedAt = COALESCE(?, printedAt),
          updatedAt = ?
      WHERE shop = ?
        AND labelId = ?
    `).run(
      printNodeJobId ? String(printNodeJobId).trim() : null,
      normalizedPrintStatus,
      normalizedPrintError,
      printedAt,
      nowIso,
      normalizedShop,
      normalizedLabelId
    );

    return this.getShippingLabel({ shop: normalizedShop, labelId: normalizedLabelId });
  },

  updateShippingLabelStatus({
    shop,
    labelId,
    status,
    label = null,
  } = {}) {
    const normalizedShop = String(shop || '').trim();
    const normalizedLabelId = String(labelId || '').trim();
    const normalizedStatus = String(status || '').trim() || null;
    if (!normalizedShop || !normalizedLabelId || !normalizedStatus) return null;

    const nowIso = new Date().toISOString();
    db.prepare(`
      UPDATE shipping_labels
      SET status = ?,
          labelJson = COALESCE(?, labelJson),
          updatedAt = ?
      WHERE shop = ?
        AND labelId = ?
    `).run(
      normalizedStatus,
      label ? JSON.stringify(label) : null,
      nowIso,
      normalizedShop,
      normalizedLabelId
    );

    return this.getShippingLabel({ shop: normalizedShop, labelId: normalizedLabelId });
  },

  getOpenAwaitingPartsItemsForSkus({ shop, skus = [] } = {}) {
    const normalizedShop = String(shop || '').trim();
    const normalizedSkus = Array.from(new Set((Array.isArray(skus) ? skus : [])
      .map(normalizeBarcode)
      .filter(Boolean)));

    if (!normalizedShop || normalizedSkus.length === 0) {
      return [];
    }

    const placeholders = normalizedSkus.map(() => '?').join(', ');
    const rows = db.prepare(`
      SELECT
        api.partSku AS partSku,
        api.partTypeRaw AS partTypeRaw,
        api.partTypeGroup AS partTypeGroup,
        api.orderId AS orderId,
        api.orderNumber AS orderNumber,
        api.quantity AS quantity,
        api.reportedBy AS reportedBy,
        api.createdAt AS createdAt,
        api.updatedAt AS updatedAt
      FROM awaiting_parts_items api
      INNER JOIN order_trackers ot
        ON ot.shop = api.shop
       AND ot.orderId = api.orderId
      WHERE api.shop = ?
        AND api.resolvedAt IS NULL
        AND api.partSku IN (${placeholders})
        AND ot.currentStageKey = 'awaiting_parts'
        AND COALESCE(UPPER(ot.workflowStatus), '') != 'CANCELLED'
      ORDER BY api.partSku ASC, api.createdAt ASC, api.orderNumber ASC
    `).all(normalizedShop, ...normalizedSkus);

    return rows.map((row) => ({
      partSku: normalizeBarcode(row.partSku),
      partTypeRaw: String(row.partTypeRaw || 'UNKNOWN').trim().toUpperCase() || 'UNKNOWN',
      partTypeGroup: String(row.partTypeGroup || 'UNKNOWN').trim().toUpperCase() || 'UNKNOWN',
      orderId: String(row.orderId || '').trim(),
      orderNumber: String(row.orderNumber || '').trim(),
      quantity: Math.max(1, Number(row.quantity) || 1),
      reportedBy: String(row.reportedBy || '').trim(),
      createdAt: row.createdAt || null,
      updatedAt: row.updatedAt || null,
    })).filter((row) => row.partSku && row.orderId);
  },

  addPrintQueueItems({ shop, items = [], createdBy = null }) {
    const normalizedShop = String(shop || '').trim();
    if (!normalizedShop) return [];

    const nowIso = new Date().toISOString();
    const safeCreatedBy = createdBy ? String(createdBy).trim() : null;
    const normalizedItems = (Array.isArray(items) ? items : [])
      .map((item) => {
        const queueKey = normalizePrintQueueKey(item?.queueKey);
        const prototype = queueKey === 'sls' && isCustomPreformFile(item);
        const sourceType = prototype || String(item?.sourceType || '').trim().toLowerCase() === 'custom' ? 'custom' : 'catalog';
        const sku = normalizeBarcode(item?.sku);
        const rootSku = normalizeBarcode(item?.rootSku || sku);
        const parentSku = normalizeBarcode(item?.parentSku);
        const title = String(item?.title || sku || 'Custom print file').trim();
        const location = String(item?.location || '').trim();
        const quantity = Math.max(1, Math.floor(Number(item?.quantity) || 1));
        const rsq = Number(item?.rsq) > 0 ? Math.floor(Number(item.rsq)) : null;
        const stageKey = String(item?.stageKey || 'needs_printed').trim().toLowerCase();
        const childItems = Array.isArray(item?.childItems)
          ? item.childItems.map((childItem) => ({
              sku: normalizeBarcode(childItem?.sku),
              parentSku: normalizeBarcode(childItem?.parentSku),
              title: String(childItem?.title || childItem?.sku || '').trim(),
              typeRaw: String(childItem?.typeRaw || 'UNKNOWN').trim().toUpperCase(),
              isRework: childItem?.isRework === true,
              requiresModelFile: childItem?.requiresModelFile !== false,
              location: String(childItem?.location || '').trim(),
              quantity: Math.max(1, Math.floor(Number(childItem?.quantity) || 1)),
              rsq: Number(childItem?.rsq) > 0 ? Math.floor(Number(childItem.rsq)) : null,
              quantityMultiplier: Math.max(1, Number(childItem?.quantityMultiplier) || 1),
              notes: String(childItem?.notes || '').trim(),
            })).filter((childItem) => childItem.sku)
          : [];

        return {
          queueKey,
          sourceType,
          isRework: !prototype && item?.isRework === true,
          requiresModelFile: sourceType === 'custom' || queueKey === 'fdm' || item?.requiresModelFile !== false,
          sku,
          rootSku,
          parentSku,
          title,
          typeRaw: String(item?.typeRaw || (sourceType === 'custom' ? 'CUSTOM' : 'UNKNOWN')).trim().toUpperCase(),
          location,
          quantity,
          rsq,
          stageKey,
          childItems,
          customFileName: String(item?.customFileName || '').trim(),
          customFileUrl: String(item?.customFileUrl || '').trim(),
          notes: String(item?.notes || '').trim(),
        };
      })
      .filter((item) => item.title && item.quantity > 0);

    if (normalizedItems.length === 0) return [];

    const insertStmt = db.prepare(`
      INSERT INTO print_queue_items (
        shop, queueKey, sourceType, sku, rootSku, parentSku, title, typeRaw, location, quantity, rsq,
        stageKey, childItemsJson, customFileName, customFileUrl, notes, createdBy, createdAt, updatedAt, preDyeAt, completedAt, isRework, requiresModelFile
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    const getStmt = db.prepare(`
      SELECT *
      FROM print_queue_items
      WHERE id = ?
    `);
    const insertedRows = [];

    const tx = db.transaction(() => {
      normalizedItems.forEach((item) => {
        const completedAt = item.stageKey === 'complete' ? nowIso : null;
        const result = insertStmt.run(
          normalizedShop,
          item.queueKey,
          item.sourceType,
          item.sku || null,
          item.rootSku || null,
          item.parentSku || null,
          item.title,
          item.typeRaw,
          item.location || null,
          item.quantity,
          item.rsq,
          item.stageKey,
          JSON.stringify(item.childItems || []),
          item.customFileName || null,
          item.customFileUrl || null,
          item.notes || null,
          safeCreatedBy,
          nowIso,
          nowIso,
          item.stageKey === 'pre_dye' ? nowIso : null,
          completedAt,
          item.isRework ? 1 : 0,
          item.requiresModelFile ? 1 : 0
        );

        insertedRows.push(buildPrintQueueItemRecord(getStmt.get(Number(result.lastInsertRowid))));
      });
    });

    tx();
    return insertedRows.filter(Boolean);
  },

  getPrintQueueItem({ shop, id } = {}) {
    const normalizedShop = String(shop || '').trim();
    const normalizedId = Number(id);
    if (!normalizedShop || !Number.isInteger(normalizedId) || normalizedId <= 0) return null;

    const row = db.prepare(`
      SELECT *
      FROM print_queue_items
      WHERE shop = ?
        AND id = ?
        AND removedAt IS NULL
      LIMIT 1
    `).get(normalizedShop, normalizedId);

    return buildPrintQueueItemRecord(row);
  },

  getPrintQueueItems({ shop, queueKey = 'sls', completeLimit = 80 } = {}) {
    const normalizedShop = String(shop || '').trim();
    const normalizedQueueKey = normalizePrintQueueKey(queueKey);
    if (!normalizedShop) return [];

    const openRows = db.prepare(`
      SELECT *
      FROM print_queue_items
      WHERE shop = ?
        AND queueKey = ?
        AND putAwayAt IS NULL
        AND removedAt IS NULL
        AND completedAt IS NULL
      ORDER BY updatedAt DESC, id DESC
    `).all(normalizedShop, normalizedQueueKey);

    const completedRows = db.prepare(`
      SELECT *
      FROM print_queue_items
      WHERE shop = ?
        AND queueKey = ?
        AND putAwayAt IS NULL
        AND removedAt IS NULL
        AND completedAt IS NOT NULL
      ORDER BY completedAt DESC, id DESC
      LIMIT ?
    `).all(normalizedShop, normalizedQueueKey, Math.max(0, Math.floor(Number(completeLimit) || 0)));

    return [...openRows, ...completedRows].map(buildPrintQueueItemRecord).filter(Boolean);
  },

  getActivePrintQueueItems({ shop, queueKey = 'sls' } = {}) {
    const normalizedShop = String(shop || '').trim();
    const normalizedQueueKey = normalizePrintQueueKey(queueKey);
    if (!normalizedShop) return [];

    const rows = db.prepare(`
      SELECT *
      FROM print_queue_items
      WHERE shop = ?
        AND queueKey = ?
        AND putAwayAt IS NULL
        AND removedAt IS NULL
      ORDER BY updatedAt DESC, id DESC
    `).all(normalizedShop, normalizedQueueKey);

    return rows.map(buildPrintQueueItemRecord).filter(Boolean);
  },

  updatePrintQueueItemStage({ shop, id, stageKey }) {
    return db.transaction(() => {
      fdmDispatchStore.assertFdmQueueItemUnallocated({ shop, id });
      preformProjectStore.assertPrintQueueItemStageMovable({ shop, id });
      const normalizedShop = String(shop || '').trim();
      const normalizedId = Number(id);
      const normalizedStageKey = String(stageKey || '').trim().toLowerCase();
      if (!normalizedShop || !Number.isInteger(normalizedId) || normalizedId <= 0 || !normalizedStageKey) {
        return null;
      }
      const previous = db.prepare('SELECT stageKey, preDyeAt FROM print_queue_items WHERE shop = ? AND id = ? AND removedAt IS NULL')
        .get(normalizedShop, normalizedId);
      const allocation = preformProjectStore.getPrintBuildReservation({ shop: normalizedShop, id: normalizedId });

      const nowIso = new Date().toISOString();
      const preDyeAt = normalizedStageKey === 'pre_dye' ? previous?.preDyeAt || nowIso : null;
      const completedAt = normalizedStageKey === 'complete' ? nowIso : null;
      const result = db.prepare(`
        UPDATE print_queue_items
        SET stageKey = ?,
            updatedAt = ?,
            preDyeAt = ?,
            completedAt = ?
        WHERE shop = ?
          AND id = ?
          AND removedAt IS NULL
      `).run(normalizedStageKey, nowIso, preDyeAt, completedAt, normalizedShop, normalizedId);

      if (Number(result?.changes || 0) === 0) {
        return null;
      }
      // An explicit move back from production is a request to print this card
      // again. Retire only its old approved allocation so a new build can use it.
      if (allocation?.approved && normalizedStageKey === 'needs_printed' && previous?.stageKey !== 'needs_printed') {
        db.prepare('DELETE FROM preform_project_items WHERE shop = ? AND queueItemId = ? AND projectId = ?')
          .run(normalizedShop, normalizedId, allocation.projectId);
      }

      const row = db.prepare(`
        SELECT *
        FROM print_queue_items
        WHERE shop = ?
          AND id = ?
          AND removedAt IS NULL
        LIMIT 1
      `).get(normalizedShop, normalizedId);

      return buildPrintQueueItemRecord(row);
    })();
  },

  updatePrintQueueItemQuantity({ shop, id, quantity }) {
    assertFdmLookaheadTargetEditable({ shop, id });
    fdmDispatchStore.assertFdmQueueItemUnallocated({ shop, id });
    preformProjectStore.assertPrintQueueItemUnreserved({ shop, id });
    const normalizedShop = String(shop || '').trim();
    const normalizedId = Number(id);
    const safeQuantity = Math.max(1, Math.floor(Number(quantity) || 0));
    if (!normalizedShop || !Number.isInteger(normalizedId) || normalizedId <= 0 || !Number.isFinite(safeQuantity)) {
      return null;
    }

    const existingRow = db.prepare(`
      SELECT *
      FROM print_queue_items
      WHERE shop = ?
        AND id = ?
        AND removedAt IS NULL
      LIMIT 1
    `).get(normalizedShop, normalizedId);
    const existingItem = buildPrintQueueItemRecord(existingRow);
    if (!existingItem) return null;

    const previousQuantity = Math.max(1, Number(existingItem.quantity) || 1);
    const childItems = (Array.isArray(existingItem.childItems) ? existingItem.childItems : [])
      .map((childItem) => {
        const explicitMultiplier = Number(childItem?.quantityMultiplier);
        const fallbackMultiplier = Math.max(1, Math.round((Number(childItem?.quantity) || 1) / previousQuantity));
        const multiplier = Number.isFinite(explicitMultiplier) && explicitMultiplier > 0
          ? explicitMultiplier
          : fallbackMultiplier;
        return {
          ...childItem,
          quantity: Math.max(1, Math.floor(safeQuantity * multiplier)),
          quantityMultiplier: multiplier,
        };
      });

    const nowIso = new Date().toISOString();
    const result = db.prepare(`
      UPDATE print_queue_items
      SET quantity = ?,
          childItemsJson = ?,
          updatedAt = ?
      WHERE shop = ?
        AND id = ?
        AND removedAt IS NULL
    `).run(
      safeQuantity,
      JSON.stringify(childItems),
      nowIso,
      normalizedShop,
      normalizedId
    );

    if (Number(result?.changes || 0) === 0) return null;

    const row = db.prepare(`
      SELECT *
      FROM print_queue_items
      WHERE shop = ?
        AND id = ?
        AND removedAt IS NULL
      LIMIT 1
    `).get(normalizedShop, normalizedId);

    return buildPrintQueueItemRecord(row);
  },

  putAwayPrintQueueItem({ shop, id, putAwayAt = null }) {
    const normalizedShop = String(shop || '').trim();
    const normalizedId = Number(id);
    if (!normalizedShop || !Number.isInteger(normalizedId) || normalizedId <= 0) {
      return { item: null, reason: 'not_found' };
    }

    const existingRow = db.prepare(`
      SELECT *
      FROM print_queue_items
      WHERE shop = ?
        AND id = ?
        AND removedAt IS NULL
      LIMIT 1
    `).get(normalizedShop, normalizedId);
    const existingItem = buildPrintQueueItemRecord(existingRow);
    if (!existingItem) {
      return { item: null, reason: 'not_found' };
    }

    if (existingItem.stageKey !== 'complete') {
      return { item: existingItem, reason: 'not_complete' };
    }

    if (existingItem.putAwayAt) {
      return { item: existingItem, reason: null };
    }

    const nowIso = putAwayAt || new Date().toISOString();
    db.prepare(`
      UPDATE print_queue_items
      SET putAwayAt = ?,
          updatedAt = ?
      WHERE shop = ?
        AND id = ?
        AND removedAt IS NULL
    `).run(nowIso, nowIso, normalizedShop, normalizedId);

    const updatedRow = db.prepare(`
      SELECT *
      FROM print_queue_items
      WHERE shop = ?
        AND id = ?
        AND removedAt IS NULL
      LIMIT 1
    `).get(normalizedShop, normalizedId);

    return {
      item: buildPrintQueueItemRecord(updatedRow),
      reason: null,
    };
  },

  removeExpiredPrintedPrototypes({ now = Date.now() } = {}) {
    const timestamp = new Date(now);
    const removedAt = timestamp.toISOString();
    const cutoff = new Date(timestamp.getTime() - PRINTED_PROTOTYPE_RETENTION_MS).toISOString();
    return db.transaction(() => {
      const due = db.prepare(`SELECT shop, id, sourceType, customFileUrl FROM print_queue_items
        WHERE queueKey = 'sls' AND stageKey = 'pre_dye' AND removedAt IS NULL AND putAwayAt IS NULL
          AND completedAt IS NULL AND julianday(preDyeAt) <= julianday(?)`).all(cutoff);
      // Approved allocations still own printed cards. Retire only the queue
      // entry, preserving the saved project, printer history and uploaded file.
      const remove = db.prepare(`UPDATE print_queue_items SET removedAt = ?, removedBy = 'system:proto-48h', updatedAt = ?
        WHERE shop = ? AND id = ? AND removedAt IS NULL`);
      let count = 0;
      for (const row of due) {
        if (!isCustomPreformFile(row)) continue;
        const reservation = preformProjectStore.getPrintBuildReservation(row);
        if (reservation && !reservation.approved) continue;
        count += remove.run(removedAt, removedAt, row.shop, row.id).changes;
      }
      return count;
    }).immediate();
  },

  removePrintQueueItem({ shop, id, removedBy = null, removedAt = null } = {}) {
    return db.transaction(() => {
      fdmDispatchStore.assertFdmQueueItemUnallocated({ shop, id });
      preformProjectStore.assertPrintQueueItemUnreserved({ shop, id });
      const normalizedShop = String(shop || '').trim();
      const normalizedId = Number(id);
      if (!normalizedShop || !Number.isInteger(normalizedId) || normalizedId <= 0) {
        return { item: null, reason: 'not_found' };
      }

      const existingRow = db.prepare(`
        SELECT * FROM print_queue_items
        WHERE shop = ? AND id = ? AND removedAt IS NULL LIMIT 1
      `).get(normalizedShop, normalizedId);
      if (!existingRow) return { item: null, reason: 'not_found' };

      const nowIso = removedAt || new Date().toISOString();
      const safeRemovedBy = removedBy ? String(removedBy).trim() : null;
      db.prepare(`
        UPDATE print_queue_items SET removedAt = ?, removedBy = ?, updatedAt = ?
        WHERE shop = ? AND id = ? AND removedAt IS NULL
      `).run(nowIso, safeRemovedBy, nowIso, normalizedShop, normalizedId);
      if (existingRow.queueKey === 'fdm') fdmLookaheadStore.dismissFdmLookaheadQueueItem({
        shop: normalizedShop, id: normalizedId, userId: safeRemovedBy, dismissedAt: nowIso,
      });
      printOrientationRequestStore.prunePrintOrientationRequests({ shop: normalizedShop });

      const updatedRow = db.prepare('SELECT * FROM print_queue_items WHERE shop = ? AND id = ?')
        .get(normalizedShop, normalizedId);
      return { item: buildPrintQueueItemRecord(updatedRow), reason: null };
    })();
  },

  getAwaitingPartsSummary({ shop, typeGroup } = {}) {
    if (!shop) {
      return { filters: [], items: [] };
    }

    const params = [String(shop)];
    let typeClause = '';
    const normalizedTypeGroup = String(typeGroup || '').trim().toUpperCase();
    if (normalizedTypeGroup) {
      typeClause = ' AND api.partTypeGroup = ?';
      params.push(normalizedTypeGroup);
    }

    const filters = db.prepare(`
      SELECT
        api.partTypeGroup AS typeGroup,
        COUNT(*) AS openEntryCount,
        COUNT(DISTINCT api.partSku) AS distinctSkuCount,
        COUNT(DISTINCT api.orderId) AS openOrderCount
      FROM awaiting_parts_items api
      INNER JOIN order_trackers ot
        ON ot.shop = api.shop
       AND ot.orderId = api.orderId
      WHERE api.shop = ?
        AND api.resolvedAt IS NULL
        AND ot.currentStageKey = 'awaiting_parts'
        AND COALESCE(UPPER(ot.workflowStatus), '') != 'CANCELLED'
      GROUP BY api.partTypeGroup
      ORDER BY api.partTypeGroup ASC
    `).all(String(shop)).map((row) => ({
      typeGroup: String(row.typeGroup || 'UNKNOWN').trim() || 'UNKNOWN',
      openEntryCount: Number(row.openEntryCount || 0),
      distinctSkuCount: Number(row.distinctSkuCount || 0),
      openOrderCount: Number(row.openOrderCount || 0),
    }));

    const summaryRows = db.prepare(`
      SELECT
        api.partSku AS partSku,
        api.partTypeRaw AS partTypeRaw,
        api.partTypeGroup AS partTypeGroup,
        SUM(api.quantity) AS totalQuantity,
        COUNT(DISTINCT api.orderId) AS openOrderCount,
        MIN(api.createdAt) AS oldestOpenAt,
        MAX(api.updatedAt) AS latestReportedAt
      FROM awaiting_parts_items api
      INNER JOIN order_trackers ot
        ON ot.shop = api.shop
       AND ot.orderId = api.orderId
      WHERE api.shop = ?
        AND api.resolvedAt IS NULL
        AND ot.currentStageKey = 'awaiting_parts'
        AND COALESCE(UPPER(ot.workflowStatus), '') != 'CANCELLED'${typeClause}
      GROUP BY api.partSku, api.partTypeRaw, api.partTypeGroup
    `).all(...params);

    const orderDetailStmt = db.prepare(`
      SELECT
        api.orderId AS orderId,
        api.orderNumber AS orderNumber,
        api.quantity AS quantity,
        api.reportedBy AS reportedBy,
        api.createdAt AS createdAt,
        api.updatedAt AS updatedAt
      FROM awaiting_parts_items api
      INNER JOIN order_trackers ot
        ON ot.shop = api.shop
       AND ot.orderId = api.orderId
      WHERE api.shop = ?
        AND api.resolvedAt IS NULL
        AND api.partSku = ?
        AND api.partTypeGroup = ?
        AND ot.currentStageKey = 'awaiting_parts'
        AND COALESCE(UPPER(ot.workflowStatus), '') != 'CANCELLED'
      ORDER BY api.createdAt ASC, api.orderNumber ASC
    `);

    const items = summaryRows.map((row) => {
      const orders = orderDetailStmt.all(
        String(shop),
        String(row.partSku || '').trim().toUpperCase(),
        String(row.partTypeGroup || 'UNKNOWN').trim().toUpperCase() || 'UNKNOWN'
      ).map((orderRow) => ({
        orderId: String(orderRow.orderId || '').trim(),
        orderNumber: String(orderRow.orderNumber || '').trim(),
        quantity: Number(orderRow.quantity || 0),
        reportedBy: String(orderRow.reportedBy || '').trim(),
        createdAt: orderRow.createdAt || null,
        updatedAt: orderRow.updatedAt || null,
      }));

      return {
        partSku: String(row.partSku || '').trim().toUpperCase(),
        partTypeRaw: String(row.partTypeRaw || 'UNKNOWN').trim().toUpperCase() || 'UNKNOWN',
        partTypeGroup: String(row.partTypeGroup || 'UNKNOWN').trim().toUpperCase() || 'UNKNOWN',
        totalQuantity: Number(row.totalQuantity || 0),
        openOrderCount: Number(row.openOrderCount || 0),
        oldestOpenAt: row.oldestOpenAt || null,
        latestReportedAt: row.latestReportedAt || null,
        orders,
      };
    }).sort((a, b) => {
      const orderDiff = b.openOrderCount - a.openOrderCount;
      if (orderDiff !== 0) return orderDiff;

      const qtyDiff = b.totalQuantity - a.totalQuantity;
      if (qtyDiff !== 0) return qtyDiff;

      const aOldest = a.oldestOpenAt || '';
      const bOldest = b.oldestOpenAt || '';
      const oldestDiff = aOldest.localeCompare(bOldest);
      if (oldestDiff !== 0) return oldestDiff;

      return a.partSku.localeCompare(b.partSku);
    }).map((item, index) => ({
      ...item,
      priorityRank: index + 1,
    }));

    return {
      filters,
      items,
    };
  },

  getOrderTrackerByToken(publicToken) {
    const token = String(publicToken || '').trim();
    if (!token) return null;

    const tracker = db.prepare(`
      SELECT *
      FROM order_trackers
      WHERE publicToken = ?
      LIMIT 1
    `).get(token);

    return buildOrderTrackerRecord(tracker);
  },

  getOrderTrackerByOrderId(orderId) {
    const normalizedOrderId = String(orderId || '').trim();
    if (!normalizedOrderId) return null;

    const tracker = db.prepare(`
      SELECT *
      FROM order_trackers
      WHERE orderId = ?
      LIMIT 1
    `).get(normalizedOrderId);

    return buildOrderTrackerRecord(tracker);
  },

  listOrderTrackers({ shop, includeTerminal = false, limit = 500 } = {}) {
    const normalizedShop = String(shop || '').trim();
    const safeLimit = Math.min(2000, Math.max(1, Math.floor(Number(limit) || 500)));
    if (!normalizedShop) return [];

    const terminalClause = includeTerminal ? '' : 'AND currentStageIsTerminal = 0';
    const rows = db.prepare(`
      SELECT *
      FROM order_trackers
      WHERE shop = ?
        ${terminalClause}
      ORDER BY lastEventAt ASC, updatedAt ASC
      LIMIT ?
    `).all(normalizedShop, safeLimit);

    return rows.map(buildOrderTrackerRecord).filter(Boolean);
  },

  getFdmLookaheadOrderTrackers({ shop }) {
    return db.prepare(`SELECT orderId,barcode,orderNumber,currentStageKey,currentStageIsTerminal,workflowStatus,
      CASE WHEN currentStageKey='awaiting_parts' THEN lineItemsJson ELSE NULL END AS variantLineItemsJson
      FROM order_trackers WHERE shop=?`).all(String(shop || '').trim()).map(row => {
        const { variantLineItemsJson, ...tracker } = row;
        return { ...tracker, ...(variantLineItemsJson ? { lineItems: safeJsonParse(variantLineItemsJson, []) } : {}) };
      });
  },

  getOrderPageSummary({ shop, staff, now = new Date() }) {
    return orderSummaryStore.getSummary({ shop, staff, now });
  },

  undoOrderBuildUnit({ shop, barcode, itemKey, unitNumber }) {
    return orderSummaryStore.undoUnit({ shop, barcode: normalizeBarcode(barcode), itemKey, unitNumber });
  },

  getDailyOperationsSummary({ shop, date = null, now = new Date() } = {}) {
    const normalizedShop = String(shop || '').trim();
    if (!normalizedShop) {
      return {
        generatedAt: new Date().toISOString(),
        periods: null,
        metrics: [],
        topStaff: [],
      };
    }

    const bounds = getDailyOperationPeriodBounds({ date, now });
    const allStageKeys = Array.from(new Set(
      DAILY_OPERATION_METRICS
        .filter((metric) => metric.source !== 'builder_time_average')
        .flatMap((metric) => metric.stageKeys || [])
    ));

    const trendStart = new Date(bounds.todayStartIso);
    trendStart.setDate(trendStart.getDate() - 6);
    const queryStartIso = [bounds.yesterdayStartIso, bounds.weekStartIso, trendStart.toISOString()]
      .sort()[0];
    const stagePlaceholders = allStageKeys.map(() => '?').join(', ');
    const rawRows = allStageKeys.length
      ? db.prepare(`
          SELECT
            e.id AS id,
            e.orderId AS orderId,
            e.stageKey AS stageKey,
            e.stageLabel AS stageLabel,
            e.staff AS staff,
            e.createdAt AS createdAt,
            ot.orderNumber AS orderNumber,
            ot.barcode AS barcode
          FROM order_tracker_events e
          LEFT JOIN order_trackers ot
            ON ot.shop = e.shop
           AND ot.orderId = e.orderId
          WHERE e.shop = ?
            AND e.createdAt >= ?
            AND e.createdAt < ?
            AND e.stageKey IN (${stagePlaceholders})
          ORDER BY e.createdAt ASC, e.id ASC
        `).all(normalizedShop, queryStartIso, bounds.todayEndIso, ...allStageKeys)
      : [];
    const rows = rawRows
      .map((row) => {
        const time = Date.parse(row.createdAt || '');
        return {
          id: Number(row.id || 0),
          orderId: String(row.orderId || '').trim(),
          orderNumber: String(row.orderNumber || '').trim(),
          barcode: normalizeBarcode(row.barcode),
          stageKey: String(row.stageKey || '').trim(),
          stageLabel: String(row.stageLabel || row.stageKey || '').trim(),
          staff: String(row.staff || '').trim() || 'Unknown',
          createdAt: row.createdAt || null,
          time,
        };
      })
      .filter((row) => row.stageKey && Number.isFinite(row.time));

    const rawBuilderTimeRows = db.prepare(`
      SELECT
        sessionId, barcode, orderId, orderNumber, itemKey, itemLabel, sku, staff,
        startedAt, lastSeenAt, endedAt, elapsedMs, stopReason
      FROM builder_time_sessions
      WHERE shop = ?
        AND endedAt IS NOT NULL
        AND endedAt >= ?
        AND endedAt < ?
        AND elapsedMs > 0
      ORDER BY endedAt ASC
    `).all(normalizedShop, queryStartIso, bounds.todayEndIso);
    const builderTimeRows = rawBuilderTimeRows
      .map((row) => {
        const time = Date.parse(row.endedAt || '');
        const elapsedMs = Math.max(0, Math.floor(Number(row.elapsedMs) || 0));
        return {
          sessionId: String(row.sessionId || '').trim(),
          barcode: normalizeBarcode(row.barcode),
          orderId: String(row.orderId || '').trim(),
          orderNumber: String(row.orderNumber || '').trim(),
          itemKey: String(row.itemKey || '').trim(),
          itemLabel: String(row.itemLabel || '').trim(),
          sku: normalizeBarcode(row.sku),
          staff: String(row.staff || '').trim() || 'Unknown',
          createdAt: row.endedAt || null,
          startedAt: row.startedAt || null,
          endedAt: row.endedAt || null,
          elapsedMs,
          time,
        };
      })
      .filter((row) => row.elapsedMs > 0 && Number.isFinite(row.time));

    const getRowsForMetric = (metric, startIso, endIso) => {
      const stageKeys = new Set((Array.isArray(metric.stageKeys) ? metric.stageKeys : [])
        .map((stageKey) => String(stageKey || '').trim())
        .filter(Boolean));
      const startMs = Date.parse(startIso);
      const endMs = Date.parse(endIso);
      if (!stageKeys.size || !Number.isFinite(startMs) || !Number.isFinite(endMs)) return [];
      return rows.filter((row) => (
        stageKeys.has(row.stageKey) &&
        row.time >= startMs &&
        row.time < endMs
      ));
    };

    const countRows = (metric, metricRows) => {
      if (metric.countMode === 'events') return metricRows.length;
      return new Set(metricRows.map((row) => row.orderId).filter(Boolean)).size;
    };

    const averageElapsedMs = (metricRows) => {
      const safeRows = (Array.isArray(metricRows) ? metricRows : [])
        .filter((row) => Number(row.elapsedMs) > 0);
      if (!safeRows.length) return 0;
      const totalElapsedMs = safeRows.reduce((sum, row) => sum + Math.max(0, Number(row.elapsedMs) || 0), 0);
      return Math.round(totalElapsedMs / safeRows.length);
    };

    const buildHourly = (metric, metricRows) => {
      const buckets = Array.from({ length: 24 }, (_item, hour) => ({
        hour,
        label: `${String(hour).padStart(2, '0')}:00`,
        count: 0,
      }));
      const orderHourKeys = new Set();

      metricRows.forEach((row) => {
        const dateValue = new Date(row.time);
        const hour = dateValue.getHours();
        if (!Number.isInteger(hour) || hour < 0 || hour > 23) return;

        if (metric.countMode === 'events') {
          buckets[hour].count += 1;
          return;
        }

        const key = `${hour}:${row.orderId}`;
        if (!row.orderId || orderHourKeys.has(key)) return;
        orderHourKeys.add(key);
        buckets[hour].count += 1;
      });

      return buckets;
    };

    const buildStaff = (metric, metricRows) => {
      const staffCounts = new Map();
      const staffOrderKeys = new Set();
      metricRows.forEach((row) => {
        const staff = row.staff || 'Unknown';
        if (metric.countMode !== 'events') {
          const key = `${staff}:${row.orderId}`;
          if (!row.orderId || staffOrderKeys.has(key)) return;
          staffOrderKeys.add(key);
        }
        staffCounts.set(staff, (staffCounts.get(staff) || 0) + 1);
      });

      return Array.from(staffCounts.entries())
        .map(([staff, count]) => ({ staff, count }))
        .sort((left, right) => {
          const countDiff = right.count - left.count;
          return countDiff || left.staff.localeCompare(right.staff);
        })
        .slice(0, 10);
    };

    const buildRecentOrders = (metric, metricRows) => {
      const seen = new Set();
      return [...metricRows]
        .sort((left, right) => {
          const timeDiff = right.time - left.time;
          return timeDiff || right.id - left.id;
        })
        .filter((row) => {
          if (metric.countMode === 'events') return true;
          const key = row.orderId || `${row.orderNumber}:${row.stageKey}`;
          if (!key || seen.has(key)) return false;
          seen.add(key);
          return true;
        })
        .slice(0, 12)
        .map((row) => ({
          orderId: row.orderId,
          orderNumber: row.orderNumber || row.barcode || row.orderId,
          barcode: row.barcode,
          stageKey: row.stageKey,
          stageLabel: row.stageLabel,
          staff: row.staff,
          createdAt: row.createdAt,
        }));
    };

    const buildTrend = (metric) => Array.from({ length: 7 }, (_item, index) => {
      const start = new Date(trendStart);
      start.setDate(trendStart.getDate() + index);
      const end = new Date(start);
      end.setDate(start.getDate() + 1);
      const rowsForDay = getRowsForMetric(metric, start.toISOString(), end.toISOString());
      return {
        date: [
          start.getFullYear(),
          String(start.getMonth() + 1).padStart(2, '0'),
          String(start.getDate()).padStart(2, '0'),
        ].join('-'),
        label: new Intl.DateTimeFormat('en-GB', {
          weekday: 'short',
          day: 'numeric',
          month: 'short',
        }).format(start),
        count: countRows(metric, rowsForDay),
      };
    });

    const getBuilderRowsForPeriod = (startIso, endIso) => {
      const startMs = Date.parse(startIso);
      const endMs = Date.parse(endIso);
      if (!Number.isFinite(startMs) || !Number.isFinite(endMs)) return [];
      return builderTimeRows.filter((row) => row.time >= startMs && row.time < endMs);
    };

    const buildBuilderHourly = (metricRows) => {
      const buckets = Array.from({ length: 24 }, (_item, hour) => ({
        hour,
        label: `${String(hour).padStart(2, '0')}:00`,
        count: 0,
        sessionCount: 0,
      }));
      metricRows.forEach((row) => {
        const dateValue = new Date(row.time);
        const hour = dateValue.getHours();
        if (!Number.isInteger(hour) || hour < 0 || hour > 23) return;
        const bucket = buckets[hour];
        bucket.count += Math.max(0, Number(row.elapsedMs) || 0);
        bucket.sessionCount += 1;
      });
      return buckets.map((bucket) => ({
        ...bucket,
        count: bucket.sessionCount ? Math.round(bucket.count / bucket.sessionCount) : 0,
      }));
    };

    const buildBuilderStaff = (metricRows) => {
      const staffTotals = new Map();
      metricRows.forEach((row) => {
        const staff = row.staff || 'Unknown';
        const current = staffTotals.get(staff) || { staff, elapsedMs: 0, sessionCount: 0 };
        current.elapsedMs += Math.max(0, Number(row.elapsedMs) || 0);
        current.sessionCount += 1;
        staffTotals.set(staff, current);
      });
      return Array.from(staffTotals.values())
        .map((item) => ({
          staff: item.staff,
          count: item.sessionCount ? Math.round(item.elapsedMs / item.sessionCount) : 0,
          sessionCount: item.sessionCount,
        }))
        .sort((left, right) => {
          const countDiff = right.sessionCount - left.sessionCount;
          return countDiff || left.staff.localeCompare(right.staff);
        })
        .slice(0, 10);
    };

    const buildBuilderRecentRows = (metricRows) => [...metricRows]
      .sort((left, right) => {
        const timeDiff = right.time - left.time;
        return timeDiff || String(right.sessionId).localeCompare(String(left.sessionId));
      })
      .slice(0, 12)
      .map((row) => ({
        orderId: row.orderId,
        orderNumber: row.orderNumber || row.barcode || row.orderId,
        barcode: row.barcode,
        itemKey: row.itemKey,
        itemLabel: row.itemLabel || row.sku || row.itemKey,
        sku: row.sku,
        staff: row.staff,
        createdAt: row.createdAt,
        value: row.elapsedMs,
      }));

    const buildBuilderTrend = () => Array.from({ length: 7 }, (_item, index) => {
      const start = new Date(trendStart);
      start.setDate(trendStart.getDate() + index);
      const end = new Date(start);
      end.setDate(start.getDate() + 1);
      const rowsForDay = getBuilderRowsForPeriod(start.toISOString(), end.toISOString());
      return {
        date: [
          start.getFullYear(),
          String(start.getMonth() + 1).padStart(2, '0'),
          String(start.getDate()).padStart(2, '0'),
        ].join('-'),
        label: new Intl.DateTimeFormat('en-GB', {
          weekday: 'short',
          day: 'numeric',
          month: 'short',
        }).format(start),
        count: averageElapsedMs(rowsForDay),
      };
    });

    const todayAllRows = rows.filter((row) => (
      row.time >= Date.parse(bounds.todayStartIso) &&
      row.time < Date.parse(bounds.todayEndIso)
    ));
    const topStaff = Array.from(todayAllRows.reduce((acc, row) => {
      const staff = row.staff || 'Unknown';
      acc.set(staff, (acc.get(staff) || 0) + 1);
      return acc;
    }, new Map()).entries())
      .map(([staff, count]) => ({ staff, count }))
      .sort((left, right) => {
        const countDiff = right.count - left.count;
        return countDiff || left.staff.localeCompare(right.staff);
      })
      .slice(0, 8);

    return {
      generatedAt: bounds.generatedAtIso,
      periods: {
        selectedDate: bounds.selectedDate,
        todayStart: bounds.todayStartIso,
        todayEnd: bounds.todayEndIso,
        yesterdayStart: bounds.yesterdayStartIso,
        yesterdayEnd: bounds.yesterdayEndIso,
        weekStart: bounds.weekStartIso,
      },
      metrics: DAILY_OPERATION_METRICS.map((metric) => {
        if (metric.source === 'builder_time_average') {
          const todayRows = getBuilderRowsForPeriod(bounds.todayStartIso, bounds.todayEndIso);
          const yesterdayRows = getBuilderRowsForPeriod(bounds.yesterdayStartIso, bounds.yesterdayEndIso);
          const weekRows = getBuilderRowsForPeriod(bounds.weekStartIso, bounds.todayEndIso);
          const today = averageElapsedMs(todayRows);
          const yesterday = averageElapsedMs(yesterdayRows);
          const week = averageElapsedMs(weekRows);
          return {
            key: metric.key,
            label: metric.label,
            today,
            yesterday,
            week,
            delta: today - yesterday,
            countMode: 'average',
            valueType: metric.valueType || 'duration_ms',
            lowerIsBetter: Boolean(metric.lowerIsBetter),
            stageKeys: [],
            hourly: buildBuilderHourly(todayRows),
            trend: buildBuilderTrend(),
            staff: buildBuilderStaff(todayRows),
            recentOrders: buildBuilderRecentRows(todayRows),
          };
        }

        const todayRows = getRowsForMetric(metric, bounds.todayStartIso, bounds.todayEndIso);
        const yesterdayRows = getRowsForMetric(metric, bounds.yesterdayStartIso, bounds.yesterdayEndIso);
        const weekRows = getRowsForMetric(metric, bounds.weekStartIso, bounds.todayEndIso);
        const today = countRows(metric, todayRows);
        const yesterday = countRows(metric, yesterdayRows);
        const week = countRows(metric, weekRows);
        return {
          key: metric.key,
          label: metric.label,
          today,
          yesterday,
          week,
          delta: today - yesterday,
          countMode: metric.countMode,
          valueType: metric.valueType || 'count',
          lowerIsBetter: Boolean(metric.lowerIsBetter),
          stageKeys: [...metric.stageKeys],
          hourly: buildHourly(metric, todayRows),
          trend: buildTrend(metric),
          staff: buildStaff(metric, todayRows),
          recentOrders: buildRecentOrders(metric, todayRows),
        };
      }),
      topStaff,
    };
  },

  listOrderFlowSnoozes({ shop, includeDeleted = false } = {}) {
    const normalizedShop = String(shop || '').trim();
    if (!normalizedShop) return [];

    const deletedClause = includeDeleted ? '' : 'AND deletedAt IS NULL';
    const rows = db.prepare(`
      SELECT *
      FROM order_flow_snoozes
      WHERE shop = ?
        ${deletedClause}
      ORDER BY snoozedAt DESC
    `).all(normalizedShop);

    return rows.map((row) => ({
      issueKey: String(row.issueKey || '').trim(),
      orderId: String(row.orderId || '').trim(),
      orderNumber: String(row.orderNumber || '').trim(),
      issueType: String(row.issueType || '').trim(),
      stageKey: String(row.stageKey || '').trim(),
      reason: String(row.reason || '').trim(),
      snoozedBy: String(row.snoozedBy || '').trim(),
      snoozedAt: row.snoozedAt || null,
      stack: normalizeOrderFlowExceptionStack(row.stack),
      deletedBy: String(row.deletedBy || '').trim(),
      deletedAt: row.deletedAt || null,
    })).filter((row) => row.issueKey);
  },

  snoozeOrderFlowIssue({
    shop,
    issueKey,
    orderId = null,
    orderNumber = null,
    issueType = null,
    stageKey = null,
    reason = null,
    snoozedBy = null,
    snoozedAt = null,
    stack = 'snoozed',
  } = {}) {
    const normalizedShop = String(shop || '').trim();
    const normalizedIssueKey = String(issueKey || '').trim();
    if (!normalizedShop || !normalizedIssueKey) return null;

    const nowIso = snoozedAt || new Date().toISOString();
    const normalizedStack = normalizeOrderFlowExceptionStack(stack);
    db.prepare(`
      INSERT INTO order_flow_snoozes (
        shop, issueKey, orderId, orderNumber, issueType, stageKey, reason, snoozedBy, snoozedAt, stack, deletedBy, deletedAt
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL)
      ON CONFLICT(shop, issueKey) DO UPDATE SET
        orderId = excluded.orderId,
        orderNumber = excluded.orderNumber,
        issueType = excluded.issueType,
        stageKey = excluded.stageKey,
        reason = excluded.reason,
        snoozedBy = excluded.snoozedBy,
        snoozedAt = excluded.snoozedAt,
        stack = excluded.stack,
        deletedBy = NULL,
        deletedAt = NULL
    `).run(
      normalizedShop,
      normalizedIssueKey,
      orderId ? String(orderId).trim() : null,
      orderNumber ? String(orderNumber).trim() : null,
      issueType ? String(issueType).trim() : null,
      stageKey ? String(stageKey).trim() : null,
      reason ? String(reason).trim() : null,
      snoozedBy ? String(snoozedBy).trim() : null,
      nowIso,
      normalizedStack
    );

    return this.listOrderFlowSnoozes({ shop: normalizedShop })
      .find((snooze) => snooze.issueKey === normalizedIssueKey) || null;
  },

  unsnoozeOrderFlowIssue({ shop, issueKey } = {}) {
    const normalizedShop = String(shop || '').trim();
    const normalizedIssueKey = String(issueKey || '').trim();
    if (!normalizedShop || !normalizedIssueKey) return 0;

    const result = db.prepare(`
      DELETE FROM order_flow_snoozes
      WHERE shop = ?
        AND issueKey = ?
    `).run(normalizedShop, normalizedIssueKey);

    return Number(result?.changes || 0);
  },

  deleteOrderFlowIssue({ shop, issueKey, deletedBy = null, deletedAt = null } = {}) {
    const normalizedShop = String(shop || '').trim();
    const normalizedIssueKey = String(issueKey || '').trim();
    if (!normalizedShop || !normalizedIssueKey) return 0;

    const nowIso = deletedAt || new Date().toISOString();
    const safeDeletedBy = deletedBy ? String(deletedBy).trim() : null;
    const updateResult = db.prepare(`
      UPDATE order_flow_snoozes
      SET deletedAt = ?,
          deletedBy = ?
      WHERE shop = ?
        AND issueKey = ?
    `).run(nowIso, safeDeletedBy, normalizedShop, normalizedIssueKey);

    if (Number(updateResult?.changes || 0) > 0) {
      return Number(updateResult.changes || 0);
    }

    const insertResult = db.prepare(`
      INSERT INTO order_flow_snoozes (
        shop, issueKey, snoozedBy, snoozedAt, stack, deletedBy, deletedAt
      ) VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run(normalizedShop, normalizedIssueKey, safeDeletedBy, nowIso, 'snoozed', safeDeletedBy, nowIso);

    return Number(insertResult?.changes || 0);
  },

  getLatestOrderTrackerStaffByStage({ shop, orderId, stageKey }) {
    const normalizedShop = String(shop || '').trim();
    const normalizedOrderId = String(orderId || '').trim();
    const normalizedStageKey = String(stageKey || '').trim();
    if (!normalizedShop || !normalizedOrderId || !normalizedStageKey) return null;

    const row = db.prepare(`
      SELECT staff
      FROM order_tracker_events
      WHERE shop = ?
        AND orderId = ?
        AND stageKey = ?
        AND staff IS NOT NULL
        AND TRIM(staff) != ''
      ORDER BY createdAt DESC, id DESC
      LIMIT 1
    `).get(normalizedShop, normalizedOrderId, normalizedStageKey);

    return row?.staff || null;
  },
};
