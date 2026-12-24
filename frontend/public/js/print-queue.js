const PRINT_QUEUE_POLL_MS = 30000;
const PRINT_CATALOG_RESULT_LIMIT = 80;
const PRINT_CATALOG_FEEDBACK_MS = 3500;
const PREFORM_DOWNLOAD_ACTIONS_STORAGE_KEY = 'printQueue.latestPreformDownloadActions';
const PRINT_QUEUE_CONFIGS = {
  sls: {
    key: 'sls',
    label: 'Print Queue',
    shortLabel: 'SLS / Adapter',
    emptyCatalogLabel: 'No SLS or adapter SKUs found in the sheet.',
    supportsPreformBuild: true,
  },
  fdm: {
    key: 'fdm',
    label: 'FDM Print Queue',
    shortLabel: 'FDM',
    emptyCatalogLabel: 'No FDM SKUs found in the sheet.',
    supportsPreformBuild: false,
  },
};

const PRINT_QUEUE_KEY = (() => {
  const raw = String(document.body?.dataset?.printQueueKey || 'sls').trim().toLowerCase();
  return raw === 'fdm' ? 'fdm' : 'sls';
})();
const PRINT_QUEUE_CONFIG = PRINT_QUEUE_CONFIGS[PRINT_QUEUE_KEY] || PRINT_QUEUE_CONFIGS.sls;

const PRINT_QUEUE_STAGE_CONFIGS = {
  sls: [
    { key: 'needs_printed', label: 'Needs Printed' },
    { key: 'in_build', label: 'In Build' },
    { key: 'printing', label: 'Printing' },
    { key: 'pre_dye', label: 'Pre Dye' },
    { key: 'post_dye', label: 'Post Dye' },
    { key: 'complete', label: 'Complete' },
  ],
  fdm: [
    { key: 'needs_printed', label: 'Needs Printed' },
    { key: 'in_build', label: 'On printer' },
    { key: 'complete', label: 'Complete' },
  ],
};

let printQueueStages = PRINT_QUEUE_STAGE_CONFIGS[PRINT_QUEUE_KEY];
let printQueueItems = [];
let fuseTracking = null;
let printCatalogItems = [];
let printCatalogAddedFeedback = new Map();
let printCatalogAddingSku = '';
let printQueueRefreshPending = false;
let printQueueLoading = false;
let printQueueRequestLoading = false;
let preformTaskMonitor = null;
let preformTaskBusy = false;
let printQueuePollId = null;
let draggedPrintItemId = '';
let highlightedUploadItemIds = new Set();
let uploadHighlightTimeoutId = null;
let pendingPrintDeleteItemId = '';
let expandedPrintChildItemIds = new Set();
let activePutAwayItemId = '';
let activePutAwayParts = [];
let printQueueDiscoEnabled = false;
let printQueueDiscoPressTimerId = null;
let printQueueDiscoPressPointerId = null;
let printQueueDiscoPressStart = null;
let latestPreformBuildDownloadActions = loadLatestPreformBuildDownloadActions();
let urgentOrientationRequirements = [];
let urgentOrientationListLoaded = false;
let savedBuildAttentionCount = 0;
let savedBuildStatusUnavailable = false;
let currentPrintStatusActions = [];

function getProjectReviewStatus(project) {
  const supplied = project?.reviewStatus;
  const recovery = project?.recovery;
  if (supplied?.level === 'error') return supplied;
  if (project?.reviewStatusVerificationError) return { level: 'warning', reviewOnly: true,
    message: project.reviewStatusVerificationError };
  if (Number(recovery?.orientationRequiredCount) > 0) return {
    level: 'warning', reviewOnly: true,
    message: `${recovery.orientationRequiredCount} recovered ${recovery.orientationRequiredCount === 1 ? 'model needs' : 'models need'} orientation before regeneration. The saved download does not include these parts.`,
  };
  if (Number(recovery?.readyCount) > 0) return {
    level: 'warning', reviewOnly: true,
    message: `${recovery.readyCount} recovered ${recovery.readyCount === 1 ? 'model is' : 'models are'} still missing from the saved download. Regenerate builds to include them.`,
  };
  if (project?.recoveryError) return { level: 'warning', reviewOnly: true, message: project.recoveryError };
  if (supplied?.level && supplied.level !== 'ok') return supplied;
  if (project?.hasIssues) return {
    level: 'warning', reviewOnly: true,
    message: 'The saved build is incomplete. Missing models were left out; download for inspection only.',
  };
  if (supplied) return supplied;
  return { level: 'warning', reviewOnly: true,
    message: 'The saved download has not been checked. Inspect it in PreForm before printing.' };
}

function isBuildStatusAction(action) {
  try {
    const pathname = new URL(action?.href || '', window.location.origin).pathname;
    return /^\/api\/(?:preform-projects|print-queue\/preform-builds)(?:\/|$)/.test(pathname)
      || ['/print_build.html', '/print_config.html'].includes(pathname);
  } catch (_) { return false; }
}

function renderQueueStatusActions() {
  const actionsEl = document.getElementById('printQueueStatusActions');
  if (actionsEl) actionsEl.innerHTML = mergeStatusActions(currentPrintStatusActions).map(renderStatusAction).filter(Boolean).join('');
}

function withQueueParam(pathname) {
  const url = new URL(pathname, window.location.origin);
  url.searchParams.set('queue', PRINT_QUEUE_KEY);
  return `${url.pathname}${url.search}`;
}

function loadLatestPreformBuildDownloadActions() {
  try {
    const raw = window.localStorage?.getItem(PREFORM_DOWNLOAD_ACTIONS_STORAGE_KEY);
    const parsed = raw ? JSON.parse(raw) : [];
    return Array.isArray(parsed) ? parsed : [];
  } catch (err) {
    return [];
  }
}

function saveLatestPreformBuildDownloadActions(actions) {
  latestPreformBuildDownloadActions = Array.isArray(actions) ? actions : [];
  try {
    window.localStorage?.setItem(
      PREFORM_DOWNLOAD_ACTIONS_STORAGE_KEY,
      JSON.stringify(latestPreformBuildDownloadActions)
    );
  } catch (err) {
    // The links still stay visible for this page session if localStorage is unavailable.
  }
}

function removeReturnedProjectDownloadActions(projectId) {
  const matches = (action) => {
    try {
      const url = new URL(action.href, window.location.origin);
      const match = url.pathname.match(/^\/api\/(?:preform-projects|print-queue\/preform-builds)\/([^/]+)(?:\/|$)/);
      return match ? decodeURIComponent(match[1]) === projectId
        : url.pathname === '/print_build.html' && url.searchParams.get('project') === projectId;
    } catch (_) { return false; }
  };
  saveLatestPreformBuildDownloadActions(latestPreformBuildDownloadActions.filter(action => !matches(action)));
  currentPrintStatusActions = currentPrintStatusActions.filter(action => !matches(action));
  renderQueueStatusActions();
}

function escapeHtml(value) {
  return String(value || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function escapeHtmlAttribute(value) {
  return escapeHtml(value);
}

function formatTimestamp(value) {
  if (!value) return '-';

  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '-';

  return new Intl.DateTimeFormat('en-GB', {
    day: 'numeric',
    month: 'short',
    hour: '2-digit',
    minute: '2-digit',
  }).format(date);
}

function renderStatusAction(action) {
  const href = String(action?.href || '').trim();
  const label = String(action?.label || '').trim();
  if (!href || !label) return '';

  return `
    <a
      class="print-queue-status-action${action.warning ? ' print-queue-status-action--warning' : ''}"
      href="${escapeHtmlAttribute(href)}"
      ${action.title ? `title="${escapeHtmlAttribute(action.title)}"` : ''}
      target="_blank"
      rel="noopener"
    >
      ${escapeHtml(label)}
    </a>
  `;
}

function mergeStatusActions(actions = []) {
  const merged = [];
  const seen = new Set();
  [...actions, ...latestPreformBuildDownloadActions].forEach((action) => {
    const href = String(action?.href || '').trim();
    const label = String(action?.label || '').trim();
    if (!href || !label || isBuildStatusAction(action)) return;

    const key = href;
    if (seen.has(key)) return;
    seen.add(key);
    merged.push({ ...action, href, label });
  });
  return merged;
}

function setStatus(message, type = 'info', actions = []) {
  const el = document.getElementById('printQueueStatus');
  if (el) {
    el.textContent = message || '';
    el.dataset.type = type;
  }

  currentPrintStatusActions = Array.isArray(actions) ? actions : [];
  renderQueueStatusActions();
}

function isManualCadPrintItem(item) {
  return item?.sourceType === 'custom' && /\.(step|stp)$/i.test(String(item.customFileName || ''));
}

function setLoading(isLoading) {
  printQueueRequestLoading = Boolean(isLoading);
  printQueueLoading = printQueueRequestLoading;
  const spinner = document.getElementById('printQueueSpinner');
  const refreshBtn = document.getElementById('printQueueRefreshBtn');
  if (spinner) spinner.style.display = printQueueLoading ? 'inline-block' : 'none';
  if (refreshBtn) refreshBtn.disabled = printQueueLoading;
  document.querySelectorAll('[data-print-add-sku]').forEach((button) => {
    button.disabled = Boolean(printCatalogAddingSku) || Boolean(getCatalogAddedFeedback(button.getAttribute('data-print-add-sku')));
  });
}

function updateLastUpdatedLabel() {
  const el = document.getElementById('printQueueLastUpdated');
  if (!el) return;
  el.textContent = `Last refreshed ${formatTimestamp(new Date().toISOString())}`;
}

function getStageLabel(stageKey) {
  return printQueueStages.find((stage) => stage.key === stageKey)?.label || stageKey;
}

function getItemLabel(item) {
  const sku = String(item?.sku || '').trim();
  return sku || String(item?.title || '').trim() || `Print item ${item?.id || ''}`;
}

function getPrintComponentQuantity(part) {
  const requested = Math.max(1, Number(part?.quantity) || 1);
  return Number.isSafeInteger(part?.preformBuildQuantity) && part.preformBuildQuantity >= 0 && part.preformBuildQuantity <= requested
    ? part.preformBuildQuantity : requested;
}

function getPrintItemTotalQuantity(item) {
  const ownQuantity = Math.max(1, Number(item?.quantity) || 1);
  const childQuantity = (Array.isArray(item?.childItems) ? item.childItems : [])
    .filter(childItem => childItem.preformBuildExcluded !== true)
    .reduce((sum, childItem) => sum + getPrintComponentQuantity(childItem), 0);
  return ownQuantity + childQuantity;
}

function getPrintItemPartCount(item) {
  return 1 + (Array.isArray(item?.childItems) ? item.childItems : [])
    .filter(child => child.preformBuildExcluded !== true && getPrintComponentQuantity(child) > 0).length;
}

function formatPartQuantity(count) {
  const quantity = Math.max(0, Number(count) || 0);
  return `${quantity} ${quantity === 1 ? 'part' : 'parts'}`;
}

function getAwaitingPartsQuantity(item, matches = []) {
  const payloadQuantity = Number(item?.awaitingPartsQuantity);
  if (Number.isFinite(payloadQuantity) && payloadQuantity > 0) {
    return Math.max(0, payloadQuantity);
  }

  return (Array.isArray(matches) ? matches : []).reduce((sum, match) => {
    const matchQuantity = Number(match?.totalQuantity);
    if (Number.isFinite(matchQuantity) && matchQuantity > 0) {
      return sum + matchQuantity;
    }

    const orderQuantity = (Array.isArray(match?.orders) ? match.orders : [])
      .reduce((orderSum, order) => {
        const quantity = Number(order?.quantity);
        return orderSum + (Number.isFinite(quantity) && quantity > 0 ? quantity : 1);
      }, 0);
    return sum + orderQuantity;
  }, 0);
}

function formatJobQuantity(count) {
  const quantity = Math.max(0, Number(count) || 0);
  return `${quantity} ${quantity === 1 ? 'job' : 'jobs'}`;
}

function getCatalogLocationForSku(sku) {
  const normalizedSku = normalizeSearchText(sku);
  if (!normalizedSku) return '';

  const catalogItem = printCatalogItems.find((item) => normalizeSearchText(item?.sku) === normalizedSku);
  return String(catalogItem?.location || '').trim();
}

function renderStlDownloadLink(sku, label = 'Model') {
  const normalizedSku = String(sku || '').trim().toUpperCase();
  if (!normalizedSku) return '';
  const linkLabel = ['STL', 'Model'].includes(label) && PRINT_QUEUE_KEY === 'fdm' ? 'File' : label;

  return `
    <a
      class="print-queue-stl-link"
      href="/api/print-queue/stl/${encodeURIComponent(normalizedSku)}/download"
      target="_blank"
      rel="noopener"
      draggable="false"
      title="Download ${escapeHtmlAttribute(normalizedSku)} FORM/STL/3MF from Google Drive"
    >${escapeHtml(linkLabel)}</a>
  `;
}

function customPrintOrientationKey(item) {
  try {
    const url = new URL(item.customFileUrl);
    if (!['drive.google.com', 'docs.google.com'].includes(url.hostname)) return '';
    const id = url.pathname.match(/\/file\/d\/([^/]+)/)?.[1] || url.searchParams.get('id');
    return id ? `DRIVEFILE:${Array.from(id).map((char) => char.charCodeAt(0).toString(16).padStart(2, '0')).join('').toUpperCase()}` : '';
  } catch (err) { return ''; }
}

function printPreviewKey(part) {
  if (part.sourceType === 'custom') {
    // A dropped prototype can have exactly the same name as a catalogue part.
    if (isManualCadPrintItem(part) || /\.3mf$/i.test(part.customFileName || '')) return '';
    return customPrintOrientationKey(part);
  }
  if (part.requiresModelFile === false || (PRINT_QUEUE_KEY === 'sls' && part.hideOwnPickRow)) return '';
  return String(part.sku || '').trim().toUpperCase();
}

function renderPrintPreviewButton(part) {
  const key = printPreviewKey(part);
  if (!key) return '';
  const name = part.sourceType === 'custom' ? (part.customFileName || part.title || 'Custom file') : key;
  const label = escapeHtmlAttribute(name);
  return `<button type="button" class="print-preview-button" draggable="false" aria-haspopup="dialog"
    aria-label="Preview ${label} in 3D" data-print-preview="${escapeHtmlAttribute(key)}" data-preview-label="${label}">
    <svg aria-hidden="true" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round">
      <path d="M12 2 2.5 7v10L12 22l9.5-5V7L12 2Zm0 20V12L2.5 7M12 12l9.5-5"/>
    </svg>Preview</button>`;
}

function renderQcPdfLink(sku, label = 'QC PDF') {
  const normalizedSku = String(sku || '').trim().toUpperCase();
  if (!normalizedSku) return '';

  return `
    <a
      class="print-queue-qc-link"
      href="/api/print-queue/qc/${encodeURIComponent(normalizedSku)}/pdf"
      target="_blank"
      rel="noopener"
      draggable="false"
      title="Open ${escapeHtmlAttribute(normalizedSku)} QC PDF from Google Drive"
    >${escapeHtml(label)}</a>
  `;
}

function normalizeSearchText(value) {
  return String(value || '').trim().toUpperCase();
}

function compactSearchText(value) {
  return normalizeSearchText(value).replace(/[^A-Z0-9]/g, '');
}

function splitSearchQuery(value) {
  const tokens = [];
  const pattern = /"([^"]+)"|(\S+)/g;
  let match = pattern.exec(String(value || ''));

  while (match) {
    const token = String(match[1] || match[2] || '').trim();
    if (token) tokens.push(token);
    match = pattern.exec(String(value || ''));
  }

  return tokens;
}

function parseComparatorToken(token, fieldName) {
  const escapedFieldName = fieldName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const regex = new RegExp(`^${escapedFieldName}(>=|<=|>|<|=|:)(\\d+)$`, 'i');
  const match = String(token || '').match(regex);
  if (!match) return null;

  return {
    field: fieldName,
    operator: match[1] === ':' ? '=' : match[1],
    value: Number(match[2]),
  };
}

function compareNumber(actualValue, operator, expectedValue) {
  const actual = Number(actualValue) || 0;
  const expected = Number(expectedValue) || 0;

  if (operator === '>') return actual > expected;
  if (operator === '>=') return actual >= expected;
  if (operator === '<') return actual < expected;
  if (operator === '<=') return actual <= expected;
  return actual === expected;
}

function parseCatalogSearchQuery(query) {
  const parsed = {
    terms: [],
    filters: [],
  };

  splitSearchQuery(query).forEach((token) => {
    const trimmedToken = String(token || '').trim();
    const normalizedToken = normalizeSearchText(trimmedToken);
    if (!trimmedToken) return;

    const numericFilter = parseComparatorToken(trimmedToken, 'rsq')
      || parseComparatorToken(trimmedToken, 'children');
    if (numericFilter) {
      parsed.filters.push((item) => {
        const value = numericFilter.field === 'rsq'
          ? item.rsq
          : (item.eligibleComponentCount ?? item.componentCount ?? 0);
        return compareNumber(value, numericFilter.operator, numericFilter.value);
      });
      return;
    }

    const fieldMatch = trimmedToken.match(/^(sku|type|pick|location|loc|note|title):(.+)$/i);
    if (fieldMatch) {
      const rawField = fieldMatch[1].toLowerCase();
      const field = rawField === 'loc' ? 'location' : rawField;
      parsed.terms.push({
        field,
        value: fieldMatch[2],
        compactValue: compactSearchText(fieldMatch[2]),
      });
      return;
    }

    const hasMatch = trimmedToken.match(/^has:(children|child|note|notes|rsq|queued)$/i);
    if (hasMatch) {
      const target = hasMatch[1].toLowerCase();
      parsed.filters.push((item) => {
        if (target === 'children' || target === 'child') {
          return Number(item.eligibleComponentCount ?? item.componentCount ?? 0) > 0;
        }
        if (target === 'note' || target === 'notes') {
          return Boolean(String(item.note || '').trim());
        }
        if (target === 'rsq') {
          return Number(item.rsq || 0) > 0;
        }
        if (target === 'queued') {
          return getQueuedCatalogCount(item.sku) > 0;
        }
        return true;
      });
      return;
    }

    const bareType = normalizedToken === 'SLS' || normalizedToken === 'ADAPTER' || normalizedToken === 'FDM';
    if (bareType) {
      parsed.filters.push((item) => normalizeSearchText(item.typeRaw).includes(normalizedToken));
      return;
    }

    parsed.terms.push({
      field: '',
      value: trimmedToken,
      compactValue: compactSearchText(trimmedToken),
    });
  });

  return parsed;
}

function isSubsequence(needle, haystack) {
  if (!needle || !haystack || needle.length > haystack.length) return false;

  let needleIndex = 0;
  for (let i = 0; i < haystack.length && needleIndex < needle.length; i += 1) {
    if (haystack[i] === needle[needleIndex]) {
      needleIndex += 1;
    }
  }

  return needleIndex === needle.length;
}

function scoreValueForTerm(rawValue, term) {
  const normalizedValue = normalizeSearchText(rawValue);
  const compactValue = compactSearchText(rawValue);
  const normalizedTerm = normalizeSearchText(term.value);
  const compactTerm = term.compactValue || compactSearchText(term.value);

  if (!normalizedTerm && !compactTerm) return 0;
  if (normalizedValue === normalizedTerm || compactValue === compactTerm) return 240;
  if (normalizedValue.startsWith(normalizedTerm) || compactValue.startsWith(compactTerm)) return 170;
  if (normalizedValue.includes(normalizedTerm) || compactValue.includes(compactTerm)) return 115;

  const wordPrefixMatch = normalizedValue
    .split(/[^A-Z0-9]+/)
    .some((word) => word.startsWith(normalizedTerm));
  if (wordPrefixMatch) return 90;

  if (compactTerm.length >= 3 && isSubsequence(compactTerm, compactValue)) {
    return 42;
  }

  return 0;
}

function getCatalogSearchValues(item, field) {
  const fieldMap = {
    sku: [item.sku],
    type: [item.typeRaw],
    pick: [item.pickType],
    location: [item.location],
    note: [item.note],
    title: [item.title],
  };

  if (field && fieldMap[field]) {
    return fieldMap[field];
  }

  return [
    item.sku,
    item.title,
    item.typeRaw,
    item.pickType,
    item.location,
    item.note,
    item.rsq ? `RSQ ${item.rsq}` : '',
    Number(item.eligibleComponentCount ?? item.componentCount ?? 0) > 0
      ? `CHILDREN ${item.eligibleComponentCount ?? item.componentCount}`
      : '',
  ];
}

function scoreCatalogItem(item, parsedQuery) {
  if (!parsedQuery.filters.every((filter) => filter(item))) return 0;

  let score = 0;
  const rsq = Number(item.rsq || 0);
  const children = Number(item.eligibleComponentCount ?? item.componentCount ?? 0);

  if (parsedQuery.terms.length === 0) {
    return 1 + Math.min(rsq, 20) + Math.min(children * 4, 24);
  }

  for (const term of parsedQuery.terms) {
    const termScore = Math.max(
      ...getCatalogSearchValues(item, term.field).map((value) => scoreValueForTerm(value, term))
    );
    if (termScore <= 0) return 0;
    score += termScore;
  }

  return score + Math.min(rsq, 20) + Math.min(children * 4, 24);
}

function getQueuedCatalogCount(sku) {
  const normalizedSku = normalizeSearchText(sku);
  if (!normalizedSku) return 0;

  return printQueueItems.reduce((count, item) => {
    const ownMatch = normalizeSearchText(item?.sku) === normalizedSku ? 1 : 0;
    const childMatch = (Array.isArray(item?.childItems) ? item.childItems : [])
      .some((childItem) => normalizeSearchText(childItem?.sku) === normalizedSku)
      ? 1
      : 0;
    return count + ownMatch + childMatch;
  }, 0);
}

function getCatalogAddedFeedback(sku) {
  const normalizedSku = normalizeSearchText(sku);
  const feedback = printCatalogAddedFeedback.get(normalizedSku);
  if (!feedback) return null;

  if (Date.now() > Number(feedback.expiresAt || 0)) {
    printCatalogAddedFeedback.delete(normalizedSku);
    return null;
  }

  return feedback;
}

function setCatalogAddedFeedback(sku, { createdCount = 0, createdPartCount = 0 } = {}) {
  const normalizedSku = normalizeSearchText(sku);
  if (!normalizedSku) return;

  printCatalogAddedFeedback.set(normalizedSku, {
    createdCount: Math.max(0, Number(createdCount) || 0),
    createdPartCount: Math.max(0, Number(createdPartCount) || 0),
    expiresAt: Date.now() + PRINT_CATALOG_FEEDBACK_MS,
  });

  window.setTimeout(() => {
    const feedback = printCatalogAddedFeedback.get(normalizedSku);
    if (feedback && Date.now() >= Number(feedback.expiresAt || 0)) {
      printCatalogAddedFeedback.delete(normalizedSku);
      renderCatalog();
    }
  }, PRINT_CATALOG_FEEDBACK_MS + 50);
}

function getCatalogDefaultQuantity(item) {
  const value = Number(item?.defaultQuantity || item?.rsq || 1);
  return Number.isFinite(value) && value > 0 ? Math.floor(value) : 1;
}

function promptCatalogPrintQuantity(item) {
  const sku = String(item?.sku || '').trim().toUpperCase();
  const defaultQuantity = getCatalogDefaultQuantity(item);
  const rsq = Math.max(0, Math.floor(Number(item?.rsq) || 0));
  const rawValue = window.prompt(
    [`Quantity to add for ${sku}`, rsq > 0 ? `RSQ: ${rsq}` : 'RSQ: not set'].join('\n'),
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

async function readJsonResponse(response, fallbackMessage) {
  let data = null;
  try {
    data = await response.json();
  } catch (err) {
    data = null;
  }

  if (!response.ok || !data?.success) {
    const error = new Error(data?.error || fallbackMessage);
    error.data = data;
    throw error;
  }

  return data;
}

function getPrintPartLocation(sku, explicitLocation) {
  return String(explicitLocation || getCatalogLocationForSku(sku)).trim();
}

function getPutAwayPartsForItem(item) {
  const isCustom = item?.sourceType === 'custom';
  const childItems = Array.isArray(item?.childItems) ? item.childItems : [];

  if (isCustom) {
    return [{
      key: `${item.id}:custom`,
      role: 'Custom',
      previewKey: printPreviewKey(item),
      sku: '',
      title: String(item.customFileName || item.title || 'Custom print file').trim(),
      typeRaw: 'CUSTOM',
      quantity: Math.max(1, Number(item.quantity) || 1),
      location: String(item.location || '').trim(),
      customFileUrl: String(item.customFileUrl || '').trim(),
    }];
  }

  const parts = [];
  const parentSku = String(item?.sku || '').trim();
  if (parentSku) {
    parts.push({
      key: `${item.id}:parent`,
      role: 'Parent',
      previewKey: printPreviewKey(item),
      sku: parentSku,
      title: String(item.title || parentSku).trim(),
      typeRaw: String(item.typeRaw || 'UNKNOWN').trim().toUpperCase(),
      quantity: Math.max(1, Number(item.quantity) || 1),
      location: getPrintPartLocation(parentSku, item.location),
      customFileUrl: '',
    });
  }

  childItems.forEach((childItem, index) => {
    if (childItem.preformBuildExcluded === true || getPrintComponentQuantity(childItem) === 0) return;
    const childSku = String(childItem?.sku || '').trim();
    if (!childSku) return;
    parts.push({
      key: `${item.id}:child:${index}`,
      role: 'Sub SKU',
      previewKey: printPreviewKey(childItem),
      sku: childSku,
      title: String(childItem.title || childSku).trim(),
      typeRaw: String(childItem.typeRaw || 'UNKNOWN').trim().toUpperCase(),
      quantity: getPrintComponentQuantity(childItem),
      location: getPrintPartLocation(childSku, childItem.location),
      customFileUrl: '',
    });
  });

  return parts;
}

function renderPutAwayPart(part, index) {
  const locationLabel = part.location || 'No location';
  const skuLabel = part.sku || part.title;
  const preview = part.previewKey
    ? `
        <div class="print-stl-preview" data-stl-preview-sku="${escapeHtmlAttribute(part.previewKey)}">
          <canvas class="print-stl-preview__canvas" aria-label="3D preview of ${escapeHtmlAttribute(skuLabel)}"></canvas>
          <p class="print-stl-preview__status" role="status">Loading preview…</p>
        </div>
      `
    : '';
  const fileLink = part.customFileUrl
    ? `<a class="print-queue-file-link" href="${escapeHtmlAttribute(part.customFileUrl)}" target="_blank" rel="noopener">Open File</a>`
    : '';
  const stlLink = part.sku ? renderStlDownloadLink(part.sku, PRINT_QUEUE_KEY === 'fdm' ? 'Download File' : 'Download model') : '';

  return `
    <article class="print-put-away-part">
      <div class="print-put-away-part__body">
        <div class="print-put-away-part__details">
          <p class="print-put-away-part__index">${escapeHtml(index + 1)}</p>
          <div>
            <h4>${escapeHtml(skuLabel)}</h4>
            ${part.title && part.title !== skuLabel ? `<p>${escapeHtml(part.title)}</p>` : ''}
            <div class="print-put-away-part__meta">
              <span>${escapeHtml(part.role)}</span>
              <span>${escapeHtml(part.typeRaw || 'UNKNOWN')}</span>
              <span>x${escapeHtml(part.quantity)}</span>
            </div>
          </div>
        </div>
        <div class="print-put-away-part__location">
          <span>Location</span>
          <strong>${escapeHtml(locationLabel)}</strong>
        </div>
        <div class="print-put-away-part__links">
          ${fileLink}
          ${stlLink}
        </div>
      </div>
      ${part.secondaryState?.isOverstock ? `
        <div class="print-put-away-storage" data-secondary-storage-index="${index}">
          <label>Put this part into
            <select data-secondary-destination><option value="main">Main stock · ${escapeHtml(locationLabel)}</option>
              <option value="overstock">Overstock · secondary location</option></select>
          </label>
          <label data-secondary-input-label hidden>Overstock location
            <input data-secondary-location type="text" maxlength="120" value="${escapeHtmlAttribute(part.secondaryState.location)}" placeholder="e.g. A-12-B or AB-1234-CD" />
            <small>Start with a letter; use letters/digits in at least three dash-separated groups.</small>
          </label>
          ${part.secondaryState.location ? `<p>Existing overstock: ${escapeHtml(part.secondaryState.location)}</p>
            <label data-secondary-clear-label><input type="checkbox" data-secondary-clear /> All remaining overstock has also been moved to main stock</label>` : ''}
        </div>` : ''}
      ${preview}
    </article>
  `;
}

async function openPutAwayReview(itemId) {
  if (printQueueLoading) return;
  const normalizedId = Number(itemId);
  const item = printQueueItems.find((queueItem) => Number(queueItem.id) === normalizedId);
  if (!item) {
    setStatus('Print job not found.', 'error');
    return;
  }

  if (item.stageKey !== 'complete') {
    setStatus('Only complete print jobs can be put away.', 'error');
    return;
  }

  const parts = getPutAwayPartsForItem(item);
  setLoading(true);
  try {
    const states = await window.SecondaryLocations.getStates(parts.map((part) => part.sku).filter(Boolean));
    const bySku = new Map(states.map((state) => [state.sku, state]));
    parts.forEach((part) => {
      part.secondaryState = bySku.get(part.sku) || null;
      if (part.secondaryState) part.location = part.secondaryState.primaryLocation;
    });
  } catch (err) { setStatus(`Could not check storage locations: ${err.message}`, 'error'); return; }
  finally { setLoading(false); }
  const modal = document.getElementById('printPutAwayModal');
  const title = document.getElementById('printPutAwayTitle');
  const summary = document.getElementById('printPutAwaySummary');
  const partList = document.getElementById('printPutAwayParts');
  if (!modal || !title || !summary || !partList) {
    putAwayPrintItem(item.id);
    return;
  }

  activePutAwayItemId = String(item.id);
  activePutAwayParts = parts;
  document.getElementById('printPutAwayError').textContent = '';
  title.textContent = `Put away ${getItemLabel(item)}`;
  summary.textContent = `${parts.length} ${parts.length === 1 ? 'part' : 'parts'} to check before clearing this card.`;
  partList.innerHTML = parts.length
    ? parts.map(renderPutAwayPart).join('')
    : '<p class="print-queue-empty">No parts found for this card.</p>';
  partList.querySelectorAll('[data-secondary-destination]').forEach((select) => {
    window.SecondaryLocations.prepareLocationInput(select.closest('[data-secondary-storage-index]').querySelector('[data-secondary-location]'));
    select.addEventListener('change', () => {
      const block = select.closest('[data-secondary-storage-index]');
      block.querySelector('[data-secondary-input-label]').hidden = select.value !== 'overstock';
      const clear = block.querySelector('[data-secondary-clear-label]');
      if (clear) clear.hidden = select.value === 'overstock';
      if (select.value === 'overstock') block.querySelector('[data-secondary-location]').focus();
    });
  });

  modal.classList.add('is-open');
  modal.setAttribute('aria-hidden', 'false');
  partList.scrollTop = 0;
  PrintModelPreview.showPutAway(partList);
}

function closePutAwayReview() {
  const modal = document.getElementById('printPutAwayModal');
  if (modal) {
    modal.classList.remove('is-open');
    modal.setAttribute('aria-hidden', 'true');
  }
  activePutAwayItemId = '';
  activePutAwayParts = [];
  PrintModelPreview.clearPutAway();
}

async function confirmPutAwayReview() {
  const itemId = activePutAwayItemId;
  if (!itemId || printQueueLoading) return;
  const secondaryLocations = [];
  for (const block of document.querySelectorAll('[data-secondary-storage-index]')) {
    const part = activePutAwayParts[Number(block.dataset.secondaryStorageIndex)];
    const isOverstock = block.querySelector('[data-secondary-destination]').value === 'overstock';
    const clear = block.querySelector('[data-secondary-clear]')?.checked;
    if (!isOverstock && !clear) continue;
    const input = block.querySelector('[data-secondary-location]');
    const location = isOverstock ? window.SecondaryLocations.normalizeLocation(input.value) : '';
    if (isOverstock) input.value = location;
    if (isOverstock && !window.SecondaryLocations.isValidLocation(location)) {
      const error = `${part.sku}: ${window.SecondaryLocations.LOCATION_FORMAT_HELP}`;
      setStatus(error, 'error');
      document.getElementById('printPutAwayError').textContent = error;
      input.setAttribute('aria-invalid', 'true'); input.focus(); return;
    }
    secondaryLocations.push({ sku: part.sku, token: part.secondaryState.token, location });
  }
  const saved = await putAwayPrintItem(itemId, { secondaryLocations });
  if (saved) closePutAwayReview();
}

function renderCatalog() {
  const container = document.getElementById('printCatalogList');
  if (!container) return;

  const searchInput = document.getElementById('printCatalogSearch');
  const search = String(searchInput?.value || '').trim();

  if (printCatalogItems.length === 0) {
    container.innerHTML = `<p class="pick-list-empty">${escapeHtml(PRINT_QUEUE_CONFIG.emptyCatalogLabel)}</p>`;
    return;
  }

  if (!search) {
    container.innerHTML = `
      <div class="print-catalog-search-empty">
        <strong>${escapeHtml(printCatalogItems.length)} printable SKUs loaded</strong>
        <span>Search by SKU, type, title, location, note, RSQ, children, or queued state.</span>
      </div>
    `;
    return;
  }

  const parsedQuery = parseCatalogSearchQuery(search);
  const scoredItems = printCatalogItems
    .map((item) => ({
      item,
      score: scoreCatalogItem(item, parsedQuery),
    }))
    .filter((result) => result.score > 0)
    .sort((left, right) => {
      const scoreDiff = right.score - left.score;
      if (scoreDiff !== 0) return scoreDiff;

      const typeDiff = String(left.item.typeRaw || '').localeCompare(String(right.item.typeRaw || ''));
      if (typeDiff !== 0) return typeDiff;

      return String(left.item.sku || '').localeCompare(String(right.item.sku || ''));
    });
  const limitedItems = scoredItems.slice(0, PRINT_CATALOG_RESULT_LIMIT);
  const hiddenCount = Math.max(0, scoredItems.length - limitedItems.length);

  if (scoredItems.length === 0) {
    container.innerHTML = `
      <div class="print-catalog-search-empty">
        <strong>No matching printable SKUs</strong>
        <span>${escapeHtml(search)}</span>
      </div>
    `;
    return;
  }

  container.innerHTML = `
    <div class="print-catalog-results-head">
      <strong>${escapeHtml(scoredItems.length)} matches</strong>
      ${hiddenCount > 0 ? `<span>Showing top ${escapeHtml(PRINT_CATALOG_RESULT_LIMIT)}</span>` : ''}
    </div>
    <div class="print-catalog-results">
      ${limitedItems.map(({ item }) => {
        const childCount = Number(item.eligibleComponentCount ?? item.componentCount ?? 0);
        const queuedCount = getQueuedCatalogCount(item.sku);
        const addedFeedback = getCatalogAddedFeedback(item.sku);
        const isRecentlyAdded = Boolean(addedFeedback);
        const isAdding = printCatalogAddingSku === item.sku;
        const addLabel = isAdding ? 'Adding…' : isRecentlyAdded ? '✓ Added' : 'Add';
        const addedCount = Number(addedFeedback?.createdPartCount || addedFeedback?.createdCount || 0);
        const addTitle = isRecentlyAdded
          ? `${addedCount} build parts added`
          : `Add ${item.sku} to print queue`;

        return `
          <article class="print-catalog-result${isRecentlyAdded ? ' is-added' : ''}">
            <div class="print-catalog-result__main">
              <div class="print-catalog-result__head">
                <div>
                  <h3>${escapeHtml(item.sku)}</h3>
                  ${item.title ? `<p>${escapeHtml(item.title)}</p>` : ''}
                </div>
                <div class="print-catalog-result__actions">
                  ${renderPrintPreviewButton(item)}
                  ${renderStlDownloadLink(item.sku)}
                  <button
                    type="button"
                    class="print-catalog-add-btn${isRecentlyAdded ? ' is-added' : ''}"
                    data-print-add-sku="${escapeHtmlAttribute(item.sku)}"
                    title="${escapeHtmlAttribute(addTitle)}"
                    ${isRecentlyAdded || printCatalogAddingSku ? 'disabled' : ''}
                  >
                    ${escapeHtml(addLabel)}
                  </button>
                </div>
              </div>
              <div class="print-catalog-result__meta">
                <span>${escapeHtml(item.typeRaw || 'UNKNOWN')}</span>
                ${item.rsq ? `<span>RSQ ${escapeHtml(item.rsq)}</span>` : ''}
                ${childCount > 0 ? `<span>${escapeHtml(childCount)} child${childCount === 1 ? '' : 'ren'}</span>` : ''}
                ${item.location ? `<span>${escapeHtml(item.location)}</span>` : ''}
                ${queuedCount > 0 ? `<span class="print-catalog-result__queued">In queue ${escapeHtml(queuedCount)}</span>` : ''}
                ${isRecentlyAdded ? `<span class="print-catalog-result__added">${escapeHtml(addedCount)} added</span>` : ''}
              </div>
            </div>
          </article>
        `;
      }).join('')}
    </div>
  `;
}

function isPrinterManagedFdmItem(item) {
  return PRINT_QUEUE_KEY === 'fdm' && Boolean(item?.fdmReservation?.managed
    || Number(item?.fdmProgress?.reserved) > 0 || Number(item?.fdmProgress?.good) > 0);
}

function isLookaheadManagedFdmTarget(item) {
  return PRINT_QUEUE_KEY === 'fdm' && item?.fdmLookahead?.managed === true;
}

function renderFdmOrderVariants(source, item) {
  const variants = (Array.isArray(source.variants) ? source.variants : []).filter(variant => {
    const title = String(variant?.variantTitle || '').trim();
    return title && !/^default\s*title$/i.test(title)
      && Number.isSafeInteger(Number(variant.quantity)) && Number(variant.quantity) > 0;
  });
  if (!variants.length) return '';
  return `<div class="fdm-request-variants"><span class="fdm-request-variants__label">Order variants</span><ul>${variants.map(variant => {
    const sourceSku = String(variant.sourceSku || '').trim();
    const origin = variant.context === 'parent' || sourceSku && sourceSku !== String(item.sku || '').trim()
      ? sourceSku || String(variant.sourceTitle || '').trim() : '';
    return `<li><strong>${escapeHtml(String(variant.variantTitle).trim())}</strong> ×${Number(variant.quantity)}${origin ? `<span>From ${escapeHtml(origin)}</span>` : ''}</li>`;
  }).join('')}</ul></div>`;
}

function renderFdmRequestSources(item) {
  if (PRINT_QUEUE_KEY !== 'fdm') return '';
  const sources = (Array.isArray(item.fdmRequestSources) ? item.fdmRequestSources : [])
    .filter(source => ['unpicked', 'awaiting'].includes(source?.type)
      && String(source.orderNumber || source.orderId || '').trim()
      && Number.isSafeInteger(Number(source.quantity)) && Number(source.quantity) > 0)
    .sort((left, right) => Number(left.active === false) - Number(right.active === false)
      || Number(left.type !== 'awaiting') - Number(right.type !== 'awaiting'));
  if (!sources.length) {
    const label = item.sourceType === 'custom' ? 'Uploaded prototype'
      : item.fdmLookahead?.lookahead === true ? 'Order request' : 'Catalogue request';
    return `<div class="fdm-request-sources"><p><strong>Source:</strong> ${label}${item.createdBy ? ` · Requested by ${escapeHtml(item.createdBy)}` : ''}</p></div>`;
  }
  return `<div class="fdm-request-sources"><p><strong>Requested for</strong></p><ul>${sources.map(source => {
    const order = String(source.orderNumber || source.orderId).trim();
    const part = String(source.sku || '').trim();
    const showPart = part && (part !== String(item.sku || '').trim() || item.childItems?.length > 0);
    return `<li${source.active === false ? ' class="fdm-request-sources__previous"' : ''}><strong>${escapeHtml(order)}</strong> ×${Number(source.quantity)}${showPart ? ` · ${escapeHtml(part)}` : ''}<span>${source.type === 'awaiting' ? 'Awaiting parts' : 'Unpicked order'}${source.active === false ? ' · Previous request' : ''}${source.requestedBy ? ` · Requested by ${escapeHtml(source.requestedBy)}` : ''}</span>${renderFdmOrderVariants(source, item)}</li>`;
  }).join('')}</ul></div>`;
}

function renderFdmLookaheadCard(item) {
  if (PRINT_QUEUE_KEY !== 'fdm' || item.fdmLookahead?.lookahead !== true) return '';
  const lookahead = item.fdmLookahead;
  const count = value => Math.max(0, Math.floor(Number(value) || 0));
  const printed = count(lookahead.printedQuantity), excess = count(lookahead.excessQuantity);
  if (!lookahead.redundant && !excess && lookahead.canCloseRemainder !== true) return '';
  const note = lookahead.redundant
    ? 'No current print request remains for this card.'
    : `${excess} unprinted ${excess === 1 ? 'unit is' : 'units are'} not required by the current print requests.`;
  const canClose = lookahead.canCloseRemainder === true && item.stageKey !== 'complete';
  return `<div class="fdm-lookahead-card-note"><p>${escapeHtml(note)} Already printed parts stay recorded.</p>
    ${canClose ? `<p>${printed} ${printed === 1 ? 'unit is' : 'units are'} already printed. Close the unused remainder to put ${printed === 1 ? 'it' : 'them'} away.</p><button type="button" class="print-queue-put-away-btn" data-fdm-lookahead-close="${escapeHtmlAttribute(item.id)}" ${printQueueLoading ? 'disabled' : ''}>Close unused remainder</button>` : ''}</div>`;
}

function renderFdmCardVariant(item) {
  if (PRINT_QUEUE_KEY !== 'fdm') return '';
  if (item.fdmLookahead?.variantAmbiguous === true) {
    return '<p class="fdm-card-variant fdm-card-variant--ambiguous">Mixed variants · review required</p>';
  }
  const variant = item.fdmLookahead?.variant;
  const title = String(variant?.variantTitle || '').trim();
  if (!title || /^default\s*title$/i.test(title)) return '';
  return `<p class="fdm-card-variant">${escapeHtml(title)}${variant.context === 'parent' && (variant.sourceSku || variant.sourceTitle)
    ? `<span>From ${escapeHtml(variant.sourceSku || variant.sourceTitle)}</span>` : ''}</p>`;
}

function renderFdmQueueProgress(item) {
  if (PRINT_QUEUE_KEY !== 'fdm' || !item.fdmProgress) return '';
  const progress = item.fdmProgress;
  const parts = Array.isArray(progress.components) ? progress.components : [];
  const count = value => Math.max(0, Math.floor(Number(value) || 0));
  const required = progress.required != null ? count(progress.required)
    : parts.length ? parts.reduce((sum, part) => sum + count(part.required), 0) : count(item.quantity);
  const good = count(progress.good), reserved = count(progress.reserved);
  const remaining = progress.remaining != null ? count(progress.remaining) : Math.max(0, required - good - reserved);
  const manualGood = parts.reduce((sum, part) => sum + count(part.manualGood), 0);
  const manualStage = good === 0 && reserved === 0 && !item.fdmReservation?.managed;
  const manualComplete = manualStage && item.stageKey === 'complete';
  const manualPrinting = manualStage && item.stageKey === 'in_build';
  const heading = manualComplete ? `Manually marked complete · ${required} required`
    : manualPrinting ? `Manual print in progress · ${required} required`
      : `${manualGood > 0 ? 'Completed' : 'Printed'} ${good} / ${required} required`;
  return `<div class="fdm-queue-progress"><p><strong>${heading}</strong>${manualComplete || manualPrinting ? ''
    : `${manualGood > 0 ? ` · ${Math.max(0, good - manualGood)} printed · ${manualGood} reworked` : ''} · ${reserved} reserved · ${remaining} still needed`}</p>
    <a href="/fdm_printers.html">${isPrinterManagedFdmItem(item) ? 'Tracked by printer dashboard' : 'Open printer dashboard'}</a>
    ${parts.length > 1 ? `<ul class="fdm-queue-progress__parts">${parts.map(part => `<li>${escapeHtml(part.sku || part.title || 'Uploaded part')}: ${count(part.good)} / ${count(part.required)} ${part.isRework || count(part.manualGood) > 0 ? 'reworked' : 'printed'} · ${count(part.reserved)} reserved</li>`).join('')}</ul>` : ''}
    ${progress.manualReworkCompletionAllowed === true && item.stageKey !== 'complete'
      ? `<p>Only manual rework remains. Finish those parts, then confirm below.</p><button type="button" class="print-queue-put-away-btn" data-fdm-rework-complete="${escapeHtmlAttribute(item.id)}" ${printQueueLoading ? 'disabled' : ''}>Mark rework complete</button>` : ''}</div>`;
}

function blockPrinterManagedFdmAction(item) {
  if (!isPrinterManagedFdmItem(item)) return false;
  setStatus('This job has printer-managed quantities. Use the printer dashboard to finish or resolve its print; completed jobs can still be put away.', 'info');
  return true;
}

function blockManagedFdmTargetAction(item) {
  if (isLookaheadManagedFdmTarget(item)) {
    setStatus('Order lookahead manages this job’s required quantities. Unallocated requests can be moved through On printer and Complete or deleted; required quantities cannot be edited.', 'info');
    return true;
  }
  return blockPrinterManagedFdmAction(item);
}

function renderFuseStatus(value) {
  const status = String(value || 'unknown').replace(/_/g, ' ').toLowerCase();
  const stale = ['stale', 'error'].includes(fuseTracking?.status);
  const caution = /abort|fail|error|pause|cancel|offline|missing|unknown|unmatched|unconfirmed/.test(status);
  const tone = caution || stale ? 'fuse-warning' : status === 'printing' ? 'fuse-printing' : '';
  const label = status[0].toUpperCase() + status.slice(1);
  return `<strong class="${tone}">${stale ? 'Last reported · ' : ''}${escapeHtml(label)}</strong>`;
}

function renderFuseBuild(build) {
  if (!build.buildNumber) return '<strong class="fuse-warning">Unmatched build</strong>';
  const label = `Build ${escapeHtml(build.buildNumber)}`;
  const scene = build.buildId ? `&amp;scene=${encodeURIComponent(build.buildId)}` : '';
  return build.projectId
    ? `<a href="/print_build.html?project=${encodeURIComponent(build.projectId)}${scene}">${label}</a>`
    : `<strong>${label}</strong>`;
}

function renderFuseLayers({ layer, layerCount }) {
  if (!Number.isInteger(layer) || layer < 0) return '';
  const total = Number.isInteger(layerCount) && layerCount > 0 ? ` / ${layerCount}` : '';
  return ` · Layer ${layer}${total}`;
}

function renderFusePrinter(printer) {
  const { serial, name, run, online, missing, status, lastSeenAt } = printer;
  const state = missing ? 'Missing' : online === false ? 'Offline' : run?.status || status;
  return `<div class="fuse-printer">
    <div><strong>${escapeHtml(name || serial)}</strong> ${renderFuseStatus(state)}</div>
    ${name && name !== serial ? `<span class="fuse-hint">${escapeHtml(serial)}</span>` : ''}
    ${online === null && !missing ? '<span class="fuse-warning">Connection unknown</span>' : ''}
    ${lastSeenAt && (missing || !online) ? `<span class="fuse-hint">Last seen ${formatTimestamp(lastSeenAt)}</span>` : ''}
    ${run ? `<div>${renderFuseBuild(run)}${renderFuseLayers(run)}</div>
      ${!run.buildNumber && run.name ? `<span class="fuse-hint">${escapeHtml(run.name)}</span>` : ''}` : ''}
  </div>`;
}

// A file can span multiple builds. Keep the layer counts local to each scene,
// especially when an aborted run is followed by a reprint.
function renderFuseCoverage(build) {
  if (build.status === 'UNCONFIRMED') {
    return '<span class="fuse-warning">Verify this run before counting parts.</span>';
  }
  const counts = [];
  if (build.fullyPrinted > 0) counts.push(`${build.fullyPrinted}/${build.quantity} through final layer · inspect`);
  if (build.partial > 0) counts.push(`${build.partial} partial`);
  if (build.notStarted > 0) counts.push(`${build.notStarted} not started`);
  const omitted = build.omitted || 0;
  if (build.unknown > omitted) counts.push(`${build.unknown - omitted} unknown`);
  const coverage = counts.join(' · ') || 'Awaiting layer data';
  const reported = omitted
    ? `<span class="fuse-warning">${escapeHtml(build.quantity - omitted)} of ${escapeHtml(build.quantity)} reported by Formlabs</span>` : '';
  return reported + `<span class="fuse-hint">${escapeHtml(coverage)}</span>`;
}

function renderFuseAllocations(item) {
  const builds = item.fuseTracking?.builds || [];
  if (!builds.length && item.sourceType !== 'custom') return '';
  const rows = builds.map(build => {
    const printer = fuseTracking?.printers?.find(p => p.serial === build.printer);
    const assigned = printer?.name || build.printer;
    return `<div class="fuse-allocation">
      <div><b>×${escapeHtml(build.quantity)}</b> ${renderFuseBuild(build)}</div>
      <div>${assigned ? `Printer <strong>${escapeHtml(assigned)}</strong>` : 'Printer unassigned'}
        ${assigned && assigned !== build.printer ? `<span class="fuse-hint">${escapeHtml(build.printer)}</span>` : ''}
        ${printer?.missing || printer?.online === false ? '<span class="fuse-warning">Offline or missing</span>' : ''}
      </div>
      <div>${renderFuseStatus(build.status)}${renderFuseLayers(build)}${renderFuseCoverage(build)}</div>
    </div>`;
  });
  const remaining = item.quantity - builds.reduce((sum, build) => sum + build.quantity, 0);
  if (item.sourceType === 'custom' && (!builds.length || remaining > 0)) {
    const manual = isManualCadPrintItem(item) ? 'Manual preparation · ' : '';
    rows.push(`<div class="fuse-hint">${builds.length ? `×${remaining} · ` : ''}${manual}No matched build · Printer unassigned</div>`);
  }
  return `<div class="fuse-allocations">${rows.join('')}</div>`;
}

function renderCustomProgress(item) {
  const builds = item.fuseTracking?.builds || [];
  if (!builds.length || fuseTracking?.status !== 'live') return '';
  const seen = new Set();
  let planned = 0, printing = 0, covered = 0;
  for (const build of builds) {
    if (!build.buildId || seen.has(build.buildId)) return '';
    seen.add(build.buildId);
    if (!Number.isSafeInteger(build.quantity) || build.quantity < 1) return '';
    planned += build.quantity;
    if (planned > item.quantity) return '';
    if (build.status === 'UNCONFIRMED') continue;
    if (Number.isSafeInteger(build.fullyPrinted) && build.fullyPrinted > 0 && build.fullyPrinted <= build.quantity) {
      covered += build.fullyPrinted;
    }

    // Count copies in a running build independently of which layers it has reached.
    if (build.status !== 'PRINTING') continue;
    const printer = fuseTracking.printers?.find(p => p.serial === build.printer);
    if (printer?.online && !printer.missing && printer.run?.status === 'PRINTING'
        && printer.run.projectId === build.projectId && printer.run.buildId === build.buildId) {
      printing += build.quantity;
    }
  }
  const total = escapeHtml(item.quantity);
  const active = printing ? `<strong class="fuse-printing-count" title="Copies in builds currently printing">${printing} of ${total} printing</strong>` : '';
  const layers = covered && builds.length > 1 ? `<span class="fuse-custom-progress">${covered} of ${total} through final layer</span>` : '';
  return active + layers;
}

function renderFuseTracking() {
  const panel = document.getElementById('fuseTracking');
  if (!panel) return;
  panel.hidden = !fuseTracking;
  if (panel.hidden) return;

  const { status, message, syncedAt, printers = [] } = fuseTracking || {};
  const labels = { live: 'Live', syncing: 'Syncing', stale: 'Out of date', error: 'Sync failed', unconfigured: 'Not connected' };
  document.getElementById('fusePrinters').innerHTML = `
    <header class="fuse-heading">
      <h2>Fuse printers</h2>
      <strong class="${status === 'live' ? 'fuse-printing' : 'fuse-warning'}">${labels[status] || 'Status unavailable'}</strong>
      ${message ? `<span>${escapeHtml(message)}</span>` : ''}
      ${syncedAt ? `<span class="fuse-hint">Last sync ${formatTimestamp(syncedAt)}</span>` : ''}
    </header>
    ${printers.length ? `<div class="fuse-printers">${printers.map(renderFusePrinter).join('')}</div>` : ''}`;
}

function renderQueueCard(item) {
  const isCustom = item.sourceType === 'custom';
  const isPrototype = isCustom && PRINT_QUEUE_KEY === 'sls';
  const showFileName = isCustom && item.customFileName && !(isPrototype && /\.stl$/i.test(item.customFileName));
  const notes = String(item.notes || '');
  const overstock = PRINT_QUEUE_KEY === 'sls' && !isCustom
    && notes.match(/^Overstock added in build prep: (sls-build-[\w.-]+)(?:\r?\n|$)/);
  const cardNotes = overstock ? notes.slice(overstock[0].length).trim() : notes;
  const isRework = !isPrototype && item.isRework;
  const manualCad = isManualCadPrintItem(item);
  const isComplete = item.stageKey === 'complete';
  const isNeedsPrinted = item.stageKey === 'needs_printed';
  const isPostDye = item.stageKey === 'post_dye';
  const awaitingPartsMatches = Array.isArray(item.awaitingPartsMatches) ? item.awaitingPartsMatches : [];
  const hasAwaitingPartsOrders = awaitingPartsMatches.length > 0;
  const awaitingPartsQuantity = getAwaitingPartsQuantity(item, awaitingPartsMatches);
  const isDeletePending = String(pendingPrintDeleteItemId) === String(item.id);
  const itemId = String(item.id);
  const isChildrenExpanded = expandedPrintChildItemIds.has(itemId);
  const printerManaged = isPrinterManagedFdmItem(item);
  const targetManaged = printerManaged || isLookaheadManagedFdmTarget(item);
  const rootSku = String(item.rootSku || '').trim();
  const sku = String(item.sku || '').trim();
  const childItems = !isPrototype && Array.isArray(item.childItems) ? item.childItems : [];
  const previewPart = isCustom || printPreviewKey(item) ? item : childItems.find(printPreviewKey);
  const locationLabel = String(item.location || getCatalogLocationForSku(item.sku)).trim();
  const quantityBadgeLabel = isComplete
    ? (locationLabel || 'No location')
    : `x${item.quantity}`;
  const quantityBadgeClass = isComplete
    ? 'print-queue-card__qty print-queue-card__qty--location'
    : 'print-queue-card__qty';
  const quantityControl = isComplete || item.savedBuild || targetManaged
    ? `<span class="${quantityBadgeClass}" title="${escapeHtmlAttribute(quantityBadgeLabel)}">${escapeHtml(quantityBadgeLabel)}</span>`
    : `
        <div class="print-queue-card__quantity" aria-label="Requested quantity">
          <button
            type="button"
            data-print-quantity-step-id="${escapeHtmlAttribute(item.id)}"
            data-print-quantity-delta="-1"
            draggable="false"
            aria-label="Decrease quantity for ${escapeHtmlAttribute(getItemLabel(item))}"
          >-</button>
          <input
            type="number"
            min="1"
            step="1"
            inputmode="numeric"
            value="${escapeHtmlAttribute(item.quantity)}"
            data-print-quantity-input-id="${escapeHtmlAttribute(item.id)}"
            draggable="false"
            aria-label="Requested quantity for ${escapeHtmlAttribute(getItemLabel(item))}"
          />
          <button
            type="button"
            data-print-quantity-step-id="${escapeHtmlAttribute(item.id)}"
            data-print-quantity-delta="1"
            draggable="false"
            aria-label="Increase quantity for ${escapeHtmlAttribute(getItemLabel(item))}"
          >+</button>
        </div>
      `;
  const rootMeta = rootSku && rootSku !== sku
    ? `<span>Root ${escapeHtml(rootSku)}</span>`
    : '';
  const parentMeta = item.parentSku
    ? `<span>Parent ${escapeHtml(item.parentSku)}</span>`
    : '';
  const awaitingPartsMeta = hasAwaitingPartsOrders
    ? `<span class="print-queue-card__awaiting-parts">Waiting parts ${escapeHtml(awaitingPartsQuantity)}</span>`
    : '';
  const awaitingPartsTitle = hasAwaitingPartsOrders
    ? awaitingPartsMatches
        .map((match) => {
          const orderNumbers = (Array.isArray(match.orders) ? match.orders : [])
            .map((order) => String(order.orderNumber || order.orderId || '').trim())
            .filter(Boolean)
            .join(', ');
          return orderNumbers ? `${match.partSku}: ${orderNumbers}` : match.partSku;
        })
        .filter(Boolean)
        .join(' | ')
    : '';
  const typeLabel = isCustom ? 'CUSTOM' : (item.typeRaw || 'UNKNOWN');
  const fileLink = isCustom && item.customFileUrl
    ? `<a class="print-queue-file-link" href="${escapeHtmlAttribute(item.customFileUrl)}" target="_blank" rel="noopener">Open File</a>`
    : '';
  const customKey = isCustom ? customPrintOrientationKey(item) : '';
  const stlLink = customKey ? renderStlDownloadLink(customKey, 'Download file')
    : isNeedsPrinted && !isCustom && sku ? renderStlDownloadLink(sku, childItems.length > 0 ? 'Parent STL' : 'Download model') : '';
  const orientationLink = isNeedsPrinted && customKey && !manualCad && PRINT_QUEUE_CONFIG.supportsPreformBuild && !/\.form$/i.test(item.customFileName || '')
    ? `<a class="print-queue-file-link" href="/print_config.html?orient=${encodeURIComponent(customKey)}" target="_blank" rel="noopener">Orientation</a>` : '';
  const qcPdfLink = isPostDye && !isCustom && sku
    ? renderQcPdfLink(sku)
    : '';
  const putAwayButton = isComplete
    ? `
        <button
          type="button"
          class="print-queue-put-away-btn"
          data-print-put-away-id="${escapeHtmlAttribute(item.id)}"
        >
          Put Away
        </button>
      `
    : '';
  const deleteButton = item.savedBuild || printerManaged ? '' : `
    <button
      type="button"
      class="print-queue-delete-btn"
      data-print-delete-id="${escapeHtmlAttribute(item.id)}"
      draggable="false"
      title="Remove this print card"
      aria-label="Remove ${escapeHtmlAttribute(getItemLabel(item))}"
    >
      &times;
    </button>
  `;
  const deleteConfirm = isDeletePending && !item.savedBuild && !printerManaged
    ? `
        <div class="print-queue-card__remove-confirm">
          ${isLookaheadManagedFdmTarget(item) ? '<p>Remove this request from the queue. Future orders will still queue normally.</p>' : ''}
          <button
            type="button"
            class="print-queue-remove-confirm-btn"
            data-print-delete-confirm-id="${escapeHtmlAttribute(item.id)}"
            draggable="false"
          >
            Delete
          </button>
          <button
            type="button"
            class="print-queue-remove-cancel-btn"
            data-print-delete-cancel-id="${escapeHtmlAttribute(item.id)}"
            draggable="false"
          >
            Cancel
          </button>
        </div>
      `
    : '';
  const childRows = childItems.length > 0
    ? `
        <div class="print-queue-card__children${isChildrenExpanded ? ' is-expanded' : ''}">
          <button
            type="button"
            class="print-queue-card__children-toggle"
            data-print-children-toggle-id="${escapeHtmlAttribute(item.id)}"
            aria-expanded="${isChildrenExpanded ? 'true' : 'false'}"
            aria-controls="printQueueChildren-${escapeHtmlAttribute(item.id)}"
            draggable="false"
          >
            <span class="print-queue-card__children-arrow" aria-hidden="true">&gt;</span>
            <span>Sub SKUs</span>
            <strong>${escapeHtml(childItems.length)}</strong>
          </button>
          <div
            id="printQueueChildren-${escapeHtmlAttribute(item.id)}"
            class="print-queue-card__child-list"
            ${isChildrenExpanded ? '' : 'hidden'}
          >
            ${childItems.map((childItem) => {
              const childLocation = String(childItem.location || getCatalogLocationForSku(childItem.sku)).trim();
              const printQuantity = getPrintComponentQuantity(childItem);
              const childRightLabel = childItem.preformBuildExcluded === true ? 'Not in build' : isComplete
                ? (childLocation || '-')
                : `x${printQuantity}${printQuantity !== Number(childItem.quantity) ? ` of ${childItem.quantity}` : ''}`;
              const childRightClass = isComplete || childItem.preformBuildExcluded === true
                ? 'print-queue-card__child-location'
                : 'print-queue-card__child-qty';
              return `
                <div class="print-queue-card__child${childItem.isRework || childItem.preformBuildExcluded === true ? ' print-queue-card__child--rework' : ''}">
                  <span class="print-queue-card__child-sku">${escapeHtml(childItem.sku)}</span>
                  <span class="print-queue-card__child-type">${escapeHtml(childItem.typeRaw || 'UNKNOWN')}</span>
                  ${childItem.isRework ? '<span class="print-queue-rework-badge">REWORK</span>' : ''}
                  <span class="${childRightClass}" title="${escapeHtmlAttribute(childRightLabel)}">${escapeHtml(childRightLabel)}</span>
                  ${isCustom ? '' : renderPrintPreviewButton(childItem)}
                  ${isNeedsPrinted && childItem.preformBuildExcluded !== true ? renderStlDownloadLink(childItem.sku) : ''}
                </div>
              `;
            }).join('')}
          </div>
        </div>
      `
    : '';

  return `
    <article
      class="print-queue-card${isPrototype ? ' print-queue-card--custom' : ''}${hasAwaitingPartsOrders ? ' print-queue-card--awaiting-parts' : ''}${isRework ? ' print-queue-card--rework' : ''}${highlightedUploadItemIds.has(String(item.id)) ? ' is-new-upload' : ''}"
      draggable="${printerManaged || item.savedBuild && !item.savedBuild.approved ? 'false' : 'true'}"
      data-print-item-id="${escapeHtmlAttribute(item.id)}"
      data-print-item-stage="${escapeHtmlAttribute(item.stageKey)}"
      ${awaitingPartsTitle ? `title="${escapeHtmlAttribute(`Orders waiting on these parts: ${awaitingPartsTitle}`)}"` : ''}
    >
      <div class="print-queue-card__head">
        <div>
          <h3>${escapeHtml(getItemLabel(item))}</h3>
          ${renderFdmCardVariant(item)}
          ${showFileName ? `<p>${escapeHtml(item.customFileName)}</p>` : ''}
        </div>
        <div class="print-queue-card__head-actions">
          ${quantityControl}
          ${deleteButton}
        </div>
      </div>
      <div class="print-queue-card__meta">
        ${PRINT_QUEUE_KEY === 'fdm' && item.fdmLookahead?.lookahead === true ? '<span class="print-queue-lookahead-badge">Order lookahead</span>' : ''}
        ${manualCad ? '<span title="Download and prepare this CAD file in your slicer. Upload a prepared FORM file to use automatic PreForm builds.">STEP/STP · Manual preparation</span>' : ''}
        ${isRework ? '<span class="print-queue-rework-badge">REWORK · Excluded from PreForm</span>' : ''}
        <span>${escapeHtml(typeLabel)}</span>
        ${overstock ? `<span title="${escapeHtmlAttribute(overstock[1])}">Overstock</span>` : ''}
        ${item.rsq ? `<span>RSQ ${escapeHtml(item.rsq)}</span>` : ''}
        ${childItems.length > 0 ? `<span>${escapeHtml(getPrintItemPartCount(item))} parts</span>` : ''}
        ${awaitingPartsMeta}
        ${rootMeta}
        ${parentMeta}
      </div>
      ${childRows}
      ${isPrototype ? renderCustomProgress(item) : ''}
      ${PRINT_QUEUE_KEY === 'sls' ? renderFuseAllocations(item) : ''}
      ${renderFdmRequestSources(item)}
      ${renderFdmQueueProgress(item)}
      ${renderFdmLookaheadCard(item)}
      ${item.savedBuild && !(item.savedBuild.approved && item.fuseTracking?.builds?.length) ? `<p class="print-build-reservation"><a href="/print_build.html?project=${encodeURIComponent(item.savedBuild.projectId)}">${item.savedBuild.approved ? 'Builds approved — move through the queue' : 'Saved in a build — review or top up'}</a></p>` : ''}
      ${cardNotes ? `<p class="print-queue-card__notes">${escapeHtml(cardNotes)}</p>` : ''}
      ${deleteConfirm}
      <div class="print-queue-card__foot">
        <span>${escapeHtml(formatTimestamp(item.updatedAt || item.createdAt))}</span>
        ${previewPart ? renderPrintPreviewButton(previewPart) : ''}
        ${fileLink}
        ${stlLink}
        ${orientationLink}
        ${qcPdfLink}
        ${putAwayButton}
      </div>
    </article>
  `;
}

function highlightUploadedPrintItems(ids) {
  if (!ids.length) return false;
  ids.forEach((id) => highlightedUploadItemIds.add(String(id)));
  clearTimeout(uploadHighlightTimeoutId);
  renderBoard();
  const first = [...document.querySelectorAll('#printQueueBoard [data-print-item-id]')]
    .find((card) => ids.some((id) => String(id) === card.dataset.printItemId));
  if (first) {
    first.tabIndex = -1;
    first.focus({ preventScroll: true });
    first.scrollIntoView({ behavior: window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 'instant' : 'smooth', block: 'center', inline: 'center' });
  }
  uploadHighlightTimeoutId = setTimeout(() => {
    highlightedUploadItemIds.clear();
    document.querySelectorAll('#printQueueBoard .is-new-upload').forEach((card) => card.classList.remove('is-new-upload'));
  }, 5000);
  return Boolean(first);
}

function renderBoard() {
  const container = document.getElementById('printQueueBoard');
  if (!container) return;
  container.classList.toggle('is-disco-mode', printQueueDiscoEnabled);
  if (PRINT_QUEUE_KEY === 'sls') renderFuseTracking();

  const grouped = new Map(printQueueStages.map((stage) => [stage.key, []]));
  printQueueItems.forEach((item) => {
    const stageKey = grouped.has(item.stageKey) ? item.stageKey : 'needs_printed';
    grouped.get(stageKey).push(item);
  });

  const readyCount = document.getElementById('queuePutAwayCount');
  if (readyCount) readyCount.textContent = `(${grouped.get('complete')?.length || 0})`;

  container.innerHTML = printQueueStages.map((stage) => {
    const items = grouped.get(stage.key) || [];
    const quantity = items.reduce((sum, item) => sum + getPrintItemTotalQuantity(item), 0);
    const quantityLabel = formatPartQuantity(quantity);
    const jobLabel = formatJobQuantity(items.length);
    return `
      <section class="print-queue-column" data-print-drop-stage="${escapeHtmlAttribute(stage.key)}">
        <header class="print-queue-column__head">
          <h2>${escapeHtml(stage.label)}</h2>
          <span title="${escapeHtmlAttribute(jobLabel)}">${escapeHtml(quantityLabel)}</span>
        </header>
        <div class="print-queue-column__body">
          ${stage.key === 'needs_printed' ? '<div class="print-file-drop-hint"><span>Drop STL, 3MF, FORM, STEP or STP files here</span><button type="button" data-print-file-browse>Choose files</button></div>' : ''}
          ${items.length
            ? items.map(renderQueueCard).join('')
            : '<p class="print-queue-empty">No jobs.</p>'}
        </div>
      </section>
    `;
  }).join('');
}

async function fetchPrintCatalog() {
  const response = await fetch(withQueueParam('/api/print-catalog'), {
    headers: { Accept: 'application/json' },
  });
  const data = await readJsonResponse(response, 'Failed to load print catalog');
  printCatalogItems = Array.isArray(data.items) ? data.items : [];

  const sheetStatus = document.getElementById('printCatalogSheetStatus');
  if (sheetStatus) {
    const fetchedAt = data.sheetFetchedAt ? formatTimestamp(data.sheetFetchedAt) : '-';
    const label = data.queue?.catalogLabel || `${PRINT_QUEUE_CONFIG.shortLabel} rows`;
    sheetStatus.textContent = `${label}: ${data.sheetSkuCount ?? '-'} sheet rows / ${fetchedAt}`;
  }

  renderCatalog();
}

async function fetchPrintQueue({ silent = false, includeCatalog = false } = {}) {
  if (printQueueRequestLoading) return;

  setLoading(true);
  if (!silent) setStatus('Loading print queue...', 'info');

  let queueLoaded = false;
  try {
    const queueResponse = await fetch(withQueueParam('/api/print-queue'), {
      headers: { Accept: 'application/json' },
    });
    const queueData = await readJsonResponse(queueResponse, 'Failed to load print queue');
    printQueueStages = Array.isArray(queueData.stages) && queueData.stages.length
      ? queueData.stages
      : printQueueStages;
    if (PRINT_QUEUE_KEY === 'fdm') printQueueStages = printQueueStages.map(stage => stage.key === 'in_build' ? { ...stage, label: 'On printer' } : stage);
    printQueueItems = Array.isArray(queueData.items) ? queueData.items : [];
    fuseTracking = queueData.fuseTracking || null;
    queueLoaded = true;
    const queueItemIdSet = new Set(printQueueItems.map((item) => String(item.id)));
    expandedPrintChildItemIds = new Set(
      Array.from(expandedPrintChildItemIds).filter((itemId) => queueItemIdSet.has(String(itemId)))
    );
    if (
      pendingPrintDeleteItemId
      && !queueItemIdSet.has(String(pendingPrintDeleteItemId))
    ) {
      pendingPrintDeleteItemId = '';
    }
    if (
      activePutAwayItemId
      && !queueItemIdSet.has(String(activePutAwayItemId))
    ) {
      closePutAwayReview();
    }

    if (includeCatalog) {
      await fetchPrintCatalog();
    }

    renderBoard();
    renderCatalog();
    updateLastUpdatedLabel();
    if (PRINT_QUEUE_CONFIG.supportsPreformBuild) await Promise.all([fetchUrgentOrientations(), fetchSavedPreformProjects()]);
    if (!silent) {
      const ready = new URLSearchParams(window.location.search).get('orientationReady') === '1';
      setStatus(ready && urgentOrientationListLoaded && urgentOrientationRequirements.length === 0
        ? 'Orientations saved. Open SLS builds to prepare the queued parts.'
        : `Loaded ${printQueueItems.length} ${PRINT_QUEUE_CONFIG.label} jobs.`, 'success');
    }
  } catch (err) {
    if (!queueLoaded && fuseTracking && fuseTracking.status !== 'unconfigured') {
      fuseTracking = { ...fuseTracking, status: 'stale', message: 'Queue refresh failed. Showing the last reported printer state.' };
    }
    setStatus(`Error: ${err.message}`, 'error');
    renderBoard();
  } finally {
    setLoading(false);
    if (printQueueRefreshPending) {
      printQueueRefreshPending = false;
      await fetchPrintQueue({ silent: true, includeCatalog: false });
    }
  }
}

async function addCatalogSkuToQueue(sku, quantity = null) {
  const normalizedSku = String(sku || '').trim().toUpperCase();
  if (!normalizedSku || printCatalogAddingSku || getCatalogAddedFeedback(normalizedSku)) return false;
  const requestedQuantity = Math.max(1, Math.floor(Number(quantity) || 1));

  printCatalogAddingSku = normalizedSku;
  renderCatalog();
  setStatus(`Adding ${normalizedSku} x${requestedQuantity}...`, 'info');

  try {
    const response = await fetch(withQueueParam('/api/print-queue/catalog'), {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      body: JSON.stringify({ sku: normalizedSku, quantity: requestedQuantity, queueKey: PRINT_QUEUE_KEY }),
    });
    const data = await readJsonResponse(response, 'Failed to add SKU to print queue');

    setCatalogAddedFeedback(normalizedSku, {
      createdCount: data.createdCount || 0,
      createdPartCount: data.createdPartCount || 0,
    });
    const createdItems = Array.isArray(data.createdItems) ? data.createdItems : [];
    const createdIds = new Set(createdItems.map((item) => String(item.id)));
    printQueueItems = [...createdItems, ...printQueueItems.filter((item) => !createdIds.has(String(item.id)))];
    renderBoard();
    renderCatalog();
    if (printQueueLoading) printQueueRefreshPending = true;
    else await fetchPrintQueue({ silent: true, includeCatalog: false });
    const addedPartCount = Number(data.createdPartCount || data.createdCount || 0);
    setStatus(
      `Added ${data.createdCount || 0} ${PRINT_QUEUE_CONFIG.label} card with ${addedPartCount} ${addedPartCount === 1 ? 'part' : 'parts'} for ${normalizedSku} at x${requestedQuantity}.`,
      'success'
    );
    return true;
  } catch (err) {
    if (err?.data?.code === 'PRINT_ORIENTATION_REQUIRED') {
      const requirements = Array.isArray(err.data.orientationRequired)
        ? err.data.orientationRequired
        : [];
      setStatus(
        formatOrientationRequiredSummary(requirements),
        'error',
        getOrientationRequiredActions(requirements)
      );
      return false;
    }

    setStatus(`Error: ${err.message}`, 'error');
    return false;
  } finally {
    printCatalogAddingSku = '';
    renderCatalog();
  }
}

async function movePrintItem(itemId, stageKey) {
  const normalizedId = Number(itemId);
  const normalizedStageKey = String(stageKey || '').trim();
  if (!Number.isInteger(normalizedId) || normalizedId <= 0 || !normalizedStageKey || printQueueLoading) {
    return;
  }
  if (blockPrinterManagedFdmAction(printQueueItems.find(item => Number(item.id) === normalizedId))) return;

  setLoading(true);
  setStatus(`Moving job to ${getStageLabel(normalizedStageKey)}...`, 'info');

  try {
    const response = await fetch(`/api/print-queue/${encodeURIComponent(normalizedId)}/stage`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      body: JSON.stringify({ stageKey: normalizedStageKey }),
    });
    await readJsonResponse(response, 'Failed to move print job');

    setLoading(false);
    await fetchPrintQueue({ silent: true, includeCatalog: false });
    setStatus(`Moved job to ${getStageLabel(normalizedStageKey)}.`, 'success');
  } catch (err) {
    setStatus(`Error: ${err.message}`, 'error');
    setLoading(false);
  }
}

async function updatePrintItemQuantity(itemId, quantity) {
  const normalizedId = Number(itemId);
  const safeQuantity = Math.max(1, Math.floor(Number(quantity) || 0));
  if (!Number.isInteger(normalizedId) || normalizedId <= 0 || !Number.isFinite(safeQuantity) || printQueueLoading) {
    return;
  }

  const existingItem = printQueueItems.find((item) => String(item.id) === String(normalizedId));
  if (blockManagedFdmTargetAction(existingItem)) return;
  if (existingItem && Number(existingItem.quantity) === safeQuantity) {
    return;
  }

  setLoading(true);
  setStatus('Updating print quantity...', 'info');

  try {
    const response = await fetch(`/api/print-queue/${encodeURIComponent(normalizedId)}/quantity`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      body: JSON.stringify({ quantity: safeQuantity }),
    });
    await readJsonResponse(response, 'Failed to update print quantity');

    setLoading(false);
    await fetchPrintQueue({ silent: true, includeCatalog: false });
    setStatus(`Updated print quantity to x${safeQuantity}.`, 'success');
  } catch (err) {
    setStatus(`Error: ${err.message}`, 'error');
    setLoading(false);
    renderBoard();
  }
}

async function completeFdmRework(itemId) {
  const normalizedId = Number(itemId);
  const item = printQueueItems.find(entry => Number(entry.id) === normalizedId);
  if (PRINT_QUEUE_KEY !== 'fdm' || !Number.isInteger(normalizedId) || normalizedId <= 0
    || printQueueLoading || item?.stageKey === 'complete' || item?.fdmProgress?.manualReworkCompletionAllowed !== true) return;

  setLoading(true);
  renderBoard();
  setStatus('Recording completed rework…', 'info');
  try {
    const response = await fetch(`/api/fdm/queue/${encodeURIComponent(normalizedId)}/rework-complete`, {
      method: 'POST',
      headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    });
    await readJsonResponse(response, 'Failed to complete rework');
    setLoading(false);
    await fetchPrintQueue({ silent: true, includeCatalog: false });
    setStatus('Rework recorded. This job is complete and ready to put away.', 'success');
  } catch (err) {
    setLoading(false);
    renderBoard();
    setStatus(`Error: ${err.message}`, 'error');
  }
}

async function closeFdmLookaheadRemainder(itemId) {
  const normalizedId = Number(itemId);
  const item = printQueueItems.find(entry => Number(entry.id) === normalizedId);
  if (PRINT_QUEUE_KEY !== 'fdm' || !Number.isInteger(normalizedId) || normalizedId <= 0 || printQueueLoading
    || item?.stageKey === 'complete' || item?.fdmLookahead?.lookahead !== true || item?.fdmLookahead?.canCloseRemainder !== true) return;
  setLoading(true);
  renderBoard();
  setStatus('Closing the unused order lookahead remainder…', 'info');
  try {
    const response = await fetch(`/api/fdm/lookahead/queue/${encodeURIComponent(normalizedId)}/close`, {
      method: 'POST', headers: { Accept: 'application/json', 'Content-Type': 'application/json' }, body: JSON.stringify({}),
    });
    await readJsonResponse(response, 'Failed to close the unused remainder');
    setLoading(false);
    await fetchPrintQueue({ silent: true, includeCatalog: false });
    setStatus('Unused remainder closed. The printed parts are ready to put away.', 'success');
  } catch (err) {
    setLoading(false);
    renderBoard();
    setStatus(`Error: ${err.message}`, 'error');
  }
}

async function putAwayPrintItem(itemId, { secondaryLocations = [] } = {}) {
  const normalizedId = Number(itemId);
  if (!Number.isInteger(normalizedId) || normalizedId <= 0 || printQueueLoading) {
    return;
  }

  setLoading(true);
  setStatus('Putting print job away...', 'info');
  const confirmButton = document.getElementById('printPutAwayConfirmBtn');
  if (confirmButton) { confirmButton.disabled = true; confirmButton.textContent = secondaryLocations.length ? 'Saving locations…' : 'Putting away…'; }

  try {
    const response = await fetch(`/api/print-queue/${encodeURIComponent(normalizedId)}/put-away`, {
      method: 'POST',
      headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
      body: JSON.stringify({ secondaryLocations }),
    });
    const data = await readJsonResponse(response, 'Failed to put away print job');

    setLoading(false);
    await fetchPrintQueue({ silent: true, includeCatalog: false });
    const locationWarnings = (data.secondaryLocationSyncErrors || []).join(' ');
    setStatus([formatPutAwayResultMessage(data), locationWarnings].filter(Boolean).join(' '), data.awaitingPartsChatError || locationWarnings ? 'error' : 'success');
    return true;
  } catch (err) {
    setStatus(`Error: ${err.message}`, 'error');
    setLoading(false);
    const errorMessage = document.getElementById('printPutAwayError');
    if (errorMessage) errorMessage.textContent = err.message;
    return false;
  } finally {
    if (confirmButton) { confirmButton.disabled = false; confirmButton.textContent = 'Put Away'; }
  }
}

async function removePrintItem(itemId) {
  const normalizedId = Number(itemId);
  if (!Number.isInteger(normalizedId) || normalizedId <= 0 || printQueueLoading) {
    return;
  }
  if (blockPrinterManagedFdmAction(printQueueItems.find(item => Number(item.id) === normalizedId))) return;

  setLoading(true);
  setStatus('Removing print job...', 'info');

  try {
    const response = await fetch(`/api/print-queue/${encodeURIComponent(normalizedId)}`, {
      method: 'DELETE',
      headers: { Accept: 'application/json' },
    });
    await readJsonResponse(response, 'Failed to remove print job');

    pendingPrintDeleteItemId = '';
    setLoading(false);
    await fetchPrintQueue({ silent: true, includeCatalog: false });
    setStatus('Print job removed from the queue.', 'success');
  } catch (err) {
    setStatus(`Error: ${err.message}`, 'error');
    setLoading(false);
  }
}

function formatPutAwayResultMessage(data) {
  const matches = Array.isArray(data?.awaitingPartsMatches) ? data.awaitingPartsMatches : [];
  if (matches.length === 0) {
    const chatStatus = data.awaitingPartsChatSent
      ? 'Team notified in chat.'
      : (data.awaitingPartsChatError ? `Chat not sent: ${data.awaitingPartsChatError}.` : '');
    return ['Print job put away.', 'No waiting orders found for these SKUs.', chatStatus]
      .filter(Boolean)
      .join(' ');
  }

  const orderNumbers = Array.from(new Set(matches.flatMap((match) => (
    Array.isArray(match.orders) ? match.orders : []
  )).map((order) => String(order.orderNumber || order.orderId || '').trim()).filter(Boolean)));
  const skuLabels = matches.map((match) => String(match.partSku || '').trim()).filter(Boolean);
  const orderSummary = orderNumbers.slice(0, 4).join(', ')
    + (orderNumbers.length > 4 ? ` +${orderNumbers.length - 4}` : '');
  const skuSummary = skuLabels.slice(0, 4).join(', ')
    + (skuLabels.length > 4 ? ` +${skuLabels.length - 4}` : '');
  const chatStatus = data.awaitingPartsChatSent
    ? 'Team notified in chat.'
    : (data.awaitingPartsChatError ? `Chat not sent: ${data.awaitingPartsChatError}.` : '');

  return [
    'Print job put away.',
    `${orderNumbers.length} ${orderNumbers.length === 1 ? 'order is' : 'orders are'} waiting on ${skuSummary}: ${orderSummary}.`,
    chatStatus,
  ].filter(Boolean).join(' ');
}

function renderQueueBuildNotice() {
  const notice = document.getElementById('printQueueBuildNotice');
  if (!notice) return;
  const messages = [];
  if (urgentOrientationRequirements.length) messages.push(`${urgentOrientationRequirements.length} ${urgentOrientationRequirements.length === 1 ? 'model needs' : 'models need'} orientation`);
  if (savedBuildAttentionCount) messages.push(`${savedBuildAttentionCount} saved ${savedBuildAttentionCount === 1 ? 'project needs' : 'projects need'} review`);
  if (savedBuildStatusUnavailable) messages.push('Build status could not be checked');
  notice.hidden = !messages.length;
  notice.textContent = messages.length ? `${messages.join(' · ')}. Open SLS builds for details.` : '';
}

function renderUrgentOrientations(requirements) {
  urgentOrientationRequirements = (Array.isArray(requirements) ? requirements : []).filter(item => item?.sku);
  urgentOrientationListLoaded = true;
  renderQueueBuildNotice();
}

async function fetchUrgentOrientations() {
  try {
    const data = await readJsonResponse(await fetch('/api/print-queue/orientation-requests', {
      headers: { Accept: 'application/json' },
    }), 'Could not check model orientations');
    renderUrgentOrientations(data.requirements);
  } catch (_) { urgentOrientationListLoaded = false; }
}

function formatOrientationRequiredSummary(requirements) {
  const count = Array.isArray(requirements) ? requirements.length : 0;
  return `${count || 'Some'} ${count === 1 ? 'model needs' : 'models need'} a saved orientation. Open SLS builds to review the flagged files.`;
}

function getOrientationRequiredActions() {
  // Build navigation has one permanent link above the queue.
  return [];
}

function initializeQueuePreformTasks() {
  if (!PRINT_QUEUE_CONFIG.supportsPreformBuild || !window.createPreformTaskMonitor) return;
  preformTaskMonitor = window.createPreformTaskMonitor({ prefix: 'printQueueBuild',
    persistHandled: false,
    onUnsupported() { preformTaskMonitor = null; preformTaskBusy = false; },
    onState(task, state) { preformTaskBusy = state.active || state.discovering; },
    async onFinished(task) {
      const project = task.result?.project || task.error?.project;
      await fetchPrintQueue({ silent: true, includeCatalog: false });
      if (project?.returnedToQueueAt || project?.isRedundant) {
        removeReturnedProjectDownloadActions(project.id);
        setStatus('Redundant build — these parts were returned to Needs Printed. Open SLS builds to prepare a new build.', 'warning');
      } else if (task.status === 'succeeded') {
        const review = project ? getProjectReviewStatus(project) : null;
        setStatus(review && review.level !== 'ok'
          ? `Build task completed with warnings — ${review.message} Open SLS builds to review.`
          : 'Build task completed. Open SLS builds to review.', review && review.level !== 'ok' ? review.level : 'success');
      } else {
        setStatus(`${task.error?.message || task.error?.error || 'The build task was interrupted.'} Open SLS builds to review.`, task.status === 'interrupted' ? 'warning' : 'error');
      }
    },
  });
  preformTaskMonitor.discover();
}

function clearPrintQueueDiscoPressTimer() {
  if (printQueueDiscoPressTimerId) {
    window.clearTimeout(printQueueDiscoPressTimerId);
  }
  printQueueDiscoPressTimerId = null;
  printQueueDiscoPressPointerId = null;
  printQueueDiscoPressStart = null;
}

function togglePrintQueueDiscoMode(board) {
  printQueueDiscoEnabled = !printQueueDiscoEnabled;
  board.classList.toggle('is-disco-mode', printQueueDiscoEnabled);
}

function bindBoardEvents(board) {
  board.addEventListener('pointerdown', (event) => {
    const target = event.target instanceof Element ? event.target : null;
    if (!target || target.closest('button, a, input, select, textarea')) return;

    const card = target.closest('.print-queue-card');
    if (!card) return;

    clearPrintQueueDiscoPressTimer();
    printQueueDiscoPressPointerId = event.pointerId;
    printQueueDiscoPressStart = {
      x: event.clientX,
      y: event.clientY,
    };
    printQueueDiscoPressTimerId = window.setTimeout(() => {
      togglePrintQueueDiscoMode(board);
      clearPrintQueueDiscoPressTimer();
    }, 5000);
  });

  board.addEventListener('pointermove', (event) => {
    if (!printQueueDiscoPressTimerId || event.pointerId !== printQueueDiscoPressPointerId) return;
    const start = printQueueDiscoPressStart;
    if (!start) return;
    const distance = Math.hypot(event.clientX - start.x, event.clientY - start.y);
    if (distance > 12) {
      clearPrintQueueDiscoPressTimer();
    }
  });

  ['pointerup', 'pointercancel', 'pointerleave'].forEach((eventName) => {
    board.addEventListener(eventName, (event) => {
      if (event.pointerId === printQueueDiscoPressPointerId) {
        clearPrintQueueDiscoPressTimer();
      }
    });
  });

  board.addEventListener('click', (event) => {
    const target = event.target instanceof Element ? event.target : null;
    const lookaheadClose = target?.closest('[data-fdm-lookahead-close]');
    if (lookaheadClose) {
      event.preventDefault();
      event.stopPropagation();
      closeFdmLookaheadRemainder(lookaheadClose.getAttribute('data-fdm-lookahead-close'));
      return;
    }
    const reworkComplete = target?.closest('[data-fdm-rework-complete]');
    if (reworkComplete) {
      event.preventDefault();
      event.stopPropagation();
      completeFdmRework(reworkComplete.getAttribute('data-fdm-rework-complete'));
      return;
    }
    const quantityStep = target
      ? target.closest('[data-print-quantity-step-id]')
      : null;
    if (quantityStep) {
      event.preventDefault();
      event.stopPropagation();
      const itemId = quantityStep.getAttribute('data-print-quantity-step-id');
      const delta = Math.trunc(Number(quantityStep.getAttribute('data-print-quantity-delta')) || 0);
      const card = quantityStep.closest('.print-queue-card');
      const input = card?.querySelector('[data-print-quantity-input-id]');
      const currentQuantity = Math.max(1, Math.floor(Number(input?.value) || 1));
      const nextQuantity = Math.max(1, currentQuantity + delta);
      if (input) input.value = String(nextQuantity);
      updatePrintItemQuantity(itemId, nextQuantity);
      return;
    }

    const childrenToggle = target
      ? target.closest('[data-print-children-toggle-id]')
      : null;
    if (childrenToggle) {
      event.preventDefault();
      event.stopPropagation();
      const itemId = String(childrenToggle.getAttribute('data-print-children-toggle-id') || '');
      if (expandedPrintChildItemIds.has(itemId)) {
        expandedPrintChildItemIds.delete(itemId);
      } else if (itemId) {
        expandedPrintChildItemIds.add(itemId);
      }
      renderBoard();
      return;
    }

    const confirmButton = target
      ? target.closest('[data-print-delete-confirm-id]')
      : null;
    if (confirmButton) {
      event.preventDefault();
      event.stopPropagation();
      removePrintItem(confirmButton.getAttribute('data-print-delete-confirm-id'));
      return;
    }

    const cancelButton = target
      ? target.closest('[data-print-delete-cancel-id]')
      : null;
    if (cancelButton) {
      event.preventDefault();
      event.stopPropagation();
      pendingPrintDeleteItemId = '';
      renderBoard();
      return;
    }

    const deleteButton = target
      ? target.closest('[data-print-delete-id]')
      : null;
    if (deleteButton) {
      event.preventDefault();
      event.stopPropagation();
      pendingPrintDeleteItemId = String(deleteButton.getAttribute('data-print-delete-id') || '');
      renderBoard();
      return;
    }

    const button = target
      ? target.closest('[data-print-put-away-id]')
      : null;
    if (!button) return;

    event.preventDefault();
    openPutAwayReview(button.getAttribute('data-print-put-away-id'));
  });

  board.addEventListener('change', (event) => {
    const target = event.target instanceof Element ? event.target : null;
    const input = target ? target.closest('[data-print-quantity-input-id]') : null;
    if (!input) return;

    const itemId = input.getAttribute('data-print-quantity-input-id');
    const quantity = Math.max(1, Math.floor(Number(input.value) || 1));
    input.value = String(quantity);
    updatePrintItemQuantity(itemId, quantity);
  });

  board.addEventListener('keydown', (event) => {
    if (event.key !== 'Enter') return;
    const target = event.target instanceof Element ? event.target : null;
    const input = target ? target.closest('[data-print-quantity-input-id]') : null;
    if (!input) return;

    event.preventDefault();
    const itemId = input.getAttribute('data-print-quantity-input-id');
    const quantity = Math.max(1, Math.floor(Number(input.value) || 1));
    input.value = String(quantity);
    updatePrintItemQuantity(itemId, quantity);
    input.blur();
  });

  board.addEventListener('dragstart', (event) => {
    clearPrintQueueDiscoPressTimer();
    if (event.target instanceof Element && event.target.closest('button, a, input, select, textarea')) {
      event.preventDefault();
      return;
    }

    const card = event.target instanceof Element
      ? event.target.closest('.print-queue-card')
      : null;
    if (!card) return;

    const item = printQueueItems.find(entry => String(entry.id) === String(card.getAttribute('data-print-item-id')));
    if (isPrinterManagedFdmItem(item)) { event.preventDefault(); return; }
    draggedPrintItemId = String(card.getAttribute('data-print-item-id') || '');
    card.classList.add('is-dragging');
    if (event.dataTransfer) {
      event.dataTransfer.effectAllowed = 'move';
      event.dataTransfer.setData('text/plain', draggedPrintItemId);
    }
  });

  board.addEventListener('dragend', () => {
    draggedPrintItemId = '';
    board.querySelectorAll('.is-dragging, .is-drop-target').forEach((el) => {
      el.classList.remove('is-dragging', 'is-drop-target');
    });
  });

  board.addEventListener('dragover', (event) => {
    const column = event.target instanceof Element
      ? event.target.closest('[data-print-drop-stage]')
      : null;
    if (!column) return;

    event.preventDefault();
    column.classList.add('is-drop-target');
    if (event.dataTransfer) {
      event.dataTransfer.dropEffect = 'move';
    }
  });

  board.addEventListener('dragleave', (event) => {
    const column = event.target instanceof Element
      ? event.target.closest('[data-print-drop-stage]')
      : null;
    if (
      !column
      || (event.relatedTarget instanceof Node && column.contains(event.relatedTarget))
    ) {
      return;
    }
    column.classList.remove('is-drop-target');
  });

  board.addEventListener('drop', (event) => {
    const column = event.target instanceof Element
      ? event.target.closest('[data-print-drop-stage]')
      : null;
    if (!column) return;

    event.preventDefault();
    column.classList.remove('is-drop-target');

    const itemId = event.dataTransfer?.getData('text/plain') || draggedPrintItemId;
    const stageKey = column.getAttribute('data-print-drop-stage');
    const item = printQueueItems.find((queueItem) => String(queueItem.id) === String(itemId));
    if (!item || item.stageKey === stageKey) return;

    movePrintItem(itemId, stageKey);
  });
}

document.addEventListener('DOMContentLoaded', () => {
  const refreshBtn = document.getElementById('printQueueRefreshBtn');
  const catalogSearch = document.getElementById('printCatalogSearch');
  const catalogList = document.getElementById('printCatalogList');
  const board = document.getElementById('printQueueBoard');
  const putAwayModal = document.getElementById('printPutAwayModal');
  const putAwayCancelBtn = document.getElementById('printPutAwayCancelBtn');
  const putAwayConfirmBtn = document.getElementById('printPutAwayConfirmBtn');

  document.body?.classList.toggle('print-queue-page--fdm', PRINT_QUEUE_KEY === 'fdm');

  if (refreshBtn) {
    refreshBtn.addEventListener('click', () => {
      fetchPrintQueue({ includeCatalog: true });
    });
  }
  if (catalogSearch) {
    catalogSearch.addEventListener('input', renderCatalog);
  }

  if (catalogList) {
    catalogList.addEventListener('click', (event) => {
      const button = event.target instanceof Element
        ? event.target.closest('[data-print-add-sku]')
        : null;
      if (!button) return;

      event.preventDefault();
      const sku = button.getAttribute('data-print-add-sku');
      if (printCatalogAddingSku || getCatalogAddedFeedback(sku)) return;
      const item = printCatalogItems.find((catalogItem) => normalizeSearchText(catalogItem?.sku) === normalizeSearchText(sku));
      const quantity = promptCatalogPrintQuantity(item || { sku });
      if (quantity === null) return;
      addCatalogSkuToQueue(sku, quantity);
    });
  }

  if (board) {
    bindBoardEvents(board);
  }

  if (putAwayCancelBtn) {
    putAwayCancelBtn.addEventListener('click', closePutAwayReview);
  }

  if (putAwayConfirmBtn) {
    putAwayConfirmBtn.addEventListener('click', confirmPutAwayReview);
  }

  if (putAwayModal) {
    putAwayModal.addEventListener('click', (event) => {
      if (event.target === event.currentTarget) {
        closePutAwayReview();
      }
    });
  }

  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && putAwayModal?.classList.contains('is-open')) {
      closePutAwayReview();
    }
  });

  fetchPrintQueue({ includeCatalog: true }).finally(initializeQueuePreformTasks);

  if (printQueuePollId) {
    clearInterval(printQueuePollId);
  }

  printQueuePollId = setInterval(() => {
    fetchPrintQueue({ silent: true, includeCatalog: false });
  }, PRINT_QUEUE_POLL_MS);
  window.addEventListener('focus', () => {
    if (!printQueueLoading && PRINT_QUEUE_CONFIG.supportsPreformBuild) fetchSavedPreformProjects();
    if (preformTaskMonitor && !preformTaskMonitor.active) preformTaskMonitor.discover();
  });
  window.addEventListener('storage', (event) => {
    if (event.key === PREFORM_DOWNLOAD_ACTIONS_STORAGE_KEY) {
      latestPreformBuildDownloadActions = loadLatestPreformBuildDownloadActions();
      renderQueueStatusActions();
    }
    if (event.key === 'printModelOrientationUpdatedAt' && !printQueueLoading && PRINT_QUEUE_CONFIG.supportsPreformBuild) fetchSavedPreformProjects();
  });
});

async function fetchSavedPreformProjects() {
  try {
    const data = await readJsonResponse(await fetch('/api/preform-projects', {
      headers: { Accept: 'application/json' },
    }), 'Could not check saved builds');
    const projects = Array.isArray(data.projects) ? data.projects : [];
    savedBuildAttentionCount = projects.filter(project => !project.returnedToQueueAt
      && (project.hasIssues || getProjectReviewStatus(project).level !== 'ok')).length;
    savedBuildStatusUnavailable = false;
  } catch (_) { savedBuildStatusUnavailable = true; }
  renderQueueBuildNotice();
}
