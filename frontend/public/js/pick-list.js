let loading = false;
let hidBuffer = '';
let hidLastKeyAt = 0;
let hidBufferTimeoutId = null;
let pickerModeEnabled = false;
let verifyModeEnabled = false;
let wholesaleModeEnabled = false;
let qcModeEnabled = false;
let lastRenderedLineItems = [];
let lastOrderItems = [];
let lastWholesaleProgressByItemKey = {};
let lastVerifyProgressByItemKey = {};
let lastQcProgressByItemKey = {};
let builderTimeByItemKey = {};
let hasRenderedPickList = false;
let currentOrderId = '';
let currentOrderAdminUrl = '';
let currentOrderBarcode = '';
let currentOrderNumber = '';
let currentOrderNote = '';
let currentOrderHumanNote = '';
let currentOrderTimeline = [];
let currentWorkflowBlock = null;
let currentOrderTags = [];
let currentOrderStatus = '';
let currentOrderFinancialStatus = '';
let currentOrderStageKey = '';
let currentOrderStageLabel = '';
let currentQcBuilderStaff = '';
let currentQcFailReasons = [];
let currentHpaTankShippingWarning = null;
let currentWholesaleOrderWarning = null;
let hpaTankRegRemovalAlertedKeys = new Set();
let currentAwaitingPartsSkuMap = new Map();
let currentAwaitingPartsCatalog = new Map();
let currentPickedRowCounts = new Map();
let pickerVariantProgressNeedsReview = false;
let lastActionTag = '';
let lastActionBarcode = '';
let lastRackedOrder = null;
let pendingActionReminderTarget = null;
let suppressNextActionReminderUnload = false;
let actionButtons = [];
let actionButtonsUnlocked = false;
let verifyItems = [];
let verifyCodeIndex = new Map();
let verifyAudioContext = null;
let wholesaleSaveTimeoutId = null;
let wholesaleSaveInFlight = false;
let wholesaleSaveQueued = false;
let builderWaitingQcInFlight = false;
let verifySaveTimeoutId = null;
let verifySaveInFlight = false;
let verifySaveQueued = false;
let qcSaveTimeoutId = null;
let qcSaveInFlight = false;
let qcSaveQueued = false;
let pickedRowsSaveTimeoutId = null;
let pickedRowsSaveInFlight = false;
let pickedRowsSaveQueued = false;
let shippingPanelState = createShippingPanelInitialState();
let shippingLookupInFlight = false;
let shippingRequestToken = 0;
let verifyShippingPreloadTimeoutId = null;
let verifyShippingAutoRateTimeoutId = null;
let activeShippingWeightPackageIndex = null;
let suppressShippingWeightBlurRefresh = false;
let builderTimerState = {
  sessionId: '',
  itemKey: '',
  startedAtMs: 0,
  startedAtIso: '',
};
let builderTimerPaused = false;
let builderTimerPausedItemKey = '';
let builderTimerHeartbeatId = null;
let builderTimerUiTickId = null;
let bagLabelRows = [];
let bagLabelActionLoading = '';
let pendingAwaitingPrintQueueResultCloseAction = null;
let newOrderQueueState = {
  active: false,
  loading: false,
  printing: false,
  orders: [],
  index: -1,
  direction: 1,
  newestFirst: false,
  error: '',
};
let locallyCompletedNewOrderQueueCodes = new Set();

const PICKER_MODE_COOKIE = 'pick_list_picker_mode';
const VERIFY_MODE_COOKIE = 'pick_list_verify_mode';
const WHOLESALE_MODE_COOKIE = 'pick_list_wholesale_mode';
const QC_MODE_COOKIE = 'pick_list_qc_mode';
const LAST_RACKED_ORDER_STORAGE_KEY = 'pick_list_last_racked_order';
const NON_DEDUPE_ACTION_TAGS = new Set(['awaiting_parts', 'qc_fail', 'wholesale_adapter_built', 'on_hold']);
const VERIFY_RESTRICTED_PICK_TYPES = new Set(['DROP IN', '3RD PARTY']);
const VERIFY_RESTRICTED_LONG_PRESS_MS = 5000;
const HPA_TANK_REG_REMOVAL_SKUS = new Set(['T1P_TANK-1', 'T1P_TANK-2']);
const SHIPPING_PACKAGE_DIMENSION_UNIT = 'centimeter';
const BUILDER_TIMER_HEARTBEAT_MS = 15000;
const BUILDER_TIMER_UI_TICK_MS = 1000;
const SHIPPING_PACKAGE_PRESETS = [
  { key: 'small', label: 'Small', length: 23, width: 16, height: 17 },
  { key: 'medium', label: 'Medium', length: 30, width: 20, height: 20 },
  { key: 'wholesale', label: 'Wholesale', length: 51, width: 31, height: 31 },
  { key: 'tank_box', label: 'Tank Box', length: 50, width: 75, height: 75 },
  { key: 'custom', label: 'Custom', custom: true },
];
const QC_WHOLESALE_TYPE_SORT_ORDER = [
  'bundle',
  'adapter',
  'sls',
  'cnc_part',
  'moulded_part',
  'fdm',
  'fixing',
];
const QC_WHOLESALE_TYPE_SORT_RANK = new Map(
  QC_WHOLESALE_TYPE_SORT_ORDER.map((typeKey, index) => [typeKey, index])
);
const SHIPSTATION_ROYAL_MAIL_SMALL_PARCEL_CODE = 'royal_mail_small_parcel';
const SHIPSTATION_ROYAL_MAIL_MEDIUM_PARCEL_CODE = 'royal_mail_medium_parcel';

function appendOrderNoteWarning(message, data) {
  const warning = String(data?.orderNoteWarning || '').trim();
  return warning ? `${message} Note was not updated: ${warning}` : message;
}

function appendGeckoboardWarning(message, data) {
  const warning = String(data?.geckoboardEventWarning || '').trim();
  return warning ? `${message} Geckoboard event was not sent: ${warning}` : message;
}

function appendActionWarnings(message, data) {
  return appendGeckoboardWarning(appendOrderNoteWarning(message, data), data);
}

function getCookieValue(name) {
  const prefix = `${name}=`;
  const cookie = document.cookie
    .split('; ')
    .find((part) => part.startsWith(prefix));
  if (!cookie) return '';
  return decodeURIComponent(cookie.slice(prefix.length));
}

function setCookieValue(name, value, maxAgeDays = 365) {
  const maxAgeSeconds = Math.max(1, Math.floor(maxAgeDays * 24 * 60 * 60));
  document.cookie = `${name}=${encodeURIComponent(value)}; path=/; max-age=${maxAgeSeconds}; samesite=lax`;
}

function normalizeStaffIdentity(value) {
  return String(value || '').trim().replace(/\s+/g, ' ').toLowerCase();
}

function getCurrentStaffName() {
  return String(getCookieValue('userId') || '').trim();
}

function isCurrentUserQcBuilder() {
  const currentStaff = normalizeStaffIdentity(getCurrentStaffName());
  const builderStaff = normalizeStaffIdentity(currentQcBuilderStaff);
  return Boolean(qcModeEnabled && currentStaff && builderStaff && currentStaff === builderStaff);
}

function getQcSelfReviewBlockedMessage() {
  return 'You built this order. Ask another team member to complete QC.';
}

function isQcSelfReviewActionTag(tag) {
  return tag === 'qc_passed' || tag === 'qc_fail';
}

function isQcSelfReviewActionBlocked(tag = '') {
  return qcModeEnabled && isQcSelfReviewActionTag(tag) && isCurrentUserQcBuilder();
}

function showQcSelfReviewBlockedWarning() {
  playVerifyErrorSound();
  setStatus(getQcSelfReviewBlockedMessage(), 'error');
}

function focusBarcodeInput({ selectAll = false, preventScroll = false } = {}) {
  const input = document.getElementById('pickListBarcode');
  if (!input) return;
  try {
    input.focus({ preventScroll });
  } catch (_err) {
    input.focus();
  }
  if (selectAll) {
    input.select();
  }
}

function refocusBarcodeInputForScanner() {
  window.setTimeout(() => focusBarcodeInput({ preventScroll: true }), 0);
}

function normalizeVerifyPickType(value) {
  return String(value || '')
    .trim()
    .toUpperCase()
    .replace(/[-_]+/g, ' ')
    .replace(/\s+/g, ' ');
}

function getPickTypeDisplayLabel(value) {
  const label = normalizeVerifyPickType(value);
  return label && label !== 'UNKNOWN' ? label : '';
}

function createPickTypeBadge(pickType) {
  const label = getPickTypeDisplayLabel(pickType);
  if (!label) return null;

  const badge = document.createElement('span');
  badge.className = 'pick-sku-type-badge';
  badge.textContent = label;
  return badge;
}

function appendSkuWithPickType(parent, skuLabel, pickType, { className = '' } = {}) {
  if (!parent) return null;

  const wrapper = document.createElement('span');
  wrapper.className = ['pick-sku-with-type', className].filter(Boolean).join(' ');

  const text = document.createElement('span');
  text.className = 'pick-sku-with-type__sku';
  text.textContent = String(skuLabel || '').trim();
  wrapper.appendChild(text);

  const badge = createPickTypeBadge(pickType);
  if (badge) wrapper.appendChild(badge);

  parent.appendChild(wrapper);
  return wrapper;
}

function formatSkuWithPickTypeText(skuLabel, pickType) {
  const label = String(skuLabel || '').trim();
  const pickTypeLabel = getPickTypeDisplayLabel(pickType);
  return pickTypeLabel ? `${label} [${pickTypeLabel}]` : label;
}

function getPickRowDisplayPickType(row) {
  return getPickTypeDisplayLabel(row?.pickType);
}

function getNormalizedVerifyPickTypes(value) {
  return String(value || '')
    .split(/[,;/|]+/)
    .map(normalizeVerifyPickType)
    .filter(Boolean);
}

function getVerifyRestrictedPickTypes(row) {
  const types = new Set();
  (Array.isArray(row?.pickRows) ? row.pickRows : []).forEach((pickRow) => {
    [
      ...getNormalizedVerifyPickTypes(pickRow?.type),
      ...getNormalizedVerifyPickTypes(pickRow?.pickType),
      ...getNormalizedVerifyPickTypes(pickRow?.typeRaw),
    ].forEach((type) => {
      if (VERIFY_RESTRICTED_PICK_TYPES.has(type)) {
        types.add(type);
      }
    });
  });
  return Array.from(types);
}

function isVerifyRowScanRequired(row) {
  return !wholesaleModeEnabled && getVerifyRestrictedPickTypes(row).length > 0;
}

function scrollPickListToTop() {
  window.scrollTo({
    top: 0,
    left: 0,
    behavior: 'smooth',
  });
}

function getInitialOrderLookupValue() {
  const params = new URLSearchParams(window.location.search);
  return String(params.get('order') || params.get('barcode') || '').trim().toUpperCase();
}

function setOrderLookupInUrl(value) {
  const url = new URL(window.location.href);
  const normalizedValue = String(value || '').trim().toUpperCase();

  if (normalizedValue) {
    url.searchParams.set('order', normalizedValue);
  } else {
    url.searchParams.delete('order');
  }
  url.searchParams.delete('barcode');

  const nextSearch = url.searchParams.toString();
  const nextUrl = `${url.pathname}${nextSearch ? `?${nextSearch}` : ''}${url.hash}`;
  window.history.replaceState({}, '', nextUrl);
}

function normalizeDisplaySku(value) {
  return String(value || '').trim().toUpperCase();
}

function normalizeImageUrl(value) {
  const url = String(value || '').trim();
  if (!/^https?:\/\//i.test(url)) return '';
  return url;
}

function normalizeHpaTankWarning(warning) {
  if (!warning || typeof warning !== 'object' || warning.active === false) return null;
  const skus = Array.isArray(warning.skus)
    ? Array.from(new Set(warning.skus.map(normalizeDisplaySku).filter(Boolean)))
    : [];
  const items = Array.isArray(warning.items) ? warning.items : [];
  if (!skus.length && !items.length) return null;
  return {
    active: true,
    countryCode: normalizeDisplaySku(warning.countryCode),
    countryName: String(warning.countryName || '').trim(),
    message: String(warning.message || 'Take to a team member to get reg removed').trim(),
    skus,
    items,
  };
}

function setHpaTankShippingWarning(warning) {
  currentHpaTankShippingWarning = normalizeHpaTankWarning(warning);
  hpaTankRegRemovalAlertedKeys = new Set();
}

function normalizeWholesaleOrderWarning(warning) {
  if (!warning || typeof warning !== 'object' || warning.active === false) return null;
  return {
    active: true,
    source: String(warning.source || '').trim(),
    companyName: String(warning.companyName || '').trim(),
    locationName: String(warning.locationName || '').trim(),
    title: String(warning.title || 'Wholesale order').trim(),
    message: String(
      warning.message || 'Print bag topper labels before dispatch. A team member can help you apply them.'
    ).trim(),
  };
}

function setWholesaleOrderWarning(warning) {
  currentWholesaleOrderWarning = normalizeWholesaleOrderWarning(warning);
}

function hasHpaTankShippingWarning() {
  return Boolean(currentHpaTankShippingWarning?.active);
}

function isHpaTankWarningSku(sku) {
  const normalizedSku = normalizeDisplaySku(sku);
  if (!normalizedSku) return false;
  return HPA_TANK_REG_REMOVAL_SKUS.has(normalizedSku)
    && hasHpaTankShippingWarning()
    && currentHpaTankShippingWarning.skus.includes(normalizedSku);
}

function isHpaTankPickRow(row) {
  if (!hasHpaTankShippingWarning() || !row) return false;
  return isHpaTankWarningSku(row.sku);
}

function isAwaitingPartsSku(value) {
  return currentAwaitingPartsSkuMap.has(normalizeDisplaySku(value));
}

function getAwaitingPartsQty(value) {
  return currentAwaitingPartsSkuMap.get(normalizeDisplaySku(value)) || 0;
}

function getAwaitingPartsTargetQty(value) {
  return currentAwaitingPartsCatalog.get(normalizeDisplaySku(value))?.quantity || 0;
}

function getCurrentAwaitingPartsSelection() {
  return Array.from(currentAwaitingPartsSkuMap.entries())
    .map(([sku, quantity]) => ({
      sku,
      quantity: Math.max(1, Number(quantity) || 1),
    }))
    .sort((left, right) => left.sku.localeCompare(right.sku));
}

function setCurrentAwaitingPartsItems(items) {
  currentAwaitingPartsSkuMap = new Map();

  (items || []).forEach((item) => {
    const sku = normalizeDisplaySku(item?.sku || item?.partSku);
    if (!sku) return;
    const quantity = Math.max(1, Number(item?.quantity) || 1);
    currentAwaitingPartsSkuMap.set(sku, (currentAwaitingPartsSkuMap.get(sku) || 0) + quantity);
  });
}

function buildAwaitingPartsCatalog(lineItems) {
  const catalog = new Map();

  const addRowToCatalog = (row, contextLabel) => {
    const sku = normalizeDisplaySku(row?.sku);
    const quantity = Math.max(1, Number(row?.quantity) || 1);
    if (!sku) return;

    if (!catalog.has(sku)) {
      catalog.set(sku, {
        sku,
        quantity: 0,
        contexts: [],
        location: String(row?.location || '').trim(),
        note: String(row?.note || '').trim(),
        type: String(row?.type || '').trim(),
        pickType: String(row?.pickType || '').trim(),
      });
    }

    const existing = catalog.get(sku);
    existing.quantity += quantity;

    if (contextLabel && !existing.contexts.includes(contextLabel)) {
      existing.contexts.push(contextLabel);
    }
    if (!existing.location) {
      existing.location = String(row?.location || '').trim();
    }
    if (!existing.note) {
      existing.note = String(row?.note || '').trim();
    }
    if (!existing.type) {
      existing.type = String(row?.type || '').trim();
    }
    if (!existing.pickType) {
      existing.pickType = String(row?.pickType || '').trim();
    }
  };

  (lineItems || []).forEach((line) => {
    const lineSku = normalizeDisplaySku(line?.sku);
    const lineQty = Math.max(1, Number(line?.quantity) || 1);
    const lineTitleParts = [
      lineSku ? `${lineSku}${lineQty > 1 ? ` x${lineQty}` : ''}` : '',
      String(line?.title || '').trim(),
      String(line?.variantTitle || '').trim(),
    ].filter(Boolean);
    const lineLabel = lineTitleParts.join(' — ');

    [
      ['Must Pick', line?.mustPick],
      ['Desk Items', line?.deskItems],
      ['Needs Review', line?.reviewItems],
    ].forEach(([sectionLabel, rows]) => {
      (rows || []).forEach((row) => {
        addRowToCatalog(row, [sectionLabel, lineLabel].filter(Boolean).join(' • '));
      });
    });
  });

  return catalog;
}

function refreshAwaitingPartsCatalog(lineItems = lastRenderedLineItems) {
  currentAwaitingPartsCatalog = buildAwaitingPartsCatalog(lineItems);
}

function syncAwaitingToggleDisabledState() {
  const disabled = loading || isCurrentOrderWorkflowBlocked();
  document.querySelectorAll('.pick-list-awaiting-toggle').forEach((button) => {
    button.disabled = disabled;
  });
  document.querySelectorAll('.pick-list-getting-low-btn').forEach((button) => {
    button.disabled = disabled;
  });
}

function setStatus(message, type = 'info') {
  const el = document.getElementById('pickListStatus');
  if (!el) return;
  el.textContent = message;
  el.dataset.type = type;
}

function createShippingPanelInitialState(barcode = currentOrderBarcode) {
  return {
    barcode: String(barcode || '').trim().toUpperCase(),
    status: 'idle',
    actionLoading: '',
    error: '',
    orderNumber: '',
    payment: null,
    shipment: null,
    selectedAttemptLabel: '',
    attemptedIdentifiers: [],
    attemptedQueries: [],
    rates: [],
    selectedQuoteId: '',
    expiresAt: '',
    noRateReason: '',
    rateInputSignature: '',
    rateDiagnostics: null,
    label: null,
    reusedExistingLabel: false,
    weightGrams: '',
    packagePresetKey: '',
    packageDimensions: {
      length: '',
      width: '',
      height: '',
      unit: 'centimeter',
    },
    packages: [],
    packageTypes: [],
    packageTypesError: '',
    packageTypesAttempts: [],
    selectedPackageCode: '',
  };
}

function resetShippingPanelState(barcode = currentOrderBarcode) {
  shippingPanelState = createShippingPanelInitialState(barcode);
  shippingLookupInFlight = false;
  activeShippingWeightPackageIndex = null;
  shippingRequestToken += 1;
  if (verifyShippingPreloadTimeoutId) {
    window.clearTimeout(verifyShippingPreloadTimeoutId);
    verifyShippingPreloadTimeoutId = null;
  }
  if (verifyShippingAutoRateTimeoutId) {
    window.clearTimeout(verifyShippingAutoRateTimeoutId);
    verifyShippingAutoRateTimeoutId = null;
  }
}

function setShippingPanelState(patch = {}) {
  shippingPanelState = {
    ...shippingPanelState,
    ...patch,
    barcode: String(patch.barcode || shippingPanelState.barcode || currentOrderBarcode || '').trim().toUpperCase(),
  };
}

function getCurrentOrderStageKey() {
  return String(currentOrderStageKey || '')
    .trim()
    .toLowerCase()
    .replace(/[\s-]+/g, '_');
}

function canBuyShippingLabelForCurrentOrder() {
  return ['packaged', 'fulfilled', 'partially_fulfilled'].includes(getCurrentOrderStageKey());
}

function getShippingPurchaseLockedMessage() {
  return 'Mark this order as Packaged before buying a shipping label.';
}

function formatShippingMoney(amount, currency) {
  const numericAmount = Number(amount || 0);
  const safeCurrency = String(currency || '').trim().toUpperCase();
  if (!safeCurrency) return numericAmount.toFixed(2);

  try {
    return new Intl.NumberFormat(undefined, {
      style: 'currency',
      currency: safeCurrency,
    }).format(numericAmount);
  } catch (err) {
    return `${safeCurrency} ${numericAmount.toFixed(2)}`;
  }
}

function formatShippingService(entity) {
  const carrier = String(entity?.carrierName || entity?.carrierFriendlyName || entity?.carrierCode || '').trim();
  const service = String(entity?.serviceName || entity?.serviceType || entity?.serviceCode || '').trim();
  return [carrier, service].filter(Boolean).join(' - ') || 'Selected service';
}

function formatShippingServiceCode(value) {
  return String(value || '').trim().toUpperCase() || 'Not set';
}

function formatRequestedShippingService(shipment) {
  return String(shipment?.requestedShipmentService || shipment?.serviceType || '').trim() || 'Not set';
}

function formatShippingCountryName(countryCode) {
  const code = String(countryCode || '').trim().toUpperCase();
  if (!code) return '';

  try {
    if (typeof Intl !== 'undefined' && typeof Intl.DisplayNames === 'function') {
      const regionNames = new Intl.DisplayNames(['en'], { type: 'region' });
      const countryName = regionNames.of(code);
      if (countryName && countryName !== code) {
        return countryName.toUpperCase();
      }
    }
  } catch (err) {
    // Fall through to known country-code labels.
  }

  const fallbackNames = {
    GB: 'UNITED KINGDOM',
    UK: 'UNITED KINGDOM',
    US: 'UNITED STATES',
    IE: 'IRELAND',
    FR: 'FRANCE',
    DE: 'GERMANY',
    ES: 'SPAIN',
    IT: 'ITALY',
    NL: 'NETHERLANDS',
  };
  return fallbackNames[code] || code;
}

function getShippingOrderCountryLabel() {
  return formatShippingCountryName(shippingPanelState.shipment?.shipTo?.countryCode);
}

function getVerifyShippingModalTitle() {
  const orderLabel = shippingPanelState.orderNumber || currentOrderNumber || currentOrderBarcode || 'Shipping';
  const countryLabel = getShippingOrderCountryLabel();
  return countryLabel ? `${orderLabel} - ${countryLabel}` : orderLabel;
}

function getShippingDestinationCountryCode(shipment = shippingPanelState.shipment) {
  return String(
    shipment?.shipTo?.countryCode
    || shipment?.raw?.ship_to?.country_code
    || shipment?.raw?.ship_to?.countryCode
    || shipment?.raw?.shipTo?.country_code
    || shipment?.raw?.shipTo?.countryCode
    || ''
  ).trim().toUpperCase();
}

function isUkShippingShipment(shipment = shippingPanelState.shipment) {
  const countryCode = getShippingDestinationCountryCode(shipment);
  return countryCode === 'GB' || countryCode === 'UK';
}

function normalizeShippingPackageCode(value) {
  return String(value || '').trim();
}

function getShipmentSelectedPackageCode(shipment = shippingPanelState.shipment) {
  return normalizeShippingPackageCode(
    shipment?.packages?.[0]?.packageCode
    || shipment?.packageCode
    || shipment?.raw?.packages?.[0]?.package_code
    || shipment?.raw?.packages?.[0]?.packageCode
    || shipment?.raw?.package_code
    || shipment?.raw?.packageCode
  );
}

function getShippingPackageTypeOptions() {
  return Array.isArray(shippingPanelState.packageTypes)
    ? shippingPanelState.packageTypes.filter((pkg) => normalizeShippingPackageCode(pkg?.packageCode))
    : [];
}

function getDefaultSelectedPackageCode(shipment = shippingPanelState.shipment, packageTypes = shippingPanelState.packageTypes) {
  const options = Array.isArray(packageTypes) ? packageTypes : [];
  const currentCode = getShipmentSelectedPackageCode(shipment);
  if (currentCode && options.some((pkg) => normalizeShippingPackageCode(pkg.packageCode) === currentCode)) {
    return currentCode;
  }
  return normalizeShippingPackageCode(options[0]?.packageCode);
}

function findShippingPackageTypeCode(packageTypes, packageCode) {
  const targetCode = normalizeShippingPackageCode(packageCode);
  const match = (Array.isArray(packageTypes) ? packageTypes : [])
    .find((pkg) => normalizeShippingPackageCode(pkg?.packageCode) === targetCode);
  return normalizeShippingPackageCode(match?.packageCode);
}

function getShippingDimensionsVolume(dimensions) {
  const length = Number(dimensions?.length);
  const width = Number(dimensions?.width);
  const height = Number(dimensions?.height);
  if (![length, width, height].every((value) => Number.isFinite(value) && value > 0)) {
    return 0;
  }
  return length * width * height;
}

function isShippingPackageLargerThanSmall(row) {
  const smallDimensions = getPresetDimensions('small');
  const packageDimensions = getShippingPackageRowDimensions(row);
  if (!smallDimensions || !packageDimensions) return false;
  return getShippingDimensionsVolume(packageDimensions) > getShippingDimensionsVolume(smallDimensions);
}

function getAutoPackageTypeCodeForPackageRows(rows, packageTypes = shippingPanelState.packageTypes, shipment = shippingPanelState.shipment) {
  if (!isUkShippingShipment(shipment)) return '';
  const smallParcelCode = findShippingPackageTypeCode(packageTypes, SHIPSTATION_ROYAL_MAIL_SMALL_PARCEL_CODE);
  const mediumParcelCode = findShippingPackageTypeCode(packageTypes, SHIPSTATION_ROYAL_MAIL_MEDIUM_PARCEL_CODE);
  const hasPackageLargerThanSmall = (Array.isArray(rows) ? rows : []).some(isShippingPackageLargerThanSmall);
  if (hasPackageLargerThanSmall) return mediumParcelCode || '';
  return smallParcelCode || '';
}

function getPreferredSelectedPackageCode(shipment = shippingPanelState.shipment, packageTypes = shippingPanelState.packageTypes, packageRows = getShippingPackageRows()) {
  return getAutoPackageTypeCodeForPackageRows(packageRows, packageTypes, shipment)
    || getDefaultSelectedPackageCode(shipment, packageTypes);
}

function shouldShowShippingPackageTypeSelector() {
  return isUkShippingShipment() && getShippingPackageTypeOptions().length > 0;
}

function hasRequiredShippingPackageTypeSelection() {
  if (!isUkShippingShipment()) return true;
  const packageTypes = getShippingPackageTypeOptions();
  const selectedPackageCode = normalizeShippingPackageCode(shippingPanelState.selectedPackageCode);
  return packageTypes.length > 0 && packageTypes.some((pkg) => normalizeShippingPackageCode(pkg.packageCode) === selectedPackageCode);
}

function formatShippingMetaValue(value) {
  return String(value || '')
    .trim()
    .replace(/_/g, ' ')
    .replace(/\s+/g, ' ')
    .replace(/\b\w/g, (letter) => letter.toUpperCase());
}

function getPrimaryShippingPackage(shipment) {
  return Array.isArray(shipment?.packages) && shipment.packages.length
    ? shipment.packages[0]
    : null;
}

function normalizeShippingDimension(value) {
  const numeric = Number(value);
  if (!Number.isFinite(numeric) || numeric <= 0) return '';
  return Number.isInteger(numeric) ? String(numeric) : String(Number(numeric.toFixed(2)));
}

function getPresetDimensions(presetKey) {
  const preset = SHIPPING_PACKAGE_PRESETS.find((item) => item.key === presetKey);
  if (!preset || preset.custom) return null;
  return {
    length: preset.length,
    width: preset.width,
    height: preset.height,
    unit: SHIPPING_PACKAGE_DIMENSION_UNIT,
  };
}

function formatShippingPresetOptionLabel(preset) {
  if (!preset || preset.custom) return preset?.label || 'Custom';
  return `${preset.label} - ${preset.length}x${preset.width}x${preset.height} cm`;
}

function getShipmentPackageDimensions(shipment) {
  const primaryPackage = getPrimaryShippingPackage(shipment);
  const dimensions = primaryPackage?.dimensions || shipment?.raw?.dimensions || null;
  if (!dimensions) return null;
  const length = normalizeShippingDimension(dimensions.length);
  const width = normalizeShippingDimension(dimensions.width);
  const height = normalizeShippingDimension(dimensions.height);
  if (!length || !width || !height) return null;
  return {
    length,
    width,
    height,
    unit: String(dimensions.unit || dimensions.units || SHIPPING_PACKAGE_DIMENSION_UNIT).trim() || SHIPPING_PACKAGE_DIMENSION_UNIT,
  };
}

function convertShippingWeightToGrams(weight) {
  const value = Number(weight?.value || 0);
  const unit = String(weight?.unit || '').trim().toLowerCase();
  if (!Number.isFinite(value) || value <= 0) return '';

  if (unit === 'gram' || unit === 'grams' || unit === 'g') return String(Math.round(value));
  if (unit === 'kilogram' || unit === 'kilograms' || unit === 'kg') return String(Math.round(value * 1000));
  if (unit === 'ounce' || unit === 'ounces' || unit === 'oz') return String(Math.round(value * 28.349523125));
  if (unit === 'pound' || unit === 'pounds' || unit === 'lb' || unit === 'lbs') return String(Math.round(value * 453.59237));
  return String(Math.round(value));
}

function getShipmentPackageWeightGrams(shipment) {
  const primaryPackage = getPrimaryShippingPackage(shipment);
  return convertShippingWeightToGrams(primaryPackage?.weight || shipment?.raw?.weight);
}

function dimensionsMatchPreset(dimensions, preset) {
  if (!dimensions || !preset || preset.custom) return false;
  return Number(dimensions.length) === Number(preset.length)
    && Number(dimensions.width) === Number(preset.width)
    && Number(dimensions.height) === Number(preset.height);
}

function inferShippingPackagePresetKey(shipment, dimensions = getShipmentPackageDimensions(shipment)) {
  const packageText = [
    shipment?.packageCode,
    shipment?.packages?.[0]?.packageCode,
    shipment?.raw?.package_code,
    shipment?.raw?.packages?.[0]?.package_code,
  ].filter(Boolean).join(' ').toLowerCase();
  const matchingPresets = SHIPPING_PACKAGE_PRESETS.filter((preset) => dimensionsMatchPreset(dimensions, preset));
  if (!matchingPresets.length) return 'custom';
  if (matchingPresets.some((preset) => preset.key === 'tank_box') && packageText.includes('tank')) {
    return 'tank_box';
  }
  return matchingPresets[0].key;
}

function getShippingPackageStateFromShipment(shipment) {
  const shipmentPackages = Array.isArray(shipment?.packages) ? shipment.packages : [];
  const defaultItemUnitIds = getShippingAssignableItems().map((item) => item.id);
  const packageRows = shipmentPackages.length
    ? shipmentPackages.map((pkg, index) => {
        const dimensions = pkg?.dimensions
          ? {
              length: normalizeShippingDimension(pkg.dimensions.length),
              width: normalizeShippingDimension(pkg.dimensions.width),
              height: normalizeShippingDimension(pkg.dimensions.height),
              unit: String(pkg.dimensions.unit || pkg.dimensions.units || SHIPPING_PACKAGE_DIMENSION_UNIT).trim() || SHIPPING_PACKAGE_DIMENSION_UNIT,
            }
          : null;
        const packagePresetKey = inferShippingPackagePresetKey({ ...shipment, packages: [pkg] }, dimensions);
        const presetDimensions = getPresetDimensions(packagePresetKey);
        return makeShippingPackageRow({
          weightGrams: convertShippingWeightToGrams(pkg?.weight),
          packagePresetKey,
          packageDimensions: presetDimensions || {
            length: dimensions?.length || '',
            width: dimensions?.width || '',
            height: dimensions?.height || '',
            unit: dimensions?.unit || SHIPPING_PACKAGE_DIMENSION_UNIT,
          },
          itemUnitIds: shipmentPackages.length === 1 && index === 0 ? defaultItemUnitIds : [],
        });
      })
    : [];
  const dimensions = getShipmentPackageDimensions(shipment);
  const weightGrams = packageRows[0]?.weightGrams || getShipmentPackageWeightGrams(shipment);
  const packagePresetKey = inferShippingPackagePresetKey(shipment, dimensions);
  const presetDimensions = getPresetDimensions(packagePresetKey);
  return {
    packagePresetKey,
    ...(shippingPanelState.weightGrams ? {} : { weightGrams }),
    packageDimensions: presetDimensions || {
      length: dimensions?.length || '',
      width: dimensions?.width || '',
      height: dimensions?.height || '',
      unit: dimensions?.unit || SHIPPING_PACKAGE_DIMENSION_UNIT,
    },
    packages: packageRows.length ? packageRows : [makeShippingPackageRow({
      weightGrams,
      packagePresetKey,
      packageDimensions: presetDimensions || {
        length: dimensions?.length || '',
        width: dimensions?.width || '',
        height: dimensions?.height || '',
        unit: dimensions?.unit || SHIPPING_PACKAGE_DIMENSION_UNIT,
      },
      itemUnitIds: defaultItemUnitIds,
    })],
    selectedPackageCode: getShipmentSelectedPackageCode(shipment),
  };
}

function normalizeShippingProductNameKey(value) {
  return String(value || '').trim().toLowerCase().replace(/\s+/g, ' ');
}

function getShipStationProductValueEntries() {
  return (Array.isArray(shippingPanelState.shipment?.products) ? shippingPanelState.shipment.products : [])
    .map((product) => {
      const quantity = Math.max(1, Math.floor(Number(product?.quantity) || 1));
      const unitValueAmount = Number(product?.unitValueAmount || 0);
      if (!Number.isFinite(unitValueAmount) || unitValueAmount <= 0) return null;
      return {
        skuKey: normalizeVerifyCode(product?.sku),
        nameKey: normalizeShippingProductNameKey(product?.name),
        quantity,
        unitValueAmount,
        valueCurrency: String(product?.valueCurrency || 'GBP').trim().toUpperCase() || 'GBP',
      };
    })
    .filter(Boolean);
}

function buildShipStationProductValueMap() {
  const aggregate = new Map();
  const addValue = (key, entry) => {
    if (!key) return;
    const current = aggregate.get(key) || {
      amount: 0,
      quantity: 0,
      currency: entry.valueCurrency || 'GBP',
    };
    current.amount += Number(entry.unitValueAmount || 0) * Math.max(1, Number(entry.quantity) || 1);
    current.quantity += Math.max(1, Number(entry.quantity) || 1);
    if (!current.currency && entry.valueCurrency) current.currency = entry.valueCurrency;
    aggregate.set(key, current);
  };

  getShipStationProductValueEntries().forEach((entry) => {
    addValue(entry.skuKey ? `sku:${entry.skuKey}` : '', entry);
    addValue(entry.nameKey ? `name:${entry.nameKey}` : '', entry);
  });

  return new Map(Array.from(aggregate.entries()).map(([key, value]) => [
    key,
    {
      amount: value.quantity > 0 ? Number((value.amount / value.quantity).toFixed(4)) : 0,
      currency: value.currency || 'GBP',
    },
  ]));
}

function getShipStationOrderValueTotal() {
  let amount = 0;
  let currency = '';
  (Array.isArray(shippingPanelState.shipment?.products) ? shippingPanelState.shipment.products : [])
    .forEach((product) => {
      const productAmount = Number(product?.valueAmount || 0);
      if (Number.isFinite(productAmount) && productAmount > 0) {
        amount += productAmount;
        if (!currency) {
          currency = String(product?.valueCurrency || product?.total?.currency || product?.totalPaid?.currency || '').trim().toUpperCase();
        }
      }
    });
  return {
    amount: Number(amount.toFixed(2)),
    currency: currency || 'GBP',
  };
}

function getShipStationValueForVerifyRow(row, valueMap = buildShipStationProductValueMap()) {
  if (!row) return null;

  if (row.isWholesaleBundle && Array.isArray(row.bundleParts) && row.bundleParts.length) {
    let amount = 0;
    let currency = '';
    row.bundleParts.forEach((part) => {
      const partQty = Math.max(1, Math.floor(Number(part?.quantity) || 1));
      const skuKey = normalizeVerifyCode(part?.sku);
      const nameKey = normalizeShippingProductNameKey(part?.productName);
      const match = valueMap.get(skuKey ? `sku:${skuKey}` : '')
        || valueMap.get(nameKey ? `name:${nameKey}` : '');
      if (!match || !Number(match.amount)) return;
      amount += Number(match.amount) * partQty;
      if (!currency && match.currency) currency = match.currency;
    });
    if (amount > 0) {
      return { amount: Number(amount.toFixed(4)), currency: currency || 'GBP' };
    }
  }

  const sku = row?.sku && row.sku !== '(No SKU)' && row.sku !== 'Bundle'
    ? normalizeVerifyCode(row.sku)
    : '';
  const nameKey = normalizeShippingProductNameKey(row?.productName || getVerifyDisplayLabel(row));
  const match = valueMap.get(sku ? `sku:${sku}` : '')
    || valueMap.get(nameKey ? `name:${nameKey}` : '');
  return match && Number(match.amount) > 0 ? match : null;
}

function buildShipStationValueContext() {
  const valueMap = buildShipStationProductValueMap();
  const orderValue = getShipStationOrderValueTotal();
  const rows = Array.isArray(verifyItems) ? verifyItems : [];
  let matchedTotal = 0;
  let unmatchedQty = 0;

  rows.forEach((row) => {
    const requiredQty = Math.max(0, Math.floor(Number(row?.requiredQty) || 0));
    if (!requiredQty) return;
    const shipStationValue = getShipStationValueForVerifyRow(row, valueMap);
    if (shipStationValue && Number(shipStationValue.amount) > 0) {
      matchedTotal += Number(shipStationValue.amount) * requiredQty;
    } else {
      unmatchedQty += requiredQty;
    }
  });

  const remainingAmount = Math.max(0, Number(orderValue.amount || 0) - matchedTotal);
  return {
    valueMap,
    fallbackUnitValue: unmatchedQty > 0 && remainingAmount > 0
      ? {
          amount: Number((remainingAmount / unmatchedQty).toFixed(4)),
          currency: orderValue.currency || 'GBP',
        }
      : null,
  };
}

function getShippingUnitValueForVerifyRow(row, valueContext = buildShipStationValueContext()) {
  const valueMap = valueContext?.valueMap || buildShipStationProductValueMap();
  const shipStationValue = getShipStationValueForVerifyRow(row, valueMap);
  if (shipStationValue && Number(shipStationValue.amount) > 0) {
    return {
      amount: Number(shipStationValue.amount),
      currency: String(shipStationValue.currency || 'GBP').trim().toUpperCase() || 'GBP',
    };
  }

  if (valueContext?.fallbackUnitValue && Number(valueContext.fallbackUnitValue.amount) > 0) {
    return {
      amount: Number(valueContext.fallbackUnitValue.amount),
      currency: String(valueContext.fallbackUnitValue.currency || 'GBP').trim().toUpperCase() || 'GBP',
    };
  }

  const fallbackAmount = Number(row?.unitValueAmount || 0);
  return {
    amount: Number.isFinite(fallbackAmount) && fallbackAmount > 0 ? fallbackAmount : 0,
    currency: String(row?.valueCurrency || row?.priceCurrency || 'GBP').trim().toUpperCase() || 'GBP',
  };
}

function getShippingAssignableItems() {
  const shipStationValueContext = buildShipStationValueContext();
  return (verifyItems || []).flatMap((row) => {
    const requiredQty = Math.max(0, Math.floor(Number(row?.requiredQty) || 0));
    const rowValue = getShippingUnitValueForVerifyRow(row, shipStationValueContext);
    const valueAmount = Number(rowValue.amount || 0);
    const valueCurrency = String(rowValue.currency || 'GBP').trim().toUpperCase() || 'GBP';
    const baseLabel = row?.productName || getVerifyDisplayLabel(row);
    const skuLabel = row?.sku && row.sku !== '(No SKU)' && row.sku !== 'Bundle'
      ? row.sku
      : '';

    return Array.from({ length: requiredQty }, (_, index) => {
      const unitNumber = index + 1;
      const quantityLabel = requiredQty > 1 ? ` ${unitNumber}/${requiredQty}` : '';
      return {
        id: `${row.key}::unit:${unitNumber}`,
        rowKey: row.key,
        label: `${skuLabel || baseLabel}${quantityLabel}`,
        valueAmount: Number.isFinite(valueAmount) && valueAmount > 0 ? valueAmount : 0,
        valueCurrency,
      };
    });
  });
}

function getShippingAssignableItemMap() {
  return new Map(getShippingAssignableItems().map((item) => [item.id, item]));
}

function normalizeShippingPackageItemUnitIds(itemUnitIds = []) {
  const validIds = new Set(getShippingAssignableItems().map((item) => item.id));
  const seen = new Set();
  return (Array.isArray(itemUnitIds) ? itemUnitIds : [])
    .map((id) => String(id || '').trim())
    .filter((id) => {
      if (!id || !validIds.has(id) || seen.has(id)) return false;
      seen.add(id);
      return true;
    });
}

function balanceShippingPackageItemAssignments(rows = []) {
  const assignableItems = getShippingAssignableItems();
  if (!assignableItems.length || !rows.length) return rows;

  const seen = new Set();
  const nextRows = rows.map((row) => {
    const itemUnitIds = normalizeShippingPackageItemUnitIds(row.itemUnitIds)
      .filter((id) => {
        if (seen.has(id)) return false;
        seen.add(id);
        return true;
      });
    return { ...row, itemUnitIds };
  });

  const missingIds = assignableItems
    .map((item) => item.id)
    .filter((id) => !seen.has(id));
  if (missingIds.length) {
    nextRows[0] = {
      ...nextRows[0],
      itemUnitIds: [
        ...(nextRows[0].itemUnitIds || []),
        ...missingIds,
      ],
    };
  }

  return nextRows;
}

function getShippingPackageInsuranceValue(row) {
  const itemMap = getShippingAssignableItemMap();
  let currency = 'GBP';
  const amount = normalizeShippingPackageItemUnitIds(row?.itemUnitIds)
    .reduce((sum, itemId) => {
      const item = itemMap.get(itemId);
      if (!item) return sum;
      if (item.valueCurrency) currency = item.valueCurrency;
      return sum + (Number(item.valueAmount) || 0);
    }, 0);
  return {
    amount: Number(amount.toFixed(2)),
    currency,
  };
}

function getShippingAllocationRows() {
  const shipStationValueContext = buildShipStationValueContext();
  return (verifyItems || [])
    .map((row) => {
      const requiredQty = Math.max(0, Math.floor(Number(row?.requiredQty) || 0));
      if (!requiredQty) return null;

      const skuLabel = row?.sku && row.sku !== '(No SKU)' && row.sku !== 'Bundle'
        ? row.sku
        : '';
      const productLabel = row?.productName || getVerifyDisplayLabel(row);
      const rowValue = getShippingUnitValueForVerifyRow(row, shipStationValueContext);
      const valueAmount = Number(rowValue.amount || 0);
      const valueCurrency = String(rowValue.currency || 'GBP').trim().toUpperCase() || 'GBP';

      return {
        rowKey: row.key,
        skuLabel,
        productLabel,
        pickTypeLabel: getVerifyPickTypeLabel(row),
        requiredQty,
        unitValueAmount: Number.isFinite(valueAmount) && valueAmount > 0 ? valueAmount : 0,
        valueCurrency,
        unitIds: Array.from({ length: requiredQty }, (_, index) => `${row.key}::unit:${index + 1}`),
      };
    })
    .filter(Boolean);
}

function getShippingPackageAllocationCounts(allocationRow, packageRows = getShippingPackageRows()) {
  const unitIdSet = new Set(allocationRow?.unitIds || []);
  return (packageRows || []).map((packageRow) => (
    normalizeShippingPackageItemUnitIds(packageRow.itemUnitIds)
      .filter((itemId) => unitIdSet.has(itemId)).length
  ));
}

function balanceShippingAllocationCounts(currentCounts, packageIndex, nextCount, requiredQty) {
  const safeRequiredQty = Math.max(0, Math.floor(Number(requiredQty) || 0));
  const safeIndex = Math.max(0, Math.floor(Number(packageIndex) || 0));
  const counts = (Array.isArray(currentCounts) ? currentCounts : [])
    .map((count) => Math.max(0, Math.floor(Number(count) || 0)));
  if (!counts.length) return counts;

  counts[safeIndex] = Math.min(safeRequiredQty, Math.max(0, Math.floor(Number(nextCount) || 0)));
  const allowedOtherTotal = Math.max(0, safeRequiredQty - counts[safeIndex]);
  const otherIndexes = counts.map((_, index) => index).filter((index) => index !== safeIndex);
  let otherTotal = otherIndexes.reduce((sum, index) => sum + counts[index], 0);

  if (otherTotal > allowedOtherTotal) {
    let overflow = otherTotal - allowedOtherTotal;
    otherIndexes.forEach((index) => {
      if (overflow <= 0) return;
      const reduction = Math.min(counts[index], overflow);
      counts[index] -= reduction;
      overflow -= reduction;
    });
  }

  otherTotal = otherIndexes.reduce((sum, index) => sum + counts[index], 0);
  if (otherTotal < allowedOtherTotal) {
    const fillIndex = safeIndex === 0
      ? (otherIndexes[0] ?? 0)
      : 0;
    counts[fillIndex] += allowedOtherTotal - otherTotal;
  }

  return counts;
}

function setShippingAllocationCount(allocationRow, packageIndex, nextCount) {
  if (!allocationRow?.unitIds?.length) return;
  const packageRows = getShippingPackageRows();
  const counts = getShippingPackageAllocationCounts(allocationRow, packageRows);
  const nextCounts = balanceShippingAllocationCounts(counts, packageIndex, nextCount, allocationRow.requiredQty);
  const allocationUnitIdSet = new Set(allocationRow.unitIds);
  let cursor = 0;
  const nextUnitIdsByPackage = nextCounts.map((count) => {
    const ids = allocationRow.unitIds.slice(cursor, cursor + count);
    cursor += count;
    return ids;
  });

  const nextRows = packageRows.map((packageRow, index) => ({
    ...packageRow,
    itemUnitIds: [
      ...normalizeShippingPackageItemUnitIds(packageRow.itemUnitIds)
        .filter((itemId) => !allocationUnitIdSet.has(itemId)),
      ...(nextUnitIdsByPackage[index] || []),
    ],
  }));

  setShippingPackageRows(nextRows);
}

function makeShippingPackageRow({
  id = '',
  weightGrams = '',
  packagePresetKey = '',
  packageDimensions = null,
  itemUnitIds = [],
} = {}) {
  return {
    id: id || `package-${Date.now()}-${Math.random().toString(16).slice(2)}`,
    weightGrams: String(weightGrams || '').replace(/\D/g, ''),
    packagePresetKey: packagePresetKey || 'custom',
    packageDimensions: {
      length: packageDimensions?.length || '',
      width: packageDimensions?.width || '',
      height: packageDimensions?.height || '',
      unit: packageDimensions?.unit || SHIPPING_PACKAGE_DIMENSION_UNIT,
    },
    itemUnitIds: normalizeShippingPackageItemUnitIds(itemUnitIds),
  };
}

function getShippingPackageRows() {
  if (Array.isArray(shippingPanelState.packages) && shippingPanelState.packages.length > 0) {
    return balanceShippingPackageItemAssignments(
      shippingPanelState.packages.map((row) => makeShippingPackageRow(row))
    );
  }

  return balanceShippingPackageItemAssignments([makeShippingPackageRow({
    weightGrams: shippingPanelState.weightGrams,
    packagePresetKey: shippingPanelState.packagePresetKey || 'custom',
    packageDimensions: shippingPanelState.packageDimensions,
    itemUnitIds: getShippingAssignableItems().map((item) => item.id),
  })]);
}

function getShippingPackageRowDimensions(row) {
  const presetDimensions = getPresetDimensions(row?.packagePresetKey);
  const dimensions = presetDimensions || row?.packageDimensions || {};
  const length = Number(dimensions.length);
  const width = Number(dimensions.width);
  const height = Number(dimensions.height);
  if (![length, width, height].every((value) => Number.isFinite(value) && value > 0)) {
    return null;
  }
  return {
    length,
    width,
    height,
    unit: String(dimensions.unit || SHIPPING_PACKAGE_DIMENSION_UNIT).trim() || SHIPPING_PACKAGE_DIMENSION_UNIT,
  };
}

function getSelectedShippingPackageDimensions() {
  return getShippingPackageRowDimensions(getShippingPackageRows()[0]);
}

function getNormalizedShippingPackages() {
  const packageRows = getShippingPackageRows();
  return packageRows
    .map((row) => {
      const weightGrams = Math.floor(Number(row?.weightGrams || 0));
      const packageDimensions = getShippingPackageRowDimensions(row);
      if (!Number.isInteger(weightGrams) || weightGrams <= 0 || !packageDimensions) return null;
      const insuranceValue = getShippingPackageInsuranceValue(row);
      const normalizedPackage = {
        weightGrams,
        packageDimensions,
      };
      if (insuranceValue.amount > 0) {
        normalizedPackage.insuredValueAmount = insuranceValue.amount;
        normalizedPackage.insuredValueCurrency = insuranceValue.currency;
      }
      return {
        ...normalizedPackage,
      };
    })
    .filter(Boolean);
}

function getLegacyPackageStateFromRows(rows) {
  const firstRow = Array.isArray(rows) && rows.length ? rows[0] : null;
  return {
    weightGrams: firstRow?.weightGrams || '',
    packagePresetKey: firstRow?.packagePresetKey || 'custom',
    packageDimensions: firstRow?.packageDimensions || {
      length: '',
      width: '',
      height: '',
      unit: SHIPPING_PACKAGE_DIMENSION_UNIT,
    },
    itemUnitIds: firstRow?.itemUnitIds || [],
  };
}

function setShippingPackageRows(rows, extraPatch = {}) {
  const nextRows = (Array.isArray(rows) ? rows : [])
    .map((row) => makeShippingPackageRow(row))
    .slice(0, 8);
  const safeRows = balanceShippingPackageItemAssignments(nextRows.length ? nextRows : [makeShippingPackageRow()]);
  const autoPackageCode = getAutoPackageTypeCodeForPackageRows(safeRows);
  setShippingPanelState({
    packages: safeRows,
    ...getLegacyPackageStateFromRows(safeRows),
    ...(autoPackageCode ? { selectedPackageCode: autoPackageCode } : {}),
    status: 'shipment_found',
    rates: [],
    selectedQuoteId: '',
    expiresAt: '',
    noRateReason: '',
    error: '',
    rateInputSignature: '',
    ...extraPatch,
  });
}

function hasRequiredShippingRateInputs() {
  const packageRows = getShippingPackageRows();
  const normalizedPackages = getNormalizedShippingPackages();
  if (packageRows.length <= 0 || normalizedPackages.length !== packageRows.length) return false;
  return hasRequiredShippingPackageTypeSelection();
}

function getShippingRateInputSignature() {
  const shipmentId = String(shippingPanelState.shipment?.shipmentId || '').trim();
  const packages = getNormalizedShippingPackages();
  if (!shipmentId || packages.length !== getShippingPackageRows().length) return '';
  return [
    shipmentId,
    shouldShowShippingPackageTypeSelector() ? normalizeShippingPackageCode(shippingPanelState.selectedPackageCode) : '',
    ...packages.map((pkg) => [
      pkg.weightGrams,
      pkg.packageDimensions.length,
      pkg.packageDimensions.width,
      pkg.packageDimensions.height,
      pkg.packageDimensions.unit,
      pkg.insuredValueAmount || 0,
      pkg.insuredValueCurrency || '',
    ].join(':')),
  ].join('|');
}

function canAutoRateVerifyShippingShipment(force = false) {
  if (!isVerifyShippingModalOpen()) return false;
  if (loading || shippingLookupInFlight || shippingPanelState.actionLoading) return false;
  if (['payment_blocked', 'no_shipment', 'error', 'purchased'].includes(shippingPanelState.status)) return false;
  const signature = getShippingRateInputSignature();
  if (!signature) return false;
  return force || shippingPanelState.rateInputSignature !== signature || shippingPanelState.status !== 'rates';
}

function queueVerifyShippingRateRefresh({ force = false, delay = 0 } = {}) {
  if (verifyShippingAutoRateTimeoutId) {
    window.clearTimeout(verifyShippingAutoRateTimeoutId);
  }
  verifyShippingAutoRateTimeoutId = window.setTimeout(() => {
    verifyShippingAutoRateTimeoutId = null;
    if (canAutoRateVerifyShippingShipment(force)) {
      rateVerifyShippingShipment({ automatic: true, force });
    }
  }, delay);
}

function formatShippingConfirmation(value) {
  return formatShippingMetaValue(value) || 'None';
}

function formatShippingInsurance(shipment) {
  const primaryPackage = getPrimaryShippingPackage(shipment);
  const provider = formatShippingMetaValue(shipment?.insuranceProvider);
  const insuredValue = primaryPackage?.insuredValue || {};
  const amount = Number(insuredValue.amount || 0);
  const currency = String(insuredValue.currency || '').trim();
  const valueLabel = amount > 0 ? formatShippingMoney(amount, currency) : '';
  return [provider, valueLabel].filter(Boolean).join(' - ') || 'None';
}

function getShipStationOrderValueSummary(shipment = shippingPanelState.shipment) {
  const products = Array.isArray(shipment?.products) ? shipment.products : [];
  if (!products.length) return '';

  let totalAmount = 0;
  let totalPaidAmount = 0;
  let currency = '';

  products.forEach((product) => {
    const productTotal = Number(product?.total?.amount || 0);
    const productTotalPaid = Number(product?.totalPaid?.amount || 0);
    totalAmount += Number.isFinite(productTotal) ? productTotal : 0;
    totalPaidAmount += Number.isFinite(productTotalPaid) ? productTotalPaid : 0;
    if (!currency) {
      currency = String(product?.total?.currency || product?.totalPaid?.currency || product?.valueCurrency || '').trim().toUpperCase();
    }
  });

  if (totalAmount <= 0 && totalPaidAmount <= 0) return '';
  return `${formatShippingMoney(totalAmount, currency || 'GBP')} / ${formatShippingMoney(totalPaidAmount, currency || 'GBP')}`;
}

function getSelectedShippingRate() {
  const selectedQuoteId = String(shippingPanelState.selectedQuoteId || '').trim();
  return (shippingPanelState.rates || []).find((rate) => rate.quoteId === selectedQuoteId)
    || shippingPanelState.rates?.[0]
    || null;
}

function getShippingLabelDownloadUrl(label = shippingPanelState.label) {
  const labelId = String(label?.labelId || '').trim();
  return labelId ? `/api/pick-list/shipping/labels/${encodeURIComponent(labelId)}/download` : '';
}

function isShippingLabelVoided(label = shippingPanelState.label) {
  return String(label?.status || '').trim().toLowerCase() === 'voided';
}

function canManageShippingForCurrentOrder() {
  if (!isCurrentOrderWorkflowBlocked()) return true;
  const status = String(currentWorkflowBlock?.status || currentWorkflowBlock?.code || '').trim().toUpperCase();
  return status === 'FULFILLED' || status === 'PARTIALLY_FULFILLED';
}

function shouldShowFulfilledShippingPanel() {
  if (!isCurrentOrderWorkflowBlocked()) return false;
  return canManageShippingForCurrentOrder();
}

function shouldShowVerifyShippingPanel(totals = getVerifyTotals()) {
  return Boolean(
    verifyModeEnabled
    && !wholesaleModeEnabled
    && hasRenderedPickList
    && currentOrderBarcode
    && canManageShippingForCurrentOrder()
    && (totals?.isComplete || shouldShowFulfilledShippingPanel())
  );
}

function queueVerifyShippingLookupPreload() {
  if (verifyShippingPreloadTimeoutId || shippingLookupInFlight) return;
  if (!shouldShowVerifyShippingPanel()) return;

  verifyShippingPreloadTimeoutId = window.setTimeout(() => {
    verifyShippingPreloadTimeoutId = null;
    loadVerifyShippingLookup();
  }, 0);
}

function isVerifyShippingModalOpen() {
  return Boolean(document.getElementById('verifyShippingModal')?.classList.contains('is-open'));
}

function renderVerifyShippingModal() {
  const body = document.getElementById('verifyShippingModalBody');
  if (!body) return;
  const title = document.getElementById('verifyShippingModalTitle');
  if (title) {
    title.textContent = getVerifyShippingModalTitle();
  }
  body.className = `pick-shipping-modal__body pick-shipping-panel pick-shipping-panel--${shippingPanelState.status}`;
  renderVerifyShippingPanel(body, { includeHeader: false });
}

function openVerifyShippingModal() {
  if (!shouldShowVerifyShippingPanel()) return;
  if (shippingPanelState.barcode !== currentOrderBarcode) {
    resetShippingPanelState(currentOrderBarcode);
  }

  const modal = document.getElementById('verifyShippingModal');
  if (!modal) return;
  modal.classList.add('is-open');
  modal.setAttribute('aria-hidden', 'false');
  renderVerifyShippingModal();
  queueVerifyShippingLookupPreload();
  queueVerifyShippingRateRefresh({ force: true, delay: 0 });
}

async function openVerifyShippingModalFromLaunch() {
  if (loading || !shouldShowVerifyShippingPanel()) return;

  if (!canBuyShippingLabelForCurrentOrder()) {
    const packaged = await runOrderAction('packaged');
    if (!packaged || !canBuyShippingLabelForCurrentOrder()) {
      return;
    }
  }

  openVerifyShippingModal();
}

function closeVerifyShippingModal() {
  const modal = document.getElementById('verifyShippingModal');
  if (!modal) return;
  activeShippingWeightPackageIndex = null;
  if (verifyShippingAutoRateTimeoutId) {
    window.clearTimeout(verifyShippingAutoRateTimeoutId);
    verifyShippingAutoRateTimeoutId = null;
  }
  modal.classList.remove('is-open');
  modal.setAttribute('aria-hidden', 'true');
}

function syncShippingPanelDisabledState() {
  const disabled = loading || Boolean(shippingPanelState.actionLoading);
  if (!disabled) return;
  document.querySelectorAll('.pick-shipping-panel button, .pick-shipping-panel input').forEach((control) => {
    control.disabled = true;
  });
}

function formatSkuSummary(skus, maxVisible = 3) {
  const uniqueSkus = Array.from(new Set((skus || []).map(normalizeDisplaySku).filter(Boolean)));
  if (uniqueSkus.length <= maxVisible) return uniqueSkus.join(', ');
  return `${uniqueSkus.slice(0, maxVisible).join(', ')} +${uniqueSkus.length - maxVisible}`;
}

function formatAwaitingPrintQueueMessage(update) {
  if (!update) return '';

  const queueEntries = Object.values(update.queues || {})
    .filter((entry) => entry && (
      (Array.isArray(entry.addedSkus) && entry.addedSkus.length > 0)
      || (Array.isArray(entry.alreadyQueuedSkus) && entry.alreadyQueuedSkus.length > 0)
      || (Array.isArray(entry.blockedByQueued) && entry.blockedByQueued.length > 0)
    ));
  if (queueEntries.length > 0) {
    const messages = queueEntries.map((entry) => {
      const queueParts = [];
      const addedSkus = Array.isArray(entry.addedSkus) ? entry.addedSkus : [];
      const alreadyQueuedSkus = Array.isArray(entry.alreadyQueuedSkus) ? entry.alreadyQueuedSkus : [];
      const blockedByQueued = Array.isArray(entry.blockedByQueued) ? entry.blockedByQueued : [];
      const label = String(entry.label || getPrintQueueLabelForKey(entry.queueKey)).trim() || 'Print Queue';

      if (addedSkus.length > 0) {
        queueParts.push(`added ${formatSkuSummary(addedSkus)} to Needs Printed`);
      }
      if (alreadyQueuedSkus.length > 0) {
        queueParts.push(`${formatSkuSummary(alreadyQueuedSkus)} already queued`);
      }
      if (blockedByQueued.length > 0) {
        const blockedLabels = blockedByQueued.map((blockedEntry) => {
          const sku = normalizeDisplaySku(blockedEntry?.sku);
          const queuedSkus = formatSkuSummary(blockedEntry?.queuedSkus || [], 2);
          return queuedSkus ? `${sku} blocked by ${queuedSkus}` : sku;
        }).filter(Boolean);
        if (blockedLabels.length > 0) {
          queueParts.push(`${blockedLabels.join(', ')} already represented`);
        }
      }

      return queueParts.length > 0 ? `${label}: ${queueParts.join('; ')}` : '';
    }).filter(Boolean);

    const extras = [];
    const notPrintableSkus = Array.isArray(update.notPrintableSkus) ? update.notPrintableSkus : [];
    const missingSkus = Array.isArray(update.missingSkus) ? update.missingSkus : [];
    if (notPrintableSkus.length > 0) {
      extras.push(`${formatSkuSummary(notPrintableSkus)} not printable`);
    }
    if (missingSkus.length > 0) {
      extras.push(`${formatSkuSummary(missingSkus)} not found in the sheet`);
    }
    if (update.error) {
      extras.push(`print queue not updated: ${update.error}`);
    }

    return [...messages, ...extras].length > 0
      ? `${[...messages, ...extras].join('. ')}.`
      : '';
  }

  const parts = [];
  const addedSkus = Array.isArray(update.addedSkus) ? update.addedSkus : [];
  const alreadyQueuedSkus = Array.isArray(update.alreadyQueuedSkus) ? update.alreadyQueuedSkus : [];
  const notPrintableSkus = Array.isArray(update.notPrintableSkus) ? update.notPrintableSkus : [];
  const missingSkus = Array.isArray(update.missingSkus) ? update.missingSkus : [];
  const blockedByQueued = Array.isArray(update.blockedByQueued) ? update.blockedByQueued : [];

  if (addedSkus.length > 0) {
    parts.push(`added ${formatSkuSummary(addedSkus)} to Needs Printed`);
  }
  if (alreadyQueuedSkus.length > 0) {
    parts.push(`${formatSkuSummary(alreadyQueuedSkus)} already in the print queue`);
  }
  if (blockedByQueued.length > 0) {
    const blockedLabels = blockedByQueued.map((entry) => {
      const sku = normalizeDisplaySku(entry?.sku);
      const queuedSkus = formatSkuSummary(entry?.queuedSkus || [], 2);
      return queuedSkus ? `${sku} blocked by ${queuedSkus}` : sku;
    }).filter(Boolean);
    if (blockedLabels.length > 0) {
      parts.push(`${blockedLabels.join(', ')} already represented in the print queue`);
    }
  }
  if (notPrintableSkus.length > 0) {
    parts.push(`${formatSkuSummary(notPrintableSkus)} not printable`);
  }
  if (missingSkus.length > 0) {
    parts.push(`${formatSkuSummary(missingSkus)} not found in the sheet`);
  }
  if (update.error) {
    parts.push(`print queue not updated: ${update.error}`);
  }

  return parts.length > 0 ? `Print queue: ${parts.join('; ')}.` : '';
}

function isPrintablePickListType(type) {
  return Boolean(getPrintQueueKeyForPickListType(type));
}

function getPrintQueueKeyForPickListType(type) {
  const normalized = String(type || '').trim().toUpperCase();
  if (/(^|[^A-Z0-9])FDM([^A-Z0-9]|$)/.test(normalized)) return 'fdm';
  if (
    /(^|[^A-Z0-9])SLS([^A-Z0-9]|$)/.test(normalized)
    || /(^|[^A-Z0-9])ADAPTER([^A-Z0-9]|$)/.test(normalized)
  ) {
    return 'sls';
  }
  return '';
}

function getPrintQueueLabelForKey(queueKey) {
  return queueKey === 'fdm' ? 'FDM Print Queue' : 'Print Queue';
}

function getRowRsq(row) {
  const rsq = Math.floor(Number(row?.rsq) || 0);
  return rsq > 0 ? rsq : 0;
}

function promptGettingLowQuantity(row) {
  const sku = normalizeDisplaySku(row?.sku);
  const rsq = getRowRsq(row);
  const defaultQuantity = rsq > 0 ? rsq : 1;
  const rawValue = window.prompt(
    [`Quantity to print for ${sku}`, rsq > 0 ? `RSQ: ${rsq}` : 'RSQ: not set'].join('\n'),
    String(defaultQuantity)
  );
  if (rawValue === null) return null;

  const quantity = Math.floor(Number(rawValue));
  if (!Number.isFinite(quantity) || quantity <= 0) {
    setStatus('Enter a positive whole-number print quantity.', 'error');
    return null;
  }

  return quantity;
}

function openAwaitingPrintQueueResultPopup(message, { isError = false, onClose = null } = {}) {
  const modal = document.getElementById('awaitingPrintQueueResultModal');
  const title = document.getElementById('awaitingPrintQueueResultTitle');
  const messageEl = document.getElementById('awaitingPrintQueueResultMessage');
  const safeMessage = String(message || '').trim();

  if (!safeMessage) return;

  pendingAwaitingPrintQueueResultCloseAction = typeof onClose === 'function' ? onClose : null;

  if (!modal || !messageEl) {
    window.alert(safeMessage);
    const closeAction = pendingAwaitingPrintQueueResultCloseAction;
    pendingAwaitingPrintQueueResultCloseAction = null;
    if (closeAction) window.setTimeout(closeAction, 0);
    return;
  }

  if (title) {
    title.textContent = isError ? 'Print Queue Issue' : 'Print Queue';
  }
  const displayMessage = safeMessage.replace(/^Print queue:\s*/i, '');
  messageEl.textContent = displayMessage
    ? displayMessage.charAt(0).toUpperCase() + displayMessage.slice(1)
    : safeMessage;
  modal.classList.add('is-open');
  modal.setAttribute('aria-hidden', 'false');
}

function closeAwaitingPrintQueueResultPopup() {
  const modal = document.getElementById('awaitingPrintQueueResultModal');
  if (!modal) return;
  modal.classList.remove('is-open');
  modal.setAttribute('aria-hidden', 'true');
  const closeAction = pendingAwaitingPrintQueueResultCloseAction;
  pendingAwaitingPrintQueueResultCloseAction = null;
  if (closeAction) window.setTimeout(closeAction, 0);
}

function openHpaTankRegRemovalPopup(row = null) {
  const message = currentHpaTankShippingWarning?.message || 'Take to a team member to get reg removed';
  const modal = document.getElementById('hpaTankRegRemovalModal');
  const messageEl = document.getElementById('hpaTankRegRemovalMessage');
  const detailEl = document.getElementById('hpaTankRegRemovalDetail');
  const countryLabel = currentHpaTankShippingWarning?.countryName || currentHpaTankShippingWarning?.countryCode || '';
  const itemLabel = row ? (row.sku || row.productName || row.title || '') : '';

  if (!modal || !messageEl) {
    window.alert(message);
    return;
  }

  messageEl.textContent = message;
  if (detailEl) {
    detailEl.textContent = [
      itemLabel ? `Item: ${itemLabel}` : '',
      countryLabel ? `Destination: ${countryLabel}` : '',
    ].filter(Boolean).join(' | ');
  }
  modal.classList.add('is-open');
  modal.setAttribute('aria-hidden', 'false');
}

function closeHpaTankRegRemovalPopup() {
  const modal = document.getElementById('hpaTankRegRemovalModal');
  if (!modal) return;
  modal.classList.remove('is-open');
  modal.setAttribute('aria-hidden', 'true');
}

function openProductImageModal(row) {
  const imageUrl = normalizeImageUrl(row?.imageUrl);
  if (!imageUrl) return;

  const modal = document.getElementById('productImageModal');
  const image = document.getElementById('productImageModalImg');
  const title = document.getElementById('productImageModalTitle');
  const closeButton = document.getElementById('productImageModalCloseBtn');
  if (!modal || !image || !title) return;

  const label = String(row?.productName || row?.sku || '').trim();
  image.src = imageUrl;
  image.alt = String(row?.imageAltText || label || 'Product image').trim();
  title.textContent = label;
  modal.classList.add('is-open');
  modal.setAttribute('aria-hidden', 'false');
  if (closeButton) closeButton.focus();
}

function closeProductImageModal() {
  const modal = document.getElementById('productImageModal');
  const image = document.getElementById('productImageModalImg');
  const title = document.getElementById('productImageModalTitle');
  if (!modal) return;

  modal.classList.remove('is-open');
  modal.setAttribute('aria-hidden', 'true');
  if (image) {
    image.removeAttribute('src');
    image.alt = '';
  }
  if (title) title.textContent = '';
  refocusBarcodeInputForScanner();
}

function maybeShowHpaTankRegRemovalPopupForPickRow(row, rowKey, previousCount, nextCount) {
  if (!isHpaTankPickRow(row) || nextCount <= previousCount) return;
  const alertKey = rowKey || normalizeDisplaySku(row?.sku || row?.productName || row?.title);
  if (alertKey && hpaTankRegRemovalAlertedKeys.has(alertKey)) return;
  if (alertKey) hpaTankRegRemovalAlertedKeys.add(alertKey);
  openHpaTankRegRemovalPopup(row);
}

function formatWorkflowStatusLabel(value) {
  const raw = String(value || '').trim();
  if (!raw) return '';

  return raw
    .toLowerCase()
    .split(/[_-]+/)
    .filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(' ');
}

function renderWorkflowAlert() {
  const alert = document.getElementById('pickListWorkflowAlert');
  const title = document.getElementById('pickListWorkflowAlertTitle');
  const badge = document.getElementById('pickListWorkflowAlertBadge');
  const message = document.getElementById('pickListWorkflowAlertMessage');
  if (!alert || !title || !badge || !message) return;

  alert.classList.remove(
    'pick-list-workflow-alert--cancelled',
    'pick-list-workflow-alert--fulfilled',
    'pick-list-workflow-alert--partiallyfulfilled',
    'pick-list-workflow-alert--restocked'
  );

  if (!isCurrentOrderWorkflowBlocked()) {
    alert.hidden = true;
    title.textContent = 'Order blocked';
    badge.textContent = '';
    message.textContent = '';
    return;
  }

  const workflowStatus = String(currentWorkflowBlock?.status || '').trim();
  const workflowCode = String(currentWorkflowBlock?.code || '').trim().toLowerCase();
  const normalizedClassKey = workflowStatus.toLowerCase().replace(/[^a-z0-9]/g, '');
  const statusLabel = formatWorkflowStatusLabel(workflowStatus || workflowCode);

  if (normalizedClassKey) {
    alert.classList.add(`pick-list-workflow-alert--${normalizedClassKey}`);
  }

  title.textContent = statusLabel
    ? `${statusLabel} Order`
    : 'Order blocked';
  badge.textContent = statusLabel || 'Blocked';
  message.textContent = currentWorkflowBlock?.message || 'This order cannot be picked or built.';
  alert.hidden = false;
}

function isCurrentOrderWorkflowBlocked() {
  return Boolean(currentWorkflowBlock && currentWorkflowBlock.blocked);
}

function clearLoadedOrderState({ preserveOrderLookup = false } = {}) {
  void stopActiveBuilderTimer({ reason: 'order_cleared', pause: false, useBeacon: true });
  lastRenderedLineItems = [];
  lastOrderItems = [];
  lastWholesaleProgressByItemKey = {};
  lastVerifyProgressByItemKey = {};
  builderTimeByItemKey = {};
  hasRenderedPickList = false;
  currentOrderId = '';
  currentOrderAdminUrl = '';
  currentOrderBarcode = '';
  currentOrderNumber = '';
  currentOrderNote = '';
  currentOrderHumanNote = '';
  currentOrderTimeline = [];
  currentWorkflowBlock = null;
  currentOrderTags = [];
  currentOrderStatus = '';
  currentOrderFinancialStatus = '';
  currentOrderStageKey = '';
  currentOrderStageLabel = '';
  currentQcBuilderStaff = '';
  currentQcFailReasons = [];
  setHpaTankShippingWarning(null);
  setWholesaleOrderWarning(null);
  currentAwaitingPartsSkuMap = new Map();
  currentAwaitingPartsCatalog = new Map();
  currentPickedRowCounts = new Map();
  lastQcProgressByItemKey = {};
  builderTimerPaused = false;
  builderTimerPausedItemKey = '';
  stopBuilderTimerIntervals();
  if (pickedRowsSaveTimeoutId) {
    clearTimeout(pickedRowsSaveTimeoutId);
    pickedRowsSaveTimeoutId = null;
  }
  pickedRowsSaveInFlight = false;
  pickedRowsSaveQueued = false;
  pendingActionReminderTarget = null;
  suppressNextActionReminderUnload = false;
  verifyItems = [];
  verifyCodeIndex = new Map();
  if (verifySaveTimeoutId) {
    clearTimeout(verifySaveTimeoutId);
    verifySaveTimeoutId = null;
  }
  verifySaveInFlight = false;
  verifySaveQueued = false;
  if (qcSaveTimeoutId) {
    clearTimeout(qcSaveTimeoutId);
    qcSaveTimeoutId = null;
  }
  qcSaveInFlight = false;
  qcSaveQueued = false;
  resetShippingPanelState('');

  const lineItems = document.getElementById('pickListLineItems');
  const timelineSection = document.getElementById('pickListTimelineSection');
  const timelineCard = document.getElementById('pickListTimelineCard');

  renderOrderHeaderMeta();
  if (lineItems) lineItems.innerHTML = '';
  if (timelineSection) timelineSection.hidden = true;
  if (timelineCard) timelineCard.innerHTML = '';
  if (!preserveOrderLookup) {
    setOrderLookupInUrl('');
  }

  renderWorkflowAlert();
  setActionButtonsEnabled(false);
}

function isVerificationStyleModeEnabled() {
  return verifyModeEnabled || wholesaleModeEnabled || qcModeEnabled;
}

function isPackagedActionLocked() {
  if (!isVerificationStyleModeEnabled()) return false;
  if (!hasRenderedPickList) return true;
  return !getVerifyTotals().isComplete;
}

function setActionButtonsEnabled(enabled) {
  actionButtonsUnlocked = Boolean(enabled);
  actionButtons.forEach((button) => {
    if (button.id === 'bagLabelsOpenBtn') {
      button.disabled = loading || !actionButtonsUnlocked || !canManageShippingForCurrentOrder();
      return;
    }

    const tag = button.dataset.orderAction || '';
    const packagedLocked = tag === 'packaged' && isPackagedActionLocked();
    const qcSelfReviewLocked = isQcSelfReviewActionBlocked(tag);
    button.disabled = loading || !actionButtonsUnlocked || packagedLocked || qcSelfReviewLocked || isCurrentOrderWorkflowBlocked();
  });
}

function syncVerifyButtonDisabledState() {
  const verifyButtons = document.querySelectorAll('.pick-verify-item-btn');
  verifyButtons.forEach((button) => {
    if (isCurrentOrderWorkflowBlocked()) {
      button.disabled = true;
      return;
    }

    const role = button.dataset.role || 'increment';
    if (
      qcModeEnabled
      && isCurrentUserQcBuilder()
      && ['qc-pass', 'qc-fail', 'undo-pass', 'undo-fail'].includes(role)
    ) {
      button.disabled = true;
      return;
    }

    if (role === 'undo' || role === 'undo-pass' || role === 'undo-fail') {
      const canUndo = button.dataset.canUndo === '1';
      button.disabled = loading || !canUndo;
      return;
    }

    const isComplete = button.dataset.complete === '1';
    button.disabled = loading || isComplete;
  });
}

function syncActionVisibilityForModes() {
  actionButtons.forEach((button) => {
    const tag = button.dataset.orderAction || '';
    const isPickerVisible = button.dataset.pickerVisible === 'true';
    const isVerifyVisible = button.dataset.verifyVisible === 'true';
    const isBuilderVisible = Object.prototype.hasOwnProperty.call(button.dataset, 'builderVisible')
      ? button.dataset.builderVisible === 'true'
      : isVerifyVisible;
    const isQcVisible = button.dataset.qcVisible === 'true';

    if (qcModeEnabled) {
      button.hidden = !isQcVisible;
      return;
    }

    if (wholesaleModeEnabled) {
      button.hidden = !isBuilderVisible;
      return;
    }

    if (verifyModeEnabled) {
      button.hidden = !isVerifyVisible;
      return;
    }

    if (pickerModeEnabled) {
      button.hidden = !isPickerVisible;
      return;
    }

    button.hidden = tag === 'racked_up' || tag === 'packaged';
  });
}

function parseTimelineEvents(orderNoteText) {
  const text = String(orderNoteText || '').trim();
  if (!text) return [];

  const segments = text.includes('~')
    ? text.split('~').map((segment) => segment.trim()).filter(Boolean)
    : [text];

  return segments.map((segment, index) => {
    const lines = segment
      .split('\n')
      .map((line) => line.trim())
      .filter(Boolean);

    const headline = lines[0] || '';
    let title = headline || 'Order Note';
    let timestamp = '';

    const splitHeadline = headline.match(/^(.*?)(?:\s+[—-]\s+)(.+)$/);
    if (splitHeadline) {
      title = splitHeadline[1].trim() || title;
      timestamp = splitHeadline[2].trim();
    }

    return {
      id: `${index}-${title}-${timestamp}`,
      title,
      timestamp,
      details: lines.slice(1),
    };
  });
}

function getTimelineEventTime(event) {
  const raw = String(event?.createdAt || event?.timestamp || '').trim();
  if (!raw) return Number.NaN;
  const normalized = raw.includes('T') ? raw : raw.replace(' ', 'T');
  const parsed = Date.parse(normalized);
  return Number.isFinite(parsed) ? parsed : Number.NaN;
}

function sortTimelineEventsNewestFirst(events) {
  return (Array.isArray(events) ? events : [])
    .map((event, index) => ({ event, index }))
    .sort((left, right) => {
      const leftTime = getTimelineEventTime(left.event);
      const rightTime = getTimelineEventTime(right.event);
      const leftHasTime = Number.isFinite(leftTime);
      const rightHasTime = Number.isFinite(rightTime);

      if (leftHasTime && rightHasTime && leftTime !== rightTime) {
        return rightTime - leftTime;
      }
      if (leftHasTime !== rightHasTime) {
        return leftHasTime ? -1 : 1;
      }
      return right.index - left.index;
    })
    .map((entry) => entry.event);
}

function renderOrderTimeline() {
  const section = document.getElementById('pickListTimelineSection');
  const container = document.getElementById('pickListTimelineCard');
  if (!section || !container) return;

  if (!hasRenderedPickList || pickerModeEnabled || verifyModeEnabled || wholesaleModeEnabled || qcModeEnabled) {
    section.hidden = true;
    container.innerHTML = '';
    return;
  }

  section.hidden = false;
  container.innerHTML = '';

  const events = sortTimelineEventsNewestFirst(
    Array.isArray(currentOrderTimeline) && currentOrderTimeline.length > 0
      ? currentOrderTimeline
      : parseTimelineEvents(currentOrderNote)
  );
  if (!events.length) {
    const empty = document.createElement('p');
    empty.className = 'pick-list-empty';
    empty.textContent = 'No order note events found.';
    container.appendChild(empty);
    return;
  }

  const list = document.createElement('div');
  list.className = 'pick-list-timeline-list';

  events.forEach((event) => {
    const item = document.createElement('article');
    item.className = 'pick-list-timeline-item';

    const head = document.createElement('div');
    head.className = 'pick-list-timeline-head';

    const title = document.createElement('h3');
    title.textContent = event.title;
    head.appendChild(title);

    if (event.timestamp) {
      const time = document.createElement('p');
      time.className = 'pick-list-timeline-time';
      time.textContent = event.timestamp;
      head.appendChild(time);
    }

    item.appendChild(head);

    if (Array.isArray(event.details) && event.details.length > 0) {
      const details = document.createElement('ul');
      details.className = 'pick-list-timeline-details';

      event.details.forEach((line) => {
        const detail = document.createElement('li');
        detail.textContent = line;
        details.appendChild(detail);
      });

      item.appendChild(details);
    }

    list.appendChild(item);
  });

  container.appendChild(list);
}

function setLoading(isLoading) {
  loading = isLoading;
  const spinner = document.getElementById('pickListSpinner');
  const fetchButton = document.getElementById('pickListFetchBtn');

  if (spinner) spinner.style.display = isLoading ? 'inline-block' : 'none';
  if (fetchButton) fetchButton.disabled = isLoading;
  setActionButtonsEnabled(actionButtonsUnlocked);
  syncVerifyButtonDisabledState();
  syncAwaitingToggleDisabledState();
  syncShippingPanelDisabledState();
  syncBagLabelsDialogDisabledState();
  renderNewOrderQueuePanel();
}

function getActiveNewOrderQueueItem() {
  if (!newOrderQueueState.active) return null;
  return newOrderQueueState.orders[newOrderQueueState.index] || null;
}

function getNewOrderQueueOrderCode(order) {
  return normalizeVerifyCode(order?.barcode || order?.orderNumber);
}

function findNewOrderQueueOrderIndexByCode(orders, code) {
  const normalizedCode = normalizeVerifyCode(code);
  if (!normalizedCode) return -1;
  return (Array.isArray(orders) ? orders : [])
    .findIndex((order) => getNewOrderQueueOrderCode(order) === normalizedCode);
}

function markNewOrderQueueOrderCompletedLocally(code) {
  const normalizedCode = normalizeVerifyCode(code);
  if (normalizedCode) {
    locallyCompletedNewOrderQueueCodes.add(normalizedCode);
  }
  newOrderQueueState = {
    ...newOrderQueueState,
    orders: filterNewOrderQueueOrders(newOrderQueueState.orders),
  };
  if (newOrderQueueState.index >= newOrderQueueState.orders.length) {
    newOrderQueueState.index = newOrderQueueState.orders.length
      ? newOrderQueueState.orders.length - 1
      : -1;
  }
  if (newOrderQueueState.active && newOrderQueueState.index < 0 && newOrderQueueState.orders.length) {
    newOrderQueueState.index = 0;
  }
  renderNewOrderQueuePanel();
}

function filterNewOrderQueueOrders(orders) {
  return (Array.isArray(orders) ? orders : [])
    .filter((order) => {
      const orderCode = getNewOrderQueueOrderCode(order);
      return !orderCode || !locallyCompletedNewOrderQueueCodes.has(orderCode);
    });
}

function isCurrentNewOrderQueueOrder() {
  const activeItem = getActiveNewOrderQueueItem();
  if (!activeItem) return false;
  const activeBarcode = getNewOrderQueueOrderCode(activeItem);
  return Boolean(activeBarcode && activeBarcode === normalizeVerifyCode(currentOrderBarcode || currentOrderNumber));
}

function normalizeLastRackedOrder(value) {
  if (!value || typeof value !== 'object') return null;
  const orderNumber = String(value.orderNumber || '').trim();
  const barcode = normalizeDisplaySku(value.barcode);
  if (!orderNumber && !barcode) return null;
  return {
    orderNumber,
    barcode,
    rackedAt: String(value.rackedAt || '').trim(),
  };
}

function loadLastRackedOrder() {
  try {
    const parsed = JSON.parse(window.localStorage?.getItem(LAST_RACKED_ORDER_STORAGE_KEY) || 'null');
    lastRackedOrder = normalizeLastRackedOrder(parsed);
  } catch (err) {
    lastRackedOrder = null;
  }
}

function saveLastRackedOrder(order) {
  lastRackedOrder = normalizeLastRackedOrder(order);
  try {
    if (lastRackedOrder) {
      window.localStorage?.setItem(LAST_RACKED_ORDER_STORAGE_KEY, JSON.stringify(lastRackedOrder));
    } else {
      window.localStorage?.removeItem(LAST_RACKED_ORDER_STORAGE_KEY);
    }
  } catch (err) {
    // Local storage is optional; the in-memory value still updates this session.
  }
  renderNewOrderQueuePanel();
}

function recordLastRackedOrder({ orderNumber = '', barcode = '' } = {}) {
  saveLastRackedOrder({
    orderNumber: String(orderNumber || '').trim(),
    barcode: normalizeDisplaySku(barcode),
    rackedAt: new Date().toISOString(),
  });
}

function formatLastRackedOrderText() {
  const order = normalizeLastRackedOrder(lastRackedOrder);
  if (!order) return 'None yet';

  return order.orderNumber || order.barcode;
}

function renderNewOrderQueuePanel() {
  const panel = document.getElementById('newOrderQueuePanel');
  if (!panel) return;

  panel.hidden = !pickerModeEnabled;

  const status = document.getElementById('newOrderQueueStatus');
  const lastRacked = document.getElementById('newOrderQueueLastRacked');
  const startButton = document.getElementById('newOrderQueueStartBtn');
  const refreshButton = document.getElementById('newOrderQueueRefreshBtn');
  const printButton = document.getElementById('newOrderQueuePrintBtn');
  const previousButton = document.getElementById('newOrderQueuePreviousBtn');
  const jump25Button = document.getElementById('newOrderQueueJump25Btn');
  const jump50Button = document.getElementById('newOrderQueueJump50Btn');
  const nextButton = document.getElementById('newOrderQueueNextBtn');
  const endButton = document.getElementById('newOrderQueueEndBtn');
  const list = document.getElementById('newOrderQueueList');
  const activeItem = getActiveNewOrderQueueItem();
  const orderCount = newOrderQueueState.orders.length;
  const busy = loading || newOrderQueueState.loading || newOrderQueueState.printing;
  const direction = newOrderQueueState.direction < 0 ? -1 : 1;
  const atStart = newOrderQueueState.index <= 0;
  const atEnd = newOrderQueueState.index >= orderCount - 1;

  if (!pickerModeEnabled) {
    return;
  }

  panel.classList.toggle('is-active', Boolean(newOrderQueueState.active));
  panel.classList.toggle('is-busy', busy);

  if (status) {
    if (newOrderQueueState.error) {
      status.textContent = newOrderQueueState.error;
    } else if (newOrderQueueState.printing) {
      status.textContent = `Printing packing label for ${currentOrderNumber || currentOrderBarcode}...`;
    } else if (newOrderQueueState.loading) {
      status.textContent = 'Loading new_order queue...';
    } else if (!orderCount) {
      status.textContent = 'No new_order orders loaded';
    } else if (activeItem) {
      status.textContent = `${newOrderQueueState.index + 1}/${orderCount}: ${activeItem.orderNumber || activeItem.barcode} · ${direction < 0 ? 'Backwards' : 'Forwards'}`;
    } else {
      status.textContent = `${orderCount} new_order order${orderCount === 1 ? '' : 's'} ready`;
    }
  }
  if (lastRacked) {
    lastRacked.textContent = `Last racked: ${formatLastRackedOrderText()}`;
  }

  if (startButton) {
    startButton.disabled = busy;
    startButton.textContent = newOrderQueueState.active ? 'Restart' : 'Start';
  }
  if (refreshButton) refreshButton.disabled = busy;
  if (endButton) endButton.disabled = busy;
  if (printButton) printButton.disabled = busy || !hasRenderedPickList || !currentOrderBarcode;
  [{ button: jump25Button, count: 25 }, { button: jump50Button, count: 50 }].forEach(({ button, count }) => {
    if (!button) return;
    const label = `Move ${direction < 0 ? 'back' : 'forward'} ${count} orders`;
    button.textContent = `${direction < 0 ? '−' : '+'}${count}`;
    button.title = label;
    button.setAttribute('aria-label', label);
    button.disabled = busy || !newOrderQueueState.active || !orderCount || (direction < 0 ? atStart : atEnd);
  });
  if (previousButton) previousButton.disabled = busy || !newOrderQueueState.active || !orderCount || atStart;
  if (nextButton) {
    nextButton.disabled = busy
      || !newOrderQueueState.active
      || !orderCount
      || atEnd;
  }

  if (list) {
    list.hidden = true;
    list.innerHTML = '';
  }
}

async function loadNewOrderQueue({ activate = false, startAtEnd = false } = {}) {
  if (!pickerModeEnabled) return;
  if (newOrderQueueState.loading || newOrderQueueState.printing || loading) return;
  const activeCode = getNewOrderQueueOrderCode(getActiveNewOrderQueueItem());
  const newestFirst = activate ? startAtEnd : newOrderQueueState.newestFirst;
  newOrderQueueState = {
    ...newOrderQueueState,
    loading: true,
    error: '',
  };
  renderNewOrderQueuePanel();

  try {
    const response = await fetch(`/api/pick-list/new-order-queue${newestFirst ? '?newestFirst=true' : ''}`);
    const data = await response.json();
    if (!response.ok || !data.success) {
      throw new Error(data.error || 'Failed to load new_order queue');
    }
    const orders = filterNewOrderQueueOrders(data.orders);
    const activeIndex = findNewOrderQueueOrderIndexByCode(orders, activeCode);
    newOrderQueueState = {
      ...newOrderQueueState,
      active: activate || newOrderQueueState.active,
      loading: false,
      orders,
      index: activate ? (startAtEnd ? orders.length - 1 : 0) : (activeIndex >= 0 ? activeIndex : newOrderQueueState.index),
      direction: activate ? (startAtEnd ? -1 : 1) : newOrderQueueState.direction,
      newestFirst,
      error: '',
    };
    if (newOrderQueueState.index >= newOrderQueueState.orders.length) {
      newOrderQueueState.index = newOrderQueueState.orders.length
        ? newOrderQueueState.orders.length - 1
        : -1;
    }
    if (newOrderQueueState.active && newOrderQueueState.index < 0 && newOrderQueueState.orders.length) {
      newOrderQueueState.index = 0;
    }
    renderNewOrderQueuePanel();
    if (activate && newOrderQueueState.orders.length) {
      await loadNewOrderQueueOrder(newOrderQueueState.index);
    } else {
      const capNote = data.hasMore ? ` Showing ${newestFirst ? 'newest' : 'oldest'} ${data.maxOrders || newOrderQueueState.orders.length}.` : '';
      setStatus(`Loaded ${newOrderQueueState.orders.length} new_order order${newOrderQueueState.orders.length === 1 ? '' : 's'}.${capNote}`, 'success');
    }
  } catch (err) {
    newOrderQueueState = {
      ...newOrderQueueState,
      loading: false,
      error: err.message || 'Failed to load queue',
    };
    renderNewOrderQueuePanel();
    setStatus(`Queue error: ${err.message}`, 'error');
  }
}

async function loadNewOrderQueueOrder(index) {
  const safeIndex = Math.max(0, Math.floor(Number(index) || 0));
  const order = newOrderQueueState.orders[safeIndex];
  if (!order) {
    setStatus('No queued order to load.', 'info');
    return;
  }
  newOrderQueueState = {
    ...newOrderQueueState,
    active: true,
    index: safeIndex,
    error: '',
  };
  renderNewOrderQueuePanel();
  const lookup = order.barcode || order.orderNumber;
  const input = document.getElementById('pickListBarcode');
  if (input) input.value = lookup;
  await fetchPickList(lookup, { skipActionReminder: true });
  renderNewOrderQueuePanel();
}

function showHypLabelsNotice({ barcode, orderNumber, hypLabels }) {
  if (!hypLabels || (hypLabels.printStatus !== 'failed' && !hypLabels.labelCount)) return Promise.resolve(true);
  const modal = document.getElementById('hypLabelsNotice');
  const message = document.getElementById('hypLabelsNoticeMessage');
  const title = document.getElementById('hypLabelsNoticeTitle');
  const retry = document.getElementById('hypLabelsNoticeRetry');
  const continueButton = document.getElementById('hypLabelsNoticeContinue');
  const previousFocus = document.activeElement;
  modal.classList.add('is-open');
  modal.setAttribute('aria-hidden', 'false');
  let result = hypLabels;
  let retrying = false;
  function render() {
    const failed = result.printStatus === 'failed';
    title.textContent = failed ? 'Packing label sent — DYMO needs attention' : 'Collect the HYP labels';
    message.textContent = failed
      ? `The packing label for ${orderNumber} was sent, but the HYP labels were not confirmed: ${result.error}. Retry only the DYMO labels below; the packing label will not be printed again.`
      : `${result.labelCount} HYP label${result.labelCount === 1 ? '' : 's'} for ${orderNumber} sent to DYMO, with order number, colour and SKU. Please collect them with the packing label.`;
    retry.hidden = !failed;
    continueButton.textContent = failed ? 'Leave order here' : 'Continue';
  }
  render();
  return new Promise((resolve) => {
    function finish() {
      if (retrying) return;
      modal.classList.remove('is-open');
      modal.setAttribute('aria-hidden', 'true');
      continueButton.onclick = null;
      retry.onclick = null;
      modal.removeEventListener('keydown', onKeydown);
      previousFocus?.focus();
      resolve(result.printStatus !== 'failed');
    }
    function onKeydown(event) {
      if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); finish(); }
      if (event.key === 'Tab') {
        const target = event.shiftKey ? (retry.hidden ? continueButton : retry) : continueButton;
        if (event.target === target) {
          event.preventDefault();
          (event.shiftKey ? continueButton : (retry.hidden ? continueButton : retry)).focus();
        }
      }
    }
    retry.onclick = async () => {
      if (retrying) return;
      retrying = true;
      retry.disabled = true;
      continueButton.disabled = true;
      message.textContent = `Retrying DYMO labels for ${orderNumber}…`;
      try {
        const response = await fetch('/api/pick-list/hyp-labels/print', {
          method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ barcode }),
        });
        const data = await response.json();
        if (!response.ok || !data.success) throw new Error(data.error || 'DYMO print failed');
        result = data.hypLabels;
      } catch (err) {
        result = { printStatus: 'failed', error: err.message };
      } finally {
        retrying = false;
        retry.disabled = false;
        continueButton.disabled = false;
        render();
        (result.printStatus === 'failed' ? retry : continueButton).focus();
      }
    };
    continueButton.onclick = finish;
    modal.addEventListener('keydown', onKeydown);
    continueButton.focus();
  });
}

async function printCurrentPackingSlip() {
  const barcode = String(currentOrderBarcode || currentOrderNumber || '').trim();
  if (!barcode) {
    setStatus('Load an order before printing a packing label.', 'error');
    return false;
  }
  if (newOrderQueueState.printing) return false;

  newOrderQueueState = {
    ...newOrderQueueState,
    printing: true,
    error: '',
  };
  renderNewOrderQueuePanel();
  setStatus(`Printing packing label for ${currentOrderNumber || barcode}...`, 'info');

  try {
    const response = await fetch('/api/pick-list/packing-slip/print', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ barcode }),
    });
    const data = await response.json();
    if (!response.ok || !data.success) {
      throw new Error(data.error || 'Failed to print packing label');
    }
    const orderNumber = data.orderNumber || currentOrderNumber || barcode;
    setStatus(`Packing label sent to PrintNode for ${orderNumber}.`, 'success');
    const labelsConfirmed = await showHypLabelsNotice({ barcode, orderNumber, hypLabels: data.hypLabels });
    if (!labelsConfirmed) setStatus('Packing label sent. HYP labels still need printing; use Print on the HYP-AR page to print them separately.', 'error');
    return labelsConfirmed;
  } catch (err) {
    newOrderQueueState = {
      ...newOrderQueueState,
      error: err.message || 'Failed to print packing label',
    };
    setStatus(`Packing label print failed: ${err.message}`, 'error');
    return false;
  } finally {
    newOrderQueueState = {
      ...newOrderQueueState,
      printing: false,
    };
    renderNewOrderQueuePanel();
  }
}

async function advanceNewOrderQueue() {
  await moveNewOrderQueueBy(1);
}

async function previousNewOrderQueue() {
  await moveNewOrderQueueBy(-1);
}

async function jumpNewOrderQueue(count) {
  const direction = newOrderQueueState.direction < 0 ? -1 : 1;
  await moveNewOrderQueueBy(direction * count);
}

async function moveNewOrderQueueBy(amount) {
  if (!newOrderQueueState.active || !newOrderQueueState.orders.length || loading || newOrderQueueState.loading || newOrderQueueState.printing) return;
  const direction = amount < 0 ? -1 : 1;
  const distance = Math.max(1, Math.floor(Math.abs(Number(amount) || 1)));
  const index = Math.max(0, Math.min(newOrderQueueState.orders.length - 1, newOrderQueueState.index + direction * distance));
  if (index === newOrderQueueState.index) {
    setStatus(`Already at the ${direction < 0 ? 'start' : 'end'} of the new order queue.`, 'info');
    renderNewOrderQueuePanel();
    return;
  }
  newOrderQueueState.direction = direction;
  await loadNewOrderQueueOrder(index);
}

async function completeCurrentNewOrderQueueOrder({ completeStatus = 'Packing label printed. New order queue complete.' } = {}) {
  if (!isCurrentNewOrderQueueOrder()) return;
  const previousOrders = Array.isArray(newOrderQueueState.orders)
    ? [...newOrderQueueState.orders]
    : [];
  const completedCode = normalizeVerifyCode(currentOrderBarcode || currentOrderNumber);
  const matchedCompletedIndex = findNewOrderQueueOrderIndexByCode(previousOrders, completedCode);
  const completedIndex = matchedCompletedIndex >= 0
    ? matchedCompletedIndex
    : Math.max(0, Math.floor(Number(newOrderQueueState.index) || 0));
  const direction = newOrderQueueState.direction;
  const remainingOrders = direction < 0
    ? previousOrders.slice(0, completedIndex).reverse()
    : previousOrders.slice(completedIndex + 1);
  const printed = await printCurrentPackingSlip();
  if (!printed) return;
  markNewOrderQueueOrderCompletedLocally(completedCode);
  await loadNewOrderQueue({ activate: false });

  let nextIndex = -1;
  for (const order of remainingOrders) {
    nextIndex = findNewOrderQueueOrderIndexByCode(newOrderQueueState.orders, getNewOrderQueueOrderCode(order));
    if (nextIndex >= 0) break;
  }
  if (nextIndex < 0) {
    const fallbackIndex = direction < 0
      ? Math.min(completedIndex - 1, newOrderQueueState.orders.length - 1)
      : completedIndex;
    if (fallbackIndex < newOrderQueueState.orders.length) nextIndex = fallbackIndex;
  }

  if (nextIndex >= 0) {
    await loadNewOrderQueueOrder(nextIndex);
    return;
  }
  newOrderQueueState = {
    ...newOrderQueueState,
    active: false,
    index: -1,
  };
  renderNewOrderQueuePanel();
  setStatus(completeStatus, 'success');
}

async function handleNewOrderQueueRackedOrder() {
  await completeCurrentNewOrderQueueOrder({
    completeStatus: 'Packing label printed. New order queue complete.',
  });
}

async function handleNewOrderQueueAwaitingPartsOrder() {
  await completeCurrentNewOrderQueueOrder({
    completeStatus: 'Awaiting parts saved, packing label printed. New order queue complete.',
  });
}

function normalizeTypeKey(type) {
  return String(type || '')
    .trim()
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, '');
}

function getLineTypeClass(type) {
  const key = normalizeTypeKey(type);
  if (key === 'DROPIN') return 'pick-list-card--drop-in';
  if (key === 'DESKITEM') return 'pick-list-card--desk-item';
  if (key === '3RDPARTY') return 'pick-list-card--third-party';
  if (!key || key === 'UNKNOWN') return 'pick-list-card--no-type';
  return '';
}

function formatActionLabel(tag) {
  switch (tag) {
    case 'racked_up':
      return 'Racked';
    case 'awaiting_parts':
      return 'Awaiting Parts';
    case 'waiting_qc':
      return 'Waiting QC';
    case 'wholesale_adapter_built':
      return 'Builder Adapter';
    case 'qc_passed':
      return 'QC Passed';
    case 'qc_fail':
      return 'QC Fail';
    case 'packaged':
      return 'Packaged';
    case 'on_hold':
      return 'On Hold';
    default:
      return tag;
  }
}

function normalizeOrderTagsForDisplay(tags) {
  const rawTags = Array.isArray(tags)
    ? tags
    : String(tags || '').split(',');

  return rawTags
    .map((tag) => String(tag || '').trim())
    .filter(Boolean);
}

function formatOrderTagLabel(tag) {
  const raw = String(tag || '').trim();
  if (!raw) return '';

  const actionLabel = formatActionLabel(raw);
  return actionLabel === raw ? formatWorkflowStatusLabel(raw) : actionLabel;
}

function applyOrderHeaderData(data, { fallbackTag = '' } = {}) {
  document.dispatchEvent(new Event('order-summary:refresh'));
  currentOrderTags = normalizeOrderTagsForDisplay(
    Array.isArray(data?.orderTags) ? data.orderTags : data?.tags
  );
  if (!currentOrderTags.length && fallbackTag) {
    currentOrderTags = [fallbackTag];
  }

  currentOrderStatus = String(data?.orderStatus || data?.workflowStatus || '').trim();
  currentOrderFinancialStatus = String(data?.orderFinancialStatus || currentOrderFinancialStatus || '').trim();
  currentOrderStageKey = String(data?.currentStage?.key || '').trim();
  currentOrderStageLabel = String(data?.currentStage?.label || '').trim();
  if (Object.prototype.hasOwnProperty.call(data || {}, 'orderHumanNote')) {
    currentOrderHumanNote = String(data.orderHumanNote || '').trim();
  }
  if (Object.prototype.hasOwnProperty.call(data || {}, 'qcBuilderStaff')) {
    currentQcBuilderStaff = String(data.qcBuilderStaff || '').trim();
  }
  if (Object.prototype.hasOwnProperty.call(data || {}, 'qcFailReasons')) {
    currentQcFailReasons = normalizeQcFailReasons(data.qcFailReasons);
  }
  renderOrderHeaderMeta();
}

function normalizeQcFailReasons(items) {
  if (!Array.isArray(items)) return [];

  return items
    .map((item, sourceIndex) => ({
      id: Number(item?.id || 0),
      sku: normalizeDisplaySku(item?.sku),
      reason: String(item?.reason || '').trim(),
      reportedBy: String(item?.reportedBy || '').trim(),
      builtBy: String(item?.builtBy || '').trim(),
      createdAt: String(item?.createdAt || '').trim(),
      sourceIndex: Number.isFinite(Number(item?.sourceIndex)) ? Number(item.sourceIndex) : sourceIndex,
    }))
    .filter((item) => item.sku || item.reason);
}

function formatQcFailTimestamp(value) {
  if (!value) return '';

  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return String(value || '').trim();

  return date.toLocaleString([], {
    day: '2-digit',
    month: 'short',
    hour: '2-digit',
    minute: '2-digit',
  });
}

function buildQcFailReasonsNoteText(reasons = currentQcFailReasons) {
  const items = normalizeQcFailReasons(reasons);
  if (!items.length) return '';

  const lines = ['Previous QC fail reasons'];
  items.forEach((item) => {
    const pickTypeLabel = getVerifyPickTypeLabel(findQcRowForSku(item.sku));
    const skuLabel = item.sku ? formatSkuWithPickTypeText(item.sku, pickTypeLabel) : '';
    const head = [skuLabel, item.reason].filter(Boolean).join(': ');
    const meta = [
      item.reportedBy ? `Reported by ${item.reportedBy}` : '',
      item.builtBy ? `Built by ${item.builtBy}` : '',
      formatQcFailTimestamp(item.createdAt),
    ].filter(Boolean).join(' / ');

    if (head) lines.push(head);
    if (meta) lines.push(meta);
  });

  return lines.join('\n');
}

function addQcFailMatchKeys(keys, value) {
  const raw = normalizeDisplaySku(value);
  if (!raw) return;

  const values = new Set([raw]);
  const withoutLabel = raw.replace(/^(?:SKU|ITEM|BUNDLE)\s*[:#-]\s*/, '').trim();
  if (withoutLabel && withoutLabel !== raw) {
    values.add(withoutLabel);
  }

  values.forEach((candidate) => {
    const normalized = normalizeDisplaySku(candidate);
    const words = normalized.replace(/[^A-Z0-9]+/g, ' ').replace(/\s+/g, ' ').trim();
    const compact = words.replace(/\s+/g, '');

    [normalized, words, compact].forEach((key) => {
      if (!key || key === 'SKU' || key === 'ITEM' || key === 'BUNDLE') return;
      keys.add(key);
    });
  });
}

function getQcFailReasonMatchKeys(value) {
  const keys = new Set();
  addQcFailMatchKeys(keys, value);
  return keys;
}

function getVerifyRowQcFailMatchKeys(row) {
  const keys = new Set();
  if (!row) return keys;

  if (row.sku && row.sku !== '(No SKU)' && row.sku !== 'Bundle') {
    addQcFailMatchKeys(keys, row.sku);
  }
  addQcFailMatchKeys(keys, getQcFailSkuForRow(row));
  addQcFailMatchKeys(keys, row.productName);
  addQcFailMatchKeys(keys, row.bundleGroupTitle);
  if (row.bundleGroupTitle) {
    addQcFailMatchKeys(keys, `BUNDLE: ${row.bundleGroupTitle}`);
  }

  (Array.isArray(row.bundleParts) ? row.bundleParts : []).forEach((part) => {
    addQcFailMatchKeys(keys, part?.sku);
    addQcFailMatchKeys(keys, part?.productName);
  });

  (Array.isArray(row.pickRows) ? row.pickRows : []).forEach((pickRow) => {
    addQcFailMatchKeys(keys, pickRow?.sku);
  });

  return keys;
}

function getQcFailReasonsForVerifyRow(row, reasons = currentQcFailReasons) {
  const rowKeys = getVerifyRowQcFailMatchKeys(row);
  if (!rowKeys.size) return [];

  return normalizeQcFailReasons(reasons).filter((reason) => {
    const reasonKeys = getQcFailReasonMatchKeys(reason.sku);
    return Array.from(reasonKeys).some((key) => rowKeys.has(key));
  });
}

function getQcFailReasonSortIndex(reason) {
  const index = Number(reason?.sourceIndex);
  return Number.isFinite(index) ? index : Number.MAX_SAFE_INTEGER;
}

function annotateBuilderQcFailReasons(row) {
  if (!row) return;

  const reasons = wholesaleModeEnabled
    ? getQcFailReasonsForVerifyRow(row)
    : [];
  row.qcFailReasons = reasons;
  row.qcFailSortIndex = reasons.length
    ? Math.min(...reasons.map(getQcFailReasonSortIndex))
    : Number.MAX_SAFE_INTEGER;
}

function getVerifyRowQcFailReasons(row) {
  return Array.isArray(row?.qcFailReasons) ? row.qcFailReasons : [];
}

function hasVerifyRowQcFailReasons(row) {
  return getVerifyRowQcFailReasons(row).length > 0;
}

function updateOrderNoteBanner(element, text, key) {
  if (!element) return;

  const noteText = String(text || '').trim();
  const noteKey = noteText ? key : '';
  const previousNoteKey = element.dataset.noteKey || '';
  element.hidden = !noteText;
  element.textContent = noteText;
  element.dataset.noteKey = noteKey;

  if (noteText && noteKey !== previousNoteKey) {
    element.classList.remove('is-flashing');
    void element.offsetWidth;
    element.classList.add('is-flashing');
  } else if (!noteText) {
    element.classList.remove('is-flashing');
  }
}

function renderOrderHeaderMeta() {
  const orderMeta = document.getElementById('pickListOrderMeta');
  const orderStatus = document.getElementById('pickListOrderStatus');
  const orderNote = document.getElementById('pickListOrderNote');
  const qcFailNote = document.getElementById('pickListQcFailReasons');
  if (!orderMeta || !orderStatus) return;

  if (!currentOrderNumber && !currentOrderBarcode) {
    orderMeta.textContent = 'No order loaded';
    orderStatus.textContent = 'Awaiting scan';
    updateOrderNoteBanner(orderNote, '', '');
    updateOrderNoteBanner(qcFailNote, '', '');
    return;
  }

  const orderLabel = currentOrderNumber || currentOrderBarcode;
  const barcodeLabel = currentOrderBarcode && currentOrderBarcode !== orderLabel
    ? ` (${currentOrderBarcode})`
    : '';
  const primaryTag = currentOrderTags[0] || '';
  const tagLabel = formatOrderTagLabel(primaryTag);
  const statusLabel = currentOrderStageLabel || formatWorkflowStatusLabel(currentOrderStatus);
  const statusParts = [
    tagLabel ? `Tag: ${tagLabel}` : '',
    statusLabel ? `Status: ${statusLabel}` : '',
  ].filter(Boolean);

  orderMeta.replaceChildren();
  const orderMetaText = `${orderLabel}${barcodeLabel}`;
  if (currentOrderAdminUrl) {
    const orderLink = document.createElement('a');
    orderLink.className = 'pick-list-order-meta__link';
    orderLink.href = currentOrderAdminUrl;
    orderLink.target = '_blank';
    orderLink.rel = 'noopener noreferrer';
    orderLink.title = `Open ${orderLabel} in Shopify`;
    orderLink.textContent = orderMetaText;
    orderMeta.appendChild(orderLink);
  } else {
    orderMeta.textContent = orderMetaText;
  }
  orderStatus.textContent = statusParts.length ? statusParts.join(' / ') : 'No tag or status';
  const noteText = String(currentOrderHumanNote || '').trim();
  updateOrderNoteBanner(
    orderNote,
    noteText,
    noteText ? `${currentOrderNumber || currentOrderBarcode}|order-note|${noteText}` : ''
  );

  const qcFailText = qcModeEnabled ? buildQcFailReasonsNoteText(currentQcFailReasons) : '';
  updateOrderNoteBanner(
    qcFailNote,
    qcFailText,
    qcFailText ? `${currentOrderNumber || currentOrderBarcode}|qc-fails|${qcFailText}` : ''
  );
}

function isCurrentOrderLookup(value) {
  const normalizedValue = normalizeDisplaySku(value);
  if (!normalizedValue) return false;

  return [currentOrderBarcode, currentOrderNumber]
    .map((item) => normalizeDisplaySku(item))
    .filter(Boolean)
    .includes(normalizedValue);
}

function hasActionForCurrentOrder() {
  const orderId = normalizeDisplaySku(currentOrderBarcode);
  return Boolean(
    orderId &&
    lastActionTag &&
    normalizeDisplaySku(lastActionBarcode) === orderId
  );
}

function hasPickerPickProgress() {
  if (!pickerModeEnabled) return false;
  return Array.from(currentPickedRowCounts.values()).some((count) => Number(count) > 0);
}

function hasVerifyPickProgress() {
  if (!verifyModeEnabled) return false;
  return verifyItems.some((row) => Number(row?.scannedQty) > 0);
}

function hasQcProgress() {
  if (!qcModeEnabled) return false;
  return verifyItems.some((row) => (
    Number(row?.passedQty) > 0 || Number(row?.failedQty) > 0
  ));
}

function shouldShowOrderActionReminder({ nextLookup = '' } = {}) {
  if (!hasRenderedPickList || !currentOrderBarcode || isCurrentOrderWorkflowBlocked()) {
    return false;
  }
  if (!pickerModeEnabled && !verifyModeEnabled && !qcModeEnabled) {
    return false;
  }
  if (nextLookup && isCurrentOrderLookup(nextLookup)) {
    return false;
  }
  if (hasActionForCurrentOrder()) {
    return false;
  }

  return hasPickerPickProgress() || hasVerifyPickProgress() || hasQcProgress();
}

function getOrderActionReminderSummary() {
  if (pickerModeEnabled) {
    const pickedRows = Array.from(currentPickedRowCounts.values())
      .filter((count) => Number(count) > 0);
    const pickedCount = pickedRows.reduce((sum, count) => sum + Number(count), 0);
    const rowLabel = pickedRows.length === 1 ? 'row' : 'rows';
    const tapLabel = pickedCount === 1 ? 'tap' : 'taps';
    return `${pickedRows.length} picked ${rowLabel}, ${pickedCount} ${tapLabel} recorded`;
  }

  if (verifyModeEnabled) {
    const totals = getVerifyTotals();
    return `${totals.scanned}/${totals.required} verified`;
  }

  if (qcModeEnabled) {
    const totals = getQcTotals();
    return `${totals.passed} passed, ${totals.failed} failed, ${totals.checked}/${totals.required} checked`;
  }

  return 'pick progress recorded';
}

function isActionRelevantForCurrentMode(button) {
  if (!button) return false;

  const tag = button.dataset.orderAction || '';
  if (!tag) return false;

  if (qcModeEnabled) {
    return button.dataset.qcVisible === 'true';
  }

  if (wholesaleModeEnabled || verifyModeEnabled) {
    return button.dataset.verifyVisible === 'true';
  }

  if (pickerModeEnabled) {
    return button.dataset.pickerVisible === 'true';
  }

  return false;
}

function getOrderActionReminderOptions() {
  return actionButtons
    .filter(isActionRelevantForCurrentMode)
    .map((button) => {
      const tag = button.dataset.orderAction || '';
      const disabled = tag === 'packaged' && isPackagedActionLocked();
      return {
        tag,
        label: formatActionLabel(tag),
        className: button.className,
        disabled,
        title: disabled ? 'Complete Verify Order before marking this order as Packaged.' : '',
      };
    });
}

function closeOrderActionReminderDialog({ clearPending = true } = {}) {
  const modal = document.getElementById('orderActionReminderModal');
  const actions = document.getElementById('orderActionReminderActions');

  if (modal) modal.classList.remove('is-open');
  if (actions) actions.innerHTML = '';
  if (clearPending) {
    pendingActionReminderTarget = null;
  }
}

function continueActionReminderTarget(target = pendingActionReminderTarget) {
  if (!target) return;

  pendingActionReminderTarget = null;
  if (target.lookup) {
    fetchPickList(target.lookup, { skipActionReminder: true });
    return;
  }

  if (target.href) {
    suppressNextActionReminderUnload = true;
    window.location.href = target.href;
  }
}

async function runOrderActionFromReminder(tag) {
  const pendingTarget = pendingActionReminderTarget;
  closeOrderActionReminderDialog({ clearPending: false });

  const result = await runOrderAction(tag);
  if (result === true && pendingTarget && hasActionForCurrentOrder()) {
    continueActionReminderTarget(pendingTarget);
    return;
  }

  if (result === 'dialog') {
    pendingActionReminderTarget = pendingTarget;
    return;
  }

  pendingActionReminderTarget = null;
}

function openOrderActionReminderDialog(target = {}) {
  const modal = document.getElementById('orderActionReminderModal');
  const message = document.getElementById('orderActionReminderMessage');
  const actions = document.getElementById('orderActionReminderActions');
  if (!modal || !message || !actions) return false;

  pendingActionReminderTarget = {
    lookup: String(target.lookup || '').trim(),
    href: String(target.href || '').trim(),
  };

  const orderLabel = currentOrderNumber || currentOrderBarcode;
  message.textContent = `${orderLabel} has ${getOrderActionReminderSummary()}, but no order action has been applied. Choose an action before continuing.`;
  actions.innerHTML = '';

  getOrderActionReminderOptions().forEach((option) => {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = `${option.className} pick-action-reminder__action`;
    button.textContent = option.label;
    button.disabled = option.disabled;
    if (option.title) {
      button.title = option.title;
    }
    button.addEventListener('click', () => {
      runOrderActionFromReminder(option.tag);
    });
    actions.appendChild(button);
  });

  modal.classList.add('is-open');
  return true;
}

function isOrderActionReminderDialogOpen() {
  const modal = document.getElementById('orderActionReminderModal');
  return Boolean(modal?.classList.contains('is-open'));
}

function isOrderLookupCode(value) {
  const normalized = normalizeVerifyCode(value);
  return normalized.startsWith('AT') || normalized.startsWith('#');
}

function handleOrderActionReminderScan(scannedCode) {
  const normalized = String(scannedCode || '').trim().toUpperCase();
  if (!normalized || !isOrderLookupCode(normalized)) {
    return false;
  }

  closeOrderActionReminderDialog({ clearPending: false });
  pendingActionReminderTarget = null;
  fetchPickList(normalized, { skipActionReminder: true });
  return true;
}

function makeBagLabelRow(text = '', quantity = 1) {
  const id = window.crypto?.randomUUID
    ? window.crypto.randomUUID()
    : `bag-label-${Date.now()}-${Math.random().toString(16).slice(2)}`;
  return {
    id,
    text: cleanBagLabelText(text),
    quantity: Math.max(1, Math.floor(Number(quantity) || 1)),
  };
}

function cleanBagLabelText(value) {
  return String(value || '')
    .replace(/\s*[\([{][^\])}]*[\])}]\s*/g, ' ')
    .replace(/(?:[-\u2013\u2014]\s*)?2026\s+edition(?:\s*[-\u2013\u2014])?/gi, ' ')
    .replace(/\bspare\b/gi, ' ')
    .replace(/\bx\s*[- ]?\s*t1p\b/gi, ' ')
    .replace(/\btokyo\s*[- ]?\s*marui\b/gi, 'TM')
    .replace(/\bair\s*[- ]?\s*tac\b/gi, ' ')
    .replace(/\bplug\s*(?:and|&|\+)?\s*play\b/gi, ' ')
    .replace(/\binjection\s*[- ]?\s*mou?lded\b/gi, ' ')
    .replace(/(?:^\s*-\s*)|(?:\s*-\s*$)/g, '')
    .replace(/\s{2,}/g, ' ')
    .trim();
}

function isDefaultBagLabelVariant(value) {
  const normalized = String(value || '').trim().toLowerCase();
  return !normalized || normalized === 'default' || normalized === 'default title';
}

function getFirstBagLabelVariant(value) {
  const raw = String(value || '').trim();
  if (isDefaultBagLabelVariant(raw)) return '';

  const parts = raw
    .split(/\s*(?:\/|\|)\s*|\s+[-\u2013\u2014]\s+/)
    .map((part) => cleanBagLabelText(part))
    .filter((part) => part && !isDefaultBagLabelVariant(part));

  return parts[0] || '';
}

function bagLabelTextContainsVariant(text, variant) {
  const normalizedText = cleanBagLabelText(text).toUpperCase();
  const normalizedVariant = cleanBagLabelText(variant).toUpperCase();
  if (!normalizedText || !normalizedVariant) return false;
  if (normalizedText === normalizedVariant) return true;

  const paddedText = ` ${normalizedText} `;
  return paddedText.includes(` ${normalizedVariant} `)
    || normalizedText.endsWith(`- ${normalizedVariant}`);
}

function addVariantToBagLabelText(text, variantTitle) {
  const baseText = cleanBagLabelText(text);
  const variant = getFirstBagLabelVariant(variantTitle);
  if (!baseText) return variant;
  if (!variant || bagLabelTextContainsVariant(baseText, variant)) return baseText;
  return cleanBagLabelText(`${baseText} - ${variant}`);
}

function getBagLabelTextForOrderItem(item) {
  return addVariantToBagLabelText(item?.title || item?.sku || '', item?.variantTitle);
}

function getBagLabelTextForBundleItem(item) {
  return addVariantToBagLabelText(
    item?.bundleGroup?.title || item?.title || item?.sku || '',
    item?.variantTitle
  );
}

function buildSuggestedBagLabels(orderItems = lastOrderItems) {
  const rows = [];
  const bundleRows = new Map();
  const productRows = new Map();

  (orderItems || []).forEach((item) => {
    const quantity = Math.max(1, Math.floor(Number(item?.quantity) || 1));
    const bundleGroupId = String(item?.bundleGroup?.id || '').trim();

    if (bundleGroupId) {
      const bundleText = getBagLabelTextForBundleItem(item);
      if (!bundleText) return;
      const bundleQuantity = Math.max(1, Math.floor(Number(item?.bundleGroup?.quantity) || quantity));
      if (!bundleRows.has(bundleGroupId)) {
        const row = makeBagLabelRow(bundleText, bundleQuantity);
        bundleRows.set(bundleGroupId, row);
        rows.push(row);
      } else {
        const row = bundleRows.get(bundleGroupId);
        row.quantity = Math.max(row.quantity, bundleQuantity);
      }
      return;
    }

    const text = getBagLabelTextForOrderItem(item);
    if (!text) return;
    const key = text.toUpperCase();
    if (productRows.has(key)) {
      productRows.get(key).quantity += quantity;
      return;
    }
    const row = makeBagLabelRow(text, quantity);
    productRows.set(key, row);
    rows.push(row);
  });

  return rows;
}

function closeBagLabelsDialog() {
  const modal = document.getElementById('bagLabelsModal');
  if (modal) modal.classList.remove('is-open');
}

function syncBagLabelsDialogDisabledState() {
  const modal = document.getElementById('bagLabelsModal');
  if (!modal?.classList.contains('is-open')) return;

  const validRows = bagLabelRows.filter((row) => String(row.text || '').trim() && Number(row.quantity) > 0);
  modal.querySelectorAll('input, button').forEach((control) => {
    if (control.id === 'bagLabelsCancelBtn') {
      control.disabled = false;
      return;
    }
    control.disabled = loading;
  });

  const printButton = document.getElementById('bagLabelsPrintBtn');
  if (printButton) {
    printButton.disabled = loading || validRows.length === 0;
    printButton.textContent = bagLabelActionLoading === 'print' ? 'Printing...' : 'Print Labels';
  }

  const previewButton = document.getElementById('bagLabelsPreviewBtn');
  if (previewButton) {
    previewButton.disabled = loading || validRows.length === 0;
    previewButton.textContent = bagLabelActionLoading === 'preview' ? 'Preparing...' : 'Preview PDF';
  }
}

function getBagLabelsForSubmission() {
  return bagLabelRows
    .map((row) => ({
      text: cleanBagLabelText(row.text),
      quantity: Math.max(1, Math.floor(Number(row.quantity) || 1)),
    }))
    .filter((row) => row.text && row.quantity > 0);
}

function renderBagLabelsDialog() {
  const list = document.getElementById('bagLabelsList');
  if (!list) return;
  list.innerHTML = '';

  if (!bagLabelRows.length) {
    const empty = document.createElement('p');
    empty.className = 'pick-bag-labels-empty';
    empty.textContent = 'No labels selected. Add a label before printing.';
    list.appendChild(empty);
    syncBagLabelsDialogDisabledState();
    return;
  }

  bagLabelRows.forEach((row, index) => {
    const item = document.createElement('div');
    item.className = 'pick-bag-label-row';

    const textLabel = document.createElement('label');
    textLabel.textContent = 'Label text';
    const textInput = document.createElement('input');
    textInput.type = 'text';
    textInput.value = row.text;
    textInput.addEventListener('input', () => {
      row.text = textInput.value;
      syncBagLabelsDialogDisabledState();
    });
    textLabel.appendChild(textInput);

    const qtyLabel = document.createElement('label');
    qtyLabel.textContent = 'Qty';
    const qtyInput = document.createElement('input');
    qtyInput.type = 'number';
    qtyInput.min = '1';
    qtyInput.max = '200';
    qtyInput.step = '1';
    qtyInput.inputMode = 'numeric';
    qtyInput.value = String(row.quantity || 1);
    qtyInput.addEventListener('input', () => {
      row.quantity = Math.max(1, Math.floor(Number(qtyInput.value) || 1));
      syncBagLabelsDialogDisabledState();
    });
    qtyLabel.appendChild(qtyInput);

    const remove = document.createElement('button');
    remove.type = 'button';
    remove.className = 'pick-bag-label-row__remove';
    remove.textContent = 'Remove';
    remove.addEventListener('click', () => {
      bagLabelRows.splice(index, 1);
      renderBagLabelsDialog();
    });

    item.appendChild(textLabel);
    item.appendChild(qtyLabel);
    item.appendChild(remove);
    list.appendChild(item);
  });

  syncBagLabelsDialogDisabledState();
}

function openBagLabelsDialog() {
  if (!hasRenderedPickList || !lastOrderItems.length) {
    setStatus('Load an order before printing bag labels.', 'error');
    return;
  }

  bagLabelRows = buildSuggestedBagLabels(lastOrderItems);
  const modal = document.getElementById('bagLabelsModal');
  if (!modal) return;
  renderBagLabelsDialog();
  modal.classList.add('is-open');
}

function addBagLabelRow() {
  bagLabelRows.push(makeBagLabelRow('', 1));
  renderBagLabelsDialog();
  const inputs = document.querySelectorAll('#bagLabelsList .pick-bag-label-row input[type="text"]');
  const lastInput = inputs[inputs.length - 1];
  if (lastInput) lastInput.focus();
}

async function submitBagLabels() {
  const labels = getBagLabelsForSubmission();

  if (!labels.length) {
    setStatus('Add at least one bag label before printing.', 'error');
    return;
  }

  bagLabelActionLoading = 'print';
  setLoading(true);
  syncBagLabelsDialogDisabledState();
  try {
    const data = await fetchShippingJson('/api/pick-list/bag-labels/print', {
      method: 'POST',
      body: JSON.stringify({
        barcode: currentOrderBarcode,
        orderNumber: currentOrderNumber,
        labels,
      }),
    });
    closeBagLabelsDialog();
    const count = Number(data.labelCount) || labels.reduce((sum, row) => sum + row.quantity, 0);
    setStatus(`Sent ${count} bag label${count === 1 ? '' : 's'} to PrintNode.`, 'success');
  } catch (err) {
    setStatus(`Bag label print failed: ${err.message || 'PrintNode error'}`, 'error');
  } finally {
    bagLabelActionLoading = '';
    setLoading(false);
    syncBagLabelsDialogDisabledState();
  }
}

async function previewBagLabelsPdf() {
  const labels = getBagLabelsForSubmission();

  if (!labels.length) {
    setStatus('Add at least one bag label before previewing.', 'error');
    return;
  }

  const previewWindow = window.open('', '_blank');
  bagLabelActionLoading = 'preview';
  setLoading(true);
  syncBagLabelsDialogDisabledState();

  try {
    const response = await fetch('/api/pick-list/bag-labels/pdf', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        barcode: currentOrderBarcode,
        orderNumber: currentOrderNumber,
        labels,
      }),
    });

    if (!response.ok) {
      const data = await response.json().catch(() => ({}));
      throw new Error(data.error || 'Failed to build bag label PDF');
    }

    const blob = await response.blob();
    const url = URL.createObjectURL(blob);
    if (previewWindow) {
      previewWindow.location.href = url;
    } else {
      window.open(url, '_blank');
    }
    setStatus('Bag label PDF preview ready.', 'success');
  } catch (err) {
    if (previewWindow) previewWindow.close();
    setStatus(`Bag label preview failed: ${err.message || 'PDF error'}`, 'error');
  } finally {
    bagLabelActionLoading = '';
    setLoading(false);
    syncBagLabelsDialogDisabledState();
  }
}

function isAnyDialogOpen() {
  const awaitingPartsModal = document.getElementById('awaitingPartsModal');
  const printQueueResultModal = document.getElementById('awaitingPrintQueueResultModal');
  const qcFailModal = document.getElementById('qcFailModal');
  const onHoldModal = document.getElementById('onHoldModal');
  const verifyShippingModal = document.getElementById('verifyShippingModal');
  const bagLabelsModal = document.getElementById('bagLabelsModal');
  const hpaTankRegRemovalModal = document.getElementById('hpaTankRegRemovalModal');
  const productImageModal = document.getElementById('productImageModal');

  return Boolean(
    awaitingPartsModal?.classList.contains('is-open') ||
    printQueueResultModal?.classList.contains('is-open') ||
    qcFailModal?.classList.contains('is-open') ||
    onHoldModal?.classList.contains('is-open') ||
    verifyShippingModal?.classList.contains('is-open') ||
    bagLabelsModal?.classList.contains('is-open') ||
    hpaTankRegRemovalModal?.classList.contains('is-open') ||
    productImageModal?.classList.contains('is-open') ||
    isOrderActionReminderDialogOpen()
  );
}

async function saveAwaitingPartsSelection({ orderId, items, closeDialog = false } = {}) {
  const normalizedOrderId = String(orderId || currentOrderBarcode || '').trim().toUpperCase();
  let normalizedItems = (Array.isArray(items) ? items : [])
    .map((item) => ({
      sku: normalizeDisplaySku(item?.sku || item?.partSku),
      quantity: Math.max(1, Number(item?.quantity) || 1),
    }))
    .filter((item) => item.sku);

  if (!normalizedOrderId) {
    setStatus('Error: Missing order id for awaiting parts.', 'error');
    return false;
  }

  if (loading) return false;

  setLoading(true);
  try {
    const newRequests = normalizedItems.filter((item) => !currentAwaitingPartsSkuMap.has(item.sku));
    if (newRequests.length && window.SecondaryLocations) {
      const checked = await window.SecondaryLocations.checkRequests(newRequests, { orderNumber: currentOrderNumber || normalizedOrderId });
      if (checked.cancelled) return false;
      const found = new Set(checked.found);
      normalizedItems = normalizedItems.filter((item) => !found.has(item.sku));
      if (found.size && !normalizedItems.length && !currentAwaitingPartsSkuMap.size) {
        if (closeDialog) closeAwaitingPartsDialog();
        setStatus('Parts found in the secondary location. Continue picking the order.', 'success');
        return true;
      }
    }
    const response = await fetch('/api/awaiting-parts', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ orderId: normalizedOrderId, items: normalizedItems }),
    });

    const data = await response.json();
    if (!response.ok || !data.success) {
      throw new Error(data.error || 'Failed to save awaiting parts');
    }

    setCurrentAwaitingPartsItems(Array.isArray(data.awaitingPartsSelection) ? data.awaitingPartsSelection : normalizedItems);
    if (normalizedItems.length > 0) {
      lastActionTag = 'awaiting_parts';
      lastActionBarcode = normalizedOrderId;
    }
    applyOrderHeaderData(data, {
      fallbackTag: normalizedItems.length > 0 ? 'awaiting_parts' : '',
    });
    if (hasRenderedPickList) {
      renderCurrentOrderSection();
    }

    const savedOrderNumber = data.orderNumber || currentOrderNumber || normalizedOrderId;
    const baseStatus = normalizedItems.length > 0
      ? `Awaiting parts updated for ${savedOrderNumber}.`
      : `Awaiting parts cleared for ${savedOrderNumber}.`;
    const printQueueStatus = normalizedItems.length > 0
      ? formatAwaitingPrintQueueMessage(data.printQueueUpdate)
      : '';
    const shouldAdvanceNewOrderQueue = normalizedItems.length > 0 && isCurrentNewOrderQueueOrder();
    setStatus(
      [appendOrderNoteWarning(baseStatus, data), printQueueStatus].filter(Boolean).join(' '),
      data.printQueueUpdate?.error ? 'error' : 'success'
    );

    if (closeDialog) {
      closeAwaitingPartsDialog();
    }

    if (printQueueStatus) {
      openAwaitingPrintQueueResultPopup(printQueueStatus, {
        isError: Boolean(data.printQueueUpdate?.error),
        onClose: shouldAdvanceNewOrderQueue ? handleNewOrderQueueAwaitingPartsOrder : null,
      });
    } else if (shouldAdvanceNewOrderQueue) {
      window.setTimeout(() => {
        handleNewOrderQueueAwaitingPartsOrder();
      }, 0);
    }

    return true;
  } catch (err) {
    setStatus(`Error: ${err.message}`, 'error');
    return false;
  } finally {
    setLoading(false);
  }
}

async function toggleAwaitingPart(sku) {
  const normalizedSku = normalizeDisplaySku(sku);
  if (!normalizedSku || !hasRenderedPickList || isCurrentOrderWorkflowBlocked()) {
    return false;
  }

  const nextSelectionMap = new Map(currentAwaitingPartsSkuMap);
  if (nextSelectionMap.has(normalizedSku)) {
    nextSelectionMap.delete(normalizedSku);
  } else {
    nextSelectionMap.set(
      normalizedSku,
      Math.max(1, getAwaitingPartsTargetQty(normalizedSku) || getAwaitingPartsQty(normalizedSku) || 1)
    );
  }

  const nextItems = Array.from(nextSelectionMap.entries())
    .map(([nextSku, quantity]) => ({ sku: nextSku, quantity }))
    .sort((left, right) => left.sku.localeCompare(right.sku));

  return saveAwaitingPartsSelection({
    orderId: currentOrderBarcode,
    items: nextItems,
  });
}

function createAwaitingToggleButton(sku) {
  const normalizedSku = normalizeDisplaySku(sku);
  const isAwaiting = isAwaitingPartsSku(normalizedSku);
  const button = document.createElement('button');
  button.type = 'button';
  button.className = `pick-list-awaiting-toggle${isAwaiting ? ' is-active' : ''}`;
  button.textContent = isAwaiting ? 'Clear' : 'Await';
  button.title = isAwaiting
    ? `Mark ${normalizedSku} as no longer awaiting parts`
    : `Mark ${normalizedSku} as awaiting parts`;
  button.disabled = loading || isCurrentOrderWorkflowBlocked();
  button.addEventListener('click', async (event) => {
    event.preventDefault();
    event.stopPropagation();
    await toggleAwaitingPart(normalizedSku);
  });
  return button;
}

async function addGettingLowToPrintQueue(row) {
  const normalizedSku = normalizeDisplaySku(row?.sku);
  if (!normalizedSku || loading || isCurrentOrderWorkflowBlocked()) return false;

  const queueKey = getPrintQueueKeyForPickListType(row?.typeRaw || row?.type);
  const queueLabel = getPrintQueueLabelForKey(queueKey);
  const quantity = promptGettingLowQuantity(row);
  if (quantity === null) return false;

  setLoading(true);
  setStatus(`Adding ${normalizedSku} x${quantity} to ${queueLabel}...`, 'info');

  try {
    const queueQuery = queueKey ? `?queue=${encodeURIComponent(queueKey)}` : '';
    const response = await fetch(`/api/print-queue/catalog${queueQuery}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ sku: normalizedSku, quantity, queueKey }),
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok || !data.success) {
      throw new Error(data.error || 'Failed to add to print queue');
    }

    const addedPartCount = Number(data.createdPartCount || data.createdCount || 0);
    const message = `Added ${normalizedSku} x${quantity} to ${queueLabel} Needs Printed${addedPartCount > 1 ? ` (${addedPartCount} build parts)` : ''}.`;
    setStatus(message, 'success');
    openAwaitingPrintQueueResultPopup(`${queueLabel}: ${message}`, { isError: false });
    return true;
  } catch (err) {
    setStatus(`Error: ${err.message}`, 'error');
    return false;
  } finally {
    setLoading(false);
  }
}

function createGettingLowButton(row) {
  const normalizedSku = normalizeDisplaySku(row?.sku);
  const queueLabel = getPrintQueueLabelForKey(getPrintQueueKeyForPickListType(row?.typeRaw || row?.type));
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'pick-list-getting-low-btn';
  button.textContent = 'Getting low';
  button.title = `Add ${normalizedSku} to ${queueLabel} without changing the order tag`;
  button.disabled = loading || isCurrentOrderWorkflowBlocked();
  button.addEventListener('click', async (event) => {
    event.preventDefault();
    event.stopPropagation();
    await addGettingLowToPrintQueue(row);
  });
  return button;
}

function isReworkPickRow(row) {
  return /^yes$/i.test(String(row?.rework || '').trim());
}

function parsePickLocation(value) {
  const raw = String(value || '').trim();
  if (!raw) {
    return {
      raw: '',
      bay: '',
      tray: '',
      trayAlpha: '',
      trayNumber: '',
    };
  }

  const [bayPart, ...trayParts] = raw.split('-').map((part) => part.trim());
  const tray = trayParts.filter(Boolean).join('-');
  const [trayAlpha = '', trayNumber = ''] = tray.split('-');

  return {
    raw,
    bay: bayPart || raw,
    tray,
    trayAlpha,
    trayNumber,
  };
}

function comparePickLocation(left, right) {
  const leftLocation = parsePickLocation(left?.location);
  const rightLocation = parsePickLocation(right?.location);

  if (!leftLocation.raw && rightLocation.raw) return 1;
  if (leftLocation.raw && !rightLocation.raw) return -1;

  const bayDiff = leftLocation.bay.localeCompare(rightLocation.bay, undefined, {
    numeric: true,
    sensitivity: 'base',
  });
  if (bayDiff !== 0) return bayDiff;

  const trayAlphaDiff = leftLocation.trayAlpha.localeCompare(rightLocation.trayAlpha, undefined, {
    numeric: true,
    sensitivity: 'base',
  });
  if (trayAlphaDiff !== 0) return trayAlphaDiff;

  const trayNumberDiff = leftLocation.trayNumber.localeCompare(rightLocation.trayNumber, undefined, {
    numeric: true,
    sensitivity: 'base',
  });
  if (trayNumberDiff !== 0) return trayNumberDiff;

  const rawDiff = leftLocation.raw.localeCompare(rightLocation.raw, undefined, {
    numeric: true,
    sensitivity: 'base',
  });
  if (rawDiff !== 0) return rawDiff;

  return normalizeDisplaySku(left?.sku).localeCompare(normalizeDisplaySku(right?.sku), undefined, {
    numeric: true,
    sensitivity: 'base',
  });
}

function createLocationPart(value, modifier) {
  const part = document.createElement('span');
  part.className = `pick-location-part pick-location-part--${modifier}`;

  const valueEl = document.createElement('span');
  valueEl.className = 'pick-location-value';
  valueEl.textContent = value;

  part.appendChild(valueEl);
  return part;
}

function renderLocationCell(rowLocation) {
  const location = document.createElement('div');
  location.className = 'pick-list-cell pick-list-col-location pick-list-item-location';

  const parsedLocation = parsePickLocation(rowLocation);
  if (!parsedLocation.raw) {
    location.textContent = '-';
    return location;
  }

  location.title = parsedLocation.raw;
  location.setAttribute('aria-label', parsedLocation.tray
    ? `Bay ${parsedLocation.bay}, tray ${parsedLocation.tray}`
    : `Location ${parsedLocation.raw}`);

  if (parsedLocation.bay && parsedLocation.tray) {
    location.appendChild(createLocationPart(parsedLocation.bay, 'bay'));
    location.appendChild(createLocationPart(parsedLocation.tray, 'tray'));
  } else {
    location.appendChild(createLocationPart(parsedLocation.raw, 'full'));
  }

  return location;
}

function getHypArVariantKey(item) {
  if (!item?.isHypArReceiver) return '';
  const variantId = String(item.variantId || '').trim();
  if (variantId) return `ID:${variantId}`;
  const variantTitle = String(item.variantTitle || '').trim().replace(/\s+/g, ' ').toLowerCase();
  if (variantTitle) return `TITLE:${encodeURIComponent(variantTitle)}`;
  const lineId = String(item.id || item.orderLineId || '').trim();
  return lineId ? `LINE:${lineId}` : '';
}

function getPickRowKey(row, sectionTitle, rowIndex, line = null) {
  const parts = [
    currentOrderBarcode,
    sectionTitle,
    rowIndex,
    normalizeDisplaySku(row?.sku),
    String(row?.location || '').trim(),
    String(row?.note || '').trim(),
    Math.max(1, Number(row?.quantity) || 1),
  ];
  const variantKey = getHypArVariantKey(line);
  if (variantKey) parts.push(`VARIANT:${variantKey}`);
  return parts.join('|');
}

function lineHasVisibleOwnPickRow(line) {
  const lineSku = normalizeDisplaySku(line?.sku);
  if (!lineSku) return false;

  return [
    line?.mustPick,
    line?.deskItems,
    line?.reviewItems,
  ].some((rows) => (Array.isArray(rows) ? rows : [])
    .some((row) => normalizeDisplaySku(row?.sku) === lineSku));
}

function getHiddenOwnPickRowFromLineSummary(line) {
  const ownPickRow = line?.ownPickRow;
  const sku = normalizeDisplaySku(ownPickRow?.sku || line?.sku);
  const pickType = String(ownPickRow?.pickType || ownPickRow?.type || line?.pickType || line?.lineType || '').trim();

  if (
    !(qcModeEnabled || wholesaleModeEnabled)
    || !sku
    || !ownPickRow?.hiddenByShowPick
    || !(wholesaleModeEnabled ? isBuilderEligiblePickRow(ownPickRow) : isBuilderRackedPickRow({ pickType }))
    || lineHasVisibleOwnPickRow(line)
  ) {
    return null;
  }

  const type = String(ownPickRow.type || pickType || '').trim();

  return {
    sku,
    quantity: Math.max(1, Number(ownPickRow.quantity || line?.quantity) || 1),
    location: String(ownPickRow.location || '').trim(),
    note: String(ownPickRow.note || '').trim(),
    type,
    pickType,
    typeRaw: String(ownPickRow.typeRaw || '').trim(),
    rework: ownPickRow.rework || '',
    secondaryLocation: ownPickRow.secondaryLocation || '',
    sectionTitle: wholesaleModeEnabled ? 'Builder Hidden Pick' : 'QC Hidden Pick',
    hiddenByShowPick: true,
  };
}

function getPickRowsFromLineSummary(line) {
  if (wholesaleModeEnabled && Array.isArray(line?.builderItems)) {
    return line.builderItems.map((row) => ({ ...row, sectionTitle: 'Builder Items' }));
  }
  const rows = [];
  const hiddenOwnPickRow = getHiddenOwnPickRowFromLineSummary(line);
  if (hiddenOwnPickRow) {
    rows.push(hiddenOwnPickRow);
  }

  [
    ['Must Pick', line?.mustPick],
    ['Desk Items', line?.deskItems],
    ['Needs Review', line?.reviewItems],
  ].forEach(([sectionTitle, sectionRows]) => {
    (Array.isArray(sectionRows) ? sectionRows : []).forEach((row) => {
      const sku = normalizeDisplaySku(row?.sku);
      if (!sku) return;
      rows.push({
        sku,
        quantity: Math.max(1, Number(row?.quantity) || 1),
        location: String(row?.location || '').trim(),
        note: String(row?.note || '').trim(),
        type: String(row?.type || row?.typeRaw || '').trim(),
        pickType: String(row?.pickType || row?.type || '').trim(),
        typeRaw: String(row?.typeRaw || '').trim(),
        rework: row?.rework || '',
        secondaryLocation: row?.secondaryLocation || '',
        sectionTitle,
      });
    });
  });
  return rows;
}

function findLineSummariesForOrderItem(orderItem = {}) {
  const sku = normalizeDisplaySku(orderItem?.sku);
  const bundleGroupId = String(orderItem?.bundleGroup?.id || '').trim();
  const orderTitle = String(orderItem?.title || '').trim();
  const variantTitle = String(orderItem?.variantTitle || '').trim();
  const orderProductName = normalizeDisplaySku(variantTitle ? `${orderTitle} - ${variantTitle}` : orderTitle);
  const orderTitleKey = normalizeDisplaySku(orderTitle);
  if (!sku && !bundleGroupId && !orderProductName && !orderTitleKey) return [];

  return (lastRenderedLineItems || []).filter((line) => {
    if (wholesaleModeEnabled && orderItem.id && line.orderLineId) {
      return String(orderItem.id) === String(line.orderLineId);
    }
    if (orderItem.isHypArReceiver) {
      if (orderItem.id && line.orderLineId) {
        return String(orderItem.id) === String(line.orderLineId);
      }
      if (orderItem.variantId && line.variantId) {
        if (String(orderItem.variantId) !== String(line.variantId)) return false;
      } else if (normalizeDisplaySku(line.variantTitle) !== normalizeDisplaySku(variantTitle)) {
        return false;
      }
    }
    const lineSku = normalizeDisplaySku(line?.sku);
    const lineBundleGroupId = String(line?.bundleGroupId || '').trim();
    const lineTitle = String(line?.title || '').trim();
    const lineVariantTitle = String(line?.variantTitle || '').trim();
    const lineProductName = normalizeDisplaySku(lineVariantTitle ? `${lineTitle} - ${lineVariantTitle}` : lineTitle);
    const lineTitleKey = normalizeDisplaySku(lineTitle);

    if (bundleGroupId && lineBundleGroupId) {
      return lineBundleGroupId === bundleGroupId && (!sku || !lineSku || lineSku === sku);
    }
    if (sku) return lineSku === sku;
    return Boolean(
      (orderProductName && lineProductName === orderProductName)
      || (orderTitleKey && lineTitleKey === orderTitleKey)
    );
  });
}

function findPickRowsForOrderItem(orderItem = {}) {
  if (Array.isArray(orderItem.builderPickRows)) return orderItem.builderPickRows;
  const sku = normalizeDisplaySku(orderItem?.sku);
  const rowMap = new Map();
  const matchedLines = findLineSummariesForOrderItem(orderItem);
  matchedLines.flatMap(getPickRowsFromLineSummary)
    .filter((row) => !sku || normalizeDisplaySku(row?.sku) === sku)
    .forEach((row) => {
      const key = [
        row.sku,
        row.location,
        row.note,
        row.type,
        row.pickType,
        row.typeRaw,
        row.sectionTitle,
      ].join('|');
      if (!rowMap.has(key)) {
        rowMap.set(key, { ...row });
        return;
      }
      const existing = rowMap.get(key);
      existing.quantity += row.quantity;
    });

  return Array.from(rowMap.values()).sort(comparePickLocation);
}

function mergeVerifyPickRows(targetRow, pickRows = []) {
  if (!targetRow || !Array.isArray(pickRows) || !pickRows.length) return;
  const existingRows = Array.isArray(targetRow.pickRows) ? targetRow.pickRows : [];
  const rowMap = new Map(existingRows.map((row) => ([
    [row.sku, row.location, row.note, row.type, row.pickType, row.typeRaw, row.sectionTitle].join('|'),
    { ...row },
  ])));

  pickRows.forEach((row) => {
    const key = [row.sku, row.location, row.note, row.type, row.pickType, row.typeRaw, row.sectionTitle].join('|');
    if (!rowMap.has(key)) {
      rowMap.set(key, { ...row });
      return;
    }
    const existing = rowMap.get(key);
    existing.quantity += Math.max(1, Number(row.quantity) || 1);
  });

  targetRow.pickRows = Array.from(rowMap.values()).sort(comparePickLocation);
}

function getQcWholesaleTypeKeyFromText(value) {
  const normalized = String(value || '')
    .trim()
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, ' ');
  if (!normalized) return '';

  if (/\bADAPTER\b/.test(normalized) || /\bGROUP ADAPTER\b/.test(normalized)) return 'adapter';
  if (/\bSLS\b/.test(normalized)) return 'sls';
  if (/\bCNC\b/.test(normalized)) return 'cnc_part';
  if (/\bMOULD(?:ED|ING)?\b/.test(normalized) || /\bMOLD(?:ED|ING)?\b/.test(normalized)) return 'moulded_part';
  if (/\bFDM\b/.test(normalized)) return 'fdm';
  if (/\bFIXINGS?\b/.test(normalized) || /\bFASTENERS?\b/.test(normalized)) return 'fixing';

  return '';
}

function getQcWholesaleTypeRankFromText(value) {
  const typeKey = getQcWholesaleTypeKeyFromText(value);
  return QC_WHOLESALE_TYPE_SORT_RANK.has(typeKey)
    ? QC_WHOLESALE_TYPE_SORT_RANK.get(typeKey)
    : Number.MAX_SAFE_INTEGER;
}

function getQcWholesaleRowTypeCandidates(row) {
  const candidates = [];

  (Array.isArray(row?.pickRows) ? row.pickRows : []).forEach((pickRow) => {
    candidates.push(pickRow?.typeRaw, pickRow?.type, pickRow?.sku, pickRow?.note);
  });

  (Array.isArray(row?.bundleParts) ? row.bundleParts : []).forEach((part) => {
    candidates.push(part?.sku, part?.productName);
  });

  candidates.push(row?.sku, row?.productName, row?.bundleGroupTitle);
  return candidates.filter((candidate) => String(candidate || '').trim());
}

function getBuilderPickTypeLabelsFromRows(rows = []) {
  const labels = [];
  const seen = new Set();

  (Array.isArray(rows) ? rows : []).forEach((row) => {
    const label = String(row?.pickType || '').trim();
    const normalizedLabel = label.toUpperCase();
    if (!label || normalizedLabel !== 'RACKED' || seen.has(normalizedLabel)) return;
    seen.add(normalizedLabel);
    labels.push(label);
  });

  return labels;
}

function isBuilderRackedPickRow(row) {
  return normalizeVerifyPickType(row?.pickType) === 'RACKED';
}

function isBuilderEligiblePickRow(row) {
  return isBuilderRackedPickRow(row)
    || getQcWholesaleTypeKeyFromText(row?.typeRaw || row?.type) === 'adapter';
}

function hasBuilderRackedPickRow(row) {
  return (Array.isArray(row?.pickRows) ? row.pickRows : []).some(isBuilderRackedPickRow);
}

function getBuilderOrderItems(orderItems = []) {
  return orderItems.flatMap((item) => {
    const lines = findLineSummariesForOrderItem(item);
    return lines.flatMap((line) => {
      const rows = getPickRowsFromLineSummary(line).filter(isBuilderEligiblePickRow);
      const ownRow = rows.find((row) => normalizeDisplaySku(row.sku) === normalizeDisplaySku(line.sku));
      if (ownRow) return [{ ...item, builderPickRows: [ownRow] }];
      return rows.map((row) => ({
        ...item,
        id: `${item.id || line.orderLineId || line.sku}::COMPONENT:${row.sku}`,
        sku: row.sku,
        title: row.title || row.sku,
        quantity: row.quantity,
        variantId: '',
        variantTitle: '',
        upc: '',
        imageUrl: '',
        imageAltText: '',
        isHypArReceiver: false,
        priceAmount: 0,
        builderPickRows: [row],
      }));
    });
  });
}

function getBuilderPickTypeLabel(row) {
  const labels = getBuilderPickTypeLabelsFromRows(row?.pickRows);
  if (labels.length > 0) return labels.join(' | ');
  return '';
}

function getVerifyPickTypeLabel(row) {
  const labels = [];
  const seen = new Set();

  (Array.isArray(row?.pickRows) ? row.pickRows : []).forEach((pickRow) => {
    const label = getPickRowDisplayPickType(pickRow);
    if (!label || seen.has(label)) return;
    seen.add(label);
    labels.push(label);
  });

  return labels.join(' | ');
}

function getVerifyBundlePartPickTypeLabel(row, partSku) {
  const normalizedPartSku = normalizeDisplaySku(partSku);
  if (!normalizedPartSku) return '';

  const matchingRows = (Array.isArray(row?.pickRows) ? row.pickRows : [])
    .filter((pickRow) => normalizeDisplaySku(pickRow?.sku) === normalizedPartSku);
  const labels = [];
  const seen = new Set();

  matchingRows.forEach((pickRow) => {
    const label = getPickRowDisplayPickType(pickRow);
    if (!label || seen.has(label)) return;
    seen.add(label);
    labels.push(label);
  });

  return labels.join(' | ');
}

function setBuilderTimeByItemKeyFromPayload(value) {
  builderTimeByItemKey = {};
  if (!value || typeof value !== 'object' || Array.isArray(value)) return;

  Object.entries(value).forEach(([itemKey, elapsedMs]) => {
    const key = String(itemKey || '').trim();
    const safeElapsedMs = Math.max(0, Math.floor(Number(elapsedMs) || 0));
    if (!key || safeElapsedMs <= 0) return;
    builderTimeByItemKey[key] = safeElapsedMs;
  });
}

function makeBuilderTimerSessionId() {
  const randomValue = Math.random().toString(36).slice(2, 10);
  return [
    'builder',
    Date.now().toString(36),
    randomValue,
  ].join('-');
}

function formatBuilderDuration(value) {
  const totalSeconds = Math.max(0, Math.floor(Number(value) || 0) / 1000);
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = Math.floor(totalSeconds % 60);
  if (hours > 0) {
    return `${hours}:${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}`;
  }
  return `${minutes}:${String(seconds).padStart(2, '0')}`;
}

function isBuilderTimerActiveForRow(itemKey) {
  return Boolean(builderTimerState.sessionId && builderTimerState.itemKey === String(itemKey || '').trim());
}

function isBuilderTimerPausedForRow(itemKey) {
  const key = String(itemKey || '').trim();
  if (!builderTimerPaused || builderTimerState.sessionId || !key) return false;
  return builderTimerPausedItemKey === key;
}

function getActiveBuilderTimerElapsedMs() {
  if (!builderTimerState.sessionId || !builderTimerState.startedAtMs) return 0;
  return Math.max(0, Date.now() - builderTimerState.startedAtMs);
}

function getBuilderElapsedMsForRow(row) {
  const itemKey = String(row?.key || '').trim();
  const savedElapsedMs = Math.max(0, Math.floor(Number(builderTimeByItemKey[itemKey]) || 0));
  return savedElapsedMs + (isBuilderTimerActiveForRow(itemKey) ? getActiveBuilderTimerElapsedMs() : 0);
}

function getBuilderTimerSummaryState() {
  const activeRow = builderTimerState.itemKey
    ? verifyItems.find((row) => row.key === builderTimerState.itemKey)
    : null;
  if (activeRow) {
    return {
      row: activeRow,
      label: 'Running',
      elapsedMs: getBuilderElapsedMsForRow(activeRow),
      active: true,
    };
  }

  const pausedRow = builderTimerPausedItemKey
    ? verifyItems.find((row) => row.key === builderTimerPausedItemKey)
    : null;
  if (pausedRow && isBuilderTimerPausedForRow(pausedRow.key)) {
    return {
      row: pausedRow,
      label: 'Paused',
      elapsedMs: getBuilderElapsedMsForRow(pausedRow),
      active: false,
    };
  }

  const nextRow = getBuilderTimerCandidate();
  if (nextRow) {
    return {
      row: nextRow,
      label: 'Ready',
      elapsedMs: getBuilderElapsedMsForRow(nextRow),
      active: false,
    };
  }

  return {
    row: null,
    label: 'Complete',
    elapsedMs: 0,
    active: false,
  };
}

function createBuilderSummaryTimer() {
  const timerState = getBuilderTimerSummaryState();
  const timer = document.createElement('div');
  timer.className = `pick-builder-summary-timer${timerState.active ? ' is-running' : ''}${timerState.label === 'Paused' ? ' is-paused' : ''}`;

  const label = document.createElement('span');
  label.className = 'pick-builder-summary-timer__label';
  label.textContent = timerState.label;
  label.setAttribute('data-builder-summary-timer-label', '1');

  const value = document.createElement('strong');
  value.className = 'pick-builder-summary-timer__value';
  value.textContent = formatBuilderDuration(timerState.elapsedMs);
  value.setAttribute('data-builder-summary-timer-value', '1');

  const item = document.createElement('span');
  item.className = 'pick-builder-summary-timer__item';
  item.textContent = timerState.row ? getVerifyDisplayLabel(timerState.row) : 'No active line';
  item.setAttribute('data-builder-summary-timer-item', '1');

  timer.append(label, value, item);
  return timer;
}

function getBuilderTimerCandidate() {
  if (!wholesaleModeEnabled || !hasRenderedPickList) return null;
  return verifyItems.find((row) => row && row.scannedQty < row.requiredQty) || null;
}

function getBuilderTimerItemLabel(row) {
  return String(row?.productName || getVerifyDisplayLabel(row) || row?.sku || row?.key || '').trim();
}

function getBuilderTimerItemSku(row) {
  if (!row || row.sku === 'Bundle' || row.sku === '(No SKU)') return '';
  return String(row.sku || '').trim();
}

function postBuilderTimerEvent(path, payload, { useBeacon = false } = {}) {
  if (useBeacon && navigator.sendBeacon) {
    const blob = new Blob([JSON.stringify(payload)], { type: 'application/json' });
    navigator.sendBeacon(path, blob);
    return Promise.resolve(true);
  }

  return fetch(path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify(payload),
    keepalive: useBeacon,
  }).then((response) => response.ok).catch(() => false);
}

function stopBuilderTimerIntervals() {
  if (builderTimerHeartbeatId) {
    clearInterval(builderTimerHeartbeatId);
    builderTimerHeartbeatId = null;
  }
  if (builderTimerUiTickId) {
    clearInterval(builderTimerUiTickId);
    builderTimerUiTickId = null;
  }
}

function updateBuilderTimerDisplays() {
  document.querySelectorAll('[data-builder-time-key]').forEach((element) => {
    const itemKey = String(element.getAttribute('data-builder-time-key') || '').trim();
    const row = verifyItems.find((item) => item.key === itemKey);
    if (!row) return;
    element.textContent = formatBuilderDuration(getBuilderElapsedMsForRow(row));
  });

  const summaryTimerValue = document.querySelector('[data-builder-summary-timer-value]');
  if (!summaryTimerValue) return;

  const timerState = getBuilderTimerSummaryState();
  const timer = summaryTimerValue.closest('.pick-builder-summary-timer');
  if (timer) {
    timer.classList.toggle('is-running', Boolean(timerState.active));
    timer.classList.toggle('is-paused', timerState.label === 'Paused');
  }
  summaryTimerValue.textContent = formatBuilderDuration(timerState.elapsedMs);

  const summaryTimerLabel = document.querySelector('[data-builder-summary-timer-label]');
  if (summaryTimerLabel) {
    summaryTimerLabel.textContent = timerState.label;
  }

  const summaryTimerItem = document.querySelector('[data-builder-summary-timer-item]');
  if (summaryTimerItem) {
    summaryTimerItem.textContent = timerState.row ? getVerifyDisplayLabel(timerState.row) : 'No active line';
  }
}

function startBuilderTimerIntervals() {
  stopBuilderTimerIntervals();
  builderTimerHeartbeatId = window.setInterval(() => {
    if (!builderTimerState.sessionId) return;
    postBuilderTimerEvent('/api/builder-time/heartbeat', {
      sessionId: builderTimerState.sessionId,
      lastSeenAt: new Date().toISOString(),
    });
  }, BUILDER_TIMER_HEARTBEAT_MS);
  builderTimerUiTickId = window.setInterval(updateBuilderTimerDisplays, BUILDER_TIMER_UI_TICK_MS);
}

async function stopActiveBuilderTimer({ reason = 'stopped', pause = true, useBeacon = false } = {}) {
  if (!builderTimerState.sessionId) {
    if (!pause) {
      builderTimerPaused = false;
      builderTimerPausedItemKey = '';
    }
    return false;
  }

  const sessionId = builderTimerState.sessionId;
  const itemKey = builderTimerState.itemKey;
  const elapsedMs = getActiveBuilderTimerElapsedMs();
  const endedAt = new Date().toISOString();
  builderTimeByItemKey[itemKey] = Math.max(0, Math.floor(Number(builderTimeByItemKey[itemKey]) || 0)) + elapsedMs;
  builderTimerState = {
    sessionId: '',
    itemKey: '',
    startedAtMs: 0,
    startedAtIso: '',
  };
  if (pause) {
    builderTimerPaused = true;
    builderTimerPausedItemKey = itemKey;
  } else {
    builderTimerPaused = false;
    builderTimerPausedItemKey = '';
  }
  stopBuilderTimerIntervals();
  updateBuilderTimerDisplays();

  await postBuilderTimerEvent('/api/builder-time/stop', {
    sessionId,
    elapsedMs,
    endedAt,
    reason,
  }, { useBeacon });
  return true;
}

async function startBuilderTimerForRow(row, { force = false } = {}) {
  if (!wholesaleModeEnabled || !row || !currentOrderBarcode || isCurrentOrderWorkflowBlocked()) return false;
  if (row.scannedQty >= row.requiredQty) return false;
  if (isBuilderTimerActiveForRow(row.key)) return true;
  if (builderTimerPaused && !force) return false;

  if (builderTimerState.sessionId) {
    await stopActiveBuilderTimer({ reason: 'switch_item', pause: false });
  }

  const startedAt = new Date();
  const sessionId = makeBuilderTimerSessionId();
  builderTimerState = {
    sessionId,
    itemKey: row.key,
    startedAtMs: startedAt.getTime(),
    startedAtIso: startedAt.toISOString(),
  };
  builderTimerPaused = false;
  builderTimerPausedItemKey = '';
  startBuilderTimerIntervals();

  await postBuilderTimerEvent('/api/builder-time/start', {
    sessionId,
    barcode: currentOrderBarcode,
    orderId: currentOrderId,
    orderNumber: currentOrderNumber,
    itemKey: row.key,
    itemLabel: getBuilderTimerItemLabel(row),
    sku: getBuilderTimerItemSku(row),
    startedAt: builderTimerState.startedAtIso,
    lastSeenAt: builderTimerState.startedAtIso,
  });
  updateBuilderTimerDisplays();
  return true;
}

async function syncBuilderTimerForCurrentState({ force = false } = {}) {
  if (!wholesaleModeEnabled || !hasRenderedPickList || isCurrentOrderWorkflowBlocked()) {
    await stopActiveBuilderTimer({ reason: 'mode_changed', pause: false });
    return;
  }

  const activeRow = builderTimerState.itemKey
    ? verifyItems.find((row) => row.key === builderTimerState.itemKey)
    : null;
  if (activeRow && activeRow.scannedQty >= activeRow.requiredQty) {
    await stopActiveBuilderTimer({ reason: 'line_complete', pause: false });
  }

  const nextRow = getBuilderTimerCandidate();
  if (!nextRow) {
    await stopActiveBuilderTimer({ reason: 'order_complete', pause: false });
    return;
  }
  await startBuilderTimerForRow(nextRow, { force });
}

function getQcWholesaleBestSubTypeRank(row) {
  const ranks = getQcWholesaleRowTypeCandidates(row)
    .map(getQcWholesaleTypeRankFromText)
    .filter((rank) => Number.isFinite(rank));

  return ranks.length ? Math.min(...ranks) : Number.MAX_SAFE_INTEGER;
}

function getQcWholesalePrimaryTypeRank(row) {
  if (row?.isWholesaleBundle) {
    return QC_WHOLESALE_TYPE_SORT_RANK.get('bundle');
  }

  return getQcWholesaleBestSubTypeRank(row);
}

function getQcWholesaleSortLabel(row) {
  return [
    row?.sku && row.sku !== '(No SKU)' && row.sku !== 'Bundle' ? row.sku : '',
    row?.productName,
    row?.bundleGroupTitle,
  ].filter(Boolean).join(' ');
}

function compareQcWholesaleRows(a, b) {
  if (wholesaleModeEnabled) {
    const aHasQcFail = hasVerifyRowQcFailReasons(a);
    const bHasQcFail = hasVerifyRowQcFailReasons(b);
    if (aHasQcFail !== bHasQcFail) {
      return aHasQcFail ? -1 : 1;
    }

    if (aHasQcFail && bHasQcFail) {
      const failSortDiff = (Number(a?.qcFailSortIndex) || 0) - (Number(b?.qcFailSortIndex) || 0);
      if (failSortDiff !== 0) return failSortDiff;
    }
  }

  const primaryRankDiff = getQcWholesalePrimaryTypeRank(a) - getQcWholesalePrimaryTypeRank(b);
  if (primaryRankDiff !== 0) return primaryRankDiff;

  if (a?.isWholesaleBundle && b?.isWholesaleBundle) {
    const subTypeRankDiff = getQcWholesaleBestSubTypeRank(a) - getQcWholesaleBestSubTypeRank(b);
    if (subTypeRankDiff !== 0) return subTypeRankDiff;
  }

  const labelDiff = getQcWholesaleSortLabel(a).localeCompare(getQcWholesaleSortLabel(b), undefined, {
    numeric: true,
    sensitivity: 'base',
  });
  if (labelDiff !== 0) return labelDiff;

  return (Number(a?.sortIndex) || 0) - (Number(b?.sortIndex) || 0);
}

function getVerifyPendingTypeClassForPickerClass(className) {
  switch (className) {
    case 'pick-list-card--drop-in':
      return 'pick-verify-item--type-drop-in';
    case 'pick-list-card--desk-item':
      return 'pick-verify-item--type-desk-item';
    case 'pick-list-card--third-party':
      return 'pick-verify-item--type-third-party';
    case 'pick-list-card--no-type':
      return 'pick-verify-item--type-no-type';
    default:
      return '';
  }
}

function getVerifyPendingTypeClassForProductType(typeKey) {
  switch (typeKey) {
    case 'adapter':
    case 'sls':
      return 'pick-verify-item--type-drop-in';
    case 'cnc_part':
    case 'moulded_part':
    case 'fdm':
      return 'pick-verify-item--type-desk-item';
    case 'fixing':
      return 'pick-verify-item--type-no-type';
    default:
      return '';
  }
}

function getVerifyPendingLineTypeClass(row) {
  if (!row) return '';
  if (row.isWholesaleBundle) return 'pick-verify-item--type-bundle';

  const pickTypeCandidates = [];
  (Array.isArray(row.pickRows) ? row.pickRows : []).forEach((pickRow) => {
    pickTypeCandidates.push(pickRow?.type, pickRow?.pickType);
  });

  const pickerClasses = pickTypeCandidates
    .map(getLineTypeClass)
    .filter(Boolean);
  const pickerClass = pickerClasses.find((className) => className !== 'pick-list-card--no-type')
    || pickerClasses[0]
    || '';
  const mappedPickerClass = getVerifyPendingTypeClassForPickerClass(pickerClass);
  if (mappedPickerClass) return mappedPickerClass;

  const productTypeCandidates = getQcWholesaleRowTypeCandidates(row)
    .map((candidate) => {
      const typeKey = getQcWholesaleTypeKeyFromText(candidate);
      return {
        typeKey,
        rank: QC_WHOLESALE_TYPE_SORT_RANK.has(typeKey)
          ? QC_WHOLESALE_TYPE_SORT_RANK.get(typeKey)
          : Number.MAX_SAFE_INTEGER,
      };
    })
    .filter((candidate) => candidate.typeKey);
  productTypeCandidates.sort((a, b) => a.rank - b.rank);

  return getVerifyPendingTypeClassForProductType(productTypeCandidates[0]?.typeKey);
}

function getNoteQuantityMultiplier(noteText) {
  const note = String(noteText || '').trim().toUpperCase();
  if (!note) return 1;

  const quantities = [];
  const patterns = [
    /\b(\d{1,3})\s*(?:PCS?|PIECES?)\b/g,
    /\b(?:QTY|QUANTITY)\s*[:=\-]?\s*(\d{1,3})\b/g,
    /(?:^|[^A-Z0-9])X\s*(\d{1,3})(?=$|[^A-Z0-9])/g,
    /(?:^|[^A-Z0-9])(\d{1,3})\s*X(?=$|[^A-Z0-9])/g,
  ];

  patterns.forEach((pattern) => {
    let match = pattern.exec(note);
    while (match) {
      const quantity = Number(match[1]);
      if (Number.isFinite(quantity) && quantity > 1) {
        quantities.push(quantity);
      }
      match = pattern.exec(note);
    }
  });

  return quantities.length ? Math.max(...quantities) : 1;
}

function getPickRowRequiredCount(row) {
  const orderedQuantity = Math.max(1, Number(row?.quantity) || 1);
  const noteMultiplier = getNoteQuantityMultiplier(row?.note);
  return Math.max(1, orderedQuantity * noteMultiplier);
}

function getPickedRowCountsSnapshot() {
  const snapshot = {};
  currentPickedRowCounts.forEach((count, rowKey) => {
    const pickedCount = Math.max(0, Math.floor(Number(count) || 0));
    if (!rowKey || pickedCount <= 0) return;
    snapshot[rowKey] = pickedCount;
  });
  return snapshot;
}

function setPickedRowCountsFromPayload(pickedRowCounts) {
  currentPickedRowCounts = new Map();
  if (!pickedRowCounts || typeof pickedRowCounts !== 'object' || Array.isArray(pickedRowCounts)) {
    return;
  }

  Object.entries(pickedRowCounts).forEach(([rowKey, count]) => {
    const normalizedKey = String(rowKey || '').trim();
    const pickedCount = Math.max(0, Math.floor(Number(count) || 0));
    if (!normalizedKey || pickedCount <= 0) return;
    currentPickedRowCounts.set(normalizedKey, pickedCount);
  });
}

async function flushPickedRowCountsSave({ force = false } = {}) {
  if (!hasRenderedPickList || !currentOrderBarcode) return;
  if (!force && !pickerModeEnabled) return;

  if (pickedRowsSaveInFlight) {
    pickedRowsSaveQueued = true;
    return;
  }

  pickedRowsSaveInFlight = true;
  pickedRowsSaveQueued = false;

  try {
    const response = await fetch('/api/pick-list-picked-progress', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        barcode: currentOrderBarcode,
        pickedRowCounts: getPickedRowCountsSnapshot(),
      }),
    });

    const data = await response.json();
    if (!response.ok || !data.success) {
      throw new Error(data.error || 'Failed to save picked rows');
    }
  } catch (err) {
    console.error('Error saving picked rows:', err);
  } finally {
    pickedRowsSaveInFlight = false;
    if (pickedRowsSaveQueued) {
      pickedRowsSaveQueued = false;
      flushPickedRowCountsSave({ force });
    }
  }
}

function schedulePickedRowCountsSave() {
  if (!hasRenderedPickList || !currentOrderBarcode || !pickerModeEnabled) return;

  if (pickedRowsSaveTimeoutId) {
    clearTimeout(pickedRowsSaveTimeoutId);
  }

  pickedRowsSaveTimeoutId = setTimeout(() => {
    pickedRowsSaveTimeoutId = null;
    flushPickedRowCountsSave();
  }, 150);
}

async function flushPendingPickedRowCountsSave() {
  if (!pickedRowsSaveTimeoutId) return;

  clearTimeout(pickedRowsSaveTimeoutId);
  pickedRowsSaveTimeoutId = null;
  await flushPickedRowCountsSave({ force: true });
}

function sendPickedRowCountsBeacon() {
  if (!hasRenderedPickList || !currentOrderBarcode) return;
  if (!navigator.sendBeacon) return;

  const payload = JSON.stringify({
    barcode: currentOrderBarcode,
    pickedRowCounts: getPickedRowCountsSnapshot(),
  });
  const blob = new Blob([payload], { type: 'application/json' });
  navigator.sendBeacon('/api/pick-list-picked-progress', blob);
}

function getVerifyProgressSnapshot() {
  const progressByItemKey = {};
  verifyItems.forEach((row) => {
    const qty = Math.max(0, Math.floor(Number(row.scannedQty) || 0));
    if (qty <= 0) return;
    progressByItemKey[row.key] = qty;
  });
  return progressByItemKey;
}

function updateVerifyProgressCacheFromState() {
  lastVerifyProgressByItemKey = getVerifyProgressSnapshot();
}

async function flushVerifyProgressSave(force = false) {
  if (!hasRenderedPickList || !currentOrderBarcode) return;
  if (!force && (!verifyModeEnabled || wholesaleModeEnabled)) return;

  if (verifySaveInFlight) {
    verifySaveQueued = true;
    return;
  }

  verifySaveInFlight = true;
  verifySaveQueued = false;

  try {
    const response = await fetch('/api/pick-list-verify-progress', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        barcode: currentOrderBarcode,
        progressByItemKey: getVerifyProgressSnapshot(),
      }),
    });

    const data = await response.json();
    if (!response.ok || !data.success) {
      throw new Error(data.error || 'Failed to save verify progress');
    }
  } catch (err) {
    console.error('Error saving verify progress:', err);
  } finally {
    verifySaveInFlight = false;
    if (verifySaveQueued) {
      verifySaveQueued = false;
      flushVerifyProgressSave(force);
    }
  }
}

function scheduleVerifyProgressSave() {
  if (!verifyModeEnabled || wholesaleModeEnabled) return;

  updateVerifyProgressCacheFromState();

  if (verifySaveTimeoutId) {
    clearTimeout(verifySaveTimeoutId);
  }

  verifySaveTimeoutId = setTimeout(() => {
    verifySaveTimeoutId = null;
    flushVerifyProgressSave(false);
  }, 150);
}

async function flushPendingVerifyProgressSave() {
  if (!verifySaveTimeoutId) return;

  clearTimeout(verifySaveTimeoutId);
  verifySaveTimeoutId = null;
  await flushVerifyProgressSave(true);
}

function sendVerifyProgressBeacon() {
  if (!hasRenderedPickList || !currentOrderBarcode || !verifyModeEnabled || wholesaleModeEnabled) return;
  if (!navigator.sendBeacon) return;

  const payload = JSON.stringify({
    barcode: currentOrderBarcode,
    progressByItemKey: getVerifyProgressSnapshot(),
  });
  const blob = new Blob([payload], { type: 'application/json' });
  navigator.sendBeacon('/api/pick-list-verify-progress', blob);
}

function getQcProgressSnapshot() {
  const progressByItemKey = {};
  verifyItems.forEach((row) => {
    const passedQty = Math.max(0, Math.floor(Number(row.passedQty) || 0));
    const failedQty = Math.max(0, Math.floor(Number(row.failedQty) || 0));
    if (passedQty <= 0 && failedQty <= 0) return;
    progressByItemKey[row.key] = { passedQty, failedQty };
  });
  return progressByItemKey;
}

function updateQcProgressCacheFromState() {
  lastQcProgressByItemKey = getQcProgressSnapshot();
}

async function flushQcProgressSave(force = false) {
  if (!hasRenderedPickList || !currentOrderBarcode) return;
  if (!force && !qcModeEnabled) return;

  if (qcSaveInFlight) {
    qcSaveQueued = true;
    return;
  }

  qcSaveInFlight = true;
  qcSaveQueued = false;

  try {
    const response = await fetch('/api/pick-list-qc-progress', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        barcode: currentOrderBarcode,
        progressByItemKey: getQcProgressSnapshot(),
      }),
    });

    const data = await response.json();
    if (!response.ok || !data.success) {
      throw new Error(data.error || 'Failed to save QC progress');
    }
  } catch (err) {
    console.error('Error saving QC progress:', err);
  } finally {
    qcSaveInFlight = false;
    if (qcSaveQueued) {
      qcSaveQueued = false;
      flushQcProgressSave(force);
    }
  }
}

function scheduleQcProgressSave() {
  if (!qcModeEnabled) return;

  updateQcProgressCacheFromState();

  if (qcSaveTimeoutId) {
    clearTimeout(qcSaveTimeoutId);
  }

  qcSaveTimeoutId = setTimeout(() => {
    qcSaveTimeoutId = null;
    flushQcProgressSave(false);
  }, 150);
}

async function flushPendingQcProgressSave() {
  if (!qcSaveTimeoutId) return;

  clearTimeout(qcSaveTimeoutId);
  qcSaveTimeoutId = null;
  await flushQcProgressSave(true);
}

function sendQcProgressBeacon() {
  if (!hasRenderedPickList || !currentOrderBarcode || !qcModeEnabled) return;
  if (!navigator.sendBeacon) return;

  const payload = JSON.stringify({
    barcode: currentOrderBarcode,
    progressByItemKey: getQcProgressSnapshot(),
  });
  const blob = new Blob([payload], { type: 'application/json' });
  navigator.sendBeacon('/api/pick-list-qc-progress', blob);
}

function getPickedRowCount(rowKey) {
  return Math.max(0, Number(currentPickedRowCounts.get(rowKey)) || 0);
}

function isPickedRowComplete(rowKey, requiredCount) {
  return getPickedRowCount(rowKey) >= requiredCount;
}

function setPickProgressValue(progress, pickedCount, requiredCount) {
  if (!progress) return;

  progress.innerHTML = '';

  const current = document.createElement('span');
  current.className = 'pick-list-pick-progress-current';
  current.textContent = String(pickedCount);

  const divider = document.createElement('span');
  divider.className = 'pick-list-pick-progress-divider';
  divider.textContent = '/';

  const target = document.createElement('span');
  target.className = 'pick-list-pick-progress-target';
  target.textContent = String(requiredCount);

  progress.appendChild(current);
  progress.appendChild(divider);
  progress.appendChild(target);
  progress.title = `Picked ${pickedCount} of ${requiredCount}`;
}

function syncPickedRowState(rowKey, item, checkbox, progress, requiredCount) {
  const pickedCount = Math.min(getPickedRowCount(rowKey), requiredCount);
  const isComplete = pickedCount >= requiredCount;

  item.classList.toggle('pick-list-item--picked', isComplete);
  item.classList.toggle('pick-list-item--picked-partial', pickedCount > 0 && !isComplete);

  if (checkbox) {
    checkbox.checked = isComplete;
  }

  setPickProgressValue(progress, pickedCount, requiredCount);
}

function setPickedRowCount(rowKey, item, checkbox, progress, requiredCount, nextCount, row = null) {
  const previousCount = Math.min(getPickedRowCount(rowKey), requiredCount);
  const normalizedCount = Math.max(0, Math.min(requiredCount, Number(nextCount) || 0));

  if (normalizedCount > 0) {
    currentPickedRowCounts.set(rowKey, normalizedCount);
  } else {
    currentPickedRowCounts.delete(rowKey);
  }

  syncPickedRowState(rowKey, item, checkbox, progress, requiredCount);
  schedulePickedRowCountsSave();
  maybeShowHpaTankRegRemovalPopupForPickRow(row, rowKey, previousCount, normalizedCount);
}

function togglePickedRowState(rowKey, item, checkbox, progress, requiredCount, row = null) {
  const currentCount = getPickedRowCount(rowKey);
  const nextCount = currentCount >= requiredCount ? 0 : currentCount + 1;
  setPickedRowCount(rowKey, item, checkbox, progress, requiredCount, nextCount, row);
}

function createPickedCheckbox(rowKey, sku, item, progress, requiredCount, row = null) {
  const label = document.createElement('label');
  label.className = 'pick-list-picked-toggle';
  label.title = `Mark ${normalizeDisplaySku(sku)} as picked`;

  const checkbox = document.createElement('input');
  checkbox.type = 'checkbox';
  checkbox.checked = isPickedRowComplete(rowKey, requiredCount);
  checkbox.setAttribute('aria-label', `Mark ${normalizeDisplaySku(sku)} as picked`);
  checkbox.addEventListener('click', (event) => {
    event.stopPropagation();
    setPickedRowCount(rowKey, item, checkbox, progress, requiredCount, checkbox.checked ? requiredCount : 0, row);
  });

  label.appendChild(checkbox);
  return { label, checkbox };
}

function renderRows(container, rows, emptyText, sectionTitle = '', line = null) {
  container.innerHTML = '';

  if (!rows || rows.length === 0) {
    const empty = document.createElement('p');
    empty.className = 'pick-list-empty';
    empty.textContent = emptyText;
    container.appendChild(empty);
    return;
  }

  const list = document.createElement('ul');
  list.className = 'pick-list-items';

  const headerItem = document.createElement('li');
  headerItem.className = 'pick-list-item pick-list-item-header';

  const skuHeader = document.createElement('div');
  skuHeader.className = 'pick-list-cell pick-list-col-sku';
  skuHeader.textContent = 'SKU';

  const locationHeader = document.createElement('div');
  locationHeader.className = 'pick-list-cell pick-list-col-location';
  locationHeader.textContent = 'Bay / Tray';

  const noteHeader = document.createElement('div');
  noteHeader.className = 'pick-list-cell pick-list-col-note';
  noteHeader.textContent = 'Note';

  const actionHeader = document.createElement('div');
  actionHeader.className = 'pick-list-cell pick-list-col-action';
  actionHeader.textContent = qcModeEnabled ? '' : 'Action';

  headerItem.appendChild(skuHeader);
  headerItem.appendChild(locationHeader);
  headerItem.appendChild(noteHeader);
  headerItem.appendChild(actionHeader);
  list.appendChild(headerItem);

  const sortedRows = [...rows].sort(comparePickLocation);

  sortedRows.forEach((row, rowIndex) => {
    const item = document.createElement('li');
    item.className = 'pick-list-item';
    const rowKey = getPickRowKey(row, sectionTitle, rowIndex, line);
    const requiredPickCount = getPickRowRequiredCount(row);
    const noteText = String(row.note || '').trim();
    const noteIndicatesQuantity = getNoteQuantityMultiplier(noteText) > 1;
    const shouldReplaceNoteWithProgress = pickerModeEnabled && noteIndicatesQuantity && requiredPickCount > 1;
    const isAwaitingParts = isAwaitingPartsSku(row.sku);
    const awaitingPartsQty = getAwaitingPartsQty(row.sku);
    if (isAwaitingParts) {
      item.classList.add('pick-list-item--awaiting-parts');
    }
    const isRework = isReworkPickRow(row);
    if (isRework) item.classList.add('pick-list-item--rework');
    if (isHpaTankPickRow(row)) {
      item.classList.add('pick-list-item--hpa-tank-warning');
    }

    let pickedCheckbox = null;
    let pickProgress = null;
    const main = document.createElement('div');
    main.className = 'pick-list-cell pick-list-col-sku pick-list-item-main';
    if (pickerModeEnabled) {
      item.classList.add('pick-list-item--pickable');
      if (requiredPickCount > 1) {
        pickProgress = document.createElement('span');
        pickProgress.className = 'pick-list-pick-progress';
      }
      const pickedControl = createPickedCheckbox(rowKey, row.sku, item, pickProgress, requiredPickCount, row);
      pickedCheckbox = pickedControl.checkbox;
      main.appendChild(pickedControl.label);
    }
    appendSkuWithPickType(
      main,
      Number(row.quantity) > 1 ? `${row.sku} x${row.quantity}` : `${row.sku}`,
      getPickRowDisplayPickType(row)
    );
    if (pickProgress && !shouldReplaceNoteWithProgress) {
      main.appendChild(pickProgress);
    }
    if (isAwaitingParts) {
      const badge = document.createElement('span');
      badge.className = 'pick-list-awaiting-parts-badge';
      badge.textContent = awaitingPartsQty > 1 ? `Awaiting Parts x${awaitingPartsQty}` : 'Awaiting Parts';
      main.appendChild(badge);
    }
    if (isRework) {
      const badge = document.createElement('span');
      badge.className = 'pick-list-rework-badge';
      badge.textContent = 'REWORK';
      main.appendChild(badge);
    }

    const location = renderLocationCell(row.location);
    if (row.secondaryLocation) {
      const secondary = document.createElement('span');
      secondary.className = 'pick-secondary-location';
      secondary.textContent = `Secondary: ${row.secondaryLocation}`;
      location.appendChild(secondary);
    }

    const note = document.createElement('div');
    note.className = 'pick-list-cell pick-list-col-note pick-list-item-note';
    if (shouldReplaceNoteWithProgress) {
      note.classList.add('pick-list-item-note--pick-progress');
      note.appendChild(pickProgress);
    } else {
      note.textContent = noteText;
    }

    const action = document.createElement('div');
    action.className = 'pick-list-cell pick-list-col-action pick-list-item-action';
    if (!qcModeEnabled) {
      if (isPrintablePickListType(row.typeRaw || row.type) || isRework) {
        action.appendChild(createGettingLowButton(row));
      }
      action.appendChild(createAwaitingToggleButton(row.sku));
    }

    item.appendChild(main);
    item.appendChild(location);
    item.appendChild(note);
    item.appendChild(action);

    if (pickerModeEnabled) {
      syncPickedRowState(rowKey, item, pickedCheckbox, pickProgress, requiredPickCount);
      item.addEventListener('click', (event) => {
        if (event.target.closest('.pick-list-item-action, .pick-list-picked-toggle')) {
          return;
        }
        togglePickedRowState(rowKey, item, pickedCheckbox, pickProgress, requiredPickCount, row);
      });
    }

    list.appendChild(item);
  });

  container.appendChild(list);
}

function createSection(title, rows, emptyText, line = null) {
  const section = document.createElement('section');
  section.className = 'pick-list-section';

  const heading = document.createElement('h4');
  heading.textContent = title;
  section.appendChild(heading);

  const content = document.createElement('div');
  section.appendChild(content);

  renderRows(content, rows, emptyText, title, line);
  return section;
}

function renderLineCards(lineItems) {
  const container = document.getElementById('pickListLineItems');
  container.innerHTML = '';

  const wholesaleWarningCard = createWholesaleOrderWarningCard();
  if (wholesaleWarningCard) container.appendChild(wholesaleWarningCard);

  if (!lineItems || lineItems.length === 0) {
    const empty = document.createElement('p');
    empty.className = 'pick-list-empty';
    empty.textContent = 'No SKU line items found on this order.';
    container.appendChild(empty);
    return;
  }

  if (pickerModeEnabled && pickerVariantProgressNeedsReview) {
    const note = document.createElement('p');
    note.className = 'pick-variant-progress-note';
    note.textContent = 'Recheck each HYP-AR colour separately. Previous picking counts were saved against the shared SKU.';
    container.appendChild(note);
  }

  let previousBundleGroupId = '';

  lineItems.forEach((line, index) => {
    const bundleGroupId = String(line.bundleGroupId || '').trim();
    const bundleGroupTitle = String(line.bundleGroupTitle || '').trim();
    const bundleGroupQty = Number(line.bundleGroupQuantity) || null;
    const hasFollowingItem = index < lineItems.length - 1;
    const nextBundleGroupId = String(lineItems[index + 1]?.bundleGroupId || '').trim();

    if (bundleGroupId && bundleGroupId !== previousBundleGroupId) {
      const bundleMarker = document.createElement('div');
      bundleMarker.className = 'pick-list-bundle-marker';
      const bundleLabel = bundleGroupTitle ? `Bundle: ${bundleGroupTitle}` : 'Bundle';
      bundleMarker.textContent = bundleGroupQty ? `${bundleLabel} x${bundleGroupQty}` : bundleLabel;
      container.appendChild(bundleMarker);
    }

    const card = document.createElement('article');
    card.className = 'pick-list-card';
    const typeClassName = getLineTypeClass(line.lineType);
    if (typeClassName) {
      card.classList.add(typeClassName);
    }
    if (bundleGroupId) {
      card.classList.add('pick-list-card--bundled');
    }
    const awaitingPartsQty = getAwaitingPartsQty(line.sku);
    if (awaitingPartsQty > 0) {
      card.classList.add('pick-list-card--awaiting-parts');
    }

    const header = document.createElement('header');
    header.className = 'pick-list-card-header';
    const title = document.createElement('h3');
    appendSkuWithPickType(title, `${line.sku} x${line.quantity}`, line.pickType || line.lineType);
    const subtitle = document.createElement('p');
    subtitle.textContent = `${line.title || ''}${line.variantTitle ? ` - ${line.variantTitle}` : ''}`;
    header.appendChild(title);
    header.appendChild(subtitle);
    if (bundleGroupId) {
      const bundleMeta = document.createElement('p');
      bundleMeta.className = 'pick-list-card-bundle-meta';
      bundleMeta.textContent = bundleGroupQty
        ? `Bundle item (${bundleGroupQty} item bundle)`
        : 'Bundle item';
      header.appendChild(bundleMeta);
    }
    if (awaitingPartsQty > 0) {
      const awaitingPartsMeta = document.createElement('p');
      awaitingPartsMeta.className = 'pick-list-card-awaiting-meta';
      awaitingPartsMeta.textContent = awaitingPartsQty > 1
        ? `Marked as awaiting parts x${awaitingPartsQty}`
        : 'Marked as awaiting parts';
      header.appendChild(awaitingPartsMeta);
    }

    card.appendChild(header);
    if (Array.isArray(line.mustPick) && line.mustPick.length > 0) {
      card.appendChild(createSection('Must Pick', line.mustPick, 'No pick-required SKUs.', line));
    }
    if (!pickerModeEnabled && Array.isArray(line.deskItems) && line.deskItems.length > 0) {
      card.appendChild(createSection('Desk Items (List Only)', line.deskItems, 'No desk items.', line));
    }
    if (Array.isArray(line.reviewItems) && line.reviewItems.length > 0) {
      card.appendChild(createSection('Needs Review', line.reviewItems, 'No review items.', line));
    }

    container.appendChild(card);

    if (bundleGroupId && bundleGroupId !== nextBundleGroupId && hasFollowingItem) {
      const bundleEndDivider = document.createElement('div');
      bundleEndDivider.className = 'pick-list-bundle-end-divider';
      bundleEndDivider.textContent = 'End Bundle';
      container.appendChild(bundleEndDivider);
    }

    previousBundleGroupId = bundleGroupId;
    if (!bundleGroupId) {
      previousBundleGroupId = '';
    }
  });
}

function getRenderedPickerRowKeys(lineItems = lastRenderedLineItems) {
  const rowKeys = [];

  (lineItems || []).forEach((line) => {
    [
      ['Must Pick', line?.mustPick],
      ['Needs Review', line?.reviewItems],
    ].forEach(([sectionTitle, rows]) => {
      if (!Array.isArray(rows) || rows.length === 0) return;
      [...rows].sort(comparePickLocation).forEach((row, rowIndex) => {
        rowKeys.push({
          key: getPickRowKey(row, sectionTitle, rowIndex, line),
          legacyKey: getPickRowKey(row, sectionTitle, rowIndex),
        });
      });
    });
  });

  return rowKeys;
}

function prunePickedRowCountsToRenderedRows() {
  if (!pickerModeEnabled || !hasRenderedPickList || !currentOrderBarcode) return;

  const rowKeys = getRenderedPickerRowKeys();
  const renderedKeys = new Set(rowKeys.map((row) => row.key));
  const legacyTargets = new Map();
  rowKeys.forEach(({ key, legacyKey }) => {
    if (key === legacyKey) return;
    if (!legacyTargets.has(legacyKey)) legacyTargets.set(legacyKey, new Set());
    legacyTargets.get(legacyKey).add(key);
  });
  let changed = false;

  legacyTargets.forEach((targets, legacyKey) => {
    const count = currentPickedRowCounts.get(legacyKey);
    if (!(count > 0)) return;
    if (targets.size === 1) {
      const [key] = targets;
      if (!currentPickedRowCounts.has(key)) currentPickedRowCounts.set(key, count);
    } else {
      pickerVariantProgressNeedsReview = true;
    }
    changed = true;
  });

  Array.from(currentPickedRowCounts.keys()).forEach((rowKey) => {
    if (renderedKeys.has(rowKey)) return;
    currentPickedRowCounts.delete(rowKey);
    changed = true;
  });

  if (changed) {
    schedulePickedRowCountsSave();
  }
}

function normalizeVerifyCode(value) {
  return String(value || '').trim().toUpperCase();
}

function expandVerifyCodeVariants(value) {
  const raw = normalizeVerifyCode(value);
  if (!raw) return [];

  const variants = new Set([raw]);
  const noSpaces = raw.replace(/\s+/g, '');
  if (noSpaces) variants.add(noSpaces);

  const alnum = noSpaces.replace(/[^A-Z0-9]/g, '');
  if (alnum) {
    variants.add(alnum);
    const alnumNoLeadingZeros = alnum.replace(/^0+/, '');
    if (alnumNoLeadingZeros) variants.add(alnumNoLeadingZeros);
  }

  const digits = raw.replace(/\D/g, '');
  if (digits) {
    variants.add(digits);
    const digitsNoLeadingZeros = digits.replace(/^0+/, '');
    if (digitsNoLeadingZeros) variants.add(digitsNoLeadingZeros);
  }

  return Array.from(variants).filter(Boolean);
}

function getVerifyAudioContext() {
  const AudioCtx = window.AudioContext || window.webkitAudioContext;
  if (!AudioCtx) return null;

  if (!verifyAudioContext) {
    verifyAudioContext = new AudioCtx();
  }

  if (verifyAudioContext.state === 'suspended') {
    verifyAudioContext.resume().catch(() => {});
  }

  return verifyAudioContext;
}

function playVerifyTone(ctx, options = {}) {
  const {
    startOffset = 0,
    frequency = 650,
    endFrequency = 850,
    duration = 0.1,
    gain = 0.03,
    type = 'sine',
  } = options;

  const oscillator = ctx.createOscillator();
  const volume = ctx.createGain();
  const startAt = ctx.currentTime + startOffset;
  const endAt = startAt + duration;

  oscillator.type = type;
  oscillator.frequency.setValueAtTime(Math.max(1, frequency), startAt);
  oscillator.frequency.exponentialRampToValueAtTime(Math.max(1, endFrequency), endAt);

  volume.gain.setValueAtTime(Math.max(0.0001, gain), startAt);
  volume.gain.exponentialRampToValueAtTime(0.0001, endAt);

  oscillator.connect(volume).connect(ctx.destination);
  oscillator.start(startAt);
  oscillator.stop(endAt);
}

function playVerifyScanSound() {
  const ctx = getVerifyAudioContext();
  if (!ctx) return;

  playVerifyTone(ctx, {
    frequency: 620,
    endFrequency: 900,
    duration: 0.09,
    gain: 0.028,
    type: 'sine',
  });
}

function playVerifyCompleteSound() {
  const ctx = getVerifyAudioContext();
  if (!ctx) return;

  playVerifyTone(ctx, {
    startOffset: 0,
    frequency: 620,
    endFrequency: 760,
    duration: 0.11,
    gain: 0.032,
    type: 'triangle',
  });
  playVerifyTone(ctx, {
    startOffset: 0.12,
    frequency: 760,
    endFrequency: 980,
    duration: 0.11,
    gain: 0.032,
    type: 'triangle',
  });
  playVerifyTone(ctx, {
    startOffset: 0.24,
    frequency: 980,
    endFrequency: 1240,
    duration: 0.15,
    gain: 0.036,
    type: 'triangle',
  });
}

function playVerifyErrorSound() {
  const ctx = getVerifyAudioContext();
  if (!ctx) return;

  playVerifyTone(ctx, {
    startOffset: 0,
    frequency: 380,
    endFrequency: 220,
    duration: 0.12,
    gain: 0.034,
    type: 'sawtooth',
  });
  playVerifyTone(ctx, {
    startOffset: 0.14,
    frequency: 250,
    endFrequency: 140,
    duration: 0.16,
    gain: 0.03,
    type: 'sawtooth',
  });
}

function showWorkflowBlockedWarning(message = '') {
  playVerifyErrorSound();
  setStatus(message || 'This order cannot be picked or built.', 'error');
}

function buildVerifyState(orderItems, initialProgressByItemKey = null) {
  const grouped = new Map();
  const bundleOrder = new Map();

  const modeItems = wholesaleModeEnabled ? getBuilderOrderItems(orderItems || []) : (orderItems || []);
  modeItems.forEach((item, index) => {
    const sku = String(item?.sku || '').trim();
    const upc = String(item?.upc || '').trim();
    const rawQty = Number(item?.quantity);
    const qty = Number.isFinite(rawQty) && rawQty > 0 ? rawQty : 1;
    const bundleGroupId = String(item?.bundleGroup?.id || '').trim();
    const bundleGroupTitle = String(item?.bundleGroup?.title || '').trim();
    const bundleGroupQuantity = Number(item?.bundleGroup?.quantity) || null;

    const nameBase = String(item?.title || '').trim();
    const variantTitle = String(item?.variantTitle || '').trim();
    const productName = variantTitle ? `${nameBase} - ${variantTitle}` : nameBase;
    const lineValueAmount = Number(item?.priceAmount || 0);
    const lineValueCurrency = String(item?.priceCurrency || '').trim().toUpperCase();
    const requiresRegRemoval = isHpaTankWarningSku(sku);
    const pickRows = findPickRowsForOrderItem(item);
    const imageUrl = normalizeImageUrl(item?.imageUrl);
    const imageAltText = String(item?.imageAltText || '').trim();

    const normalizedSku = normalizeVerifyCode(sku);
    const normalizedUpc = normalizeVerifyCode(upc);
    const lineStableId = String(item?.id || '').trim() || `ORDER_ITEM_${index + 1}`;
    const isWholesaleBundle = (wholesaleModeEnabled || qcModeEnabled) && Boolean(bundleGroupId);
    // Keep no-SKU rows separate even if UPC matches, so duplicate UPC items
    // are verified one item at a time.
    const legacyRowBaseKey = normalizedSku ? `SKU:${normalizedSku}` : `LINE:${lineStableId}`;
    const variantKey = normalizedSku ? getHypArVariantKey(item) : '';
    const rowBaseKey = variantKey ? `${legacyRowBaseKey}::VARIANT:${variantKey}` : legacyRowBaseKey;
    const legacyProgressKey = `${bundleGroupId ? `bundle:${bundleGroupId}` : 'ungrouped'}::${legacyRowBaseKey}`;
    const key = isWholesaleBundle
      ? `bundle:${bundleGroupId}`
      : `${bundleGroupId ? `bundle:${bundleGroupId}` : 'ungrouped'}::${rowBaseKey}`;

    if (bundleGroupId && !bundleOrder.has(bundleGroupId)) {
      bundleOrder.set(bundleGroupId, index);
    }

    if (!grouped.has(key)) {
      grouped.set(key, {
        key,
        sku: isWholesaleBundle ? 'Bundle' : (sku || '(No SKU)'),
        upc: isWholesaleBundle ? '' : upc,
        productName: isWholesaleBundle
          ? (bundleGroupTitle ? `Bundle: ${bundleGroupTitle}` : 'Bundle adapter')
          : (productName || sku || upc || `Item ${index + 1}`),
        productTitle: nameBase || sku || upc || `Item ${index + 1}`,
        variantTitle: isWholesaleBundle ? '' : variantTitle,
        variantId: isWholesaleBundle ? '' : String(item.variantId || '').trim(),
        legacyProgressKey: !isWholesaleBundle && variantKey ? legacyProgressKey : '',
        bundleGroupId,
        bundleGroupTitle,
        bundleGroupQuantity,
        isWholesaleBundle,
        bundleItemCount: 0,
        bundleParts: [],
        imageUrl,
        imageAltText,
        sortIndex: index,
        requiredQty: 0,
        scannedQty: 0,
        passedQty: 0,
        failedQty: 0,
        codes: new Set(),
        totalValueAmount: 0,
        unitValueAmount: 0,
        valueCurrency: lineValueCurrency || 'GBP',
        requiresRegRemoval: false,
        isHypArReceiver: false,
        pickRows: [],
      });
    }

    const row = grouped.get(key);
    row.requiresRegRemoval = row.requiresRegRemoval || requiresRegRemoval;
    row.isHypArReceiver = row.isHypArReceiver || item.isHypArReceiver === true;
    mergeVerifyPickRows(row, pickRows);
    if (!row.imageUrl && imageUrl) {
      row.imageUrl = imageUrl;
      row.imageAltText = imageAltText || productName || sku || '';
    }
    row.sortIndex = Math.min(row.sortIndex, index);
    if (Number.isFinite(lineValueAmount) && lineValueAmount > 0) {
      row.totalValueAmount += lineValueAmount;
    }
    if (!row.valueCurrency && lineValueCurrency) {
      row.valueCurrency = lineValueCurrency;
    }
    if (isWholesaleBundle) {
      row.bundleItemCount += 1;
      row.bundleParts.push({
        sku: sku || '(No SKU)',
        productName: productName || sku || upc || `Item ${index + 1}`,
        quantity: qty,
        imageUrl,
        imageAltText,
      });
      row.requiredQty = Math.max(
        row.requiredQty,
        Math.max(1, Number(bundleGroupQuantity) || 1)
      );
      return;
    }

    row.requiredQty += qty;
    expandVerifyCodeVariants(normalizedSku).forEach((code) => row.codes.add(code));
    expandVerifyCodeVariants(normalizedUpc).forEach((code) => row.codes.add(code));
  });

  let builtVerifyRows = Array.from(grouped.values());
  if (wholesaleModeEnabled || qcModeEnabled) {
    builtVerifyRows = builtVerifyRows.filter((row) => (
      wholesaleModeEnabled
        ? row.pickRows.some(isBuilderEligiblePickRow)
        : hasBuilderRackedPickRow(row) || row.isHypArReceiver
    ));
  }
  builtVerifyRows.forEach(annotateBuilderQcFailReasons);

  verifyItems = builtVerifyRows.sort((a, b) => {
    if (wholesaleModeEnabled || qcModeEnabled) {
      return compareQcWholesaleRows(a, b);
    }

    const aGroupSort = a.bundleGroupId ? (bundleOrder.get(a.bundleGroupId) ?? a.sortIndex) : a.sortIndex;
    const bGroupSort = b.bundleGroupId ? (bundleOrder.get(b.bundleGroupId) ?? b.sortIndex) : b.sortIndex;

    if (aGroupSort !== bGroupSort) {
      return aGroupSort - bGroupSort;
    }

    if (a.bundleGroupId !== b.bundleGroupId) {
      if (a.bundleGroupId && !b.bundleGroupId) return -1;
      if (!a.bundleGroupId && b.bundleGroupId) return 1;
    }

    const skuDiff = a.sku.localeCompare(b.sku);
    if (skuDiff !== 0) return skuDiff;

    const nameDiff = a.productName.localeCompare(b.productName);
    if (nameDiff !== 0) return nameDiff;

    return a.sortIndex - b.sortIndex;
  });

  verifyItems.forEach((row) => {
    const requiredQty = Math.max(1, Number(row.requiredQty) || 1);
    row.unitValueAmount = row.totalValueAmount > 0
      ? Number((row.totalValueAmount / requiredQty).toFixed(4))
      : 0;
    row.valueCurrency = String(row.valueCurrency || 'GBP').trim().toUpperCase() || 'GBP';
  });
  verifyCodeIndex = new Map();

  verifyItems.forEach((row) => {
    row.codes.forEach((code) => {
      if (!verifyCodeIndex.has(code)) {
        verifyCodeIndex.set(code, []);
      }
      verifyCodeIndex.get(code).push(row);
    });
  });

  if (initialProgressByItemKey && typeof initialProgressByItemKey === 'object') {
    const legacyTargets = new Map();
    verifyItems.forEach((row) => {
      if (!row.legacyProgressKey) return;
      legacyTargets.set(row.legacyProgressKey, (legacyTargets.get(row.legacyProgressKey) || 0) + 1);
    });
    verifyItems.forEach((row) => {
      let persistedValue = initialProgressByItemKey[row.key];
      if (persistedValue == null && row.legacyProgressKey) {
        const legacyValue = initialProgressByItemKey[row.legacyProgressKey];
        if (legacyTargets.get(row.legacyProgressKey) === 1) {
          persistedValue = legacyValue;
        } else {
          const counts = qcModeEnabled
            ? normalizeQcProgressCounts(legacyValue, row.requiredQty)
            : { passedQty: Number(legacyValue) || 0, failedQty: 0 };
          row.variantProgressNeedsReview = counts.passedQty + counts.failedQty > 0;
        }
      }
      if (qcModeEnabled) {
        const persisted = normalizeQcProgressCounts(persistedValue, row.requiredQty);
        row.passedQty = persisted.passedQty;
        row.failedQty = persisted.failedQty;
        row.scannedQty = persisted.passedQty + persisted.failedQty;
        return;
      }

      const persisted = Number(persistedValue);
      if (!Number.isFinite(persisted)) return;
      row.scannedQty = Math.max(0, Math.min(row.requiredQty, Math.floor(persisted)));
    });
  }
}

function normalizeQcProgressCounts(value, requiredQty) {
  const maxQty = Math.max(1, Math.floor(Number(requiredQty) || 1));
  const source = value && typeof value === 'object' ? value : {};
  const passedQty = Math.max(0, Math.floor(Number(source.passedQty) || 0));
  const failedQty = Math.max(0, Math.floor(Number(source.failedQty) || 0));
  const clampedPassedQty = Math.min(maxQty, passedQty);
  const remainingAfterPasses = Math.max(0, maxQty - clampedPassedQty);

  return {
    passedQty: clampedPassedQty,
    failedQty: Math.min(remainingAfterPasses, failedQty),
  };
}

function getVerifyTotals() {
  const totals = verifyItems.reduce((acc, row) => {
    acc.required += row.requiredQty;
    acc.scanned += row.scannedQty;
    return acc;
  }, { required: 0, scanned: 0 });

  totals.isComplete = totals.required > 0 && totals.scanned >= totals.required;
  return totals;
}

function getQcRowPassedQty(row) {
  return Math.max(0, Math.floor(Number(row?.passedQty) || 0));
}

function getQcRowFailedQty(row) {
  return Math.max(0, Math.floor(Number(row?.failedQty) || 0));
}

function getQcRowCheckedQty(row) {
  return getQcRowPassedQty(row) + getQcRowFailedQty(row);
}

function isQcRowComplete(row) {
  return getQcRowCheckedQty(row) >= Math.max(1, Number(row?.requiredQty) || 1);
}

function getQcTotals() {
  const totals = verifyItems.reduce((acc, row) => {
    const requiredQty = Math.max(1, Math.floor(Number(row.requiredQty) || 1));
    const passedQty = getQcRowPassedQty(row);
    const failedQty = getQcRowFailedQty(row);
    acc.required += requiredQty;
    acc.passed += passedQty;
    acc.failed += failedQty;
    acc.checked += Math.min(requiredQty, passedQty + failedQty);
    return acc;
  }, {
    required: 0,
    passed: 0,
    failed: 0,
    checked: 0,
  });

  totals.remaining = Math.max(0, totals.required - totals.checked);
  totals.isComplete = totals.required > 0 && totals.checked >= totals.required;
  return totals;
}

function getVerificationModeTitle() {
  if (qcModeEnabled) return 'QC Check';
  return wholesaleModeEnabled ? 'Builder Mode' : 'Verify Order';
}

function getVerificationVerb() {
  if (qcModeEnabled) return 'QC Passed';
  return wholesaleModeEnabled ? 'Built' : 'Scanned';
}

function getManualVerificationVerb() {
  if (qcModeEnabled) return 'QC pass';
  return wholesaleModeEnabled ? 'Manual build' : 'Manual scan';
}

function getVerificationIncrementLabel(row, complete) {
  if (complete) {
    if (qcModeEnabled) return 'Checked';
    return wholesaleModeEnabled ? 'Built' : 'Complete';
  }
  if (qcModeEnabled) {
    return 'Pass +1';
  }
  if (wholesaleModeEnabled) {
    return 'Build +1';
  }
  if (!row?.codes || row.codes.size <= 0) {
    return 'Mark +1';
  }
  return 'Scan +1';
}

async function fetchShippingJson(url, options = {}) {
  const response = await fetch(url, {
    ...options,
    headers: {
      'Content-Type': 'application/json',
      ...(options.headers || {}),
    },
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok || !data.success) {
    const err = new Error(data.error || 'Shipping request failed');
    err.data = data;
    throw err;
  }
  return data;
}

async function loadVerifyShippingLookup() {
  if (!shouldShowVerifyShippingPanel() || shippingLookupInFlight) return;
  const barcode = String(currentOrderBarcode || '').trim().toUpperCase();
  if (!barcode) return;

  if (shippingPanelState.barcode !== barcode) {
    resetShippingPanelState(barcode);
  }

  if (shippingPanelState.status !== 'idle') return;

  const requestToken = shippingRequestToken + 1;
  shippingRequestToken = requestToken;
  shippingLookupInFlight = true;
  setShippingPanelState({ status: 'loading_lookup', error: '', actionLoading: 'lookup' });
  renderVerifyShippingModal();
  renderCurrentOrderSection();

  try {
    const data = await fetchShippingJson('/api/pick-list/shipping/lookup', {
      method: 'POST',
      body: JSON.stringify({ barcode }),
    });
    if (requestToken !== shippingRequestToken) return;

    const existingLabels = Array.isArray(data.existingLabels) ? data.existingLabels : [];
    const existingLabel = existingLabels.find((label) => !isShippingLabelVoided(label)) || existingLabels[0] || null;
    const packageDefaults = data.shipment ? getShippingPackageStateFromShipment(data.shipment) : {};
    const packageTypes = Array.isArray(data.packageTypes) ? data.packageTypes : [];
    const packageTypesAttempts = Array.isArray(data.packageTypesAttempts) ? data.packageTypesAttempts : [];
    const packageTypeDefaults = data.shipment
      ? {
          packageTypes,
          packageTypesError: data.packageTypesError || '',
          packageTypesAttempts,
          selectedPackageCode: getPreferredSelectedPackageCode(data.shipment, packageTypes, packageDefaults.packages)
            || packageDefaults.selectedPackageCode
            || '',
        }
      : {
          packageTypes: [],
          packageTypesError: data.packageTypesError || '',
          packageTypesAttempts,
          selectedPackageCode: '',
        };
    if (!data.payment?.canShip) {
      setShippingPanelState({
        status: 'payment_blocked',
        actionLoading: '',
        orderNumber: data.orderNumber || currentOrderNumber,
        payment: data.payment || null,
        attemptedIdentifiers: data.attemptedIdentifiers || [],
        packageTypesAttempts,
      });
    } else if (existingLabel?.labelId && !isShippingLabelVoided(existingLabel)) {
      setShippingPanelState({
        status: 'purchased',
        actionLoading: '',
        orderNumber: data.orderNumber || currentOrderNumber,
        payment: data.payment || null,
        shipment: data.shipment || null,
        selectedAttemptLabel: data.selectedAttemptLabel || '',
        attemptedIdentifiers: data.attemptedIdentifiers || [],
        attemptedQueries: data.attemptedQueries || [],
        label: existingLabel,
        reusedExistingLabel: true,
        ...packageDefaults,
        ...packageTypeDefaults,
      });
    } else if (existingLabel?.labelId && data.shipmentFound && data.shipment) {
      setShippingPanelState({
        status: 'shipment_found',
        actionLoading: '',
        orderNumber: data.orderNumber || currentOrderNumber,
        payment: data.payment || null,
        shipment: data.shipment,
        selectedAttemptLabel: data.selectedAttemptLabel || '',
        attemptedIdentifiers: data.attemptedIdentifiers || [],
        attemptedQueries: data.attemptedQueries || [],
        label: existingLabel,
        reusedExistingLabel: false,
        ...packageDefaults,
        ...packageTypeDefaults,
      });
    } else if (data.shipmentFound && data.shipment) {
      setShippingPanelState({
        status: 'shipment_found',
        actionLoading: '',
        orderNumber: data.orderNumber || currentOrderNumber,
        payment: data.payment || null,
        shipment: data.shipment,
        selectedAttemptLabel: data.selectedAttemptLabel || '',
        attemptedIdentifiers: data.attemptedIdentifiers || [],
        attemptedQueries: data.attemptedQueries || [],
        ...packageDefaults,
        ...packageTypeDefaults,
      });
    } else {
      setShippingPanelState({
        status: 'no_shipment',
        actionLoading: '',
        orderNumber: data.orderNumber || currentOrderNumber,
        payment: data.payment || null,
        shipment: null,
        selectedAttemptLabel: data.selectedAttemptLabel || '',
        attemptedIdentifiers: data.attemptedIdentifiers || [],
        attemptedQueries: data.attemptedQueries || [],
        packageTypes: [],
        packageTypesError: data.packageTypesError || '',
        packageTypesAttempts,
        selectedPackageCode: '',
      });
    }
  } catch (err) {
    if (requestToken !== shippingRequestToken) return;
    setShippingPanelState({
      status: 'error',
      actionLoading: '',
      error: err.message || 'Failed to load shipping details',
      payment: err.data?.payment || shippingPanelState.payment,
      label: err.data?.label || shippingPanelState.label,
    });
  } finally {
    if (requestToken === shippingRequestToken) {
      shippingLookupInFlight = false;
      renderVerifyShippingModal();
      renderCurrentOrderSection();
      queueVerifyShippingRateRefresh({ force: true, delay: 0 });
    }
  }
}

async function rateVerifyShippingShipment({ automatic = false, force = false } = {}) {
  if (shippingPanelState.actionLoading || loading) return;
  const shipmentId = String(shippingPanelState.shipment?.shipmentId || '').trim();
  const rateInputSignature = getShippingRateInputSignature();
  if (!force && rateInputSignature && shippingPanelState.status === 'rates' && shippingPanelState.rateInputSignature === rateInputSignature) {
    return;
  }
  if (!shipmentId) {
    if (!automatic) setStatus('No ShipStation shipment selected.', 'error');
    return;
  }
  const packages = getNormalizedShippingPackages();
  if (packages.length !== getShippingPackageRows().length) {
    if (!automatic) setStatus('Enter valid weights and package sizes for every package.', 'error');
    return;
  }
  const weightGrams = packages.reduce((sum, pkg) => sum + Math.max(1, Number(pkg.weightGrams) || 1), 0);
  const packageDimensions = packages[0]?.packageDimensions || null;
  const rateRequestBody = {
    barcode: currentOrderBarcode,
    shipmentId,
    weightGrams,
    packageDimensions,
    packages,
    packageCode: shouldShowShippingPackageTypeSelector()
      ? normalizeShippingPackageCode(shippingPanelState.selectedPackageCode)
      : '',
  };
  console.log('[Shipping rate check] Sending rates request', {
    request: rateRequestBody,
    shipStationOrderValue: getShipStationOrderValueTotal(),
    shipStationValueContext: buildShipStationValueContext(),
    packageRows: getShippingPackageRows().map((row, index) => ({
      index,
      weightGrams: row.weightGrams,
      packagePresetKey: row.packagePresetKey,
      packageDimensions: getShippingPackageRowDimensions(row),
      itemUnitIds: row.itemUnitIds || [],
      insuranceValue: getShippingPackageInsuranceValue(row),
    })),
    allocationRows: getShippingAllocationRows().map((row) => ({
      rowKey: row.rowKey,
      skuLabel: row.skuLabel,
      productLabel: row.productLabel,
      requiredQty: row.requiredQty,
      unitValueAmount: row.unitValueAmount,
      valueCurrency: row.valueCurrency,
    })),
    shipStationProducts: shippingPanelState.shipment?.products || [],
  });

  setShippingPanelState({ actionLoading: 'rates', error: '', rateDiagnostics: null });
  renderVerifyShippingModal();
  renderCurrentOrderSection();

  try {
    const data = await fetchShippingJson('/api/pick-list/shipping/rates', {
      method: 'POST',
      body: JSON.stringify(rateRequestBody),
    });
    const rates = Array.isArray(data.rates) ? data.rates : [];
    setShippingPanelState({
      status: 'rates',
      actionLoading: '',
      payment: data.payment || shippingPanelState.payment,
      shipment: data.shipment || shippingPanelState.shipment,
      rates,
      selectedQuoteId: rates[0]?.quoteId || '',
      expiresAt: data.expiresAt || '',
      noRateReason: data.noRateReason || '',
      rateDiagnostics: data.rateDiagnostics || null,
      rateInputSignature,
    });
  } catch (err) {
    setShippingPanelState({
      status: err.data?.rateError ? 'shipment_found' : shippingPanelState.status,
      actionLoading: '',
      error: err.message || 'Failed to check shipping rates',
      payment: err.data?.payment || shippingPanelState.payment,
      shipment: err.data?.shipment || shippingPanelState.shipment,
      rates: [],
      selectedQuoteId: '',
      expiresAt: '',
      noRateReason: '',
      rateDiagnostics: err.data?.rateDiagnostics || null,
      rateInputSignature: '',
    });
    setStatus(`Shipping error: ${err.message}`, 'error');
  } finally {
    renderVerifyShippingModal();
    renderCurrentOrderSection();
  }
}

async function buyVerifyShippingLabel() {
  if (shippingPanelState.actionLoading || loading) return;
  if (!canBuyShippingLabelForCurrentOrder()) {
    setStatus(getShippingPurchaseLockedMessage(), 'error');
    return;
  }
  const rate = getSelectedShippingRate();
  if (!rate?.quoteId) {
    setStatus('Select a shipping rate first.', 'error');
    return;
  }

  setShippingPanelState({ actionLoading: 'buy', error: '' });
  renderVerifyShippingModal();
  renderCurrentOrderSection();
  setStatus('Buying ShipStation label...', 'info');

  try {
    const data = await fetchShippingJson('/api/pick-list/shipping/labels', {
      method: 'POST',
      body: JSON.stringify({ quoteId: rate.quoteId }),
    });
    const label = data.label || null;
    document.dispatchEvent(new Event('order-summary:refresh'));
    setShippingPanelState({
      status: 'purchased',
      actionLoading: '',
      payment: data.payment || shippingPanelState.payment,
      label,
      reusedExistingLabel: Boolean(data.reusedExistingLabel),
    });

    if (label?.printStatus === 'error') {
      setStatus(`Label bought, but printing failed: ${label.printError || 'PrintNode error'}`, 'error');
    } else if (data.reusedExistingLabel) {
      setStatus('Existing ShipStation label found. No new label was bought.', 'info');
    } else {
      setStatus('Label bought and sent to PrintNode.', 'success');
      closeVerifyShippingModal();
    }
  } catch (err) {
    setShippingPanelState({
      actionLoading: '',
      error: err.message || 'Failed to buy shipping label',
      payment: err.data?.payment || shippingPanelState.payment,
      label: err.data?.label || shippingPanelState.label,
    });
    setStatus(`Shipping error: ${err.message}`, 'error');
  } finally {
    renderVerifyShippingModal();
    renderCurrentOrderSection();
  }
}

async function retryVerifyShippingLabelPrint() {
  if (shippingPanelState.actionLoading || loading) return;
  const labelId = String(shippingPanelState.label?.labelId || '').trim();
  if (!labelId) {
    setStatus('No purchased label to print.', 'error');
    return;
  }

  setShippingPanelState({ actionLoading: 'print', error: '' });
  renderVerifyShippingModal();
  renderCurrentOrderSection();
  setStatus('Sending label to PrintNode...', 'info');

  try {
    const data = await fetchShippingJson(`/api/pick-list/shipping/labels/${encodeURIComponent(labelId)}/print`, {
      method: 'POST',
      body: JSON.stringify({}),
    });
    setShippingPanelState({
      actionLoading: '',
      label: data.label || shippingPanelState.label,
    });
    setStatus('Label sent to PrintNode.', 'success');
  } catch (err) {
    setShippingPanelState({
      actionLoading: '',
      error: err.message || 'Failed to print label',
      label: err.data?.label || shippingPanelState.label,
    });
    setStatus(`Print error: ${err.message}`, 'error');
  } finally {
    renderVerifyShippingModal();
    renderCurrentOrderSection();
  }
}

async function voidVerifyShippingLabel() {
  if (shippingPanelState.actionLoading || loading) return;
  const labelId = String(shippingPanelState.label?.labelId || '').trim();
  if (!labelId || isShippingLabelVoided()) {
    setStatus('No active shipping label to void.', 'error');
    return;
  }

  const confirmed = window.confirm('Void this ShipStation label? You will need to check rates and buy a new label before shipping.');
  if (!confirmed) return;

  setShippingPanelState({ actionLoading: 'void', error: '' });
  renderVerifyShippingModal();
  renderCurrentOrderSection();
  setStatus('Voiding ShipStation label...', 'info');

  try {
    const data = await fetchShippingJson(`/api/pick-list/shipping/labels/${encodeURIComponent(labelId)}/void`, {
      method: 'POST',
      body: JSON.stringify({}),
    });
    setShippingPanelState({
      status: 'shipment_found',
      actionLoading: '',
      label: data.label || { ...shippingPanelState.label, status: 'voided' },
      reusedExistingLabel: false,
      rates: [],
      selectedQuoteId: '',
      expiresAt: '',
      noRateReason: '',
    });
    setStatus('ShipStation label voided. Check rates again before buying a replacement label.', 'success');
  } catch (err) {
    setShippingPanelState({
      actionLoading: '',
      error: err.message || 'Failed to void shipping label',
      label: err.data?.label || shippingPanelState.label,
    });
    setStatus(`Void error: ${err.message}`, 'error');
  } finally {
    renderVerifyShippingModal();
    renderCurrentOrderSection();
  }
}

function appendShippingDetail(container, label, value) {
  if (!value) return;
  const item = document.createElement('div');
  item.className = 'pick-shipping-detail';

  const labelEl = document.createElement('span');
  labelEl.textContent = label;

  const valueEl = document.createElement('strong');
  valueEl.textContent = value;

  item.appendChild(labelEl);
  item.appendChild(valueEl);
  container.appendChild(item);
}

function renderShippingShipmentDetails(container) {
  const shipment = shippingPanelState.shipment;
  if (!shipment) return;

  const details = document.createElement('div');
  details.className = 'pick-shipping-details';
  appendShippingDetail(details, 'Selected Service', formatShippingServiceCode(shipment.serviceCode));
  appendShippingDetail(details, 'Requested Service', formatRequestedShippingService(shipment));
  appendShippingDetail(details, 'Confirmation', formatShippingConfirmation(shipment.confirmation));
  appendShippingDetail(details, 'Insurance', formatShippingInsurance(shipment));
  appendShippingDetail(details, 'Total / Total Paid', getShipStationOrderValueSummary(shipment));
  container.appendChild(details);
}

function renderShippingPackageAllocationControls(packageRows) {
  const allocationRows = getShippingAllocationRows();
  if (packageRows.length <= 1 || !allocationRows.length) return null;

  const section = document.createElement('section');
  section.className = 'pick-shipping-allocation';

  const head = document.createElement('div');
  head.className = 'pick-shipping-allocation__head';
  const title = document.createElement('strong');
  title.textContent = 'Package contents';
  head.appendChild(title);

  const valueSummary = document.createElement('div');
  valueSummary.className = 'pick-shipping-allocation__values';
  packageRows.forEach((row, index) => {
    const insuranceValue = getShippingPackageInsuranceValue(row);
    const value = document.createElement('span');
    value.textContent = insuranceValue.amount > 0
      ? `P${index + 1}: ${formatShippingMoney(insuranceValue.amount, insuranceValue.currency)}`
      : `P${index + 1}: no value`;
    valueSummary.appendChild(value);
  });
  head.appendChild(valueSummary);
  section.appendChild(head);

  const grid = document.createElement('div');
  grid.className = 'pick-shipping-allocation-grid';
  grid.style.gridTemplateColumns = `minmax(190px, 1fr) 54px repeat(${packageRows.length}, minmax(64px, 82px))`;

  ['SKU / item', 'Total', ...packageRows.map((_, index) => `P${index + 1}`)].forEach((label) => {
    const cell = document.createElement('div');
    cell.className = 'pick-shipping-allocation-cell pick-shipping-allocation-cell--head';
    cell.textContent = label;
    grid.appendChild(cell);
  });

  allocationRows.forEach((allocationRow) => {
    const itemCell = document.createElement('div');
    itemCell.className = 'pick-shipping-allocation-cell pick-shipping-allocation-cell--item';
    const itemTitle = document.createElement('strong');
    if (allocationRow.skuLabel) {
      appendSkuWithPickType(itemTitle, allocationRow.skuLabel, allocationRow.pickTypeLabel);
    } else {
      itemTitle.textContent = allocationRow.productLabel;
    }
    itemCell.appendChild(itemTitle);
    if (allocationRow.skuLabel && allocationRow.productLabel && allocationRow.productLabel !== allocationRow.skuLabel) {
      const itemSubtitle = document.createElement('span');
      itemSubtitle.textContent = allocationRow.productLabel;
      itemCell.appendChild(itemSubtitle);
    }
    grid.appendChild(itemCell);

    const totalCell = document.createElement('div');
    totalCell.className = 'pick-shipping-allocation-cell pick-shipping-allocation-cell--total';
    totalCell.textContent = String(allocationRow.requiredQty);
    grid.appendChild(totalCell);

    const counts = getShippingPackageAllocationCounts(allocationRow, packageRows);
    packageRows.forEach((_, packageIndex) => {
      const cell = document.createElement('label');
      cell.className = 'pick-shipping-allocation-cell pick-shipping-allocation-cell--input';
      const input = document.createElement('input');
      input.type = 'tel';
      input.inputMode = 'numeric';
      input.pattern = '[0-9]*';
      input.value = String(counts[packageIndex] || 0);
      input.setAttribute('aria-label', `${allocationRow.skuLabel || allocationRow.productLabel} quantity in Package ${packageIndex + 1}`);
      let committedValue = input.value;
      const commit = () => {
        const nextValue = String(Math.max(0, Math.floor(Number(input.value) || 0)));
        if (nextValue === committedValue) {
          input.value = committedValue;
          return;
        }
        committedValue = nextValue;
        setShippingAllocationCount(allocationRow, packageIndex, nextValue);
        renderVerifyShippingModal();
        if (hasRequiredShippingRateInputs()) {
          queueVerifyShippingRateRefresh({ force: true, delay: 0 });
        }
      };
      input.addEventListener('input', () => {
        input.value = String(input.value || '').replace(/\D/g, '').slice(0, 4);
      });
      input.addEventListener('focus', () => input.select());
      input.addEventListener('change', commit);
      input.addEventListener('blur', commit);
      cell.appendChild(input);
      grid.appendChild(cell);
    });
  });

  section.appendChild(grid);
  return section;
}

function renderShippingRateControls(container) {
  const form = document.createElement('div');
  form.className = 'pick-shipping-rate-form';
  let rateCheckButton = null;
  const packageRows = getShippingPackageRows();

  const syncRateCheckButtonState = () => {
    if (!rateCheckButton) {
      return;
    }
    const canCheckRates = hasRequiredShippingRateInputs();
    rateCheckButton.disabled = loading || Boolean(shippingPanelState.actionLoading) || !canCheckRates;
    rateCheckButton.title = canCheckRates
      ? ''
      : (isUkShippingShipment() && !hasRequiredShippingPackageTypeSelection()
          ? 'Choose a valid ShipStation package type first.'
          : 'Enter package weight and package size first.');
  };

  const updatePackageRow = (index, patch, { rerender = true, refreshRates = true, rateDelay = 0 } = {}) => {
    const rows = getShippingPackageRows();
    const existingRow = rows[index] || makeShippingPackageRow();
    rows[index] = makeShippingPackageRow({
      ...existingRow,
      ...patch,
      packageDimensions: {
        ...(existingRow.packageDimensions || {}),
        ...(patch.packageDimensions || {}),
      },
    });
    setShippingPackageRows(rows);
    if (rerender) {
      renderVerifyShippingModal();
    } else {
      syncRateCheckButtonState();
    }
    if (refreshRates && hasRequiredShippingRateInputs()) {
      queueVerifyShippingRateRefresh({ force: true, delay: rateDelay });
    }
  };

  const updateWeightInputValue = (index, value) => {
    const visibleInput = form.querySelector(`[data-shipping-weight-index="${index}"]`);
    if (visibleInput) {
      visibleInput.value = value;
    }
  };

  const packageList = document.createElement('div');
  packageList.className = 'pick-shipping-package-list';

  packageRows.forEach((row, index) => {
    const packageCard = document.createElement('div');
    packageCard.className = 'pick-shipping-package-card';

    const packageHead = document.createElement('div');
    packageHead.className = 'pick-shipping-package-card__head';
    const packageTitle = document.createElement('strong');
    packageTitle.textContent = `Package ${index + 1}`;
    packageHead.appendChild(packageTitle);
    if (packageRows.length > 1) {
      const removeButton = document.createElement('button');
      removeButton.type = 'button';
      removeButton.className = 'pick-shipping-package-remove';
      removeButton.textContent = 'Remove';
      removeButton.addEventListener('click', () => {
        activeShippingWeightPackageIndex = null;
        const currentRows = getShippingPackageRows();
        const removedItemIds = normalizeShippingPackageItemUnitIds(currentRows[index]?.itemUnitIds);
        const rows = currentRows.filter((_, rowIndex) => rowIndex !== index);
        if (removedItemIds.length && rows.length) {
          const targetIndex = index === 0 ? 0 : Math.max(0, index - 1);
          rows[targetIndex] = {
            ...rows[targetIndex],
            itemUnitIds: [
              ...(rows[targetIndex].itemUnitIds || []),
              ...removedItemIds,
            ],
          };
        }
        setShippingPackageRows(rows);
        renderVerifyShippingModal();
        if (hasRequiredShippingRateInputs()) {
          queueVerifyShippingRateRefresh({ force: true, delay: 0 });
        }
      });
      packageHead.appendChild(removeButton);
    }
    packageCard.appendChild(packageHead);

    const packageEntry = document.createElement('div');
    packageEntry.className = 'pick-shipping-package-entry';

    const packageLabel = document.createElement('label');
    packageLabel.className = 'pick-shipping-package-label';
    packageLabel.textContent = 'Package size';

    const packageSelect = document.createElement('select');
    packageSelect.className = 'pick-shipping-package-select';
    SHIPPING_PACKAGE_PRESETS.forEach((preset) => {
      const option = document.createElement('option');
      option.value = preset.key;
      option.textContent = formatShippingPresetOptionLabel(preset);
      packageSelect.appendChild(option);
    });
    packageSelect.value = row.packagePresetKey || 'custom';
    packageSelect.addEventListener('change', () => {
      const selectedKey = packageSelect.value;
      const presetDimensions = getPresetDimensions(selectedKey);
      const currentDimensions = getShippingPackageRowDimensions(row) || row.packageDimensions || {};
      updatePackageRow(index, {
        packagePresetKey: selectedKey,
        packageDimensions: presetDimensions || {
          length: normalizeShippingDimension(currentDimensions.length),
          width: normalizeShippingDimension(currentDimensions.width),
          height: normalizeShippingDimension(currentDimensions.height),
          unit: currentDimensions.unit || SHIPPING_PACKAGE_DIMENSION_UNIT,
        },
      });
    });
    packageLabel.appendChild(packageSelect);
    packageEntry.appendChild(packageLabel);

    if ((row.packagePresetKey || 'custom') === 'custom') {
      const customGrid = document.createElement('div');
      customGrid.className = 'pick-shipping-custom-dimensions';
      [
        ['length', 'Length'],
        ['width', 'Width'],
        ['height', 'Height'],
      ].forEach(([dimensionKey, dimensionLabel]) => {
        const dimensionField = document.createElement('label');
        dimensionField.textContent = dimensionLabel;

        const dimensionInput = document.createElement('input');
        dimensionInput.type = 'text';
        dimensionInput.inputMode = 'decimal';
        dimensionInput.value = row.packageDimensions?.[dimensionKey] || '';
        dimensionInput.placeholder = '0';
        dimensionInput.addEventListener('input', () => {
          const value = normalizeShippingDimension(dimensionInput.value);
          updatePackageRow(index, {
            packagePresetKey: 'custom',
            packageDimensions: {
              [dimensionKey]: value,
              unit: SHIPPING_PACKAGE_DIMENSION_UNIT,
            },
          }, { rerender: false, rateDelay: 600 });
          dimensionInput.value = value;
        });
        dimensionField.appendChild(dimensionInput);
        customGrid.appendChild(dimensionField);
      });

      const unit = document.createElement('span');
      unit.className = 'pick-shipping-dimension-unit';
      unit.textContent = 'centimetres';
      customGrid.appendChild(unit);
      packageEntry.appendChild(customGrid);
    }

    const weightEntry = document.createElement('div');
    weightEntry.className = 'pick-shipping-weight-entry';

    const weightLabel = document.createElement('label');
    weightLabel.className = 'pick-shipping-weight-label';
    weightLabel.textContent = 'Package weight';
    const input = document.createElement('input');
    input.type = 'tel';
    input.inputMode = 'none';
    input.pattern = '[0-9]*';
    input.autocomplete = 'off';
    input.enterKeyHint = 'done';
    input.value = row.weightGrams || '';
    input.placeholder = '0';
    input.dataset.shippingWeightIndex = String(index);
    weightLabel.appendChild(input);
    const unit = document.createElement('span');
    unit.className = 'pick-shipping-weight-unit';
    unit.textContent = 'grams';
    weightLabel.appendChild(unit);
    weightEntry.appendChild(weightLabel);

    input.addEventListener('input', () => {
      const digits = String(input.value || '').replace(/\D/g, '').replace(/^0+(?=\d)/, '').slice(0, 6);
      updatePackageRow(index, { weightGrams: digits }, { rerender: false, refreshRates: false });
      input.value = digits;
    });
    input.addEventListener('focus', () => {
      if (activeShippingWeightPackageIndex !== index) {
        activeShippingWeightPackageIndex = index;
        suppressShippingWeightBlurRefresh = true;
        renderVerifyShippingModal();
        window.requestAnimationFrame(() => {
          const focusedInput = document.querySelector(`[data-shipping-weight-index="${index}"]`);
          if (focusedInput instanceof HTMLInputElement) {
            focusedInput.focus();
            focusedInput.select();
          }
          suppressShippingWeightBlurRefresh = false;
        });
        return;
      }
      input.select();
    });
    input.addEventListener('blur', () => {
      if (suppressShippingWeightBlurRefresh) return;
      if (hasRequiredShippingRateInputs()) {
        queueVerifyShippingRateRefresh({ force: true, delay: 0 });
      }
    });

    packageCard.appendChild(packageEntry);
    packageCard.appendChild(weightEntry);

    packageList.appendChild(packageCard);
  });

  const renderWeightKeypad = () => {
    const index = Number(activeShippingWeightPackageIndex);
    if (!Number.isInteger(index) || index < 0 || index >= packageRows.length) {
      activeShippingWeightPackageIndex = null;
      return null;
    }

    const keypad = document.createElement('div');
    keypad.className = 'pick-shipping-weight-keypad';
    keypad.setAttribute('aria-label', `Package ${index + 1} weight keypad`);

    const setWeight = (value) => {
      const digits = String(value || '').replace(/\D/g, '').replace(/^0+(?=\d)/, '').slice(0, 6);
      updatePackageRow(index, { weightGrams: digits }, { rerender: false, refreshRates: false });
      updateWeightInputValue(index, digits);
    };

    ['1', '2', '3', '4', '5', '6', '7', '8', '9', '0'].forEach((digit) => {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'pick-shipping-weight-keypad__key';
      button.textContent = digit;
      button.addEventListener('pointerdown', (event) => event.preventDefault());
      button.addEventListener('click', () => {
        const currentValue = getShippingPackageRows()[index]?.weightGrams || '';
        setWeight(`${currentValue}${digit}`);
      });
      keypad.appendChild(button);
    });

    const backButton = document.createElement('button');
    backButton.type = 'button';
    backButton.className = 'pick-shipping-weight-keypad__key pick-shipping-weight-keypad__key--back';
    backButton.textContent = 'Back';
    backButton.addEventListener('pointerdown', (event) => event.preventDefault());
    backButton.addEventListener('click', () => {
      const currentValue = String(getShippingPackageRows()[index]?.weightGrams || '');
      setWeight(currentValue.slice(0, -1));
    });
    keypad.appendChild(backButton);

    const submitButton = document.createElement('button');
    submitButton.type = 'button';
    submitButton.className = 'pick-shipping-weight-keypad__key pick-shipping-weight-keypad__key--submit';
    submitButton.textContent = 'Submit';
    submitButton.addEventListener('pointerdown', (event) => event.preventDefault());
    submitButton.addEventListener('click', () => {
      activeShippingWeightPackageIndex = null;
      renderVerifyShippingModal();
      if (hasRequiredShippingRateInputs()) {
        queueVerifyShippingRateRefresh({ force: true, delay: 0 });
      }
    });
    keypad.appendChild(submitButton);

    return keypad;
  };

  const renderShipStationPackageTypeSelector = () => {
    if (!isUkShippingShipment()) return null;
    const packageTypes = getShippingPackageTypeOptions();

    if (!packageTypes.length) {
      const warning = document.createElement('div');
      warning.className = 'pick-shipping-package-type-warning';
      warning.textContent = shippingPanelState.packageTypesError
        ? `Could not load ShipStation package types: ${shippingPanelState.packageTypesError}`
        : 'No ShipStation package types were returned for this carrier.';
      return warning;
    }

    const label = document.createElement('label');
    label.className = 'pick-shipping-package-type-label';
    label.textContent = 'ShipStation package type';

    const select = document.createElement('select');
    select.className = 'pick-shipping-package-type-select';
    select.disabled = loading || Boolean(shippingPanelState.actionLoading);
    packageTypes.forEach((pkg) => {
      const packageCode = normalizeShippingPackageCode(pkg.packageCode);
      const name = String(pkg.name || packageCode).trim() || packageCode;
      const option = document.createElement('option');
      option.value = packageCode;
      option.textContent = `${name} (${packageCode})`;
      select.appendChild(option);
    });
    select.value = normalizeShippingPackageCode(shippingPanelState.selectedPackageCode)
      || getDefaultSelectedPackageCode(shippingPanelState.shipment, packageTypes);

    select.addEventListener('change', () => {
      setShippingPanelState({
        selectedPackageCode: select.value,
        rates: [],
        selectedQuoteId: '',
        expiresAt: '',
        noRateReason: '',
        rateInputSignature: '',
        status: shippingPanelState.status === 'rates' ? 'shipment_found' : shippingPanelState.status,
      });
      renderVerifyShippingModal();
      if (hasRequiredShippingRateInputs()) {
        queueVerifyShippingRateRefresh({ force: true, delay: 0 });
      }
    });

    label.appendChild(select);
    return label;
  };

  const addPackageButton = document.createElement('button');
  addPackageButton.type = 'button';
  addPackageButton.className = 'pick-shipping-package-add';
  addPackageButton.textContent = 'Add Package';
  addPackageButton.disabled = loading || Boolean(shippingPanelState.actionLoading) || packageRows.length >= 8;
  addPackageButton.addEventListener('click', () => {
    const firstRow = getShippingPackageRows()[0] || makeShippingPackageRow();
    setShippingPackageRows([
      ...getShippingPackageRows(),
      makeShippingPackageRow({
        packagePresetKey: firstRow.packagePresetKey,
        packageDimensions: firstRow.packageDimensions,
      }),
    ]);
    renderVerifyShippingModal();
  });

  if (shippingPanelState.status !== 'rates' || shippingPanelState.actionLoading === 'rates') {
    rateCheckButton = document.createElement('button');
    rateCheckButton.type = 'button';
    rateCheckButton.className = 'pick-shipping-rate-check';
    rateCheckButton.classList.toggle('is-loading', shippingPanelState.actionLoading === 'rates');
    rateCheckButton.textContent = shippingPanelState.actionLoading === 'rates'
      ? 'Checking Rates...'
      : 'Check Rates';
    syncRateCheckButtonState();
    rateCheckButton.addEventListener('click', () => rateVerifyShippingShipment({ force: true }));
  }

  const allocationControls = renderShippingPackageAllocationControls(packageRows);
  const weightKeypad = renderWeightKeypad();
  const packageTypeSelector = renderShipStationPackageTypeSelector();

  form.appendChild(packageList);
  if (packageTypeSelector) {
    form.appendChild(packageTypeSelector);
  }
  if (weightKeypad) {
    form.appendChild(weightKeypad);
  }
  if (allocationControls) {
    form.appendChild(allocationControls);
  }
  form.appendChild(addPackageButton);
  if (rateCheckButton) {
    form.appendChild(rateCheckButton);
  }
  container.appendChild(form);
}

function normalizeShippingDiagnosticMessages(value) {
  if (!value) return [];
  if (Array.isArray(value)) {
    return value.flatMap(normalizeShippingDiagnosticMessages).filter(Boolean);
  }
  if (typeof value === 'object') {
    const message = String(value.message || value.error || value.detail || value.reason || value.code || '').trim();
    return message ? [message] : [JSON.stringify(value)];
  }
  return [String(value || '').trim()].filter(Boolean);
}

function appendShippingDiagnosticList(container, titleText, messages) {
  const items = normalizeShippingDiagnosticMessages(messages);
  if (!items.length) return;

  const section = document.createElement('section');
  section.className = 'pick-shipping-rate-diagnostics__section';

  const title = document.createElement('strong');
  title.textContent = titleText;
  section.appendChild(title);

  const list = document.createElement('ul');
  items.forEach((message) => {
    const item = document.createElement('li');
    item.textContent = message;
    list.appendChild(item);
  });
  section.appendChild(list);
  container.appendChild(section);
}

function appendShippingDiagnosticDetails(container, titleText, value) {
  if (!value) return;
  const text = typeof value === 'string' ? value : JSON.stringify(value, null, 2);
  if (!String(text || '').trim()) return;

  const details = document.createElement('details');
  details.className = 'pick-shipping-rate-diagnostics__details';

  const summary = document.createElement('summary');
  summary.textContent = titleText;
  details.appendChild(summary);

  const pre = document.createElement('pre');
  pre.textContent = text;
  details.appendChild(pre);

  container.appendChild(details);
}

function hasShippingDimensionSet(dimensions) {
  if (!dimensions || typeof dimensions !== 'object') return false;
  return ['length', 'width', 'height'].every((key) => Number(dimensions[key]) > 0);
}

function buildShippingDiagnosticReasonMessages(diagnostics) {
  if (!diagnostics || typeof diagnostics !== 'object') return [];

  const reasons = [];
  const counts = diagnostics.counts || {};
  const shipment = diagnostics.shipment || {};
  const context = diagnostics.context || {};
  const requestBody = diagnostics.request?.body || {};
  const packages = Array.isArray(diagnostics.packages) ? diagnostics.packages : [];
  const shipTo = shipment.shipTo || {};
  const shipFrom = shipment.shipFrom || {};

  if (Number(counts.rawRateCount || 0) === 0 && Number(counts.invalidRateCount || 0) === 0) {
    reasons.push('ShipStation returned zero rates and zero invalid-rate explanations. This usually means the selected carrier/service/defaults cannot rate this shipment through the API.');
  } else if (Number(counts.validRateCount || 0) === 0) {
    reasons.push('ShipStation returned rate data, but every rate was rejected or missing a usable rate id.');
  }

  if (!context.carrierId && !shipment.carrierCode && !shipment.carrierFriendlyName) {
    reasons.push('No carrier is selected on the ShipStation shipment.');
  }
  if (!shipment.serviceCode && !shipment.requestedShipmentService && !requestBody.rate_options?.service_codes?.length) {
    reasons.push('No true shipping service is selected on the ShipStation shipment.');
  }
  if (!shipment.packageCode && !requestBody.rate_options?.package_types?.length) {
    reasons.push('No ShipStation package type is selected. Use a known package type or set better defaults in ShipStation.');
  }
  if (!shipment.shipDate) {
    reasons.push('Ship date is missing. ShipStation can reject labels or rates when the shipment date is absent or old.');
  }

  if (packages.length && packages.some((pkg) => !Number(pkg.weightGrams))) {
    reasons.push('At least one package has no valid weight.');
  }
  if (packages.length && packages.some((pkg) => !hasShippingDimensionSet(pkg.packageDimensions || pkg.dimensions))) {
    reasons.push('At least one package has missing package dimensions.');
  }
  if (packages.length > 1 && packages.some((pkg) => Number(pkg.insuredValueAmount || pkg.insuranceValueAmount || 0) < 0)) {
    reasons.push('At least one package has an invalid insurance value.');
  }

  if (!shipTo.name) reasons.push('Destination name is missing. If the customer only has a company name, ShipStation needs that copied into name.');
  if (!shipTo.addressLine1) reasons.push('Destination address line 1 is missing.');
  if (!shipTo.city) reasons.push('Destination city is missing.');
  if (!shipTo.postalCode) reasons.push('Destination postcode/ZIP is missing.');
  if (!shipTo.countryCode) reasons.push('Destination country is missing.');
  if (!shipFrom.addressLine1 || !shipFrom.postalCode || !shipFrom.countryCode) {
    reasons.push('Ship-from address is incomplete in ShipStation.');
  }

  if (shipment.serviceCode || requestBody.rate_options?.service_codes?.length) {
    reasons.push('The selected service may not be valid for the destination country, package size, weight, customs setup or carrier account.');
  }
  if (shipTo.countryCode && shipTo.countryCode !== 'GB') {
    reasons.push('International shipments can fail rating if customs declarations, item values, HS codes, carrier terms or recipient phone/email details are missing in ShipStation.');
  }
  if (shipment.insuranceProvider && shipment.insuranceProvider !== 'none') {
    reasons.push('Insurance can block rates if package values, currency or carrier insurance rules are not acceptable.');
  }

  return Array.from(new Set(reasons));
}

function renderShippingRateDiagnostics(container) {
  const diagnostics = shippingPanelState.rateDiagnostics;
  if (!diagnostics || typeof diagnostics !== 'object') return;

  const panel = document.createElement('div');
  panel.className = 'pick-shipping-rate-diagnostics';

  const title = document.createElement('strong');
  title.textContent = 'ShipStation diagnostic details';
  panel.appendChild(title);

  appendShippingDiagnosticList(panel, 'ShipStation response errors', diagnostics.response?.errors);
  appendShippingDiagnosticList(panel, 'Possible reasons to check', buildShippingDiagnosticReasonMessages(diagnostics));

  const invalidRates = Array.isArray(diagnostics.invalidRates) ? diagnostics.invalidRates : [];
  if (invalidRates.length) {
    const section = document.createElement('section');
    section.className = 'pick-shipping-rate-diagnostics__section';
    const heading = document.createElement('strong');
    heading.textContent = 'Invalid rates returned';
    section.appendChild(heading);

    const list = document.createElement('ul');
    invalidRates.forEach((rate, index) => {
      const item = document.createElement('li');
      const service = [
        rate.carrierName || rate.carrierCode,
        rate.serviceName || rate.serviceCode,
        rate.packageCode,
      ].filter(Boolean).join(' / ') || `Invalid rate ${index + 1}`;
      const messages = [
        ...normalizeShippingDiagnosticMessages(rate.errors),
        ...normalizeShippingDiagnosticMessages(rate.warnings).map((warning) => `Warning: ${warning}`),
      ];
      item.textContent = messages.length ? `${service}: ${messages.join('; ')}` : service;
      list.appendChild(item);
    });
    section.appendChild(list);
    panel.appendChild(section);
  }

  const rejectedRates = (Array.isArray(diagnostics.rates) ? diagnostics.rates : [])
    .filter((rate) => (
      normalizeShippingDiagnosticMessages(rate.errorMessages).length > 0
      || normalizeShippingDiagnosticMessages(rate.warningMessages).length > 0
      || String(rate.validationStatus || '').trim()
    ));
  if (rejectedRates.length) {
    const messages = rejectedRates.map((rate, index) => {
      const service = [
        rate.carrierName || rate.carrierCode,
        rate.serviceName || rate.serviceCode,
        rate.packageCode,
      ].filter(Boolean).join(' / ') || `Rate ${index + 1}`;
      const parts = [
        rate.validationStatus ? `Status: ${rate.validationStatus}` : '',
        ...normalizeShippingDiagnosticMessages(rate.errorMessages),
        ...normalizeShippingDiagnosticMessages(rate.warningMessages).map((warning) => `Warning: ${warning}`),
      ].filter(Boolean);
      return parts.length ? `${service}: ${parts.join('; ')}` : service;
    });
    appendShippingDiagnosticList(panel, 'Rejected or warning rates', messages);
  }

  appendShippingDiagnosticDetails(panel, 'Request, shipment and package data', {
    request: diagnostics.request || null,
    context: diagnostics.context || null,
    shipment: diagnostics.shipment || null,
    packages: diagnostics.packages || null,
    counts: diagnostics.counts || null,
  });
  appendShippingDiagnosticDetails(panel, 'Raw ShipStation errors', diagnostics.response?.rawErrors);
  appendShippingDiagnosticDetails(panel, 'Raw invalid rate data', invalidRates);

  container.appendChild(panel);
}

function renderShippingRates(container) {
  const rates = Array.isArray(shippingPanelState.rates) ? shippingPanelState.rates : [];
  if (!rates.length) {
    if (shippingPanelState.noRateReason) {
      const noRate = document.createElement('div');
      noRate.className = 'pick-shipping-no-rate';
      noRate.textContent = shippingPanelState.noRateReason;
      container.appendChild(noRate);
    }
    renderShippingRateDiagnostics(container);
    return;
  }

  const list = document.createElement('div');
  list.className = 'pick-shipping-rates';

  rates.forEach((rate, index) => {
    const option = document.createElement('label');
    option.className = 'pick-shipping-rate';

    const radio = document.createElement('input');
    radio.type = 'radio';
    radio.name = 'pickShippingRate';
    radio.value = rate.quoteId;
    radio.checked = shippingPanelState.selectedQuoteId
      ? shippingPanelState.selectedQuoteId === rate.quoteId
      : index === 0;
    radio.addEventListener('change', () => {
      setShippingPanelState({ selectedQuoteId: rate.quoteId });
      renderCurrentOrderSection();
    });

    const body = document.createElement('span');
    body.className = 'pick-shipping-rate__body';

    const service = document.createElement('strong');
    service.textContent = formatShippingService(rate);

    const meta = document.createElement('span');
    const delivery = rate.deliveryDays ? `${rate.deliveryDays} day${rate.deliveryDays === 1 ? '' : 's'}` : '';
    meta.textContent = [rate.serviceCode, delivery].filter(Boolean).join(' | ');

    const price = document.createElement('b');
    if (rate.priceUnavailable) {
      price.className = 'pick-shipping-rate__no-price';
      price.textContent = rate.priceUnavailableReason || 'No quote';
    } else {
      price.textContent = formatShippingMoney(rate.priceAmount, rate.priceCurrency);
    }

    body.appendChild(service);
    if (meta.textContent) body.appendChild(meta);
    option.appendChild(radio);
    option.appendChild(body);
    option.appendChild(price);
    list.appendChild(option);
  });

  if (!canBuyShippingLabelForCurrentOrder()) {
    const blocker = document.createElement('div');
    blocker.className = 'pick-shipping-blocker pick-shipping-blocker--warn';
    blocker.textContent = getShippingPurchaseLockedMessage();
    container.appendChild(list);
    container.appendChild(blocker);
    return;
  }

  const buyButton = document.createElement('button');
  buyButton.type = 'button';
  buyButton.className = 'pick-shipping-buy-btn';
  buyButton.classList.toggle('is-loading', shippingPanelState.actionLoading === 'buy');
  buyButton.textContent = shippingPanelState.actionLoading === 'buy' ? 'Buying...' : 'Buy Label & Print';
  buyButton.disabled = loading || Boolean(shippingPanelState.actionLoading) || !getSelectedShippingRate();
  buyButton.addEventListener('click', buyVerifyShippingLabel);

  container.appendChild(list);
  container.appendChild(buyButton);
}

function renderPurchasedShippingLabel(container) {
  const label = shippingPanelState.label;
  if (!label?.labelId) return;
  const voided = isShippingLabelVoided(label);
  if (voided) return;

  const panel = document.createElement('div');
  panel.className = `pick-shipping-label${label.printStatus === 'error' ? ' has-print-error' : ''}`;

  const title = document.createElement('strong');
  title.textContent = shippingPanelState.reusedExistingLabel ? 'Existing label found' : 'Label purchased';
  panel.appendChild(title);

  const tracking = document.createElement('p');
  tracking.textContent = label.trackingNumber
    ? `Tracking: ${label.trackingNumber}`
    : 'Tracking not returned yet.';
  panel.appendChild(tracking);

  const labelPackages = Array.isArray(label.packages) ? label.packages : [];
  if (labelPackages.length > 1) {
    const packageSummary = document.createElement('p');
    const childTrackingNumbers = labelPackages
      .map((pkg) => String(pkg.trackingNumber || '').trim())
      .filter(Boolean)
      .filter((trackingNumber) => trackingNumber !== label.trackingNumber);
    packageSummary.textContent = childTrackingNumbers.length
      ? `${labelPackages.length} packages. Additional tracking: ${childTrackingNumbers.join(', ')}`
      : `${labelPackages.length} packages on this label.`;
    panel.appendChild(packageSummary);
  }

  const print = document.createElement('p');
  if (label.printStatus === 'submitted') {
    print.textContent = label.printNodeJobId
      ? `PrintNode job: ${label.printNodeJobId}`
      : 'Sent to PrintNode.';
  } else if (label.printStatus === 'already_submitted') {
    print.textContent = 'PrintNode already received this label.';
  } else if (label.printStatus === 'error') {
    print.textContent = `Print failed: ${label.printError || 'PrintNode error'}`;
  } else {
    print.textContent = 'Ready to print.';
  }
  panel.appendChild(print);

  const actions = document.createElement('div');
  actions.className = 'pick-shipping-label-actions';

  const downloadUrl = getShippingLabelDownloadUrl(label);
  if (downloadUrl) {
    const download = document.createElement('a');
    download.href = downloadUrl;
    download.textContent = 'Download PDF';
    download.target = '_blank';
    download.rel = 'noopener';
    actions.appendChild(download);
  }

  const printButton = document.createElement('button');
  printButton.type = 'button';
  printButton.textContent = label.printStatus === 'error' ? 'Retry Print' : 'Print Again';
  printButton.disabled = loading || Boolean(shippingPanelState.actionLoading);
  printButton.addEventListener('click', retryVerifyShippingLabelPrint);
  actions.appendChild(printButton);

  const voidButton = document.createElement('button');
  voidButton.type = 'button';
  voidButton.className = 'pick-shipping-label-void-btn';
  voidButton.textContent = shippingPanelState.actionLoading === 'void' ? 'Voiding...' : 'Void Label';
  voidButton.disabled = loading || Boolean(shippingPanelState.actionLoading);
  voidButton.addEventListener('click', voidVerifyShippingLabel);
  actions.appendChild(voidButton);

  if (actions.childElementCount) {
    panel.appendChild(actions);
  }
  container.appendChild(panel);
}

function renderVerifyShippingPanel(card, { includeHeader = true } = {}) {
  if (!card) return;
  card.innerHTML = '';

  if (includeHeader) {
    const header = document.createElement('header');
    header.className = 'pick-list-card-header';

    const title = document.createElement('h3');
    title.textContent = getVerifyShippingModalTitle();

    header.appendChild(title);
    card.appendChild(header);
  }

  if (shippingPanelState.actionLoading) {
    const loadingText = document.createElement('div');
    loadingText.className = 'pick-shipping-loading';
    const message = {
      lookup: 'Loading ShipStation shipment...',
      rates: 'Checking rates...',
      buy: 'Buying label...',
      print: 'Sending to PrintNode...',
      void: 'Voiding label...',
    }[shippingPanelState.actionLoading] || 'Working...';
    loadingText.innerHTML = `<span></span><strong>${message}</strong>`;
    card.appendChild(loadingText);
  }

  if (shippingPanelState.status === 'payment_blocked') {
    const blocker = document.createElement('div');
    blocker.className = 'pick-shipping-blocker';
    blocker.textContent = shippingPanelState.payment?.message || 'Payment is pending. Ask the customer to pay in Shopify before dispatch.';
    card.appendChild(blocker);
    return;
  }

  if (shippingPanelState.status === 'error') {
    const error = document.createElement('div');
    error.className = 'pick-shipping-blocker';
    error.textContent = shippingPanelState.error || 'Shipping details could not be loaded.';
    card.appendChild(error);

    const retry = document.createElement('button');
    retry.type = 'button';
    retry.className = 'pick-shipping-secondary-btn';
    retry.textContent = 'Retry Shipping Lookup';
    retry.addEventListener('click', () => {
      resetShippingPanelState(currentOrderBarcode);
      renderCurrentOrderSection();
      loadVerifyShippingLookup();
    });
    card.appendChild(retry);
    return;
  }

  if (shippingPanelState.status === 'loading_lookup' || shippingPanelState.status === 'idle') {
    if (shippingPanelState.actionLoading === 'lookup') return;
    const loadingMessage = document.createElement('p');
    loadingMessage.className = 'pick-shipping-state';
    loadingMessage.textContent = 'Loading ShipStation shipment...';
    card.appendChild(loadingMessage);
    return;
  }

  if (shippingPanelState.status === 'no_shipment') {
    const missing = document.createElement('div');
    missing.className = 'pick-shipping-blocker pick-shipping-blocker--warn';
    missing.textContent = 'No ShipStation shipment was found for this order.';
    card.appendChild(missing);

    const attempted = Array.isArray(shippingPanelState.attemptedIdentifiers)
      ? shippingPanelState.attemptedIdentifiers
      : [];
    if (attempted.length) {
      const list = document.createElement('p');
      list.className = 'pick-shipping-state';
      list.textContent = `Tried: ${attempted.join(', ')}`;
      card.appendChild(list);
    }
    return;
  }

  renderShippingShipmentDetails(card);

  if (shippingPanelState.status === 'purchased') {
    renderPurchasedShippingLabel(card);
    return;
  }
  if (shippingPanelState.label?.labelId) {
    renderPurchasedShippingLabel(card);
  }

  renderShippingRateControls(card);
  renderShippingRates(card);

  if (shippingPanelState.error) {
    const error = document.createElement('div');
    error.className = 'pick-shipping-rate-error';
    const title = document.createElement('strong');
    title.textContent = 'Rate could not be generated';
    const guidance = document.createElement('span');
    guidance.textContent = 'Contact James, Caity or Taig and ask them to set better ShipStation defaults for this order.';
    const message = document.createElement('span');
    message.textContent = shippingPanelState.error;
    error.appendChild(title);
    error.appendChild(guidance);
    error.appendChild(message);
    card.appendChild(error);
    renderShippingRateDiagnostics(card);
  }
}

function getVerifyShippingLaunchStatusText() {
  if (shippingPanelState.label?.labelId) {
    return shippingPanelState.label.printStatus === 'error'
      ? 'Label ready, print needs attention'
      : 'Label ready';
  }
  if (shippingPanelState.status === 'payment_blocked') {
    return 'Payment needs attention before shipping';
  }
  if (shippingPanelState.status === 'rates') {
    if (!canBuyShippingLabelForCurrentOrder()) {
      return 'Mark Packaged before buying label';
    }
    return 'Rates ready';
  }
  if (shippingPanelState.actionLoading === 'lookup' || shippingPanelState.status === 'loading_lookup') {
    return 'Loading shipment';
  }
  if (shippingPanelState.status === 'shipment_found') {
    return 'Shipment ready';
  }
  return 'Create shipping label';
}

function createHpaTankVerifyWarningCard() {
  const warning = currentHpaTankShippingWarning;
  if (!warning?.active) return null;

  const card = document.createElement('article');
  card.className = 'pick-list-card pick-hpa-tank-warning';

  const headline = document.createElement('h2');
  headline.textContent = 'HPA TANK - REMOVE REG BEFORE SHIPPING';
  card.appendChild(headline);

  const message = document.createElement('p');
  message.textContent = warning.message || 'Take to a team member to get reg removed';
  card.appendChild(message);

  const detailParts = [
    warning.countryName || warning.countryCode ? `Destination: ${warning.countryName || warning.countryCode}` : '',
    warning.skus?.length ? `SKU: ${warning.skus.join(', ')}` : '',
  ].filter(Boolean);
  if (detailParts.length) {
    const detail = document.createElement('span');
    detail.textContent = detailParts.join(' | ');
    card.appendChild(detail);
  }

  return card;
}

function createWholesaleOrderWarningCard() {
  const warning = currentWholesaleOrderWarning;
  if (!(pickerModeEnabled || verifyModeEnabled) || wholesaleModeEnabled || !warning?.active) return null;

  const card = document.createElement('article');
  card.className = 'pick-list-card pick-wholesale-order-warning';

  const headline = document.createElement('h2');
  headline.textContent = 'WHOLESALE ORDER';
  card.appendChild(headline);

  const message = document.createElement('p');
  message.textContent = warning.message || 'Print bag topper labels before dispatch. A team member can help you apply them.';
  card.appendChild(message);

  const detailParts = [
    warning.companyName ? `Company: ${warning.companyName}` : '',
    warning.locationName ? `Location: ${warning.locationName}` : '',
  ].filter(Boolean);
  if (detailParts.length) {
    const detail = document.createElement('span');
    detail.textContent = detailParts.join(' | ');
    card.appendChild(detail);
  }

  return card;
}

function createVerifyProductImageThumb(row) {
  const imageUrl = normalizeImageUrl(row?.imageUrl);
  const label = getVerifyDisplayLabel(row);
  const altText = String(row?.imageAltText || label || 'Product image').trim();

  if (!imageUrl) {
    const empty = document.createElement('span');
    empty.className = 'pick-verify-item-image pick-verify-item-image--empty';
    empty.setAttribute('aria-hidden', 'true');
    return empty;
  }

  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'pick-verify-item-image';
  button.setAttribute('aria-label', `Expand product image for ${label}`);

  const image = document.createElement('img');
  image.src = imageUrl;
  image.alt = altText;
  image.loading = 'lazy';
  image.decoding = 'async';
  image.addEventListener('error', () => {
    button.classList.add('pick-verify-item-image--empty');
    button.disabled = true;
    button.setAttribute('aria-hidden', 'true');
    button.removeAttribute('aria-label');
    image.remove();
  });

  button.addEventListener('click', (event) => {
    event.stopPropagation();
    openProductImageModal(row);
  });

  button.appendChild(image);
  return button;
}

function renderVerifyPickLocations(row) {
  const pickRows = Array.isArray(row?.pickRows) ? row.pickRows : [];
  const wrapper = document.createElement('div');
  wrapper.className = 'pick-verify-item-locations';

  const label = document.createElement('span');
  label.className = 'pick-verify-item-locations__label';
  label.textContent = 'Bay / Tray';
  wrapper.appendChild(label);

  const rows = pickRows.length
    ? pickRows
    : [{ sku: row?.sku || '', quantity: 1, location: '' }];

  rows.forEach((pickRow) => {
    const line = document.createElement('div');
    line.className = 'pick-verify-location-row';

    if (rows.length > 1 || normalizeDisplaySku(pickRow.sku) !== normalizeDisplaySku(row?.sku)) {
      appendSkuWithPickType(
        line,
        pickRow.sku,
        getPickRowDisplayPickType(pickRow),
        { className: 'pick-verify-location-sku' }
      );
    }

    line.appendChild(renderLocationCell(pickRow.location));
    wrapper.appendChild(line);
  });

  return wrapper;
}

function createBuilderQcFailReasonsBlock(reasons = []) {
  const items = normalizeQcFailReasons(reasons);
  if (!items.length) return null;

  const wrapper = document.createElement('div');
  wrapper.className = 'pick-builder-qc-fails';

  const title = document.createElement('strong');
  title.className = 'pick-builder-qc-fails__title';
  title.textContent = items.length > 1 ? 'QC fail reasons' : 'QC fail reason';
  wrapper.appendChild(title);

  const list = document.createElement('ul');
  items.forEach((item) => {
    const li = document.createElement('li');

    const reasonText = document.createElement('span');
    reasonText.className = 'pick-builder-qc-fails__reason';
    const pickTypeLabel = getVerifyPickTypeLabel(findQcRowForSku(item.sku));
    if (item.sku) {
      appendSkuWithPickType(reasonText, item.sku, pickTypeLabel);
      if (item.reason) reasonText.appendChild(document.createTextNode(`: ${item.reason}`));
    } else {
      reasonText.textContent = item.reason;
    }
    li.appendChild(reasonText);

    const meta = [
      item.reportedBy ? `Reported by ${item.reportedBy}` : '',
      item.builtBy ? `Built by ${item.builtBy}` : '',
      formatQcFailTimestamp(item.createdAt),
    ].filter(Boolean).join(' / ');
    if (meta) {
      const metaText = document.createElement('small');
      metaText.textContent = meta;
      li.appendChild(metaText);
    }

    list.appendChild(li);
  });
  wrapper.appendChild(list);

  return wrapper;
}

function attachVerifyRestrictedLongPress(item, key) {
  let timerId = null;
  let pointerId = null;

  const clearLongPress = () => {
    if (timerId) {
      window.clearTimeout(timerId);
      timerId = null;
    }
    pointerId = null;
    item.classList.remove('is-long-pressing');
  };

  item.addEventListener('pointerdown', (event) => {
    if (loading || timerId) return;
    if (event.button != null && event.button !== 0) return;

    const target = event.target instanceof Element ? event.target : null;
    if (target?.closest('button, a, input, select, textarea')) return;

    if (isCurrentOrderWorkflowBlocked()) {
      showWorkflowBlockedWarning(currentWorkflowBlock?.message);
      return;
    }

    event.preventDefault();
    pointerId = event.pointerId;
    try {
      item.setPointerCapture(pointerId);
    } catch (_err) {
      // Pointer capture is best-effort; the timeout cancellation handlers still cover normal browsers.
    }

    item.style.setProperty('--verify-long-press-ms', `${VERIFY_RESTRICTED_LONG_PRESS_MS}ms`);
    item.classList.add('is-long-pressing');
    timerId = window.setTimeout(async () => {
      timerId = null;
      item.classList.remove('is-long-pressing');
      await processVerifyLongPress(key);
      refocusBarcodeInputForScanner();
    }, VERIFY_RESTRICTED_LONG_PRESS_MS);
  });

  ['pointerup', 'pointercancel', 'pointerleave', 'lostpointercapture'].forEach((eventName) => {
    item.addEventListener(eventName, clearLongPress);
  });

  item.addEventListener('contextmenu', (event) => {
    event.preventDefault();
  });
}

function renderVerifyOrderCards() {
  const container = document.getElementById('pickListLineItems');
  if (!container) return;
  container.innerHTML = '';

  if (!verifyItems.length) {
    const emptyText = qcModeEnabled
      ? 'No QC-eligible line items found on this order.'
      : `No order line items found for ${wholesaleModeEnabled ? 'builder mode' : 'verification'}.`;
    container.innerHTML = `<p class="pick-list-empty">${emptyText}</p>`;
    return;
  }

  const totals = qcModeEnabled ? getQcTotals() : getVerifyTotals();
  const canOpenShippingPanel = !qcModeEnabled && shouldShowVerifyShippingPanel(totals);
  if (!canOpenShippingPanel && isVerifyShippingModalOpen()) {
    closeVerifyShippingModal();
  }
  if (canOpenShippingPanel && shippingPanelState.barcode !== currentOrderBarcode) {
    resetShippingPanelState(currentOrderBarcode);
  }

  const summaryCard = document.createElement('article');
  const builderWaitingQc = wholesaleModeEnabled && totals.isComplete && isCurrentOrderWaitingQc();
  const summaryTitle = builderWaitingQc
    ? 'BUILD COMPLETE — WAITING QC'
    : canOpenShippingPanel
    ? (totals.isComplete ? 'ORDER VERIFIED - TAP TO SHIP' : 'ORDER FULFILLED - TAP TO SHIP')
    : getVerificationModeTitle();
  const summarySubtitle = qcModeEnabled
    ? `${totals.passed} passed / ${totals.failed} failed / ${totals.remaining} remaining`
    : (canOpenShippingPanel
    ? getVerifyShippingLaunchStatusText()
    : `${getVerificationVerb()} ${totals.scanned} of ${totals.required}${totals.isComplete ? ' - complete' : ''}`);
  summaryCard.className = `pick-list-card pick-verify-summary${qcModeEnabled || wholesaleModeEnabled ? ' pick-mode-summary' : ''}${qcModeEnabled ? ' pick-qc-summary' : ''}${wholesaleModeEnabled ? ' pick-wholesale-summary' : ''}${totals.isComplete ? ' is-complete' : ''}${canOpenShippingPanel ? ' is-shipping-launch' : ''}${qcModeEnabled && totals.failed > 0 ? ' has-failures' : ''}`;
  summaryCard.innerHTML = `
    <header class="pick-list-card-header">
      <h3>${summaryTitle}</h3>
      <p>${summarySubtitle}</p>
    </header>
  `;
  if (wholesaleModeEnabled) {
    summaryCard.appendChild(createBuilderSummaryTimer());
  }
  if (builderWaitingQc) summaryCard.setAttribute('role', 'status');
  if (canOpenShippingPanel) {
    summaryCard.setAttribute('role', 'button');
    summaryCard.tabIndex = 0;
    summaryCard.addEventListener('click', openVerifyShippingModalFromLaunch);
    summaryCard.addEventListener('keydown', (event) => {
      if (event.key === 'Enter' || event.key === ' ') {
        event.preventDefault();
        openVerifyShippingModalFromLaunch();
      }
    });
  }
  container.appendChild(summaryCard);
  if (verifyItems.some((row) => row.variantProgressNeedsReview && row.scannedQty < row.requiredQty)) {
    const note = document.createElement('p');
    note.className = 'pick-variant-progress-note';
    note.textContent = 'Recheck each HYP-AR colour separately. Previous checks were saved against the shared SKU.';
    summaryCard.appendChild(note);
  }

  const hpaTankWarningCard = createHpaTankVerifyWarningCard();
  if (hpaTankWarningCard) {
    container.appendChild(hpaTankWarningCard);
  }

  if (qcModeEnabled) {
    container.appendChild(createQcModePanel());
  }

  const wholesaleWarningCard = createWholesaleOrderWarningCard();
  if (wholesaleWarningCard) {
    container.appendChild(wholesaleWarningCard);
  }

  if (canOpenShippingPanel) {
    queueVerifyShippingLookupPreload();
  }

  const listCard = document.createElement('article');
  listCard.className = 'pick-list-card';
  if (qcModeEnabled || wholesaleModeEnabled) {
    listCard.classList.add('pick-mode-list-card');
  }
  if (qcModeEnabled) {
    listCard.classList.add('pick-qc-list-card');
  }
  if (wholesaleModeEnabled) {
    listCard.classList.add('pick-wholesale-list-card');
  }

  const list = document.createElement('div');
  list.className = 'pick-verify-list';

  const shouldRenderBundleMarkers = !wholesaleModeEnabled && !qcModeEnabled;
  let previousBundleGroupId = '';
  verifyItems.forEach((row, index) => {
    const bundleGroupId = String(row.bundleGroupId || '').trim();
    const bundleGroupTitle = String(row.bundleGroupTitle || '').trim();
    const bundleGroupQty = Number(row.bundleGroupQuantity) || null;
    const hasFollowingItem = index < verifyItems.length - 1;
    const nextBundleGroupId = String(verifyItems[index + 1]?.bundleGroupId || '').trim();
    if (shouldRenderBundleMarkers && bundleGroupId && bundleGroupId !== previousBundleGroupId) {
      const bundleMarker = document.createElement('div');
      bundleMarker.className = 'pick-verify-bundle-marker';
      const bundleLabel = bundleGroupTitle ? `Bundle: ${bundleGroupTitle}` : 'Bundle';
      bundleMarker.textContent = bundleGroupQty ? `${bundleLabel} x${bundleGroupQty}` : bundleLabel;
      list.appendChild(bundleMarker);
    }

    const complete = qcModeEnabled ? isQcRowComplete(row) : row.scannedQty >= row.requiredQty;
    const usePickStyleVerifyTap = verifyModeEnabled && !wholesaleModeEnabled && !qcModeEnabled;
    const scanRequired = usePickStyleVerifyTap && isVerifyRowScanRequired(row);
    const builderQcFailReasons = wholesaleModeEnabled ? getVerifyRowQcFailReasons(row) : [];
    const qcSelfReviewBlocked = qcModeEnabled && isCurrentUserQcBuilder();
    const item = document.createElement('div');
    item.className = `pick-verify-item${complete ? ' is-complete' : ''}`;
    if (builderQcFailReasons.length) {
      item.classList.add('has-builder-qc-fail');
    }
    if (qcModeEnabled) {
      item.classList.add('pick-qc-item');
      const qcPassedQty = getQcRowPassedQty(row);
      const qcFailedQty = getQcRowFailedQty(row);
      if (qcPassedQty > 0) item.classList.add('has-qc-passes');
      if (qcFailedQty > 0) item.classList.add('has-qc-failures');
      if (qcPassedQty > 0 && qcFailedQty > 0) item.classList.add('has-qc-mixed');
    }
    const pendingTypeClass = (
      (qcModeEnabled && getQcRowCheckedQty(row) <= 0)
      || (wholesaleModeEnabled && !complete)
    )
      ? getVerifyPendingLineTypeClass(row)
      : '';
    if (pendingTypeClass) {
      item.classList.add(pendingTypeClass);
    }
    if (row.isWholesaleBundle) {
      item.classList.add('pick-verify-item--bundle-build');
    }
    if (row.requiresRegRemoval) {
      item.classList.add('pick-verify-item--hpa-tank-warning');
    }
    item.dataset.verifyKey = row.key;
    if (usePickStyleVerifyTap) {
      item.classList.add('pick-verify-item--tap-scan', 'pick-list-item--pickable');
      if (scanRequired) {
        item.classList.add('pick-verify-item--scan-required');
      }
      item.classList.toggle('pick-list-item--picked', complete);
      item.classList.toggle('pick-list-item--picked-partial', row.scannedQty > 0 && !complete);
      item.tabIndex = 0;
      item.setAttribute('role', 'button');
      item.setAttribute('aria-label', scanRequired
        ? `${complete ? 'Hold to clear' : 'Scan barcode or hold for 5 seconds to verify'} ${getVerifyDisplayLabel(row)}`
        : `${complete ? 'Clear' : 'Scan'} ${getVerifyDisplayLabel(row)}`);
      if (scanRequired) {
        attachVerifyRestrictedLongPress(item, row.key);
      } else {
        item.addEventListener('click', async (event) => {
          if (loading) return;
          const target = event.target instanceof Element ? event.target : null;
          if (target?.closest('button, a, input, select, textarea')) return;
          await processVerifyTap(row.key);
          refocusBarcodeInputForScanner();
        });
        item.addEventListener('keydown', async (event) => {
          const target = event.target instanceof Element ? event.target : null;
          if (target?.closest('button, a, input, select, textarea')) return;
          if (event.key !== 'Enter' && event.key !== ' ') return;
          if (event.key === 'Enter' && hidBuffer.trim().length > 0) return;
          event.preventDefault();
          if (loading) return;
          await processVerifyTap(row.key);
          refocusBarcodeInputForScanner();
        });
      }
    }

    const info = document.createElement('div');
    info.className = 'pick-verify-item-info';

    const title = document.createElement('h3');
    title.textContent = row.isHypArReceiver && row.variantTitle ? row.productTitle : row.productName;
    title.title = row.productName;

    const meta = document.createElement('p');
    const rowPickTypeLabel = getVerifyPickTypeLabel(row);
    const rawBuilderPickTypeLabel = wholesaleModeEnabled ? getBuilderPickTypeLabel(row) : '';
    const builderPickTypeLabel = rawBuilderPickTypeLabel && rawBuilderPickTypeLabel !== rowPickTypeLabel
      ? rawBuilderPickTypeLabel
      : '';
    if (row.isWholesaleBundle) {
      const bundleParts = [
        row.requiredQty > 1 ? `${row.requiredQty} bundle adapters` : '1 bundle adapter',
        row.bundleItemCount > 1 ? `${row.bundleItemCount} SKU lines` : '',
      ].filter(Boolean);
      meta.textContent = bundleParts.join(' | ');
    } else if (row.codes.size > 0) {
      if (row.sku && row.sku !== '(No SKU)') {
        meta.appendChild(document.createTextNode('SKU: '));
        appendSkuWithPickType(meta, row.sku, rowPickTypeLabel, { className: 'pick-sku-with-type--inline' });
      }
      if (row.upc) {
        if (meta.textContent) meta.appendChild(document.createTextNode(' | '));
        meta.appendChild(document.createTextNode(`UPC: ${row.upc}`));
      }
    } else {
      meta.textContent = qcModeEnabled
        ? 'Manual QC only (no SKU/UPC barcode)'
        : (wholesaleModeEnabled
        ? 'Manual build only (no SKU/UPC barcode)'
        : 'Manual verify only (no SKU/UPC barcode)');
    }
    const metaBaseText = meta.textContent;
    if (builderPickTypeLabel) {
      if (metaBaseText) {
        meta.appendChild(document.createTextNode(' | '));
      }
      const pickType = document.createElement('span');
      pickType.className = 'pick-builder-pick-type-inline';
      pickType.textContent = builderPickTypeLabel;
      meta.appendChild(pickType);
    }
    if (wholesaleModeEnabled) {
      if (meta.textContent) {
        meta.appendChild(document.createTextNode(' | '));
      }
      const timeLabel = document.createElement('span');
      timeLabel.className = 'pick-builder-time-inline';
      timeLabel.textContent = 'Time ';
      const timeValue = document.createElement('span');
      timeValue.setAttribute('data-builder-time-key', row.key);
      timeValue.textContent = formatBuilderDuration(getBuilderElapsedMsForRow(row));
      timeLabel.appendChild(timeValue);
      meta.appendChild(timeLabel);
    }
    meta.title = [
      metaBaseText,
      builderPickTypeLabel,
      wholesaleModeEnabled ? `Time ${formatBuilderDuration(getBuilderElapsedMsForRow(row))}` : '',
    ].filter(Boolean).join(' | ');

    info.appendChild(title);
    if (row.isHypArReceiver && row.variantTitle) {
      const variant = document.createElement('p');
      variant.className = 'pick-verify-variant';
      variant.textContent = `Variant: ${row.variantTitle}`;
      info.appendChild(variant);
    }
    info.appendChild(meta);
    const builderQcFailBlock = createBuilderQcFailReasonsBlock(builderQcFailReasons);
    if (builderQcFailBlock) {
      info.appendChild(builderQcFailBlock);
    }
    if (row.requiresRegRemoval) {
      const warningBadge = document.createElement('span');
      warningBadge.className = 'pick-verify-hpa-tank-badge';
      warningBadge.textContent = 'REG REMOVAL REQUIRED';
      info.appendChild(warningBadge);
    }
    if (scanRequired) {
      const scanBadge = document.createElement('span');
      scanBadge.className = 'pick-verify-scan-required-badge';
      scanBadge.textContent = 'SCAN REQUIRED';
      scanBadge.title = 'Scan the barcode or hold this row for 5 seconds.';
      info.appendChild(scanBadge);
    }
    if (row.isWholesaleBundle && Array.isArray(row.bundleParts) && row.bundleParts.length > 0) {
      const partsList = document.createElement('ul');
      partsList.className = 'pick-verify-bundle-parts';

      row.bundleParts.forEach((part) => {
        const partItem = document.createElement('li');
        const partSku = String(part?.sku || '').trim();
        const partName = String(part?.productName || '').trim();
        const partQty = Math.max(1, Number(part?.quantity) || 1);
        const label = [partSku, partName && partName !== partSku ? partName : '']
          .filter(Boolean)
          .join(' - ');
        appendSkuWithPickType(
          partItem,
          partQty > 1 ? `${label} x${partQty}` : label,
          getVerifyBundlePartPickTypeLabel(row, partSku)
        );
        partsList.appendChild(partItem);
      });

      info.appendChild(partsList);
    }

    const progress = document.createElement(qcModeEnabled ? 'div' : 'p');
    progress.className = qcModeEnabled
      ? 'pick-verify-item-progress pick-qc-item-progress'
      : 'pick-verify-item-progress';
    if (qcModeEnabled) {
      const passed = document.createElement('span');
      passed.className = 'pick-qc-item-progress__pass';
      passed.textContent = `Pass ${getQcRowPassedQty(row)}`;

      const failed = document.createElement('span');
      failed.className = 'pick-qc-item-progress__fail';
      failed.textContent = `Fail ${getQcRowFailedQty(row)}`;

      const total = document.createElement('span');
      total.className = 'pick-qc-item-progress__total';
      total.textContent = `${getQcRowCheckedQty(row)} / ${row.requiredQty}`;

      progress.appendChild(passed);
      progress.appendChild(failed);
      progress.appendChild(total);
    } else {
      progress.textContent = `${row.scannedQty} / ${row.requiredQty}`;
    }

    const shouldShowProductImageThumb = !qcModeEnabled || Boolean(normalizeImageUrl(row?.imageUrl));
    if (shouldShowProductImageThumb) {
      item.appendChild(createVerifyProductImageThumb(row));
    } else {
      item.classList.add('pick-qc-item--no-thumb');
    }
    item.appendChild(info);
    if (verifyModeEnabled && !wholesaleModeEnabled && !qcModeEnabled) {
      item.appendChild(renderVerifyPickLocations(row));
    }
    item.appendChild(progress);
    if (!usePickStyleVerifyTap) {
      const actions = document.createElement('div');
      actions.className = qcModeEnabled
        ? 'pick-verify-item-actions pick-qc-item-actions'
        : 'pick-verify-item-actions';

      if (qcModeEnabled) {
        const passButton = document.createElement('button');
        passButton.type = 'button';
        passButton.className = 'pick-verify-item-btn pick-qc-item-btn--pass';
        passButton.textContent = 'Pass +1';
        passButton.dataset.role = 'qc-pass';
        passButton.dataset.complete = complete ? '1' : '0';
        passButton.disabled = loading || complete || qcSelfReviewBlocked;
        passButton.addEventListener('click', () => {
          processQcPassManual(row.key);
        });

        const failButton = document.createElement('button');
        failButton.type = 'button';
        failButton.className = 'pick-verify-item-btn pick-qc-item-btn--fail';
        failButton.textContent = 'Fail +1';
        failButton.dataset.role = 'qc-fail';
        failButton.dataset.complete = complete ? '1' : '0';
        failButton.disabled = loading || complete || qcSelfReviewBlocked;
        failButton.addEventListener('click', () => {
          processQcFailManual(row.key);
        });

        const undoPassButton = document.createElement('button');
        undoPassButton.type = 'button';
        undoPassButton.className = 'pick-verify-item-btn pick-qc-item-btn--undo';
        undoPassButton.textContent = '-1 Pass';
        undoPassButton.dataset.role = 'undo-pass';
        undoPassButton.dataset.canUndo = getQcRowPassedQty(row) > 0 ? '1' : '0';
        undoPassButton.disabled = loading || qcSelfReviewBlocked || getQcRowPassedQty(row) <= 0;
        undoPassButton.addEventListener('click', () => {
          processQcUndo(row.key, 'pass');
        });

        const undoFailButton = document.createElement('button');
        undoFailButton.type = 'button';
        undoFailButton.className = 'pick-verify-item-btn pick-qc-item-btn--undo';
        undoFailButton.textContent = '-1 Fail';
        undoFailButton.dataset.role = 'undo-fail';
        undoFailButton.dataset.canUndo = getQcRowFailedQty(row) > 0 ? '1' : '0';
        undoFailButton.disabled = loading || qcSelfReviewBlocked || getQcRowFailedQty(row) <= 0;
        undoFailButton.addEventListener('click', () => {
          processQcUndo(row.key, 'fail');
        });

        actions.appendChild(passButton);
        actions.appendChild(failButton);
        actions.appendChild(undoPassButton);
        actions.appendChild(undoFailButton);
        item.appendChild(actions);
        list.appendChild(item);
        previousBundleGroupId = bundleGroupId;
        if (!bundleGroupId) {
          previousBundleGroupId = '';
        }
        return;
      }

      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'pick-verify-item-btn';
      button.textContent = getVerificationIncrementLabel(row, complete);
      button.dataset.role = 'increment';
      button.dataset.complete = complete ? '1' : '0';
      const builderTimerActive = wholesaleModeEnabled && isBuilderTimerActiveForRow(row.key);
      const builderTimerPausedForRow = wholesaleModeEnabled && isBuilderTimerPausedForRow(row.key);
      button.disabled = loading || complete || builderTimerPausedForRow;
      if (builderTimerPausedForRow) {
        button.title = 'Resume the builder timer before marking this line built.';
      }
      button.addEventListener('click', () => {
        processVerifyManual(row.key);
      });

      const undoButton = document.createElement('button');
      undoButton.type = 'button';
      undoButton.className = 'pick-verify-item-btn pick-verify-item-btn--undo';
      undoButton.textContent = wholesaleModeEnabled
        ? (builderTimerPausedForRow ? 'Resume' : 'Pause')
        : '-1';
      undoButton.dataset.role = wholesaleModeEnabled ? 'timer-toggle' : 'undo';
      undoButton.dataset.canUndo = wholesaleModeEnabled
        ? (builderTimerActive || builderTimerPausedForRow ? '1' : '0')
        : (row.scannedQty > 0 ? '1' : '0');
      undoButton.disabled = loading || (wholesaleModeEnabled
        ? (complete || (!builderTimerActive && !builderTimerPausedForRow))
        : row.scannedQty <= 0);
      undoButton.addEventListener('click', () => {
        if (wholesaleModeEnabled) {
          processBuilderTimerPauseResume(row.key);
          return;
        }
        processVerifyUndo(row.key);
      });

      actions.appendChild(button);
      actions.appendChild(undoButton);
      if (wholesaleModeEnabled) {
        const builderUndoButton = document.createElement('button');
        builderUndoButton.type = 'button';
        builderUndoButton.className = 'pick-verify-item-btn pick-verify-item-btn--undo';
        builderUndoButton.textContent = '-1';
        builderUndoButton.dataset.role = 'undo';
        builderUndoButton.dataset.canUndo = row.scannedQty > 0 ? '1' : '0';
        builderUndoButton.disabled = loading || row.scannedQty <= 0;
        builderUndoButton.addEventListener('click', () => {
          processVerifyUndo(row.key);
        });
        actions.appendChild(builderUndoButton);
      }
      item.appendChild(actions);
    }
    list.appendChild(item);

    if (shouldRenderBundleMarkers && bundleGroupId && bundleGroupId !== nextBundleGroupId && hasFollowingItem) {
      const bundleEndDivider = document.createElement('div');
      bundleEndDivider.className = 'pick-verify-bundle-end-divider';
      bundleEndDivider.textContent = 'End Bundle';
      list.appendChild(bundleEndDivider);
    }

    previousBundleGroupId = bundleGroupId;
    if (!bundleGroupId) {
      previousBundleGroupId = '';
    }
  });

  listCard.appendChild(list);
  container.appendChild(listCard);
  setActionButtonsEnabled(actionButtonsUnlocked);
}

function createQcModePanel() {
  const card = document.createElement('article');
  card.className = 'pick-list-card pick-qc-mode-card';
  const selfQcBlocked = isCurrentUserQcBuilder();
  if (selfQcBlocked) {
    card.classList.add('is-self-qc-blocked');
  }

  const eyebrow = document.createElement('p');
  eyebrow.className = 'pick-qc-mode-card__eyebrow';
  eyebrow.textContent = 'BUILT BY';
  card.appendChild(eyebrow);

  const builder = document.createElement('h2');
  builder.textContent = currentQcBuilderStaff || 'NO BUILDER RECORDED';
  card.appendChild(builder);

  const detail = document.createElement('p');
  detail.className = 'pick-qc-mode-card__detail';
  detail.textContent = selfQcBlocked
    ? getQcSelfReviewBlockedMessage()
    : (currentQcBuilderStaff
    ? 'Mark each adapter, receiver or bundle as QC passed or QC failed.'
    : 'Mark the order as Waiting QC when the builder hands it over, then reload this order.');
  card.appendChild(detail);

  return card;
}

function renderQcOrderSection() {
  renderLineCards(lastRenderedLineItems);
  const container = document.getElementById('pickListLineItems');
  if (!container) return;
  container.prepend(createQcModePanel());
}

function renderCurrentOrderSection() {
  if (isVerificationStyleModeEnabled()) {
    renderVerifyOrderCards();
    return;
  }
  prunePickedRowCountsToRenderedRows();
  if (qcModeEnabled) {
    renderQcOrderSection();
    return;
  }
  renderLineCards(lastRenderedLineItems);
}

function getWholesaleProgressSnapshot() {
  const progressByItemKey = {};
  verifyItems.forEach((row) => {
    const qty = Math.max(0, Math.floor(Number(row.scannedQty) || 0));
    if (qty <= 0) return;
    progressByItemKey[row.key] = qty;
  });
  return progressByItemKey;
}

function updateWholesaleProgressCacheFromState() {
  lastWholesaleProgressByItemKey = getWholesaleProgressSnapshot();
}

async function flushWholesaleProgressSave(force = false) {
  if ((!wholesaleModeEnabled && !force) || !hasRenderedPickList || !currentOrderBarcode) return;

  if (wholesaleSaveInFlight) {
    wholesaleSaveQueued = true;
    return;
  }

  wholesaleSaveInFlight = true;
  wholesaleSaveQueued = false;

  try {
    const response = await fetch('/api/wholesale-progress', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        barcode: currentOrderBarcode,
        progressByItemKey: getWholesaleProgressSnapshot(),
      }),
    });

    const data = await response.json();
    if (!response.ok || !data.success) {
      throw new Error(data.error || 'Failed to save wholesale progress');
    }
    document.dispatchEvent(new Event('order-summary:refresh'));
  } catch (err) {
    console.error('Error saving wholesale progress:', err);
  } finally {
    wholesaleSaveInFlight = false;
    if (wholesaleSaveQueued) {
      wholesaleSaveQueued = false;
      flushWholesaleProgressSave();
    }
  }
}

function scheduleWholesaleProgressSave() {
  if (!wholesaleModeEnabled) return;

  updateWholesaleProgressCacheFromState();

  if (wholesaleSaveTimeoutId) {
    clearTimeout(wholesaleSaveTimeoutId);
  }

  wholesaleSaveTimeoutId = setTimeout(() => {
    wholesaleSaveTimeoutId = null;
    flushWholesaleProgressSave(false);
  }, 200);
}

function incrementVerifyRow(row) {
  if (!row) return { success: false, reason: 'missing_row' };
  if (row.scannedQty >= row.requiredQty) {
    return { success: false, reason: 'already_complete' };
  }
  row.scannedQty += 1;
  return { success: true, row };
}

function decrementVerifyRow(row) {
  if (!row) return { success: false, reason: 'missing_row' };
  if (row.scannedQty <= 0) {
    return { success: false, reason: 'already_zero' };
  }
  row.scannedQty -= 1;
  return { success: true, row };
}

function getVerifyDisplayLabel(row) {
  if (!row) return 'Item';
  if (row.isHypArReceiver && row.variantTitle) {
    return `${row.sku && row.sku !== '(No SKU)' ? row.sku : row.productTitle} - ${row.variantTitle}`;
  }
  if (row.sku && row.sku !== '(No SKU)') return row.sku;
  return row.productName || 'Item';
}

function getQcFailSkuForRow(row) {
  if (!row) return '';
  const sku = normalizeDisplaySku(row.sku);
  if (sku && sku !== 'BUNDLE' && sku !== '(NO SKU)') return sku;

  const fallbackTitle = String(row.bundleGroupTitle || row.productName || '').trim();
  if (row.bundleGroupId) {
    return fallbackTitle ? `BUNDLE: ${fallbackTitle}` : 'BUNDLE';
  }

  return fallbackTitle ? `ITEM: ${fallbackTitle}` : 'ITEM';
}

function findQcRowForSku(sku) {
  const normalizedSku = normalizeDisplaySku(sku);
  if (!normalizedSku) return null;

  return verifyItems.find((row) => normalizeDisplaySku(getQcFailSkuForRow(row)) === normalizedSku)
    || verifyItems.find((row) => normalizeDisplaySku(row?.sku) === normalizedSku)
    || null;
}

function incrementQcRow(row, resultKey) {
  if (!row) return { success: false, reason: 'missing_row' };
  if (isQcRowComplete(row)) return { success: false, reason: 'already_complete' };

  if (resultKey === 'fail') {
    row.failedQty = getQcRowFailedQty(row) + 1;
  } else {
    row.passedQty = getQcRowPassedQty(row) + 1;
  }
  row.scannedQty = getQcRowCheckedQty(row);

  return { success: true, row };
}

function decrementQcRow(row, resultKey) {
  if (!row) return { success: false, reason: 'missing_row' };

  if (resultKey === 'fail') {
    if (getQcRowFailedQty(row) <= 0) return { success: false, reason: 'already_zero' };
    row.failedQty = getQcRowFailedQty(row) - 1;
  } else {
    if (getQcRowPassedQty(row) <= 0) return { success: false, reason: 'already_zero' };
    row.passedQty = getQcRowPassedQty(row) - 1;
  }
  row.scannedQty = getQcRowCheckedQty(row);

  return { success: true, row };
}

function markAllRemainingQcPassed() {
  let changed = false;
  verifyItems.forEach((row) => {
    const requiredQty = Math.max(1, Math.floor(Number(row.requiredQty) || 1));
    const failedQty = getQcRowFailedQty(row);
    const nextPassedQty = Math.max(0, requiredQty - failedQty);
    if (getQcRowPassedQty(row) === nextPassedQty) return;
    row.passedQty = nextPassedQty;
    row.scannedQty = getQcRowCheckedQty(row);
    changed = true;
  });
  return changed;
}

function renderAndSaveQcProgress() {
  renderVerifyOrderCards();
  scheduleQcProgressSave();
}

async function maybeApplyQcPassedForCompleteOrder() {
  if (isCurrentUserQcBuilder()) {
    showQcSelfReviewBlockedWarning();
    return;
  }
  const totals = getQcTotals();
  if (!totals.isComplete || totals.failed > 0) return;
  await runOrderAction('qc_passed');
}

async function processQcPassManual(key) {
  if (!qcModeEnabled) return;
  if (isCurrentUserQcBuilder()) {
    showQcSelfReviewBlockedWarning();
    return;
  }
  if (isCurrentOrderWorkflowBlocked()) {
    showWorkflowBlockedWarning(currentWorkflowBlock?.message);
    return;
  }

  const row = verifyItems.find((item) => item.key === key);
  if (!row) {
    setStatus('Error: QC item not found.', 'error');
    return;
  }

  const result = incrementQcRow(row, 'pass');
  if (!result.success) {
    setStatus(`${getVerifyDisplayLabel(row)} is already fully checked.`, 'info');
    return;
  }

  renderAndSaveQcProgress();
  const totals = getQcTotals();
  playVerifyScanSound();
  if (totals.isComplete && totals.failed <= 0) {
    await maybeApplyQcPassedForCompleteOrder();
    return;
  }

  if (totals.isComplete) {
    setStatus(
      `QC complete for ${currentOrderNumber}: ${totals.passed} passed, ${totals.failed} failed.`,
      'error'
    );
  } else {
    setStatus(`QC pass: ${getVerifyDisplayLabel(row)} (${getQcRowPassedQty(row)} passed, ${getQcRowFailedQty(row)} failed).`, 'success');
  }
}

async function processQcFailManual(key) {
  if (!qcModeEnabled) return;
  if (isCurrentUserQcBuilder()) {
    showQcSelfReviewBlockedWarning();
    return;
  }
  if (isCurrentOrderWorkflowBlocked()) {
    showWorkflowBlockedWarning(currentWorkflowBlock?.message);
    return;
  }

  const row = verifyItems.find((item) => item.key === key);
  if (!row) {
    setStatus('Error: QC item not found.', 'error');
    return;
  }

  if (isQcRowComplete(row)) {
    setStatus(`${getVerifyDisplayLabel(row)} is already fully checked.`, 'info');
    return;
  }

  await runOrderAction('qc_fail', {
    qcFailDefaults: {
      itemKey: row.key,
      sku: getQcFailSkuForRow(row),
    },
  });
}

function processQcUndo(key, resultKey) {
  if (!qcModeEnabled) return;
  if (isCurrentUserQcBuilder()) {
    showQcSelfReviewBlockedWarning();
    return;
  }
  if (isCurrentOrderWorkflowBlocked()) {
    showWorkflowBlockedWarning(currentWorkflowBlock?.message);
    return;
  }

  const row = verifyItems.find((item) => item.key === key);
  if (!row) {
    setStatus('Error: QC item not found.', 'error');
    return;
  }

  const result = decrementQcRow(row, resultKey);
  if (!result.success) {
    setStatus(`${getVerifyDisplayLabel(row)} has no ${resultKey === 'fail' ? 'failed' : 'passed'} QC count to undo.`, 'info');
    return;
  }

  renderAndSaveQcProgress();
  const totals = getQcTotals();
  const label = resultKey === 'fail' ? 'fail' : 'pass';
  setStatus(
    `Undo QC ${label}: ${getVerifyDisplayLabel(row)} (${getQcRowPassedQty(row)} passed, ${getQcRowFailedQty(row)} failed).`,
    totals.isComplete && totals.failed <= 0 ? 'success' : 'info'
  );
}

async function processQcScan(scannedCode) {
  if (!qcModeEnabled) return false;
  if (isCurrentUserQcBuilder()) {
    showQcSelfReviewBlockedWarning();
    return true;
  }
  if (isCurrentOrderWorkflowBlocked()) {
    showWorkflowBlockedWarning(currentWorkflowBlock?.message);
    return true;
  }

  const codeVariants = expandVerifyCodeVariants(scannedCode);
  const normalizedCode = codeVariants[0] || '';
  if (!normalizedCode) {
    setStatus('Error: Empty scan received.', 'error');
    return true;
  }

  const rowKeySeen = new Set();
  const candidates = [];
  codeVariants.forEach((variant) => {
    const variantCandidates = verifyCodeIndex.get(variant) || [];
    variantCandidates.forEach((row) => {
      if (rowKeySeen.has(row.key)) return;
      rowKeySeen.add(row.key);
      candidates.push(row);
    });
  });

  if (!candidates.length) {
    setStatus(`Error: ${normalizedCode} is not on this order.`, 'error');
    return true;
  }

  const target = candidates.find((row) => !isQcRowComplete(row)) || candidates[0];
  const result = incrementQcRow(target, 'pass');
  if (!result.success) {
    setStatus(`${getVerifyDisplayLabel(target)} is already fully checked.`, 'info');
    return true;
  }

  renderAndSaveQcProgress();
  const totals = getQcTotals();
  playVerifyScanSound();
  if (totals.isComplete && totals.failed <= 0) {
    await maybeApplyQcPassedForCompleteOrder();
  } else {
    setStatus(`QC pass: ${getVerifyDisplayLabel(target)} (${getQcRowPassedQty(target)} passed, ${getQcRowFailedQty(target)} failed).`, 'success');
  }

  return true;
}

async function processVerifyTap(key) {
  if (!verifyModeEnabled || wholesaleModeEnabled) return;
  if (isCurrentOrderWorkflowBlocked()) {
    showWorkflowBlockedWarning(currentWorkflowBlock?.message);
    return;
  }

  const row = verifyItems.find((item) => item.key === key);
  if (!row) {
    setStatus('Error: Verification item not found.', 'error');
    return;
  }

  if (isVerifyRowScanRequired(row)) {
    playVerifyErrorSound();
    setStatus(`${getVerifyDisplayLabel(row)} must be barcode scanned or held for 5 seconds.`, 'info');
    return;
  }

  const requiredQty = Math.max(1, Number(row.requiredQty) || 1);
  const wasComplete = row.scannedQty >= requiredQty;
  row.scannedQty = wasComplete ? 0 : Math.min(requiredQty, Math.max(0, Number(row.scannedQty) || 0) + 1);

  renderVerifyOrderCards();
  scheduleVerifyProgressSave();

  const totals = getVerifyTotals();
  if (wasComplete) {
    setStatus(`Cleared: ${getVerifyDisplayLabel(row)} (0/${requiredQty}).`, totals.isComplete ? 'success' : 'info');
    return;
  }

  if (totals.isComplete) {
    playVerifyCompleteSound();
    setStatus(`Order ${currentOrderNumber} fully verified (${totals.scanned}/${totals.required}).`, 'success');
  } else {
    playVerifyScanSound();
    setStatus(`${getManualVerificationVerb()}: ${getVerifyDisplayLabel(row)} (${row.scannedQty}/${row.requiredQty}).`, 'success');
  }
}

async function processVerifyLongPress(key) {
  if (!verifyModeEnabled || wholesaleModeEnabled) return;
  if (isCurrentOrderWorkflowBlocked()) {
    showWorkflowBlockedWarning(currentWorkflowBlock?.message);
    return;
  }

  const row = verifyItems.find((item) => item.key === key);
  if (!row) {
    setStatus('Error: Verification item not found.', 'error');
    return;
  }

  if (!isVerifyRowScanRequired(row)) {
    await processVerifyTap(key);
    return;
  }

  const requiredQty = Math.max(1, Number(row.requiredQty) || 1);
  const wasComplete = row.scannedQty >= requiredQty;
  row.scannedQty = wasComplete ? 0 : requiredQty;

  renderVerifyOrderCards();
  scheduleVerifyProgressSave();

  const totals = getVerifyTotals();
  if (wasComplete) {
    setStatus(`Cleared: ${getVerifyDisplayLabel(row)} (0/${requiredQty}).`, totals.isComplete ? 'success' : 'info');
    return;
  }

  if (totals.isComplete) {
    playVerifyCompleteSound();
    setStatus(`Order ${currentOrderNumber} fully verified (${totals.scanned}/${totals.required}).`, 'success');
  } else {
    playVerifyScanSound();
    setStatus(`Verified: ${getVerifyDisplayLabel(row)} (${row.scannedQty}/${row.requiredQty}).`, 'success');
  }
}

async function processBuilderTimerPauseResume(key) {
  if (!wholesaleModeEnabled) return;
  const row = verifyItems.find((item) => item.key === key);
  if (!row) {
    setStatus('Error: Builder item not found.', 'error');
    return;
  }

  if (isBuilderTimerActiveForRow(key)) {
    await stopActiveBuilderTimer({ reason: 'pause_button', pause: true });
    renderVerifyOrderCards();
    setStatus(`Builder timer paused for ${getVerifyDisplayLabel(row)}. Press Resume before continuing.`, 'info');
    return;
  }

  if (isBuilderTimerPausedForRow(key)) {
    const didStart = await startBuilderTimerForRow(row, { force: true });
    renderVerifyOrderCards();
    setStatus(
      didStart
        ? `Builder timer resumed for ${getVerifyDisplayLabel(row)}.`
        : `Could not resume builder timer for ${getVerifyDisplayLabel(row)}.`,
      didStart ? 'success' : 'error'
    );
    return;
  }

  renderVerifyOrderCards();
  setStatus('The builder timer is already running on the active line.', 'info');
}

function isCurrentOrderWaitingQc() {
  return currentOrderStageKey === 'quality_check'
    || currentOrderTags.some((tag) => String(tag).trim().toLowerCase() === 'waiting_qc');
}

async function maybeApplyWaitingQcForCompleteBuild(expectedBarcode) {
  if (!wholesaleModeEnabled || !expectedBarcode || builderWaitingQcInFlight) return false;
  if (normalizeVerifyCode(currentOrderBarcode) !== normalizeVerifyCode(expectedBarcode)) return false;
  if (!getVerifyTotals().isComplete || verifyItems.some((row) => row.scannedQty < row.requiredQty)) return false;
  if (isCurrentOrderWorkflowBlocked()) return false;
  if (isCurrentOrderWaitingQc()) return true;

  builderWaitingQcInFlight = true;
  try {
    return await runOrderAction('waiting_qc', { automaticBuilderCompletion: true });
  } finally {
    builderWaitingQcInFlight = false;
  }
}

async function processVerifyManual(key) {
  if (!isVerificationStyleModeEnabled()) return;
  if (qcModeEnabled) {
    await processQcPassManual(key);
    return;
  }
  if (isCurrentOrderWorkflowBlocked()) {
    showWorkflowBlockedWarning(currentWorkflowBlock?.message);
    return;
  }

  const row = verifyItems.find((item) => item.key === key);
  if (!row) {
    setStatus('Error: Verification item not found.', 'error');
    return;
  }

  if (row.scannedQty >= row.requiredQty) {
    setStatus(`${getVerifyDisplayLabel(row)} is already fully ${wholesaleModeEnabled ? 'built' : 'scanned'}.`, 'info');
    return;
  }

  const buildOrderBarcode = currentOrderBarcode;

  if (wholesaleModeEnabled && isBuilderTimerPausedForRow(row.key)) {
    renderVerifyOrderCards();
    setStatus(`Resume the builder timer for ${getVerifyDisplayLabel(row)} before marking it built.`, 'info');
    return;
  }

  if (wholesaleModeEnabled) {
    await startBuilderTimerForRow(row, { force: true });
  }

  if (wholesaleModeEnabled) {
    const actionResult = await runOrderAction('wholesale_adapter_built', {
      buildItemKey: row.key, buildUnitNumber: row.scannedQty + 1,
    });
    if (actionResult !== true) {
      await stopActiveBuilderTimer({ reason: 'build_action_failed', pause: true });
      renderVerifyOrderCards();
      return;
    }
  }

  const result = incrementVerifyRow(row);
  if (!result.success) {
    setStatus(`${getVerifyDisplayLabel(row)} is already fully ${wholesaleModeEnabled ? 'built' : 'scanned'}.`, 'info');
    return;
  }

  if (wholesaleModeEnabled && row.scannedQty >= row.requiredQty) {
    await stopActiveBuilderTimer({ reason: 'line_complete', pause: false });
    await syncBuilderTimerForCurrentState({ force: true });
  }

  renderVerifyOrderCards();
  if (wholesaleModeEnabled) {
    scheduleWholesaleProgressSave();
  } else {
    scheduleVerifyProgressSave();
  }
  const totals = getVerifyTotals();
  if (totals.isComplete) {
    playVerifyCompleteSound();
    if (wholesaleModeEnabled) {
      await maybeApplyWaitingQcForCompleteBuild(buildOrderBarcode);
    } else {
      setStatus(`Order ${currentOrderNumber} fully verified (${totals.scanned}/${totals.required}).`, 'success');
    }
  } else {
    playVerifyScanSound();
    setStatus(`${getManualVerificationVerb()}: ${getVerifyDisplayLabel(row)} (${row.scannedQty}/${row.requiredQty}).`, 'success');
  }
}

async function processVerifyUndo(key) {
  if (!isVerificationStyleModeEnabled()) return;
  if (qcModeEnabled) {
    processQcUndo(key, 'pass');
    return;
  }
  if (isCurrentOrderWorkflowBlocked()) {
    showWorkflowBlockedWarning(currentWorkflowBlock?.message);
    return;
  }

  const row = verifyItems.find((item) => item.key === key);
  if (!row) {
    setStatus('Error: Verification item not found.', 'error');
    return;
  }

  if (wholesaleModeEnabled) {
    if (loading || row.scannedQty <= 0) return;
    setLoading(true);
    try {
      const response = await fetch('/api/pick-list/builds/undo', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ barcode: currentOrderBarcode, itemKey: row.key, unitNumber: row.scannedQty }),
      });
      const data = await response.json();
      if (!response.ok || !data.success) throw new Error(data.error || 'Failed to undo build');
      document.dispatchEvent(new Event('order-summary:refresh'));
    } catch (error) {
      setStatus(`Error: ${error.message}`, 'error');
      return;
    } finally {
      setLoading(false);
    }
  }

  const result = decrementVerifyRow(row);
  if (!result.success) {
    setStatus(`${getVerifyDisplayLabel(row)} is already at 0.`, 'info');
    return;
  }

  renderVerifyOrderCards();
  if (wholesaleModeEnabled) {
    scheduleWholesaleProgressSave();
  } else {
    scheduleVerifyProgressSave();
  }
  const totals = getVerifyTotals();
  setStatus(`Undo: ${getVerifyDisplayLabel(row)} (${row.scannedQty}/${row.requiredQty}).`, totals.isComplete ? 'success' : 'info');
}

async function processVerifyScan(scannedCode) {
  if (!isVerificationStyleModeEnabled()) return false;
  if (qcModeEnabled) {
    return processQcScan(scannedCode);
  }
  if (isCurrentOrderWorkflowBlocked()) {
    showWorkflowBlockedWarning(currentWorkflowBlock?.message);
    return true;
  }

  const codeVariants = expandVerifyCodeVariants(scannedCode);
  const normalizedCode = codeVariants[0] || '';
  if (!normalizedCode) {
    setStatus('Error: Empty scan received.', 'error');
    return true;
  }

  const rowKeySeen = new Set();
  const candidates = [];
  codeVariants.forEach((variant) => {
    const variantCandidates = verifyCodeIndex.get(variant) || [];
    variantCandidates.forEach((row) => {
      if (rowKeySeen.has(row.key)) return;
      rowKeySeen.add(row.key);
      candidates.push(row);
    });
  });

  if (!candidates.length) {
    setStatus(`Error: ${normalizedCode} is not on this order.`, 'error');
    return true;
  }

  const target = candidates.find((row) => row.scannedQty < row.requiredQty) || candidates[0];
  if (target.scannedQty >= target.requiredQty) {
    setStatus(`${getVerifyDisplayLabel(target)} is already fully ${wholesaleModeEnabled ? 'built' : 'scanned'}.`, 'info');
    return true;
  }

  const buildOrderBarcode = currentOrderBarcode;

  if (wholesaleModeEnabled && isBuilderTimerPausedForRow(target.key)) {
    renderVerifyOrderCards();
    setStatus(`Resume the builder timer for ${getVerifyDisplayLabel(target)} before marking it built.`, 'info');
    return true;
  }

  if (wholesaleModeEnabled) {
    await startBuilderTimerForRow(target, { force: true });
  }

  if (wholesaleModeEnabled) {
    const actionResult = await runOrderAction('wholesale_adapter_built', {
      buildItemKey: target.key, buildUnitNumber: target.scannedQty + 1,
    });
    if (actionResult !== true) {
      await stopActiveBuilderTimer({ reason: 'build_action_failed', pause: true });
      renderVerifyOrderCards();
      return true;
    }
  }

  const result = incrementVerifyRow(target);

  if (!result.success) {
    setStatus(`${getVerifyDisplayLabel(target)} is already fully ${wholesaleModeEnabled ? 'built' : 'scanned'}.`, 'info');
    return true;
  }

  if (wholesaleModeEnabled && target.scannedQty >= target.requiredQty) {
    await stopActiveBuilderTimer({ reason: 'line_complete', pause: false });
    await syncBuilderTimerForCurrentState({ force: true });
  }

  renderVerifyOrderCards();
  if (wholesaleModeEnabled) {
    scheduleWholesaleProgressSave();
  } else {
    scheduleVerifyProgressSave();
  }
  const totals = getVerifyTotals();

  if (totals.isComplete) {
    playVerifyCompleteSound();
    if (wholesaleModeEnabled) {
      await maybeApplyWaitingQcForCompleteBuild(buildOrderBarcode);
    } else {
      setStatus(`Order ${currentOrderNumber} fully verified (${totals.scanned}/${totals.required}).`, 'success');
    }
  } else {
    playVerifyScanSound();
    setStatus(`${getVerificationVerb()} ${getVerifyDisplayLabel(target)} (${target.scannedQty}/${target.requiredQty}).`, 'success');
  }

  return true;
}

function openAwaitingPartsDialog(orderId, lineItems = lastRenderedLineItems) {
  const modal = document.getElementById('awaitingPartsModal');
  const form = document.getElementById('awaitingPartsForm');
  if (!modal || !form) return;

  form.innerHTML = '';
  const modalCatalog = buildAwaitingPartsCatalog(lineItems);
  getCurrentAwaitingPartsSelection().forEach((item) => {
    const sku = normalizeDisplaySku(item?.sku || item?.partSku);
    if (!sku || modalCatalog.has(sku)) return;
    modalCatalog.set(sku, {
      sku,
      quantity: Math.max(1, Number(item?.quantity) || 1),
      contexts: ['Currently awaiting (not on current pick list)'],
      location: '',
      note: '',
      type: '',
      pickType: '',
    });
  });

  const modalItems = Array.from(modalCatalog.values())
    .sort((left, right) => left.sku.localeCompare(right.sku));

  if (!modalItems.length) {
    const empty = document.createElement('p');
    empty.className = 'pick-list-empty';
    empty.textContent = 'No SKU or component rows available to mark as awaiting parts.';
    form.appendChild(empty);
  }

  modalItems.forEach((item) => {
    const label = document.createElement('label');
    label.className = 'pick-modal-item';
    const currentQty = getAwaitingPartsQty(item.sku);
    const suggestedQty = Math.max(1, Number(item.quantity) || 1);
    const maxQty = Math.max(suggestedQty, currentQty || 0, 1);
    const defaultQty = currentQty > 0 ? currentQty : suggestedQty;

    const checkbox = document.createElement('input');
    checkbox.type = 'checkbox';
    checkbox.value = item.sku;
    checkbox.checked = currentQty > 0;

    const body = document.createElement('div');
    body.className = 'pick-modal-item__body';

    const textWrap = document.createElement('div');
    textWrap.className = 'pick-modal-item__text';

    const text = document.createElement('span');
    appendSkuWithPickType(
      text,
      suggestedQty > 1 ? `${item.sku} x${suggestedQty}` : item.sku,
      item.pickType || item.type
    );

    const metaParts = [];
    if (item.contexts.length > 0) {
      const visibleContexts = item.contexts.slice(0, 2);
      const remainingContextCount = Math.max(0, item.contexts.length - visibleContexts.length);
      metaParts.push(
        visibleContexts.join(' | ') + (remainingContextCount > 0 ? ` | +${remainingContextCount} more` : '')
      );
    }
    if (item.location) {
      metaParts.push(`Loc: ${item.location}`);
    }
    if (item.note) {
      metaParts.push(item.note);
    }

    textWrap.appendChild(text);
    if (metaParts.length > 0) {
      const meta = document.createElement('small');
      meta.className = 'pick-modal-item__meta';
      meta.textContent = metaParts.join(' | ');
      textWrap.appendChild(meta);
    }

    const qtyInput = document.createElement('input');
    qtyInput.type = 'number';
    qtyInput.className = 'pick-modal-qty';
    qtyInput.min = '1';
    qtyInput.step = '1';
    qtyInput.max = String(maxQty);
    qtyInput.value = String(defaultQty);
    qtyInput.dataset.sku = item.sku;
    qtyInput.disabled = !checkbox.checked;

    checkbox.addEventListener('change', () => {
      qtyInput.disabled = !checkbox.checked;
    });

    body.appendChild(textWrap);
    body.appendChild(qtyInput);
    label.appendChild(checkbox);
    label.appendChild(body);
    form.appendChild(label);
  });

  form.dataset.orderId = orderId;
  modal.classList.add('is-open');
}

function closeAwaitingPartsDialog({ clearPendingReminder = false } = {}) {
  const modal = document.getElementById('awaitingPartsModal');
  const form = document.getElementById('awaitingPartsForm');

  if (modal) modal.classList.remove('is-open');
  if (form) {
    form.innerHTML = '';
    form.dataset.orderId = '';
  }
  if (clearPendingReminder) {
    pendingActionReminderTarget = null;
  }
}

function cancelAwaitingPartsDialog() {
  closeAwaitingPartsDialog({ clearPendingReminder: true });
}

async function submitAwaitingParts() {
  const form = document.getElementById('awaitingPartsForm');
  if (!form) return;

  const orderId = form.dataset.orderId;
  const items = Array.from(form.querySelectorAll('input[type="checkbox"]:checked')).map((input) => {
    const sku = input.value;
    const qtyInput = form.querySelector(`.pick-modal-qty[data-sku="${CSS.escape(sku)}"]`);
    return {
      sku,
      quantity: Math.max(1, Number(qtyInput?.value) || 1),
    };
  });

  if (!orderId) {
    setStatus('Error: Missing order id for awaiting parts.', 'error');
    return;
  }

  const saved = await saveAwaitingPartsSelection({
    orderId,
    items,
    closeDialog: true,
  });

  if (saved && pendingActionReminderTarget) {
    if (hasActionForCurrentOrder()) {
      continueActionReminderTarget();
    } else {
      pendingActionReminderTarget = null;
    }
  }
}

function openQcFailDialog(orderId, lineItems, defaults = {}) {
  const modal = document.getElementById('qcFailModal');
  const skuSelect = document.getElementById('qcFailSku');
  const reasonInput = document.getElementById('qcFailReason');
  if (!modal || !skuSelect || !reasonInput) return;

  skuSelect.innerHTML = '';

  if (qcModeEnabled && verifyItems.length) {
    const defaultItemKey = String(defaults?.itemKey || '').trim();
    const defaultSku = normalizeDisplaySku(defaults?.sku);
    let firstAvailableOption = null;
    let selectedOption = null;

    verifyItems.forEach((row) => {
      const sku = getQcFailSkuForRow(row);
      if (!sku) return;

      const checkedQty = getQcRowCheckedQty(row);
      const requiredQty = Math.max(1, Math.floor(Number(row.requiredQty) || 1));
      const option = document.createElement('option');
      option.value = row.key;
      option.dataset.qcItemKey = row.key;
      option.dataset.sku = sku;
      option.textContent = `${formatSkuWithPickTypeText(sku, getVerifyPickTypeLabel(row))} - ${row.productName || sku} (${checkedQty}/${requiredQty} checked)`;
      option.disabled = checkedQty >= requiredQty && row.key !== defaultItemKey;
      skuSelect.appendChild(option);

      if (!option.disabled && !firstAvailableOption) {
        firstAvailableOption = option;
      }
      if (
        defaultItemKey ? row.key === defaultItemKey : (defaultSku && normalizeDisplaySku(sku) === defaultSku)
      ) {
        selectedOption = option;
      }
    });

    if (!skuSelect.options.length) {
      setStatus('Error: No item found on this order to mark as QC fail.', 'error');
      return;
    }

    (selectedOption || firstAvailableOption || skuSelect.options[0]).selected = true;
  } else {
    const uniqueSkuItems = [];
    const seenSkus = new Set();

    (lineItems || []).forEach((item) => {
      if (!item || !item.sku) return;
      if (seenSkus.has(item.sku)) return;
      seenSkus.add(item.sku);
      uniqueSkuItems.push(item);
    });

    uniqueSkuItems.forEach((item) => {
      const option = document.createElement('option');
      option.value = item.sku;
      option.dataset.sku = item.sku;
      option.textContent = `${formatSkuWithPickTypeText(item.sku, item.pickType || item.lineType)} - ${item.title || ''}`;
      skuSelect.appendChild(option);
    });

    if (!uniqueSkuItems.length) {
      setStatus('Error: No SKU found on this order to mark as QC fail.', 'error');
      return;
    }
  }

  skuSelect.dataset.orderId = orderId;
  skuSelect.dataset.qcItemKey = String(defaults?.itemKey || '').trim();
  reasonInput.value = '';
  modal.classList.add('is-open');
}

function closeQcFailDialog() {
  const modal = document.getElementById('qcFailModal');
  const skuSelect = document.getElementById('qcFailSku');
  const reasonInput = document.getElementById('qcFailReason');

  if (modal) modal.classList.remove('is-open');
  if (skuSelect) {
    skuSelect.innerHTML = '';
    skuSelect.dataset.orderId = '';
    skuSelect.dataset.qcItemKey = '';
  }
  if (reasonInput) reasonInput.value = '';
}

function openOnHoldDialog(orderId) {
  const modal = document.getElementById('onHoldModal');
  const reasonInput = document.getElementById('onHoldReason');
  if (!modal || !reasonInput) return;

  reasonInput.dataset.orderId = String(orderId || '').trim().toUpperCase();
  reasonInput.value = '';
  modal.classList.add('is-open');
  window.requestAnimationFrame(() => reasonInput.focus());
}

function closeOnHoldDialog() {
  const modal = document.getElementById('onHoldModal');
  const reasonInput = document.getElementById('onHoldReason');

  if (modal) modal.classList.remove('is-open');
  if (reasonInput) {
    reasonInput.dataset.orderId = '';
    reasonInput.value = '';
  }
}

async function submitOnHold() {
  const reasonInput = document.getElementById('onHoldReason');
  if (!reasonInput) return;

  const orderId = String(reasonInput.dataset.orderId || '').trim().toUpperCase();
  const reason = reasonInput.value.trim();

  if (!orderId) {
    setStatus('Error: Missing order id for On Hold.', 'error');
    return;
  }

  if (!reason) {
    setStatus('Enter a reason for putting this order on hold.', 'error');
    reasonInput.focus();
    return;
  }

  if (loading) return;

  setLoading(true);
  setStatus('Applying On Hold...', 'info');

  try {
    const response = await fetch('/api/tag-order', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ barcode: orderId, tag: 'on_hold', reason }),
    });

    const data = await response.json();
    if (!response.ok || !data.success) {
      throw new Error(data.error || 'Failed to apply action');
    }

    lastActionTag = 'on_hold';
    lastActionBarcode = orderId;
    closeOnHoldDialog();
    setStatus(
      appendActionWarnings(`Order ${data.orderNumber} put on hold by ${data.staff}: ${reason}`, data),
      'success'
    );
  } catch (err) {
    setStatus(`Error: ${err.message}`, 'error');
  } finally {
    setLoading(false);
  }
}

async function submitQcFail() {
  const skuSelect = document.getElementById('qcFailSku');
  const reasonInput = document.getElementById('qcFailReason');
  if (!skuSelect || !reasonInput) return;

  if (isCurrentUserQcBuilder()) {
    showQcSelfReviewBlockedWarning();
    return;
  }

  const selectedOption = skuSelect.selectedOptions?.[0] || null;
  const orderId = skuSelect.dataset.orderId;
  const sku = selectedOption?.dataset?.sku || skuSelect.value;
  const qcItemKey = selectedOption?.dataset?.qcItemKey || skuSelect.dataset.qcItemKey || '';
  const reason = reasonInput.value.trim();

  if (!orderId) {
    setStatus('Error: Missing order id for QC fail.', 'error');
    return;
  }

  if (!sku) {
    setStatus('Select a SKU for QC fail.', 'error');
    return;
  }

  if (!reason) {
    setStatus('Enter a reason for QC fail.', 'error');
    return;
  }

  if (loading) return;

  setLoading(true);
  try {
    const response = await fetch('/api/qc-fail', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ orderId, sku, reason }),
    });

    const data = await response.json();
    if (!response.ok || !data.success) {
      throw new Error(data.error || 'Failed to save QC fail');
    }

    if (data.qcFailReason) {
      const [savedReason] = normalizeQcFailReasons([data.qcFailReason]);
      if (savedReason) {
        currentQcFailReasons = [
          savedReason,
          ...currentQcFailReasons.filter((item) => Number(item.id || 0) !== Number(savedReason.id || 0)),
        ];
        renderOrderHeaderMeta();
      }
    }

    closeQcFailDialog();
    if (qcModeEnabled) {
      const row = verifyItems.find((item) => item.key === qcItemKey) || findQcRowForSku(sku);
      const result = incrementQcRow(row, 'fail');
      if (result.success) {
        renderAndSaveQcProgress();
        const totals = getQcTotals();
        setStatus(
          `QC fail saved for ${sku}: ${reason}. ${totals.passed} passed, ${totals.failed} failed.`,
          'error'
        );
      } else {
        setStatus(
          `QC fail reason saved for ${sku}: ${reason}. Count was not changed because the item is already fully checked.`,
          'info'
        );
      }
    } else {
      setStatus(
        `QC fail saved for ${sku}: ${reason}. Last waiting_qc by: ${data.latestWaitingQcStaff || 'No waiting_qc record found'}`,
        'success'
      );
    }
  } catch (err) {
    setStatus(`Error: ${err.message}`, 'error');
  } finally {
    setLoading(false);
  }
}

async function runOrderAction(tag, options = {}) {
  const normalizedBarcode = String(currentOrderBarcode || '').trim().toUpperCase();
  if (!normalizedBarcode) {
    setStatus('Scan an order first to enable actions.', 'error');
    focusBarcodeInput({ selectAll: true });
    return false;
  }

  if (isCurrentOrderWorkflowBlocked()) {
    showWorkflowBlockedWarning(currentWorkflowBlock?.message);
    return false;
  }

  if (tag === 'packaged' && isPackagedActionLocked()) {
    setStatus('Complete Verify Order before marking this order as Packaged.', 'error');
    return false;
  }

  if (isQcSelfReviewActionBlocked(tag)) {
    showQcSelfReviewBlockedWarning();
    return false;
  }

  if (qcModeEnabled && tag === 'qc_passed' && verifyItems.length) {
    const totals = getQcTotals();
    if (totals.failed > 0) {
      setStatus('QC has failed items. Clear failed counts before marking the order QC passed.', 'error');
      return false;
    }
  }

  if (loading || isAnyDialogOpen()) return false;

  const isDuplicate =
    lastActionTag === tag &&
    lastActionBarcode === normalizedBarcode &&
    !NON_DEDUPE_ACTION_TAGS.has(tag);

  if (isDuplicate) {
    if (qcModeEnabled && tag === 'qc_passed' && verifyItems.length) {
      if (markAllRemainingQcPassed()) {
        renderAndSaveQcProgress();
        const totals = getQcTotals();
        setStatus(`QC counts marked passed for ${currentOrderNumber} (${totals.passed}/${totals.required}).`, 'success');
        return true;
      }
    }
    setStatus(`Skipped duplicate action: ${formatActionLabel(tag)}.`, 'info');
    return true;
  }

  if (tag === 'awaiting_parts') {
    openAwaitingPartsDialog(normalizedBarcode, lastRenderedLineItems);
    return 'dialog';
  }

  if (tag === 'on_hold') {
    openOnHoldDialog(normalizedBarcode);
    return 'dialog';
  }

  setLoading(true);
  setStatus(`Applying ${formatActionLabel(tag)}...`, 'info');

  try {
    const response = await fetch('/api/tag-order', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        barcode: normalizedBarcode, tag,
        buildItemKey: options.buildItemKey, buildUnitNumber: options.buildUnitNumber,
      }),
    });

    const data = await response.json();
    if (!response.ok || !data.success) {
      throw new Error(data.error || 'Failed to apply action');
    }

    lastActionTag = tag;
    lastActionBarcode = normalizedBarcode;
    applyOrderHeaderData(data, { fallbackTag: tag });
    if (qcModeEnabled && tag === 'qc_passed' && verifyItems.length) {
      markAllRemainingQcPassed();
      scheduleQcProgressSave();
    }
    if (tag === 'racked_up') {
      recordLastRackedOrder({
        orderNumber: data.orderNumber || currentOrderNumber,
        barcode: normalizedBarcode,
      });
    }

    if (tag === 'wholesale_adapter_built') {
      setStatus(
        appendActionWarnings(
          `Order ${data.orderNumber} builder scan recorded by ${data.staff}. Total scans: ${data.wholesaleAdapterBuiltCount ?? 1}`,
          data
        ),
        'success'
      );
    } else if (tag === 'waiting_qc') {
      setStatus(
        appendActionWarnings(
          options.automaticBuilderCompletion
            ? `Build complete. Order ${data.orderNumber} automatically marked Waiting QC by ${data.staff}.`
            : `Order ${data.orderNumber} marked Waiting QC by ${data.staff}.`,
          data
        ),
        'success'
      );
    } else if (qcModeEnabled && tag === 'qc_passed' && verifyItems.length) {
      const totals = getQcTotals();
      setStatus(
        appendActionWarnings(
          `Order ${data.orderNumber} QC passed by ${data.staff}. ${totals.passed}/${totals.required} passed.`,
          data
        ),
        'success'
      );
    } else {
      setStatus(
        appendActionWarnings(`Order ${data.orderNumber} tagged ${tag} successfully by ${data.staff}`, data),
        'success'
      );
    }
    const shouldAdvanceNewOrderQueue = tag === 'racked_up' && isCurrentNewOrderQueueOrder();

    if (tag === 'awaiting_parts') {
      openAwaitingPartsDialog(normalizedBarcode, lastRenderedLineItems);
    } else if (tag === 'qc_fail') {
      openQcFailDialog(normalizedBarcode, data.lineItems || [], options?.qcFailDefaults || {});
    } else if (hasRenderedPickList) {
      setCurrentAwaitingPartsItems([]);
      renderCurrentOrderSection();
    }
    if (shouldAdvanceNewOrderQueue) {
      window.setTimeout(() => {
        handleNewOrderQueueRackedOrder();
      }, 0);
    }
    return true;
  } catch (err) {
    setStatus(options.automaticBuilderCompletion
      ? `Build complete, but Waiting QC could not be applied: ${err.message}. Press Waiting QC to retry.`
      : `Error: ${err.message}`, 'error');
    return false;
  } finally {
    setLoading(false);
  }
}

async function fetchPickList(barcodeInput, { skipActionReminder = false } = {}) {
  const barcode = String(barcodeInput || '').trim().toUpperCase();
  if (!barcode) {
    setStatus('Enter or scan an order barcode.', 'error');
    return;
  }

  if (!barcode.startsWith('AT') && !barcode.startsWith('#')) {
    setStatus('Invalid code. Scan an AT barcode or open by Shopify order number.', 'error');
    return;
  }

  if (loading || isAnyDialogOpen()) return;

  if (!skipActionReminder && shouldShowOrderActionReminder({ nextLookup: barcode })) {
    openOrderActionReminderDialog({ lookup: barcode });
    return;
  }

  if (currentOrderBarcode && !isCurrentOrderLookup(barcode)) {
    await stopActiveBuilderTimer({ reason: 'order_changed', pause: false });
  }
  await flushPendingPickedRowCountsSave();
  await flushPendingVerifyProgressSave();
  await flushPendingQcProgressSave();
  scrollPickListToTop();

  setLoading(true);
  setStatus('Loading order and building pick list...', 'info');

  try {
    const response = await fetch('/api/pick-list', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ barcode }),
    });

    const data = await response.json();
    if (!response.ok || !data.success) {
      if (data.workflowBlocked) {
        setOrderLookupInUrl(barcode);
        clearLoadedOrderState({ preserveOrderLookup: true });
        currentOrderBarcode = barcode;
        currentOrderNumber = data.orderNumber || barcode;
        setHpaTankShippingWarning(data.hpaTankShippingWarning);
        setWholesaleOrderWarning(data.wholesaleOrderWarning);
        applyOrderHeaderData(data);
        playVerifyErrorSound();
        setStatus(data.error || 'This order cannot be picked or built.', 'error');
        return;
      }

      if (response.status === 404) {
        clearLoadedOrderState();
      }

      throw new Error(data.error || 'Failed to load pick list');
    }

    currentOrderId = String(data.orderId || '').trim();
    currentOrderAdminUrl = String(data.orderAdminUrl || '').trim();
    currentOrderBarcode = data.barcode;
    currentOrderNumber = data.orderNumber;
    currentOrderNote = data.orderNote || '';
    currentOrderHumanNote = data.orderHumanNote || '';
    currentOrderTimeline = Array.isArray(data.orderTimeline) ? data.orderTimeline : [];
    currentOrderFinancialStatus = String(data.orderFinancialStatus || '').trim();
    setHpaTankShippingWarning(data.hpaTankShippingWarning);
    setWholesaleOrderWarning(data.wholesaleOrderWarning);
    resetShippingPanelState(data.barcode);
    setCurrentAwaitingPartsItems(Array.isArray(data.awaitingPartsItems) ? data.awaitingPartsItems : []);
    setOrderLookupInUrl(data.barcode || barcode);
    currentWorkflowBlock = data.workflowBlocked
      ? {
          blocked: true,
          code: data.workflowBlockCode || '',
          status: data.workflowStatus || '',
          message: data.workflowWarning || data.error || 'This order cannot be picked or built.',
        }
      : null;
    setActionButtonsEnabled(true);

    applyOrderHeaderData(data);
    renderWorkflowAlert();

    lastRenderedLineItems = Array.isArray(data.lineItems) ? data.lineItems : [];
    lastOrderItems = Array.isArray(data.orderItems) ? data.orderItems : [];
    refreshAwaitingPartsCatalog(lastRenderedLineItems);
    lastWholesaleProgressByItemKey =
      data.wholesaleProgressByItemKey && typeof data.wholesaleProgressByItemKey === 'object'
        ? data.wholesaleProgressByItemKey
        : {};
    lastVerifyProgressByItemKey =
      data.verifyProgressByItemKey && typeof data.verifyProgressByItemKey === 'object'
        ? data.verifyProgressByItemKey
        : {};
    lastQcProgressByItemKey =
      data.qcProgressByItemKey && typeof data.qcProgressByItemKey === 'object'
        ? data.qcProgressByItemKey
        : {};
    setBuilderTimeByItemKeyFromPayload(data.builderTimeByItemKey);
    builderTimerPaused = false;
    builderTimerPausedItemKey = '';
    setPickedRowCountsFromPayload(data.pickedRowCounts);
    pickerVariantProgressNeedsReview = false;
    buildVerifyState(
      lastOrderItems,
      wholesaleModeEnabled
        ? lastWholesaleProgressByItemKey
        : (qcModeEnabled ? lastQcProgressByItemKey : (verifyModeEnabled ? lastVerifyProgressByItemKey : null))
    );
    hasRenderedPickList = true;
    prunePickedRowCountsToRenderedRows();
    await syncBuilderTimerForCurrentState({ force: true });
    renderCurrentOrderSection();
    renderOrderTimeline();

    const barcodeInputEl = document.getElementById('pickListBarcode');
    if (barcodeInputEl) {
      barcodeInputEl.value = '';
    }
    focusBarcodeInput();

    if (currentWorkflowBlock) {
      showWorkflowBlockedWarning(currentWorkflowBlock.message);
      return;
    }

    const noteState = data.notesEnabled
      ? (data.notesLoaded ? ' Notes loaded.' : ' Notes unavailable for this refresh.')
      : '';
    const bundleState = data.bundleMetadataSupported === false
      ? ' Bundle grouping unavailable from Shopify API for this shop version.'
      : '';
    setStatus(`Pick list ready. Sheet rows loaded: ${data.sheetSkuCount}.${noteState}${bundleState}`, 'success');
  } catch (err) {
    setStatus(`Error: ${err.message}`, 'error');
  } finally {
    setLoading(false);
  }
}

function resetHidBuffer() {
  hidBuffer = '';
  hidLastKeyAt = 0;
  if (hidBufferTimeoutId) {
    clearTimeout(hidBufferTimeoutId);
    hidBufferTimeoutId = null;
  }
}

function setupHidScan() {
  const body = document.body;
  const hidEnabled = body?.dataset?.enableHidScan === 'true';
  if (!hidEnabled) return;

  const INTER_KEY_TIMEOUT_MS = 80;
  const BUFFER_RESET_MS = 200;
  const MIN_SCAN_LENGTH = 3;

  document.addEventListener('keydown', async (event) => {
    if (loading) return;

    const actionReminderOpen = isOrderActionReminderDialogOpen();
    if (isAnyDialogOpen() && !actionReminderOpen) return;

    const target = event.target;
    const tagName = target?.tagName?.toLowerCase();
    if (tagName === 'input' || tagName === 'textarea' || target?.isContentEditable) {
      return;
    }

    const now = Date.now();
    if (hidLastKeyAt && now - hidLastKeyAt > INTER_KEY_TIMEOUT_MS) {
      resetHidBuffer();
    }
    hidLastKeyAt = now;

    if (event.key === 'Enter') {
      const scannedCode = hidBuffer.trim();
      resetHidBuffer();

      if (scannedCode.length >= MIN_SCAN_LENGTH) {
        const input = document.getElementById('pickListBarcode');
        const normalized = normalizeVerifyCode(scannedCode);
        const isOrderCode = normalized.startsWith('AT');

        if (actionReminderOpen) {
          if (!handleOrderActionReminderScan(scannedCode)) {
            setStatus('Scan the order label again to continue without action.', 'info');
          }
          return;
        }

        if (isVerificationStyleModeEnabled() && hasRenderedPickList && !isOrderCode) {
          await processVerifyScan(scannedCode);
          return;
        }

        if (input) {
          input.value = scannedCode;
        }
        fetchPickList(scannedCode);
      }
      return;
    }

    if (event.key.length === 1) {
      hidBuffer += event.key;
    }

    if (hidBufferTimeoutId) {
      clearTimeout(hidBufferTimeoutId);
    }
    hidBufferTimeoutId = setTimeout(resetHidBuffer, BUFFER_RESET_MS);
  });
}

function registerOrderActionReminderNavigationGuards() {
  window.addEventListener('beforeunload', (event) => {
    sendPickedRowCountsBeacon();
    sendVerifyProgressBeacon();
    sendQcProgressBeacon();
    void stopActiveBuilderTimer({ reason: 'beforeunload', pause: true, useBeacon: true });
    if (suppressNextActionReminderUnload) return;
    if (!shouldShowOrderActionReminder()) return;

    event.preventDefault();
    event.returnValue = '';
  });

  window.addEventListener('pagehide', () => {
    void stopActiveBuilderTimer({ reason: 'pagehide', pause: true, useBeacon: true });
  });

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') {
      void stopActiveBuilderTimer({ reason: 'hidden', pause: true, useBeacon: true });
    } else if (document.visibilityState === 'visible' && wholesaleModeEnabled && hasRenderedPickList) {
      renderCurrentOrderSection();
    }
  });

  document.querySelectorAll('a[href]').forEach((link) => {
    link.addEventListener('click', (event) => {
      if (
        event.defaultPrevented ||
        event.button !== 0 ||
        event.metaKey ||
        event.ctrlKey ||
        event.shiftKey ||
        event.altKey ||
        (link.target && link.target !== '_self')
      ) {
        return;
      }

      if (!shouldShowOrderActionReminder()) return;

      event.preventDefault();
      openOrderActionReminderDialog({ href: link.href });
    });
  });
}

function registerModalHandlers() {
  const awaitingPartsModal = document.getElementById('awaitingPartsModal');
  const printQueueResultModal = document.getElementById('awaitingPrintQueueResultModal');
  const qcFailModal = document.getElementById('qcFailModal');
  const onHoldModal = document.getElementById('onHoldModal');
  const orderActionReminderModal = document.getElementById('orderActionReminderModal');
  const verifyShippingModal = document.getElementById('verifyShippingModal');
  const bagLabelsModal = document.getElementById('bagLabelsModal');
  const hpaTankRegRemovalModal = document.getElementById('hpaTankRegRemovalModal');
  const productImageModal = document.getElementById('productImageModal');

  const awaitingCancel = document.getElementById('awaitingPartsCancelBtn');
  const awaitingConfirm = document.getElementById('awaitingPartsConfirmBtn');
  const printQueueResultClose = document.getElementById('awaitingPrintQueueResultCloseBtn');
  const qcCancel = document.getElementById('qcFailCancelBtn');
  const qcConfirm = document.getElementById('qcFailConfirmBtn');
  const onHoldCancel = document.getElementById('onHoldCancelBtn');
  const onHoldConfirm = document.getElementById('onHoldConfirmBtn');
  const reminderCancel = document.getElementById('orderActionReminderCancelBtn');
  const reminderContinue = document.getElementById('orderActionReminderContinueBtn');
  const verifyShippingClose = document.getElementById('verifyShippingModalCloseBtn');
  const bagLabelsCancel = document.getElementById('bagLabelsCancelBtn');
  const bagLabelsPreview = document.getElementById('bagLabelsPreviewBtn');
  const bagLabelsPrint = document.getElementById('bagLabelsPrintBtn');
  const bagLabelsAdd = document.getElementById('bagLabelsAddBtn');
  const hpaTankRegRemovalClose = document.getElementById('hpaTankRegRemovalCloseBtn');
  const productImageClose = document.getElementById('productImageModalCloseBtn');

  if (awaitingCancel) awaitingCancel.addEventListener('click', cancelAwaitingPartsDialog);
  if (awaitingConfirm) awaitingConfirm.addEventListener('click', submitAwaitingParts);
  if (printQueueResultClose) printQueueResultClose.addEventListener('click', closeAwaitingPrintQueueResultPopup);
  if (qcCancel) qcCancel.addEventListener('click', closeQcFailDialog);
  if (qcConfirm) qcConfirm.addEventListener('click', submitQcFail);
  if (onHoldCancel) onHoldCancel.addEventListener('click', closeOnHoldDialog);
  if (onHoldConfirm) onHoldConfirm.addEventListener('click', submitOnHold);
  if (verifyShippingClose) verifyShippingClose.addEventListener('click', closeVerifyShippingModal);
  if (bagLabelsCancel) bagLabelsCancel.addEventListener('click', closeBagLabelsDialog);
  if (bagLabelsPreview) bagLabelsPreview.addEventListener('click', previewBagLabelsPdf);
  if (bagLabelsPrint) bagLabelsPrint.addEventListener('click', submitBagLabels);
  if (bagLabelsAdd) bagLabelsAdd.addEventListener('click', addBagLabelRow);
  if (hpaTankRegRemovalClose) hpaTankRegRemovalClose.addEventListener('click', closeHpaTankRegRemovalPopup);
  if (productImageClose) productImageClose.addEventListener('click', closeProductImageModal);
  if (reminderCancel) reminderCancel.addEventListener('click', () => closeOrderActionReminderDialog());
  if (reminderContinue) {
    reminderContinue.addEventListener('click', () => {
      const pendingTarget = pendingActionReminderTarget;
      closeOrderActionReminderDialog({ clearPending: false });
      continueActionReminderTarget(pendingTarget);
    });
  }

  if (awaitingPartsModal) {
    awaitingPartsModal.addEventListener('click', (event) => {
      if (event.target === event.currentTarget) {
        cancelAwaitingPartsDialog();
      }
    });
  }

  if (printQueueResultModal) {
    printQueueResultModal.addEventListener('click', (event) => {
      if (event.target === event.currentTarget) {
        closeAwaitingPrintQueueResultPopup();
      }
    });
  }

  if (qcFailModal) {
    qcFailModal.addEventListener('click', (event) => {
      if (event.target === event.currentTarget) {
        closeQcFailDialog();
      }
    });
  }

  if (onHoldModal) {
    onHoldModal.addEventListener('click', (event) => {
      if (event.target === event.currentTarget) {
        closeOnHoldDialog();
      }
    });
  }

  if (orderActionReminderModal) {
    orderActionReminderModal.addEventListener('click', (event) => {
      if (event.target === event.currentTarget) {
        closeOrderActionReminderDialog();
      }
    });
  }

  if (verifyShippingModal) {
    verifyShippingModal.addEventListener('click', (event) => {
      if (event.target === event.currentTarget) {
        closeVerifyShippingModal();
      }
    });
  }

  if (bagLabelsModal) {
    bagLabelsModal.addEventListener('click', (event) => {
      if (event.target === event.currentTarget) {
        closeBagLabelsDialog();
      }
    });
  }

  if (hpaTankRegRemovalModal) {
    hpaTankRegRemovalModal.addEventListener('click', (event) => {
      if (event.target === event.currentTarget) {
        closeHpaTankRegRemovalPopup();
      }
    });
  }

  if (productImageModal) {
    productImageModal.addEventListener('click', (event) => {
      if (event.target === event.currentTarget) {
        closeProductImageModal();
      }
    });
  }

  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && productImageModal?.classList.contains('is-open')) {
      closeProductImageModal();
    }
  });
}

window.addEventListener?.('secondary-location-updated', (event) => {
  const { sku, location } = event.detail;
  for (const line of lastRenderedLineItems) {
    for (const row of [line.ownPickRow, ...(line.mustPick || []), ...(line.deskItems || []), ...(line.reviewItems || []), ...(line.builderItems || [])]) {
      if (row && normalizeDisplaySku(row.sku) === sku) row.secondaryLocation = location;
    }
  }
  if (hasRenderedPickList) renderCurrentOrderSection();
});

document.addEventListener('DOMContentLoaded', () => {
  const shopCookie = document.cookie.split('; ').find((c) => c.startsWith('shop='));
  if (!shopCookie) {
    window.location.href = '/';
    return;
  }

  const input = document.getElementById('pickListBarcode');
  const button = document.getElementById('pickListFetchBtn');
  const pickerModeToggle = document.getElementById('pickerModeToggle');
  const verifyModeToggle = document.getElementById('verifyModeToggle');
  const wholesaleModeToggle = document.getElementById('wholesaleModeToggle');
  const qcModeToggle = document.getElementById('qcModeToggle');
  const bagLabelsOpenBtn = document.getElementById('bagLabelsOpenBtn');
  const newOrderQueueStartBtn = document.getElementById('newOrderQueueStartBtn');
  const newOrderQueueRefreshBtn = document.getElementById('newOrderQueueRefreshBtn');
  const newOrderQueuePrintBtn = document.getElementById('newOrderQueuePrintBtn');
  const newOrderQueuePreviousBtn = document.getElementById('newOrderQueuePreviousBtn');
  const newOrderQueueJump25Btn = document.getElementById('newOrderQueueJump25Btn');
  const newOrderQueueJump50Btn = document.getElementById('newOrderQueueJump50Btn');
  const newOrderQueueNextBtn = document.getElementById('newOrderQueueNextBtn');
  const newOrderQueueEndBtn = document.getElementById('newOrderQueueEndBtn');

  actionButtons = Array.from(document.querySelectorAll('.pick-list-action-btn'));
  setActionButtonsEnabled(false);
  syncActionVisibilityForModes();
  renderNewOrderQueuePanel();

  actionButtons.forEach((actionButton) => {
    actionButton.addEventListener('click', () => {
      const tag = actionButton.dataset.orderAction;
      if (!tag) return;
      runOrderAction(tag);
    });
  });

  if (bagLabelsOpenBtn) {
    bagLabelsOpenBtn.addEventListener('click', openBagLabelsDialog);
  }
  if (newOrderQueueStartBtn) {
    newOrderQueueStartBtn.addEventListener('click', () => loadNewOrderQueue({ activate: true }));
  }
  if (newOrderQueueRefreshBtn) {
    newOrderQueueRefreshBtn.addEventListener('click', () => loadNewOrderQueue({ activate: false }));
  }
  if (newOrderQueuePrintBtn) {
    newOrderQueuePrintBtn.addEventListener('click', printCurrentPackingSlip);
  }
  if (newOrderQueuePreviousBtn) {
    newOrderQueuePreviousBtn.addEventListener('click', previousNewOrderQueue);
  }
  if (newOrderQueueJump25Btn) {
    newOrderQueueJump25Btn.addEventListener('click', () => jumpNewOrderQueue(25));
  }
  if (newOrderQueueJump50Btn) {
    newOrderQueueJump50Btn.addEventListener('click', () => jumpNewOrderQueue(50));
  }
  if (newOrderQueueNextBtn) {
    newOrderQueueNextBtn.addEventListener('click', advanceNewOrderQueue);
  }
  if (newOrderQueueEndBtn) {
    newOrderQueueEndBtn.addEventListener('click', () => loadNewOrderQueue({ activate: true, startAtEnd: true }));
  }

  if (button) {
    button.addEventListener('click', () => fetchPickList(input?.value || ''));
  }

  if (input) {
    input.addEventListener('focus', () => focusBarcodeInput({ selectAll: true }));
    input.addEventListener('click', () => focusBarcodeInput({ selectAll: true }));
    input.addEventListener('keydown', async (event) => {
      if (event.key === 'Enter') {
        event.preventDefault();
        const rawValue = input.value;
        const normalized = normalizeVerifyCode(rawValue);
        const isOrderCode = normalized.startsWith('AT');

        if (isOrderActionReminderDialogOpen()) {
          if (!handleOrderActionReminderScan(rawValue)) {
            setStatus('Scan the order label again to continue without action.', 'info');
          }
          input.value = '';
          focusBarcodeInput();
          return;
        }

        if (isVerificationStyleModeEnabled() && hasRenderedPickList && !isOrderCode) {
          await processVerifyScan(rawValue);
          input.value = '';
          focusBarcodeInput();
          return;
        }

        fetchPickList(rawValue);
      }
    });
  }

  pickerModeEnabled = getCookieValue(PICKER_MODE_COOKIE) === '1';
  verifyModeEnabled = getCookieValue(VERIFY_MODE_COOKIE) === '1';
  wholesaleModeEnabled = getCookieValue(WHOLESALE_MODE_COOKIE) === '1';
  qcModeEnabled = getCookieValue(QC_MODE_COOKIE) === '1';
  loadLastRackedOrder();

  if (qcModeEnabled) {
    pickerModeEnabled = false;
    verifyModeEnabled = false;
    wholesaleModeEnabled = false;
  } else if (wholesaleModeEnabled) {
    pickerModeEnabled = false;
    verifyModeEnabled = false;
    qcModeEnabled = false;
  } else if (pickerModeEnabled && verifyModeEnabled) {
    verifyModeEnabled = false;
    setCookieValue(VERIFY_MODE_COOKIE, '0');
  }

  const syncVerificationStateForMode = () => {
    if (!hasRenderedPickList || !isVerificationStyleModeEnabled()) return;
    buildVerifyState(
      lastOrderItems,
      wholesaleModeEnabled
        ? lastWholesaleProgressByItemKey
        : (qcModeEnabled ? lastQcProgressByItemKey : (verifyModeEnabled ? lastVerifyProgressByItemKey : null))
    );
  };

  const applyModeState = () => {
    if (!verifyModeEnabled && verifySaveTimeoutId) {
      clearTimeout(verifySaveTimeoutId);
      verifySaveTimeoutId = null;
      flushVerifyProgressSave(true);
    }

    if (!wholesaleModeEnabled && wholesaleSaveTimeoutId) {
      clearTimeout(wholesaleSaveTimeoutId);
      wholesaleSaveTimeoutId = null;
      flushWholesaleProgressSave(true);
    }

    if (!qcModeEnabled && qcSaveTimeoutId) {
      clearTimeout(qcSaveTimeoutId);
      qcSaveTimeoutId = null;
      flushQcProgressSave(true);
    }

    if (pickerModeToggle) pickerModeToggle.checked = pickerModeEnabled;
    if (verifyModeToggle) verifyModeToggle.checked = verifyModeEnabled;
    if (wholesaleModeToggle) wholesaleModeToggle.checked = wholesaleModeEnabled;
    if (qcModeToggle) qcModeToggle.checked = qcModeEnabled;
    document.body?.classList.toggle('pick-list-page--qc-mode', qcModeEnabled);
    document.body?.classList.toggle('pick-list-page--wholesale-mode', wholesaleModeEnabled);

    setCookieValue(PICKER_MODE_COOKIE, pickerModeEnabled ? '1' : '0');
    setCookieValue(VERIFY_MODE_COOKIE, verifyModeEnabled ? '1' : '0');
    setCookieValue(WHOLESALE_MODE_COOKIE, wholesaleModeEnabled ? '1' : '0');
    setCookieValue(QC_MODE_COOKIE, qcModeEnabled ? '1' : '0');

    syncActionVisibilityForModes();
    renderNewOrderQueuePanel();
    setActionButtonsEnabled(actionButtonsUnlocked);
    syncVerificationStateForMode();
    if (!wholesaleModeEnabled) {
      void stopActiveBuilderTimer({ reason: 'mode_changed', pause: false });
    }
    if (hasRenderedPickList) {
      renderOrderHeaderMeta();
      renderCurrentOrderSection();
      renderOrderTimeline();
      if (wholesaleModeEnabled) {
        void syncBuilderTimerForCurrentState({ force: true }).then(() => {
          renderCurrentOrderSection();
        });
      }
    }
  };

  if (verifyModeToggle) {
    verifyModeToggle.checked = verifyModeEnabled;
    verifyModeToggle.addEventListener('change', () => {
      verifyModeEnabled = Boolean(verifyModeToggle.checked);
      if (verifyModeEnabled) {
        pickerModeEnabled = false;
        wholesaleModeEnabled = false;
        qcModeEnabled = false;
      }
      applyModeState();
    });
  }

  if (wholesaleModeToggle) {
    wholesaleModeToggle.checked = wholesaleModeEnabled;
    wholesaleModeToggle.addEventListener('change', () => {
      wholesaleModeEnabled = Boolean(wholesaleModeToggle.checked);
      if (wholesaleModeEnabled) {
        pickerModeEnabled = false;
        verifyModeEnabled = false;
        qcModeEnabled = false;
      }
      applyModeState();
    });
  }

  if (qcModeToggle) {
    qcModeToggle.checked = qcModeEnabled;
    qcModeToggle.addEventListener('change', () => {
      qcModeEnabled = Boolean(qcModeToggle.checked);
      if (qcModeEnabled) {
        pickerModeEnabled = false;
        verifyModeEnabled = false;
        wholesaleModeEnabled = false;
      }
      applyModeState();
    });
  }

  if (pickerModeToggle) {
    pickerModeToggle.checked = pickerModeEnabled;
    pickerModeToggle.addEventListener('change', () => {
      pickerModeEnabled = Boolean(pickerModeToggle.checked);
      if (pickerModeEnabled) {
        verifyModeEnabled = false;
        wholesaleModeEnabled = false;
        qcModeEnabled = false;
      }
      applyModeState();
    });
  } else {
    applyModeState();
  }

  if (pickerModeToggle) {
    applyModeState();
  }

  registerModalHandlers();
  setupHidScan();
  registerOrderActionReminderNavigationGuards();

  const initialOrderLookup = getInitialOrderLookupValue();
  if (initialOrderLookup && input) {
    input.value = initialOrderLookup;
    fetchPickList(initialOrderLookup);
    return;
  }

  if (input && window.matchMedia('(min-width: 900px)').matches) {
    setTimeout(() => focusBarcodeInput({ selectAll: true }), 0);
  }
});
