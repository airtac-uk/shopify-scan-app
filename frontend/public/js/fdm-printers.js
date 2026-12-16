const fdmPrinterUi = {
  printers: [], recipes: [], runs: [], unconfiguredItems: [], bridges: [],
  error: '', refreshBusy: false, recipeBusy: false, timer: null,
  busyPrinters: new Set(), receipts: new Map(), goodQuantities: new Map(),
  editingMappings: {}, routingRows: [], printerSaveBusy: false, bridgeSaveBusy: false, reconcileQuantities: new Map(),
};
const fdmReceiptStorage = 'fdmPrinters.clearNext.v1';
const fdmKnownStates = new Set(['idle', 'printing', 'paused', 'finished', 'failed', 'offline']);
const fdmModels = new Set(['H2S', 'H2D', 'X1C']);
const fdmElement = id => document.getElementById(id);
const fdmEscape = value => String(value ?? '').replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[char]));
const fdmMode = () => document.body?.dataset.fdmPrintersMode || document.querySelector('[data-fdm-printers-mode]')?.dataset.fdmPrintersMode || 'summary';
const fdmCycleKey = printer => JSON.stringify([String(printer.id), String(printer.cycleId || '')]);

function fdmSetMessage(id, message, type = 'info') {
  const element = fdmElement(id);
  if (element) { element.textContent = message; element.dataset.type = type; }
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
      fdmPrinterUi.receipts.set(JSON.stringify([saved.printerId, saved.cycleId]), saved);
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

function fdmControllerBlock(printer) {
  if (printer.status?.controllerAvailable !== false) return null;
  const owner = String(printer.status.controllerOwner || '').trim();
  return owner ? `${owner} currently controls this printer. Finish its work there before using this queue.`
    : 'Shared printer control is unavailable. Wait for the workshop controller to make it available.';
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

function fdmRunTitle(run) {
  if (!run) return 'No active job';
  const title = run.title || run.sku || run.sourceFileName || run.recipe?.title || 'Print job';
  const quantity = Number(run.quantity ?? run.plannedQuantity ?? run.quantityPerPlate ?? run.recipe?.quantityPerPlate);
  return `${title}${Number.isSafeInteger(quantity) && quantity > 0 ? ` · ${quantity} parts` : ''}`;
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

function fdmRenderPrinters() {
  const container = fdmElement('fdmPrinterCards');
  if (!container) return;
  // Keep the iPad's number keyboard and typed value while an operator counts
  // a failed plate. Telemetry still refreshes; every tap rechecks live state.
  const editing = document.activeElement;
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
    container.innerHTML = `<div class="fdm-printers-empty">No printers are connected yet. Set up the workshop bridge for your H2S, H2D and X1C. Printer controls appear when their status is available. <a href="${fdmMode() === 'dashboard' ? '#fdmPrinterSetup' : '/fdm_printers.html#fdmPrinterSetup'}">Set up printers</a></div>`;
    return;
  }
  container.innerHTML = fdmPrinterUi.printers.map(printer => {
    const state = fdmPrinterState(printer), control = fdmPrinterControl(printer);
    const receipt = fdmPrinterUi.receipts.get(fdmCycleKey(printer));
    const run = printer.activeRun;
    const progress = Number(printer.status?.progress);
    const hasProgress = printer.status?.progress != null && Number.isFinite(progress) && progress >= 0 && progress <= 100;
    const remaining = Number(printer.status?.remainingSeconds);
    const progressLabel = `${hasProgress ? `${Math.round(progress)}%` : 'Progress unavailable'}${Number.isFinite(remaining) && remaining > 0 ? ` · about ${Math.ceil(remaining / 60)} min remaining` : ''}`;
    const next = printer.nextJob || printer.nextRun;
    const id = String(printer.id);
    const owner = String(printer.status?.controllerOwner || '').trim();
    const controllerLabel = printer.status?.controllerAvailable === false
      ? owner ? `Controlled by ${owner} · unavailable to this queue` : 'Printer control unavailable'
      : owner ? `Controlled by ${owner}` : printer.status?.controllerAvailable === true ? 'Printer control available' : '';
    const partial = printer.activeRun?.state === 'failed' && dashboard ? `<label class="fdm-printer-partial">Good parts from the failed plate (enter 0 if none)<input type="number" min="0" step="1" inputmode="numeric" required placeholder="Enter a quantity" data-fdm-good-quantity="${fdmEscape(id)}" data-fdm-cycle="${fdmEscape(printer.cycleId || '')}" value="${fdmEscape(fdmGoodQuantityValue(printer))}" ${receipt ? 'disabled' : ''} /></label>` : '';
    const reconcile = run?.state === 'unknown' && dashboard ? `<fieldset class="fdm-printer-reconcile"><legend>Check uncertain print</legend><p>Check the actual printer and bed. Confirm whether this job ran; resolving the record will not start another print.</p><label class="fdm-printer-partial">Good parts if the job printed<input type="number" min="0" step="1" inputmode="numeric" data-fdm-reconcile-good="${fdmEscape(id)}" data-fdm-run="${fdmEscape(run.id)}" value="${fdmEscape(fdmPrinterUi.reconcileQuantities.get(run.id) || '')}" placeholder="Enter quantity, including zero" /></label><div class="fdm-reconcile-actions"><button type="button" data-fdm-reconcile="not_started" data-fdm-printer-id="${fdmEscape(id)}" data-fdm-run="${fdmEscape(run.id)}" ${fdmCanReconcile(printer) ? '' : 'disabled'}>It did not start</button><button type="button" data-fdm-reconcile="printed" data-fdm-printer-id="${fdmEscape(id)}" data-fdm-run="${fdmEscape(run.id)}" ${fdmCanReconcile(printer) ? '' : 'disabled'}>It printed</button></div>${fdmCanReconcile(printer) ? '' : '<p>Wait for fresh idle status or the stopped job matching this run before confirming an outcome.</p>'}</fieldset>` : '';
    return `<article class="fdm-printer-card" data-fdm-printer="${fdmEscape(id)}">
      <div class="fdm-printer-card__head"><h2>${fdmEscape(printer.name || printer.model || 'Printer')}</h2><span class="fdm-printer-state" data-state="${state}">${fdmEscape(state)}</span></div>
      <p class="fdm-printer-model">${fdmEscape(printer.model || 'Model not configured')} · ${Number(printer.nozzleMm) > 0 ? `${fdmEscape(printer.nozzleMm)} mm` : 'Nozzle not set'} · ${fdmEscape(printer.material || 'Material not set')}</p>${dashboard ? `<div><button type="button" class="fdm-printer-settings" data-fdm-printer-settings="${fdmEscape(id)}">Printer settings</button></div>` : ''}
      ${controllerLabel ? `<p class="fdm-printer-model" data-fdm-controller-status>${fdmEscape(controllerLabel)}</p>` : ''}
      <dl><dt>Current job</dt><dd>${fdmEscape(run ? fdmRunTitle(run) : printer.status?.jobKey || 'No active job')}</dd>${dashboard ? `<dt>Next job</dt><dd>${fdmEscape(next ? fdmRunTitle(next) : 'Next eligible job is selected when you press Clear & Next.')}</dd>` : ''}</dl>
      ${state === 'printing' || state === 'paused' ? `<progress class="fdm-printer-progress" max="100" ${hasProgress ? `value="${progress}"` : ''} aria-label="${fdmEscape(printer.name || printer.model)} print progress"></progress><p class="fdm-printer-progress-text">${fdmEscape(progressLabel)}</p>` : ''}
      ${dashboard ? `<div class="fdm-printer-action">${partial}<button type="button" data-fdm-clear-next="${fdmEscape(id)}" data-fdm-cycle="${fdmEscape(printer.cycleId || '')}" ${control.enabled ? '' : 'disabled'}>${control.label}</button><p class="fdm-printer-block">${fdmEscape(control.reason)}</p><p class="fdm-printer-request" data-type="${receipt?.phase === 'uncertain' || receipt?.phase === 'retry' ? 'error' : 'info'}" role="status">${fdmEscape(receipt?.phase === 'uncertain' || receipt?.phase === 'retry' ? receipt.message || '' : '')}</p></div>${reconcile}` : ''}
    </article>`;
  }).join('');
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
  if (list) list.innerHTML = fdmPrinterUi.recipes.length ? fdmPrinterUi.recipes.map(recipe => `<div class="fdm-recipe-row"><div><strong>${fdmEscape(recipe.title || recipe.sku || 'Print recipe')}</strong><p>${fdmEscape(recipe.quantityPerPlate)} per plate · ${fdmEscape((recipe.compatibleModels || []).join(', '))} · ${fdmEscape(recipe.nozzleMm)} mm · ${fdmEscape(recipe.material)}${recipe.enabled === false ? ' · disabled' : ''}</p></div><button type="button" data-fdm-edit-recipe="${fdmEscape(recipe.id)}">Edit</button></div>`).join('') : '<p class="print-queue-muted">No print recipes saved yet. Add a recipe for each part you want the printers to process.</p>';
}

async function fdmRefreshPrinters() {
  if (fdmPrinterUi.refreshBusy || !fdmElement('fdmPrinterCards')) return;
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
    if (fdmElement('fdmBridgeList')) fdmElement('fdmBridgeList').innerHTML = fdmPrinterUi.bridges.filter(bridge => !bridge.revokedAt)
      .map(bridge => `<option value="${fdmEscape(bridge.id)}">${fdmEscape(bridge.name || bridge.id)}</option>`).join('');
    fdmPrinterUi.error = '';
    fdmSetMessage('fdmPrintersUpdated', `Last checked ${new Date().toLocaleTimeString('en-GB')}`);
    fdmSetMessage('fdmPrintersStatus', fdmMode() === 'dashboard'
      ? 'Status updates automatically. A new print is requested only when you press Clear & Next.'
      : 'Open the printer dashboard to clear a finished plate and request the next job.');
    fdmRenderRecipes();
  } catch (error) {
    fdmPrinterUi.error = error.message;
    fdmSetMessage('fdmPrintersStatus', `Could not refresh printer status: ${error.message}`, 'error');
  } finally {
    fdmPrinterUi.refreshBusy = false;
    if (refresh) refresh.disabled = false;
    fdmRenderPrinters();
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
      phase: 'pending', ...(goodQuantity != null ? { goodQuantity } : {}) };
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
        ...(receipt.goodQuantity != null ? { goodQuantity: receipt.goodQuantity } : {}) }),
    }));
    receipt.phase = 'accepted'; receipt.requestId = data.requestId || null;
    receipt.message = data.message || 'Request accepted. Waiting for the printer to acknowledge it.';
    if (data.printer?.id === printer.id) fdmPrinterUi.printers = fdmPrinterUi.printers.map(entry => entry.id === printer.id ? data.printer : entry);
    fdmSetMessage('fdmPrintersStatus', receipt.message, 'success');
  } catch (error) {
    receipt.phase = error.data?.requestId || error.data?.command ? 'accepted'
      : Number(error.status) >= 400 && Number(error.status) < 500 ? 'retry' : 'uncertain';
    receipt.requestId = error.data?.requestId || receipt.requestId || null;
    receipt.message = receipt.phase === 'uncertain'
      ? `The result was not confirmed: ${error.message} Retry uses the same request.` : error.message;
    fdmSetMessage('fdmPrintersStatus', receipt.message, 'error');
  } finally {
    fdmSaveReceipts(); fdmPrinterUi.busyPrinters.delete(String(printer.id)); fdmRenderPrinters();
  }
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

function fdmOpenRecipe(recipe = {}, item = null) {
  if (fdmPrinterUi.recipeBusy || !fdmElement('fdmRecipeForm')) return;
  const custom = item && (item.sourceType === 'custom' || (!item.sku && (item.queueItemId || item.id)));
  const values = item ? { sku: custom ? '' : item.sku || '', title: item.title || item.sku || item.customFileName || '',
    ...(custom ? { queueItemId: item.queueItemId || item.id } : {}),
    sourceFileUrl: item.sourceFileUrl || item.customFileUrl || '', sourceFileName: item.sourceFileName || item.customFileName || '', plateIndex: 1 } : recipe;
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
  if (fdmElement('fdmRecipeAdvanced')) fdmElement('fdmRecipeAdvanced').open = ['processProfile', 'filamentProfile']
    .some(field => values[field] && values[field] !== '@workshop-default');
  fdmElement('fdmRecipeSku').disabled = Boolean(values.queueItemId);
  fdmElement('fdmRecipeSku').required = !values.queueItemId;
  fdmElement('fdmRecipeEnabled').checked = values.enabled !== false;
  for (const checkbox of document.querySelectorAll('[name="fdmRecipeModel"]')) checkbox.checked = (values.compatibleModels || []).includes(checkbox.value);
  fdmRenderRouting();
  fdmElement('fdmRecipeTarget').hidden = !values.queueItemId;
  fdmElement('fdmRecipeTarget').textContent = values.queueItemId ? `Uploaded file job: ${values.title || values.sourceFileName || values.queueItemId}` : '';
  fdmElement('fdmRecipeEditorTitle').textContent = recipe.id ? 'Edit print recipe' : 'Set up a print recipe';
  fdmElement('fdmRecipeEditor').open = true;
  fdmSetMessage('fdmRecipeStatus', '');
  fdmElement('fdmRecipeEditor').scrollIntoView?.({ block: 'nearest', behavior: 'smooth' });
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
  if (!rows.length || rows.length > 16 || rows.some(row => !integer(row.extruder, 1) || !integer(row.ams, 255) || !integer(row.tray, 255))) {
    throw new Error('For H2D, enter an explicit extruder, AMS and tray ID for every filament in the prepared file.');
  }
  return { extruderMapping: rows.map(row => Number(row.extruder)),
    filamentSlots: rows.map(row => ({ amsId: Number(row.ams), slotId: Number(row.tray) })) };
}

function fdmRecipePayload() {
  const values = Object.fromEntries(Object.entries(fdmRecipeFields).map(([field, id]) => [field, String(fdmElement(id).value || '').trim()]));
  const compatibleModels = [...document.querySelectorAll('[name="fdmRecipeModel"]')].filter(element => element.checked).map(element => element.value);
  const queueItemId = values.queueItemId ? Number(values.queueItemId) : null;
  const quantityPerPlate = Number(values.quantityPerPlate), nozzleMm = Number(values.nozzleMm), plateIndex = Number(values.plateIndex);
  if ((!values.sku && !queueItemId) || (values.queueItemId && (!Number.isSafeInteger(queueItemId) || queueItemId < 1))) throw new Error('Choose a part SKU or an uploaded queue job.');
  if (!values.title || !values.sourceFileUrl || !values.sourceFileName) throw new Error('Enter the recipe title, prepared file link and file name.');
  let source;
  try { source = new URL(values.sourceFileUrl); } catch (_) { throw new Error('Enter a valid HTTPS link to the prepared file.'); }
  if (source.protocol !== 'https:' || source.username || source.password) throw new Error('Use an HTTPS file link without sign-in credentials in the address.');
  if (!Number.isSafeInteger(quantityPerPlate) || quantityPerPlate < 1 || quantityPerPlate > 10000) throw new Error('Enter the whole number of parts in each plate.');
  if (!compatibleModels.length || compatibleModels.some(model => !fdmModels.has(model))) throw new Error('Select at least one compatible printer model.');
  if (!Number.isFinite(nozzleMm) || nozzleMm < .1 || nozzleMm > 2 || !values.material) throw new Error('Choose the nozzle diameter and material explicitly.');
  if (!values.processProfile || !values.filamentProfile) throw new Error('Enter the process and filament profiles to apply.');
  if (!Number.isSafeInteger(plateIndex) || plateIndex < 1 || plateIndex > 1000) throw new Error('Choose the plate number in the prepared file.');
  return { ...(values.id ? { id: values.id } : {}), ...(queueItemId ? { queueItemId } : { sku: values.sku.toUpperCase() }),
    title: values.title, sourceFileUrl: source.toString(), sourceFileName: values.sourceFileName,
    quantityPerPlate, compatibleModels, nozzleMm, material: values.material,
    processProfile: values.processProfile, filamentProfile: values.filamentProfile,
    plateIndex, enabled: fdmElement('fdmRecipeEnabled').checked, allowOverstock: false,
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
    await fdmReadResponse(await fetch('/api/fdm/recipes', { method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' }, body: JSON.stringify(payload) }));
    await fdmRefreshPrinters();
    fdmSetMessage('fdmRecipeStatus', 'Recipe saved. Printing still waits for an operator to press Clear & Next.', 'success');
  } catch (error) { fdmSetMessage('fdmRecipeStatus', error.message, 'error'); }
  finally {
    fdmPrinterUi.recipeBusy = false; fdmElement('fdmRecipeSave').disabled = false;
    fdmElement('fdmRecipeForm').setAttribute('aria-busy', 'false');
  }
}

function fdmOpenPrinter(printer = {}) {
  if (fdmPrinterUi.printerSaveBusy || !fdmElement('fdmPrinterForm')) return;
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
  if (fdmPrinterUi.printerSaveBusy) return;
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
  if (fdmPrinterUi.bridgeSaveBusy) return;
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

function fdmInitializePrinters() {
  if (!fdmElement('fdmPrinterCards')) return;
  fdmReadReceipts();
  fdmElement('fdmPrintersRefresh')?.addEventListener('click', () => fdmRefreshPrinters());
  fdmElement('fdmPrinterCards').addEventListener('click', event => {
    const reconcile = event.target.closest('[data-fdm-reconcile]');
    if (reconcile && !reconcile.disabled) {
      fdmReconcilePrinter(reconcile.dataset.fdmPrinterId, reconcile.dataset.fdmRun, reconcile.dataset.fdmReconcile);
      return;
    }
    const settings = event.target.closest('[data-fdm-printer-settings]');
    if (settings) {
      const printer = fdmPrinterUi.printers.find(entry => String(entry.id) === settings.dataset.fdmPrinterSettings);
      if (printer) fdmOpenPrinter(printer);
      return;
    }
    const button = event.target.closest('[data-fdm-clear-next]');
    if (!button || button.disabled) return;
    fdmClearAndNext(button.dataset.fdmClearNext, button.dataset.fdmCycle);
  });
  fdmElement('fdmPrinterCards').addEventListener('input', event => {
    const recovered = event.target.closest('[data-fdm-reconcile-good]');
    if (recovered) { fdmPrinterUi.reconcileQuantities.set(recovered.dataset.fdmRun, recovered.value); return; }
    const input = event.target.closest('[data-fdm-good-quantity]');
    if (!input) return;
    const printer = fdmPrinterUi.printers.find(entry => String(entry.id) === input.dataset.fdmGoodQuantity);
    if (printer && String(printer.cycleId) === input.dataset.fdmCycle) fdmPrinterUi.goodQuantities.set(fdmCycleKey(printer), input.value);
  });
  fdmElement('fdmPrinterCards').addEventListener('focusout', event => {
    if (event.target.closest('[data-fdm-good-quantity]')) window.setTimeout(fdmRenderPrinters, 0);
  });
  fdmElement('fdmRecipeNew')?.addEventListener('click', () => fdmOpenRecipe());
  fdmElement('fdmRecipeCancel')?.addEventListener('click', () => { if (!fdmPrinterUi.recipeBusy) fdmElement('fdmRecipeEditor').open = false; });
  fdmElement('fdmRecipeForm')?.addEventListener('submit', fdmSaveRecipe);
  fdmElement('fdmRecipeForm')?.addEventListener('change', event => {
    if (event.target.name === 'fdmRecipeModel') fdmRenderRouting();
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
  fdmElement('fdmPrinterNew')?.addEventListener('click', () => fdmOpenPrinter());
  fdmElement('fdmPrinterForm')?.addEventListener('submit', fdmSavePrinter);
  fdmElement('fdmBridgeForm')?.addEventListener('submit', fdmCreateBridge);
  fdmElement('fdmBridgeTokenCopy')?.addEventListener('click', fdmCopyBridgeToken);
  fdmElement('fdmBridgeTokenClear')?.addEventListener('click', fdmClearBridgeToken);
  fdmElement('fdmUnconfiguredItems')?.addEventListener('click', event => {
    const button = event.target.closest('[data-fdm-configure]');
    const item = button && fdmMissingRecipeParts().find(entry => fdmItemIdentity(entry) === button.dataset.fdmConfigure);
    if (item) fdmOpenRecipe({}, item);
  });
  fdmElement('fdmRecipeList')?.addEventListener('click', event => {
    const button = event.target.closest('[data-fdm-edit-recipe]');
    const recipe = button && fdmPrinterUi.recipes.find(entry => String(entry.id) === button.dataset.fdmEditRecipe);
    if (recipe) fdmOpenRecipe(recipe);
  });
  fdmRefreshPrinters();
  fdmScheduleRefresh();
}

document.addEventListener('DOMContentLoaded', fdmInitializePrinters);
