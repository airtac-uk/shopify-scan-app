const PRINT_QUEUE_POLL_MS = 30000;
const PRINT_CATALOG_RESULT_LIMIT = 80;
const PRINT_CATALOG_FEEDBACK_MS = 3500;
const STL_PREVIEW_CACHE_LIMIT = 24;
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
    { key: 'pre_dye', label: 'Pre Dye' },
    { key: 'post_dye', label: 'Post Dye' },
    { key: 'complete', label: 'Complete' },
  ],
  fdm: [
    { key: 'needs_printed', label: 'Needs Printed' },
    { key: 'in_build', label: 'Printing' },
    { key: 'complete', label: 'Complete' },
  ],
};

let printQueueStages = PRINT_QUEUE_STAGE_CONFIGS[PRINT_QUEUE_KEY] || [
  { key: 'needs_printed', label: 'Needs Printed' },
  { key: 'in_build', label: 'In Build' },
  { key: 'pre_dye', label: 'Pre Dye' },
  { key: 'post_dye', label: 'Post Dye' },
  { key: 'complete', label: 'Complete' },
];
let printQueueItems = [];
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
let stlPreviewModelCache = new Map();
let activeStlPreviewRenderers = [];
let stlPreviewLibraryPromise = null;
let stlPreviewRenderSession = 0;
let latestPreformBuildDownloadActions = loadLatestPreformBuildDownloadActions();
let urgentOrientationRequirements = [];
let urgentOrientationListLoaded = false;
let activePreformRepackId = '';
let activePreformOperation = '';
let savedPreformProjects = [];
let savedPreformRecoverySequence = 0;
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

function normalizePreformStatusAction(action) {
  const href = String(action?.href || '').trim();
  const match = href.match(/^\/api\/preform-projects\/([^/?#]+)\/(review|export)(?:[?#]|$)/);
  if (!match) {
    if (/^\/api\/print-queue\/preform-builds\/[^/?#]+\/(?:form|zip)\/download(?:[?#]|$)/.test(href)) return {
      ...action, warning: true, label: '⚠ Download saved build for inspection only',
      title: 'This saved artifact has not been checked. Inspect its contents and layout in PreForm before printing.',
    };
    return action;
  }
  let projectId;
  try { projectId = decodeURIComponent(match[1]); } catch (err) { return action; }
  const project = savedPreformProjects.find(item => item.id === projectId);
  const review = getProjectReviewStatus(project);
  const warning = review.level !== 'ok';
  return { ...action,
    label: warning ? (review.level === 'error' ? '⚠ Download failed build for review (.form)' : '⚠ Download incomplete / review only (.form)')
      : match[2] === 'export' ? 'Download released builds (.form)' : 'Download for review (.form)',
    warning, title: warning ? review.message : '',
  };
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
    if (!href || !label) return;

    const key = href;
    if (seen.has(key)) return;
    seen.add(key);
    merged.push(normalizePreformStatusAction({ ...action, href, label }));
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

function patchWebGlPrecisionFormat(context) {
  if (!context || typeof context.getShaderPrecisionFormat !== 'function') return context;

  const originalGetShaderPrecisionFormat = context.getShaderPrecisionFormat.bind(context);
  const patchedGetShaderPrecisionFormat = (shaderType, precisionType) => (
    originalGetShaderPrecisionFormat(shaderType, precisionType) || {
      rangeMin: 127,
      rangeMax: 127,
      precision: 23,
    }
  );
  try {
    context.getShaderPrecisionFormat = patchedGetShaderPrecisionFormat;
    if (!context.getShaderPrecisionFormat(context.VERTEX_SHADER, context.HIGH_FLOAT)) {
      Object.defineProperty(context, 'getShaderPrecisionFormat', {
        value: patchedGetShaderPrecisionFormat,
      });
    }
  } catch (err) {
    return context;
  }

  return context;
}

function createSafeWebGlRenderer(THREE, canvas, options = {}) {
  const contextAttributes = {
    antialias: Boolean(options.antialias),
    alpha: Boolean(options.alpha),
    powerPreference: options.powerPreference || 'high-performance',
  };
  const context = patchWebGlPrecisionFormat(
    canvas.getContext('webgl2', contextAttributes)
      || canvas.getContext('webgl', contextAttributes)
      || canvas.getContext('experimental-webgl', contextAttributes)
  );
  if (!context) {
    throw new Error('WebGL is not available in this browser.');
  }

  return new THREE.WebGLRenderer({
    ...options,
    canvas,
    context,
    precision: options.precision || 'mediump',
  });
}

function isManualCadPrintItem(item) {
  return item?.sourceType === 'custom' && /\.(step|stp)$/i.test(String(item.customFileName || ''));
}

function setLoading(isLoading) {
  printQueueRequestLoading = Boolean(isLoading);
  printQueueLoading = printQueueRequestLoading || preformTaskBusy;
  const spinner = document.getElementById('printQueueSpinner');
  const refreshBtn = document.getElementById('printQueueRefreshBtn');
  const buildBtn = document.getElementById('printQueueBuildBtn');

  if (spinner) spinner.style.display = printQueueLoading ? 'inline-block' : 'none';
  if (refreshBtn) refreshBtn.disabled = printQueueLoading;
  if (buildBtn) buildBtn.disabled = printQueueLoading || !PRINT_QUEUE_CONFIG.supportsPreformBuild
    || !printQueueItems.some((item) => !isManualCadPrintItem(item) && (!item.isRework || (item.childItems || []).some((part) => !part.isRework))
      && item.stageKey === 'needs_printed' && !item.savedBuild);
  document.querySelectorAll('[data-print-add-sku]').forEach((button) => {
    button.disabled = Boolean(printCatalogAddingSku) || Boolean(getCatalogAddedFeedback(button.getAttribute('data-print-add-sku')));
  });
  document.querySelectorAll('[data-preform-repack-id]').forEach((button) => {
    button.disabled = printQueueLoading;
    button.textContent = button.dataset.preformRepackId === activePreformRepackId && activePreformOperation === 'repack' ? 'Repacking…' : 'Repack all builds';
  });
  document.querySelectorAll('[data-preform-rebuild-id]').forEach((button) => {
    button.disabled = printQueueLoading;
    button.textContent = button.dataset.preformRebuildId === activePreformRepackId && activePreformOperation === 'rebuild' ? 'Regenerating…' : 'Regenerate builds';
  });
  document.querySelectorAll('[data-preform-return-id]').forEach((button) => {
    button.disabled = printQueueLoading;
    button.textContent = button.dataset.preformReturnId === activePreformRepackId && activePreformOperation === 'return_to_queue' ? 'Returning parts…' : 'Return parts to queue';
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

function getPrintItemTotalQuantity(item) {
  const ownQuantity = Math.max(1, Number(item?.quantity) || 1);
  const childQuantity = (Array.isArray(item?.childItems) ? item.childItems : [])
    .reduce((sum, childItem) => sum + Math.max(1, Number(childItem?.quantity) || 1), 0);
  return ownQuantity + childQuantity;
}

function getPrintItemPartCount(item) {
  return 1 + (Array.isArray(item?.childItems) ? item.childItems.length : 0);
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
      sku: parentSku,
      title: String(item.title || parentSku).trim(),
      typeRaw: String(item.typeRaw || 'UNKNOWN').trim().toUpperCase(),
      quantity: Math.max(1, Number(item.quantity) || 1),
      location: getPrintPartLocation(parentSku, item.location),
      customFileUrl: '',
    });
  }

  childItems.forEach((childItem, index) => {
    const childSku = String(childItem?.sku || '').trim();
    if (!childSku) return;
    parts.push({
      key: `${item.id}:child:${index}`,
      role: 'Sub SKU',
      sku: childSku,
      title: String(childItem.title || childSku).trim(),
      typeRaw: String(childItem.typeRaw || 'UNKNOWN').trim().toUpperCase(),
      quantity: Math.max(1, Number(childItem.quantity) || 1),
      location: getPrintPartLocation(childSku, childItem.location),
      customFileUrl: '',
    });
  });

  return parts;
}

function renderPutAwayPart(part, index) {
  const locationLabel = part.location || 'No location';
  const skuLabel = part.sku || part.title;
  const preview = part.sku
    ? `
        <div class="print-stl-preview" data-stl-preview-sku="${escapeHtmlAttribute(part.sku)}">
          <canvas class="print-stl-preview__canvas" aria-label="STL preview for ${escapeHtmlAttribute(part.sku)}"></canvas>
          <p class="print-stl-preview__status">Loading STL preview...</p>
        </div>
      `
    : `
        <div class="print-stl-preview print-stl-preview--empty">
          <p class="print-stl-preview__status">No STL preview for custom files.</p>
        </div>
      `;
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

function destroyActiveStlPreviewRenderers() {
  stlPreviewRenderSession += 1;
  activeStlPreviewRenderers.forEach((renderer) => {
    if (renderer && typeof renderer.destroy === 'function') {
      renderer.destroy();
    }
  });
  activeStlPreviewRenderers = [];
}

function isZipLikeBuffer(buffer) {
  if (!buffer || buffer.byteLength < 4) return false;
  const view = new Uint8Array(buffer, 0, 4);
  return view[0] === 0x50 && view[1] === 0x4b;
}

function trimStlPreviewModelCache() {
  while (stlPreviewModelCache.size > STL_PREVIEW_CACHE_LIMIT) {
    const oldestKey = stlPreviewModelCache.keys().next().value;
    if (!oldestKey) break;
    Promise.resolve(stlPreviewModelCache.get(oldestKey))
      .then((geometry) => {
        if (geometry && typeof geometry.dispose === 'function') {
          geometry.dispose();
        }
      })
      .catch(() => {});
    stlPreviewModelCache.delete(oldestKey);
  }
}

async function loadStlPreviewLibrary() {
  if (!stlPreviewLibraryPromise) {
    stlPreviewLibraryPromise = Promise.all([
      import('three'),
      import('three/addons/loaders/STLLoader.js'),
      import('three/addons/controls/OrbitControls.js'),
    ]).then(([THREE, loaderModule, controlsModule]) => ({
      THREE,
      STLLoader: loaderModule.STLLoader,
      OrbitControls: controlsModule.OrbitControls,
    })).catch((err) => {
      stlPreviewLibraryPromise = null;
      throw new Error(`STL viewer failed to load: ${err.message || err}`);
    });
  }

  return stlPreviewLibraryPromise;
}

async function loadStlPreviewModel(sku) {
  const normalizedSku = String(sku || '').trim().toUpperCase();
  if (!normalizedSku) {
    throw new Error('Missing SKU');
  }

  if (!stlPreviewModelCache.has(normalizedSku)) {
    let formBaseMesh = false;
    const modelPromise = fetch(`/api/print-queue/stl/${encodeURIComponent(normalizedSku)}/download?preview=1`, {
      headers: { Accept: 'application/octet-stream' },
    })
      .then(async (response) => {
        if (!response.ok) {
          let message = `No STL preview found for ${normalizedSku}`;
          try {
            const errorData = await response.clone().json();
            if (errorData?.error) message = errorData.error;
          } catch (err) {
            message = response.statusText || message;
          }
          throw new Error(message);
        }
        formBaseMesh = response.headers.get('X-Print-Preview') === 'base-mesh';
        return response.arrayBuffer();
      })
      .then(async (buffer) => {
        if (isZipLikeBuffer(buffer)) {
          throw new Error('Preview unavailable for 3MF files.');
        }
        const { STLLoader } = await loadStlPreviewLibrary();
        const geometry = new STLLoader().parse(buffer);
        geometry.userData.formBaseMesh = formBaseMesh;
        geometry.computeVertexNormals();
        geometry.computeBoundingBox();
        geometry.computeBoundingSphere();
        return geometry;
      })
      .catch((err) => {
        stlPreviewModelCache.delete(normalizedSku);
        throw err;
      });
    stlPreviewModelCache.set(normalizedSku, modelPromise);
    trimStlPreviewModelCache();
  }

  return stlPreviewModelCache.get(normalizedSku);
}

async function createStlPreviewRenderer(canvas, sourceGeometry) {
  const { THREE, OrbitControls } = await loadStlPreviewLibrary();
  const renderer = createSafeWebGlRenderer(THREE, canvas, {
    antialias: true,
    alpha: false,
    powerPreference: 'high-performance',
  });
  renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
  renderer.setClearColor(0x09111a, 1);

  const scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera(35, 1, 0.1, 10000);
  const controls = new OrbitControls(camera, renderer.domElement);
  controls.enableDamping = true;
  controls.dampingFactor = 0.08;

  const geometry = sourceGeometry.clone();
  geometry.center();
  geometry.computeVertexNormals();
  geometry.computeBoundingSphere();

  const material = new THREE.MeshStandardMaterial({
    color: 0xd9e6ef,
    roughness: 0.52,
    metalness: 0.04,
    flatShading: false,
    side: THREE.DoubleSide,
    transparent: false,
    opacity: 1,
  });
  const mesh = new THREE.Mesh(geometry, material);
  scene.add(mesh);

  scene.add(new THREE.HemisphereLight(0xffffff, 0x263140, 1.85));
  const keyLight = new THREE.DirectionalLight(0xffffff, 2.35);
  keyLight.position.set(3.5, 4.5, 6);
  scene.add(keyLight);
  const fillLight = new THREE.DirectionalLight(0x9fd1ff, 0.92);
  fillLight.position.set(-4, -2, 3);
  scene.add(fillLight);

  const radius = Math.max(geometry.boundingSphere?.radius || 1, 1);
  camera.position.set(radius * 1.2, radius * 0.88, radius * 2.25);
  camera.near = Math.max(radius / 100, 0.01);
  camera.far = radius * 18;
  camera.updateProjectionMatrix();
  controls.target.set(0, 0, 0);
  controls.update();

  const resize = () => {
    const rect = canvas.getBoundingClientRect();
    const width = Math.max(1, Math.floor(rect.width));
    const height = Math.max(1, Math.floor(rect.height));
    renderer.setSize(width, height, false);
    camera.aspect = width / height;
    camera.updateProjectionMatrix();
  };
  const resizeObserver = new ResizeObserver(resize);
  resizeObserver.observe(canvas);
  resize();

  let animationFrameId = 0;
  const renderFrame = () => {
    animationFrameId = window.requestAnimationFrame(renderFrame);
    controls.update();
    renderer.render(scene, camera);
  };
  renderFrame();

  return {
    destroy() {
      window.cancelAnimationFrame(animationFrameId);
      resizeObserver.disconnect();
      controls.dispose();
      geometry.dispose();
      material.dispose();
      renderer.dispose();
      renderer.forceContextLoss();
    },
  };
}

async function initStlPreviewElement(previewEl, sessionId) {
  const sku = String(previewEl?.dataset?.stlPreviewSku || '').trim().toUpperCase();
  const canvas = previewEl?.querySelector('canvas');
  const statusEl = previewEl?.querySelector('.print-stl-preview__status');
  if (!sku || !canvas) return;

  try {
    const model = await loadStlPreviewModel(sku);
    if (!previewEl.isConnected || sessionId !== stlPreviewRenderSession) return;
    canvas.hidden = false;
    const renderer = await createStlPreviewRenderer(canvas, model);
    if (sessionId !== stlPreviewRenderSession) {
      if (renderer && typeof renderer.destroy === 'function') renderer.destroy();
      return;
    }
    if (renderer) activeStlPreviewRenderers.push(renderer);
    if (statusEl) {
      statusEl.textContent = model.userData.formBaseMesh
        ? 'FORM base-mesh preview. Download the FORM file to inspect textures. Drag to rotate, scroll to zoom.'
        : 'Solid model preview. Drag to rotate, scroll to zoom.';
    }
  } catch (err) {
    if (statusEl) {
      statusEl.textContent = err.message || 'Preview unavailable.';
      statusEl.dataset.type = 'error';
    }
    canvas.hidden = true;
  }
}

function initPutAwayStlPreviews() {
  destroyActiveStlPreviewRenderers();
  const sessionId = stlPreviewRenderSession;
  document.querySelectorAll('[data-stl-preview-sku]').forEach((previewEl) => {
    initStlPreviewElement(previewEl, sessionId);
  });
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
  initPutAwayStlPreviews();
}

function closePutAwayReview() {
  const modal = document.getElementById('printPutAwayModal');
  if (modal) {
    modal.classList.remove('is-open');
    modal.setAttribute('aria-hidden', 'true');
  }
  activePutAwayItemId = '';
  activePutAwayParts = [];
  destroyActiveStlPreviewRenderers();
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

function renderQueueCard(item) {
  const isCustom = item.sourceType === 'custom';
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
  const rootSku = String(item.rootSku || '').trim();
  const sku = String(item.sku || '').trim();
  const childItems = Array.isArray(item.childItems) ? item.childItems : [];
  const locationLabel = String(item.location || getCatalogLocationForSku(item.sku)).trim();
  const quantityBadgeLabel = isComplete
    ? (locationLabel || 'No location')
    : `x${item.quantity}`;
  const quantityBadgeClass = isComplete
    ? 'print-queue-card__qty print-queue-card__qty--location'
    : 'print-queue-card__qty';
  const quantityControl = isComplete || item.savedBuild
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
  const deleteButton = item.savedBuild ? '' : `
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
  const deleteConfirm = isDeletePending && !item.savedBuild
    ? `
        <div class="print-queue-card__remove-confirm">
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
              const childRightLabel = isComplete
                ? (childLocation || '-')
                : `x${childItem.quantity}`;
              const childRightClass = isComplete
                ? 'print-queue-card__child-location'
                : 'print-queue-card__child-qty';
              return `
                <div class="print-queue-card__child${childItem.isRework ? ' print-queue-card__child--rework' : ''}">
                  <span class="print-queue-card__child-sku">${escapeHtml(childItem.sku)}</span>
                  <span class="print-queue-card__child-type">${escapeHtml(childItem.typeRaw || 'UNKNOWN')}</span>
                  ${childItem.isRework ? '<span class="print-queue-rework-badge">REWORK</span>' : ''}
                  <span class="${childRightClass}" title="${escapeHtmlAttribute(childRightLabel)}">${escapeHtml(childRightLabel)}</span>
                  ${isNeedsPrinted ? renderStlDownloadLink(childItem.sku) : ''}
                </div>
              `;
            }).join('')}
          </div>
        </div>
      `
    : '';

  return `
    <article
      class="print-queue-card${hasAwaitingPartsOrders ? ' print-queue-card--awaiting-parts' : ''}${item.isRework ? ' print-queue-card--rework' : ''}${highlightedUploadItemIds.has(String(item.id)) ? ' is-new-upload' : ''}"
      draggable="${item.savedBuild ? 'false' : 'true'}"
      data-print-item-id="${escapeHtmlAttribute(item.id)}"
      data-print-item-stage="${escapeHtmlAttribute(item.stageKey)}"
      ${awaitingPartsTitle ? `title="${escapeHtmlAttribute(`Orders waiting on these parts: ${awaitingPartsTitle}`)}"` : ''}
    >
      <div class="print-queue-card__head">
        <div>
          <h3>${escapeHtml(getItemLabel(item))}</h3>
          ${isCustom && item.customFileName ? `<p>${escapeHtml(item.customFileName)}</p>` : ''}
        </div>
        <div class="print-queue-card__head-actions">
          ${quantityControl}
          ${deleteButton}
        </div>
      </div>
      <div class="print-queue-card__meta">
        ${manualCad ? '<span title="Download and prepare this CAD file in your slicer. Upload a prepared FORM file to use automatic PreForm builds.">STEP/STP · Manual preparation</span>' : ''}
        ${item.isRework ? '<span class="print-queue-rework-badge">REWORK · Excluded from PreForm</span>' : ''}
        <span>${escapeHtml(typeLabel)}</span>
        ${item.rsq ? `<span>RSQ ${escapeHtml(item.rsq)}</span>` : ''}
        ${childItems.length > 0 ? `<span>${escapeHtml(childItems.length + 1)} parts</span>` : ''}
        ${awaitingPartsMeta}
        ${rootMeta}
        ${parentMeta}
      </div>
      ${childRows}
      ${item.savedBuild ? `<p class="print-build-reservation"><a href="/print_build.html?project=${encodeURIComponent(item.savedBuild.projectId)}">Saved in a build — review or top up</a></p>` : ''}
      ${item.notes ? `<p class="print-queue-card__notes">${escapeHtml(item.notes)}</p>` : ''}
      ${deleteConfirm}
      <div class="print-queue-card__foot">
        <span>${escapeHtml(formatTimestamp(item.updatedAt || item.createdAt))}</span>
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

  const grouped = new Map(printQueueStages.map((stage) => [stage.key, []]));
  printQueueItems.forEach((item) => {
    const stageKey = grouped.has(item.stageKey) ? item.stageKey : 'needs_printed';
    grouped.get(stageKey).push(item);
  });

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

  try {
    const queueResponse = await fetch(withQueueParam('/api/print-queue'), {
      headers: { Accept: 'application/json' },
    });
    const queueData = await readJsonResponse(queueResponse, 'Failed to load print queue');
    printQueueStages = Array.isArray(queueData.stages) && queueData.stages.length
      ? queueData.stages
      : printQueueStages;
    printQueueItems = Array.isArray(queueData.items) ? queueData.items : [];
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
        ? 'Orientations saved. Choose Prepare SLS Builds to check the queue and pack your builds.'
        : `Loaded ${printQueueItems.length} ${PRINT_QUEUE_CONFIG.label} jobs.`, 'success');
    }
  } catch (err) {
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

function formatPreformMissingFile(file) {
  const sku = String(file?.sku || '').trim();
  const title = String(file?.title || '').trim();
  const label = sku || title || 'Unnamed part';
  const quantity = Math.max(1, Number(file?.quantity) || 1);
  const fileLabel = `${label}.form/.stl/.3mf`;

  return quantity > 1 ? `${fileLabel} (x${quantity})` : fileLabel;
}

function formatPreformCustomIssue(item) {
  const title = String(item?.title || '').trim() || 'Unnamed custom job';
  const quantity = Math.max(1, Number(item?.quantity) || 1);
  return quantity > 1 ? `${title} (x${quantity})` : title;
}

function formatPreformIssueInstructions(missingFiles, skippedCustomItems) {
  const messages = [];
  const missingList = missingFiles.map(formatPreformMissingFile).filter(Boolean);
  const customList = skippedCustomItems.map(formatPreformCustomIssue).filter(Boolean);

  if (missingList.length > 0) {
    messages.push(`Missing or misnamed model files: ${missingList.join(', ')}. Upload these as FORM/STL/3MF files, or correct the filenames in Google Drive.`);
  }
  if (customList.length > 0) {
    messages.push(`Custom jobs missing a Drive file link: ${customList.join(', ')}.`);
  }

  return messages;
}

function renderUrgentOrientations(requirements) {
  urgentOrientationRequirements = (Array.isArray(requirements) ? requirements : [])
    .filter((item) => item?.sku);
  urgentOrientationListLoaded = true;
  const panel = document.getElementById('printQueueUrgentOrientations');
  const summary = document.getElementById('printQueueUrgentSummary');
  const list = document.getElementById('printQueueUrgentList');
  if (panel) panel.hidden = urgentOrientationRequirements.length === 0;
  if (summary) summary.textContent = `${urgentOrientationRequirements.length} ${urgentOrientationRequirements.length === 1 ? 'file needs' : 'files need'} attention before build preparation. Flags clear when oriented or no longer needed by queued work or saved builds.`;
  if (list) list.innerHTML = urgentOrientationRequirements.map((item) => `
    <li><a href="/print_config.html?walkthrough=urgent&amp;orient=${encodeURIComponent(item.sku)}">${escapeHtml(formatOrientationRequirement(item))}</a></li>
  `).join('');
}

async function fetchUrgentOrientations() {
  try {
    const response = await fetch('/api/print-queue/orientation-requests', { headers: { Accept: 'application/json' } });
    const data = await readJsonResponse(response, 'Could not load urgent orientations');
    renderUrgentOrientations(data.requirements);
  } catch (err) {
    urgentOrientationListLoaded = false;
    const summary = document.getElementById('printQueueUrgentSummary');
    if (summary) summary.textContent = 'Could not refresh the urgent list. Refresh the queue to try again.';
  }
}

async function clearUnusedOrientations() {
  const button = document.getElementById('printQueueClearUnusedOrientations');
  if (button?.disabled) return;
  if (button) button.disabled = true;
  try {
    const data = await readJsonResponse(await fetch('/api/print-queue/orientation-requests/clear-unused', {
      method: 'POST', headers: { Accept: 'application/json' },
    }), 'Could not clear unused orientation flags');
    renderUrgentOrientations(data.requirements);
    setStatus(data.removedCount
      ? `Cleared ${data.removedCount} unused orientation ${data.removedCount === 1 ? 'flag' : 'flags'}.`
      : 'No unused flags found. Remaining files are needed by queued work or pending build parts.', 'success');
  } catch (err) { setStatus(err.message, 'error'); }
  finally { if (button) button.disabled = false; }
}

function formatOrientationRequirement(requirement) {
  const sku = String(requirement?.sku || '').trim();
  const status = String(requirement?.status || '').trim();
  const fileName = String(requirement?.driveFile?.name || '').trim();
  const reason = status === 'stale'
    ? 'Drive file changed'
    : 'not oriented';
  const label = sku.startsWith('DRIVEFILE:') ? (fileName || requirement.title || 'Custom file') : sku;
  return [label, fileName && label !== fileName ? `(${fileName})` : '', reason].filter(Boolean).join(' ');
}

function formatOrientationRequiredSummary(requirements) {
  const items = Array.isArray(requirements) ? requirements : [];
  const labels = items.map(formatOrientationRequirement).filter(Boolean);
  const labelSummary = labels.join(', ');

  return [
    'Build blocked: STL/3MF parts, including sub SKUs and custom files, need a saved orientation matching the current file. FORM files use their embedded orientation automatically.',
    labelSummary ? `Orient these files: ${labelSummary}.` : '',
    'These files are flagged as urgent. Open the walkthrough to orient and save them one by one.',
  ].filter(Boolean).join(' ');
}

function getOrientationRequiredActions(requirements) {
  const items = Array.isArray(requirements) ? requirements : [];
  const actions = [];

  if (items.length) {
    actions.push({
      href: '/print_config.html?walkthrough=urgent',
      label: `Orient all ${items.length} flagged ${items.length === 1 ? 'file' : 'files'}`,
    });
  }
  actions.push({
    href: '/print_config.html',
    label: 'Open Orientation Library',
  });

  return actions;
}

function getPreformBuildDownloadActions(data) {
  const downloads = data?.downloads && typeof data.downloads === 'object' ? data.downloads : {};
  const actions = [];
  const buildCount = Array.isArray(data?.preform?.builds) ? data.preform.builds.length : 0;
  if (downloads.reviewForm) actions.push({ href: downloads.reviewForm, label: 'Download for review (.form)' });
  if (downloads.review) actions.push({ href: downloads.review, label: 'Review / top up saved builds' });

  if (downloads.form) {
    actions.push({
      href: downloads.form,
      label: data?.partialBuild ? 'Download Partial PreForm Project' : 'Download PreForm Project',
    });
  } else if (downloads.zip) {
    actions.push({
      href: downloads.zip,
      label: data?.partialBuild
        ? 'Download Partial Build Zip'
        : (buildCount > 1 ? 'Download Builds Zip' : 'Download Build Zip'),
    });
  }

  if (downloads.manifest) {
    actions.push({
      href: downloads.manifest,
      label: 'Download Manifest',
    });
  }

  return actions;
}

function formatPreformDensity(value) {
  const density = Number(value);
  return Number.isFinite(density) && density > 0 ? `${Math.round(density * 100)}%` : '-';
}

function formatPreformBuildDensitySummary(preform) {
  const builds = Array.isArray(preform?.builds) ? preform.builds : [];
  if (builds.length <= 1) return '';

  const densityLabels = builds.map((build, index) => {
    const layerCount = Number(build.layerCount || 0);
    const layerLabel = layerCount > 0 ? `, ${layerCount} layers` : '';
    return `Build ${index + 1}: ${formatPreformDensity(build.buildDensity)}${layerLabel}`;
  });
  return `Densities: ${densityLabels.join(', ')}.`;
}

function formatPreformBuildSummary(data) {
  const manifest = data?.manifest || {};
  const preform = data?.preform || null;
  const missingFiles = Array.isArray(manifest.missingFiles) ? manifest.missingFiles : [];
  const skippedCustomItems = Array.isArray(manifest.skippedCustomItems) ? manifest.skippedCustomItems : [];
  const movedCount = Array.isArray(data?.movedItemIds) ? data.movedItemIds.length : 0;
  const issueCount = missingFiles.length + skippedCustomItems.length;
  const resolvedPartCount = Number(manifest.resolvedPartCount || 0);
  const modelInstanceCount = Number(manifest.modelInstanceCount || 0);
  const issueInstructions = formatPreformIssueInstructions(missingFiles, skippedCustomItems);
  if (data.project) {
    const review = getProjectReviewStatus(data.project);
    return [data.resumedPreparation ? 'Recovered the previous preparation. New queue changes remain available for the next build.' : '',
      review.level !== 'ok' ? `REVIEW ONLY — ${review.message}` : '',
      `Saved ${data.project.builds.length} SLS ${data.project.builds.length === 1 ? 'build' : 'builds'} for review.`,
      'All parts are packed together, with saved X/Y tilt preserved and Z rotation free.',
      'Open builds are kept for later or topped up with queued work and selected overstock.',
      'Release needs 90% build height and at least 20% packing density; 30% is ideal.',
      ...issueInstructions, 'Queue cards stay reserved until their parts are released.'].filter(Boolean).join(' ');
  }
  const buildCount = Array.isArray(preform?.builds) ? preform.builds.length : 0;
  const buildLabel = buildCount > 1 ? `${buildCount} PreForm builds` : 'PreForm build';
  const densitySummary = formatPreformBuildDensitySummary(preform);
  const projectSummary = manifest.preformFormFilePath
    ? `All ${buildCount} ${buildCount === 1 ? 'build is' : 'builds are'} included in one .form project.`
    : '';

  if (preform?.formFilePath) {
    if (issueCount > 0) {
      return [
        `Created partial ${buildLabel} with ${modelInstanceCount} model ${modelInstanceCount === 1 ? 'instance' : 'instances'}, but it is missing parts.`,
        projectSummary,
        densitySummary,
        'Do not treat this as a complete build until the missing files are fixed.',
        ...issueInstructions,
        'Cards were left in Needs Printed.',
      ].filter(Boolean).join(' ');
    }

    return [
      `Created ${buildLabel} with ${modelInstanceCount} model ${modelInstanceCount === 1 ? 'instance' : 'instances'}.`,
      projectSummary,
      'Spacing: 4 mm between parts and 5 mm from the walls.',
      densitySummary,
      movedCount > 0 ? `Moved ${movedCount} queue ${movedCount === 1 ? 'card' : 'cards'} to In Build.` : '',
    ].filter(Boolean).join(' ');
  }

  if (issueCount > 0) {
    const missingLabel = missingFiles.length > 0
      ? `Missing ${missingFiles.length} model ${missingFiles.length === 1 ? 'file' : 'files'}`
      : '';
    const customLabel = skippedCustomItems.length > 0
      ? `${skippedCustomItems.length} custom ${skippedCustomItems.length === 1 ? 'job needs' : 'jobs need'} a Drive file link`
      : '';
    return [
      `Prepared a manifest with ${resolvedPartCount} resolved ${resolvedPartCount === 1 ? 'part' : 'parts'}.`,
      [missingLabel, customLabel].filter(Boolean).join('; '),
      ...issueInstructions,
      `Manifest: ${data.manifestPath || manifest.buildDir || '-'}.`,
    ].filter(Boolean).join(' ');
  }

  return [
    `Prepared a build manifest with ${modelInstanceCount} model ${modelInstanceCount === 1 ? 'instance' : 'instances'}.`,
    data.manifestPath ? `Manifest: ${data.manifestPath}.` : '',
    'PreFormServer is not configured, so no .form file was created.',
  ].filter(Boolean).join(' ');
}

function preformTaskFailure(task) {
  const data = task.error || {};
  const error = new Error(data.message || data.error || 'The build task was interrupted. Check saved builds, then retry.');
  error.data = data;
  return error;
}

async function showRedundantQueueTask(task) {
  const project = task?.result?.project || task?.error?.project;
  if (!project?.returnedToQueueAt && !project?.isRedundant) return false;
  removeReturnedProjectDownloadActions(project.id);
  setLoading(false);
  await fetchPrintQueue({ silent: true, includeCatalog: false });
  setStatus('Redundant build — these parts were returned to Needs Printed. Prepare a new build from the queue.', 'warning');
  return true;
}

function initializeQueuePreformTasks() {
  if (!PRINT_QUEUE_CONFIG.supportsPreformBuild || !window.createPreformTaskMonitor) return;
  preformTaskMonitor = window.createPreformTaskMonitor({ prefix: 'printQueueBuild',
    onUnsupported() { preformTaskMonitor = null; preformTaskBusy = false; setLoading(printQueueRequestLoading); },
    onState(task, state) {
      preformTaskBusy = state.active || state.discovering;
      if (state.active) { activePreformRepackId = task.projectId || ''; activePreformOperation = task.operation; }
      setLoading(printQueueRequestLoading);
    },
    onFinished(task) {
      return task.operation === 'prepare' ? preparePreformBuild({ task })
        : repackSavedPreformProject(task.projectId, null, task.operation, task);
    },
  });
  preformTaskMonitor.discover();
}

async function preparePreformBuild(options = {}) {
  const task = options?.task;
  if (!task && printQueueLoading) return;
  if (!PRINT_QUEUE_CONFIG.supportsPreformBuild) {
    setStatus('PreForm build preparation is only available for the SLS / Adapter print queue.', 'error');
    return;
  }

  setLoading(true);
  setStatus('Checking saved orientations, then packing all parts together with Z rotation free, 4 mm between parts and 5 mm from the walls. Overflow parts will go into further builds. This can take several minutes...', 'info');

  try {
    if (task && await showRedundantQueueTask(task)) return;
    if (task && task.status !== 'succeeded') throw preformTaskFailure(task);
    const response = task ? null : await fetch(withQueueParam('/api/print-queue/preform-build'), {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      body: JSON.stringify({ moveToInBuild: true, queueKey: PRINT_QUEUE_KEY, ...(preformTaskMonitor ? { async: true } : {}) }),
    });
    const data = task ? task.result : await readJsonResponse(response, 'Failed to prepare SLS build');
    if (data.task && preformTaskMonitor) { setLoading(false); await preformTaskMonitor.watch(data.task); return; }
    if (data.project?.returnedToQueueAt || data.project?.isRedundant) {
      removeReturnedProjectDownloadActions(data.project.id);
      setLoading(false);
      await fetchPrintQueue({ silent: true, includeCatalog: false });
      setStatus('Redundant build — these parts were returned to Needs Printed. Prepare a new build from the queue.', 'warning');
      return;
    }

    setLoading(false);
    await fetchPrintQueue({ silent: true, includeCatalog: false });
    const issueCount = Number(data?.manifest?.missingFiles?.length || 0)
      + Number(data?.manifest?.skippedCustomItems?.length || 0);
    const downloadActions = getPreformBuildDownloadActions(data);
    if (downloadActions.length > 0) {
      saveLatestPreformBuildDownloadActions(downloadActions);
    }
    setStatus(
      formatPreformBuildSummary(data),
      data.project ? (getProjectReviewStatus(data.project).level === 'ok' ? 'success' : getProjectReviewStatus(data.project).level)
        : issueCount > 0 ? 'error' : 'success',
      downloadActions
    );
  } catch (err) {
    if (err.data?.task && preformTaskMonitor) {
      setLoading(false);
      await preformTaskMonitor.watch(err.data.task);
      setStatus('A build task is already running. Its progress is shown below; refreshing will reconnect to it.', 'info');
      return;
    }
    if (err?.data?.code === 'PRINT_ORIENTATION_REQUIRED') {
      const requirements = Array.isArray(err.data.orientationRequired)
        ? err.data.orientationRequired
        : [];
      renderUrgentOrientations(requirements);
      setStatus(
        formatOrientationRequiredSummary(requirements),
        'error',
        getOrientationRequiredActions(requirements)
      );
      setLoading(false);
      return;
    }

    setStatus(err?.data?.mayStillBeRunning
      ? `${err.message} The worker may still be packing. Try again to resume the same preparation.`
      : `Error: ${err.message}`, 'error');
    setLoading(false);
    if (!task && preformTaskMonitor && !err.data) preformTaskMonitor.discover();
  }
}

async function repackSavedPreformProject(projectId, revision, operation = 'repack', task = null) {
  if ((!task && printQueueLoading) || !PRINT_QUEUE_CONFIG.supportsPreformBuild) return;
  activePreformRepackId = projectId;
  activePreformOperation = operation;
  setLoading(true);
  setStatus(operation === 'rebuild'
    ? 'Regenerating builds to include recovered missing models. Released builds stay unchanged. This can take several minutes…'
    : 'Repacking every build in this project, including released builds. All parts are packed together with Z rotation free, 4 mm between parts and 5 mm from the walls. Parts, quantities, overstock and queue stages are kept. This can take several minutes…', 'info');
  try {
    if (task && await showRedundantQueueTask(task)) return;
    if (task && task.status !== 'succeeded') throw preformTaskFailure(task);
    const response = task ? null : await fetch(`/api/preform-projects/${encodeURIComponent(projectId)}/actions`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ operation, revision: Number(revision), ...(preformTaskMonitor ? { async: true } : {}) }),
    });
    const data = task ? task.result : await readJsonResponse(response, 'Could not repack the saved builds');
    if (data.task && preformTaskMonitor) { await preformTaskMonitor.watch(data.task); return; }
    if (data.project?.returnedToQueueAt || data.project?.isRedundant) {
      removeReturnedProjectDownloadActions(data.project.id);
      setLoading(false);
      await fetchPrintQueue({ silent: true, includeCatalog: false });
      setStatus('Redundant build — these parts were returned to Needs Printed. Prepare a new build from the queue.', 'warning');
      return;
    }
    savedPreformProjects = [data.project, ...savedPreformProjects.filter(project => project.id !== data.project.id)];
    const actions = getPreformBuildDownloadActions({ downloads: {
      reviewForm: data.project.reviewDownloadUrl, review: data.project.reviewUrl,
      manifest: `/api/preform-projects/${encodeURIComponent(projectId)}/manifest`,
    } });
    saveLatestPreformBuildDownloadActions(actions);
    activePreformRepackId = '';
    setLoading(false);
    await fetchPrintQueue({ silent: true, includeCatalog: false });
    const review = getProjectReviewStatus(data.project);
    setStatus(review.level !== 'ok' ? `REVIEW ONLY — ${review.message} The saved file remains available for inspection.`
      : operation === 'rebuild'
        ? 'Builds regenerated with the recovered models. Download the updated .form file. Released builds were kept.'
        : operation === 'repack' ? `Repacked all ${data.repackedBuildCount} saved ${data.repackedBuildCount === 1 ? 'build' : 'builds'}. Download the updated .form file for review. Queue stages are unchanged.`
          : 'Build update completed. Review the saved project before printing.',
    review.level === 'ok' ? 'success' : review.level, actions);
  } catch (err) {
    if (err.data?.task && preformTaskMonitor) {
      await preformTaskMonitor.watch(err.data.task);
      setStatus('A build task is already running. Its progress is shown below; refreshing will reconnect to it.', 'info');
      return;
    }
    const previous = savedPreformProjects.find(project => project.id === projectId);
    const failedProject = err.data?.project || ((task || !preformTaskMonitor) && previous && { ...previous,
      reviewStatus: { level: 'error', reviewOnly: true, message: `${operation === 'rebuild' ? 'Regeneration' : 'Repacking'} failed: ${err.message}` },
    });
    if (failedProject) savedPreformProjects = [failedProject, ...savedPreformProjects.filter(project => project.id !== projectId)];
    renderSavedPreformProjects();
    if (err.data?.code === 'PRINT_ORIENTATION_REQUIRED') {
      await fetchUrgentOrientations();
      setStatus('Build update blocked: save the recovered models’ orientations, then regenerate builds. The saved download is incomplete and remains available for inspection only.', 'error', getOrientationRequiredActions(err.data.orientationRequired));
    } else setStatus(`${operation === 'rebuild' ? 'Regeneration' : 'Repacking'} failed: ${err.message}`, 'error');
    if (!task && preformTaskMonitor && !err.data) preformTaskMonitor.discover();
  } finally {
    if (!preformTaskBusy) { activePreformRepackId = ''; activePreformOperation = ''; }
    setLoading(false);
  }
}

async function returnSavedPreformProjectToQueue(projectId, revision) {
  if (printQueueLoading || !PRINT_QUEUE_CONFIG.supportsPreformBuild) return;
  const project = savedPreformProjects.find(project => project.id === projectId);
  if (!project || project.returnedToQueueAt || project.canReturnToQueue === false) return;
  if (!window.confirm('Return every part in this saved project to Needs Printed? This marks the old project and all its builds as redundant, including any released but unprinted builds. Quantities, sub-parts and instructions are kept.\n\nConfirm that none of these parts have been printed yet. You can then return other projects and prepare them all together.')) return;
  activePreformRepackId = projectId;
  activePreformOperation = 'return_to_queue';
  setLoading(true);
  setStatus('Returning this project’s parts to Needs Printed…', 'info');
  try {
    const response = await fetch(`/api/preform-projects/${encodeURIComponent(projectId)}/actions`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ operation: 'return_to_queue', revision: Number(revision) }),
    });
    const data = await readJsonResponse(response, 'Could not return the saved parts to the queue');
    savedPreformProjects = savedPreformProjects.filter(project => project.id !== projectId);
    removeReturnedProjectDownloadActions(projectId);
    renderSavedPreformProjects();
    setLoading(false);
    await fetchPrintQueue({ silent: true, includeCatalog: false });
    setStatus(`Returned ${data.returnedItemCount} ${data.returnedItemCount === 1 ? 'job' : 'jobs'} to Needs Printed. The old project and all its builds are now redundant. Quantities and instructions are unchanged. Return any other saved projects you want to combine, then choose Prepare SLS Builds to pack them together.`, 'success');
  } catch (err) {
    setStatus(`Could not return the parts: ${err.message}`, 'error');
  } finally {
    activePreformRepackId = '';
    activePreformOperation = '';
    setLoading(false);
  }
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
  const buildBtn = document.getElementById('printQueueBuildBtn');
  const catalogSearch = document.getElementById('printCatalogSearch');
  const catalogList = document.getElementById('printCatalogList');
  const board = document.getElementById('printQueueBoard');
  const putAwayModal = document.getElementById('printPutAwayModal');
  const putAwayCancelBtn = document.getElementById('printPutAwayCancelBtn');
  const putAwayConfirmBtn = document.getElementById('printPutAwayConfirmBtn');

  document.body?.classList.toggle('print-queue-page--fdm', PRINT_QUEUE_KEY === 'fdm');
  if (buildBtn && !PRINT_QUEUE_CONFIG.supportsPreformBuild) {
    buildBtn.hidden = true;
    buildBtn.disabled = true;
  }

  if (refreshBtn) {
    refreshBtn.addEventListener('click', () => {
      fetchPrintQueue({ includeCatalog: true });
    });
  }
  document.getElementById('printQueueClearUnusedOrientations')?.addEventListener('click', clearUnusedOrientations);

  if (buildBtn) {
    buildBtn.addEventListener('click', preparePreformBuild);
  }
  document.getElementById('printQueueSavedBuildList')?.addEventListener('click', (event) => {
    const returnButton = event.target instanceof Element ? event.target.closest('[data-preform-return-id]') : null;
    if (returnButton) { returnSavedPreformProjectToQueue(returnButton.dataset.preformReturnId, returnButton.dataset.preformReturnRevision); return; }
    const rebuild = event.target instanceof Element ? event.target.closest('[data-preform-rebuild-id]') : null;
    if (rebuild) { repackSavedPreformProject(rebuild.dataset.preformRebuildId, rebuild.dataset.preformRebuildRevision, 'rebuild'); return; }
    const button = event.target instanceof Element ? event.target.closest('[data-preform-repack-id]') : null;
    if (button) repackSavedPreformProject(button.dataset.preformRepackId, button.dataset.preformRepackRevision);
  });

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
    const response = await fetch('/api/preform-projects', { headers: { Accept: 'application/json' } });
    const data = await readJsonResponse(response, 'Could not load saved builds');
    const projects = (Array.isArray(data.projects) ? data.projects : []).filter(project => !project.returnedToQueueAt);
    savedPreformProjects = projects.map((project) => ({ ...project,
      recovery: savedPreformProjects.find((previous) => previous.id === project.id && previous.revision === project.revision)?.recovery,
    }));
    renderSavedPreformProjects();
    refreshSavedPreformRecovery();
  } catch (err) {
    savedPreformProjects = savedPreformProjects.map(project => ({ ...project,
      reviewStatusVerificationError: 'Could not check the saved build status. Download for inspection only and refresh before printing.',
    }));
    if (savedPreformProjects.length) renderSavedPreformProjects();
    else renderQueueStatusActions();
    const list = document.getElementById('printQueueSavedBuildList');
    if (list && !list.innerHTML) {
      const panel = document.getElementById('printQueueSavedBuilds');
      if (panel) panel.hidden = false;
      list.textContent = 'Saved builds could not be loaded. Refresh the queue to try again.';
    }
  }
}

function renderSavedPreformProjects() {
  const panel = document.getElementById('printQueueSavedBuilds');
  const list = document.getElementById('printQueueSavedBuildList');
  if (panel) panel.hidden = savedPreformProjects.length === 0;
  if (!list) return;
  list.innerHTML = savedPreformProjects.map((project) => {
    const builds = project.builds || [];
    const open = builds.filter((build) => build.state !== 'released').length;
    const recovery = project.recovery;
    const review = getProjectReviewStatus(project);
    const warning = review.level !== 'ok';
    const orientationEntries = (recovery?.entries || []).filter(entry => entry.status === 'orientation_required' && entry.orientationKey);
    const notice = recovery?.readyCount ? `${recovery.readyCount} previously missing ${recovery.readyCount === 1 ? 'model is' : 'models are'} ready — regenerate builds to include them.${recovery.orientationRequiredCount ? ` ${recovery.orientationRequiredCount} other models need orientation first.` : ''}`
      : recovery?.orientationRequiredCount ? 'Missing files are now available. Save their orientations, then regenerate builds.'
        : project.recoveryError || '';
    return `<article class="print-saved-build-row" data-recovery-ready="${Boolean(recovery?.readyCount)}" data-review-level="${escapeHtmlAttribute(review.level)}">
      <div><strong>${escapeHtml(formatTimestamp(project.createdAt))}</strong>
        <p>${builds.length} builds · ${open} held · ${builds.length - open} released${project.hasIssues ? ' · missing files need attention' : ''}</p>
        ${warning ? `<p class="print-project-review-warning" role="alert"><strong>⚠ REVIEW ONLY</strong> — ${escapeHtml(review.message)} Do not print this download until the issues are resolved and its layout checked.</p>` : ''}
        ${notice ? `<p class="print-build-recovery-notice" role="status">${escapeHtml(notice)}</p>` : ''}</div>
      <div class="print-build-release-actions">
        <a class="print-queue-status-action${warning ? ' print-queue-status-action--warning' : ''}" href="/api/preform-projects/${encodeURIComponent(project.id)}/review">${warning ? review.level === 'error' ? '⚠ Download failed build for review (.form)' : '⚠ Download incomplete / review only (.form)' : 'Download for review (.form)'}</a>
        <a class="print-queue-status-action" href="/print_build.html?project=${encodeURIComponent(project.id)}">${recovery?.orientationRequiredCount ? 'Review recovered models / orient' : open ? 'Review / top up' : 'View released builds'}</a>
        ${orientationEntries.map(entry => `<a class="print-queue-status-action" href="/print_config.html?orient=${encodeURIComponent(entry.orientationKey)}">Orient ${escapeHtml(entry.sku || entry.title || entry.orientationKey)}</a>`).join('')}
        ${recovery?.canRegenerate ? `<button type="button" class="print-queue-status-action" data-preform-rebuild-id="${escapeHtmlAttribute(project.id)}" data-preform-rebuild-revision="${project.revision}" ${printQueueLoading ? 'disabled' : ''}>${activePreformRepackId === project.id && activePreformOperation === 'rebuild' ? 'Regenerating…' : 'Regenerate builds'}</button>` : ''}
        ${builds.length ? `<button type="button" class="print-queue-status-action" data-preform-repack-id="${escapeHtmlAttribute(project.id)}" data-preform-repack-revision="${project.revision}" ${printQueueLoading ? 'disabled' : ''}>${activePreformRepackId === project.id && activePreformOperation === 'repack' ? 'Repacking…' : 'Repack all builds'}</button>` : ''}
        ${project.canReturnToQueue !== false && !project.returnedToQueueAt ? `<button type="button" class="print-queue-status-action" data-preform-return-id="${escapeHtmlAttribute(project.id)}" data-preform-return-revision="${project.revision}" ${printQueueLoading ? 'disabled' : ''}>${activePreformRepackId === project.id && activePreformOperation === 'return_to_queue' ? 'Returning parts…' : 'Return parts to queue'}</button>` : ''}
      </div>
    </article>`;
  }).join('');
  renderQueueStatusActions();
}

async function refreshSavedPreformRecovery() {
  const sequence = ++savedPreformRecoverySequence;
  await Promise.allSettled(savedPreformProjects.filter((project) => project.hasIssues).map(async (project) => {
    try {
      const data = await readJsonResponse(await fetch(`/api/preform-projects/${encodeURIComponent(project.id)}/recovery`, { headers: { Accept: 'application/json' } }), 'Could not check recovered models');
      if (sequence !== savedPreformRecoverySequence) return;
      project.recovery = data.revision === project.revision ? data.recovery : null;
      if (data.revision === project.revision && data.reviewStatus) project.reviewStatus = data.reviewStatus;
      project.recoveryError = data.revision === project.revision ? '' : 'Build changed — refresh the queue to check the latest version.';
    } catch (err) {
      if (sequence !== savedPreformRecoverySequence) return;
      project.recovery = null;
      project.recoveryError = 'Could not check model availability. Refresh to retry.';
    }
    renderSavedPreformProjects();
  }));
}
