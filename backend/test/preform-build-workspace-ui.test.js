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
    if (!elements.has(id)) {
      const listeners = new Map();
      elements.set(id, { hidden: false, disabled: false, textContent: '', innerHTML: '', value: '', dataset: {}, style: {},
        classList: { toggle() {} }, addEventListener(type, listener) { if (!listeners.has(type)) listeners.set(type, new Set()); listeners.get(type).add(listener); },
        removeEventListener(type, listener) { listeners.get(type)?.delete(listener); },
        emit(type) { for (const listener of [...listeners.get(type) || []]) listener({ preventDefault() {} }); },
        setAttribute() {}, getAttribute() { return null; } });
    }
    return elements.get(id);
  };
  const state = { projects: [], requirements: [], postData: { success: true, project: project('new-project') }, postError: null,
    watched: [], monitorOptions: null, clears: 0, recoveries: {},
    preflight: { fingerprint: 'checked-files', missingFiles: [], orientationRequired: [] }, confirm: false, confirmations: [] };
  const location = { origin: 'http://workspace.fixture', href: 'http://workspace.fixture/print_build.html', search: '' };
  const context = vm.createContext({ console, URL, URLSearchParams, Map, Set,
    document: { body: { dataset: {} }, hidden: false, getElementById: element, querySelectorAll: () => [], addEventListener() {} },
    window: { location, history: { replaceState(_state, _title, url) { location.href = String(url); location.search = new URL(url).search; } },
      localStorage: { getItem: key => stored.get(key), setItem: (key, value) => stored.set(key, value) },
      sessionStorage: { getItem: key => stored.get(key), setItem: (key, value) => stored.set(key, value), removeItem: key => stored.delete(key) },
      createPreformTaskMonitor: options => { state.monitorOptions = options; return { active: false,
        discover() {}, watch: async task => state.watched.push(clone(task)) }; },
      setTimeout() {}, confirm: text => { state.confirmations.push(text); return state.confirm; },
    },
    fetch: async (url, options = {}) => {
      calls.push({ url, options });
      let data;
      let ok = true;
      if (url.endsWith('/preform-preflight')) data = { success: true, preflight: state.preflight };
      else if (url.endsWith('/orientation-requests/clear-unused')) {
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
  assert.match(f.element('buildStatus').textContent, /Choose Prepare new builds/);
  await f.run('prepareSlsBuilds()');
  const post = f.calls.find(call => call.url === '/api/print-queue/preform-build');
  assert.equal(post.url, '/api/print-queue/preform-build');
  assert.deepEqual(JSON.parse(post.options.body), { queueKey: 'sls', preflight: { fingerprint: 'checked-files' } });
  assert.equal(f.run('savedProject.id'), 'new-project');
  assert.equal(f.element('buildWorkspace').hidden, false);
  assert.equal(f.element('buildStatus').dataset.type, 'success');
});

test('opening SLS builds starts with no project selected even when saved projects exist', async () => {
  const f = fixture();
  f.state.projects = [project('latest'), project('older')];
  await f.run('loadSavedBuild()');
  assert.equal(f.run('savedProject'), null);
  assert.equal(f.element('buildProjectSelect').value, '');
  assert.match(f.element('buildProjectSelect').innerHTML, /Start fresh.*latest.*older/);
  assert.equal(f.element('buildWorkspace').hidden, true);
  assert.equal(f.element('buildSavedActions').hidden, true);
  assert.equal(f.element('buildSceneField').hidden, true);
  assert.equal(f.element('buildPrepare').disabled, false);
  assert.equal(f.element('buildRepack').disabled, true);
  assert.ok(!f.calls.some(call => /^\/api\/preform-projects\/[^/]+$/.test(call.url)), 'does not load a project implicitly');
  assert.equal(f.location.search, '');
});

test('an explicit project link still opens, and Start fresh clears its view and URL without changing saved work', async () => {
  const f = fixture();
  f.state.projects = [project('chosen')];
  f.location.href += '?project=chosen'; f.location.search = '?project=chosen';
  await f.run('loadSavedBuild()');
  assert.equal(f.run('savedProject.id'), 'chosen');
  assert.equal(f.element('buildSavedActions').hidden, false);
  assert.equal(f.element('buildRepack').textContent, 'Repack this project');
  f.element('buildIssues').hidden = false;
  f.run("stockCart=[{sku:'OLD',quantity:2}]; buildViewRequested=true; buildViewer={destroy(){ window.viewerDestroyed=true; }};");
  await f.run("loadSavedBuild('')");
  assert.equal(f.run('savedProject'), null);
  assert.equal(f.run('stockCart.length'), 0);
  assert.equal(f.run('window.viewerDestroyed'), true);
  assert.equal(f.element('buildIssues').hidden, true);
  assert.equal(f.element('buildSceneSelect').innerHTML, '');
  assert.equal(f.element('buildProjectSelect').value, '');
  assert.equal(f.location.search, '');
  assert.equal(f.state.projects[0].id, 'chosen');
  assert.ok(f.calls.every(call => !call.options.method), 'clearing the view does not modify builds or queue reservations');
  await f.run("loadSavedBuild('chosen')");
  assert.equal(f.run('savedProject.id'), 'chosen');
});

test('discovered completed tasks offer a review link without reopening a project on the fresh workspace', async () => {
  const f = fixture();
  f.state.projects = [project('older')];
  await f.run('loadSavedBuild(); initializeBuildTasks();');
  await f.state.monitorOptions.onFinished({ id: 'another-task', operation: 'prepare', status: 'succeeded',
    result: { success: true, project: project('completed') } });
  assert.equal(f.run('savedProject'), null);
  assert.equal(f.element('buildWorkspace').hidden, true);
  assert.match(f.element('buildStatusActions').innerHTML, /project=completed/);
  assert.ok(!f.calls.some(call => call.url === '/api/preform-projects/completed'));
});

test('preparation started in this workspace reconnects and opens its new project rather than the old selection', async () => {
  const f = fixture();
  f.run(`savedProject = ${JSON.stringify(project('old-project'))}; activeBuildKey = 'old-project-scene'; stockCart = [{sku:'OLD',quantity:5}]; initializeBuildTasks();`);
  f.state.postData = { success: true, task: { id: 'prepare-task', operation: 'prepare', status: 'queued' } };
  await f.run('prepareSlsBuilds()');
  assert.deepEqual(JSON.parse(f.calls.find(call => call.url === '/api/print-queue/preform-build').options.body), { queueKey: 'sls', preflight: { fingerprint: 'checked-files' }, async: true });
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

test('file preflight is completed before creating any preparation task', async () => {
  const f = fixture();
  await f.run('prepareSlsBuilds()');
  const check = f.calls.findIndex(call => call.url.endsWith('/preform-preflight'));
  const action = f.calls.findIndex(call => call.url.endsWith('/preform-build'));
  assert.ok(check >= 0 && check < action);
  assert.deepEqual(JSON.parse(f.calls[check].options.body), { operation: 'prepare' });
  assert.equal(f.state.confirmations.length, 0);
});

test('missing-file dialog pauses preparation and only its Continue action acknowledges the checked files', async () => {
  const f = fixture();
  f.state.preflight.missingFiles = [{ key: 'missing-shim', sku: 'SHIM<&', quantity: 3, reason: 'Missing <model>' }];
  const dialog = f.element('buildPreflightDialog');
  dialog.showModal = () => { dialog.open = true; };
  dialog.close = () => { dialog.open = false; };
  const pending = f.run('prepareSlsBuilds()');
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(dialog.open, true);
  assert.equal(f.run('buildBusy'), true);
  assert.equal(f.calls.some(call => call.url.endsWith('/preform-build')), false);
  assert.match(f.element('buildPreflightFiles').innerHTML, /SHIM&lt;&amp; × 3.*Missing &lt;model&gt;/);
  f.element('buildPreflightContinue').emit('click');
  await pending;
  const action = f.calls.find(call => call.url.endsWith('/preform-build'));
  assert.deepEqual(JSON.parse(action.options.body).preflight, { fingerprint: 'checked-files', allowMissing: true, missingKeys: ['missing-shim'] });
  assert.equal(dialog.open, false);
});

test('cancelling a missing-file check starts no build and leaves the existing saved layout unchanged', async () => {
  const f = fixture();
  f.run(`savedProject = ${JSON.stringify(project('keep-project'))}; activeBuildKey = 'keep-project-scene';`);
  f.state.preflight.missingFiles = [{ sku: 'MISSING', reason: 'No matching file' }];
  const dialog = f.element('buildPreflightDialog');
  dialog.showModal = () => { dialog.open = true; }; dialog.close = () => { dialog.open = false; };
  const pending = f.run('actOnBuild("repack")');
  await new Promise(resolve => setImmediate(resolve));
  dialog.emit('cancel');
  await pending;
  assert.equal(f.calls.some(call => call.url.endsWith('/actions')), false);
  assert.equal(f.run('savedProject.id'), 'keep-project');
  assert.equal(f.run('savedProject.reviewStatus.level'), 'ok');
  assert.equal(f.run('buildBusy'), false);
  assert.match(f.element('buildStatus').textContent, /cancelled.*No PreForm work/);
});

test('newly found models needing orientation open the walkthrough before prompting for missing files or creating a task', async () => {
  const f = fixture();
  f.run(`savedProject = ${JSON.stringify(project('previous-project'))}; activeBuildKey = 'previous-project-scene';`);
  f.state.preflight.orientationRequired = [{ sku: 'NEW-SHIM', status: 'missing', driveFile: { name: 'NEW-SHIM.stl' } }];
  f.state.preflight.missingFiles = [{ sku: 'STILL-MISSING' }];
  await f.run('actOnBuild("repack")');
  const destination = new URL(f.location.href, f.location.origin);
  assert.equal(destination.pathname, '/print_config.html');
  assert.equal(destination.searchParams.get('walkthrough'), 'urgent');
  assert.equal(destination.searchParams.get('orient'), 'NEW-SHIM');
  assert.equal(destination.searchParams.get('returnTo'), '/print_build.html?project=previous-project');
  assert.equal(f.state.confirmations.length, 0);
  assert.equal(f.calls.some(call => call.url.endsWith('/actions')), false);
  assert.equal(f.run('savedProject.reviewStatus.level'), 'ok');
});

test('overstock and incoming queued top-ups check the exact selected project and parts first', async () => {
  for (const operation of ['overstock', 'fill_queue', 'rebuild']) {
    const f = fixture();
    f.run(`savedProject = ${JSON.stringify(project('top-up'))}; activeBuildKey = 'top-up-scene';`);
    await f.run(`actOnBuild(${JSON.stringify(operation)}, { parts: [{sku:'EXTRA',quantity:2}], queueItemIds:[9] })`);
    const check = f.calls.find(call => call.url.endsWith('/preform-preflight'));
    assert.deepEqual(JSON.parse(check.options.body), { operation, projectId: 'top-up', revision: 2,
      sceneKey: 'top-up-scene', parts: [{ sku: 'EXTRA', quantity: 2 }], queueItemIds: [9] });
    assert.deepEqual(JSON.parse(f.calls.find(call => call.url.endsWith('/actions')).options.body).preflight,
      { fingerprint: 'checked-files' });
  }
});

test('incomplete checks stop before PreForm without branding a saved layout as failed', async () => {
  const f = fixture();
  f.run(`savedProject = ${JSON.stringify(project('keep-project'))}; activeBuildKey = 'keep-project-scene';`);
  f.state.preflight = {};
  await f.run('actOnBuild("repack")');
  assert.equal(f.calls.some(call => call.url.endsWith('/actions')), false);
  assert.equal(f.run('savedProject.reviewStatus.level'), 'ok');
  assert.match(f.element('buildStatus').textContent, /check was incomplete.*No build was started/);
});

test('a discovered task sends only its initiating operator straight to orientation', async () => {
  for (const own of [false, true]) {
    const f = fixture();
    f.run(`savedProject = ${JSON.stringify(project('selected-project'))}; activeBuildKey = 'selected-project-scene'; initializeBuildTasks();`);
    if (own) f.stored.set('slsBuilds.actionTask', 'finished-action');
    await f.state.monitorOptions.onFinished({ id: 'finished-action', operation: 'repack', projectId: 'selected-project', status: 'failed',
      error: { code: 'PRINT_ORIENTATION_REQUIRED', message: 'Orient the recovered model.', orientationRequired: [{ sku: 'RECOVERED' }] } });
    if (own) {
      assert.equal(new URL(f.location.href, f.location.origin).pathname, '/print_config.html');
      assert.equal(f.stored.has('slsBuilds.actionTask'), false);
    } else assert.equal(f.location.href, 'http://workspace.fixture/print_build.html');
    assert.match(f.element('buildStatusActions').innerHTML, /walkthrough=urgent/);
    assert.equal(f.calls.some(call => call.url.endsWith('/preform-preflight') || call.url.endsWith('/actions')), false);
  }
});

test('orientation completion returns to the selected SLS project and rejects external return destinations', () => {
  const f = fixture();
  const context = vm.createContext({ URL, URLSearchParams,
    document: { addEventListener() {}, getElementById() { return null; } },
    window: { location: { origin: f.location.origin, search: '?returnTo=%2Fprint_build.html%3Fproject%3Dchosen' } },
  });
  vm.runInContext(fs.readFileSync(path.join(__dirname, '../../frontend/public/js/print-config.js'), 'utf8'), context);
  assert.equal(vm.runInContext('orientationBuildReturnUrl()', context), '/print_build.html?project=chosen&orientationReady=1');
  for (const value of ['https://outside.example/print_build.html', '/pick_list.html']) {
    context.window.location.search = `?returnTo=${encodeURIComponent(value)}`;
    assert.equal(vm.runInContext('orientationBuildReturnUrl()', context), '/print_build.html?orientationReady=1');
  }
});
