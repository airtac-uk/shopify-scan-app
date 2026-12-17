const fdmPrinterUi = {
  printers: [], recipes: [], runs: [], unconfiguredItems: [], bridges: [],
  error: '', refreshBusy: false, recipeBusy: false, timer: null,
  busyPrinters: new Set(), receipts: new Map(), goodQuantities: new Map(),
  editingMappings: {}, routingRows: [], printerSaveBusy: false, bridgeSaveBusy: false, reconcileQuantities: new Map(),
  reviews: new Map(), reviewLoads: new Set(), reviewSaves: new Set(), reviewInspections: new Set(), recipeReviewPrinter: null,
  failureForms: new Map(), recipeIdentity: null, recipeMappingModel: null, setupSelectionLoaded: false,
  recipeSourceVersion: 0, recipeSourceLookup: null,
  printerPanels: new Map(), debug: false, debugLoaded: false, debugBound: false,
};
const fdmReceiptStorage = 'fdmPrinters.clearNext.v1';
const fdmDebugStorage = 'fdmPrinters.debug.v1';
const fdmKnownStates = new Set(['idle', 'printing', 'paused', 'finished', 'failed', 'offline']);
const fdmModels = new Set(['H2S', 'H2D', 'X1C']);
const fdmElement = id => document.getElementById(id);
const fdmEscape = value => String(value ?? '').replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[char]));
const fdmMode = () => document.body?.dataset.fdmPrintersMode || document.querySelector('[data-fdm-printers-mode]')?.dataset.fdmPrintersMode || 'summary';
const fdmUploadOnly = () => document.body?.dataset.fdmDispatchFlow === 'printer_screen';
const fdmAutomaticStart = () => document.body?.dataset.fdmDispatchFlow === 'automatic';
const fdmCompactFlow = () => fdmUploadOnly() || fdmAutomaticStart();
const fdmCycleKey = printer => JSON.stringify([String(printer.id), String(printer.cycleId || '')]);
const fdmUploadedStartKey = (printer, runId = printer.activeRun?.id) => JSON.stringify([String(printer.id), String(printer.cycleId || ''), 'start_uploaded', String(runId || '')]);
const fdmFailureKey = (printer, runId = printer.activeRun?.id) => JSON.stringify([String(printer.id), String(printer.cycleId || ''), 'failure', String(runId || '')]);

function fdmSetMessage(id, message, type = 'info') {
  const element = fdmElement(id);
  if (element) { element.textContent = message; element.dataset.type = type; }
}

function fdmReadDebugMode() {
  if (fdmPrinterUi.debugLoaded) return;
  fdmPrinterUi.debugLoaded = true;
  try { fdmPrinterUi.debug = window.localStorage.getItem(fdmDebugStorage) === 'true'; }
  catch (_) { /* The display preference can remain in memory. */ }
}

function fdmDebugMarkup(content, tag = 'div') {
  fdmReadDebugMode();
  return content ? `<${tag} class="fdm-debug-details" data-fdm-debug-only${fdmPrinterUi.debug ? '' : ' hidden'}>${content}</${tag}>` : '';
}

function fdmDebugAttributes() {
  fdmReadDebugMode(); return `data-fdm-debug-only${fdmPrinterUi.debug ? '' : ' hidden'}`;
}

function fdmUpdateDebugView() {
  fdmReadDebugMode();
  const button = fdmElement('fdmPrintersDebug');
  button?.setAttribute('aria-pressed', String(fdmPrinterUi.debug));
  for (const element of document.querySelectorAll('[data-fdm-debug-only]')) element.hidden = !fdmPrinterUi.debug;
  // Open diagnostics in place: polling and the switch must not replace an
  // operator's typed recovery count or current AMS/variant selection.
  for (const panel of document.querySelectorAll('[data-fdm-printer-panel]')) {
    panel.open = fdmPrinterUi.debug || fdmPrinterUi.printerPanels.get(String(panel.dataset.fdmPrinterPanel)) === true;
  }
}

function fdmToggleDebugMode() {
  fdmReadDebugMode(); fdmPrinterUi.debug = !fdmPrinterUi.debug;
  try { window.localStorage.setItem(fdmDebugStorage, String(fdmPrinterUi.debug)); }
  catch (_) { /* Changing presentation does not depend on browser storage. */ }
  fdmUpdateDebugView();
}

function fdmInitializeDebugMode() {
  fdmReadDebugMode();
  const button = fdmElement('fdmPrintersDebug');
  if (button && !fdmPrinterUi.debugBound) {
    button.addEventListener('click', fdmToggleDebugMode); fdmPrinterUi.debugBound = true;
  }
  fdmUpdateDebugView();
}

function fdmReadReceipts() {
  try {
    const raw = window.localStorage.getItem(fdmReceiptStorage);
    const entries = raw && raw.length < 100000 ? JSON.parse(raw) : [];
    for (const receipt of Array.isArray(entries) ? entries.slice(-64) : []) {
      if (typeof receipt?.printerId !== 'string' || typeof receipt.cycleId !== 'string'
        || !receipt.printerId || receipt.printerId.length > 200 || !receipt.cycleId || receipt.cycleId.length > 300
        || !/^[a-f0-9-]{36}$/i.test(receipt.idempotencyKey || '')
        || !['pending', 'accepted', 'uncertain', 'retry'].includes(receipt.phase)) continue;
      if (receipt.goodQuantity != null && (!Number.isSafeInteger(receipt.goodQuantity) || receipt.goodQuantity < 0)) continue;
      // An interrupted browser request is retried only by another explicit tap.
      const saved = { ...receipt, phase: receipt.phase === 'pending' ? 'uncertain' : receipt.phase };
      if (saved.action === 'start_uploaded' && (typeof saved.runId !== 'string' || !saved.runId || saved.runId.length > 200)) continue;
      if (saved.action === 'failure' && (typeof saved.runId !== 'string' || !saved.runId || saved.runId.length > 200
        || !['requeue', 'retry'].includes(saved.failureAction) || !Number.isSafeInteger(saved.goodQuantity)
        || typeof saved.reason !== 'string' || saved.reason.length > 1000)) continue;
      const key = saved.action === 'start_uploaded' ? JSON.stringify([saved.printerId, saved.cycleId, 'start_uploaded', saved.runId])
        : saved.action === 'failure' ? JSON.stringify([saved.printerId, saved.cycleId, 'failure', saved.runId])
        : JSON.stringify([saved.printerId, saved.cycleId]);
      fdmPrinterUi.receipts.set(key, saved);
    }
  } catch (_) { /* A fresh status read is still safe; controls check storage before sending. */ }
}

function fdmSaveReceipts() {
  try {
    window.localStorage.setItem(fdmReceiptStorage, JSON.stringify([...fdmPrinterUi.receipts.values()].slice(-64)));
    return true;
  } catch (_) { return false; }
}

async function fdmReadResponse(response) {
  const data = await response.json().catch(() => null);
  if (!response.ok || data?.success === false || !data) {
    const detail = typeof data?.error === 'string' ? data.error : data?.error?.message;
    const error = new Error(detail || data?.message || 'The printer request could not be completed.');
    error.status = response.status; error.data = data;
    throw error;
  }
  return data;
}

function fdmPrinterState(printer) {
  const state = String(printer.status?.state || '').toLowerCase();
  return fdmKnownStates.has(state) ? state : 'unknown';
}

function fdmRemainingTime(value) {
  const seconds = Number(value);
  if (!Number.isFinite(seconds) || seconds <= 0) return '';
  const minutes = Math.ceil(seconds / 60);
  const hours = Math.floor(minutes / 60);
  return hours > 0 ? `${hours}h ${minutes % 60}m` : `${minutes}m`;
}

function fdmRefreshedStatus() {
  const printers = fdmPrinterUi.printers;
  const names = entries => entries.map(printer => printer.name || printer.model || 'Printer').join(', ');
  const uncertain = printers.filter(printer => printer.activeRun?.state === 'unknown');
  if (uncertain.length) return { type: 'error', message: `${names(uncertain)}: ${uncertain[0].activeRun.error
    || 'The requested print has not been confirmed. Check the printer before continuing.'}` };
  const failed = printers.filter(printer => printer.activeRun?.state === 'failed');
  if (failed.length) return { type: 'error', message: `${names(failed)}: ${failed[0].activeRun.error
    || 'The print failed. Record the recovered parts before continuing.'}` };
  const rejected = printers.find(printer => {
    const review = fdmPrinterUi.reviews.get(String(printer.id));
    return review?.stale && review.error;
  });
  if (rejected) return { type: 'error', message: `${rejected.name || rejected.model || 'Printer'}: ${fdmPrinterUi.reviews.get(String(rejected.id)).error}` };
  const sent = printers.filter(printer => printer.activeRun?.state === 'sent');
  if (sent.length) return { type: 'info', message: `Waiting for printer confirmation: ${names(sent)}. The start request was sent; the printer has not confirmed this job yet.` };
  const preparing = printers.filter(printer => ['queued', 'claimed', 'preparing'].includes(printer.activeRun?.state));
  if (preparing.length) return { type: 'info', message: `Preparing print: ${names(preparing)}. Waiting for the printer to confirm printing.` };
  const unresolved = [...fdmPrinterUi.receipts.values()].find(receipt => {
    const printer = printers.find(entry => String(entry.id) === receipt.printerId);
    return printer && ['uncertain', 'retry'].includes(receipt.phase)
      && (receipt.action === 'failure' || receipt.cycleId === String(printer.cycleId))
      && !['running', 'paused', 'finished', 'failed'].includes(printer.activeRun?.state);
  });
  if (unresolved) return { type: 'error', message: unresolved.message || 'The previous request was not confirmed. Check it before continuing.' };
  const running = printers.filter(printer => printer.activeRun?.state === 'running');
  if (running.length) return { type: 'success', message: `Printer confirmed printing: ${names(running)}.` };
  const paused = printers.filter(printer => printer.activeRun?.state === 'paused');
  if (paused.length) return { type: 'info', message: `Print paused: ${names(paused)}. Check the printer before continuing.` };
  return { type: 'info', message: fdmMode() === 'dashboard' && fdmAutomaticStart()
    ? 'Clear the bed, then print the next job. Matching recipes and filament slots are selected automatically.' : fdmMode() === 'dashboard' && fdmUploadOnly()
      ? 'Send a prepared file to the printer. Choose its filament and press Print on the printer touchscreen.' : fdmMode() === 'dashboard'
        ? 'Review the next request and choose its recipe and colour. Only the final Clear & Next requests a print.'
        : 'Open the printer dashboard to clear a finished plate and request the next job.' };
}

function fdmControllerBlock(printer) {
  if (printer.status?.controllerAvailable !== false) return null;
  const owner = String(printer.status.controllerOwner || '').trim();
  return owner ? `${owner} currently controls this printer. Finish its work there before using this queue.`
    : 'Shared printer control is unavailable. Wait for the workshop controller to make it available.';
}

function fdmPrinterCapabilities(printer) {
  const status = printer.status || {}, age = Date.now() - Date.parse(status.observedAt || '');
  const fresh = !fdmPrinterUi.error && Number.isFinite(age) && age >= -5000 && age <= 90000;
  const online = fresh && fdmPrinterState(printer) !== 'offline';
  const lan = !online ? { label: fresh ? 'LAN disconnected' : 'LAN status stale', tone: 'unavailable' }
    : status.lanConnected === true ? { label: 'LAN connected', tone: 'ready' }
      : status.lanConnected === false ? { label: 'LAN disconnected', tone: 'unavailable' }
        : { label: 'LAN unconfirmed', tone: 'unknown' };
  const developer = !online ? { label: 'Developer status unconfirmed', tone: 'unknown' }
    : status.developerModeConfirmed === true ? { label: 'Developer confirmed', tone: 'ready' }
      : status.developerModeConfirmed === false ? { label: 'Developer not confirmed', tone: 'unavailable' }
        : { label: 'Developer unconfirmed', tone: 'unknown' };
  let reason = '', label = 'Remote control unconfirmed', tone = 'unknown';
  if (!online || status.lanConnected === false) {
    label = 'Connection unavailable'; reason = 'Remote printing unavailable. Wait for a live LAN connection from the workshop Mac.';
  } else if (printer.enabled !== true) {
    label = 'Disabled in this queue'; reason = 'Remote printing is disabled for this printer in this queue.';
  } else if (fdmControllerBlock(printer)) {
    label = 'Control unavailable'; reason = fdmControllerBlock(printer);
  } else if (status.developerModeConfirmed === false) {
    label = 'Monitoring only'; reason = 'Remote printing unavailable. Enable LAN Only and Developer Mode on the printer, then confirm its setup on the workshop Mac.';
  } else if (status.printingEnabled === false) {
    label = 'Monitoring only'; reason = 'Remote printing is disabled on the workshop Mac.';
  } else if (status.dispatchEnabled === false) {
    label = 'Remote printing unavailable'; reason = 'The workshop controller has not enabled remote printing for this printer.';
  } else if (status.dispatchEnabled === true) {
    label = 'Remote printing enabled'; tone = 'ready';
  }
  if (reason) tone = 'unavailable';
  return { lan, developer, control: { label, tone, reason }, online };
}

function fdmCapabilityBlock(printer, uploadOnly = false) {
  const capability = fdmPrinterCapabilities(printer), status = printer.status || {};
  if (!capability.online || status.lanConnected === false || printer.enabled !== true || fdmControllerBlock(printer)) return capability.control.reason;
  if (uploadOnly) return status.uploadEnabled === false ? 'File transfer is disabled on the workshop Mac.' : null;
  // Missing fields from an older controller remain visibly unconfirmed. The
  // existing server eligibility still governs those legacy responses.
  return capability.control.reason || null;
}

function fdmRenderCapabilities(printer) {
  const { lan, developer, control } = fdmPrinterCapabilities(printer);
  return `<div class="fdm-printer-modes" aria-label="LAN and developer access">${[
    ['lan', lan], ['developer', developer], ['control', control],
  ].map(([name, state]) => `<span class="fdm-printer-mode" data-fdm-mode="${name}" data-tone="${state.tone}">${fdmEscape(state.label)}</span>`).join('')}</div>${control.reason ? `<p class="fdm-printer-access-note">${fdmEscape(control.reason)}</p>` : ''}`;
}

function fdmPrinterNeedsAttention(printer) {
  const id = String(printer.id), run = printer.activeRun, review = fdmPrinterUi.reviews.get(id);
  return Boolean(run?.state && run.state !== 'cleared'
    || fdmPrinterState(printer) === 'failed' || review?.error || fdmFailureOpen(printer)
    || fdmPrinterUi.busyPrinters.has(id) || fdmPrinterUi.reviewSaves.has(id) || fdmPrinterUi.reviewInspections.has(id)
    || fdmPrinterUi.receipts.get(fdmCycleKey(printer)) || fdmPrinterUi.receipts.get(fdmUploadedStartKey(printer))
    || fdmFailureReceipt(printer));
}

function fdmRememberPrinterPanel(event) {
  const filamentPrinter = event.target.dataset?.fdmOneSpool;
  if (filamentPrinter && fdmPrinterUi.reviews.has(String(filamentPrinter))) {
    fdmPrinterUi.reviews.get(String(filamentPrinter)).singleSpoolOpen = event.target.open === true;
    return;
  }
  if (fdmPrinterUi.debug) return;
  const panel = event.target;
  if (String(panel?.tagName || '').toUpperCase() !== 'DETAILS' || !panel.dataset?.fdmPrinterPanel) return;
  fdmPrinterUi.printerPanels.set(String(panel.dataset.fdmPrinterPanel), panel.open === true);
}

function fdmPrinterControl(printer) {
  const controllerBlock = fdmControllerBlock(printer);
  if (controllerBlock) return { enabled: false, label: 'CLEAR & NEXT', reason: controllerBlock };
  const receipt = fdmPrinterUi.receipts.get(fdmCycleKey(printer));
  if (fdmPrinterUi.busyPrinters.has(String(printer.id)) || receipt?.phase === 'pending') {
    return { enabled: false, label: 'SENDING REQUEST…', reason: 'Sending this request once. Wait for confirmation.' };
  }
  if (printer.activeRun?.state === 'unknown') return { enabled: false, label: 'CHECK PRINTER',
    reason: 'The last start was not confirmed. Check the actual printer and resolve that run below before requesting another job.' };
  if (receipt?.phase === 'accepted') return { enabled: false, label: 'REQUEST ACCEPTED',
    reason: receipt.message || 'Waiting for the printer to acknowledge this request. Refreshing will not send it again.' };
  if (fdmPrinterUi.error) return { enabled: false, label: 'CLEAR & NEXT', reason: 'Printer status could not be refreshed. Check the connection and refresh.' };
  const capabilityBlock = fdmCapabilityBlock(printer);
  if (capabilityBlock) return { enabled: false, label: 'CLEAR & NEXT', reason: capabilityBlock };
  if (printer.enabled !== true) return { enabled: false, label: 'CLEAR & NEXT', reason: printer.blockReason || 'Set up and enable this printer on the workshop bridge.' };
  if (!printer.bridgeId || !printer.cycleId) return { enabled: false, label: 'CLEAR & NEXT', reason: printer.blockReason || 'Waiting for the workshop bridge to report this printer.' };
  if (!(Number(printer.nozzleMm) > 0) || !String(printer.material || '').trim()) {
    return { enabled: false, label: 'CLEAR & NEXT', reason: 'Confirm the fitted nozzle and material on the workshop bridge.' };
  }
  const state = fdmPrinterState(printer);
  const observed = Date.parse(printer.status?.observedAt || '');
  if (!Number.isFinite(observed) || Date.now() - observed > 120000 || observed - Date.now() > 300000) {
    return { enabled: false, label: 'CLEAR & NEXT', reason: 'Printer status is out of date. Wait for a current update.' };
  }
  if (!['idle', 'finished', 'failed'].includes(state)) return { enabled: false, label: 'CLEAR & NEXT',
    reason: printer.blockReason || (state === 'printing' ? 'This printer is still printing.' : state === 'paused' ? 'Resolve the paused print at the printer first.' : 'Printer status is unavailable. Check its connection.') };
  if (printer.canClearAndNext !== true) return { enabled: false, label: 'CLEAR & NEXT', reason: printer.blockReason || 'This printer is not ready for another job.' };
  return { enabled: true, label: receipt ? 'RETRY CLEAR & NEXT' : 'CLEAR & NEXT',
    reason: receipt ? 'The previous result was not confirmed. This retries the same request, not another job.'
      : 'Confirm the bed is clear and the printer is ready before pressing.' };
}

function fdmRunTitle(run, { includeVariant = false } = {}) {
  if (!run) return 'No active job';
  const title = run.title || run.sku || run.recipe?.sku || run.recipe?.title || 'Print job';
  const variant = includeVariant && (run.selectedVariant?.variantTitle || run.recipe?.selectedVariant?.variantTitle);
  const quantity = Number(run.quantity ?? run.plannedQuantity ?? run.quantityPerPlate ?? run.recipe?.quantityPerPlate);
  return `${title}${variant ? ` · ${variant}` : ''}${Number.isSafeInteger(quantity) && quantity > 0 ? ` · ${quantity} parts` : ''}`;
}

function fdmGoodQuantityValue(printer) {
  return fdmPrinterUi.goodQuantities.get(fdmCycleKey(printer))
    ?? (printer.activeRun?.state === 'failed' && Number.isSafeInteger(printer.activeRun?.reconciliation?.goodQuantity)
      ? String(printer.activeRun.reconciliation.goodQuantity) : '');
}

function fdmCanReconcile(printer) {
  const age = Date.now() - Date.parse(printer.status?.observedAt || '');
  return !fdmControllerBlock(printer) && !fdmPrinterUi.error && !fdmPrinterUi.busyPrinters.has(String(printer.id)) && printer.activeRun?.state === 'unknown'
    && Number.isFinite(age) && age >= -5000 && age <= 90000
    && (fdmPrinterState(printer) === 'idle' || ['finished', 'failed'].includes(fdmPrinterState(printer))
      && printer.status?.jobKey === printer.activeRun.jobKey);
}

function fdmFailureReceipt(printer) {
  return [...fdmPrinterUi.receipts.values()].find(receipt => receipt.action === 'failure'
    && receipt.printerId === String(printer.id) && receipt.phase !== 'accepted');
}

function fdmFailureForm(printer) {
  const key = fdmFailureKey(printer);
  if (!fdmPrinterUi.failureForms.has(key)) fdmPrinterUi.failureForms.set(key, {
    open: printer.activeRun?.state === 'failed' && printer.canReportFailure === true, goodQuantity: fdmGoodQuantityValue(printer) || '0', reason: '', bedClear: false, allowSurplus: false, error: '',
  });
  return fdmPrinterUi.failureForms.get(key);
}

function fdmFailureOpen(printer) {
  return Boolean(fdmFailureReceipt(printer) || printer.activeRun && (fdmFailureForm(printer).open
    || printer.failureBeforeStart === true && fdmCanReportFailure(printer)));
}

function fdmCanReportFailure(printer) {
  return printer.canReportFailure === true && !fdmPrinterUi.error && !fdmControllerBlock(printer)
    && !fdmPrinterUi.busyPrinters.has(String(printer.id));
}

function fdmRenderFailure(printer) {
  const receipt = fdmFailureReceipt(printer), run = printer.activeRun;
  if (!receipt && (!run || !['running', 'paused', 'finished', 'failed', 'unknown', 'awaiting_start'].includes(run.state))) return '';
  const id = String(printer.id), form = fdmFailureForm(printer), open = fdmFailureOpen(printer);
  const canReport = fdmCanReportFailure(printer), busy = fdmPrinterUi.busyPrinters.has(id);
  const quantity = Number(run?.recipe?.quantityPerPlate);
  const attributes = `data-fdm-failure-printer="${fdmEscape(id)}" data-fdm-cycle="${fdmEscape(printer.cycleId || '')}"`;
  if (receipt) return `<section class="fdm-failure" aria-label="Failed print recovery" role="status" aria-live="polite">
    <h3>${busy ? receipt.failureAction === 'retry' ? 'Preparing retry…' : 'Returning parts to queue…' : 'Check failure request'}</h3>
    <p>${fdmEscape(receipt.fileTitle || 'Failed print')}${receipt.failureAction === 'retry' ? ` · retry on ${fdmEscape(printer.name || printer.model)}` : ' · return remaining parts to queue'}</p>
    ${busy ? '<progress aria-label="Recording failed print"></progress><p>Please wait. This request is saved across refreshes.</p>'
      : `<p>${fdmEscape(receipt.message || 'The result was not confirmed. Check the same request before doing anything else.')}</p><button type="button" data-fdm-failure-action="${receipt.failureAction}" ${attributes}>Check the same request</button>`}
  </section>`;
  if (printer.failureBeforeStart === true && canReport && !form.needsSurplus) return `<section class="fdm-failure" aria-label="Failed request recovery">
    <h3>Print did not start</h3><p>${fdmEscape(fdmRunTitle(run))}</p>
    <p>Clear the printer bed before choosing an action. No parts were counted from this request.</p>
    <div class="fdm-failure__actions"><button type="button" data-fdm-failure-action="retry" data-fdm-failure-clear="true" ${attributes}>CLEAR &amp; RETRY THIS JOB</button>
    <button type="button" data-fdm-failure-action="requeue" data-fdm-failure-clear="true" ${attributes}>Return to queue</button></div>
    ${form.error ? `<p class="fdm-failure__error" role="alert">${fdmEscape(form.error)}</p>` : ''}
  </section>`;
  if (!open) return `<div class="fdm-failure-launch"><button type="button" data-fdm-failure-open="${fdmEscape(id)}" ${canReport ? '' : 'disabled'}>${printer.failureBeforeStart === true ? 'Recover failed request' : 'Mark print failed'}</button>${canReport ? '' : `<p>${fdmEscape(printer.failureBlockReason || 'Stop the print on the printer before recording a failure.')}</p>`}</div>`;
  const ready = canReport && form.bedClear;
  return `<section class="fdm-failure" aria-label="Failed print recovery">
    <h3>Record failed print</h3><p>${fdmEscape(fdmRunTitle(run))}</p>
    <label>Good parts recovered<input type="number" min="0" ${Number.isSafeInteger(quantity) ? `max="${quantity}"` : ''} step="1" inputmode="numeric" data-fdm-failure-field="goodQuantity" ${attributes} value="${fdmEscape(form.goodQuantity)}" /></label>
    <label>What went wrong? (optional)<input type="text" maxlength="500" data-fdm-failure-field="reason" ${attributes} value="${fdmEscape(form.reason)}" /></label>
    <label class="fdm-failure__check"><input type="checkbox" data-fdm-failure-field="bedClear" ${attributes} ${form.bedClear ? 'checked' : ''} /> Failed parts removed and bed clear.</label>
    ${Number(form.goodQuantity) > 0 || form.needsSurplus ? `<label class="fdm-failure__check"><input type="checkbox" data-fdm-failure-field="allowSurplus" ${attributes} ${form.allowSurplus ? 'checked' : ''} /> Allow a full-plate retry; extra parts go to overstock.</label>` : ''}
    <div class="fdm-failure__actions"><button type="button" data-fdm-failure-action="requeue" ${attributes} ${ready ? '' : 'disabled'}>Return remaining to queue</button>
    <button type="button" data-fdm-failure-action="retry" ${attributes} ${ready ? '' : 'disabled'}>RETRY &amp; PRINT on ${fdmEscape(printer.name || printer.model)}</button></div>
    <p>Only good parts are counted. Retry repeats this job and colour on this printer.</p>
    ${form.error ? `<p class="fdm-failure__error" role="alert">${fdmEscape(form.error)}</p>` : ''}
    ${canReport ? '' : `<p>${fdmEscape(printer.failureBlockReason || 'Wait for fresh stopped printer status.')}</p>`}
    <button type="button" class="fdm-failure__cancel" data-fdm-failure-cancel="${fdmEscape(id)}">Cancel</button>
  </section>`;
}

function fdmRenderFailureHistory(printer) {
  const failures = fdmPrinterUi.runs.filter(run => run.printerId === printer.id && run.failedAt).slice(0, 3);
  if (!failures.length) return '';
  return `<details class="fdm-failure-history"><summary>Recent failed prints</summary>${failures.map(run => {
    const variant = run.recipe?.selectedVariant?.variantTitle || run.recipe?.colour;
    return `<div><strong>${fdmEscape(fdmRunTitle(run))}${variant ? ` · ${fdmEscape(variant)}` : ''}</strong>
      <p>${fdmEscape(new Date(run.failedAt).toLocaleString('en-GB'))}${run.failedBy ? ` · ${fdmEscape(run.failedBy)}` : ''}<br>${fdmEscape(run.goodQuantity ?? 0)} good parts recovered · ${run.failureAction === 'retry' ? 'Retry requested on this printer' : 'Remaining parts returned to queue'}${run.failureReason ? `<br>${fdmEscape(run.failureReason)}` : ''}</p></div>`;
  }).join('')}</details>`;
}

async function fdmReportFailure(printerId, expectedCycle, action, acknowledgeBedClear = false) {
  if (fdmMode() !== 'dashboard' || !['requeue', 'retry'].includes(action)) return;
  const id = String(printerId), printer = fdmPrinterUi.printers.find(entry => String(entry.id) === id);
  if (!printer || fdmPrinterUi.busyPrinters.has(id)) return;
  let receipt = fdmFailureReceipt(printer);
  const form = fdmFailureForm(printer);
  if (!receipt) {
    if (acknowledgeBedClear === true && printer.failureBeforeStart === true && fdmCanReportFailure(printer)
      && String(printer.cycleId) === String(expectedCycle)) {
      form.goodQuantity = '0'; form.bedClear = true;
    }
    if (!fdmCanReportFailure(printer) || !printer.activeRun || String(printer.cycleId) !== String(expectedCycle) || !form.bedClear) return;
    const raw = String(form.goodQuantity).trim(), count = Number(raw), quantity = Number(printer.activeRun.recipe?.quantityPerPlate);
    if (!/^\d+$/.test(raw) || !Number.isSafeInteger(count) || count < 0 || !Number.isSafeInteger(quantity) || count > quantity) {
      form.error = 'Enter the number of good parts recovered, from zero to the plate quantity.'; fdmRenderPrinters(); return;
    }
    if (typeof window.crypto?.randomUUID !== 'function') return;
    receipt = { action: 'failure', failureAction: action, printerId: id, runId: String(printer.activeRun.id),
      cycleId: String(printer.cycleId), idempotencyKey: window.crypto.randomUUID(), phase: 'pending', goodQuantity: count,
      reason: String(form.reason || '').trim().slice(0, 500), allowSurplus: form.allowSurplus === true,
      fileTitle: fdmRunTitle(printer.activeRun) };
    fdmPrinterUi.receipts.set(fdmFailureKey(printer), receipt);
  }
  // An uncertain response must replay the original decision, quantity and key.
  receipt.phase = 'pending';
  if (!fdmSaveReceipts()) { receipt.phase = 'retry'; receipt.message = form.error = 'The request could not be saved in this browser. Nothing was sent.'; fdmRenderPrinters(); return; }
  fdmPrinterUi.busyPrinters.add(id); fdmRenderPrinters();
  try {
    const result = await fdmReadResponse(await fetch(`/api/fdm/printers/${encodeURIComponent(id)}/failure`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ runId: receipt.runId, expectedCycle: receipt.cycleId, idempotencyKey: receipt.idempotencyKey,
        action: receipt.failureAction, goodQuantity: receipt.goodQuantity, reason: receipt.reason, bedClear: true,
        allowSurplus: receipt.allowSurplus }),
    }));
    receipt.phase = 'accepted'; receipt.requestId = result.requestId; receipt.message = result.message;
    if (result.printer) fdmPrinterUi.printers = fdmPrinterUi.printers.map(entry => String(entry.id) === id ? result.printer : entry);
    fdmPrinterUi.failureForms.delete(JSON.stringify([id, receipt.cycleId, 'failure', receipt.runId]));
    fdmPrinterUi.reviews.delete(id);
    fdmSetMessage('fdmPrintersStatus', result.message || (receipt.failureAction === 'retry'
      ? 'Failed print recorded. The same job is being retried on this printer.' : 'Failed print recorded. Remaining parts returned to the queue.'), 'success');
  } catch (error) {
    if (Number(error.status) >= 400 && Number(error.status) < 500 && !error.data?.requestId) {
      fdmPrinterUi.receipts.delete(JSON.stringify([id, receipt.cycleId, 'failure', receipt.runId]));
      form.error = error.message; form.open = true;
      if (error.data?.code === 'FDM_RETRY_SURPLUS_REQUIRED') form.needsSurplus = true;
    } else {
      receipt.phase = 'uncertain'; receipt.message = `${error.message} Check the same request; it will not start a second retry.`;
    }
    fdmSetMessage('fdmPrintersStatus', error.message, 'error');
  } finally { fdmSaveReceipts(); fdmPrinterUi.busyPrinters.delete(id); fdmRenderPrinters(); }
}

function fdmReviewSources(target) {
  const sources = Array.isArray(target?.requestSources) ? target.requestSources : [];
  return sources.length ? `<div class="fdm-next-review__sources"><strong>Requested for</strong><ul>${sources.map(source => {
    const variants = (Array.isArray(source.variants) ? source.variants : []).filter(variant => String(variant?.variantTitle || '').trim()
      && !/^default\s*title$/i.test(String(variant.variantTitle).trim()));
    return `<li><strong>${fdmEscape(source.orderNumber || source.orderId || 'Order')}</strong> ×${fdmEscape(source.quantity)} · ${source.type === 'awaiting' ? 'Awaiting parts' : 'Unpicked order'}${variants.length ? `<div><span>Order variants</span><ul>${variants.map(variant => `<li>${fdmEscape(variant.variantTitle)} ×${fdmEscape(variant.quantity)}${variant.context === 'parent' && (variant.sourceSku || variant.sourceTitle) ? ` · From ${fdmEscape(variant.sourceSku || variant.sourceTitle)}` : ''}</li>`).join('')}</ul></div>` : ''}</li>`;
  }).join('')}</ul></div>` : `<p class="print-queue-muted">${target?.sourceType === 'custom' ? 'Uploaded prototype request' : 'Catalogue print request'} · No order variant is recorded. Choose the required colour explicitly.</p>`;
}

function fdmSelectedReviewRecipe(review) {
  return (Array.isArray(review?.data?.recipes) ? review.data.recipes : []).find(recipe => String(recipe.id) === String(review.recipeId || ''));
}

function fdmReviewColourProgress(target) {
  const rows = Array.isArray(target?.colourProgress) ? target.colourProgress : [];
  const count = value => Number.isSafeInteger(Number(value)) && Number(value) >= 0 ? Number(value) : 0;
  return `<div class="fdm-next-review__colours"><strong>This request’s colour progress</strong>${rows.length
    ? `<ul>${rows.map(row => `<li>${fdmEscape(row.colour || row.colourHex || 'Unspecified colour')}: ${count(row.good)} printed · ${count(row.reserved)} reserved</li>`).join('')}</ul>`
    : '<p>No printed or reserved colour quantities are recorded yet.</p>'}<p class="print-queue-muted">Order variants show the full order. Compare them with this request’s recorded output before choosing the next colour.</p></div>`;
}

const fdmFeedKey = feed => `${feed.amsId}:${feed.slotId}`;
const fdmFeedLabel = feed => feed.slotLabel || (feed.amsId === 255 ? `External spool ${feed.slotId + 1}`
  : `${feed.amsId < 16 ? `AMS ${feed.amsId + 1}` : `AMS ID ${feed.amsId}`} · Slot ${feed.slotId + 1}`);
function fdmFeedColourName(review, feed) {
  return (Array.isArray(review?.data?.colours) ? review.data.colours : []).find(colour => colour.hex === feed.colourHex)?.name
    || (feed.colourHex === '#000000' ? 'Black' : feed.colourHex);
}
function fdmReviewFeeds(review) {
  const seen = new Set();
  return (Array.isArray(review?.data?.filamentFeeds) ? review.data.filamentFeeds : []).filter(feed => {
    const age = Date.now() - Date.parse(feed?.observedAt || '');
    if (feed?.verified !== true || !/^PLA(?:\s+BASIC)?$/i.test(String(feed.material || ''))
      || !Number.isSafeInteger(feed.amsId) || feed.amsId < 0 || feed.amsId > 255
      || !Number.isSafeInteger(feed.slotId) || feed.slotId < 0 || feed.slotId > 255
      || !/^#[a-f0-9]{6}$/i.test(String(feed.colourHex || '')) || !Number.isFinite(age) || age < -5000 || age > 30000) return false;
    const key = fdmFeedKey(feed); if (seen.has(key)) return false; seen.add(key); return true;
  });
}

function fdmSelectedReviewFeed(review) {
  return fdmReviewFeeds(review).find(feed => fdmFeedKey(feed) === review.filamentSlotKey);
}

function fdmReviewColourMatch(review) {
  const variantMatch = fdmSelectedReviewVariant(review)?.colourMatch;
  return variantMatch?.requestedColour || variantMatch?.suggestedSlots?.length ? variantMatch
    : fdmSelectedReviewRecipe(review)?.colourMatch || review?.data?.colourMatch;
}

function fdmSuggestedReviewFeed(review, feed) {
  const match = fdmReviewColourMatch(review);
  return (Array.isArray(match?.suggestedSlots) ? match.suggestedSlots : [])
    .some(slot => slot.amsId === feed.amsId && slot.slotId === feed.slotId);
}

function fdmRecipeFileName(recipe) {
  return recipe?.inspection?.preparedFile?.sourceFileName || recipe?.sourceFileName || 'Prepared file';
}

function fdmRecipeFileStatus(recipe) {
  if (!recipe) return '';
  if (recipe.inspection?.preparedFile) return 'Using an existing sliced file found in Google Drive. No slicing needed.';
  if (recipe.inspection?.hasGcode === true) return 'Already sliced. No slicing needed.';
  return 'Use a matching sliced file from Drive or a valid cached slice first. Slice the oriented source only when neither is available.';
}

function fdmRenderRecipeDiagnostics(recipe) {
  if (!recipe) return '';
  return fdmDebugMarkup(`<p class="print-queue-muted">${fdmEscape(fdmRecipeFileName(recipe))}</p><p class="print-queue-muted">${fdmEscape(fdmRecipeFileStatus(recipe))}</p><p class="print-queue-muted">Process: ${fdmEscape(recipe.processProfile || 'Not set')} · Filament: ${fdmEscape(recipe.filamentProfile || 'Not set')}</p>`);
}

function fdmRenderActionReason(reason, enabled) {
  const content = `<p class="fdm-printer-block">${fdmEscape(reason)}</p>`;
  return enabled ? fdmDebugMarkup(content) : content;
}

function fdmRenderRequestReload(printerId, review) {
  const content = `<button type="button" class="fdm-send-next__reload" data-fdm-review-open="${fdmEscape(printerId)}" ${fdmPrinterUi.reviewLoads.has(String(printerId)) ? 'disabled' : ''}>Reload print request</button>`;
  const printer = fdmPrinterUi.printers.find(entry => String(entry.id) === String(printerId));
  const receipt = printer && (fdmAutomaticReceipt(printer) || fdmPrinterUi.receipts.get(fdmCycleKey(printer)));
  return review?.stale || review?.error || ['uncertain', 'retry'].includes(receipt?.phase) ? content : fdmDebugMarkup(content);
}

function fdmRenderPrinterDiagnostics(printer, controllerLabel, dashboard) {
  const run = printer.activeRun, fields = [
    ['Printer ID', printer.id], ['Bridge', printer.bridgeId], ['Reported job', printer.status?.jobKey],
    ['Run ID', run?.id], ['Source file', run?.recipe?.sourceFileName], ['Process', run?.recipe?.processProfile],
    ['Filament profile', run?.recipe?.filamentProfile], ['Source SHA-256', run?.recipe?.sourceSha256],
    ['Last report', printer.status?.observedAt],
  ].filter(([, value]) => value != null && value !== '');
  return fdmDebugMarkup(`<p class="fdm-printer-model">${fdmEscape(printer.model || 'Model not configured')} · ${Number(printer.nozzleMm) > 0 ? `${fdmEscape(printer.nozzleMm)} mm` : 'Nozzle not set'} · ${fdmEscape(printer.material || 'Material not set')}</p>${dashboard ? `<div><a class="fdm-printer-settings" href="/fdm_printer_setup.html?printer=${encodeURIComponent(printer.id)}">Printer settings</a></div>` : ''}${fdmRenderCapabilities(printer)}${controllerLabel ? `<p class="fdm-printer-model" data-fdm-controller-status>${fdmEscape(controllerLabel)}</p>` : ''}<dl class="fdm-printer-diagnostics">${fields.map(([label, value]) => `<dt>${label}</dt><dd>${fdmEscape(value)}</dd>`).join('')}</dl>`);
}

function fdmReviewInspection(recipe) {
  const inspection = recipe?.inspection;
  return inspection?.id && /^[a-f0-9]{64}$/i.test(String(inspection.sourceSha256 || ''))
    && Number.isSafeInteger(inspection.filamentCount) && inspection.filamentCount > 0
    && Array.isArray(inspection.filamentDefinitions) && inspection.filamentDefinitions.length === inspection.filamentCount
    && inspection.filamentDefinitions.every((definition, index) => definition?.filamentIndex === index + 1)
    && new Set(inspection.filamentDefinitions.map(definition => definition.filamentIndex)).size === inspection.filamentCount ? inspection : null;
}

function fdmReviewFilamentRouting(review) {
  const inspection = fdmReviewInspection(fdmSelectedReviewRecipe(review));
  if (!inspection) return [];
  return inspection.filamentDefinitions.map(definition => {
    const key = review.filamentRouting?.[String(definition.filamentIndex)];
    const feed = fdmReviewFeeds(review).find(entry => fdmFeedKey(entry) === key);
    return feed ? { filamentIndex: definition.filamentIndex, amsId: feed.amsId, slotId: feed.slotId,
      material: feed.material, colourHex: feed.colourHex } : null;
  });
}

function fdmFilamentRoutingReady(review) {
  const inspection = fdmReviewInspection(fdmSelectedReviewRecipe(review)), routing = fdmReviewFilamentRouting(review);
  return Boolean(inspection && routing.length === inspection.filamentCount && routing.every((route, index) => route
    && String(route.material).toUpperCase() === String(inspection.filamentDefinitions[index].material).toUpperCase()));
}

function fdmRenderReviewRouting(review, id, locked) {
  const recipe = fdmSelectedReviewRecipe(review), inspection = fdmReviewInspection(recipe), feeds = fdmReviewFeeds(review);
  if (!inspection || review.mode !== 'multi_colour') return '';
  return `<div class="fdm-next-review__file-routing"><h4>Preserve the file’s filament assignments</h4>${inspection.filamentDefinitions.map(definition => {
    const hint = (Array.isArray(recipe.filamentSuggestions) ? recipe.filamentSuggestions : []).find(entry => entry.filamentIndex === definition.filamentIndex);
    return `<label>File filament ${fdmEscape(definition.filamentIndex)} · ${fdmEscape(definition.material || 'Material unknown')} · ${fdmEscape(definition.colourHex || 'Colour unknown')}<select data-fdm-review-field="filamentRoute:${fdmEscape(definition.filamentIndex)}" data-fdm-review-printer="${fdmEscape(id)}" ${locked ? 'disabled' : ''}><option value="">Choose this filament’s AMS slot…</option>${feeds.map(feed => `<option value="${fdmEscape(fdmFeedKey(feed))}" ${review.filamentRouting?.[String(definition.filamentIndex)] === fdmFeedKey(feed) ? 'selected' : ''}>${fdmEscape(fdmFeedLabel(feed))} · ${fdmEscape(feed.name || feed.colourHex)}${hint?.suggestedSlots?.some(slot => slot.amsId === feed.amsId && slot.slotId === feed.slotId) ? ' · Suggested colour match' : ''}</option>`).join('')}</select></label>${hint?.message ? `<p class="fdm-next-review__suggestion">${fdmEscape(hint.message)}</p>` : ''}`;
  }).join('')}<p>Each original file filament keeps its own assignment. Suggestions do not select or verify a slot.</p></div>`;
}

function fdmReviewVariants(review) {
  return (Array.isArray(review?.data?.target?.variantChoices) ? review.data.target.variantChoices : []).filter(variant =>
    typeof variant?.key === 'string' && variant.key && Number.isSafeInteger(Number(variant.remaining)) && Number(variant.remaining) >= 0);
}

function fdmSelectedReviewVariant(review) {
  return fdmReviewVariants(review).find(variant => variant.key === review.variantKey);
}

function fdmApplySoleReviewChoices(review, { variant = true } = {}) {
  if (!review?.data?.target || review.data.target.variantBlockReason) return;
  const variants = fdmReviewVariants(review).filter(entry => Number(entry.remaining) > 0);
  if (variant && variants.length === 1) review.variantKey = variants[0].key;
  const selected = fdmSelectedReviewVariant(review);
  if (fdmReviewVariants(review).length && !selected) return;
  const printer = fdmPrinterUi.printers.find(entry => String(entry.id) === String(review.data.printerId));
  if (!printer) return;
  const material = value => String(value || '').trim().toUpperCase().replace(/[ _-]+BASIC$/, '');
  const capacity = Math.min(Number(review.data.target.remaining), selected ? Number(selected.remaining) : Infinity);
  const offered = (fdmAutomaticStart() ? review.data.startNext?.recipes : review.data.sendNext?.recipes) || review.data.recipes;
  const recipes = (Array.isArray(offered) ? offered : []).filter(recipe => recipe.enabled !== false
    && Array.isArray(recipe.compatibleModels) && recipe.compatibleModels.includes(printer.model)
    && Math.abs(Number(recipe.nozzleMm) - Number(printer.nozzleMm)) < 1e-6 && material(recipe.material) === material(printer.material)
    && Number.isSafeInteger(Number(recipe.quantityPerPlate)) && Number(recipe.quantityPerPlate) > 0 && capacity > 0
    && (Number(recipe.quantityPerPlate) <= capacity || fdmRecipeAllowsOverstock(recipe, review.data.target)));
  if (recipes.some(recipe => String(recipe.id) === String(review.recipeId || ''))) return;
  review.recipeId = '';
  if (!fdmCompactFlow()) {
    if (recipes.length === 1) review.recipeId = String(recipes[0].id);
    return;
  }
  const readiness = recipe => recipe.inspection?.hasGcode === true ? 0
    : recipe.inspection?.hasGcode == null && /\.gcode\.3mf$/i.test(recipe.sourceFileName || '') ? 1 : 2;
  const ranked = recipes.slice().sort((left, right) => readiness(left) - readiness(right)
    || Number(Number(left.quantityPerPlate) > capacity) - Number(Number(right.quantityPerPlate) > capacity)
    || Number(right.quantityPerPlate) - Number(left.quantityPerPlate));
  const best = ranked[0];
  if (best && ranked.filter(recipe => readiness(recipe) === readiness(best)
    && Number(recipe.quantityPerPlate) === Number(best.quantityPerPlate)).length === 1) review.recipeId = String(best.id);
}

function fdmRecipeAllowsOverstock(recipe, target) {
  return recipe?.allowOverstock === true && recipe.queueItemId == null && Boolean(target?.sku)
    && String(target.sourceType || '').toLowerCase() !== 'custom';
}

function fdmRecipeQuantitySummary(review, recipe, perPlateLabel = 'per plate') {
  const target = review?.data?.target, selected = fdmSelectedReviewVariant(review);
  const needed = Math.min(Number(target?.remaining), selected ? Number(selected.remaining) : Infinity);
  const extra = fdmRecipeAllowsOverstock(recipe, target) ? Math.max(0, Number(recipe.quantityPerPlate) - needed) : 0;
  return `${needed}${extra ? ' needed' : ' still needed'}${selected ? ' for this variant' : ''}${recipe ? ` · ${recipe.quantityPerPlate} ${perPlateLabel}` : ''}${extra ? ` · ${extra} extra for overstock` : ''}`;
}

function fdmRenderRecipeBatchPlan(review, recipe) {
  if (!recipe || !review?.data?.target || review.data.target.variantBlockReason) return '';
  const variants = fdmReviewVariants(review), selected = fdmSelectedReviewVariant(review);
  if (variants.length && !selected) return '';
  const remaining = Math.min(Number(review.data.target.remaining), selected ? Number(selected.remaining) : Infinity);
  const perPlate = Number(recipe.quantityPerPlate);
  const overstock = fdmRecipeAllowsOverstock(recipe, review.data.target);
  if (!Number.isSafeInteger(remaining) || remaining < 1 || !Number.isSafeInteger(perPlate) || perPlate < 1 || remaining < perPlate && !overstock) return '';
  const fullPlates = overstock ? Math.ceil(remaining / perPlate) : Math.floor(remaining / perPlate);
  const remainder = overstock ? 0 : remaining % perPlate, extra = overstock ? fullPlates * perPlate - remaining : 0;
  const text = `${selected ? 'Plan for this variant' : 'Plate plan'}: ${fullPlates}${remainder ? ' full' : ''} ${fullPlates === 1 ? 'plate' : 'plates'} × ${perPlate} ${perPlate === 1 ? 'part' : 'parts'}${extra ? `; ${extra} extra for overstock` : remainder ? `; ${remainder} ${remainder === 1 ? 'part remains' : 'parts remain'} for a smaller plate` : ''}.${fdmAutomaticStart() ? '' : ' Clear the bed between plates.'}`;
  return `<p class="print-queue-muted" data-fdm-batch-plan>${fdmEscape(text)}</p>`;
}

function fdmAutomaticReceipt(printer) {
  const start = printer.activeRun?.id && fdmPrinterUi.receipts.get(fdmUploadedStartKey(printer));
  return start || (printer.activeRun?.state === 'awaiting_start' ? null : fdmPrinterUi.receipts.get(fdmCycleKey(printer)));
}

function fdmAutomaticPlan(printer) {
  const review = fdmPrinterUi.reviews.get(String(printer.id)), uploaded = printer.activeRun?.state === 'awaiting_start';
  const meta = uploaded ? review?.data?.startUploaded : review?.data?.startNext;
  const recipe = uploaded ? printer.activeRun?.recipe : fdmSelectedReviewRecipe(review);
  const variantKey = uploaded ? recipe?.selectedVariant?.key : review?.variantKey;
  const options = Array.isArray(meta?.filamentOptions) ? meta.filamentOptions : [];
  const option = options.find(entry => (!entry.recipeId || String(entry.recipeId) === String(recipe?.id || printer.activeRun?.recipeId))
    && (!entry.variantKey || entry.variantKey === variantKey));
  const rows = (Array.isArray(option?.requiredFilaments) ? option.requiredFilaments : []).map(row => {
    const choices = Array.isArray(row.choices) ? row.choices : [];
    const preferred = row.automaticSlot ? `${row.automaticSlot.amsId}:${row.automaticSlot.slotId}` : '';
    const selectedKey = review?.automaticRouting?.[row.filamentIndex] ?? preferred;
    return { ...row, choices, selectedKey, selected: choices.find(feed => fdmFeedKey(feed) === selectedKey) };
  });
  const complete = Boolean(recipe && (!option?.requiresMapping || rows.length > 0 && rows.every(row => row.selected)));
  const filamentRouting = option?.requiresMapping && complete ? rows.map(row => ({ filamentIndex: row.filamentIndex,
    amsId: row.selected.amsId, slotId: row.selected.slotId })) : undefined;
  return { review, meta, recipe, option, rows, complete, filamentRouting, uploaded };
}

function fdmAutomaticControl(printer) {
  const plan = fdmAutomaticPlan(printer), { review, meta, option, uploaded } = plan;
  const receipt = fdmAutomaticReceipt(printer), run = printer.activeRun;
  const label = uploaded ? 'START THIS JOB' : ['finished', 'failed'].includes(run?.state) ? 'CLEAR & PRINT NEXT' : 'PRINT NEXT';
  if (fdmPrinterUi.busyPrinters.has(String(printer.id)) || receipt?.phase === 'pending') return { enabled: false,
    label: receipt?.clearOnly ? 'RECORDING FINISHED PLATE…' : 'REQUESTING PRINT…', reason: 'Sending this request once.' };
  if (run?.state === 'unknown') return { enabled: false, label: 'CHECK PRINTER', reason: run.error || 'Check the printer and resolve the uncertain job below.' };
  if (['running', 'paused'].includes(run?.state)) return { enabled: false, label: run.state === 'paused' ? 'PRINT PAUSED' : 'PRINTING', reason: 'This printer already has an active print.' };
  if (receipt?.phase === 'accepted') return { enabled: false, label: receipt.clearOnly ? 'PLATE RECORDED'
    : ['finished', 'failed'].includes(run?.state) ? 'CHECK COMPLETED JOB' : 'PRINT REQUEST ACCEPTED', reason: receipt.message || 'Waiting for the printer to start.' };
  if (fdmPrinterUi.error || review?.error) return { enabled: false, label, reason: review?.error || 'Refresh the printer connection before printing.' };
  const capabilityBlock = fdmCapabilityBlock(printer);
  if (capabilityBlock) return { enabled: false, label, reason: capabilityBlock };
  if (!review?.data || !meta) return { enabled: false, label: 'LOADING PRINT REQUEST…', reason: 'Reading the job and reported filament slots.' };
  if (review.stale) return { enabled: false, label, reason: 'The print request changed. Reload it before printing.' };
  if (!meta.canStart) return { enabled: false, label, reason: meta.blockReason || 'The printer is not ready to start this job.' };
  if (!uploaded && !review.data.target && ['finished', 'failed'].includes(run?.state)) return { enabled: !receipt || receipt.sendOnly === true,
    label: receipt ? 'RETRY PLATE CLEARANCE' : 'CLEAR FINISHED PLATE', reason: 'Record the finished plate. There is no next queued job.' };
  if (!uploaded && fdmReviewVariants(review).length && !fdmSelectedReviewVariant(review)) return { enabled: false, label, reason: 'Choose the ordered variant to print.' };
  if (!plan.recipe) return { enabled: false, label, reason: 'Choose a compatible recipe for this request.' };
  if (option?.blockReason) return { enabled: false, label, reason: option.blockReason };
  if (!plan.complete) return { enabled: false, label, reason: 'Choose the AMS slot for each file filament below.' };
  if (receipt && !receipt.sendOnly && receipt.action !== 'start_uploaded') return { enabled: false, label, reason: 'Check the earlier printer request before requesting another job.' };
  return { enabled: true, label: receipt ? 'RETRY PRINT REQUEST' : label,
    reason: uploaded ? 'Clear the bed, then start this uploaded job directly from here.' : 'Clear the bed before pressing. The selected job will be sent and started automatically.' };
}

function fdmFilamentSwatch(colour) {
  const hex = /^#[0-9a-f]{6}$/i.test(String(colour || '')) ? String(colour) : '';
  return `<span class="fdm-filament-swatch"${hex ? ` style="--fdm-filament-colour:${hex}"` : ' data-unknown="true"'} aria-hidden="true"></span>`;
}

function fdmCommonFilamentChoices(rows) {
  if (!rows.length) return [];
  return rows[0].choices.filter(feed => rows.every(row => row.choices.some(choice => fdmFeedKey(choice) === fdmFeedKey(feed))));
}

function fdmRenderSpoolTiles({ choices, selectedKey, suggestedKey, printerId, field, label }) {
  const groups = new Map();
  for (const feed of choices) {
    if (!Number.isSafeInteger(feed.amsId) || feed.amsId < 0 || feed.amsId > 255
      || !Number.isSafeInteger(feed.slotId) || feed.slotId < 0 || feed.slotId > 255) continue;
    if (!groups.has(feed.amsId)) groups.set(feed.amsId, []);
    groups.get(feed.amsId).push(feed);
  }
  const printer = fdmPrinterUi.printers.find(entry => String(entry.id) === String(printerId));
  const locked = fdmPrinterUi.busyPrinters.has(String(printerId))
    || printer && ['pending', 'accepted'].includes(fdmAutomaticReceipt(printer)?.phase);
  return `<div class="fdm-spool-groups" role="radiogroup" aria-label="${fdmEscape(label)}">${[...groups].sort((a, b) => a[0] - b[0]).map(([amsId, feeds]) => {
    const groupName = amsId === 255 ? 'External spool' : amsId < 16 ? `AMS ${amsId + 1}` : `AMS ID ${amsId}`;
    return `<div class="fdm-spool-group"><h5>${groupName}</h5><div class="fdm-spool-slots">${feeds.sort((a, b) => a.slotId - b.slotId).map(feed => {
      const key = fdmFeedKey(feed), selected = key === selectedKey, suggested = key === suggestedKey;
      const name = feed.name || feed.colourHex || 'Loaded spool';
      return `<label class="fdm-spool-tile"${suggested ? ' data-suggested="true"' : ''}${amsId !== 255 && feed.slotId < 4 ? ` style="grid-column:${feed.slotId + 1}"` : ''}><input type="radio" name="fdm-spool-${fdmEscape(printerId)}-${fdmEscape(field)}" value="${fdmEscape(key)}" data-fdm-review-field="${fdmEscape(field)}" data-fdm-review-printer="${fdmEscape(printerId)}" aria-label="${fdmEscape(`${fdmFeedLabel(feed)} · ${name} · ${feed.material || ''}${suggested ? ' · Suggested colour match' : ''}`)}"${selected ? ' checked' : ''}${locked ? ' disabled' : ''} />
        <span class="fdm-spool-tile__surface">${fdmFilamentSwatch(feed.colourHex)}<span class="fdm-spool-tile__slot">${amsId === 255 ? 'External' : `Slot ${feed.slotId + 1}`}</span><span class="fdm-spool-tile__name">${fdmEscape(name)}</span><small>${fdmEscape(feed.material || '')}</small>${suggested ? '<span class="fdm-spool-tile__suggestion">Suggested</span>' : ''}<span class="fdm-spool-tile__check" aria-hidden="true">✓</span></span>
      </label>`;
    }).join('')}</div></div>`;
  }).join('')}</div>`;
}

function fdmRenderAutomaticMapping(plan, printerId) {
  if (!plan.option || plan.option.requiresInspection) return '';
  if (!plan.option.requiresMapping) {
    const slots = [...new Map(plan.rows.map(row => row.selected || row.automaticSlot).filter(Boolean)
      .map(slot => [fdmFeedKey(slot), slot])).values()];
    return slots.length ? `<p class="fdm-send-next__filament">Filament: ${slots.map(slot => `<span class="fdm-automatic-spool">${fdmFilamentSwatch(slot.colourHex)}<span><strong>${fdmEscape(slot.colourHex === '#000000' ? 'Black' : slot.name || slot.colourHex || 'Loaded spool')}</strong> · ${fdmEscape(fdmFeedLabel(slot))}</span></span>`).join(' · ')}<small>selected automatically</small></p>` : '';
  }
  const variant = plan.uploaded ? plan.recipe?.selectedVariant : fdmSelectedReviewVariant(plan.review);
  const orderColour = plan.option.requestedColour || variant?.variantTitle || '';
  const common = plan.rows.length > 1 ? fdmCommonFilamentChoices(plan.rows) : [];
  const commonSelected = common.find(feed => plan.rows.every(row => row.selectedKey === fdmFeedKey(feed)));
  return `<section class="fdm-auto-mapping" aria-label="Choose print filaments"><h4>Check the filament slots</h4>
    <p>The file lists colours; the AMS holds your loaded spools. Choose which spool prints each file colour.</p>
    ${plan.option.usageKnown === false ? '<p class="fdm-filament-note">The saved palette could not be narrowed down to the colours used on this plate. Check each listed filament.</p>'
      : plan.option.usageKnown === true && plan.rows.length > 1 ? '<p class="fdm-filament-note">This plate uses multiple file filaments. Match each one to a loaded spool.</p>' : ''}
    ${orderColour ? `<p class="fdm-filament-order">Ordered colour: ${fdmFilamentSwatch(plan.option.requestedColourHex)}<strong>${fdmEscape(orderColour)}</strong></p>` : ''}
    ${common.length ? `<details class="fdm-one-spool" data-fdm-one-spool="${fdmEscape(printerId)}"${plan.review?.singleSpoolOpen ? ' open' : ''}><summary>Use one spool for the whole print</summary><p>All file colours will print with the spool you choose here.</p>${fdmRenderSpoolTiles({ choices: common, selectedKey: commonSelected ? fdmFeedKey(commonSelected) : '', printerId, field: 'autoFilamentAll', label: 'One spool for the whole print' })}</details>` : ''}
    ${plan.rows.map(row => {
      const fileColour = row.colourHex || String(row.label || '').match(/#[0-9a-f]{6}\b/i)?.[0];
      const fileLabel = row.fileLabel || row.label || `File filament ${row.filamentIndex}`;
      return `<fieldset class="fdm-filament-map"><legend>${fdmFilamentSwatch(fileColour)}<span>${fdmEscape(fileLabel)}${row.material ? `<small>${fdmEscape(row.material)}</small>` : ''}</span></legend>
        <p class="fdm-filament-destination" aria-live="polite"><span aria-hidden="true">→</span>${row.selected ? `${fdmFilamentSwatch(row.selected.colourHex)}<span><strong>${fdmEscape(fdmFeedLabel(row.selected))}</strong><small>${fdmEscape(row.selected.name || row.selected.colourHex || 'Loaded spool')}</small></span>` : '<span>Choose an AMS slot below</span>'}</p>
        ${fdmRenderSpoolTiles({ choices: row.choices, selectedKey: row.selectedKey,
          suggestedKey: row.suggestedSlot ? fdmFeedKey(row.suggestedSlot) : '', printerId,
          field: `autoFilamentRoute:${row.filamentIndex}`, label: `${fileLabel}: choose a loaded spool` })}
      </fieldset>`;
    }).join('')}
  </section>`;
}

function fdmRenderAutomaticNext(printer, partial) {
  const id = String(printer.id), plan = fdmAutomaticPlan(printer), control = fdmAutomaticControl(printer);
  const run = printer.activeRun, receipt = fdmAutomaticReceipt(printer), target = plan.review?.data?.target;
  const activePrint = ['running', 'paused'].includes(run?.state);
  const recipes = plan.meta?.recipes || [], variants = fdmReviewVariants(plan.review);
  const setupLabel = `SET UP ${fdmModels.has(printer.model) ? printer.model : 'PRINTER'} RECIPE`;
  const setupBusy = fdmPrinterUi.recipeBusy || fdmPrinterUi.busyPrinters.has(id)
    || fdmPrinterUi.reviewLoads.has(id) || fdmPrinterUi.reviewSaves.has(id) || fdmPrinterUi.reviewInspections.has(id);
  const needsRecipe = !plan.uploaded && target && recipes.length === 0;
  const setupPrimary = Boolean(needsRecipe && !setupBusy && !receipt && (!run || run.state === 'cleared')
    && !fdmPrinterUi.error && !plan.review?.error && !plan.review?.stale && !fdmCapabilityBlock(printer));
  const selectedVariant = plan.uploaded ? run.recipe?.selectedVariant : fdmSelectedReviewVariant(plan.review);
  const title = plan.uploaded ? run.recipe?.sku || run.recipe?.title : target?.sku || target?.title;
  const error = ['unknown', 'failed'].includes(run?.state) ? run.error || 'Check the printer before continuing.'
    : ['uncertain', 'retry'].includes(receipt?.phase) ? receipt.message || 'The print request was not confirmed. Retry keeps the same request.' : '';
  return `<section class="fdm-send-next" aria-label="Next print request">
    ${activePrint ? fdmDebugMarkup(`<div class="fdm-send-next__ready" role="status"><strong>${run.state === 'paused' ? 'Print paused' : 'Printing'}</strong><p>${fdmEscape(fdmRunTitle(run))}</p></div>`)
      : plan.uploaded ? `<div class="fdm-send-next__ready" role="status"><strong>Uploaded job ready to start</strong><p>Clear the bed and press START THIS JOB below. You do not need to find the file on the printer.</p></div>`
        : error ? `<p class="fdm-printer-request" data-type="error" role="status">${fdmEscape(error)}</p>` : ''}
    ${title ? `<h3>${plan.uploaded ? 'Uploaded job' : 'Next job'}: ${fdmEscape(title)}${selectedVariant ? ` · ${fdmEscape(selectedVariant.variantTitle || selectedVariant.sourceSku || 'Selected variant')}` : ''}</h3>` : plan.meta ? '<p>No next queued print is available.</p>' : '<p>Loading the next print…</p>'}
    ${!plan.uploaded && target ? `<p>${fdmEscape(fdmRecipeQuantitySummary(plan.review, plan.recipe))}</p>${(target.requestSources || []).length ? `<p class="fdm-send-next__source">${target.requestSources.map(source => `${fdmEscape(source.orderNumber || source.orderId || 'Order')} · ${source.type === 'awaiting' ? 'Awaiting parts' : 'Unpicked order'}`).join(' · ')}</p>` : ''}` : ''}
    ${!plan.uploaded && variants.filter(entry => Number(entry.remaining) > 0).length > 1 ? `<label>Ordered variant<select data-fdm-review-field="variantKey" data-fdm-review-printer="${fdmEscape(id)}"><option value="">Choose a variant…</option>${variants.map(entry => `<option value="${fdmEscape(entry.key)}" ${entry.key === plan.review.variantKey ? 'selected' : ''} ${Number(entry.remaining) < 1 ? 'disabled' : ''}>${fdmEscape(entry.variantTitle || entry.sourceSku || 'Variant')} · ${fdmEscape(entry.remaining)} remaining</option>`).join('')}</select></label>` : ''}
    ${!plan.uploaded && recipes.length > 1 ? `<label>Recipe<select data-fdm-review-field="recipeId" data-fdm-review-printer="${fdmEscape(id)}"><option value="">Choose a recipe…</option>${recipes.map(entry => `<option value="${fdmEscape(entry.id)}" ${String(entry.id) === String(plan.review?.recipeId) ? 'selected' : ''}>${fdmEscape(entry.title || entry.sku)} · ${fdmEscape(entry.quantityPerPlate)} per plate</option>`).join('')}</select></label>` : ''}
    ${fdmRenderRecipeDiagnostics(plan.recipe)}
    ${!plan.uploaded ? fdmRenderRecipeBatchPlan(plan.review, plan.recipe) : ''}
    ${!plan.uploaded && target && !setupPrimary ? (plan.recipe ? fdmDebugMarkup(`<button type="button" class="fdm-send-next__setup" data-fdm-review-recipe="${fdmEscape(id)}" ${setupBusy ? 'disabled' : ''}>Change recipe setup</button>`) : `<button type="button" class="fdm-send-next__setup" data-fdm-review-recipe="${fdmEscape(id)}" ${setupBusy ? 'disabled' : ''}>${recipes.length ? 'Set up another recipe' : fdmEscape(setupLabel)}</button>`) : ''}
    ${fdmRenderAutomaticMapping(plan, id)}${partial}
    ${control.enabled && !plan.uploaded ? '<p class="fdm-printer-clear-bed">Clear the bed before printing.</p>' : ''}
    ${activePrint ? '' : setupPrimary ? `<button type="button" class="fdm-send-next__primary" data-fdm-review-recipe="${fdmEscape(id)}">${fdmEscape(setupLabel)}</button><p class="fdm-printer-block">Choose the file and save this part’s ${fdmEscape(printer.model || '')} recipe.</p>`
      : `<button type="button" class="fdm-send-next__primary" ${plan.uploaded ? 'data-fdm-start-uploaded' : 'data-fdm-send-next'}="${fdmEscape(id)}" data-fdm-cycle="${fdmEscape(printer.cycleId || '')}" ${control.enabled ? '' : 'disabled'}>${control.label}</button>${fdmRenderActionReason(control.reason, control.enabled)}`}
    ${fdmRenderRequestReload(id, plan.review)}
  </section>`;
}

function fdmSendControl(printer) {
  if (fdmAutomaticStart()) return fdmAutomaticControl(printer);
  const review = fdmPrinterUi.reviews.get(String(printer.id)), receipt = fdmPrinterUi.receipts.get(fdmCycleKey(printer));
  const label = ['finished', 'failed'].includes(printer.activeRun?.state) ? 'CLEAR & SEND NEXT' : 'SEND NEXT TO PRINTER';
  if (fdmPrinterUi.busyPrinters.has(String(printer.id)) || receipt?.phase === 'pending') return { enabled: false, label: receipt?.clearOnly ? 'RECORDING FINISHED PLATE…' : 'SENDING FILE…', reason: 'Sending this request once.' };
  if (printer.activeRun?.state === 'awaiting_start') return { enabled: false, label: 'FILE UPLOADED',
    reason: 'Open the uploaded file on the printer to choose filament and press Print.' };
  if (printer.activeRun?.state === 'unknown') return { enabled: false, label: 'CHECK PRINTER',
    reason: printer.activeRun.error || 'File delivery is uncertain. Check the printer and resolve the job below.' };
  if (receipt?.phase === 'accepted' && ['failed', 'finished', 'running', 'paused'].includes(printer.activeRun?.state)) {
    return { enabled: false, label: printer.activeRun.state === 'failed' ? 'CHECK FAILED JOB'
      : printer.activeRun.state === 'finished' ? 'PLATE FINISHED' : 'PRINT IN PROGRESS',
    reason: printer.activeRun.error || 'The file handoff has ended. Refresh for the current printer controls.' };
  }
  if (receipt?.phase === 'accepted') return { enabled: false, label: receipt.clearOnly ? 'PLATE RECORDED' : 'FILE REQUEST ACCEPTED', reason: receipt.message || 'Waiting for the workshop controller.' };
  if (fdmPrinterUi.error || review?.error) return { enabled: false, label, reason: review?.error || 'Refresh the printer connection before sending.' };
  const capabilityBlock = fdmCapabilityBlock(printer, true);
  if (capabilityBlock) return { enabled: false, label, reason: capabilityBlock };
  if (!review?.data) return { enabled: false, label: 'LOADING NEXT REQUEST…', reason: 'Reading this queue’s next request.' };
  if (review.stale) return { enabled: false, label, reason: 'The next request changed. Reload it before sending.' };
  if (!review.data.sendNext?.canSend) return { enabled: false, label, reason: review.data.sendNext?.blockReason || 'No eligible file is ready to send.' };
  if (!review.data.target && ['finished', 'failed'].includes(printer.activeRun?.state)) {
    return { enabled: !receipt || receipt.sendOnly === true, label: receipt ? 'RETRY PLATE CLEARANCE' : 'CLEAR FINISHED PLATE',
      reason: 'Record the finished plate only. There is no next queued file to send.' };
  }
  const variants = fdmReviewVariants(review);
  if (variants.length && !fdmSelectedReviewVariant(review)) return { enabled: false, label, reason: 'Choose which ordered variant to send.' };
  if (!fdmSelectedReviewRecipe(review)) return { enabled: false, label, reason: 'Choose a compatible recipe for this request.' };
  if (receipt && !receipt.sendOnly) return { enabled: false, label, reason: 'Check the earlier printer request before sending another file.' };
  return { enabled: true, label: receipt ? 'RETRY FILE SEND' : label,
    reason: 'The file will be sent only. Choose the filament and press Print on the printer touchscreen.' };
}

function fdmFileSendProgress(printer) {
  if (fdmAutomaticStart()) {
    const receipt = fdmAutomaticReceipt(printer), run = printer.activeRun;
    const pending = fdmPrinterUi.busyPrinters.has(String(printer.id)) || receipt?.phase === 'pending';
    const startUploaded = receipt?.action === 'start_uploaded';
    if (!pending && ['running', 'paused', 'finished', 'failed', 'unknown'].includes(run?.state)) return null;
    if (!pending && run?.state === 'awaiting_start' && !(startUploaded && receipt?.phase === 'accepted')) return null;
    if (!pending && !['queued', 'claimed', 'preparing', 'sent'].includes(run?.state)
      && (receipt?.phase !== 'accepted' || receipt.clearOnly)) return null;
    const confirming = run?.state === 'sent', starting = startUploaded || confirming;
    return { title: pending && receipt?.clearOnly ? 'Recording finished plate…' : fdmPrinterUi.error ? 'Reconnecting to print request…'
      : confirming ? 'Waiting for printer confirmation…' : starting ? 'Starting printer…' : pending ? `Preparing print on ${printer.name || printer.model || 'printer'}…`
        : run?.state === 'queued' ? 'Waiting for workshop Mac…' : 'Preparing and starting print…',
    detail: pending && receipt?.clearOnly ? 'Saving the completed quantity. No new print is being started.'
      : fdmPrinterUi.error ? 'The job may still be starting. Waiting for a fresh printer update.'
        : confirming ? 'The start request was sent. Waiting for the printer to identify this job and confirm printing; this can take a few minutes. The request will not be sent again.'
          : starting ? 'Starting the exact uploaded file. Waiting for the printer to confirm.'
          : 'The file is being prepared, sent and started automatically. This can take a moment.',
    job: receipt?.fileTitle || run?.recipe?.title || '', fileName: receipt?.fileName || run?.recipe?.sourceFileName || '',
    clearOnly: pending && receipt?.clearOnly === true, automatic: true };
  }
  const receipt = fdmPrinterUi.receipts.get(fdmCycleKey(printer)), run = printer.activeRun;
  const pending = fdmPrinterUi.busyPrinters.has(String(printer.id)) || receipt?.phase === 'pending';
  if (!pending && ['awaiting_start', 'running', 'paused', 'finished', 'failed', 'unknown'].includes(run?.state)) return null;
  const preparing = ['claimed', 'preparing', 'sent'].includes(run?.state);
  if (!pending && !preparing && run?.state !== 'queued' && (receipt?.phase !== 'accepted' || receipt.clearOnly)) return null;
  const recipe = fdmSelectedReviewRecipe(fdmPrinterUi.reviews.get(String(printer.id)));
  const title = pending ? receipt?.clearOnly ? 'Recording finished plate…' : `Sending to ${printer.name || printer.model || 'printer'}…`
    : fdmPrinterUi.error ? 'Reconnecting to file transfer…' : preparing ? 'Preparing and sending file…' : 'Waiting for workshop Mac…';
  const detail = pending ? receipt?.clearOnly ? 'Saving the completed quantity. No new file is being sent.'
    : 'Checking the request and getting the file ready.'
    : fdmPrinterUi.error ? 'Status could not refresh. The transfer may still be running; waiting for a fresh update.'
      : preparing ? 'Downloading, preparing and transferring the file. This can take a moment.'
        : 'Your file request is queued. Waiting for the workshop Mac to pick it up.';
  return { title, detail,
    job: pending ? receipt?.fileTitle || recipe?.title || '' : run?.recipe?.title || run?.sku || receipt?.fileTitle || '',
    fileName: pending ? receipt?.fileName || recipe?.sourceFileName || '' : run?.recipe?.sourceFileName || receipt?.fileName || '',
    clearOnly: pending && receipt?.clearOnly === true };
}

function fdmRenderSendNext(printer, partial = '') {
  const id = String(printer.id), review = fdmPrinterUi.reviews.get(id), control = fdmSendControl(printer);
  const sending = fdmFileSendProgress(printer);
  if (sending) return `<section class="fdm-send-next" aria-label="File handoff" data-state="sending">
    <div class="fdm-send-progress" role="status" aria-live="polite" aria-atomic="true">
      <span class="fdm-send-progress__spinner" aria-hidden="true"></span>
      <strong class="fdm-send-progress__title">${fdmEscape(sending.title)}</strong>
      <p class="fdm-send-progress__detail">${fdmEscape(sending.detail)}</p>
      ${sending.job ? `<p class="fdm-send-progress__detail"><strong>${fdmEscape(sending.job)}</strong>${sending.fileName ? fdmDebugMarkup(`<br>${fdmEscape(sending.fileName)}`, 'span') : ''}</p>` : ''}
      <progress class="fdm-send-progress__bar" aria-label="${sending.clearOnly ? 'Recording finished plate' : sending.automatic ? 'Preparing and starting print' : 'Preparing and sending file'}"></progress>
    </div>
    <p class="fdm-printer-block">${sending.clearOnly ? 'Please wait while the plate is recorded.'
      : sending.automatic ? 'Wait for Printing. Refreshing this page keeps tracking the same job and will not start it twice.'
        : 'Wait for File uploaded, then open the file on the printer to choose filament and press Print. Refreshing this page will keep tracking the same file.'}</p>
  </section>`;
  if (fdmAutomaticStart()) return fdmRenderAutomaticNext(printer, partial);
  const data = review?.data, target = data?.target, recipe = fdmSelectedReviewRecipe(review), variant = fdmSelectedReviewVariant(review);
  const recipes = Array.isArray(data?.sendNext?.recipes) ? data.sendNext.recipes : data?.recipes || [], variants = fdmReviewVariants(review);
  const run = printer.activeRun, waiting = run?.state === 'awaiting_start';
  const fileName = run?.uploadedFileName || run?.remoteFileName || run?.fileName || run?.sourceFileName || run?.recipe?.sourceFileName;
  const openFileInstruction = printer.model === 'X1C'
    ? 'Tap the folder icon on the printer, then SD card. Select the file below, choose filament and press Print.'
    : 'Open the file below from the printer’s file browser, then choose filament and press Print.';
  const sources = Array.isArray(target?.requestSources) ? target.requestSources : [];
  const receipt = fdmPrinterUi.receipts.get(fdmCycleKey(printer));
  const errorMessage = ['unknown', 'failed'].includes(run?.state) ? run.error || (run.state === 'unknown'
    ? 'File delivery needs checking. Check the printer and resolve the job below.' : 'This job needs attention. Check the printer before continuing.')
    : ['uncertain', 'retry'].includes(receipt?.phase) ? receipt.message || 'The file request was not confirmed. Check the connection and retry the same request.' : '';
  return `<section class="fdm-send-next" aria-label="Next file request">
    ${waiting ? `<div class="fdm-send-next__ready" role="status" aria-live="polite"><strong>File uploaded</strong><p>${fdmEscape(openFileInstruction)}</p>${fileName ? `<p class="fdm-send-next__filename">${fdmEscape(fileName)}</p>` : ''}<p>Sending a file does not open a print prompt automatically.</p></div>`
      : errorMessage ? `<p class="fdm-printer-request" data-type="error" role="status">${fdmEscape(errorMessage)}</p>` : ''}
    ${target ? `<h3>Next job: ${fdmEscape(target.sku || target.title || 'Uploaded part')}${variant ? ` · ${fdmEscape(variant.variantTitle || variant.sourceSku || 'Selected variant')}` : ''}</h3><p>${fdmEscape(fdmRecipeQuantitySummary(review, recipe, 'in this file'))}</p>${sources.length ? `<p class="fdm-send-next__source">${sources.map(source => `${fdmEscape(source.orderNumber || source.orderId || 'Order')} · ${source.type === 'awaiting' ? 'Awaiting parts' : 'Unpicked order'}`).join(' · ')}</p>` : ''}` : data ? `<p>No next queued request is available.${['finished', 'failed'].includes(run?.state) ? ' Record the finished plate below.' : ''}</p>` : '<p>Loading the next queue request…</p>'}
    ${variants.filter(entry => Number(entry.remaining) > 0).length > 1 ? `<label>Ordered variant<select data-fdm-review-field="variantKey" data-fdm-review-printer="${fdmEscape(id)}"><option value="">Choose a variant…</option>${variants.map(entry => `<option value="${fdmEscape(entry.key)}" ${entry.key === review.variantKey ? 'selected' : ''} ${Number(entry.remaining) < 1 ? 'disabled' : ''}>${fdmEscape(entry.variantTitle || entry.sourceSku || 'Variant')} · ${fdmEscape(entry.remaining)} remaining</option>`).join('')}</select></label>` : ''}
    ${recipes.length > 1 ? `<label>Recipe<select data-fdm-review-field="recipeId" data-fdm-review-printer="${fdmEscape(id)}"><option value="">Choose a recipe…</option>${recipes.map(entry => `<option value="${fdmEscape(entry.id)}" ${String(entry.id) === String(review.recipeId) ? 'selected' : ''}>${fdmEscape(entry.title || entry.sku)} · ${fdmEscape(entry.quantityPerPlate)} per file</option>`).join('')}</select></label>` : ''}
    ${fdmRenderRecipeDiagnostics(recipe)}
    ${!waiting ? fdmRenderRecipeBatchPlan(review, recipe) : ''}
    ${target ? (recipe ? fdmDebugMarkup(`<button type="button" class="fdm-send-next__setup" data-fdm-review-recipe="${fdmEscape(id)}">Change recipe setup</button>`) : `<button type="button" class="fdm-send-next__setup" data-fdm-review-recipe="${fdmEscape(id)}">Set up recipe</button>`) : ''}
    ${partial}<button type="button" class="fdm-send-next__primary" data-fdm-send-next="${fdmEscape(id)}" data-fdm-cycle="${fdmEscape(printer.cycleId || '')}" ${control.enabled ? '' : 'disabled'}>${control.label}</button>${fdmRenderActionReason(control.reason, control.enabled)}
    ${fdmRenderRequestReload(id, review)}
  </section>`;
}

async function fdmSendNextToPrinter(printerId, expectedCycle) {
  const id = String(printerId), printer = fdmPrinterUi.printers.find(entry => String(entry.id) === id);
  if (!fdmCompactFlow() || fdmMode() !== 'dashboard' || !printer || String(printer.cycleId) !== String(expectedCycle) || !fdmSendControl(printer).enabled) return;
  const key = fdmCycleKey(printer), review = fdmPrinterUi.reviews.get(id);
  let receipt = fdmPrinterUi.receipts.get(key);
  if (!receipt) {
    let goodQuantity;
    if (printer.activeRun?.state === 'failed') {
      const raw = String(fdmGoodQuantityValue(printer)).trim(); goodQuantity = Number(raw);
      const planned = Number(printer.activeRun?.quantity ?? printer.activeRun?.recipe?.quantityPerPlate);
      if (!/^\d+$/.test(raw) || !Number.isSafeInteger(goodQuantity) || goodQuantity < 0 || goodQuantity > planned) {
        fdmSetMessage('fdmPrintersStatus', 'Enter the good parts recovered from the failed file, including zero.', 'error'); return;
      }
    }
    if (typeof window.crypto?.randomUUID !== 'function') return;
    receipt = { printerId: id, cycleId: String(printer.cycleId), idempotencyKey: window.crypto.randomUUID(), phase: 'pending', sendOnly: true,
      clearOnly: !review.data.target,
      fileTitle: String(review.data.target?.sku || fdmSelectedReviewRecipe(review)?.title || '').slice(0, 300),
      fileName: String(fdmRecipeFileName(fdmSelectedReviewRecipe(review))).slice(0, 512),
      expectedFingerprint: (fdmAutomaticStart() ? review.data.startNext?.fingerprint : review.data.sendNext?.fingerprint) || review.data.fingerprint,
      ...(fdmAutomaticStart() ? { startAutomatically: true, ...(fdmAutomaticPlan(printer).filamentRouting
        ? { filamentRouting: fdmAutomaticPlan(printer).filamentRouting } : {}) } : {}),
      ...(fdmSelectedReviewRecipe(review)?.id ? { recipeId: String(fdmSelectedReviewRecipe(review).id) } : {}), ...(review.variantKey ? { variantKey: review.variantKey } : {}),
      ...(goodQuantity != null ? { goodQuantity } : {}) };
    fdmPrinterUi.receipts.set(key, receipt);
  }
  receipt.phase = 'pending';
  if (!fdmSaveReceipts()) { receipt.phase = 'retry'; fdmSetMessage('fdmPrintersStatus', 'The request receipt could not be saved. No file was sent.', 'error'); return; }
  fdmPrinterUi.busyPrinters.add(id); fdmRenderPrinters();
  try {
    const result = await fdmReadResponse(await fetch(`/api/fdm/printers/${encodeURIComponent(id)}/send-next`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ expectedCycle: receipt.cycleId, idempotencyKey: receipt.idempotencyKey,
        expectedFingerprint: receipt.expectedFingerprint, recipeId: receipt.recipeId,
        ...(receipt.startAutomatically === true ? { startAutomatically: true } : {}),
        ...(receipt.filamentRouting ? { filamentRouting: receipt.filamentRouting } : {}),
        ...(receipt.variantKey ? { variantKey: receipt.variantKey } : {}), ...(receipt.goodQuantity != null ? { goodQuantity: receipt.goodQuantity } : {}) }),
    }));
    receipt.phase = 'accepted'; receipt.requestId = result.requestId || null;
    const selectedFileName = result.run?.recipe?.sourceFileName || result.printer?.activeRun?.recipe?.sourceFileName;
    if (selectedFileName) receipt.fileName = String(selectedFileName).slice(0, 512);
    receipt.message = result.message || (receipt.startAutomatically ? 'Print requested. The selected job will start automatically.'
      : 'File queued for sending. Choose filament and start it on the printer touchscreen.');
    if (result.printer) fdmPrinterUi.printers = fdmPrinterUi.printers.map(entry => String(entry.id) === id ? result.printer : entry);
    fdmSetMessage('fdmPrintersStatus', receipt.message, 'success');
  } catch (error) {
    if (Number(error.status) >= 400 && Number(error.status) < 500 && !error.data?.requestId && !error.data?.command) {
      fdmPrinterUi.receipts.delete(key); review.stale = true; review.error = `${error.message} Reload the next request.`;
    } else {
      receipt.phase = error.data?.requestId || error.data?.command ? 'accepted' : Number(error.status) >= 400 && Number(error.status) < 500 ? 'retry' : 'uncertain';
      receipt.message = `File send was not confirmed: ${error.message} An explicit retry keeps the same request.`;
    }
    fdmSetMessage('fdmPrintersStatus', error.message, 'error');
  } finally { fdmSaveReceipts(); fdmPrinterUi.busyPrinters.delete(id); fdmRenderPrinters(); }
}

async function fdmStartUploadedJob(printerId, expectedCycle) {
  const id = String(printerId), printer = fdmPrinterUi.printers.find(entry => String(entry.id) === id);
  if (!fdmAutomaticStart() || fdmMode() !== 'dashboard' || !printer || printer.activeRun?.state !== 'awaiting_start'
    || String(printer.cycleId) !== String(expectedCycle) || !fdmAutomaticControl(printer).enabled) return;
  const plan = fdmAutomaticPlan(printer), key = fdmUploadedStartKey(printer);
  let receipt = fdmPrinterUi.receipts.get(key);
  if (!receipt) {
    if (typeof window.crypto?.randomUUID !== 'function') return;
    receipt = { action: 'start_uploaded', printerId: id, runId: printer.activeRun.id, cycleId: String(printer.cycleId),
      idempotencyKey: window.crypto.randomUUID(), phase: 'pending', startAutomatically: true,
      expectedFingerprint: plan.meta.fingerprint,
      fileTitle: String(printer.activeRun.recipe?.title || printer.activeRun.recipe?.sku || '').slice(0, 300),
      fileName: String(printer.activeRun.uploadedFileName || printer.activeRun.recipe?.sourceFileName || '').slice(0, 512),
      ...(plan.filamentRouting ? { filamentRouting: plan.filamentRouting } : {}) };
    fdmPrinterUi.receipts.set(key, receipt);
  }
  receipt.phase = 'pending';
  if (!fdmSaveReceipts()) { receipt.phase = 'retry'; fdmSetMessage('fdmPrintersStatus', 'The print request could not be saved. Nothing was started.', 'error'); return; }
  fdmPrinterUi.busyPrinters.add(id); fdmRenderPrinters();
  try {
    const result = await fdmReadResponse(await fetch(`/api/fdm/printers/${encodeURIComponent(id)}/start-uploaded`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ expectedCycle: receipt.cycleId, idempotencyKey: receipt.idempotencyKey,
        runId: receipt.runId, expectedFingerprint: receipt.expectedFingerprint,
        ...(receipt.filamentRouting ? { filamentRouting: receipt.filamentRouting } : {}) }),
    }));
    receipt.phase = 'accepted'; receipt.requestId = result.requestId || null;
    receipt.message = result.message || 'Print requested for the file already on this printer.';
    if (result.printer) fdmPrinterUi.printers = fdmPrinterUi.printers.map(entry => String(entry.id) === id ? result.printer : entry);
    fdmSetMessage('fdmPrintersStatus', receipt.message, 'success');
  } catch (error) {
    if (Number(error.status) >= 400 && Number(error.status) < 500 && !error.data?.requestId && !error.data?.command) {
      fdmPrinterUi.receipts.delete(key); plan.review.stale = true; plan.review.error = `${error.message} Reload the print request.`;
    } else {
      receipt.phase = error.data?.requestId || error.data?.command ? 'accepted' : 'uncertain';
      receipt.message = `Print start was not confirmed: ${error.message} An explicit retry keeps the same request.`;
    }
    fdmSetMessage('fdmPrintersStatus', error.message, 'error');
  } finally { fdmSaveReceipts(); fdmPrinterUi.busyPrinters.delete(id); fdmRenderPrinters(); }
}

function fdmReviewCanSave(review) {
  const recipe = fdmSelectedReviewRecipe(review), target = review?.data?.target;
  const variant = fdmSelectedReviewVariant(review);
  const variantRequired = Array.isArray(target?.variantChoices) && target.variantChoices.length > 0;
  const feed = fdmSelectedReviewFeed(review);
  const inspection = fdmReviewInspection(recipe);
  const h2d = fdmPrinterUi.printers.find(printer => String(printer.id) === String(review?.data?.printerId))?.model === 'H2D';
  const explicitDualRouting = !h2d || Array.isArray(recipe?.extruderMapping) && recipe.extruderMapping.length === inspection?.filamentCount
    && recipe.extruderMapping.every((extruder, index) => [0, 1].includes(extruder)
      && (inspection.filamentDefinitions[index].extruder == null || inspection.filamentDefinitions[index].extruder === extruder));
  return Boolean(target && recipe && Number.isSafeInteger(Number(recipe.quantityPerPlate)) && Number(recipe.quantityPerPlate) > 0
    && Number(target.remaining) > 0 && (Number(recipe.quantityPerPlate) <= Number(target.remaining)
      || fdmRecipeAllowsOverstock(recipe, target)) && review.materialConfirmed === true
    && !target.variantBlockReason && (!variantRequired || variant && Number(variant.remaining) > 0
      && (Number(recipe.quantityPerPlate) <= Number(variant.remaining) || fdmRecipeAllowsOverstock(recipe, target)))
    && inspection && /^PLA(?:[ _-]+BASIC)?$/i.test(String(recipe.material || '')) && explicitDualRouting
    && review.filamentSlotVerified === true
    && (review.mode === 'multi_colour' ? fdmFilamentRoutingReady(review) : review.mode === 'single_colour'
      && !h2d && feed && review.singleColourPlateConfirmed === true && feed.colourHex === review.colourHex && fdmFeedColourName(review, feed) === review.colour)
    && !review.data.canClearOnly && !review.stale);
}

function fdmRenderNextReview(printer) {
  const id = String(printer.id), review = fdmPrinterUi.reviews.get(id), loading = fdmPrinterUi.reviewLoads.has(id);
  const receipt = fdmPrinterUi.receipts.get(fdmCycleKey(printer));
  if (receipt?.phase === 'accepted') return `<section class="fdm-next-review"><h3>Request accepted</h3><p>${fdmEscape(receipt.reviewLabel || receipt.message || 'Waiting for updated printer status.')}</p></section>`;
  if (receipt && receipt.phase !== 'accepted' && receipt.reviewId) {
    return `<section class="fdm-next-review"><h3>Retry the reviewed request</h3><p>${fdmEscape(receipt.reviewLabel || 'The previously reviewed job and colour will be used.')}</p><label class="fdm-next-review__check"><input type="checkbox" data-fdm-review-field="bedClear" data-fdm-review-printer="${fdmEscape(id)}" ${review?.bedClear ? 'checked' : ''} /> I checked the printer again and the bed is clear.</label></section>`;
  }
  const open = `<button type="button" class="fdm-next-review__open" data-fdm-review-open="${fdmEscape(id)}" ${loading ? 'disabled' : ''}>${loading ? 'Loading next request…' : review ? 'Reload next request' : 'Review next job'}</button>`;
  if (!review?.data) return `${open}${review?.error ? `<p class="fdm-printers-status" data-type="error">${fdmEscape(review.error)}</p>` : ''}`;
  const { target, printerBlockReason } = review.data;
  if (!target) return `${open}<section class="fdm-next-review"><h3>No next request</h3><p>No queued FDM request is available. <a href="/fdm_print_queue.html">Open the FDM queue</a> to add work.</p></section>`;
  const recipes = Array.isArray(review.data.recipes) ? review.data.recipes : [], recipe = fdmSelectedReviewRecipe(review);
  const variants = fdmReviewVariants(review), variant = fdmSelectedReviewVariant(review);
  const inspection = fdmReviewInspection(recipe);
  const feeds = fdmReviewFeeds(review), feed = fdmSelectedReviewFeed(review), saving = fdmPrinterUi.reviewSaves.has(id);
  const locked = saving || Boolean(review.reviewId) || fdmPrinterUi.reviewInspections.has(id);
  return `${open}<section class="fdm-next-review" aria-label="Next print review" data-fdm-next-review="${fdmEscape(id)}">
    <h3>Next job: ${fdmEscape(target.sku || target.title || 'Uploaded part')}</h3><p>${fdmEscape(target.remaining)} parts still needed${fdmDebugMarkup(` · Queue request ${fdmEscape(target.queueItemId)}`, 'span')}</p>
    ${fdmReviewSources(target)}
    ${fdmReviewColourProgress(target)}
    ${review.data.canClearOnly ? '<p class="fdm-next-review__warning">Clear the finished plate below first. Its recorded output determines which request and quantity should print next.</p>' : ''}
    ${printerBlockReason ? `<p class="fdm-next-review__warning">${fdmEscape(printerBlockReason)} Recipe and colour can be reviewed while printer setup is completed.</p>` : ''}
    ${review.stale ? '<p class="fdm-next-review__warning">The print request changed. Reload it and review it again.</p>' : ''}
    ${target.variantBlockReason ? `<p class="fdm-next-review__warning">${fdmEscape(target.variantBlockReason)}</p>` : ''}
    ${variants.length ? `<label>1. Choose the ordered variant<select data-fdm-review-field="variantKey" data-fdm-review-printer="${fdmEscape(id)}" ${locked || target.variantBlockReason ? 'disabled' : ''}><option value="">Choose an ordered variant…</option>${variants.map(entry => `<option value="${fdmEscape(entry.key)}" ${entry.key === review.variantKey ? 'selected' : ''} ${Number(entry.remaining) < 1 ? 'disabled' : ''}>${fdmEscape(entry.orderNumber || entry.orderId || '')} · ${fdmEscape(entry.variantTitle || entry.sourceSku || 'Order variant')} · ${fdmEscape(entry.remaining)} still needed</option>`).join('')}</select></label>${variant ? `<p class="fdm-next-review__recipe" ${fdmDebugAttributes()}>${fdmEscape(variant.variantTitle || variant.sourceSku || 'Selected variant')}: ${fdmEscape(variant.required)} ordered · ${fdmEscape(variant.good)} printed · ${fdmEscape(variant.reserved)} reserved · ${fdmEscape(variant.remaining)} still needed${variant.context === 'parent' && (variant.sourceSku || variant.sourceTitle) ? ` · From ${fdmEscape(variant.sourceSku || variant.sourceTitle)}` : ''}</p>` : ''}` : ''}
    <label>${variants.length ? '2' : '1'}. Choose the recipe<select data-fdm-review-field="recipeId" data-fdm-review-printer="${fdmEscape(id)}" ${locked ? 'disabled' : ''}><option value="">Choose a recipe…</option>${recipes.map(entry => `<option value="${fdmEscape(entry.id)}" ${String(entry.id) === String(review.recipeId) ? 'selected' : ''}>${fdmEscape(entry.title || entry.sku || 'Recipe')} · ${fdmEscape(entry.quantityPerPlate)} per plate · ${fdmEscape(entry.material)}</option>`).join('')}</select></label>
    ${!recipes.length ? '<p>A prepared file and recipe are needed before this request can print.</p>' : ''}<button type="button" class="fdm-next-review__setup" data-fdm-review-recipe="${fdmEscape(id)}" ${saving ? 'disabled' : ''}>${recipes.length ? 'Create or adjust recipe' : 'Set up recipe for this part'}</button>
    ${recipe ? `<p class="fdm-next-review__recipe" ${fdmDebugAttributes()}>${fdmEscape(fdmRecipeFileName(recipe))} · Plate ${fdmEscape(recipe.inspection?.preparedFile?.plateIndex ?? recipe.plateIndex)} · ${fdmEscape(recipe.quantityPerPlate)} parts · ${fdmEscape(recipe.nozzleMm)} mm · ${fdmEscape(recipe.material)}</p>${fdmRecipeAllowsOverstock(recipe, target) && Number(recipe.quantityPerPlate) > Math.min(Number(target.remaining), variant ? Number(variant.remaining) : Infinity)
      ? `<p class="print-queue-muted">${fdmEscape(fdmRecipeQuantitySummary(review, recipe))}</p>`
      : Number(recipe.quantityPerPlate) > Number(target.remaining) ? '<p class="fdm-next-review__warning">This plate contains more parts than this request needs. Choose or prepare a smaller plate.</p>' : variant && Number(recipe.quantityPerPlate) > Number(variant.remaining) ? '<p class="fdm-next-review__warning">This plate contains more parts than the selected variant still needs. Choose or prepare a smaller plate.</p>' : ''}` : ''}
    ${recipe ? `<p class="print-queue-muted" ${fdmDebugAttributes()}>${fdmEscape(fdmRecipeFileStatus(recipe))}</p><button type="button" data-fdm-review-inspect="${fdmEscape(id)}" ${locked || fdmPrinterUi.reviewInspections.has(id) ? 'disabled' : ''}>${fdmPrinterUi.reviewInspections.has(id) ? 'Checking for a sliced file…' : inspection ? 'Recheck file and filaments' : 'Find sliced file &amp; read filaments'}</button>${inspection ? `<p>${fdmEscape(inspection.filamentCount)} file filaments found. Choose how this plate should print.</p>` : '<p class="fdm-next-review__warning">Read the prepared file’s filament assignments before confirming a print.</p>'}` : ''}
    <label>Print mode<select data-fdm-review-field="mode" data-fdm-review-printer="${fdmEscape(id)}" ${locked || !inspection ? 'disabled' : ''}><option value="">Choose how to print this file…</option><option value="single_colour" ${review.mode === 'single_colour' ? 'selected' : ''} ${printer.model === 'H2D' ? 'disabled' : ''}>Entire plate in one colour${printer.model === 'H2D' ? ' · Use full file routing on H2D' : ''}</option><option value="multi_colour" ${review.mode === 'multi_colour' ? 'selected' : ''}>Keep file filaments and map each AMS slot</option></select></label>
    ${fdmReviewColourMatch(review)?.message ? `<p class="fdm-next-review__suggestion">${fdmEscape(fdmReviewColourMatch(review).message)}</p>` : ''}
    ${!feeds.length ? '<p class="fdm-next-review__warning">Waiting for verified loaded PLA AMS slots. Load the required filament and reload this request.</p>' : review.mode === 'single_colour' ? `<label>${variants.length ? '3' : '2'}. Choose the AMS slot<select data-fdm-review-field="filamentSlotKey" data-fdm-review-printer="${fdmEscape(id)}" ${locked ? 'disabled' : ''}><option value="">Choose an AMS slot…</option>${feeds.map(entry => `<option value="${fdmEscape(fdmFeedKey(entry))}" ${fdmFeedKey(entry) === review.filamentSlotKey ? 'selected' : ''}>${fdmEscape(fdmFeedLabel(entry))} · ${fdmEscape(entry.name || entry.colourHex)} · ${fdmEscape(entry.material)}${fdmSuggestedReviewFeed(review, entry) ? ' · Suggested colour match' : ''}</option>`).join('')}</select></label>` : ''}
    ${fdmRenderReviewRouting(review, id, locked)}
    ${feed ? `<p class="fdm-next-review__recipe" ${fdmDebugAttributes()}>Selected feed: ${fdmEscape(fdmFeedLabel(feed))} · ${fdmEscape(feed.name || feed.colourHex)} (${fdmEscape(feed.colourHex)}).</p>` : ''}
    ${printer.model === 'H2D' ? `<p class="fdm-next-review__warning">H2D keeps the recipe’s explicit physical extruder for each file filament. Select and verify its current AMS slot in the per-filament review above.</p>${inspection ? `<ul class="fdm-next-review__routing">${inspection.filamentDefinitions.map((definition, index) => `<li>File filament ${fdmEscape(definition.filamentIndex)}: extruder ${fdmEscape(recipe.extruderMapping?.[index] ?? 'not set')}${definition.extruder != null ? ` · File expects extruder ${fdmEscape(definition.extruder)}` : ''}${recipe.filamentSlots?.[index] ? ` · Previous ${fdmEscape(fdmFeedLabel(recipe.filamentSlots[index]))}` : ''}</li>`).join('')}</ul>` : ''}${!Array.isArray(recipe?.extruderMapping) || recipe.extruderMapping.length !== inspection?.filamentCount ? '<p class="fdm-next-review__warning">Edit this recipe and enter its explicit H2D physical extruder mapping.</p>' : ''}` : ''}
    <label class="fdm-next-review__check"><input type="checkbox" data-fdm-review-field="filamentSlotVerified" data-fdm-review-printer="${fdmEscape(id)}" ${review.filamentSlotVerified ? 'checked' : ''} ${locked || (review.mode === 'multi_colour' ? !fdmFilamentRoutingReady(review) : !feed) ? 'disabled' : ''} /> ${review.mode === 'multi_colour' ? 'I checked every file filament’s AMS assignment and its physical loaded spool.' : 'I checked this physical AMS slot and its loaded filament against the ordered colour.'} A suggestion alone is not confirmation.</label>
    ${review.mode === 'single_colour' ? `<label class="fdm-next-review__check"><input type="checkbox" data-fdm-review-field="singleColourPlateConfirmed" data-fdm-review-printer="${fdmEscape(id)}" ${review.singleColourPlateConfirmed ? 'checked' : ''} ${locked ? 'disabled' : ''} /> This entire prepared plate prints in one colour. ${printer.model === 'H2D' ? 'Its explicit H2D routing has been checked.' : 'Every file filament may use the selected AMS slot.'}</label>` : ''}
    <p class="print-queue-muted">Each review prints one recipe plate using the checked filament assignments. Other requests and variants stay separate.</p>
    <label class="fdm-next-review__check"><input type="checkbox" data-fdm-review-field="materialConfirmed" data-fdm-review-printer="${fdmEscape(id)}" ${review.materialConfirmed ? 'checked' : ''} ${locked ? 'disabled' : ''} /> I checked that the loaded ${fdmEscape(recipe?.material || 'material')} and ${review.mode === 'multi_colour' ? 'every filament assignment' : 'selected colour'} match ${variant ? `the ordered ${fdmEscape(variant.variantTitle || variant.sourceSku || 'variant')}` : 'this request'}.</label>
    <button type="button" data-fdm-review-save="${fdmEscape(id)}" ${!fdmReviewCanSave(review) || locked ? 'disabled' : ''}>${saving ? 'Saving review…' : review.reviewId ? 'Recipe and colour confirmed' : 'Confirm recipe and colour'}</button>
    ${review.reviewId ? `<label class="fdm-next-review__check"><input type="checkbox" data-fdm-review-field="bedClear" data-fdm-review-printer="${fdmEscape(id)}" ${review.bedClear ? 'checked' : ''} /> I removed the previous parts and checked the bed is clear.</label><p class="fdm-next-review__ready">Ready for final Clear &amp; Next: ${fdmEscape(target.sku || target.title)}${variant ? ` · ${fdmEscape(variant.variantTitle || variant.sourceSku || 'Selected variant')}` : ''} · ${fdmEscape(recipe?.title)} · ${review.mode === 'multi_colour' ? `${fdmEscape(inspection?.filamentCount)} checked file filament mappings` : `${fdmEscape(review.colour)} ${fdmEscape(recipe?.material)}`} · ${fdmEscape(recipe?.quantityPerPlate)} parts.</p>` : ''}
    ${review.error ? `<p class="fdm-printers-status" data-type="error" role="status">${fdmEscape(review.error)}</p>` : ''}</section>`;
}

async function fdmLoadNextReview(printerId, { preserve = false, background = false } = {}) {
  const id = String(printerId);
  if (fdmMode() !== 'dashboard' || fdmPrinterUi.reviewLoads.has(id) || fdmPrinterUi.reviewSaves.has(id)) return;
  fdmPrinterUi.reviewLoads.add(id); fdmRenderPrinters({ background });
  try {
    const result = await fdmReadResponse(await fetch(`/api/fdm/printers/${encodeURIComponent(id)}/next-review`, {
      headers: { Accept: 'application/json' }, cache: 'no-store',
    }));
    if (!result.review || String(result.review.printerId) !== id) throw new Error('The next request review was incomplete.');
    const previous = fdmPrinterUi.reviews.get(id);
    const oldFingerprint = (fdmAutomaticStart() ? previous?.data?.startNext?.fingerprint : previous?.data?.sendNext?.fingerprint) || previous?.data?.fingerprint;
    const newFingerprint = (fdmAutomaticStart() ? result.review.startNext?.fingerprint : result.review.sendNext?.fingerprint) || result.review.fingerprint;
    if (preserve && previous?.data && oldFingerprint === newFingerprint) {
      const rejected = previous.stale && previous.error;
      previous.data = result.review;
      if (!rejected) {
        previous.error = '';
        if (fdmAutomaticStart()) previous.stale = false;
      }
      return;
    }
    const editing = document.activeElement;
    if (preserve && previous?.data && (previous.stale && !fdmAutomaticStart()
      || editing?.dataset?.fdmReviewField && String(editing.dataset.fdmReviewPrinter) === id)) {
      previous.stale = true; previous.error = 'The next request changed. Reload it before sending.'; return;
    }
    const review = { data: result.review, variantKey: '', recipeId: '', mode: '', filamentRouting: {}, automaticRouting: {}, filamentSlotKey: '', colour: '', colourHex: '',
      filamentSlotVerified: false, singleColourPlateConfirmed: false, materialConfirmed: false,
      bedClear: false, reviewId: null, stale: false, error: '' };
    fdmApplySoleReviewChoices(review);
    fdmPrinterUi.reviews.set(id, review);
  } catch (error) {
    const previous = fdmPrinterUi.reviews.get(id);
    if (!(preserve && previous?.data && previous.stale && previous.error)) {
      fdmPrinterUi.reviews.set(id, { error: error.message, bedClear: false });
    }
  } finally {
    fdmPrinterUi.reviewLoads.delete(id); fdmRenderPrinters({ background });
    if (!background) {
      const status = fdmRefreshedStatus();
      fdmSetMessage('fdmPrintersStatus', status.message, status.type);
    }
  }
}

function fdmChangeReview(printerId, field, value) {
  const id = String(printerId), review = fdmPrinterUi.reviews.get(id) || {};
  if (fdmPrinterUi.reviewSaves.has(id) || fdmPrinterUi.reviewInspections.has(id)) return;
  if (fdmAutomaticStart() && field === 'autoFilamentAll') {
    const printer = fdmPrinterUi.printers.find(entry => String(entry.id) === id);
    if (!printer || fdmPrinterUi.busyPrinters.has(id)) return;
    const plan = fdmAutomaticPlan(printer);
    if (plan.rows.length < 2 || !fdmCommonFilamentChoices(plan.rows).some(feed => fdmFeedKey(feed) === String(value))) return;
    review.automaticRouting = { ...review.automaticRouting,
      ...Object.fromEntries(plan.rows.map(row => [row.filamentIndex, String(value)])) };
    review.singleSpoolOpen = true;
    review.error = ''; fdmPrinterUi.reviews.set(id, review); fdmRenderPrinters(); return;
  }
  const automaticRoute = /^autoFilamentRoute:(\d+)$/.exec(field)?.[1];
  if (fdmAutomaticStart() && automaticRoute) {
    const printer = fdmPrinterUi.printers.find(entry => String(entry.id) === id);
    const row = printer && fdmAutomaticPlan(printer).rows.find(entry => String(entry.filamentIndex) === automaticRoute);
    review.automaticRouting ||= {};
    review.automaticRouting[automaticRoute] = row?.choices.some(feed => fdmFeedKey(feed) === String(value)) ? String(value) : '';
    review.error = ''; fdmPrinterUi.reviews.set(id, review); fdmRenderPrinters(); return;
  }
  if (field === 'bedClear') review.bedClear = value === true;
  else {
    const routeIndex = /^filamentRoute:(\d+)$/.exec(field)?.[1];
    if (review.reviewId || !routeIndex && !['mode', 'variantKey', 'recipeId', 'filamentSlotKey', 'filamentSlotVerified', 'singleColourPlateConfirmed', 'materialConfirmed'].includes(field)) return;
    if (routeIndex) {
      const chosen = fdmReviewFeeds(review).find(entry => fdmFeedKey(entry) === String(value));
      review.filamentRouting ||= {}; review.filamentRouting[routeIndex] = chosen ? fdmFeedKey(chosen) : '';
    }
    else if (field === 'filamentSlotKey') {
      const chosen = fdmReviewFeeds(review).find(entry => fdmFeedKey(entry) === String(value));
      review.filamentSlotKey = chosen ? fdmFeedKey(chosen) : '';
      review.colour = chosen ? fdmFeedColourName(review, chosen) : ''; review.colourHex = chosen?.colourHex || '';
    } else review[field] = ['materialConfirmed', 'filamentSlotVerified', 'singleColourPlateConfirmed'].includes(field) ? value === true : String(value).trim();
    if (field === 'variantKey') { review.recipeId = ''; review.filamentSlotKey = ''; review.colour = ''; review.colourHex = ''; }
    if (['variantKey', 'recipeId'].includes(field)) review.mode = '';
    if (['variantKey', 'recipeId', 'mode'].includes(field)) { review.filamentSlotKey = ''; review.filamentRouting = {}; review.automaticRouting = {}; review.colour = ''; review.colourHex = ''; }
    if (routeIndex || ['variantKey', 'recipeId', 'mode', 'filamentSlotKey'].includes(field)) {
      review.materialConfirmed = false; review.filamentSlotVerified = false; review.singleColourPlateConfirmed = false;
    }
    if (field === 'variantKey') fdmApplySoleReviewChoices(review, { variant: false });
    review.bedClear = false; review.error = '';
  }
  fdmPrinterUi.reviews.set(id, review); fdmRenderPrinters();
}

async function fdmSaveNextReview(printerId) {
  const id = String(printerId), review = fdmPrinterUi.reviews.get(id), recipe = fdmSelectedReviewRecipe(review);
  const feed = fdmSelectedReviewFeed(review);
  if (fdmMode() !== 'dashboard' || !fdmReviewCanSave(review) || fdmPrinterUi.reviewSaves.has(id) || fdmPrinterUi.reviewInspections.has(id) || review.reviewId) return;
  fdmPrinterUi.reviewSaves.add(id); review.error = ''; fdmRenderPrinters();
  try {
    const result = await fdmReadResponse(await fetch(`/api/fdm/printers/${encodeURIComponent(id)}/next-review`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ expectedCycle: review.data.cycleId, expectedFingerprint: review.data.fingerprint,
        queueItemId: review.data.target.queueItemId, componentKey: review.data.target.componentKey,
        ...(review.variantKey ? { variantKey: review.variantKey } : {}),
        recipeId: recipe.id, mode: review.mode, quantity: Number(recipe.quantityPerPlate), filamentSlotVerified: true, materialConfirmed: true,
        ...(review.mode === 'multi_colour' ? { filamentRouting: fdmReviewFilamentRouting(review) }
          : { colour: review.colour, colourHex: review.colourHex, filamentSlot: { amsId: feed.amsId, slotId: feed.slotId }, singleColourPlateConfirmed: true }) }),
    }));
    if (!result.review?.id) throw new Error('The server did not return a saved review. No print was requested.');
    review.reviewId = result.review.id; review.bedClear = false;
  } catch (error) { review.error = error.message; review.reviewId = null; review.bedClear = false; review.stale = error.status === 409; }
  finally { fdmPrinterUi.reviewSaves.delete(id); fdmRenderPrinters(); }
}

function fdmConfigureNextRecipe(printerId) {
  const id = String(printerId), review = fdmPrinterUi.reviews.get(id), recipe = fdmSelectedReviewRecipe(review);
  const printer = fdmPrinterUi.printers.find(entry => String(entry.id) === id);
  const initial = recipe || { compatibleModels: fdmModels.has(printer?.model) ? [printer.model] : [], quantityPerPlate: 1 };
  if (review?.data?.target) fdmOpenRecipe(initial, recipe ? null : review.data.target, id);
}

async function fdmInspectReviewRecipe(printerId) {
  const id = String(printerId), review = fdmPrinterUi.reviews.get(id), recipe = fdmSelectedReviewRecipe(review);
  if (fdmMode() !== 'dashboard' || !recipe?.id || review?.reviewId || fdmPrinterUi.reviewInspections.has(id) || fdmPrinterUi.reviewSaves.has(id)) return;
  fdmPrinterUi.reviewInspections.add(id); review.error = ''; fdmRenderPrinters();
  try {
    const result = await fdmReadResponse(await fetch(`/api/fdm/recipes/${encodeURIComponent(recipe.id)}/inspect`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json' }, body: '{}',
    }));
    if (!fdmReviewInspection({ inspection: result.inspection })) throw new Error('The file did not return complete filament definitions. No print was requested.');
    await fdmLoadNextReview(id);
    fdmSetMessage('fdmPrintersStatus', fdmPrinterUi.debug ? `File filaments read. ${fdmRecipeFileStatus({ inspection: result.inspection })} Review the recipe and its AMS assignments.` : 'File checked. Review its filament slots.', 'success');
  } catch (error) { review.error = error.message; }
  finally { fdmPrinterUi.reviewInspections.delete(id); fdmRenderPrinters(); }
}

function fdmRenderPrinters({ background = false } = {}) {
  fdmReadDebugMode();
  const container = fdmElement('fdmPrinterCards');
  if (!container) return;
  // Keep the iPad's number keyboard and typed value while an operator counts
  // a failed plate. Telemetry still refreshes; every tap rechecks live state.
  const editing = document.activeElement;
  if (background && String(editing?.tagName || '').toUpperCase() === 'SELECT'
    && editing.dataset?.fdmReviewField && container.contains?.(editing)) return;
  if (editing?.dataset?.fdmFailureField && ['text', 'number'].includes(editing.type) && container.contains?.(editing)) {
    const printer = fdmPrinterUi.printers.find(entry => String(entry.id) === editing.dataset.fdmFailurePrinter);
    if (printer && String(printer.cycleId) === editing.dataset.fdmCycle && fdmFailureOpen(printer)) return;
  }
  if (editing?.dataset?.fdmGoodQuantity && container.contains?.(editing)) {
    const printer = fdmPrinterUi.printers.find(entry => String(entry.id) === editing.dataset.fdmGoodQuantity);
    if (printer?.activeRun?.state === 'failed' && String(printer.cycleId) === editing.dataset.fdmCycle
      && !fdmPrinterUi.receipts.has(fdmCycleKey(printer))) return;
  }
  if (editing?.dataset?.fdmReconcileGood && container.contains?.(editing)) {
    const printer = fdmPrinterUi.printers.find(entry => String(entry.id) === editing.dataset.fdmReconcileGood);
    if (printer?.activeRun?.state === 'unknown' && printer.activeRun.id === editing.dataset.fdmRun) return;
  }
  const dashboard = fdmMode() === 'dashboard';
  if (!fdmPrinterUi.printers.length) {
    container.innerHTML = '<div class="fdm-printers-empty">No printers are connected yet. Set up the workshop bridge for your H2S, H2D and X1C. Printer controls appear when their status is available. <a href="/fdm_printer_setup.html">Set up printers</a></div>';
    return;
  }
  const orderedPrinters = fdmPrinterUi.printers.map(printer => ({ printer,
    available: fdmPrinterCapabilities(printer).control.tone === 'ready' }))
    .sort((left, right) => Number(right.available) - Number(left.available));
  container.innerHTML = orderedPrinters.map(({ printer, available }) => {
    const state = fdmPrinterState(printer), control = fdmPrinterControl(printer);
    const receipt = fdmPrinterUi.receipts.get(fdmCycleKey(printer));
    const run = printer.activeRun;
    const displayState = run?.state === 'failed' ? 'failed' : run?.state === 'unknown' ? 'unknown' : run?.state === 'sent' ? 'starting' : state;
    const displayStateLabel = run?.state === 'failed' ? printer.failureBeforeStart === true ? 'Print did not start' : 'Failed'
      : run?.state === 'unknown' ? 'Needs checking' : run?.state === 'sent' ? 'Waiting for confirmation' : state;
    const progress = Number(printer.status?.progress);
    const hasProgress = printer.status?.progress != null && Number.isFinite(progress) && progress >= 0 && progress <= 100;
    const remaining = fdmRemainingTime(printer.status?.remainingSeconds);
    const progressLabel = `${hasProgress ? `${Math.round(progress)}%` : 'Progress unavailable'}${remaining ? ` · about ${remaining} remaining` : ''}`;
    const next = printer.nextJob || printer.nextRun;
    const id = String(printer.id);
    const review = fdmPrinterUi.reviews.get(id);
    const canClearOnly = ['finished', 'failed'].includes(run?.state);
    const reviewReady = Boolean((receipt ? receipt.reviewId : review?.reviewId) && review?.bedClear && !review.stale && !canClearOnly);
    const dispatchReason = !control.enabled ? control.reason : canClearOnly ? 'Clear the finished plate first, then review the next request.' : !reviewReady
      ? 'Review the next request, choose its recipe and colour, then confirm the bed is clear.' : control.reason;
    const owner = String(printer.status?.controllerOwner || '').trim();
    const controllerLabel = printer.status?.controllerAvailable === false
      ? owner ? `Controlled by ${owner} · unavailable to this queue` : 'Printer control unavailable'
      : owner ? `Controlled by ${owner}` : '';
    const partial = printer.activeRun?.state === 'failed' && dashboard ? `<label class="fdm-printer-partial">Good parts from the failed plate (enter 0 if none)<input type="number" min="0" step="1" inputmode="numeric" required placeholder="Enter a quantity" data-fdm-good-quantity="${fdmEscape(id)}" data-fdm-cycle="${fdmEscape(printer.cycleId || '')}" value="${fdmEscape(fdmGoodQuantityValue(printer))}" ${receipt ? 'disabled' : ''} /></label>` : '';
    const reconcile = run?.state === 'unknown' && dashboard ? `<fieldset class="fdm-printer-reconcile"><legend>Check uncertain print</legend><p>Check the actual printer and bed. Confirm whether this job ran; resolving the record will not start another print.</p><label class="fdm-printer-partial">Good parts if the job printed<input type="number" min="0" step="1" inputmode="numeric" data-fdm-reconcile-good="${fdmEscape(id)}" data-fdm-run="${fdmEscape(run.id)}" value="${fdmEscape(fdmPrinterUi.reconcileQuantities.get(run.id) || '')}" placeholder="Enter quantity, including zero" /></label><div class="fdm-reconcile-actions"><button type="button" data-fdm-reconcile="not_started" data-fdm-printer-id="${fdmEscape(id)}" data-fdm-run="${fdmEscape(run.id)}" ${fdmCanReconcile(printer) ? '' : 'disabled'}>It did not start</button><button type="button" data-fdm-reconcile="printed" data-fdm-printer-id="${fdmEscape(id)}" data-fdm-run="${fdmEscape(run.id)}" ${fdmCanReconcile(printer) ? '' : 'disabled'}>It printed</button></div>${fdmCanReconcile(printer) ? '' : '<p>Wait for fresh idle status or the stopped job matching this run before confirming an outcome.</p>'}</fieldset>` : '';
    const capability = fdmPrinterCapabilities(printer);
    const compact = !available && !fdmPrinterNeedsAttention(printer);
    const panelStart = compact ? `<details class="fdm-printer-panel" data-fdm-printer-panel="${fdmEscape(id)}"${fdmPrinterUi.debug || fdmPrinterUi.printerPanels.get(id) === true ? ' open' : ''}><summary class="fdm-printer-panel__summary"><span class="fdm-printer-panel__identity"><strong>${fdmEscape(printer.name || printer.model || 'Printer')}</strong><small>${fdmEscape(printer.model || 'Model not configured')}${fdmDebugMarkup(` · ${fdmEscape(capability.developer.label)}`, 'span')}</small></span><span class="fdm-printer-panel__status">${fdmEscape(capability.control.label)}</span><span class="fdm-printer-panel__state">${fdmEscape(displayStateLabel)}</span><span class="fdm-printer-panel__hint">Details</span></summary><div class="fdm-printer-panel__body">` : '';
    return `<article class="fdm-printer-card${compact ? ' fdm-printer-card--compact' : ''}" data-fdm-printer="${fdmEscape(id)}" data-control="${capability.control.tone}">
      ${panelStart}
      <div class="fdm-printer-card__head"><h2>${fdmEscape(printer.name || printer.model || 'Printer')}</h2><span class="fdm-printer-state" data-state="${displayState}">${fdmEscape(displayStateLabel)}</span></div>
      ${fdmRenderPrinterDiagnostics(printer, controllerLabel, dashboard)}
      ${run || ['printing', 'paused'].includes(state) || next ? `<dl class="fdm-printer-job"><dt>Current job</dt><dd>${fdmEscape(run ? fdmRunTitle(run, { includeVariant: true }) : ['printing', 'paused'].includes(state) ? 'Manual print' : 'No active job')}${run?.retryOfRunId ? '<small class="fdm-failure-retry-note">Retry of failed print</small>' : ''}</dd>${dashboard && !fdmCompactFlow() && next ? `<dt>Next job</dt><dd>${fdmEscape(fdmRunTitle(next))}</dd>` : ''}</dl>` : ''}
      ${(state === 'printing' || state === 'paused') && !['unknown', 'sent'].includes(run?.state) ? `<progress class="fdm-printer-progress" max="100" ${hasProgress ? `value="${progress}"` : ''} aria-label="${fdmEscape(printer.name || printer.model)} print progress"></progress><p class="fdm-printer-progress-text">${fdmEscape(progressLabel)}</p>` : ''}
      ${dashboard ? fdmFailureOpen(printer) ? fdmRenderFailure(printer) : (fdmCompactFlow() ? `${fdmRenderSendNext(printer, partial)}${reconcile}` : `${fdmRenderNextReview(printer)}<div class="fdm-printer-action">${partial}${canClearOnly ? `<label class="fdm-next-review__check"><input type="checkbox" data-fdm-review-field="bedClear" data-fdm-review-printer="${fdmEscape(id)}" ${review?.bedClear ? 'checked' : ''} /> I removed the finished parts and checked the bed is clear.</label><button type="button" data-fdm-clear-finished="${fdmEscape(id)}" data-fdm-cycle="${fdmEscape(printer.cycleId || '')}" ${control.enabled && review?.bedClear && (!receipt || receipt.clearOnly) ? '' : 'disabled'}>${receipt?.clearOnly ? 'RETRY CLEAR FINISHED PLATE' : 'Clear finished plate'}</button><p class="fdm-printer-block">Records the parts from this plate. No next print starts.</p>` : ''}<button type="button" data-fdm-clear-next="${fdmEscape(id)}" data-fdm-cycle="${fdmEscape(printer.cycleId || '')}" ${control.enabled && reviewReady ? '' : 'disabled'}>${control.label}</button>${fdmRenderActionReason(dispatchReason, control.enabled && reviewReady)}<p class="fdm-printer-request" data-type="${receipt?.phase === 'uncertain' || receipt?.phase === 'retry' ? 'error' : 'info'}" role="status">${fdmEscape(receipt?.phase === 'uncertain' || receipt?.phase === 'retry' ? receipt.message || '' : '')}</p></div>${reconcile}`) + fdmRenderFailure(printer) : ''}
      ${dashboard ? fdmDebugMarkup(fdmRenderFailureHistory(printer)) : ''}
      ${compact ? '</div></details>' : ''}
    </article>`;
  }).join('');
  fdmUpdateDebugView();
  if (editing?.type === 'radio' && /^autoFilament/.test(editing.dataset?.fdmReviewField || '')) {
    const replacement = [...document.querySelectorAll('[data-fdm-review-field]')].find(input => input.type === 'radio'
      && input.dataset.fdmReviewPrinter === editing.dataset.fdmReviewPrinter
      && input.dataset.fdmReviewField === editing.dataset.fdmReviewField && input.value === editing.value);
    replacement?.focus?.({ preventScroll: true });
  }
}

function fdmItemIdentity(item) {
  const id = item.queueItemId ?? item.id;
  return id != null ? `queue:${id}:${item.componentKey || 'root'}` : `sku:${item.sku || ''}`;
}

function fdmMissingRecipeParts() {
  return fdmPrinterUi.unconfiguredItems.flatMap(item => Array.isArray(item.components)
    ? item.components.filter(part => !part.isRework && Number(part.remaining) > 0
      && !fdmPrinterUi.recipes.some(recipe => recipe.enabled !== false && (recipe.queueItemId != null
        ? Number(recipe.queueItemId) === Number(part.queueItemId) && part.componentKey === 'root'
        : part.sourceType !== 'custom' && recipe.sku === part.sku)))
      .map(part => ({ ...part, reason: item.reason, ...(part.componentKey === 'root' ? {
        sourceFileUrl: item.sourceFileUrl || item.customFileUrl,
        sourceFileName: item.sourceFileName || item.customFileName,
      } : {}) })) : [item]);
}

function fdmRenderRecipes() {
  const missing = fdmElement('fdmUnconfiguredItems');
  const targets = fdmMissingRecipeParts();
  if (missing) missing.innerHTML = targets.length
    ? `<h3>Queued parts need a recipe</h3>${targets.map(item => `<div class="fdm-recipe-row"><div><strong>${fdmEscape(item.sku || item.title || item.customFileName || 'Uploaded part')}</strong><p>${fdmEscape(item.reason || 'Set a prepared file, quantity per plate and compatible profiles.')}</p></div><button type="button" data-fdm-configure="${fdmEscape(fdmItemIdentity(item))}">Set up recipe</button></div>`).join('')}` : '';
  const list = fdmElement('fdmRecipeList');
  if (list) list.innerHTML = fdmPrinterUi.recipes.length ? fdmPrinterUi.recipes.map(recipe => `<div class="fdm-recipe-row"><div><strong>${fdmEscape(recipe.title || recipe.sku || 'Uploaded part')}</strong><p>${fdmEscape(recipe.quantityPerPlate)} per plate · ${fdmEscape((recipe.compatibleModels || []).join(', '))} · ${fdmEscape(recipe.nozzleMm)} mm · ${fdmEscape(recipe.material)}${recipe.enabled === false ? ' · disabled' : ''}</p><p>${fdmEscape(fdmRecipeFileName(recipe))}</p><p class="print-queue-muted">${fdmEscape(fdmRecipeFileStatus(recipe))}</p></div><div class="fdm-recipe-row-actions"><button type="button" data-fdm-edit-recipe="${fdmEscape(recipe.id)}">Edit</button><button type="button" data-fdm-add-recipe="${fdmEscape(recipe.id)}">Add printer recipe</button></div></div>`).join('') : '<p class="print-queue-muted">No print recipes saved yet. Choose a queued part above to set up its recipe.</p>';
}

function fdmRenderPrinterSetupList() {
  const list = fdmElement('fdmSetupPrinterList');
  if (fdmMode() !== 'setup' || !list) return;
  list.innerHTML = fdmPrinterUi.printers.length ? fdmPrinterUi.printers.map(printer => `<div class="fdm-recipe-row"><div><strong>${fdmEscape(printer.name || printer.id)}</strong><p>${fdmEscape(printer.model || 'Model not configured')} · ${fdmEscape(printer.bridgeId || 'No bridge')} · ${printer.enabled === false ? 'Disabled in this queue' : 'Enabled in this queue'}</p>${fdmRenderCapabilities(printer)}</div><button type="button" data-fdm-edit-printer="${fdmEscape(printer.id)}">Edit printer</button></div>`).join('') : '<p class="print-queue-muted">No printers configured. Add a printer below.</p>';
  if (fdmPrinterUi.setupSelectionLoaded) return;
  fdmPrinterUi.setupSelectionLoaded = true;
  const selectedId = new URL(window.location?.href || 'https://localhost/fdm_printer_setup.html').searchParams.get('printer');
  const selected = selectedId && fdmPrinterUi.printers.find(printer => String(printer.id) === selectedId);
  fdmOpenPrinter(selected || {});
  if (selectedId && !selected) fdmSetMessage('fdmPrinterSetupStatus', 'That printer is no longer configured. Choose a listed printer or add a new one.', 'error');
}

async function fdmRefreshPrinters() {
  const setup = fdmMode() === 'setup';
  if (fdmPrinterUi.refreshBusy || !(setup ? fdmElement('fdmSetupPrinterList') : fdmElement('fdmPrinterCards'))) return;
  fdmPrinterUi.refreshBusy = true;
  const refresh = fdmElement('fdmPrintersRefresh');
  if (refresh) refresh.disabled = true;
  try {
    const data = await fdmReadResponse(await fetch('/api/fdm/printers', { headers: { Accept: 'application/json' }, cache: 'no-store' }));
    fdmPrinterUi.printers = Array.isArray(data.printers) ? data.printers : [];
    fdmPrinterUi.recipes = Array.isArray(data.recipes) ? data.recipes : [];
    fdmPrinterUi.runs = Array.isArray(data.runs) ? data.runs : [];
    fdmPrinterUi.unconfiguredItems = Array.isArray(data.unconfiguredItems) ? data.unconfiguredItems : [];
    fdmPrinterUi.bridges = Array.isArray(data.bridges) ? data.bridges : [];
    for (const [id, review] of fdmPrinterUi.reviews) {
      const printer = fdmPrinterUi.printers.find(entry => String(entry.id) === id);
      if (review.data && (!printer || String(printer.cycleId) !== String(review.data.cycleId))) {
        review.stale = true; review.bedClear = false; review.reviewId = null;
      }
      if (review.data?.filamentFeeds && Array.isArray(printer?.status?.filamentFeeds)) {
        review.data.filamentFeeds = review.data.filamentFeeds.map(feed => {
          const current = printer.status.filamentFeeds.find(entry => entry.amsId === feed.amsId && entry.slotId === feed.slotId);
          return current?.verified === true && current.material === feed.material && current.colourHex === feed.colourHex
            ? { ...feed, verified: true, observedAt: current.observedAt } : { ...feed, verified: false };
        });
      }
    }
    if (fdmElement('fdmBridgeList')) fdmElement('fdmBridgeList').innerHTML = fdmPrinterUi.bridges.filter(bridge => !bridge.revokedAt)
      .map(bridge => `<option value="${fdmEscape(bridge.id)}">${fdmEscape(bridge.name || bridge.id)}</option>`).join('');
    fdmPrinterUi.error = '';
    fdmSetMessage('fdmPrintersUpdated', `Last checked ${new Date().toLocaleTimeString('en-GB')}`);
    const requestStatus = setup ? { message: 'Choose a printer to edit, or add a new printer below.', type: 'info' } : fdmRefreshedStatus();
    fdmSetMessage('fdmPrintersStatus', requestStatus.message, requestStatus.type);
    if (setup) fdmRenderPrinterSetupList();
    else fdmRenderRecipes();
    if (fdmMode() === 'dashboard' && fdmCompactFlow()) await Promise.all(fdmPrinterUi.printers.map(printer =>
      fdmLoadNextReview(String(printer.id), { preserve: true, background: true })));
  } catch (error) {
    fdmPrinterUi.error = error.message;
    fdmSetMessage('fdmPrintersStatus', `Could not refresh printer status: ${error.message}`, 'error');
  } finally {
    fdmPrinterUi.refreshBusy = false;
    if (refresh) refresh.disabled = false;
    if (!setup) fdmRenderPrinters({ background: true });
  }
}

function fdmScheduleRefresh() {
  if (fdmPrinterUi.timer) window.clearTimeout(fdmPrinterUi.timer);
  fdmPrinterUi.timer = window.setTimeout(async () => {
    await fdmRefreshPrinters();
    fdmScheduleRefresh();
  }, document.hidden ? 15000 : 5000);
}

async function fdmClearAndNext(printerId, expectedCycle) {
  if (fdmMode() !== 'dashboard' || fdmPrinterUi.busyPrinters.has(String(printerId))) return;
  const printer = fdmPrinterUi.printers.find(entry => String(entry.id) === String(printerId));
  if (!printer || String(printer.cycleId || '') !== String(expectedCycle || '')) {
    fdmSetMessage('fdmPrintersStatus', 'This printer changed. Check its current card before requesting another job.', 'error'); return;
  }
  const control = fdmPrinterControl(printer);
  if (!control.enabled) { fdmSetMessage('fdmPrintersStatus', control.reason, 'error'); return; }
  const key = fdmCycleKey(printer);
  let receipt = fdmPrinterUi.receipts.get(key);
  const review = fdmPrinterUi.reviews.get(String(printer.id));
  if (!(receipt ? receipt.reviewId : review?.reviewId) || review?.bedClear !== true || review.stale
    || ['finished', 'failed'].includes(printer.activeRun?.state)) {
    fdmSetMessage('fdmPrintersStatus', 'Choose and confirm the recipe and colour, then confirm the printer bed is clear. No print was requested.', 'error'); return;
  }
  if (!receipt) {
    const rawGood = String(fdmGoodQuantityValue(printer)).trim();
    let goodQuantity;
    if (printer.activeRun?.state === 'failed' && !rawGood) {
      fdmSetMessage('fdmPrintersStatus', 'Enter how many good parts were recovered from the failed plate, including zero.', 'error'); return;
    }
    if (rawGood) {
      goodQuantity = Number(rawGood);
      const planned = Number(printer.activeRun?.quantity ?? printer.activeRun?.plannedQuantity ?? printer.activeRun?.quantityPerPlate ?? printer.activeRun?.recipe?.quantityPerPlate);
      if (printer.activeRun?.state !== 'failed' || !/^\d+$/.test(rawGood) || !Number.isSafeInteger(goodQuantity)
        || goodQuantity < 0 || (Number.isSafeInteger(planned) && planned > 0 && goodQuantity > planned)) {
        fdmSetMessage('fdmPrintersStatus', 'Enter a whole number of good parts from this failed plate, no greater than the plate quantity.', 'error'); return;
      }
    }
    if (typeof window.crypto?.randomUUID !== 'function') {
      fdmSetMessage('fdmPrintersStatus', 'This browser cannot create a safe request receipt. Use a current browser over HTTPS.', 'error'); return;
    }
    receipt = { printerId: String(printer.id), cycleId: String(printer.cycleId), idempotencyKey: window.crypto.randomUUID(),
      phase: 'pending', reviewId: review.reviewId,
      reviewLabel: `${review.data?.target?.sku || review.data?.target?.title || 'Print job'}${fdmSelectedReviewVariant(review) ? ` · ${fdmSelectedReviewVariant(review).variantTitle || 'Selected variant'}` : ''} · ${fdmSelectedReviewRecipe(review)?.title || 'Selected recipe'} · ${review.mode === 'multi_colour' ? 'Checked multi-colour file routing' : `${review.colour} · AMS/slot ${review.filamentSlotKey || 'recipe routing'}`} · ${fdmSelectedReviewRecipe(review)?.quantityPerPlate || ''} parts`.slice(0, 500),
      ...(goodQuantity != null ? { goodQuantity } : {}) };
    fdmPrinterUi.receipts.set(key, receipt);
  }
  receipt.phase = 'pending'; receipt.message = '';
  if (!fdmSaveReceipts()) {
    receipt.phase = 'retry'; receipt.message = 'The browser could not save this request receipt. No request was sent.';
    fdmSetMessage('fdmPrintersStatus', receipt.message, 'error'); fdmRenderPrinters(); return;
  }
  fdmPrinterUi.busyPrinters.add(String(printer.id)); fdmRenderPrinters();
  try {
    const data = await fdmReadResponse(await fetch(`/api/fdm/printers/${encodeURIComponent(printer.id)}/clear-next`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ expectedCycle: receipt.cycleId, idempotencyKey: receipt.idempotencyKey,
        reviewId: receipt.reviewId, bedClear: true,
        ...(receipt.goodQuantity != null ? { goodQuantity: receipt.goodQuantity } : {}) }),
    }));
    receipt.phase = 'accepted'; receipt.requestId = data.requestId || null;
    receipt.message = data.message || 'Request accepted. Waiting for the printer to acknowledge it.';
    if (data.printer?.id === printer.id) fdmPrinterUi.printers = fdmPrinterUi.printers.map(entry => entry.id === printer.id ? data.printer : entry);
    fdmSetMessage('fdmPrintersStatus', receipt.message, 'success');
  } catch (error) {
    if (error.data?.code === 'FDM_REVIEW_STALE' && !error.data?.requestId && !error.data?.command) {
      fdmPrinterUi.receipts.delete(key); review.reviewId = null; review.stale = true;
      review.error = `${error.message} Reload the next request and choose its recipe and colour again.`;
      fdmSetMessage('fdmPrintersStatus', review.error, 'error'); return;
    }
    receipt.phase = error.data?.requestId || error.data?.command ? 'accepted'
      : Number(error.status) >= 400 && Number(error.status) < 500 ? 'retry' : 'uncertain';
    receipt.requestId = error.data?.requestId || receipt.requestId || null;
    receipt.message = receipt.phase === 'uncertain'
      ? `The result was not confirmed: ${error.message} Retry uses the same request.` : error.message;
    fdmSetMessage('fdmPrintersStatus', receipt.message, 'error');
  } finally {
    review.bedClear = false; fdmSaveReceipts(); fdmPrinterUi.busyPrinters.delete(String(printer.id)); fdmRenderPrinters();
  }
}

async function fdmClearFinishedPlate(printerId, expectedCycle) {
  const id = String(printerId), printer = fdmPrinterUi.printers.find(entry => String(entry.id) === id);
  if (fdmMode() !== 'dashboard' || !printer || String(printer.cycleId) !== String(expectedCycle)
    || !['finished', 'failed'].includes(printer.activeRun?.state) || !fdmPrinterControl(printer).enabled) return;
  const review = fdmPrinterUi.reviews.get(id);
  if (review?.bedClear !== true) { fdmSetMessage('fdmPrintersStatus', 'Check that the finished parts are removed and the bed is clear.', 'error'); return; }
  const key = fdmCycleKey(printer); let receipt = fdmPrinterUi.receipts.get(key);
  if (receipt && !receipt.clearOnly) return;
  if (!receipt) {
    const raw = String(fdmGoodQuantityValue(printer)).trim(), goodQuantity = raw ? Number(raw) : null;
    const planned = Number(printer.activeRun?.quantity ?? printer.activeRun?.recipe?.quantityPerPlate);
    if (printer.activeRun.state === 'failed' && (!/^\d+$/.test(raw) || !Number.isSafeInteger(goodQuantity)
      || goodQuantity < 0 || !Number.isFinite(planned) || goodQuantity > planned)) {
      fdmSetMessage('fdmPrintersStatus', 'Enter the exact whole number of good parts recovered, including zero.', 'error'); return;
    }
    if (typeof window.crypto?.randomUUID !== 'function') return;
    receipt = { printerId: id, cycleId: String(printer.cycleId), idempotencyKey: window.crypto.randomUUID(),
      phase: 'pending', clearOnly: true, reviewLabel: 'Clear the finished plate only. No next print starts.',
      ...(printer.activeRun.state === 'failed' ? { goodQuantity } : {}) };
    fdmPrinterUi.receipts.set(key, receipt);
  }
  receipt.phase = 'pending'; receipt.message = '';
  if (!fdmSaveReceipts()) { receipt.phase = 'retry'; receipt.message = 'The browser could not save this clearance receipt. No request was sent.'; fdmRenderPrinters(); return; }
  fdmPrinterUi.busyPrinters.add(id); fdmRenderPrinters();
  try {
    const result = await fdmReadResponse(await fetch(`/api/fdm/printers/${encodeURIComponent(id)}/clear-finished`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ expectedCycle: receipt.cycleId, idempotencyKey: receipt.idempotencyKey, bedClear: true,
        ...(receipt.goodQuantity != null ? { goodQuantity: receipt.goodQuantity } : {}) }),
    }));
    receipt.phase = 'accepted'; receipt.requestId = result.requestId || null;
    receipt.message = 'Finished plate recorded. No next print was started. Reload the next request to review it.';
    if (result.printer) fdmPrinterUi.printers = fdmPrinterUi.printers.map(entry => String(entry.id) === id ? result.printer : entry);
    fdmPrinterUi.reviews.delete(id); fdmSetMessage('fdmPrintersStatus', receipt.message, 'success');
  } catch (error) {
    receipt.phase = error.data?.requestId ? 'accepted' : Number(error.status) >= 400 && Number(error.status) < 500 ? 'retry' : 'uncertain';
    receipt.message = `The clearance result was not confirmed: ${error.message} Retry keeps the same clearance request.`;
    fdmSetMessage('fdmPrintersStatus', receipt.message, 'error');
  } finally { if (review) review.bedClear = false; fdmSaveReceipts(); fdmPrinterUi.busyPrinters.delete(id); fdmRenderPrinters(); }
}

async function fdmReconcilePrinter(printerId, runId, resolution) {
  if (fdmMode() !== 'dashboard' || !['not_started', 'printed'].includes(resolution)) return;
  const printer = fdmPrinterUi.printers.find(entry => String(entry.id) === String(printerId));
  if (!printer || printer.activeRun?.id !== runId || !fdmCanReconcile(printer)) return;
  const raw = String(fdmPrinterUi.reconcileQuantities.get(runId) || '').trim();
  const count = resolution === 'not_started' ? 0 : Number(raw);
  const quantity = Number(printer.activeRun.recipe?.quantityPerPlate);
  if (resolution === 'printed' && (!/^\d+$/.test(raw) || !Number.isSafeInteger(count) || count < 0 || count > quantity)) {
    fdmSetMessage('fdmPrintersStatus', 'Enter the exact whole number of good parts recovered, including zero.', 'error'); return;
  }
  const prompt = resolution === 'not_started'
    ? `You checked ${printer.name || printer.model} and confirmed this job never started. No parts will be counted. Record this outcome?`
    : `You checked ${printer.name || printer.model} and confirmed this job printed with ${count} good parts. Record this outcome?`;
  if (!window.confirm(prompt)) return;
  fdmPrinterUi.busyPrinters.add(String(printerId)); fdmRenderPrinters();
  try {
    const data = await fdmReadResponse(await fetch(`/api/fdm/printers/${encodeURIComponent(printerId)}/reconcile`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ runId, resolution, goodQuantity: count }),
    }));
    if (data.printer) fdmPrinterUi.printers = fdmPrinterUi.printers.map(entry => String(entry.id) === String(printerId) ? data.printer : entry);
    fdmSetMessage('fdmPrintersStatus', 'Print outcome recorded. No next job was started. Check the updated card before pressing Clear & Next.', 'success');
  } catch (error) { fdmSetMessage('fdmPrintersStatus', `Could not confirm the print outcome: ${error.message}`, 'error'); }
  finally { fdmPrinterUi.busyPrinters.delete(String(printerId)); fdmRenderPrinters(); }
}

const fdmRecipeFields = {
  id: 'fdmRecipeId', sku: 'fdmRecipeSku', title: 'fdmRecipeTitle', queueItemId: 'fdmRecipeQueueItemId',
  sourceFileUrl: 'fdmRecipeSourceUrl', sourceFileName: 'fdmRecipeSourceName', quantityPerPlate: 'fdmRecipeQuantity',
  nozzleMm: 'fdmRecipeNozzle', material: 'fdmRecipeMaterial', processProfile: 'fdmRecipeProcess',
  filamentProfile: 'fdmRecipeFilament', plateIndex: 'fdmRecipePlate',
};

function fdmRecipeSourceChanged() {
  const input = fdmElement('fdmRecipeSourceUrl');
  if (!input) return;
  const sourceFileUrl = String(input.value || '').trim();
  if (fdmPrinterUi.recipeSourceLookup?.sourceFileUrl === sourceFileUrl) return;
  fdmPrinterUi.recipeSourceVersion += 1;
  fdmPrinterUi.recipeSourceLookup = { sourceFileUrl, status: 'idle' };
  fdmElement('fdmRecipeSourceName').value = '';
  fdmSetMessage('fdmRecipeSourceStatus', sourceFileUrl ? 'File name will be read from Google Drive.' : 'Paste a Google Drive file link.', 'info');
}

async function fdmLookupRecipeSource() {
  fdmRecipeSourceChanged();
  const lookup = fdmPrinterUi.recipeSourceLookup;
  if (!lookup?.sourceFileUrl || ['loading', 'ready'].includes(lookup.status)) return;
  let source;
  try { source = new URL(lookup.sourceFileUrl); } catch (_) { /* Show the same useful link error below. */ }
  if (!source || source.protocol !== 'https:' || source.username || source.password
    || !['drive.google.com', 'docs.google.com'].includes(source.hostname)) {
    lookup.status = 'error';
    fdmSetMessage('fdmRecipeSourceStatus', 'Paste an HTTPS Google Drive file link.', 'error');
    return;
  }
  const version = fdmPrinterUi.recipeSourceVersion;
  const current = () => version === fdmPrinterUi.recipeSourceVersion
    && lookup === fdmPrinterUi.recipeSourceLookup
    && String(fdmElement('fdmRecipeSourceUrl')?.value || '').trim() === lookup.sourceFileUrl;
  lookup.status = 'loading';
  fdmSetMessage('fdmRecipeSourceStatus', 'Reading file name from Google Drive…', 'info');
  try {
    const result = await fdmReadResponse(await fetch('/api/fdm/recipes/source-file', {
      method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ sourceFileUrl: lookup.sourceFileUrl }),
    }));
    if (typeof result.file?.name !== 'string' || !result.file.name.trim()) throw new Error('Google Drive did not return a file name. Check the link and app access.');
    if (!current()) return;
    fdmElement('fdmRecipeSourceName').value = result.file.name;
    lookup.status = 'ready';
    fdmSetMessage('fdmRecipeSourceStatus', 'File name read from Google Drive.', 'success');
  } catch (error) {
    if (!current()) return;
    lookup.status = 'error';
    fdmSetMessage('fdmRecipeSourceStatus', error.message, 'error');
  }
}

function fdmOpenRecipe(recipe = {}, item = null, reviewPrinterId = null) {
  if (fdmPrinterUi.recipeBusy || !fdmElement('fdmRecipeForm')) return;
  const custom = Boolean(item && (item.sourceType === 'custom' || (!item.sku && (item.queueItemId || item.id))));
  const selectedQueueId = custom ? Number(item.queueItemId || item.id) : null;
  if (!recipe.id && (!item || (custom ? !Number.isSafeInteger(selectedQueueId) || selectedQueueId < 1 : !String(item.sku || '').trim()))) {
    fdmSetMessage('fdmRecipeStatus', 'Choose a queued SKU or uploaded file job to set up its recipe.', 'error');
    return;
  }
  if (!recipe.id && typeof window.crypto?.randomUUID !== 'function') {
    fdmSetMessage('fdmRecipeStatus', 'Open the app using its HTTPS address to set up a new recipe.', 'error');
    return;
  }
  fdmPrinterUi.recipeReviewPrinter = reviewPrinterId == null ? null : String(reviewPrinterId);
  const reviewTarget = reviewPrinterId == null ? null : fdmPrinterUi.reviews.get(String(reviewPrinterId))?.data?.target;
  const values = item ? { ...recipe, id: recipe.id || window.crypto.randomUUID(), sku: custom ? '' : String(item.sku).trim().toUpperCase(),
    title: item.title || recipe.title || item.sku || item.customFileName || '', queueItemId: custom ? selectedQueueId : null,
    sourceFileUrl: item.sourceFileUrl || item.customFileUrl || recipe.sourceFileUrl || '',
    sourceFileName: item.sourceFileName || item.customFileName || recipe.sourceFileName || '', plateIndex: recipe.plateIndex || 1 } : recipe;
  const queueItemId = values.queueItemId == null ? null : Number(values.queueItemId);
  const sku = queueItemId ? '' : String(values.sku || '').trim().toUpperCase();
  const display = queueItemId ? values.title || values.sourceFileName || `Uploaded job ${queueItemId}` : sku;
  fdmPrinterUi.recipeIdentity = { id: values.id || '', queueItemId, sku, display };
  fdmPrinterUi.editingMappings = Object.fromEntries(['filamentSlots', 'extruderMapping']
    .filter(field => Array.isArray(values[field])).map(field => [field, JSON.parse(JSON.stringify(values[field]))]));
  fdmPrinterUi.routingRows = Array.from({ length: Math.max(1, values.extruderMapping?.length || 0, values.filamentSlots?.length || 0) }, (_, index) => ({
    extruder: values.extruderMapping?.[index] != null ? String(values.extruderMapping[index]) : '',
    ams: values.filamentSlots?.[index]?.amsId != null ? String(values.filamentSlots[index].amsId) : '',
    tray: values.filamentSlots?.[index]?.slotId != null ? String(values.filamentSlots[index].slotId) : '',
  }));
  for (const [field, id] of Object.entries(fdmRecipeFields)) fdmElement(id).value = values[field]
    ?? (field === 'plateIndex' ? '1' : field === 'nozzleMm' ? '.4' : field === 'material' ? 'PLA Basic'
      : ['processProfile', 'filamentProfile'].includes(field) ? '@workshop-default' : '');
  fdmPrinterUi.recipeSourceVersion += 1;
  fdmPrinterUi.recipeSourceLookup = { sourceFileUrl: String(values.sourceFileUrl || '').trim(), status: 'idle' };
  fdmElement('fdmRecipeSourceName').readOnly = true;
  fdmElement('fdmRecipeSourceName').required = false;
  fdmElement('fdmRecipeSourceName').setAttribute('aria-readonly', 'true');
  fdmSetMessage('fdmRecipeSourceStatus', values.sourceFileUrl
    ? 'File name will be checked in Google Drive when saved.' : 'Paste a Google Drive file link.', 'info');
  if (fdmElement('fdmRecipeAdvanced')) fdmElement('fdmRecipeAdvanced').open = ['processProfile', 'filamentProfile']
    .some(field => values[field] && values[field] !== '@workshop-default');
  fdmElement('fdmRecipeSku').value = display;
  fdmElement('fdmRecipeSku').disabled = false;
  fdmElement('fdmRecipeSku').readOnly = true;
  fdmElement('fdmRecipeSku').setAttribute('aria-readonly', 'true');
  fdmElement('fdmRecipeSku').required = true;
  if (fdmElement('fdmRecipeSkuLabel')) fdmElement('fdmRecipeSkuLabel').textContent = queueItemId ? 'Uploaded file job' : 'Part SKU';
  fdmElement('fdmRecipeEnabled').checked = values.enabled !== false;
  const overstockAllowed = !queueItemId && Boolean(sku);
  if (fdmElement('fdmRecipeAllowOverstock')) {
    fdmElement('fdmRecipeAllowOverstock').disabled = !overstockAllowed;
    fdmElement('fdmRecipeAllowOverstock').checked = overstockAllowed
      && (typeof values.allowOverstock === 'boolean' ? values.allowOverstock : !recipe.id);
  }
  if (fdmElement('fdmRecipeOverstockHelp')) fdmElement('fdmRecipeOverstockHelp').textContent = overstockAllowed
    ? 'A full plate may exceed the remaining order quantity. Extra good parts are recorded as overstock.'
    : 'Uploaded jobs print only their requested quantity; surplus printing is unavailable.';
  if (fdmElement('fdmRecipeRepeatOriented')) fdmElement('fdmRecipeRepeatOriented').checked = values.layoutMode === 'repeat_oriented';
  const selectedModels = Array.isArray(values.compatibleModels) ? values.compatibleModels : [];
  for (const option of document.querySelectorAll('[name="fdmRecipeModel"]')) option.checked = selectedModels.length === 1 && selectedModels[0] === option.value;
  fdmPrinterUi.recipeMappingModel = selectedModels.length === 1 && fdmModels.has(selectedModels[0]) ? selectedModels[0] : null;
  fdmRenderRouting();
  fdmElement('fdmRecipeTarget').hidden = !values.queueItemId && !reviewTarget;
  fdmElement('fdmRecipeTarget').textContent = reviewTarget
    ? `Next request: ${reviewTarget.sku || reviewTarget.title || 'Uploaded part'} · ${reviewTarget.remaining} parts still needed`
    : values.queueItemId ? `Uploaded file job: ${values.title || values.sourceFileName || values.queueItemId}` : '';
  if (fdmElement('fdmRecipeRequestSources')) fdmElement('fdmRecipeRequestSources').innerHTML = reviewTarget ? fdmReviewSources(reviewTarget) : '';
  fdmElement('fdmRecipeEditorTitle').textContent = recipe.id ? 'Edit print recipe' : 'Set up a print recipe';
  fdmElement('fdmRecipeEditor').hidden = false;
  fdmElement('fdmRecipeEditor').open = true;
  fdmSetMessage('fdmRecipeStatus', selectedModels.length > 1 ? 'This recipe covers multiple printer types. Choose the one printer type for this recipe before saving.' : '');
  fdmElement('fdmRecipeEditor').scrollIntoView?.({ block: 'nearest', behavior: 'smooth' });
}

function fdmSyncRecipeModel() {
  const selected = [...document.querySelectorAll('[name="fdmRecipeModel"]')].filter(option => option.checked);
  const model = selected.length === 1 && fdmModels.has(selected[0].value) ? selected[0].value : null;
  if (model !== fdmPrinterUi.recipeMappingModel) {
    fdmPrinterUi.editingMappings = {};
    fdmPrinterUi.routingRows = fdmPrinterUi.routingRows.map(() => ({ extruder: '', ams: '', tray: '' }));
    fdmPrinterUi.recipeMappingModel = model;
  }
}

function fdmRenderRouting() {
  const panel = fdmElement('fdmRecipeRouting'), rows = fdmElement('fdmRecipeRoutingRows');
  if (!panel || !rows) return;
  panel.hidden = ![...document.querySelectorAll('[name="fdmRecipeModel"]')].some(checkbox => checkbox.checked && checkbox.value === 'H2D');
  rows.innerHTML = fdmPrinterUi.routingRows.map((row, index) => `<div class="fdm-routing-row"><strong>Filament ${index + 1}</strong>${[
    ['extruder', 'Extruder ID', 1], ['ams', 'AMS ID', 255], ['tray', 'Tray ID', 255],
  ].map(([field, label, maximum]) => `<input type="number" min="0" max="${maximum}" step="1" inputmode="numeric" data-fdm-routing-index="${index}" data-fdm-routing-field="${field}" aria-label="Filament ${index + 1} ${label}" value="${fdmEscape(row[field])}" />`).join('')}</div>`).join('');
  if (fdmElement('fdmRecipeRoutingAdd')) fdmElement('fdmRecipeRoutingAdd').disabled = fdmPrinterUi.routingRows.length >= 16;
  if (fdmElement('fdmRecipeRoutingRemove')) fdmElement('fdmRecipeRoutingRemove').disabled = fdmPrinterUi.routingRows.length <= 1;
}

function fdmRoutingPayload(models) {
  if (!models.includes('H2D')) return fdmPrinterUi.editingMappings;
  const rows = fdmPrinterUi.routingRows;
  const integer = (value, maximum) => /^\d+$/.test(value) && Number.isSafeInteger(Number(value)) && Number(value) <= maximum;
  if (!rows.length || rows.length > 16 || rows.some(row => !integer(row.extruder, 1))) {
    throw new Error('For H2D, enter an explicit physical extruder for every filament in the prepared file.');
  }
  const savedSlots = rows.some(row => row.ams !== '' || row.tray !== '');
  if (savedSlots && rows.some(row => !integer(row.ams, 255) || !integer(row.tray, 255))) {
    throw new Error('Complete every previous AMS and tray default, or leave all of them blank. Current slots are chosen during print review.');
  }
  return { extruderMapping: rows.map(row => Number(row.extruder)),
    ...(savedSlots ? { filamentSlots: rows.map(row => ({ amsId: Number(row.ams), slotId: Number(row.tray) })) } : {}) };
}

function fdmRecipePayload() {
  fdmRecipeSourceChanged();
  const values = Object.fromEntries(Object.entries(fdmRecipeFields).map(([field, id]) => [field, String(fdmElement(id).value || '').trim()]));
  const compatibleModels = [...document.querySelectorAll('[name="fdmRecipeModel"]')].filter(element => element.checked).map(element => element.value);
  const queueItemId = values.queueItemId ? Number(values.queueItemId) : null;
  const identity = fdmPrinterUi.recipeIdentity;
  const quantityPerPlate = Number(values.quantityPerPlate), nozzleMm = Number(values.nozzleMm), plateIndex = Number(values.plateIndex);
  if (!identity || (!identity.sku && !identity.queueItemId)) throw new Error('Choose a queued SKU or uploaded file job to set up its recipe.');
  if (values.id !== identity.id || queueItemId !== identity.queueItemId || values.sku !== identity.display) throw new Error('The selected recipe part cannot be changed. Choose the part from the queue instead.');
  if (!values.title || !values.sourceFileUrl) throw new Error('Enter the recipe title and prepared file link.');
  let source;
  try { source = new URL(values.sourceFileUrl); } catch (_) { throw new Error('Enter a valid HTTPS link to the prepared file.'); }
  if (source.protocol !== 'https:' || source.username || source.password) throw new Error('Use an HTTPS file link without sign-in credentials in the address.');
  if (!Number.isSafeInteger(quantityPerPlate) || quantityPerPlate < 1 || quantityPerPlate > 1000) throw new Error('Enter between 1 and 1,000 whole parts per plate.');
  if (compatibleModels.length !== 1 || !fdmModels.has(compatibleModels[0])) throw new Error('Choose one printer type for this recipe.');
  fdmSyncRecipeModel();
  if (!Number.isFinite(nozzleMm) || nozzleMm < .1 || nozzleMm > 2 || !values.material) throw new Error('Choose the nozzle diameter and material explicitly.');
  if (!values.processProfile || !values.filamentProfile) throw new Error('Enter the process and filament profiles to apply.');
  if (!Number.isSafeInteger(plateIndex) || plateIndex < 1 || plateIndex > 100) throw new Error('Choose a plate number from 1 to 100 in the prepared file.');
  const layoutMode = fdmElement('fdmRecipeRepeatOriented')?.checked ? 'repeat_oriented' : 'saved_plate';
  if (layoutMode === 'repeat_oriented' && (plateIndex !== 1 || values.sourceFileName
    && (!/\.3mf$/i.test(values.sourceFileName) || /\.gcode\.3mf$/i.test(values.sourceFileName)))) {
    throw new Error('Arranged copies need an unsliced oriented 3MF on plate 1. Use the saved layout for sliced files.');
  }
  return { ...(identity.id ? { id: identity.id } : {}), ...(identity.queueItemId ? { queueItemId: identity.queueItemId } : { sku: identity.sku }),
    title: values.title, sourceFileUrl: source.toString(), sourceFileName: values.sourceFileName,
    quantityPerPlate, compatibleModels, nozzleMm, material: values.material,
    processProfile: values.processProfile, filamentProfile: values.filamentProfile,
    plateIndex, enabled: fdmElement('fdmRecipeEnabled').checked,
    allowOverstock: !identity.queueItemId && Boolean(identity.sku) && fdmElement('fdmRecipeAllowOverstock')?.checked === true,
    layoutMode,
    ...fdmRoutingPayload(compatibleModels) };
}

async function fdmSaveRecipe(event) {
  event?.preventDefault();
  if (fdmPrinterUi.recipeBusy) return;
  let payload;
  try { payload = fdmRecipePayload(); }
  catch (error) { fdmSetMessage('fdmRecipeStatus', error.message, 'error'); return; }
  fdmPrinterUi.recipeBusy = true;
  fdmElement('fdmRecipeSave').disabled = true;
  fdmElement('fdmRecipeForm').setAttribute('aria-busy', 'true');
  try {
    const saved = await fdmReadResponse(await fetch('/api/fdm/recipes', { method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' }, body: JSON.stringify(payload) }));
    if (typeof saved.recipe?.sourceFileName === 'string'
      && String(fdmElement('fdmRecipeSourceUrl').value || '').trim() === payload.sourceFileUrl) {
      fdmElement('fdmRecipeSourceName').value = saved.recipe.sourceFileName;
      fdmPrinterUi.recipeSourceVersion += 1;
      fdmPrinterUi.recipeSourceLookup = { sourceFileUrl: payload.sourceFileUrl, status: 'ready' };
      fdmSetMessage('fdmRecipeSourceStatus', 'File name read from Google Drive.', 'success');
    }
    for (const review of fdmPrinterUi.reviews.values()) {
      const offered = [...(review.data?.recipes || []), ...(review.data?.sendNext?.recipes || []), ...(review.data?.startNext?.recipes || [])];
      if (String(review.recipeId || '') !== String(payload.id) && !offered.some(recipe => String(recipe.id) === String(payload.id))) continue;
      review.reviewId = null; review.bedClear = false; review.stale = true;
      review.filamentSlotVerified = false; review.materialConfirmed = false; review.singleColourPlateConfirmed = false;
      review.filamentRouting = {}; review.automaticRouting = {};
      review.error = 'A print recipe changed. Reload this request and check its updated file before printing.';
    }
    await fdmRefreshPrinters();
    if (fdmPrinterUi.recipeReviewPrinter) await fdmLoadNextReview(fdmPrinterUi.recipeReviewPrinter);
    fdmSetMessage('fdmRecipeStatus', `Recipe saved.${fdmPrinterUi.recipeReviewPrinter ? ' Return to the next request and choose its recipe and colour.' : ''} Printing still waits for an operator to press Clear & Next.`, 'success');
  } catch (error) { fdmSetMessage('fdmRecipeStatus', error.message, 'error'); }
  finally {
    fdmPrinterUi.recipeBusy = false; fdmElement('fdmRecipeSave').disabled = false;
    fdmElement('fdmRecipeForm').setAttribute('aria-busy', 'false');
  }
}

function fdmOpenPrinter(printer = {}) {
  if (fdmMode() !== 'setup' || fdmPrinterUi.printerSaveBusy || !fdmElement('fdmPrinterForm')) return;
  const bridgeId = printer.bridgeId || fdmElement('fdmPrinterBridgeId').value || '';
  for (const [field, id] of Object.entries({ id: 'fdmPrinterId', name: 'fdmPrinterName', model: 'fdmPrinterModel',
    nozzleMm: 'fdmPrinterNozzle', material: 'fdmPrinterMaterial', bridgeId: 'fdmPrinterBridgeId' })) {
    fdmElement(id).value = printer[field] ?? (field === 'nozzleMm' ? '.4' : field === 'material' ? 'PLA Basic' : field === 'bridgeId' ? bridgeId : '');
  }
  fdmElement('fdmPrinterId').readOnly = Boolean(printer.id);
  fdmElement('fdmPrinterEnabled').checked = printer.enabled !== false;
  fdmSetMessage('fdmPrinterSetupStatus', '');
  fdmElement('fdmPrinterSetup')?.scrollIntoView?.({ block: 'nearest', behavior: 'smooth' });
}

function fdmPublicId(value, label) {
  const id = String(value || '').trim();
  if (!/^[A-Za-z0-9][A-Za-z0-9._:@-]{0,199}$/.test(id)) throw new Error(`Enter a ${label} using letters, digits, dots, dashes or underscores.`);
  return id;
}

async function fdmSavePrinter(event) {
  event?.preventDefault();
  if (fdmMode() !== 'setup' || fdmPrinterUi.printerSaveBusy) return;
  let payload;
  try {
    const id = fdmPublicId(fdmElement('fdmPrinterId').value, 'printer ID');
    const bridgeId = fdmPublicId(fdmElement('fdmPrinterBridgeId').value, 'bridge ID');
    const model = fdmElement('fdmPrinterModel').value;
    const name = String(fdmElement('fdmPrinterName').value || '').trim();
    const nozzleMm = Number(fdmElement('fdmPrinterNozzle').value);
    const material = String(fdmElement('fdmPrinterMaterial').value || '').trim();
    if (!fdmModels.has(model) || !name) throw new Error('Choose an H2S, H2D or X1C and enter its workshop name.');
    if (!Number.isFinite(nozzleMm) || nozzleMm < .1 || nozzleMm > 2 || !material) throw new Error('Enter the fitted nozzle diameter and material.');
    payload = { id, name, model, bridgeId, nozzleMm, material, enabled: fdmElement('fdmPrinterEnabled').checked };
  } catch (error) { fdmSetMessage('fdmPrinterSetupStatus', error.message, 'error'); return; }
  fdmPrinterUi.printerSaveBusy = true; fdmElement('fdmPrinterSave').disabled = true;
  fdmElement('fdmPrinterForm').setAttribute('aria-busy', 'true');
  try {
    await fdmReadResponse(await fetch('/api/fdm/printers', { method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' }, body: JSON.stringify(payload) }));
    await fdmRefreshPrinters();
    fdmSetMessage('fdmPrinterSetupStatus', 'Printer settings saved. The workshop bridge must confirm the actual printer status before printing.', 'success');
  } catch (error) { fdmSetMessage('fdmPrinterSetupStatus', error.message, 'error'); }
  finally {
    fdmPrinterUi.printerSaveBusy = false; fdmElement('fdmPrinterSave').disabled = false;
    fdmElement('fdmPrinterForm').setAttribute('aria-busy', 'false');
  }
}

async function fdmCreateBridge(event) {
  event?.preventDefault();
  if (fdmMode() !== 'setup' || fdmPrinterUi.bridgeSaveBusy) return;
  let payload;
  try {
    const id = fdmPublicId(fdmElement('fdmBridgeId').value, 'bridge ID');
    const name = String(fdmElement('fdmBridgeName').value || '').trim();
    if (!name) throw new Error('Enter a name for the workshop bridge.');
    payload = { id, name };
  } catch (error) { fdmSetMessage('fdmBridgeStatus', error.message, 'error'); return; }
  fdmPrinterUi.bridgeSaveBusy = true; fdmElement('fdmBridgeCreate').disabled = true;
  fdmElement('fdmBridgeToken').value = ''; fdmElement('fdmBridgeTokenResult').hidden = true;
  fdmElement('fdmBridgeForm').setAttribute('aria-busy', 'true');
  try {
    const data = await fdmReadResponse(await fetch('/api/fdm/bridges', { method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' }, body: JSON.stringify(payload) }));
    const id = data.bridgeId || data.bridge?.id;
    if (typeof data.token !== 'string' || !data.token || !id) throw new Error('The server did not return a complete bridge pairing token.');
    // The one-time token remains in this field only: never in local storage,
    // status messages, HTML attributes or a printer configuration payload.
    fdmElement('fdmBridgeToken').value = data.token;
    fdmElement('fdmBridgeTokenResult').hidden = false;
    if (!fdmElement('fdmPrinterBridgeId').value) fdmElement('fdmPrinterBridgeId').value = id;
    fdmSetMessage('fdmBridgeStatus', `Token created for ${id}. Copy it to the workshop Mac's bridge configuration.`, 'success');
    await fdmRefreshPrinters();
  } catch (error) { fdmSetMessage('fdmBridgeStatus', error.message, 'error'); }
  finally {
    fdmPrinterUi.bridgeSaveBusy = false; fdmElement('fdmBridgeCreate').disabled = false;
    fdmElement('fdmBridgeForm').setAttribute('aria-busy', 'false');
  }
}

async function fdmCopyBridgeToken() {
  const field = fdmElement('fdmBridgeToken');
  if (!field?.value) return;
  try {
    if (typeof window.navigator?.clipboard?.writeText !== 'function') throw new Error('Clipboard unavailable');
    await window.navigator.clipboard.writeText(field.value);
    fdmSetMessage('fdmBridgeStatus', 'Pairing token copied. Keep it with the bridge configuration on the workshop Mac.', 'success');
  } catch (_) {
    field.focus?.(); field.select?.();
    fdmSetMessage('fdmBridgeStatus', 'Automatic copy was unavailable. Copy the selected token from the field.', 'error');
  }
}

function fdmClearBridgeToken() {
  fdmElement('fdmBridgeToken').value = '';
  fdmElement('fdmBridgeTokenResult').hidden = true;
  fdmSetMessage('fdmBridgeStatus', 'Token hidden. It is not saved in browser storage.');
}

function fdmInitializePrinterSetup() {
  if (!fdmElement('fdmSetupPrinterList')) return;
  fdmElement('fdmPrintersRefresh')?.addEventListener('click', () => fdmRefreshPrinters());
  fdmElement('fdmSetupPrinterList').addEventListener('click', event => {
    const button = event.target.closest('[data-fdm-edit-printer]');
    const printer = button && fdmPrinterUi.printers.find(entry => String(entry.id) === button.dataset.fdmEditPrinter);
    if (printer) fdmOpenPrinter(printer);
  });
  fdmElement('fdmPrinterNew')?.addEventListener('click', () => fdmOpenPrinter());
  fdmElement('fdmPrinterForm')?.addEventListener('submit', fdmSavePrinter);
  fdmElement('fdmBridgeForm')?.addEventListener('submit', fdmCreateBridge);
  fdmElement('fdmBridgeTokenCopy')?.addEventListener('click', fdmCopyBridgeToken);
  fdmElement('fdmBridgeTokenClear')?.addEventListener('click', fdmClearBridgeToken);
  fdmRefreshPrinters();
  fdmScheduleRefresh();
}

function fdmAddPrinterRecipe(recipe) {
  if (!recipe || (!recipe.sku && !recipe.queueItemId)) return;
  const item = recipe.queueItemId ? { ...recipe, sourceType: 'custom' } : { ...recipe, sourceType: 'catalog' };
  fdmOpenRecipe({ ...recipe, id: '', compatibleModels: [] }, item);
}

function fdmInitializePrinters() {
  if (fdmMode() === 'setup') { fdmInitializePrinterSetup(); return; }
  if (!fdmElement('fdmPrinterCards')) return;
  fdmInitializeDebugMode();
  fdmReadReceipts();
  fdmElement('fdmPrintersRefresh')?.addEventListener('click', () => fdmRefreshPrinters());
  fdmElement('fdmPrinterCards').addEventListener('toggle', fdmRememberPrinterPanel, true);
  fdmElement('fdmPrinterCards').addEventListener('click', event => {
    const failureAction = event.target.closest('[data-fdm-failure-action]');
    if (failureAction && !failureAction.disabled) {
      fdmReportFailure(failureAction.dataset.fdmFailurePrinter, failureAction.dataset.fdmCycle,
        failureAction.dataset.fdmFailureAction, failureAction.dataset.fdmFailureClear === 'true');
      return;
    }
    const failureOpen = event.target.closest('[data-fdm-failure-open]');
    if (failureOpen && !failureOpen.disabled) {
      const printer = fdmPrinterUi.printers.find(entry => String(entry.id) === failureOpen.dataset.fdmFailureOpen);
      if (printer && fdmCanReportFailure(printer)) { fdmFailureForm(printer).open = true; fdmRenderPrinters(); }
      return;
    }
    const failureCancel = event.target.closest('[data-fdm-failure-cancel]');
    if (failureCancel && !failureCancel.disabled) {
      const printer = fdmPrinterUi.printers.find(entry => String(entry.id) === failureCancel.dataset.fdmFailureCancel);
      if (printer && !fdmFailureReceipt(printer)) { fdmFailureForm(printer).open = false; fdmRenderPrinters(); }
      return;
    }
    const uploaded = event.target.closest('[data-fdm-start-uploaded]');
    if (uploaded && !uploaded.disabled) { fdmStartUploadedJob(uploaded.dataset.fdmStartUploaded, uploaded.dataset.fdmCycle); return; }
    const sendNext = event.target.closest('[data-fdm-send-next]');
    if (sendNext && !sendNext.disabled) { fdmSendNextToPrinter(sendNext.dataset.fdmSendNext, sendNext.dataset.fdmCycle); return; }
    const inspect = event.target.closest('[data-fdm-review-inspect]');
    if (inspect && !inspect.disabled) { fdmInspectReviewRecipe(inspect.dataset.fdmReviewInspect); return; }
    const clearFinished = event.target.closest('[data-fdm-clear-finished]');
    if (clearFinished && !clearFinished.disabled) { fdmClearFinishedPlate(clearFinished.dataset.fdmClearFinished, clearFinished.dataset.fdmCycle); return; }
    const reviewOpen = event.target.closest('[data-fdm-review-open]');
    if (reviewOpen && !reviewOpen.disabled) { fdmLoadNextReview(reviewOpen.dataset.fdmReviewOpen); return; }
    const reviewSave = event.target.closest('[data-fdm-review-save]');
    if (reviewSave && !reviewSave.disabled) { fdmSaveNextReview(reviewSave.dataset.fdmReviewSave); return; }
    const recipeSetup = event.target.closest('[data-fdm-review-recipe]');
    if (recipeSetup && !recipeSetup.disabled) {
      fdmConfigureNextRecipe(recipeSetup.dataset.fdmReviewRecipe);
      return;
    }
    const reconcile = event.target.closest('[data-fdm-reconcile]');
    if (reconcile && !reconcile.disabled) {
      fdmReconcilePrinter(reconcile.dataset.fdmPrinterId, reconcile.dataset.fdmRun, reconcile.dataset.fdmReconcile);
      return;
    }
    const button = event.target.closest('[data-fdm-clear-next]');
    if (!button || button.disabled) return;
    fdmClearAndNext(button.dataset.fdmClearNext, button.dataset.fdmCycle);
  });
  fdmElement('fdmPrinterCards').addEventListener('input', event => {
    const failure = event.target.closest('[data-fdm-failure-field]');
    if (failure) {
      const printer = fdmPrinterUi.printers.find(entry => String(entry.id) === failure.dataset.fdmFailurePrinter);
      if (printer && String(printer.cycleId) === failure.dataset.fdmCycle && !fdmFailureReceipt(printer)) {
        const form = fdmFailureForm(printer), field = failure.dataset.fdmFailureField;
        if (['goodQuantity', 'reason'].includes(field)) form[field] = failure.value;
      }
      return;
    }
    const recovered = event.target.closest('[data-fdm-reconcile-good]');
    if (recovered) { fdmPrinterUi.reconcileQuantities.set(recovered.dataset.fdmRun, recovered.value); return; }
    const input = event.target.closest('[data-fdm-good-quantity]');
    if (!input) return;
    const printer = fdmPrinterUi.printers.find(entry => String(entry.id) === input.dataset.fdmGoodQuantity);
    if (printer && String(printer.cycleId) === input.dataset.fdmCycle) fdmPrinterUi.goodQuantities.set(fdmCycleKey(printer), input.value);
  });
  fdmElement('fdmPrinterCards').addEventListener('change', event => {
    const failure = event.target.closest('[data-fdm-failure-field]');
    if (failure) {
      const printer = fdmPrinterUi.printers.find(entry => String(entry.id) === failure.dataset.fdmFailurePrinter);
      if (printer && String(printer.cycleId) === failure.dataset.fdmCycle && !fdmFailureReceipt(printer)) {
        const field = failure.dataset.fdmFailureField;
        if (['bedClear', 'allowSurplus'].includes(field)) fdmFailureForm(printer)[field] = failure.checked === true;
        fdmRenderPrinters();
      }
      return;
    }
    const input = event.target.closest('[data-fdm-review-field]');
    if (input) fdmChangeReview(input.dataset.fdmReviewPrinter, input.dataset.fdmReviewField,
      input.type === 'checkbox' ? input.checked : input.value);
  });
  fdmElement('fdmPrinterCards').addEventListener('focusout', event => {
    if (event.target.closest('[data-fdm-good-quantity], [data-fdm-failure-field]')) window.setTimeout(fdmRenderPrinters, 0);
  });
  fdmElement('fdmRecipeCancel')?.addEventListener('click', () => {
    if (!fdmPrinterUi.recipeBusy) {
      fdmElement('fdmRecipeEditor').open = false; fdmElement('fdmRecipeEditor').hidden = true;
      fdmPrinterUi.recipeIdentity = null; fdmPrinterUi.recipeSourceVersion += 1; fdmPrinterUi.recipeSourceLookup = null;
    }
  });
  fdmElement('fdmRecipeSourceUrl')?.addEventListener('input', fdmRecipeSourceChanged);
  fdmElement('fdmRecipeSourceUrl')?.addEventListener('change', () => fdmLookupRecipeSource());
  fdmElement('fdmRecipeSourceUrl')?.addEventListener('blur', () => fdmLookupRecipeSource());
  fdmElement('fdmRecipeForm')?.addEventListener('submit', fdmSaveRecipe);
  fdmElement('fdmRecipeForm')?.addEventListener('change', event => {
    if (event.target.name === 'fdmRecipeModel') { fdmSyncRecipeModel(); fdmRenderRouting(); }
  });
  fdmElement('fdmRecipeRoutingRows')?.addEventListener('input', event => {
    const input = event.target.closest('[data-fdm-routing-index]');
    const row = input && fdmPrinterUi.routingRows[Number(input.dataset.fdmRoutingIndex)];
    if (row && ['extruder', 'ams', 'tray'].includes(input.dataset.fdmRoutingField)) row[input.dataset.fdmRoutingField] = input.value;
  });
  fdmElement('fdmRecipeRoutingAdd')?.addEventListener('click', () => {
    if (fdmPrinterUi.routingRows.length < 16) { fdmPrinterUi.routingRows.push({ extruder: '', ams: '', tray: '' }); fdmRenderRouting(); }
  });
  fdmElement('fdmRecipeRoutingRemove')?.addEventListener('click', () => {
    if (fdmPrinterUi.routingRows.length > 1) { fdmPrinterUi.routingRows.pop(); fdmRenderRouting(); }
  });
  fdmElement('fdmUnconfiguredItems')?.addEventListener('click', event => {
    const button = event.target.closest('[data-fdm-configure]');
    const item = button && fdmMissingRecipeParts().find(entry => fdmItemIdentity(entry) === button.dataset.fdmConfigure);
    if (item) fdmOpenRecipe({}, item);
  });
  fdmElement('fdmRecipeList')?.addEventListener('click', event => {
    const add = event.target.closest('[data-fdm-add-recipe]');
    if (add) {
      fdmAddPrinterRecipe(fdmPrinterUi.recipes.find(entry => String(entry.id) === add.dataset.fdmAddRecipe));
      return;
    }
    const button = event.target.closest('[data-fdm-edit-recipe]');
    const recipe = button && fdmPrinterUi.recipes.find(entry => String(entry.id) === button.dataset.fdmEditRecipe);
    if (recipe) fdmOpenRecipe(recipe);
  });
  fdmRefreshPrinters();
  fdmScheduleRefresh();
}

document.addEventListener('DOMContentLoaded', fdmInitializePrinters);
