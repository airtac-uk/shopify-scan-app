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
    recovery: { entries: [], readyCount: 0, orientationRequiredCount: 0 }, failList: false };
  const response = (data, ok = true) => ({ ok, json: async () => clone(data) });
  const context = vm.createContext({
    console, URL, URLSearchParams, Map, Set,
    document: { body: { dataset: { printQueueKey: 'sls' } }, getElementById: element,
      querySelectorAll: () => [], addEventListener() {} },
    window: { location: { origin: 'http://review.fixture', href: 'http://review.fixture/print_build.html?project=project-1', search: '' },
      history: { replaceState() {} }, localStorage: { getItem: () => JSON.stringify(cached), setItem() {} }, setTimeout() {} },
    fetch: async (url, options = {}) => {
      const pathname = new URL(url, 'http://review.fixture').pathname;
      if (pathname.endsWith('/actions')) return state.actionError
        ? response({ success: false, ...state.actionError, project: state.project }, false)
        : response({ success: true, project: state.project, repackedBuildCount: 1 });
      if (pathname === '/api/preform-projects') return response({ success: !state.failList, projects: [state.project] }, !state.failList);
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
      else run(`savedPreformProjects = [${JSON.stringify(value)}]; renderSavedPreformProjects();`);
    },
  };
}

test('restored review links are warned until checked, deduplicate by URL and follow current project status', async () => {
  const f = fixture('print-queue.js', { cached: [
    { href, label: 'Download for review (.form)' }, { href, label: 'Older plain download label' },
    { href: '/api/preform-projects/project-1/manifest', label: 'Download Manifest' },
  ] });
  f.run('setStatus("Ready", "info")');
  const actions = f.element('printQueueStatusActions');
  assert.equal((actions.innerHTML.match(/href="\/api\/preform-projects\/project-1\/review"/g) || []).length, 1);
  assert.match(actions.innerHTML, /⚠ Download incomplete \/ review only/);
  assert.match(actions.innerHTML, /Download Manifest/);
  f.setProject(project(failure));
  assert.match(actions.innerHTML, /⚠ Download failed build for review/);
  assert.match(f.element('printQueueSavedBuildList').innerHTML, /REVIEW ONLY.*Packing failed/);
  f.setProject(project());
  assert.doesNotMatch(actions.innerHTML, /⚠|print-queue-status-action--warning/);
  f.state.failList = true;
  await f.run('fetchSavedPreformProjects()');
  assert.match(actions.innerHTML, /⚠ Download incomplete \/ review only/);
  assert.match(actions.innerHTML, /Could not check/);
});

test('a successful partial repack remains a warning while downloads stay available', async () => {
  const partial = { ...project(warning), hasIssues: true, missingFiles: [{ sku: 'B', reason: 'File missing' }] };
  const f = fixture('print-queue.js', { initialProject: partial });
  f.setProject();
  await f.run('repackSavedPreformProject("project-1", 2, "repack")');
  assert.equal(f.element('printQueueStatus').dataset.type, 'warning');
  assert.match(f.element('printQueueStatus').textContent, /REVIEW ONLY.*Missing models/);
  assert.match(f.element('printQueueStatusActions').innerHTML, /href="\/api\/preform-projects\/project-1\/review"/);
  assert.match(f.element('printQueueStatusActions').innerHTML, /⚠ Download incomplete \/ review only/);
  assert.doesNotMatch(f.element('printQueueStatus').textContent, /Missing model files remain listed for reference/);
});

test('recovered files needing orientation are actionable directly from the queue and a blocked repack preserves warning downloads', async () => {
  const pending = { ...project(warning), hasIssues: true, missingFiles: [{ sku: 'B' }] };
  const f = fixture('print-queue.js', { initialProject: pending, cached: [{ href, label: 'Download for review (.form)' }] });
  f.state.recovery = { entries: [{ sku: 'B', orientationKey: 'B', status: 'orientation_required', reason: 'Save orientation' }],
    readyCount: 0, orientationRequiredCount: 1 };
  await f.run('fetchSavedPreformProjects()');
  await f.run('refreshSavedPreformRecovery()');
  assert.match(f.element('printQueueSavedBuildList').innerHTML, /href="\/print_config.html\?orient=B">Orient B/);
  f.state.actionError = { code: 'PRINT_ORIENTATION_REQUIRED', error: 'Orient B first', orientationRequired: [{ sku: 'B' }] };
  await f.run('repackSavedPreformProject("project-1", 2)');
  assert.equal(f.element('printQueueStatus').dataset.type, 'error');
  assert.match(f.element('printQueueStatus').textContent, /incomplete.*inspection only/);
  assert.match(f.element('printQueueStatusActions').innerHTML, /walkthrough=urgent/);
  assert.match(f.element('printQueueStatusActions').innerHTML, /⚠ Download incomplete \/ review only/);
});

test('packing failures keep a flagged last-saved download after refresh and legacy artifacts never appear verified', async () => {
  const f = fixture('print-queue.js', { cached: [{ href, label: 'Download for review (.form)' }] });
  f.setProject();
  f.state.project = project(failure);
  f.state.actionError = { error: 'Synthetic packing failure' };
  await f.run('repackSavedPreformProject("project-1", 2)');
  assert.equal(f.element('printQueueStatus').dataset.type, 'error');
  assert.match(f.element('printQueueStatusActions').innerHTML, /⚠ Download failed build for review/);
  await f.run('fetchSavedPreformProjects()');
  assert.match(f.element('printQueueSavedBuildList').innerHTML, /Packing failed/);
  f.run('saveLatestPreformBuildDownloadActions([{href:"/api/print-queue/preform-builds/old/form/download",label:"Download PreForm Project"}]); setStatus("Old file", "info")');
  assert.match(f.element('printQueueStatusActions').innerHTML, /⚠ Download saved build for inspection only/);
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

test('a proven invalid layout cannot be released, while eligible partial-build warnings retain their normal release option', () => {
  const f = fixture('print-build.js');
  f.setProject(project({ ...failure, issues: [{ code: 'PACKING_INVALID', message: 'Multiple parts occupy the same position.' }] }));
  assert.equal(f.element('buildRelease').disabled, true);
  assert.equal(f.element('buildReviewDownload').hidden, false);
  f.setProject({ ...project(warning), hasIssues: true, missingFiles: [{ sku: 'B' }] });
  assert.equal(f.element('buildRelease').disabled, false);
  assert.equal(f.element('buildReviewWarning').hidden, false);
});
