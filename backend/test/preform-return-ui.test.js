const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const clone = value => JSON.parse(JSON.stringify(value));
const project = () => ({
  id: 'project-1', revision: 3, createdAt: '2026-12-14T12:00:00Z', canReturnToQueue: true,
  reviewDownloadUrl: '/api/preform-projects/project-1/review', exportUrl: '/api/preform-projects/project-1/export',
  reviewStatus: { level: 'ok', message: 'Verified', issues: [] }, missingFiles: [], skippedCustomItems: [],
  builds: [{ key: 'scene-1', index: 1, state: 'released', releasedAt: '2026-12-14T12:01:00Z', count: 20,
    parts: [{ sku: 'A', quantity: 20 }], previews: {}, readiness: { eligible: true, heightRatio: .95, density: .3 } }],
});
const archived = () => ({ ...project(), revision: 4, canReturnToQueue: false, returnedToQueueAt: '2026-12-14T13:00:00Z', exportUrl: null });
const reviewLink = id => ({ href: `/api/preform-projects/${id}/review`, label: 'Download for review' });

function fixture(script, queueKey = 'sls') {
  const elements = new Map();
  const element = id => {
    if (!elements.has(id)) elements.set(id, { textContent: '', innerHTML: '', dataset: {}, value: '', style: {}, hidden: false,
      classList: { toggle() {} }, setAttribute() {}, getAttribute() { return null; }, addEventListener() {} });
    return elements.get(id);
  };
  const state = { confirmed: true, prompts: [], calls: [], stored: [reviewLink('project-1'), reviewLink('project-2')],
    nextProject: archived(), error: null, pending: null, refreshes: 0 };
  const context = vm.createContext({
    console, URL, URLSearchParams, Map, Set,
    document: { body: { dataset: { printQueueKey: queueKey } }, getElementById: element,
      querySelectorAll: () => [], addEventListener() {} },
    window: { location: { origin: 'http://return.fixture', href: 'http://return.fixture/print_build.html?project=project-1' },
      localStorage: { getItem: () => JSON.stringify(state.stored), setItem: (_, value) => { state.stored = JSON.parse(value); } },
      confirm: text => { state.prompts.push(text); return state.confirmed; }, setTimeout() {} },
    fetch: async (url, options = {}) => {
      state.calls.push({ url, options });
      if (state.pending) await state.pending;
      return { ok: !state.error, json: async () => state.error
        ? { success: false, error: state.error }
        : { success: true, project: clone(state.nextProject), returnedItemCount: 2, returnedQuantity: 40 } };
    },
  });
  vm.runInContext(fs.readFileSync(path.join(__dirname, '../../frontend/public/js', script), 'utf8'), context);
  const run = code => vm.runInContext(code, context);
  if (script === 'print-build.js') run(`savedProject = ${JSON.stringify(project())}; activeBuildKey = 'scene-1'; renderBuildProject();`);
  return { state, element, run };
}

test('print queue directs return-to-queue work to SLS builds instead of exposing a mutation action', () => {
  const f = fixture('print-queue.js');
  assert.equal(f.run('typeof returnSavedPreformProjectToQueue'), 'undefined');
  assert.equal(f.run('typeof clearUnusedOrientations'), 'undefined');
  const html = fs.readFileSync(path.join(__dirname, '../../frontend/public/print_queue.html'), 'utf8');
  assert.match(html, /href="\/print_build.html">SLS builds<\/a>/);
  assert.doesNotMatch(html, /Return parts to queue|data-preform-return|Clear unused flags/);
  assert.equal(f.state.calls.length, 0);
});

test('review return archives the layout, clears stale downloads and blocks further build mutations', async () => {
  const f = fixture('print-build.js');
  assert.equal(f.element('buildReturnToQueue').hidden, false);
  await f.run('returnBuildPartsToQueue()');
  assert.equal(f.state.calls.length, 1);
  assert.equal(JSON.parse(f.state.calls[0].options.body).operation, 'return_to_queue');
  assert.equal(f.element('buildRepack').disabled, true);
  assert.equal(f.element('buildRelease').disabled, true);
  assert.equal(f.element('buildReturnToQueue').hidden, true);
  assert.equal(f.element('buildTopUp').hidden, true);
  assert.equal(f.element('buildReleaseActions').hidden, true);
  assert.equal(f.element('buildExport').hidden, true);
  assert.equal(f.element('buildState').textContent, 'Redundant');
  assert.match(f.element('buildReviewWarning').textContent, /REDUNDANT BUILD — parts returned to queue.*Do not print/);
  assert.match(f.element('buildReviewDownload').textContent, /redundant build \(reference only\)/);
  assert.match(f.element('buildProjectSelect').innerHTML, /redundant — parts returned to queue/);
  assert.match(f.element('buildSceneSelect').innerHTML, /Build 1 · redundant/);
  assert.doesNotMatch(f.element('buildSceneSelect').innerHTML, /released|ready for review|open/);
  assert.match(f.element('buildStatus').textContent, /old project and all its builds are now redundant/);
  assert.equal(f.element('buildStatusActions').innerHTML, '');
  assert.equal(f.element('buildPrepare').disabled, false);
  assert.deepEqual(f.state.stored, [reviewLink('project-2')]);
  await f.run('actOnBuild("repack"); returnBuildPartsToQueue();');
  assert.equal(f.state.calls.length, 1);
});

test('returned layout stays read only when rendered again and recovery polling stays off', async () => {
  const f = fixture('print-build.js');
  f.run(`savedProject = ${JSON.stringify({ ...archived(), hasIssues: true, missingFiles: [{ sku: 'B' }] })}; renderBuildProject();`);
  await f.run('refreshBuildRecovery(true)');
  assert.equal(f.state.calls.length, 0);
  assert.equal(f.element('buildIssues').hidden, true);
  assert.equal(f.element('buildRepack').disabled, true);
  assert.equal(f.element('buildStockSearch').disabled, true);
  assert.match(f.element('buildReviewDownload').textContent, /reference only/);
});

test('a refused review-page return reports the reason without claiming the saved layout failed packing', async () => {
  const f = fixture('print-build.js');
  f.state.error = 'This order is already in Pre Dye.';
  await f.run('returnBuildPartsToQueue()');
  assert.equal(f.element('buildStatus').dataset.type, 'error');
  assert.match(f.element('buildStatus').textContent, /Pre Dye/);
  assert.equal(f.element('buildReviewWarning').hidden, true);
  assert.equal(f.element('buildReturnToQueue').hidden, false);
  assert.equal(f.state.stored.length, 2);
});
