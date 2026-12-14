const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const clone = value => JSON.parse(JSON.stringify(value));
const project = id => ({ id, revision: 2, createdAt: '2026-12-14T12:00:00Z',
  reviewDownloadUrl: `/api/preform-projects/${id}/review`, hasIssues: false,
  reviewStatus: { level: 'ok', issues: [], message: 'Verified.' },
  builds: [{ key: `${id}-scene`, index: 1, count: 1, parts: [], previews: {},
    readiness: { eligible: true, heightRatio: .95, density: .3 } }],
});

function fixture() {
  const elements = new Map(), stored = new Map(), calls = [];
  const element = id => {
    if (!elements.has(id)) elements.set(id, { hidden: false, disabled: false, textContent: '', innerHTML: '', value: '', dataset: {}, style: {},
      classList: { toggle() {} }, addEventListener() {}, setAttribute() {}, getAttribute() { return null; } });
    return elements.get(id);
  };
  const state = { projects: [], requirements: [], postData: { success: true, project: project('new-project') }, postError: null,
    watched: [], monitorOptions: null, clears: 0, recoveries: {} };
  const location = { origin: 'http://workspace.fixture', href: 'http://workspace.fixture/print_build.html', search: '' };
  const context = vm.createContext({ console, URL, URLSearchParams, Map, Set,
    document: { body: { dataset: {} }, hidden: false, getElementById: element, querySelectorAll: () => [], addEventListener() {} },
    window: { location, history: { replaceState(_state, _title, url) { location.href = String(url); location.search = new URL(url).search; } },
      localStorage: { getItem: key => stored.get(key), setItem: (key, value) => stored.set(key, value) },
      sessionStorage: { getItem: key => stored.get(key), setItem: (key, value) => stored.set(key, value), removeItem: key => stored.delete(key) },
      createPreformTaskMonitor: options => { state.monitorOptions = options; return { active: false,
        discover() {}, watch: async task => state.watched.push(clone(task)) }; },
      setTimeout() {},
    },
    fetch: async (url, options = {}) => {
      calls.push({ url, options });
      let data;
      let ok = true;
      if (url.endsWith('/orientation-requests/clear-unused')) {
        state.clears += 1; data = { success: true, removedCount: 1, requirements: state.requirements };
      } else if (url.endsWith('/orientation-requests')) data = { success: true, requirements: state.requirements };
      else if (options.method === 'POST') { ok = !state.postError; data = state.postError ? { success: false, ...state.postError } : state.postData; }
      else if (url === '/api/preform-projects') data = { success: true, projects: state.projects };
      else if (url.includes('/recovery')) data = { success: true, revision: 2,
        recovery: state.recoveries[url.split('/')[3]] || { entries: [] } };
      else if (url.startsWith('/api/preform-projects/')) data = { success: true, project: project(url.split('/').at(-1)) };
      else data = { success: true, items: [] };
      return { ok, json: async () => clone(data) };
    },
  });
  vm.runInContext(fs.readFileSync(path.join(__dirname, '../../frontend/public/js/print-build.js'), 'utf8'), context);
  const run = code => vm.runInContext(code, context);
  return { state, calls, stored, element, run, context, location };
}

test('SLS workspace can prepare its first build without a saved project or the print queue page', async () => {
  const f = fixture();
  await f.run('loadSavedBuild()');
  assert.equal(f.element('buildPrepare').disabled, false);
  assert.match(f.element('buildStatus').textContent, /Choose Prepare SLS Builds/);
  await f.run('prepareSlsBuilds()');
  const post = f.calls.find(call => call.options.method === 'POST');
  assert.equal(post.url, '/api/print-queue/preform-build');
  assert.deepEqual(JSON.parse(post.options.body), { queueKey: 'sls' });
  assert.equal(f.run('savedProject.id'), 'new-project');
  assert.equal(f.element('buildWorkspace').hidden, false);
  assert.equal(f.element('buildStatus').dataset.type, 'success');
});

test('preparation started in this workspace reconnects and opens its new project rather than the old selection', async () => {
  const f = fixture();
  f.run(`savedProject = ${JSON.stringify(project('old-project'))}; activeBuildKey = 'old-project-scene'; stockCart = [{sku:'OLD',quantity:5}]; initializeBuildTasks();`);
  f.state.postData = { success: true, task: { id: 'prepare-task', operation: 'prepare', status: 'queued' } };
  await f.run('prepareSlsBuilds()');
  assert.deepEqual(JSON.parse(f.calls.find(call => call.options.method === 'POST').options.body), { queueKey: 'sls', async: true });
  assert.equal(f.state.watched[0].id, 'prepare-task');
  assert.equal(f.stored.get('slsBuilds.prepareTask'), 'prepare-task');
  // Reconstruct the in-memory marker as a refresh would; session storage owns
  // the accepted task while the server continues preparing it.
  f.run("initiatedPrepareTaskId = ''; ");
  await f.state.monitorOptions.onFinished({ id: 'prepare-task', operation: 'prepare', status: 'succeeded',
    result: { success: true, project: project('combined-project') } });
  assert.equal(f.run('savedProject.id'), 'combined-project');
  assert.equal(f.run('stockCart.length'), 0);
  assert.equal(f.stored.has('slsBuilds.prepareTask'), false);
});

test('manifest-only preparation lists missing files instead of claiming a saved build exists', async () => {
  const f = fixture();
  f.state.postData = { success: true, mode: 'manifest', manifest: {
    missingFiles: [{ sku: 'MISSING-SHIM', reason: 'No matching model file' }], skippedCustomItems: [],
  } };
  await f.run('prepareSlsBuilds()');
  assert.equal(f.run('savedProject'), null);
  assert.equal(f.element('buildStatus').dataset.type, 'warning');
  assert.match(f.element('buildStatus').textContent, /No saved build.*MISSING-SHIM.*No matching model file.*prepare again/);
});

test('global orientation failures remain actionable with no selected project', async () => {
  const f = fixture();
  const requirements = [{ sku: 'DRIVEFILE:ABCD', status: 'stale', driveFile: { name: 'Small & sharp.stl' } }];
  f.state.requirements = requirements;
  f.state.postError = { error: 'Save these orientations first.', code: 'PRINT_ORIENTATION_REQUIRED', orientationRequired: requirements };
  await f.run('prepareSlsBuilds()');
  assert.equal(f.element('buildOrientations').hidden, false);
  assert.match(f.element('buildOrientationsList').innerHTML, /orient=DRIVEFILE%3AABCD/);
  assert.match(f.element('buildOrientationsList').innerHTML, /Small &amp; sharp.stl.*Drive file changed/);
  assert.match(f.element('buildStatusActions').innerHTML, /walkthrough=urgent/);
  assert.equal(f.element('buildStatus').dataset.type, 'error');
});

test('orientation flag cleanup lives in the workspace and cannot compete with active build work', async () => {
  const f = fixture();
  f.run('buildTaskBusy = true; setBuildBusy(false);');
  assert.equal(f.element('buildPrepare').disabled, true);
  await f.run('prepareSlsBuilds(); clearUnusedBuildOrientations();');
  assert.equal(f.calls.length, 0);
  f.run('buildTaskBusy = false; setBuildBusy(false);');
  f.state.requirements = [{ sku: 'STILL-NEEDED' }];
  await f.run('clearUnusedBuildOrientations()');
  assert.equal(f.state.clears, 1);
  assert.match(f.element('buildOrientationsList').innerHTML, /STILL-NEEDED/);
  assert.match(f.element('buildStatus').textContent, /Cleared 1 unused/);
});

test('newly available models in other saved projects remain visible from the SLS workspace', async () => {
  const f = fixture();
  f.state.recoveries['other-project'] = { readyCount: 2, orientationRequiredCount: 1 };
  f.run(`savedProject = ${JSON.stringify(project('selected-project'))}; savedProjectList = [${JSON.stringify({ ...project('other-project'), hasIssues: true })}];`);
  await f.run('refreshOtherBuildRecovery()');
  assert.equal(f.element('buildOtherRecovery').hidden, false);
  assert.match(f.element('buildOtherRecoveryList').innerHTML, /project=other-project/);
  assert.match(f.element('buildOtherRecoveryList').innerHTML, /2 previously missing models are ready.*1 recovered model needs orientation/);
  assert.equal(f.run('savedProject.id'), 'selected-project');
  assert.ok(f.calls.findIndex(call => call.url.endsWith('/recovery')) < f.calls.findIndex(call => call.url.endsWith('/orientation-requests')));
});
