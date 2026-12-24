let savedProject = null;
let savedProjectList = [];
let activeBuildKey = '';
let buildContentsScope = 'build';
let buildBusy = false;
let buildRequestBusy = false;
let buildTaskBusy = false;
let buildTaskMonitor = null;
let buildOrientationRequirements = [];
let buildOrientationsError = '';
let buildOrientationsBusy = false;
let initiatedPrepareTaskId = '';
let buildViewReady = false;
let buildViewRequested = false;
let buildViewLoading = false;
let buildViewer = null;
let buildViewSequence = 0;
let stockCatalog = [];
let stockCart = [];
let incomingQueue = [];
let selectedIncoming = null;
let stockMatchIndex = 0;
let stockMatches = [];
let buildRecovery = null;
let buildRecoverySequence = 0;
let otherBuildRecoverySequence = 0;
const buildComponentDrafts = new Map();
const buildComponentDraftKey = operation => `slsBuilds.componentSelection.${operation}.v3`;
const $ = (id) => document.getElementById(id);
const escapeHtml = (value) => String(value ?? '').replace(/[&<>"']/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[char]));
const percent = (value) => `${Math.round((Number(value) || 0) * 100)}%`;
const isReturnedBuildProject = () => Boolean(savedProject?.returnedToQueueAt || savedProject?.returnedToQueue || savedProject?.isRedundant);
const projectSelectorLabel = project => `${project.displayName || new Date(project.createdAt).toLocaleString('en-GB')} · ${project.builds.length} builds${project.approvedAt ? ' · approved' : ''}${project.hasIssues ? ' · missing models' : project.reviewStatus?.level === 'error' ? ' · needs attention' : project.reviewStatus?.level === 'warning' ? ' · review required' : ''}`;

function renderSavedProjectChoices(selectedId = savedProject?.id || '') {
  const projects = savedProject && !savedProjectList.some(project => project.id === savedProject.id)
    ? [savedProject, ...savedProjectList] : savedProjectList;
  $('buildProjectSelect').innerHTML = '<option value="">Start fresh — no project selected</option>'
    + projects.map(project => `<option value="${escapeHtml(project.id)}">${project.returnedToQueueAt || project.isRedundant
      ? `${escapeHtml(project.displayName || new Date(project.createdAt).toLocaleString('en-GB'))} · redundant — parts returned to queue`
      : escapeHtml(projectSelectorLabel(project))}</option>`).join('');
  $('buildProjectSelect').value = selectedId;
}

function clearSavedBuildView() {
  savedProject = null; activeBuildKey = ''; buildContentsScope = 'build'; stockCart = [];
  incomingQueue = []; selectedIncoming = null; buildRecovery = null;
  buildRecoverySequence += 1; buildViewSequence += 1;
  buildViewRequested = false; buildViewReady = false; buildViewLoading = false;
  if (buildViewer) { buildViewer.destroy(); buildViewer = null; }
  $('buildSceneSelect').innerHTML = ''; $('buildSceneSelect').value = '';
  $('buildViewerContainer').hidden = true;
  $('buildStatusActions').innerHTML = '';
  renderSavedProjectChoices(''); renderBuildProject();
}

function clearReturnedBuildDownloads(projectId) {
  const key = 'printQueue.latestPreformDownloadActions';
  try {
    const stored = JSON.parse(window.localStorage?.getItem(key) || '[]');
    if (!Array.isArray(stored)) return;
    const kept = stored.filter(action => {
      try {
        const url = new URL(action.href, window.location.origin);
        const match = url.pathname.match(/^\/api\/(?:preform-projects|print-queue\/preform-builds)\/([^/]+)(?:\/|$)/);
        return match ? decodeURIComponent(match[1]) !== projectId
          : !(url.pathname === '/print_build.html' && url.searchParams.get('project') === projectId);
      } catch (_) { return true; }
    });
    window.localStorage?.setItem(key, JSON.stringify(kept));
  } catch (_) { /* Returning parts still succeeds if browser storage is unavailable. */ }
}

function getSavedBuildReviewStatus() {
  if (isReturnedBuildProject()) return { level: 'warning', reviewOnly: true,
    message: 'This build is redundant: its parts were returned to Needs Printed. Do not print this file; choose Prepare SLS Builds here to pack them again.' };
  const supplied = savedProject?.reviewStatus;
  const recovery = buildRecovery && savedProject && buildRecovery.projectId === savedProject.id && buildRecovery.revision === savedProject.revision ? buildRecovery : null;
  if (supplied?.level === 'error') return supplied;
  if (Number(recovery?.orientationRequiredCount) > 0) return {
    level: 'warning', reviewOnly: true,
    message: `${recovery.orientationRequiredCount} recovered ${recovery.orientationRequiredCount === 1 ? 'model needs' : 'models need'} orientation before regeneration. These parts are absent from the saved download.`,
  };
  if (Number(recovery?.readyCount) > 0) return { level: 'warning', reviewOnly: true,
    message: 'Recovered models are still absent from the saved download. Regenerate builds to include them.' };
  if (recovery?.error) return { level: 'warning', reviewOnly: true, message: recovery.error };
  if (supplied?.level && supplied.level !== 'ok') return supplied;
  if (savedProject?.hasIssues) return { level: 'warning', reviewOnly: true,
    message: 'The saved build is incomplete. Missing models were left out.' };
  return supplied || { level: 'warning', reviewOnly: true,
    message: 'The saved layout has not been verified. Inspect it in PreForm before printing.' };
}

function renderBuildReviewWarning() {
  const review = getSavedBuildReviewStatus();
  const warning = review.level !== 'ok';
  const banner = $('buildReviewWarning');
  if (banner) {
    banner.hidden = !savedProject || !warning;
    banner.dataset.reviewLevel = review.level;
    banner.textContent = isReturnedBuildProject() ? '⚠ REDUNDANT BUILD — parts returned to queue. Do not print this file; prepare a new build from Needs Printed.'
      : warning ? `⚠ REVIEW ONLY — ${review.message} Downloads remain available for inspection; do not print until these issues are resolved and the layout checked.` : '';
  }
  const download = $('buildReviewDownload');
  if (download) {
    download.textContent = isReturnedBuildProject() ? '⚠ Download redundant build (reference only)'
      : warning ? review.level === 'error' ? '⚠ Download failed build for review (.form)' : '⚠ Download incomplete / review only (.form)' : 'Download for review (.form)';
    download.classList.toggle('print-queue-status-action--warning', warning);
    download.title = warning ? review.message : '';
  }
}

// Match the SKU, field filters, and fuzzy search used in Part Explorer.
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

    const hasMatch = trimmedToken.match(/^has:(children|child|note|notes|rsq)$/i);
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
        return true;
      });
      return;
    }

    const bareType = normalizedToken === 'SLS' || normalizedToken === 'ADAPTER';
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
    type: [item.typeRaw, item.type],
    pick: [item.pickType],
    location: [item.location],
    note: [item.note],
    title: [item.title],
  };

  if (field && fieldMap[field]) {
    return fieldMap[field];
  }

  const children = Number(item.eligibleComponentCount ?? item.componentCount ?? 0);
  return [
    item.sku,
    item.title,
    item.typeRaw,
    item.type,
    item.pickType,
    item.location,
    item.note,
    item.rsq ? `RSQ ${item.rsq}` : '',
    children > 0 ? `CHILDREN ${children}` : '',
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


async function readBuildResponse(response) {
  const data = await response.json().catch(() => null);
  if (!response.ok || !data?.success) {
    const error = new Error(data?.error || 'Could not load the saved build.');
    error.data = data;
    throw error;
  }
  return data;
}
function setBuildStatus(message, type = 'info') {
  $('buildStatus').textContent = message;
  $('buildStatus').dataset.type = type;
}
function currentBuild() {
  return savedProject?.builds.find((build) => build.key === activeBuildKey) || null;
}

async function copySelectedBuildName() {
  const name = currentBuild()?.displayName;
  if (!name || buildBusy || isReturnedBuildProject()) return;
  try {
    if (!window.navigator?.clipboard?.writeText) throw new Error('Clipboard unavailable');
    await window.navigator.clipboard.writeText(name);
    setBuildStatus(`Copied: ${name}. Paste this into the build name in PreForm before uploading.`, 'success');
  } catch (_) {
    setBuildStatus(`Build name: ${name}. Copy it into PreForm before uploading.`, 'info');
  }
}

function buildPrinterBatch(build) {
  const planning = build?.planning;
  if (planning?.batchSize !== 4 || !Number.isSafeInteger(build?.index) || build.index < 1
    || !Number.isSafeInteger(planning.batchIndex) || planning.batchIndex !== Math.floor((build.index - 1) / 4)) return null;
  return { number: planning.batchIndex + 1, position: (build.index - 1) % 4 + 1,
    awaitingCount: Number.isSafeInteger(planning.awaitingCount) && planning.awaitingCount > 0
      && planning.awaitingCount <= build.count ? planning.awaitingCount : 0 };
}

function summarizeBuildContents(builds) {
  const rows = new Map();
  for (const build of builds) {
    for (const part of build.parts || []) {
      const key = JSON.stringify([part.purpose || 'queued', part.sourceType || 'catalog',
        part.sourceType === 'custom' ? (part.driveFileId || part.customFileUrl || part.title) : part.sku]);
      if (!rows.has(key)) rows.set(key, { ...part, quantity: 0, locations: [] });
      const row = rows.get(key);
      row.quantity += Number(part.quantity) || 0;
      row.locations.push({ key: build.key, index: build.index, quantity: Number(part.quantity) || 0 });
    }
  }
  return [...rows.values()];
}

function renderBuildCage(cage, all) {
  const label = escapeHtml(cage.label || cage.name || 'Cage');
  const details = [`${all ? `Build ${escapeHtml(cage.buildIndex)} · ` : ''}<strong>${label}</strong>`];
  if (cage.nativeForm) {
    details.push('Native FORM cage');
    if (Number.isSafeInteger(cage.quantity) && cage.quantity > 0) {
      details.push(`${cage.quantity} ${cage.quantity === 1 ? 'part' : 'parts'} inside`);
    }
  }
  if (Number.isFinite(cage.modelSpacingMm) && cage.modelSpacingMm > 0) details.push(`${cage.modelSpacingMm} mm minimum inside`);
  if (Number.isFinite(cage.holeSizeMm) && cage.holeSizeMm > 0) details.push(`${cage.holeSizeMm} mm openings`);
  return details.join(' · ');
}

function renderBuildContentsTable() {
  const build = currentBuild();
  if (!build) return;
  const all = buildContentsScope === 'all';
  const rows = summarizeBuildContents(all ? savedProject.builds : [build]);
  const cages = (all ? savedProject.builds : [build]).flatMap(entry => (entry.cages || [])
    .map(cage => ({ ...cage, buildIndex: entry.index })));
  const total = savedProject.builds.reduce((sum, entry) => sum + entry.count, 0);
  $('buildPartsTitle').textContent = all ? 'Parts across all builds' : build.displayName || `Parts in Build ${build.index}`;
  $('buildPartsThis').textContent = `This build · ${build.count}`;
  $('buildPartsAll').textContent = `All builds · ${total}`;
  $('buildPartsThis').setAttribute('aria-pressed', String(!all));
  $('buildPartsAll').setAttribute('aria-pressed', String(all));
  $('buildPartsSummary').textContent = all
    ? `${total} parts across ${savedProject.builds.length} builds. Select a build below to view its contents.`
    : savedProject.builds.length > 1
      ? `Showing ${build.count} parts in Build ${build.index}. All builds shows every SKU, including parts packed into the other ${savedProject.builds.length - 1} builds.`
      : `${build.count} parts in this build.`;
  $('buildParts').innerHTML = `${cages.length ? `<p class="muted">${cages.map(cage => renderBuildCage(cage, all)).join('<br>')}</p>` : ''}<table class="print-build-parts"><thead><tr><th>Part</th><th>Purpose</th><th>Qty</th><th>${all ? 'Builds' : ''}</th></tr></thead><tbody>${rows.map((part) => `
    <tr><td><strong>${escapeHtml(part.sku || part.title)}</strong>${part.title && part.title !== part.sku ? `<small>${escapeHtml(part.title)}</small>` : ''}${part.nativeFormCage ? '<small>Native FORM cage</small>' : part.requiresCage ? '<small>Caged · 1.5 mm minimum internal spacing</small>' : ''}${part.notes ? `<small>Instructions: ${escapeHtml(part.notes)}</small>` : ''}</td>
    <td>${part.purpose === 'overstock' ? 'Overstock' : 'Queued'}</td><td>${part.quantity}</td><td>${all
      ? `<div class="print-build-part-locations">${part.locations.map((location) => `<button type="button" data-build-contents-key="${escapeHtml(location.key)}" aria-label="View Build ${location.index}, containing ${location.quantity} of ${escapeHtml(part.sku || part.title)}">Build ${location.index} × ${location.quantity}</button>`).join('')}</div>`
      : part.purpose === 'overstock' && !isReturnedBuildProject()
        ? `<button type="button" data-overstock-remove="${escapeHtml(part.sku)}">Remove</button>` : ''}</td></tr>`).join('')}</tbody></table>`;
}

function renderBuildRecovery() {
  if (!savedProject) { $('buildIssues').hidden = true; return; }
  $('buildIssues').hidden = !savedProject.hasIssues || isReturnedBuildProject();
  if (!savedProject.hasIssues || isReturnedBuildProject()) return;
  const recovery = buildRecovery?.projectId === savedProject.id && buildRecovery.revision === savedProject.revision ? buildRecovery : null;
  const ready = recovery?.readyCount || 0;
  const orientation = recovery?.orientationRequiredCount || 0;
  $('buildIssues').dataset.recovered = String(ready > 0 || orientation > 0);
  $('buildIssuesTitle').textContent = ready > 0 ? 'Regenerate builds — missing models are now ready'
    : orientation > 0 ? 'Missing files found — orientation needed' : 'Missing files need attention';
  $('buildIssuesDescription').textContent = ready > 0
    ? `${ready} previously missing ${ready === 1 ? 'model is' : 'models are'} ready to add. Regenerate builds to include them in the FORM file, then review and approve them again.${orientation ? ` ${orientation} other models still need a saved orientation first.` : ''}`
    : orientation > 0 ? 'Save the orientations below, then regenerate builds to include these parts in the FORM file.'
      : 'These files were left out. Review the available builds in PreForm; missing parts remain pending.';
  $('buildRecoveryStatus').textContent = recovery?.error || (recovery
    ? `Availability checked ${new Date(recovery.checkedAt).toLocaleTimeString('en-GB')}.`
    : 'Checking whether missing models are now available…');
  const entries = recovery?.entries?.length ? recovery.entries : [...savedProject.missingFiles, ...savedProject.skippedCustomItems];
  $('buildIssueList').innerHTML = entries.map((part) => `<li><strong>${escapeHtml(part.sku || part.title)}</strong>: ${escapeHtml(part.reason)}${part.status === 'orientation_required'
    ? ` <a href="/print_config.html?orient=${encodeURIComponent(part.orientationKey)}" target="_blank" rel="noopener">Save orientation</a>` : ''}</li>`).join('');
  $('buildRetry').textContent = ready > 0 ? 'Regenerate builds' : 'Retry missing models and repack';
}

async function refreshBuildRecovery(force = false) {
  if (!savedProject?.hasIssues || isReturnedBuildProject()) { buildRecovery = null; renderBuildRecovery(); renderBuildReviewWarning(); return; }
  const projectId = savedProject.id;
  const revision = savedProject.revision;
  const sequence = ++buildRecoverySequence;
  try {
    const data = await readBuildResponse(await fetch(`/api/preform-projects/${encodeURIComponent(projectId)}/recovery${force ? '?refresh=1' : ''}`, { headers: { Accept: 'application/json' } }));
    if (sequence !== buildRecoverySequence || savedProject?.id !== projectId || savedProject.revision !== revision) return;
    buildRecovery = data.revision === revision ? { ...data.recovery, projectId, revision }
      : { projectId, revision, error: 'This build changed in another session. Refresh to check the latest saved version.' };
    if (data.revision === revision && data.reviewStatus) savedProject.reviewStatus = data.reviewStatus;
  } catch (err) {
    if (sequence !== buildRecoverySequence || savedProject?.id !== projectId || savedProject.revision !== revision) return;
    buildRecovery = { projectId, revision, error: 'Could not check model availability. Refresh to retry; saved builds remain available.' };
  }
  renderBuildRecovery();
  renderBuildReviewWarning();
  fetchBuildOrientations();
}
function setBuildBusy(value) {
  buildRequestBusy = Boolean(value);
  buildBusy = buildRequestBusy || buildTaskBusy;
  for (const id of ['buildProjectSelect', 'buildSceneSelect', 'buildRefresh', 'buildRetry']) $(id).disabled = buildBusy;
  renderBuildControls();
}
function renderBuildControls() {
  if ($('buildCopyName')) $('buildCopyName').disabled = !currentBuild()?.displayName || buildBusy || isReturnedBuildProject();
  const build = currentBuild();
  const returned = isReturnedBuildProject();
  const editable = !!build && !buildBusy && !returned;
  if ($('buildPrepare')) {
    $('buildPrepare').disabled = buildBusy;
    $('buildPrepare').textContent = buildBusy && activeBuildOperation === 'prepare' ? 'Preparing builds…' : 'Prepare new builds';
  }
  if ($('buildClearUnusedOrientations')) $('buildClearUnusedOrientations').disabled = buildBusy || buildOrientationsBusy;
  const approval = $('buildApprove');
  if (approval) {
    approval.disabled = buildBusy || returned || !savedProject?.builds?.length || Boolean(savedProject?.approvedAt);
    approval.textContent = buildBusy && activeBuildOperation === 'approve' ? 'SAVING APPROVAL…' : 'BUILDS APPROVED';
    approval.dataset.approved = String(Boolean(savedProject?.approvedAt));
  }
  $('buildPackStock').disabled = !editable || !stockCart.length;
  $('buildFillQueue').disabled = !editable || !incomingQueue.some((item) => selectedIncoming?.has(Number(item.id)));
  $('buildStockSearch').disabled = !editable;
  for (const el of document.querySelectorAll('[data-stock-quantity], [data-stock-fill], [data-stock-remove], [data-incoming-id], [data-overstock-remove], [data-stock-sku]')) {
    el.disabled = !editable || (el.hasAttribute('data-stock-quantity') && stockCart.some((part) => part.sku === el.dataset.stockQuantity && part.fillRemaining));
  }
  $('buildPackStock').textContent = stockCart.some((part) => part.fillRemaining) ? 'Fill remaining space' : 'Try packing selected overstock';
  $('buildRetry').disabled = buildBusy || returned;
  $('buildLoadView').disabled = buildBusy || buildViewLoading;
  $('buildRepack').disabled = buildBusy || returned || !savedProject?.builds.length;
  $('buildRepack').textContent = buildBusy && activeBuildOperation === 'repack' ? 'Repacking project…' : 'Repack this project';
  for (const id of ['buildSavedActions', 'buildSavedHelp', 'buildSceneField']) if ($(id)) $(id).hidden = !savedProject;
  if ($('buildStartFresh')) $('buildStartFresh').disabled = buildBusy;
  const returnButton = $('buildReturnToQueue');
  if (returnButton) {
    returnButton.hidden = !savedProject || returned || savedProject.canReturnToQueue === false;
    returnButton.disabled = buildBusy;
    returnButton.textContent = buildBusy && activeBuildOperation === 'return_to_queue' ? 'Returning parts…' : 'Return parts to queue';
  }
  for (const el of document.querySelectorAll('[data-build-contents-scope], [data-build-contents-key]')) el.disabled = buildBusy;
}
function renderBuildProject() {
  const build = currentBuild();
  const returned = isReturnedBuildProject();
  renderBuildReviewWarning();
  if ($('buildTopUp')) $('buildTopUp').hidden = returned;
  if ($('buildApprovalActions')) $('buildApprovalActions').hidden = returned || !savedProject?.builds?.length;
  if ($('buildApprovalSummary')) $('buildApprovalSummary').textContent = savedProject?.approvedAt
    ? `Approved ${new Date(savedProject.approvedAt).toLocaleString('en-GB')}. Fuse printers move matched jobs to Printing. Jobs move to Pre Dye when all required copies finish. Inspect the parts before dyeing.`
    : 'Review the downloaded FORM before approval. Approval moves fully packed jobs to In Build. Incomplete jobs stay in Needs Printed.';
  if (returned) {
    renderSavedProjectChoices();
  }
  $('buildReviewDownload').hidden = !savedProject?.reviewDownloadUrl;
  if (savedProject?.reviewDownloadUrl) $('buildReviewDownload').href = savedProject.reviewDownloadUrl;
  $('buildWorkspace').hidden = !build;
  const batch = buildPrinterBatch(build);
  const planningSummary = $('buildPlanningSummary');
  if (planningSummary) {
    planningSummary.hidden = !batch;
    planningSummary.textContent = batch
      ? `Printer batch ${batch.number} · build ${batch.position} of 4${batch.awaitingCount
        ? ` · ${batch.awaitingCount} ${batch.awaitingCount === 1 ? 'part' : 'parts'} for waiting orders` : ''}` : '';
  }
  if (!build) { renderBuildRecovery(); renderBuildControls(); return; }
  const previewWarnings = build.previewWarnings || [];
  $('buildPreviewNotice').hidden = !previewWarnings.length;
  $('buildPreviewNotice').textContent = [...new Set(previewWarnings.map((warning) => warning.message))].join(' ');
  $('buildViewerHint').textContent = previewWarnings.length
    ? 'Use Download for review (.form) above to inspect the saved build in PreForm.'
    : 'Download the .form file above to review in PreForm, or load the optional 3D view here.';
  $('buildSceneSelect').innerHTML = savedProject.builds.map((entry) => {
    const printerBatch = buildPrinterBatch(entry);
    return `<option value="${escapeHtml(entry.key)}">${entry.displayName ? `${escapeHtml(entry.displayName)} · ${printerBatch ? `Batch ${printerBatch.number} · ` : ''}` : `${printerBatch ? `Batch ${printerBatch.number} · ` : ''}Build ${entry.index} · `}${returned ? 'redundant' : savedProject.approvedAt ? 'approved' : 'for review'} · ${percent(entry.readiness.heightRatio)} height / ${percent(entry.readiness.density)} density</option>`;
  }).join('');
  $('buildSceneSelect').value = activeBuildKey;
  $('buildHeight').textContent = `${percent(build.readiness.heightRatio)} · ${Math.round(build.buildHeightMm || 0)} mm`;
  $('buildDensity').textContent = percent(build.readiness.density);
  $('buildPartCount').textContent = build.count;
  const overstock = (build.parts || []).filter((part) => part.purpose === 'overstock').reduce((sum, part) => sum + part.quantity, 0);
  $('buildPartSplit').textContent = `${build.count - overstock} queued · ${overstock} overstock`;
  $('buildState').textContent = returned ? 'Redundant' : savedProject.approvedAt ? 'Approved' : 'Awaiting approval';
  $('buildReadiness').textContent = returned ? 'Parts returned to queue · prepare a new build from Needs Printed' : savedProject.approvedAt ? 'Track jobs in Print Queue'
    : build.readiness.eligible ? (build.readiness.density > 0.32 ? 'Above the 30% ideal'
      : build.readiness.density >= 0.3 ? 'Ideal density reached' : 'Suggested fullness reached · 30% density is ideal')
      : 'Below suggested fullness · review in PreForm';
  renderBuildRecovery();
  renderBuildContentsTable();
  renderStockCart();
  renderIncomingJobs();
  renderBuildControls();
}
async function fetchIncomingJobs() {
  try {
  const data = await readBuildResponse(await fetch('/api/print-queue?queue=sls', { headers: { Accept: 'application/json' } }));
  incomingQueue = (data.items || []).filter((item) => {
    if (item.stageKey !== 'needs_printed' || item.savedBuild) return false;
    if (item.sourceType === 'custom') return !/\.(step|stp)$/i.test(String(item.customFileName || '').trim());
    return !item.isRework || (item.childItems || []).some((part) => !part.isRework);
  });
  if (selectedIncoming == null) {
    const draft = readBuildComponentDraft('fill_queue');
    const scope = draft?.scope;
    const resumable = scope?.projectId === savedProject?.id && scope?.revision === savedProject?.revision
      && scope?.sceneKey === activeBuildKey && Array.isArray(scope.queueItemIds)
      && scope.queueItemIds.every(id => incomingQueue.some(item => Number(item.id) === id));
    selectedIncoming = new Set(resumable ? scope.queueItemIds : incomingQueue.map((item) => Number(item.id)));
  }
  else selectedIncoming = new Set(incomingQueue.filter((item) => selectedIncoming.has(Number(item.id))).map((item) => Number(item.id)));
  renderIncomingJobs();
  } catch (err) {
    incomingQueue = []; selectedIncoming = new Set();
    $('buildIncomingJobs').textContent = '';
    $('buildIncomingSummary').textContent = 'Queued work could not load. Refresh to retry.';
    renderBuildControls();
  }
}
function renderIncomingJobs() {
  $('buildIncomingSummary').textContent = `${incomingQueue.length} unallocated queued ${incomingQueue.length === 1 ? 'job' : 'jobs'}`;
  $('buildIncomingJobs').innerHTML = incomingQueue.map((item) => {
    const summary = item.sourceType === 'custom'
      ? `${escapeHtml(item.customFileName || item.title)} × ${item.quantity}`
      : [item, ...(item.childItems || [])].filter(part => !part.isRework)
        .map(part => `${escapeHtml(part.sku || part.title)} × ${part.quantity}`).join(' · ');
    return `<label class="print-build-incoming"><input type="checkbox" data-incoming-id="${item.id}" ${selectedIncoming?.has(Number(item.id)) ? 'checked' : ''} />
      <span>${summary}</span></label>`;
  }).join('');
  renderBuildControls();
}
async function loadSavedBuild(projectId = undefined) {
  if (buildRequestBusy) return;
  setBuildBusy(true);
  setBuildStatus('Loading saved build…');
  try {
    const list = await readBuildResponse(await fetch('/api/preform-projects', { headers: { Accept: 'application/json' } }));
    savedProjectList = list.projects || [];
    const id = projectId === undefined ? new URLSearchParams(window.location.search).get('project') : projectId;
    if (!id) {
      clearSavedBuildView();
      const url = new URL(window.location.href);
      url.searchParams.delete('project');
      url.searchParams.delete('scene');
      window.history.replaceState(null, '', url);
      setBuildStatus('Choose Prepare new builds to pack work in Needs Printed, or select a saved project to review it.');
      refreshOtherBuildRecovery();
      return;
    }
    const data = await readBuildResponse(await fetch(`/api/preform-projects/${encodeURIComponent(id)}`, { headers: { Accept: 'application/json' } }));
    savedProject = data.project;
    if (isReturnedBuildProject()) {
      clearReturnedBuildDownloads(savedProject.id);
    }
    renderSavedProjectChoices(id);
    const url = new URL(window.location.href);
    if (projectId === undefined && url.searchParams.has('scene')) activeBuildKey = url.searchParams.get('scene');
    if (!currentBuild()) activeBuildKey = savedProject.builds[0]?.key;
    url.searchParams.delete('scene');
    url.searchParams.set('project', id);
    window.history.replaceState(null, '', url);
    renderBuildProject();
    refreshBuildRecovery(true);
    refreshOtherBuildRecovery(true);
    await Promise.all([fetchIncomingJobs(), showBuildContents()]);
    const review = getSavedBuildReviewStatus();
    setBuildStatus(review.level !== 'ok' ? `REVIEW ONLY — ${review.message}`
      : savedProject.approvedAt ? 'Builds approved. Check printer progress in Print Queue.'
        : 'Saved builds loaded. Review the downloaded FORM in PreForm, then mark BUILDS APPROVED.', review.level === 'ok' ? 'info' : review.level);
  } catch (err) { setBuildStatus(err.message, 'error'); }
  finally { setBuildBusy(false); }
}
async function loadStockCatalog() {
  try {
    const data = await readBuildResponse(await fetch('/api/print-catalog?queue=sls', { headers: { Accept: 'application/json' } }));
    stockCatalog = (data.items || []).filter((item) => !item.isRework
      && item.requiresModelFile !== false && item.hideOwnPickRow !== true);
    renderStockSearch();
  } catch (err) { $('buildStockMatches').textContent = 'Catalog could not load. Refresh to retry.'; }
}
function renderStockSearch() {
  const query = $('buildStockSearch').value.trim();
  const parsed = parseCatalogSearchQuery(query);
  stockMatches = query ? stockCatalog.map((item) => ({ item, score: scoreCatalogItem(item, parsed) }))
    .filter((entry) => entry.score > 0).sort((a, b) => b.score - a.score || a.item.sku.localeCompare(b.item.sku)).slice(0, 20).map((entry) => entry.item) : [];
  stockMatchIndex = Math.min(stockMatchIndex, Math.max(0, stockMatches.length - 1));
  $('buildStockSearch').setAttribute('aria-expanded', String(stockMatches.length > 0));
  $('buildStockSearch').setAttribute('aria-activedescendant', stockMatches.length ? `stock-match-${stockMatchIndex}` : '');
  $('buildStockMatches').innerHTML = stockMatches.map((item, index) => `<button id="stock-match-${index}" type="button" role="option" aria-selected="${index === stockMatchIndex}" data-stock-sku="${escapeHtml(item.sku)}" ${buildBusy ? 'disabled' : ''}>
    <strong>${escapeHtml(item.sku)}</strong><span>${escapeHtml(item.title || '')}</span><small>${escapeHtml(item.typeRaw)}${item.location ? ` · ${escapeHtml(item.location)}` : ''}${item.rsq ? ` · RSQ ${item.rsq}` : ''}</small></button>`).join('') || (query ? '<p>No matching SLS parts.</p>' : '');
}
function addStockSuggestion(sku) {
  if (buildBusy || isReturnedBuildProject() || !currentBuild()) return;
  const item = stockCatalog.find((part) => part.sku === sku);
  if (!item) return;
  const existing = stockCart.find((part) => part.sku === sku);
  if (existing && !existing.fillRemaining) existing.quantity += 1;
  else if (!existing) stockCart.push({ sku, title: item.title, quantity: 1 });
  $('buildStockSearch').value = '';
  renderStockSearch(); renderStockCart();
  $('buildStockSearch').focus();
}
function renderStockCart() {
  $('buildStockCart').innerHTML = stockCart.map((part) => `<div class="print-build-cart-row"><strong>${escapeHtml(part.sku)}</strong>
    <input type="number" min="1" max="1000" step="1" value="${part.fillRemaining ? '' : part.quantity}" placeholder="${part.fillRemaining ? 'Auto' : ''}" data-stock-quantity="${escapeHtml(part.sku)}" aria-label="${part.fillRemaining ? 'Automatic' : 'Overstock'} quantity for ${escapeHtml(part.sku)}" />
    <button type="button" data-stock-remove="${escapeHtml(part.sku)}" aria-label="Remove ${escapeHtml(part.sku)} from suggestions">×</button>
    <label class="print-build-fill-choice"><input type="checkbox" data-stock-fill="${escapeHtml(part.sku)}" ${part.fillRemaining ? 'checked' : ''} /> Fill remaining space</label></div>`).join('');
  renderBuildControls();
}
let activeBuildOperation = '';
async function refreshOtherBuildRecovery(force = false) {
  const sequence = ++otherBuildRecoverySequence;
  const selectedProjectId = savedProject?.id;
  const projects = savedProjectList.filter(project => project.hasIssues && project.id !== selectedProjectId);
  const results = await Promise.all(projects.map(async project => {
    try {
      const data = await readBuildResponse(await fetch(`/api/preform-projects/${encodeURIComponent(project.id)}/recovery${force ? '?refresh=1' : ''}`, { headers: { Accept: 'application/json' } }));
      if (data.revision !== project.revision) return { project, message: 'This project changed. Open it to review the latest version.' };
      const recovery = data.recovery || {};
      const messages = [];
      if (recovery.readyCount) messages.push(`${recovery.readyCount} previously missing ${recovery.readyCount === 1 ? 'model is' : 'models are'} ready. Open this project to regenerate its builds.`);
      if (recovery.orientationRequiredCount) messages.push(`${recovery.orientationRequiredCount} recovered ${recovery.orientationRequiredCount === 1 ? 'model needs' : 'models need'} orientation first.`);
      if (recovery.error) messages.push('Model availability could not be checked. Open the project to retry.');
      return messages.length ? { project, message: messages.join(' ') } : null;
    } catch (_) { return { project, message: 'Model availability could not be checked. Open the project to retry.' }; }
  }));
  if (sequence !== otherBuildRecoverySequence || savedProject?.id !== selectedProjectId) return;
  const notices = results.filter(Boolean);
  if ($('buildOtherRecovery')) $('buildOtherRecovery').hidden = notices.length === 0;
  if ($('buildOtherRecoveryList')) $('buildOtherRecoveryList').innerHTML = notices.map(({ project, message }) => `<li><a href="/print_build.html?project=${encodeURIComponent(project.id)}">${escapeHtml(new Date(project.createdAt).toLocaleString('en-GB'))}</a> — ${escapeHtml(message)}</li>`).join('');
  await fetchBuildOrientations();
}
function renderBuildOrientations(requirements = buildOrientationRequirements) {
  buildOrientationRequirements = (Array.isArray(requirements) ? requirements : []).filter(item => item?.sku);
  const panel = $('buildOrientations');
  if (panel) panel.hidden = !buildOrientationRequirements.length && !buildOrientationsError;
  if ($('buildOrientationsSummary')) $('buildOrientationsSummary').textContent = buildOrientationsError
    || `${buildOrientationRequirements.length} ${buildOrientationRequirements.length === 1 ? 'file needs' : 'files need'} orientation before preparation. Flags clear when oriented or no longer needed.`;
  if ($('buildOrientationsList')) $('buildOrientationsList').innerHTML = buildOrientationRequirements.map(item => {
    const fileName = String(item.driveFile?.name || '').trim();
    const label = item.sku.startsWith('DRIVEFILE:') ? fileName || item.title || 'Custom file' : item.sku;
    const reason = item.status === 'stale' ? 'Drive file changed' : 'not oriented';
    return `<li><a href="/print_config.html?walkthrough=urgent&amp;orient=${encodeURIComponent(item.sku)}">${escapeHtml(label)}${fileName && label !== fileName ? ` (${escapeHtml(fileName)})` : ''} — ${reason}</a></li>`;
  }).join('');
}
async function fetchBuildOrientations() {
  try {
    const data = await readBuildResponse(await fetch('/api/print-queue/orientation-requests', { headers: { Accept: 'application/json' } }));
    buildOrientationsError = '';
    renderBuildOrientations(data.requirements);
  } catch (_) {
    buildOrientationsError = 'Could not check required orientations. Refresh to try again.';
    renderBuildOrientations();
  }
}
async function clearUnusedBuildOrientations() {
  if (buildBusy || buildOrientationsBusy) return;
  buildOrientationsBusy = true; renderBuildControls();
  try {
    const data = await readBuildResponse(await fetch('/api/print-queue/orientation-requests/clear-unused', {
      method: 'POST', headers: { Accept: 'application/json' },
    }));
    buildOrientationsError = ''; renderBuildOrientations(data.requirements);
    setBuildStatus(data.removedCount ? `Cleared ${data.removedCount} unused orientation ${data.removedCount === 1 ? 'flag' : 'flags'}.`
      : 'No unused flags found. Remaining files are still needed by queued work or saved builds.', 'success');
  } catch (error) { setBuildStatus(error.message, 'error'); }
  finally { buildOrientationsBusy = false; renderBuildControls(); }
}
function rememberPreparedTask(id) {
  initiatedPrepareTaskId = id || '';
  try {
    if (id) window.sessionStorage?.setItem('slsBuilds.prepareTask', id);
    else window.sessionStorage?.removeItem('slsBuilds.prepareTask');
  } catch (_) { /* Preparing still works if browser storage is unavailable. */ }
}
function isOwnPreparedTask(task) {
  if (!initiatedPrepareTaskId) {
    try { initiatedPrepareTaskId = window.sessionStorage?.getItem('slsBuilds.prepareTask') || ''; } catch (_) {}
  }
  return task?.operation === 'prepare' && task.id === initiatedPrepareTaskId;
}
function rememberBuildActionTask(id) {
  try {
    if (id) window.sessionStorage?.setItem('slsBuilds.actionTask', id);
    else window.sessionStorage?.removeItem('slsBuilds.actionTask');
  } catch (_) { /* The operator still sees the saved task if storage is unavailable. */ }
}
function isOwnBuildActionTask(task) {
  try { return Boolean(task?.id && window.sessionStorage?.getItem('slsBuilds.actionTask') === task.id); }
  catch (_) { return false; }
}
function buildOrientationWalkthroughUrl(requirements = []) {
  const url = new URL('/print_config.html', window.location.origin);
  url.searchParams.set('walkthrough', 'urgent');
  if (requirements[0]?.sku) url.searchParams.set('orient', requirements[0].sku);
  const destination = new URL('/print_build.html', window.location.origin);
  if (savedProject?.id) destination.searchParams.set('project', savedProject.id);
  url.searchParams.set('returnTo', `${destination.pathname}${destination.search}`);
  return `${url.pathname}${url.search}`;
}
function openBuildOrientations(requirements) {
  buildOrientationsError = ''; renderBuildOrientations(requirements);
  const href = buildOrientationWalkthroughUrl(requirements);
  $('buildStatusActions').innerHTML = `<a class="print-queue-status-action" href="${escapeHtml(href)}">Orient files before packing</a>`;
  if (typeof window.location.assign === 'function') window.location.assign(href);
  else window.location.href = href;
}
function buildComponentScope(operation, extra = {}) {
  return { operation, ...(operation === 'fill_queue' ? { projectId: savedProject.id, revision: savedProject.revision,
    sceneKey: activeBuildKey, queueItemIds: [...new Set(extra.queueItemIds || [])].map(Number).sort((a, b) => a - b) } : {}) };
}
function readBuildComponentDraft(operation) {
  try {
    const value = window.sessionStorage?.getItem(buildComponentDraftKey(operation));
    if (value && value.length <= 2000000) {
      const draft = JSON.parse(value);
      if (draft?.scope?.operation === operation && typeof draft.fingerprint === 'string'
        && Array.isArray(draft.selectedKeys) && draft.selectedKeys.length <= 10000
        && draft.selectedKeys.every(key => typeof key === 'string' && key.length <= 1000)
        && (draft.quantities === undefined || Array.isArray(draft.quantities) && draft.quantities.length <= 10000
          && draft.quantities.every(entry => typeof entry?.key === 'string' && entry.key.length <= 1000
            && Number.isSafeInteger(entry.quantity) && entry.quantity > 0))) return draft;
    }
  } catch (_) { /* The same-page draft remains usable without storage. */ }
  return buildComponentDrafts.get(operation) || null;
}
function rememberBuildComponentDraft(scope, selection) {
  const draft = { scope, fingerprint: selection.fingerprint, selectedKeys: [...selection.selectedKeys],
    ...(selection.quantities ? { quantities: selection.quantities.map(entry => ({ ...entry })) } : {}) };
  buildComponentDrafts.set(scope.operation, draft);
  try { window.sessionStorage?.setItem(buildComponentDraftKey(scope.operation), JSON.stringify(draft)); }
  catch (_) { /* A refresh may require choosing again when storage is unavailable. */ }
}
function forgetBuildComponentDraft(operation) {
  buildComponentDrafts.delete(operation);
  try { window.sessionStorage?.removeItem(buildComponentDraftKey(operation)); } catch (_) {}
}
function buildComponentLocations(part) {
  return `Main: ${escapeHtml(part.primaryLocation || 'Not set')}${part.secondaryLocation
    ? ` · ${part.isOverstock ? 'Overstock' : 'Secondary'}: ${escapeHtml(part.secondaryLocation)}` : ''}`;
}
function confirmBuildComponents(review, scope) {
  const parts = review.groups.flatMap(group => group.parts);
  const draft = readBuildComponentDraft(scope.operation);
  const sameScope = draft && JSON.stringify(draft.scope) === JSON.stringify(scope);
  const compatible = sameScope && draft.fingerprint === review.fingerprint;
  const savedQuantities = new Map((compatible ? draft.quantities || [] : []).map(entry => [entry.key, entry.quantity]));
  const quantities = new Map(), previousPositive = new Map(), indexes = new Map();
  const readQuantity = part => {
    const raw = quantities.get(part.key), value = Number(raw);
    return /^\d+$/.test(raw) && Number.isSafeInteger(value) && value >= 0 && value <= part.quantity ? value : null;
  };
  parts.forEach((part, index) => {
    const suggested = Number.isSafeInteger(part.suggestedQuantity) && part.suggestedQuantity >= 0
      && part.suggestedQuantity <= part.quantity ? part.suggestedQuantity
      : part.isOverstock === true && String(part.secondaryLocation || '').trim() ? 0 : part.quantity;
    const saved = savedQuantities.get(part.key);
    const quantity = compatible ? draft.selectedKeys.includes(part.key)
      ? Number.isSafeInteger(saved) && saved > 0 && saved <= part.quantity ? saved : part.quantity : 0 : suggested;
    quantities.set(part.key, String(quantity)); previousPositive.set(part.key, quantity || part.quantity); indexes.set(part.key, index);
  });
  const selection = (includeFullQuantities = false) => {
    const chosen = parts.filter(part => readQuantity(part) > 0);
    return { fingerprint: review.fingerprint, selectedKeys: chosen.map(part => part.key),
      ...(includeFullQuantities || chosen.some(part => readQuantity(part) !== part.quantity)
        ? { quantities: chosen.map(part => ({ key: part.key, quantity: readQuantity(part) })) } : {}) };
  };
  if (!parts.length) { rememberBuildComponentDraft(scope, selection()); return Promise.resolve(selection()); }
  const dialog = $('buildComponentsDialog');
  if (!dialog?.showModal) throw new Error('This browser cannot show the sub-part choices. Use an up-to-date browser; no file checks or builds were started.');
  $('buildComponentsChanged').hidden = !sameScope || compatible;
  $('buildComponentsGroups').innerHTML = review.groups.filter(group => group.parts.length).map(group => `<fieldset class="build-component-group">
    <legend><strong>${escapeHtml(group.sku || group.title)}</strong><span> × ${escapeHtml(group.quantity)}</span></legend>
    ${group.title && group.title !== group.sku ? `<p class="build-component-group__title">${escapeHtml(group.title)}</p>` : ''}
    <p class="build-component-locations">${buildComponentLocations(group)}</p>
    ${group.parts.map(part => {
      const index = indexes.get(part.key);
      return `<div class="build-component-row"><label class="build-component-row__choice" for="buildComponentCheck-${index}"><input id="buildComponentCheck-${index}" type="checkbox" data-build-component-key="${escapeHtml(part.key)}" ${readQuantity(part) > 0 ? 'checked' : ''} />
        <span><strong>${escapeHtml(part.sku || part.title)}</strong>${part.title && part.title !== part.sku ? `<small>${escapeHtml(part.title)}</small>` : ''}<small>${buildComponentLocations(part)}</small></span></label>
        <label class="build-component-row__quantity" for="buildComponentQuantity-${index}"><span>Print quantity</span><input id="buildComponentQuantity-${index}" type="number" min="0" max="${part.quantity}" step="1" inputmode="numeric" value="${escapeHtml(quantities.get(part.key))}" data-build-component-quantity="${escapeHtml(part.key)}" aria-label="Print quantity for ${escapeHtml(part.sku || part.title)}" aria-describedby="buildComponentRequired-${index} buildComponentError-${index}" /><small id="buildComponentRequired-${index}">Required: ${part.quantity}</small></label>
        <p id="buildComponentError-${index}" class="build-component-error" hidden>Enter a whole number from 0 to ${part.quantity}.</p></div>`;
    }).join('')}
  </fieldset>`).join('');
  const update = () => {
    const chosen = parts.filter(part => readQuantity(part) > 0);
    const quantity = chosen.reduce((sum, part) => sum + readQuantity(part), 0);
    const invalid = parts.filter(part => readQuantity(part) === null);
    for (const part of parts) {
      const index = indexes.get(part.key), invalid = readQuantity(part) === null;
      $(`buildComponentCheck-${index}`).checked = invalid || readQuantity(part) > 0;
      $(`buildComponentQuantity-${index}`).value = quantities.get(part.key);
      $(`buildComponentQuantity-${index}`).setAttribute('aria-invalid', String(invalid));
      $(`buildComponentError-${index}`).hidden = !invalid;
    }
    $('buildComponentsContinue').disabled = invalid.length > 0;
    $('buildComponentsSummary').textContent = invalid.length ? 'Check the highlighted print quantities. Use whole numbers between 0 and the required quantity.'
      : `${chosen.length} of ${parts.length} sub-part entries selected · ${quantity} parts`;
    $('buildComponentsContinue').textContent = chosen.length ? `Continue with ${quantity} sub-parts` : 'Continue without sub-parts';
    if (!invalid.length) rememberBuildComponentDraft(scope, selection(true));
    return invalid.length === 0;
  };
  update();
  return new Promise(resolve => {
    const finish = accepted => {
      $('buildComponentsCancel').removeEventListener('click', cancel);
      $('buildComponentsContinue').removeEventListener('click', proceed);
      $('buildComponentsGroups').removeEventListener('change', change);
      $('buildComponentsGroups').removeEventListener('input', input);
      dialog.removeEventListener('cancel', cancel);
      dialog.close(); resolve(accepted ? selection() : null);
    };
    const cancel = event => { event?.preventDefault(); finish(false); };
    const proceed = () => { if (update()) finish(true); };
    const change = event => {
      const key = event.target?.dataset?.buildComponentKey;
      const part = parts.find(part => part.key === key);
      if (!part) return;
      const quantity = readQuantity(part);
      if (quantity > 0) previousPositive.set(key, quantity);
      quantities.set(key, String(event.target.checked ? previousPositive.get(key) || part.quantity : 0));
      update();
    };
    const input = event => {
      const key = event.target?.dataset?.buildComponentQuantity;
      const part = parts.find(part => part.key === key);
      if (!part) return;
      quantities.set(key, event.target.value);
      const quantity = readQuantity(part);
      if (quantity > 0) previousPositive.set(key, quantity);
      update();
    };
    $('buildComponentsCancel').addEventListener('click', cancel);
    $('buildComponentsContinue').addEventListener('click', proceed);
    $('buildComponentsGroups').addEventListener('change', change);
    $('buildComponentsGroups').addEventListener('input', input);
    dialog.addEventListener('cancel', cancel);
    dialog.showModal();
  });
}
async function checkBuildComponents(operation, extra = {}) {
  setBuildStatus('Choose which sub-parts to include before checking model files…', 'info');
  const scope = buildComponentScope(operation, extra);
  const data = await readBuildResponse(await fetch('/api/print-queue/preform-components', {
    method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json' }, body: JSON.stringify(scope),
  }));
  const review = data.componentReview;
  if (review?.quantitySelectionVersion !== 1) {
    throw new Error('This server needs the sub-part quantity update before preparing builds. Refresh after the update; no file checks or builds were started.');
  }
  if (!review?.fingerprint || !Array.isArray(review.groups) || review.groups.some(group => !Array.isArray(group.parts)
    || group.parts.some(part => typeof part.key !== 'string' || !part.key || !Number.isSafeInteger(part.quantity) || part.quantity < 1
      || part.suggestedQuantity !== undefined && (!Number.isSafeInteger(part.suggestedQuantity)
        || part.suggestedQuantity < 0 || part.suggestedQuantity > part.quantity)))) {
    throw new Error('The sub-part list was incomplete. No file checks or builds were started. Refresh and try again.');
  }
  const selected = await confirmBuildComponents(review, scope);
  if (!selected) setBuildStatus('Build preparation cancelled. No file checks or PreForm work were started.', 'info');
  return selected;
}
const isBuildComponentSelectionError = error => ['PREFORM_COMPONENT_SELECTION_REQUIRED', 'PREFORM_COMPONENT_SELECTION_STALE', 'PREFORM_COMPONENT_QUANTITY_INVALID'].includes(error?.data?.code);
function confirmMissingBuildFiles(preflight) {
  const missing = preflight.missingFiles || [];
  const dialog = $('buildPreflightDialog');
  const description = `${missing.length} ${missing.length === 1 ? 'model file is' : 'model files are'} unavailable. Continue with the available parts, or cancel to fix the files first? Missing parts will stay pending.`;
  if (!dialog?.showModal) return Promise.resolve(window.confirm?.(`${description}\n\n${missing.map(part => `${part.sku || part.title || part.customFileName || 'Model'}${part.quantity ? ` × ${part.quantity}` : ''}: ${part.reason || 'File unavailable'}`).join('\n')}`) === true);
  $('buildPreflightDescription').textContent = description;
  $('buildPreflightFiles').innerHTML = missing.map(part => `<li><strong>${escapeHtml(part.sku || part.title || part.customFileName || 'Model')}${part.quantity ? ` × ${escapeHtml(part.quantity)}` : ''}</strong> — ${escapeHtml(part.reason || 'File unavailable')}</li>`).join('');
  return new Promise(resolve => {
    const finish = accepted => {
      $('buildPreflightCancel').removeEventListener('click', cancel);
      $('buildPreflightContinue').removeEventListener('click', proceed);
      dialog.removeEventListener('cancel', cancel);
      dialog.close(); resolve(accepted);
    };
    const cancel = event => { event?.preventDefault(); finish(false); };
    const proceed = () => finish(true);
    $('buildPreflightCancel').addEventListener('click', cancel);
    $('buildPreflightContinue').addEventListener('click', proceed);
    dialog.addEventListener('cancel', cancel);
    dialog.showModal();
  });
}
async function checkBuildFiles(operation, extra = {}) {
  setBuildStatus('Checking every required model file before contacting PreForm…', 'info');
  const data = await readBuildResponse(await fetch('/api/print-queue/preform-preflight', {
    method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify({ operation, ...(operation !== 'prepare' ? { projectId: savedProject.id,
      revision: savedProject.revision, sceneKey: activeBuildKey } : {}), ...extra }),
  }));
  const preflight = data.preflight;
  if (!preflight?.fingerprint) throw new Error('The model-file check was incomplete. No build was started. Refresh and try again.');
  if (preflight.orientationRequired?.length) {
    setBuildStatus('These files need orientation before packing. Opening the orientation walkthrough…', 'warning');
    openBuildOrientations(preflight.orientationRequired);
    return null;
  }
  if (preflight.missingFiles?.length && !await confirmMissingBuildFiles(preflight)) {
    setBuildStatus('Build preparation cancelled. No PreForm work was started.', 'info');
    return null;
  }
  return { fingerprint: preflight.fingerprint, ...(preflight.missingFiles?.length ? { allowMissing: true,
    missingKeys: preflight.missingFiles.map(part => part.key) } : {}) };
}
function showBuildPreparationError(error, navigate = true) {
  setBuildStatus(error.message, 'error');
  if (isBuildComponentSelectionError(error)) {
    if (error.data.code !== 'PREFORM_COMPONENT_QUANTITY_INVALID') forgetBuildComponentDraft(activeBuildOperation);
    setBuildStatus(`${error.message} Review the sub-part choices again using ${activeBuildOperation === 'fill_queue' ? 'Try selected queued jobs' : 'Prepare new builds'}. No PreForm work was started.`, 'warning');
  } else if (error.data?.code === 'PRINT_ORIENTATION_REQUIRED') {
    if (navigate) openBuildOrientations(error.data.orientationRequired || []);
    else {
      buildOrientationsError = ''; renderBuildOrientations(error.data.orientationRequired);
      $('buildStatusActions').innerHTML = `<a class="print-queue-status-action" href="${escapeHtml(buildOrientationWalkthroughUrl(error.data.orientationRequired || []))}">Orient flagged files, then prepare again</a>`;
    }
  } else if (error.data?.code === 'PREFORM_FILES_CONFIRMATION_REQUIRED') {
    const missing = error.data.preflight?.missingFiles || [];
    setBuildStatus(`${error.message} No PreForm work was started. Check files and try again.${missing.length ? ` Unavailable: ${missing.map(part => part.sku || part.title || 'Model').join(', ')}.` : ''}`, 'warning');
  }
}
async function prepareSlsBuilds(task = null) {
  if (!task && buildBusy) return;
  activeBuildOperation = 'prepare'; setBuildBusy(true);
  $('buildStatusActions').innerHTML = '';
  setBuildStatus('Checking queued parts and saved orientations, then preparing SLS builds…', 'info');
  try {
    if (task && task.status !== 'succeeded') throw buildTaskFailure(task);
    const componentSelection = task ? null : await checkBuildComponents('prepare');
    if (!task && !componentSelection) return;
    const preflight = task ? null : await checkBuildFiles('prepare', { componentSelection });
    if (!task && !preflight) return;
    if (!task) setBuildStatus('Model files checked. Preparing SLS builds…', 'info');
    const data = task ? task.result : await readBuildResponse(await fetch('/api/print-queue/preform-build', {
      method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ queueKey: 'sls', componentSelection, preflight, ...(buildTaskMonitor ? { async: true } : {}) }),
    }));
    if (data.task && buildTaskMonitor) {
      rememberPreparedTask(data.task.id);
      await buildTaskMonitor.watch(data.task);
      return;
    }
    if (data.project?.id) {
      forgetBuildComponentDraft('prepare');
      stockCart = []; selectedIncoming = null; activeBuildKey = ''; buildViewRequested = false;
      setBuildBusy(false);
      await loadSavedBuild(data.project.id);
      const review = getSavedBuildReviewStatus();
      setBuildStatus(review.level === 'ok' ? 'SLS builds prepared and saved for review.'
        : `REVIEW ONLY — ${review.message}`, review.level === 'ok' ? 'success' : review.level);
    } else {
      const issues = [...(data.manifest?.missingFiles || []), ...(data.manifest?.skippedCustomItems || [])]
        .map(part => `${part.sku || part.title || part.customFileName || 'Model'}: ${part.reason || 'file unavailable'}`);
      setBuildStatus(issues.length
        ? `No saved build was created. ${issues.join('; ')}. Add or correct these model files, then prepare again.`
        : 'No saved build was created. Check the PreForm connection and build settings before retrying.', 'warning');
    }
    rememberPreparedTask('');
  } catch (error) {
    if (error.data?.task && buildTaskMonitor) {
      await buildTaskMonitor.watch(error.data.task);
      setBuildStatus('A build task is already running. Follow its progress above; refreshing reconnects to it.', 'info');
    } else {
      showBuildPreparationError(error);
      if (!task && buildTaskMonitor && !error.data) buildTaskMonitor.discover();
    }
    if (task) rememberPreparedTask('');
  } finally {
    activeBuildOperation = ''; setBuildBusy(false);
    fetchBuildOrientations();
  }
}
function buildTaskFailure(task) {
  const data = task.error || {};
  const error = new Error(data.message || data.error || 'The build task was interrupted. Check saved builds, then retry.');
  error.data = data;
  return error;
}
function initializeBuildTasks() {
  if (!window.createPreformTaskMonitor) return;
  buildTaskMonitor = window.createPreformTaskMonitor({ prefix: 'buildTask',
    onUnsupported() { buildTaskMonitor = null; buildTaskBusy = false; setBuildBusy(buildRequestBusy); },
    onState(task, state) {
      buildTaskBusy = state.active || state.discovering;
      if (state.active && task?.operation === 'prepare') activeBuildOperation = 'prepare';
      setBuildBusy(buildRequestBusy);
    },
    async onFinished(task) {
      await fetchBuildOrientations();
      const resultProject = task.result?.project || task.error?.project;
      if (resultProject?.returnedToQueueAt || resultProject?.isRedundant) {
        clearReturnedBuildDownloads(resultProject.id);
        if (savedProject?.id === resultProject.id) { savedProject = resultProject; renderBuildProject(); }
        setBuildStatus('The old build is redundant — its parts were returned to Needs Printed. Choose Prepare SLS Builds here to pack them again.', 'warning');
        $('buildStatusActions').innerHTML = '';
        if (isOwnPreparedTask(task)) rememberPreparedTask('');
        return;
      }
      if (isOwnPreparedTask(task)) { await prepareSlsBuilds(task); return; }
      if (!savedProject || task.operation === 'prepare' || task.projectId !== savedProject.id) {
        const requestedProject = new URLSearchParams(window.location.search).get('project');
        if (task.status === 'succeeded' && resultProject?.id) {
          // A shop-wide task can belong to another operator. Keep a fresh
          // workspace empty until a project is deliberately opened.
          setBuildStatus(savedProject || requestedProject ? 'A build task completed. Your selected project is unchanged.'
            : 'A build task completed. Open its saved project to review it.', 'info');
          $('buildStatusActions').innerHTML = `<a class="print-queue-status-action" href="/print_build.html?project=${encodeURIComponent(resultProject.id)}">Review the completed build</a>`;
        }
        else if (task.status !== 'succeeded') showBuildPreparationError(buildTaskFailure(task), false);
        return;
      }
      await actOnBuild(task.operation, {}, task);
    },
  });
  buildTaskMonitor.discover();
}
async function returnBuildPartsToQueue() {
  if (buildBusy || !savedProject || isReturnedBuildProject() || savedProject.canReturnToQueue === false) return;
  if (!window.confirm('Return every part in this saved project to Needs Printed? This marks the old project and all its builds as redundant, including any approved but unprinted builds. Quantities, sub-parts and instructions are kept.\n\nConfirm that none of these parts have been printed yet. You can then return other projects and prepare them all together.')) return;
  return actOnBuild('return_to_queue');
}
async function actOnBuild(operation, extra = {}, task = null) {
  if ((!task && buildBusy) || !savedProject || isReturnedBuildProject()) return;
  const selectedKey = activeBuildKey;
  activeBuildOperation = operation;
  setBuildBusy(true);
  $('buildStatusActions').innerHTML = '';
  setBuildStatus(operation === 'return_to_queue' ? 'Returning this project’s parts to Needs Printed…'
    : operation === 'approve' ? 'Approving all builds and moving fully packed jobs to In Build…'
    : operation === 'repack' ? 'Repacking all builds for fresh review. Queue stages stay unchanged. This can take several minutes…'
      : extra.parts?.some((part) => part.fillRemaining) ? 'Filling the remaining space with overstock. PreForm will determine how many copies fit. This can take several minutes…'
        : 'Updating the saved build. Packing can take several minutes…');
  let submitted = Boolean(task);
  try {
    if (task && task.status !== 'succeeded') throw buildTaskFailure(task);
    if (!task && operation === 'fill_queue') {
      const componentSelection = await checkBuildComponents(operation, extra);
      if (!componentSelection) return;
      extra = { ...extra, componentSelection };
    }
    const preflight = !task && ['repack', 'rebuild', 'fill_queue', 'overstock'].includes(operation) ? await checkBuildFiles(operation, extra) : null;
    if (!task && ['repack', 'rebuild', 'fill_queue', 'overstock'].includes(operation) && !preflight) return;
    if (preflight) setBuildStatus('Model files checked. Preparing and packing the build…', 'info');
    submitted = true;
    const data = task ? task.result : await readBuildResponse(await fetch(`/api/preform-projects/${encodeURIComponent(savedProject.id)}/actions`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ operation, ...(operation !== 'approve' ? { sceneKey: activeBuildKey } : {}), revision: savedProject.revision, ...extra,
        ...(preflight ? { preflight } : {}),
        ...(buildTaskMonitor && !['return_to_queue', 'approve'].includes(operation) ? { async: true } : {}) }),
    }));
    if (data.task && buildTaskMonitor) { rememberBuildActionTask(data.task.id); await buildTaskMonitor.watch(data.task); return; }
    if (operation === 'fill_queue') forgetBuildComponentDraft('fill_queue');
    savedProject = data.project;
    if (operation === 'approve') {
      savedProjectList = [savedProject, ...savedProjectList.filter(project => project.id !== savedProject.id)];
      renderSavedProjectChoices();
      renderBuildProject();
      const review = getSavedBuildReviewStatus();
      const messages = ['Builds approved.'];
      if (Array.isArray(data.movedItemIds)) {
        const count = data.movedItemIds.length;
        messages.push(`${count || 'No'} ${count === 1 ? 'job' : 'jobs'} moved to In Build.`);
      }
      if (savedProject.hasIssues) messages.push('Incomplete jobs stay in Needs Printed.');
      messages.push('The next printer sync will check for active and finished jobs. You can move unmatched jobs manually.');
      if (review.level !== 'ok') messages.push(`Saved-file warning — ${review.message}`);
      setBuildStatus(messages.join(' '), review.level !== 'ok' ? review.level : 'success');
      return;
    }
    if (operation === 'return_to_queue') {
      clearReturnedBuildDownloads(savedProject.id);
      savedProjectList = savedProjectList.filter(project => project.id !== savedProject.id);
      stockCart = []; incomingQueue = []; selectedIncoming = new Set(); buildRecovery = null;
      buildRecoverySequence += 1;
      renderBuildProject();
      setBuildStatus(`Returned ${data.returnedItemCount} ${data.returnedItemCount === 1 ? 'job' : 'jobs'} to Needs Printed. The old project and all its builds are now redundant. Quantities and instructions are unchanged. Return any other saved projects you want to combine, then choose Prepare SLS Builds to pack them together.`, 'success');
      $('buildStatusActions').innerHTML = '';
      return;
    }
    activeBuildKey = operation !== 'rebuild' && savedProject.builds.some((build) => build.key === selectedKey) ? selectedKey
      : savedProject.builds[0]?.key;
    if (operation === 'overstock') stockCart = (data.notFitParts || [])
      .filter((part) => part.sku).map((part) => ({ sku: part.sku, title: part.title, quantity: part.quantity, ...(part.fillRemaining ? { fillRemaining: true } : {}) }));
    if (operation === 'rebuild') {
      const recoveredStock = new Map((data.recoveredParts || []).filter((part) => part.purpose === 'overstock').map((part) => [part.sku, part.quantity]));
      stockCart = stockCart.map((part) => ({ ...part, quantity: part.quantity - (recoveredStock.get(part.sku) || 0) })).filter((part) => part.quantity > 0);
    }
    await fetchIncomingJobs();
    renderBuildProject();
    refreshBuildRecovery(true);
    await showBuildContents();
    const partsLabel = (parts) => parts.map((part) => `${part.sku || part.title} × ${part.quantity}`).join(', ');
    const review = getSavedBuildReviewStatus();
    setBuildStatus(review.level !== 'ok' ? `REVIEW ONLY — ${review.message} The saved file remains available for inspection.` : operation === 'overstock'
      ? `Saved. Added ${partsLabel(data.acceptedParts || []) || data.addedCount} to the build and print list.${data.layoutRepacked ? ' The complete layout was repacked with its cages; review the updated FORM before printing.' : ''}${data.notFitParts?.length ? ` Did not fit and were left out: ${data.notFitParts.map((part) => part.fillRemaining ? `${part.sku} (no space remaining)` : partsLabel([part])).join(', ')}.` : ''}${data.cageFillLimitReached ? ' Added the limit of 1,000 parts in one attempt; use Fill again if you want to add more.' : ''}`
      : operation === 'fill_queue' ? `Saved. ${data.addedCount} parts added here.${data.layoutRepacked ? ' The complete layout was repacked with its cages; review the updated FORM before printing.' : ''}${data.createdBuildCount ? ` ${data.createdBuildCount} further builds saved for the remaining work.` : ''}${data.unavailableParts?.length ? ` Missing files were skipped: ${partsLabel(data.unavailableParts)}.` : ''}`
        : operation === 'repack' ? `This project's builds have been repacked. Download the updated .form file for review, then approve the builds again. Queue stages are unchanged.${savedProject.hasIssues ? ' Missing model files remain listed below.' : ''}`
          : operation === 'rebuild' ? `Builds regenerated with the recovered models. Download the updated .form file for review, then approve the builds again.${savedProject.hasIssues ? ' Remaining missing models are listed above.' : ''}`
          : 'Saved build updated.', review.level !== 'ok' ? review.level : data.notFitCount ? 'info' : 'success');
  } catch (err) {
    if (err.data?.task && buildTaskMonitor) {
      await buildTaskMonitor.watch(err.data.task);
      setBuildStatus('A build task is already running. Its progress is shown above; refreshing will reconnect to it.', 'info');
      return;
    }
    if (err.data?.project?.id === savedProject.id) savedProject = err.data.project;
    else if (submitted && !isBuildComponentSelectionError(err) && !['PRINT_ORIENTATION_REQUIRED', 'PREFORM_FILES_CONFIRMATION_REQUIRED'].includes(err.data?.code) && !['return_to_queue', 'approve'].includes(operation) && (task || !buildTaskMonitor)) savedProject = { ...savedProject, reviewStatus: { level: 'error', reviewOnly: true,
      message: `The last build update failed: ${err.message}` } };
    renderBuildProject();
    showBuildPreparationError(err, !task || isOwnBuildActionTask(task));
    if (!task && buildTaskMonitor && !err.data) buildTaskMonitor.discover();
  } finally { if (task && isOwnBuildActionTask(task)) rememberBuildActionTask(''); activeBuildOperation = ''; setBuildBusy(false); }
}

async function showBuildContents() {
  const sequence = ++buildViewSequence;
  buildViewReady = false;
  buildViewLoading = false;
  if (buildViewer) { buildViewer.destroy(); buildViewer = null; }
  $('buildViewerContainer').hidden = !buildViewRequested;
  $('buildViewerHint').hidden = buildViewRequested;
  $('buildResetView').hidden = true;
  $('buildLoadView').hidden = false;
  $('buildLoadView').textContent = 'Load 3D view';
  renderBuildControls();
  const build = currentBuild();
  if (build?.previewWarnings?.length) {
    // Never show only the exportable subset as though it were the full build.
    $('buildViewerContainer').hidden = true;
    $('buildViewerHint').hidden = false;
    $('buildLoadView').hidden = true;
    return;
  }
  if (!build || !buildViewRequested) return;
  buildViewLoading = true;
  $('buildViewerStatus').textContent = 'Loading the actual packed geometry…';
  renderBuildControls();
  try {
    const [THREE, loaderModule, controlsModule] = await Promise.all([
      import('three'), import('three/addons/loaders/STLLoader.js'), import('three/addons/controls/OrbitControls.js'),
    ]);
    const contents = await Promise.all(Object.entries(build.previews || {}).map(async ([purpose, url]) => {
      const response = await fetch(url, { headers: { Accept: 'application/octet-stream' } });
      if (!response.ok) throw new Error('Could not load the saved build geometry. Refresh the build to retry.');
      return { purpose, buffer: await response.arrayBuffer() };
    }));
    if (sequence !== buildViewSequence) return;
    if (!contents.length) throw new Error('No 3D preview is available for this saved build.');
    const canvas = $('buildCanvas');
    const context = canvas.getContext('webgl2', { antialias: true }) || canvas.getContext('webgl', { antialias: true });
    if (!context) throw new Error('WebGL is not available in this browser.');
    const precision = context.getShaderPrecisionFormat.bind(context);
    context.getShaderPrecisionFormat = (shader, type) => precision(shader, type) || { rangeMin: 127, rangeMax: 127, precision: 23 };
    const renderer = new THREE.WebGLRenderer({ canvas, context, antialias: true, precision: 'mediump' });
    renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
    renderer.setClearColor(0x101820);
    const scene = new THREE.Scene();
    const dimensions = build.dimensions || { x: 165, y: 165, z: 300 };
    const resources = [];
    const objects = [];
    for (const content of contents) {
      const geometry = new loaderModule.STLLoader().parse(content.buffer);
      geometry.computeVertexNormals();
      const material = new THREE.MeshStandardMaterial({ color: content.purpose === 'overstock' ? 0xf5a35c : 0x62b4ef, roughness: .65, side: THREE.DoubleSide });
      const mesh = new THREE.Mesh(geometry, material);
      scene.add(mesh); objects.push(mesh); resources.push(geometry, material);
    }
    const boxGeometry = new THREE.BoxGeometry(dimensions.x, dimensions.y, dimensions.z);
    const edgeGeometry = new THREE.EdgesGeometry(boxGeometry);
    const edgeMaterial = new THREE.LineBasicMaterial({ color: 0x93a6b8, transparent: true, opacity: .6 });
    const chamber = new THREE.LineSegments(edgeGeometry, edgeMaterial);
    chamber.position.z = dimensions.z / 2;
    scene.add(chamber); resources.push(boxGeometry, edgeGeometry, edgeMaterial);
    const targetGeometry = new THREE.EdgesGeometry(new THREE.PlaneGeometry(dimensions.x, dimensions.y));
    const targetMaterial = new THREE.LineBasicMaterial({ color: 0x57d09a });
    const heightTarget = new THREE.LineSegments(targetGeometry, targetMaterial);
    heightTarget.position.z = dimensions.z * .9;
    scene.add(heightTarget); resources.push(targetGeometry, targetMaterial);
    scene.add(new THREE.HemisphereLight(0xffffff, 0x263140, 2));
    const light = new THREE.DirectionalLight(0xffffff, 2.3);
    light.position.set(dimensions.x, -dimensions.y, dimensions.z * 2);
    scene.add(light);
    const camera = new THREE.PerspectiveCamera(40, 1, .1, dimensions.z * 30);
    camera.up.set(0, 0, 1);
    const controls = new controlsModule.OrbitControls(camera, canvas);
    controls.enableDamping = true;
    function reset() {
      const radius = Math.hypot(dimensions.x, dimensions.y, dimensions.z) / 2;
      const distance = radius / Math.sin(camera.fov * Math.PI / 360) / Math.min(1, camera.aspect) * 1.12;
      controls.target.set(0, 0, dimensions.z / 2);
      const offset = new THREE.Vector3(dimensions.x * 1.5, -dimensions.y * 2, dimensions.z * .8).normalize().multiplyScalar(distance);
      camera.position.copy(controls.target).add(offset);
      controls.update();
    }
    reset();
    const resize = () => {
      const rect = canvas.getBoundingClientRect();
      renderer.setSize(Math.max(1, rect.width), Math.max(1, rect.height), false);
      camera.aspect = Math.max(1, rect.width) / Math.max(1, rect.height);
      camera.updateProjectionMatrix();
      reset();
    };
    const observer = new ResizeObserver(resize);
    observer.observe(canvas); resize();
    let frame;
    const draw = () => { frame = requestAnimationFrame(draw); controls.update(); renderer.render(scene, camera); };
    draw();
    buildViewer = {
      reset,
      destroy() { cancelAnimationFrame(frame); observer.disconnect(); controls.dispose(); resources.forEach((entry) => entry.dispose()); renderer.dispose(); },
    };
    buildViewReady = true;
    $('buildLoadView').hidden = true;
    $('buildResetView').hidden = false;
    $('buildViewerStatus').textContent = `Blue: queued · Orange: overstock · Green outline: 90% height${build.hasNativeFormParts ? ' · FORM base meshes shown; download the project to inspect textures.' : ''}`;
    renderBuildControls();
  } catch (err) {
    if (sequence === buildViewSequence) {
      $('buildViewerStatus').textContent = err.message;
      $('buildLoadView').textContent = 'Retry 3D view';
    }
  } finally {
    if (sequence === buildViewSequence) { buildViewLoading = false; renderBuildControls(); }
  }
}

document.addEventListener('DOMContentLoaded', () => {
  $('buildCopyName')?.addEventListener('click', copySelectedBuildName);
  $('buildPrepare')?.addEventListener('click', () => prepareSlsBuilds());
  $('buildClearUnusedOrientations')?.addEventListener('click', clearUnusedBuildOrientations);
  $('buildProjectSelect').addEventListener('change', () => { activeBuildKey = ''; buildContentsScope = 'build'; stockCart = []; selectedIncoming = null; buildViewRequested = false; loadSavedBuild($('buildProjectSelect').value); });
  $('buildStartFresh')?.addEventListener('click', () => loadSavedBuild(''));
  $('buildSceneSelect').addEventListener('change', async () => {
    activeBuildKey = $('buildSceneSelect').value; buildContentsScope = 'build'; stockCart = []; renderBuildProject(); await showBuildContents();
  });
  for (const button of document.querySelectorAll('[data-build-contents-scope]')) {
    button.addEventListener('click', () => {
      buildContentsScope = button.dataset.buildContentsScope;
      renderBuildContentsTable(); renderBuildControls();
    });
  }
  $('buildParts').addEventListener('click', async (event) => {
    const button = event.target.closest('[data-build-contents-key]');
    if (!button || buildBusy) return;
    activeBuildKey = button.dataset.buildContentsKey;
    buildContentsScope = 'build'; stockCart = [];
    renderBuildProject(); await showBuildContents();
  });
  $('buildRefresh').addEventListener('click', () => { selectedIncoming = null; loadStockCatalog(); loadSavedBuild(savedProject?.id || ''); fetchBuildOrientations(); });
  $('buildResetView').addEventListener('click', () => buildViewer?.reset());
  $('buildLoadView').addEventListener('click', () => { buildViewRequested = true; showBuildContents(); });
  $('buildRetry').addEventListener('click', () => actOnBuild('rebuild'));
  $('buildRepack').addEventListener('click', () => actOnBuild('repack'));
  $('buildReturnToQueue')?.addEventListener('click', returnBuildPartsToQueue);
  $('buildApprove').addEventListener('click', () => actOnBuild('approve'));
  $('buildStockSearch').addEventListener('input', () => { stockMatchIndex = 0; renderStockSearch(); });
  $('buildStockSearch').addEventListener('keydown', (event) => {
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      stockMatchIndex = Math.max(0, Math.min(stockMatches.length - 1, stockMatchIndex + (event.key === 'ArrowDown' ? 1 : -1)));
      renderStockSearch();
    } else if (event.key === 'Enter' && stockMatches[stockMatchIndex]) {
      event.preventDefault(); addStockSuggestion(stockMatches[stockMatchIndex].sku);
    } else if (event.key === 'Escape') { $('buildStockSearch').value = ''; renderStockSearch(); }
  });
  $('buildStockMatches').addEventListener('click', (event) => {
    const button = event.target.closest('[data-stock-sku]');
    if (button) addStockSuggestion(button.dataset.stockSku);
  });
  $('buildStockCart').addEventListener('change', (event) => {
    if (buildBusy) return;
    const fillSku = event.target.dataset.stockFill;
    if (fillSku) {
      for (const part of stockCart) part.fillRemaining = part.sku === fillSku && event.target.checked;
      renderStockCart();
      return;
    }
    const sku = event.target.dataset.stockQuantity;
    const part = stockCart.find((item) => item.sku === sku);
    if (part) part.quantity = Number(event.target.value);
  });
  $('buildStockCart').addEventListener('click', (event) => {
    const button = event.target.closest('[data-stock-remove]');
    if (button) { stockCart = stockCart.filter((item) => item.sku !== button.dataset.stockRemove); renderStockCart(); }
  });
  $('buildPackStock').addEventListener('click', () => {
    if (stockCart.some((part) => !part.fillRemaining && (!Number.isInteger(part.quantity) || part.quantity < 1 || part.quantity > 1000))) {
      setBuildStatus('Enter a whole-number quantity between 1 and 1000 for each suggested part.', 'error'); return;
    }
    actOnBuild('overstock', { parts: stockCart.map(({ sku, quantity, fillRemaining }) => fillRemaining ? { sku, fillRemaining: true } : { sku, quantity }) });
  });
  $('buildIncomingJobs').addEventListener('change', (event) => {
    const id = Number(event.target.dataset.incomingId);
    if (event.target.checked) selectedIncoming.add(id); else selectedIncoming.delete(id);
    renderBuildControls();
  });
  $('buildFillQueue').addEventListener('click', () => actOnBuild('fill_queue', { queueItemIds: [...selectedIncoming] }));
  $('buildParts').addEventListener('click', (event) => {
    const button = event.target.closest('[data-overstock-remove]');
    if (button) actOnBuild('remove_overstock', { sku: button.dataset.overstockRemove });
  });
  loadSavedBuild().finally(initializeBuildTasks); loadStockCatalog(); fetchBuildOrientations();
  window.addEventListener('focus', () => {
    if (!buildBusy) { refreshBuildRecovery(true); refreshOtherBuildRecovery(true); }
    if (buildTaskMonitor && !buildTaskMonitor.active) buildTaskMonitor.discover();
  });
  window.addEventListener('storage', (event) => { if (event.key === 'printModelOrientationUpdatedAt' && !buildBusy) { refreshBuildRecovery(true); refreshOtherBuildRecovery(true); } });
  window.setInterval(() => { if (!buildBusy && !document.hidden) { refreshBuildRecovery(); refreshOtherBuildRecovery(); } }, 30000);
});
