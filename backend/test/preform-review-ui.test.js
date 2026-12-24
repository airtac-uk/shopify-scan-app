const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const frontend = path.join(__dirname, '../../frontend/public/js');
const clone = value => JSON.parse(JSON.stringify(value));
const href = '/api/preform-projects/project-1/review';
const project = (reviewStatus = { level: 'ok', reviewOnly: false, message: 'Packing verified.', issues: [] }) => ({
  id: 'project-1', revision: 2, createdAt: '2026-12-14T12:00:00Z', hasIssues: false,
  reviewDownloadUrl: href, reviewUrl: '/print_build.html?project=project-1', exportUrl: null,
  missingFiles: [], skippedCustomItems: [], reviewStatus,
  builds: [{ key: 'scene-1', index: 1, state: 'open', count: 1, releasedAt: null,
    parts: [{ sku: 'A', quantity: 1 }], previews: {}, readiness: { eligible: true, heightRatio: .95, density: .25 } }],
});
const warning = { level: 'warning', reviewOnly: true, message: 'Missing models were left out.', issues: [{ code: 'MISSING_PARTS', message: 'Missing B' }] };
const failure = { level: 'error', reviewOnly: true, message: 'Packing failed. The saved layout may be invalid.', issues: [{ code: 'PACKING_FAILED', message: 'Packing failed' }] };

function fixture(script, { cached = [], initialProject = project() } = {}) {
  const elements = new Map();
  const element = id => {
    if (!elements.has(id)) elements.set(id, { textContent: '', innerHTML: '', dataset: {}, style: {}, value: '', hidden: false,
      classList: { toggle() {} }, setAttribute() {}, getAttribute() { return null; }, addEventListener() {} });
    return elements.get(id);
  };
  const state = { project: clone(initialProject), actionError: null,
    recovery: { entries: [], readyCount: 0, orientationRequiredCount: 0 }, failList: false, calls: [] };
  const response = (data, ok = true) => ({ ok, json: async () => clone(data) });
  const context = vm.createContext({
    console, URL, URLSearchParams, Map, Set,
    document: { body: { dataset: { printQueueKey: 'sls' } }, getElementById: element,
      querySelectorAll: () => [], addEventListener() {} },
    window: { location: { origin: 'http://review.fixture', href: 'http://review.fixture/print_build.html?project=project-1', search: '' },
      history: { replaceState() {} }, localStorage: { getItem: () => JSON.stringify(cached), setItem() {} }, setTimeout() {} },
    fetch: async (url, options = {}) => {
      const pathname = new URL(url, 'http://review.fixture').pathname;
      state.calls.push({ pathname, method: options.method || 'GET', ...(options.body ? { body: JSON.parse(options.body) } : {}) });
      if (pathname.endsWith('/preform-preflight')) return response({ success: true, preflight: { fingerprint: 'checked-files', missingFiles: [], orientationRequired: [] } });
      if (pathname.endsWith('/actions')) return state.actionError
        ? response({ success: false, ...state.actionError, project: state.project }, false)
        : response({ success: true, project: state.project, movedItemIds: state.movedItemIds, repackedBuildCount: 1 });
      if (pathname === '/api/preform-projects') return response({ success: !state.failList, projects: [state.project] }, !state.failList);
      if (pathname === '/api/preform-projects/project-1') return response({ success: true, project: state.project });
      if (pathname.endsWith('/recovery')) return response({ success: true, revision: state.project.revision,
        recovery: state.recovery, reviewStatus: state.project.reviewStatus });
      if (pathname === '/api/print-queue/orientation-requests') return response({ success: true,
        requirements: state.recovery.entries.map(entry => ({ sku: entry.orientationKey, driveFile: { name: `${entry.sku}.stl` } })) });
      return response({ success: true, items: [], requirements: [], projects: [] });
    },
  });
  vm.runInContext(fs.readFileSync(path.join(frontend, script), 'utf8'), context);
  const run = code => vm.runInContext(code, context);
  return { state, element, run,
    setProject(value = state.project) {
      if (script === 'print-build.js') run(`savedProject = ${JSON.stringify(value)}; activeBuildKey = 'scene-1'; renderBuildProject();`);
      else state.project = clone(value);
    },
  };
}

test('print queue keeps one SLS builds navigation link and hides cached build controls', () => {
  const html = fs.readFileSync(path.join(frontend, '../print_queue.html'), 'utf8');
  assert.match(html, /href="\/print_build.html">SLS builds<\/a>/);
  assert.doesNotMatch(html, /id="printQueueBuildBtn"|id="printQueueSavedBuilds"|id="printQueueUrgentOrientations"/);
  const f = fixture('print-queue.js', { cached: [
    { href, label: 'Download for review (.form)' },
    { href: '/api/preform-projects/project-1/manifest', label: 'Download Manifest' },
    { href: '/api/print-queue/preform-builds/legacy/form/download', label: 'Download old build' },
    { href: '/print_config.html?walkthrough=urgent', label: 'Orient all files' },
  ] });
  f.run('setStatus("Ready", "info", [{ href: "/awaiting_parts.html", label: "Awaiting parts" }])');
  const actions = f.element('printQueueStatusActions').innerHTML;
  assert.match(actions, /Awaiting parts/);
  assert.doesNotMatch(actions, /preform-projects|preform-builds|print_config|Download|Orient all/);
});

test('print queue shows a compact build attention notice without loading build management or recovery controls', async () => {
  const f = fixture('print-queue.js', { initialProject: { ...project(failure), hasIssues: true } });
  await f.run('fetchSavedPreformProjects()');
  f.run('renderUrgentOrientations([{ sku: "B" }])');
  assert.match(f.element('printQueueBuildNotice').textContent, /1 model needs orientation.*1 saved project needs review.*Open SLS builds/);
  assert.equal(f.element('printQueueBuildNotice').hidden, false);
  assert.ok(f.state.calls.every(call => call.method === 'GET'));
  assert.ok(f.state.calls.every(call => !call.pathname.endsWith('/recovery')));
  assert.equal(f.run('typeof repackSavedPreformProject'), 'undefined');
  assert.equal(f.run('typeof preparePreformBuild'), 'undefined');
  f.state.failList = true;
  await f.run('fetchSavedPreformProjects()');
  assert.match(f.element('printQueueBuildNotice').textContent, /Build status could not be checked/);
});

test('running build progress does not disable normal print queue operations', () => {
  const f = fixture('print-queue.js');
  f.run('preformTaskBusy = true; setLoading(false)');
  assert.equal(f.run('printQueueLoading'), false);
  assert.equal(f.element('printQueueRefreshBtn').disabled, false);
  f.run('setLoading(true)');
  assert.equal(f.run('printQueueLoading'), true);
  assert.equal(f.element('printQueueRefreshBtn').disabled, true);
});

test('the review page displays persistent failure warnings without hiding its saved download', async () => {
  const f = fixture('print-build.js');
  f.setProject();
  f.state.project = project(failure);
  f.state.actionError = { error: 'Packing stopped' };
  await f.run('actOnBuild("repack")');
  assert.equal(f.element('buildStatus').dataset.type, 'error');
  assert.equal(f.element('buildReviewWarning').hidden, false);
  assert.match(f.element('buildReviewWarning').textContent, /REVIEW ONLY.*Packing failed/);
  assert.equal(f.element('buildReviewDownload').hidden, false);
  assert.equal(f.element('buildReviewDownload').href, href);
  assert.match(f.element('buildReviewDownload').textContent, /⚠ Download failed build for review/);
});

test('native FORM cages show their contents without guessing dimensions or multiplying the requested quantity', () => {
  const f = fixture('print-build.js');
  const initial = project();
  initial.builds[0].cages = [{ name: 'Small <parts>', nativeForm: true, quantity: 16 }];
  initial.builds[0].parts = [{ sku: 'KIT', quantity: 1, requiresCage: true, nativeFormCage: true }];
  initial.builds.push({ ...initial.builds[0], key: 'scene-2', index: 2,
    cages: [{ label: 'Pins ×2', quantity: 2, modelSpacingMm: 1.5, holeSizeMm: 2 }],
    parts: [{ sku: 'PINS', quantity: 2, requiresCage: true }], count: 2 });
  f.setProject(initial);
  const html = f.element('buildParts').innerHTML;
  assert.match(html, /Small &lt;parts&gt;.*Native FORM cage.*16 parts/);
  assert.doesNotMatch(html, /NaN|undefined|\bmm\b|<parts>/);
  assert.match(html, /KIT<\/strong><small>Native FORM cage<\/small>[\s\S]*<td>1<\/td>/);
  f.run("buildContentsScope = 'all'; renderBuildContentsTable();");
  const combined = f.element('buildParts').innerHTML;
  assert.match(combined, /Build 1.*Native FORM cage.*16 parts/);
  assert.match(combined, /Build 2.*Pins ×2.*1\.5 mm minimum inside.*2 mm openings/);
  assert.doesNotMatch(combined, /NaN|undefined/);
});

test('a partial review-page update is a warning rather than green success, while a verified update clears the warning', async () => {
  const f = fixture('print-build.js');
  f.setProject();
  f.state.project = { ...project(warning), hasIssues: true, missingFiles: [{ sku: 'B', reason: 'Missing file' }] };
  await f.run('actOnBuild("repack")');
  assert.equal(f.element('buildStatus').dataset.type, 'warning');
  assert.equal(f.element('buildReviewWarning').hidden, false);
  assert.match(f.element('buildReviewDownload').textContent, /incomplete \/ review only/);
  f.state.project = project();
  await f.run('actOnBuild("repack")');
  assert.equal(f.element('buildStatus').dataset.type, 'success');
  assert.equal(f.element('buildReviewWarning').hidden, true);
  assert.equal(f.element('buildReviewDownload').textContent, 'Download for review (.form)');
});

test('manual project approval keeps saved-file warnings visible without imposing fullness or packing gates', () => {
  const f = fixture('print-build.js');
  f.setProject(project({ ...failure, issues: [{ code: 'PACKING_INVALID', message: 'Multiple parts occupy the same position.' }] }));
  assert.equal(f.element('buildApprove').disabled, false);
  assert.equal(f.element('buildReviewDownload').hidden, false);
  f.setProject({ ...project(warning), hasIssues: true, missingFiles: [{ sku: 'B' }] });
  assert.equal(f.element('buildApprove').disabled, false);
  assert.equal(f.element('buildReviewWarning').hidden, false);
  const partial = project(); partial.builds[0].readiness = { eligible: false, heightRatio: .4, density: .1 };
  f.setProject(partial);
  assert.equal(f.element('buildApprove').disabled, false);
  const html = fs.readFileSync(path.join(frontend, '../print_build.html'), 'utf8');
  assert.match(html, /id="buildApprove"[^>]*>BUILDS APPROVED<\/button>/);
  assert.doesNotMatch(html, /buildRelease|buildExport|Release this build|Download released builds/);
});

test('planned builds show compact printer batches while keeping absolute build numbers and saved states', () => {
  const f = fixture('print-build.js');
  const initial = project();
  initial.builds = Array.from({ length: 6 }, (_, index) => ({ ...clone(initial.builds[0]),
    key: `scene-${index + 1}`, index: index + 1, count: 4,
    planning: { batchIndex: Math.floor(index / 4), batchSize: 4, awaitingCount: index === 4 ? 2 : 0 },
    ...(index === 1 ? { releasedAt: '2026-12-14T12:00:00Z' } : {}),
    ...(index === 4 ? { readiness: { eligible: false, heightRatio: .7, density: .17 } } : {}),
  }));
  f.setProject(initial);
  assert.equal(f.element('buildPlanningSummary').textContent, 'Printer batch 1 · build 1 of 4');
  assert.match(f.element('buildSceneSelect').innerHTML, /Batch 1 · Build 2 · for review/);
  f.run("activeBuildKey = 'scene-5'; renderBuildProject();");
  assert.equal(f.element('buildPlanningSummary').hidden, false);
  assert.equal(f.element('buildPlanningSummary').textContent, 'Printer batch 2 · build 1 of 4 · 2 parts for waiting orders');
  assert.match(f.element('buildSceneSelect').innerHTML, /Batch 2 · Build 5 · for review · 70% height \/ 17% density/);
  assert.equal(f.element('buildState').textContent, 'Awaiting approval');
  assert.equal(f.element('buildApprove').disabled, false);
});

test('readable names lead project and build selectors and can be copied for the selected PreForm upload', async () => {
  const f = fixture('print-build.js');
  const initial = project();
  initial.displayName = '16/12 1 of 3 - project-checksum';
  initial.builds = [1, 2, 3].map(index => ({ ...clone(initial.builds[0]), key: `scene-${index}`, index,
    displayName: `16/12 ${index} of 3 - build-checksum-${index}` }));
  f.setProject(initial);
  f.run('renderSavedProjectChoices();');
  assert.match(f.element('buildProjectSelect').innerHTML, />16\/12 1 of 3 - project-checksum/);
  assert.match(f.element('buildSceneSelect').innerHTML, />16\/12 2 of 3 - build-checksum-2/);
  f.run("activeBuildKey = 'scene-2'; renderBuildProject(); window.navigator = { clipboard: { writeText: async value => { window.copiedBuildName = value; } } };");
  assert.equal(f.element('buildPartsTitle').textContent, initial.builds[1].displayName);
  assert.equal(f.element('buildCopyName').disabled, false);
  await f.run('copySelectedBuildName()');
  assert.equal(f.run('window.copiedBuildName'), initial.builds[1].displayName);
  assert.match(f.element('buildStatus').textContent, /Paste this into the build name in PreForm/);
  f.run('savedProject.isRedundant = true; renderBuildProject();');
  assert.equal(f.element('buildCopyName').disabled, true);
});

test('legacy and invalid batch metadata keep existing labels and cannot inject batch markup', () => {
  const f = fixture('print-build.js');
  f.setProject();
  assert.equal(f.element('buildPlanningSummary').hidden, true);
  assert.doesNotMatch(f.element('buildSceneSelect').innerHTML, /Batch/);
  const invalid = project();
  invalid.builds[0].planning = { batchIndex: '<img src=x>', batchSize: 4, awaitingCount: 999 };
  f.setProject(invalid);
  assert.equal(f.element('buildPlanningSummary').hidden, true);
  assert.doesNotMatch(f.element('buildSceneSelect').innerHTML, /img|Batch/);
  f.run("savedProject = null; renderBuildProject();");
  assert.equal(f.element('buildPlanningSummary').textContent, '');
});

test('batch details do not hide failed-review warnings when manual approval is available', () => {
  const f = fixture('print-build.js');
  const invalid = project({ ...failure, issues: [{ code: 'PACKING_INVALID', message: 'Invalid layout' }] });
  invalid.builds[0].planning = { batchIndex: 0, batchSize: 4, awaitingCount: 1 };
  f.setProject(invalid);
  assert.equal(f.element('buildPlanningSummary').textContent, 'Printer batch 1 · build 1 of 4 · 1 part for waiting orders');
  assert.equal(f.element('buildReviewWarning').hidden, false);
  assert.equal(f.element('buildApprove').disabled, false);
  assert.equal(f.element('buildReviewDownload').hidden, false);
  const html = fs.readFileSync(path.join(frontend, '../print_build.html'), 'utf8');
  assert.match(html, /id="buildPlanningSummary"[^>]*role="status"[^>]*aria-live="polite"/);
});

test('a Fuse link opens the corresponding scene in the saved build workspace', async () => {
  const f = fixture('print-build.js');
  f.state.project.builds.push({ ...clone(f.state.project.builds[0]), key: 'scene-2', index: 2 });
  f.run("window.location.href += '&scene=scene-2'; window.location.search = new URL(window.location.href).search");
  await f.run('loadSavedBuild()');
  assert.equal(f.element('buildSceneSelect').value, 'scene-2');
});

test('one approval reports the jobs moved to In Build without extra requests for packing or queue changes', async () => {
  const f = fixture('print-build.js');
  const approved = project(); approved.approvedAt = '2026-12-14T18:45:00Z';
  approved.builds.push({ ...clone(approved.builds[0]), key: 'scene-2', index: 2,
    readiness: { eligible: false, heightRatio: .1, density: .05 } });
  f.setProject({ ...approved, approvedAt: null });
  assert.match(f.element('buildApprovalSummary').textContent, /Approval moves fully packed jobs to In Build.*Incomplete jobs stay in Needs Printed/);
  f.state.project = approved;
  f.state.movedItemIds = [7, 10, 11];
  f.run('buildTaskMonitor = { watch() { throw new Error("Approval must not create packing work"); } };');
  await f.run('actOnBuild("approve")');
  assert.equal(f.state.calls.length, 1);
  assert.deepEqual(f.state.calls[0], { pathname: '/api/preform-projects/project-1/actions', method: 'POST',
    body: { operation: 'approve', revision: 2 } });
  assert.equal(f.element('buildApprove').disabled, true);
  assert.equal(f.element('buildApprove').textContent, 'BUILDS APPROVED');
  assert.equal(f.element('buildApprove').dataset.approved, 'true');
  assert.equal(f.element('buildState').textContent, 'Approved');
  assert.match(f.element('buildSceneSelect').innerHTML, /Build 1 · approved.*Build 2 · approved/);
  assert.match(f.element('buildStatus').textContent, /Builds approved.*3 jobs moved to In Build.*next printer sync.*unmatched jobs manually/);
  assert.match(f.element('buildApprovalSummary').textContent, /Approved.*matched jobs to Printing.*Pre Dye.*all required copies.*Inspect the parts/);
  assert.ok(f.run('savedProject.builds.every(build => !build.releasedAt)'));
  assert.equal(f.element('buildReviewDownload').href, href);
});

test('approval distinguishes one job, no new moves and older responses without a count', async () => {
  for (const [ids, message] of [
    [[7], /1 job moved to In Build/],
    [[], /No jobs moved to In Build/],
    [undefined, /^Builds approved\. The next printer sync/],
  ]) {
    const f = fixture('print-build.js');
    f.setProject();
    f.state.project.approvedAt = '2026-12-14T18:45:00Z';
    f.state.movedItemIds = ids;
    await f.run('actOnBuild("approve")');
    assert.match(f.element('buildStatus').textContent, message);
  }
});

test('approval preserves saved-file warnings and an approval save failure does not invent a packing failure', async () => {
  const initial = { ...project(warning), hasIssues: true, missingFiles: [{ sku: 'B' }] };
  const f = fixture('print-build.js', { initialProject: initial }); f.setProject();
  f.state.project = { ...initial, approvedAt: '2026-12-14T18:45:00Z' };
  f.state.movedItemIds = [7];
  await f.run('actOnBuild("approve")');
  assert.equal(f.element('buildApprove').disabled, true);
  assert.equal(f.element('buildReviewWarning').hidden, false);
  assert.match(f.element('buildStatus').textContent, /Builds approved.*1 job moved to In Build.*Incomplete jobs stay in Needs Printed.*Saved-file warning.*Missing models/);
  assert.equal(f.element('buildStatus').dataset.type, 'warning');
  assert.match(f.element('buildReviewDownload').textContent, /incomplete \/ review only/);
  f.setProject(); f.state.actionError = { error: 'Another operator changed this project. Refresh and retry.' };
  await f.run('actOnBuild("approve")');
  assert.equal(f.element('buildStatus').dataset.type, 'error');
  assert.doesNotMatch(f.element('buildReviewWarning').textContent, /last build update failed|Packing failed/);
});

test('approval respects active tasks and becomes available again when edited geometry clears its marker', async () => {
  const f = fixture('print-build.js'); f.setProject({ ...project(), approvedAt: '2026-12-14T18:45:00Z' });
  assert.equal(f.element('buildApprove').disabled, true);
  f.setProject(project());
  assert.equal(f.element('buildApprove').disabled, false);
  f.run('buildTaskBusy = true; setBuildBusy(false);');
  assert.equal(f.element('buildApprove').disabled, true);
  await f.run('actOnBuild("approve")');
  assert.equal(f.state.calls.length, 0);
});
