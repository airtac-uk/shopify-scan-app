const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const source = name => fs.readFileSync(path.join(__dirname, '../../frontend/public/js', name), 'utf8');
const clone = value => JSON.parse(JSON.stringify(value));
const running = (extra = {}) => ({ id: 'task-1', operation: 'prepare', status: 'running',
  createdAt: new Date(Date.now() - 65000).toISOString(), progress: { stage: 'importing', message: 'Importing models', completed: 15, total: 60, unit: 'models' }, ...extra });
const project = () => ({ id: 'project-1', revision: 2, createdAt: new Date().toISOString(),
  reviewDownloadUrl: '/api/preform-projects/project-1/review', reviewUrl: '/print_build.html?project=project-1',
  reviewStatus: { level: 'ok', reviewOnly: false, message: 'Verified', issues: [] },
  hasIssues: false, builds: [{ key: 'scene-1', index: 1, count: 60, parts: [], previews: {},
    readiness: { heightRatio: .95, density: .3, eligible: true } }] });

function fixture({ stored = new Map(), script } = {}) {
  const elements = new Map(), timers = new Map(), calls = [], finished = [], states = [];
  let sequence = 0;
  const element = id => {
    if (!elements.has(id)) elements.set(id, { hidden: false, textContent: '', innerHTML: '', dataset: {}, style: {}, value: '',
      classList: { toggle() {} }, addEventListener() {}, setAttribute(key, value) { this[key] = value; },
      removeAttribute(key) { delete this[key]; }, getAttribute() { return null; } });
    return elements.get(id);
  };
  const state = { current: null, currentStatus: 200, unreadable: false, postTask: null, postError: null, error: null, queueRefreshes: 0, authoritativeProject: null };
  const context = vm.createContext({ console, URL, URLSearchParams, Map, Set,
    document: { body: { dataset: { printQueueKey: 'sls' } }, getElementById: element,
      querySelectorAll: () => [], addEventListener() {} },
    window: { location: { origin: 'http://progress.fixture', href: 'http://progress.fixture/print_build.html?project=project-1', search: '?project=project-1' },
      history: { replaceState() {} }, localStorage: { getItem: key => stored.get(key), setItem: (key, value) => stored.set(key, value) },
      setTimeout: fn => { const id = ++sequence; timers.set(id, fn); return id; }, clearTimeout: id => timers.delete(id) },
    fetch: async (url, options = {}) => {
      calls.push({ url, options });
      if (state.error && url.startsWith('/api/preform-tasks/')) throw new Error(state.error);
      let data;
      if (url.endsWith('/preform-components')) data = { success: true, componentReview: { quantitySelectionVersion: 1, fingerprint: 'checked-components', groups: [], componentCount: 0, componentQuantity: 0 } };
      else if (url.endsWith('/preform-preflight')) data = { success: true, preflight: { fingerprint: 'checked-files', missingFiles: [], orientationRequired: [] } };
      else if (url.startsWith('/api/preform-tasks/')) data = { success: true, task: state.current };
      else if (options.method === 'POST') data = state.postError ? { success: false, ...state.postError } : { success: true, task: state.postTask };
      else if (url === '/api/preform-projects') data = { success: true, projects: [project()] };
      else if (url.endsWith('/recovery')) data = { success: true, revision: 2, recovery: { entries: [] } };
      else if (url.startsWith('/api/preform-projects/')) data = { success: true, project: state.authoritativeProject
        || { ...project(), id: decodeURIComponent(url.split('/').at(-1)) } };
      else if (url.startsWith('/api/print-queue?')) { state.queueRefreshes += 1; data = { success: true, items: [] }; }
      else data = { success: true, items: [], requirements: [], project: project() };
      const status = url.endsWith('/preform-preflight') || url.endsWith('/preform-components') ? 200 : url.startsWith('/api/preform-tasks/') ? state.currentStatus : state.postError && options.method === 'POST' ? 409 : 200;
      return { ok: status < 400, status, json: async () => {
        if (state.unreadable && url.startsWith('/api/preform-tasks/')) throw new Error('HTML response');
        return clone(data);
      } };
    },
    recordFinished: task => finished.push(clone(task)), recordState: (task, status) => states.push({ task: clone(task), ...status }),
  });
  vm.runInContext(source('preform-task-progress.js'), context);
  if (script) vm.runInContext(source(script), context);
  const run = code => vm.runInContext(code, context);
  return { state, stored, context, calls, finished, states, element, run,
    monitor() { run('var monitor = window.createPreformTaskMonitor({prefix:"test", onState:recordState, onFinished:recordFinished});'); },
    async tick() { const entry = timers.entries().next().value; assert.ok(entry, 'a polling timer is scheduled'); timers.delete(entry[0]); await entry[1](); },
  };
}

test('refresh discovers the running server task and completion is handled once without submitting a new build', async () => {
  const stored = new Map();
  const first = fixture({ stored }); first.monitor();
  first.state.current = running();
  await first.run(`monitor.watch(${JSON.stringify(first.state.current)})`);
  assert.equal(first.element('testProgressBar').value, 15);
  assert.match(first.element('testProgressLabel').textContent, /15 \/ 60 models/);
  const refreshed = fixture({ stored }); refreshed.monitor(); refreshed.state.current = running();
  await refreshed.run('monitor.discover()');
  assert.equal(refreshed.run('monitor.active'), true);
  assert.equal(refreshed.finished.length, 0);
  refreshed.state.current = { ...running(), status: 'succeeded', completedAt: new Date().toISOString(), result: { project: project() } };
  await refreshed.tick();
  assert.equal(refreshed.finished[0].result.project.id, 'project-1');
  assert.equal(refreshed.run('monitor.active'), false);
  assert.equal(refreshed.element('testProgressBar').value, 1);
  assert.ok(refreshed.calls.every(call => !call.options.method));
  const reopened = fixture({ stored }); reopened.monitor(); reopened.state.current = refreshed.state.current;
  await reopened.run('monitor.discover()');
  assert.equal(reopened.finished.length, 0);
});

test('packing stays indeterminate and interrupted tasks stop the spinner with their original guidance', async () => {
  const f = fixture(); f.monitor();
  await f.run(`monitor.watch(${JSON.stringify(running())})`);
  await f.run(`monitor.watch(${JSON.stringify(running({ progress: { stage: 'packing', message: 'Packing build 2' } }))})`);
  assert.equal(f.element('testProgressBar').value, undefined);
  assert.match(f.element('testProgressLabel').textContent, /Packing build 2/);
  assert.match(f.element('testProgressDetail').textContent, /does not report a percentage/);
  f.state.current = { ...running(), status: 'interrupted', error: { code: 'PREFORM_APP_RESTARTED', message: 'App restarted. Check saved builds, then retry.' } };
  await f.tick();
  assert.equal(f.run('monitor.active'), false);
  assert.equal(f.element('testProgressBar').hidden, true);
  assert.match(f.element('testProgressDetail').textContent, /Check saved builds/);
  assert.equal(f.finished[0].error.code, 'PREFORM_APP_RESTARTED');
});

test('lost status connections keep the task busy and reconnect without claiming packing failed', async () => {
  const f = fixture(); f.monitor(); f.state.error = 'offline';
  await f.run('monitor.discover()');
  assert.equal(f.run('monitor.active'), true);
  f.state.error = null; f.state.current = running(); await f.tick();
  f.state.error = 'offline'; await f.tick();
  assert.equal(f.run('monitor.active'), true);
  assert.match(f.element('testProgressLabel').textContent, /Reconnecting/);
  assert.match(f.element('testProgressDetail').textContent, /may still be running/);
  assert.equal(f.finished.length, 0);
  f.state.error = null; f.state.current = { ...running(), status: 'succeeded', result: {} }; await f.tick();
  assert.equal(f.run('monitor.active'), false);
  assert.equal(f.finished.length, 1);
});

test('worker reconnection stays active and explains that it is checking the same saved job', async () => {
  const f = fixture(); f.monitor();
  f.state.current = { ...running(), progress: { stage: 'reconnecting', label: 'Reconnecting to the build worker' } };
  await f.run('monitor.discover()');
  assert.equal(f.run('monitor.active'), true);
  assert.equal(f.element('testProgress').dataset.state, 'reconnecting');
  assert.match(f.element('testProgressDetail').textContent, /Checking the saved worker job/);
  assert.match(f.element('testProgressDetail').textContent, /without starting another build/);
  assert.doesNotMatch(f.element('testProgressDetail').textContent, /the build continues/);
  assert.equal(f.finished.length, 0);
  assert.ok(f.calls.every(call => !call.options.method));
});

test('failed packing shows a review-only diagnostic download without starting another build', async () => {
  const f = fixture(); f.monitor();
  f.state.current = { ...running(), status: 'failed', error: { code: 'PREFORM_PACKING_INVALID', message: 'Cage collision',
    buildDiagnostics: { downloadUrl: '/api/preform-tasks/task-1/diagnostics/form', filename: 'WARNING-REVIEW-ONLY-failed.form' } } };
  await f.run('monitor.discover()');
  assert.equal(f.run('monitor.active'), false);
  assert.match(f.element('testProgressDetail').innerHTML, /\/api\/preform-tasks\/task-1\/diagnostics\/form/);
  assert.match(f.element('testProgressDetail').innerHTML, /REVIEW ONLY/);
  assert.match(f.element('testProgressDetail').innerHTML, /Do not print this layout/);
  assert.ok(f.calls.every(call => !call.options.method));
  f.state.current.error.buildDiagnostics.downloadUrl = 'https://outside.example/failed.form';
  // The real DOM clears children when textContent changes; emulate that for
  // this small element fixture before checking the untrusted URL case.
  f.element('testProgressDetail').innerHTML = '';
  await f.run('monitor.discover()');
  assert.equal(f.element('testProgressDetail').innerHTML, '');
});

test('queue task progress stays read-only, leaves queue controls available and links to the build workspace', async () => {
  const f = fixture({ script: 'print-queue.js' });
  f.state.current = running();
  f.run('initializeQueuePreformTasks()');
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.run('printQueueLoading'), false);
  f.run('setLoading(true); setLoading(false)');
  assert.equal(f.run('printQueueLoading'), false);
  assert.equal(f.run('typeof preparePreformBuild'), 'undefined');
  assert.equal(f.calls.filter(call => call.options.method === 'POST').length, 0);
  f.state.current = { ...running(), status: 'succeeded', result: { success: true, project: project(),
    downloads: { reviewForm: project().reviewDownloadUrl } } };
  await f.tick();
  assert.equal(f.run('printQueueLoading'), false);
  assert.match(f.element('printQueueStatus').textContent, /Open SLS builds/);
  assert.doesNotMatch(f.element('printQueueStatusActions').innerHTML, /\/api\/preform-projects/);
  assert.equal(f.calls.filter(call => call.options.method === 'POST').length, 0);
  // Observing completion from the queue must not consume the workspace's
  // pending completion when the operator returns to its original build tab.
  const workspace = fixture({ stored: f.stored }); workspace.monitor();
  workspace.state.current = f.state.current;
  await workspace.run('monitor.discover()');
  assert.equal(workspace.finished.length, 1);
});

test('review actions request async work once, stay busy, then apply the saved task result', async () => {
  const f = fixture({ script: 'print-build.js' });
  f.run(`savedProject = ${JSON.stringify(project())}; activeBuildKey = 'scene-1'; initializeBuildTasks();`);
  await new Promise(resolve => setImmediate(resolve));
  f.state.postTask = running({ operation: 'repack', projectId: 'project-1' });
  await f.run('actOnBuild("repack")');
  assert.equal(f.run('buildBusy'), true);
  assert.equal(JSON.parse(f.calls.find(call => call.url.endsWith('/actions')).options.body).async, true);
  await f.run('actOnBuild("repack")');
  assert.equal(f.calls.filter(call => call.url.endsWith('/actions') && call.options.method === 'POST').length, 1);
  f.state.current = { ...f.state.postTask, status: 'succeeded', result: { success: true, project: project(), repackedBuildCount: 1 } };
  await f.tick();
  assert.equal(f.run('buildBusy'), false);
  assert.equal(f.run('savedProject.revision'), 2);
  assert.match(f.element('buildStatus').textContent, /This project's builds have been repacked/);
});

test('an old backend without task routes falls back to synchronous actions without disabling the queue', async () => {
  const f = fixture({ script: 'print-queue.js' });
  f.state.currentStatus = 404; f.state.unreadable = true;
  f.run('initializeQueuePreformTasks()');
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.run('preformTaskMonitor'), null);
  assert.equal(f.run('printQueueLoading'), false);
  assert.equal(f.element('printQueueBuildProgress').hidden, true);
});

test('a missing known task stops checking with guidance and never resubmits geometry', async () => {
  const f = fixture(); f.monitor();
  await f.run(`monitor.watch(${JSON.stringify(running())})`);
  f.state.currentStatus = 404;
  await f.tick();
  assert.equal(f.run('monitor.active'), false);
  assert.equal(f.finished[0].error.code, 'PREFORM_TASK_NOT_FOUND');
  assert.match(f.element('testProgressDetail').textContent, /Check saved builds before retrying/);
  assert.ok(f.calls.every(call => !call.options.method));
});

test('a different project’s completed task preserves the explicit project selection and stock cart', async () => {
  const f = fixture({ script: 'print-build.js' });
  f.state.current = { ...running(), projectId: 'other-project', status: 'succeeded',
    result: { success: true, project: { ...project(), id: 'other-project' } } };
  f.run(`savedProject = ${JSON.stringify(project())}; activeBuildKey = 'scene-1'; stockCart = [{sku:'KEEP',quantity:4}]; initializeBuildTasks();`);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.run('savedProject.id'), 'project-1');
  assert.equal(f.run('stockCart[0].sku'), 'KEEP');
  assert.equal(f.run('stockCart[0].quantity'), 4);
  assert.match(f.element('buildStatusActions').innerHTML, /project=other-project/);
  assert.match(f.element('buildStatus').textContent, /selected project is unchanged/);
});

test('workspace prepare and project-action conflicts attach to the running task without marking the selected layout as failed', async () => {
  for (const operation of ['prepare', 'repack']) {
    const f = fixture({ script: 'print-build.js' });
    f.run(`savedProject = ${JSON.stringify(project())}; activeBuildKey = 'scene-1'; initializeBuildTasks();`);
    await new Promise(resolve => setImmediate(resolve));
    f.state.postError = { error: 'Another build is running.', task: running({ operation: 'repack', projectId: 'other-project' }) };
    await f.run(operation === 'prepare' ? 'prepareSlsBuilds()' : 'actOnBuild("repack")');
    assert.equal(f.run('buildBusy'), true);
    assert.equal(f.calls.filter(call => call.options.method === 'POST' && !call.url.endsWith('/preform-preflight') && !call.url.endsWith('/preform-components')).length, 1);
    assert.equal(f.run('savedProject.reviewStatus.level'), 'ok');
  }
});

test('replaying finished tasks never restores a returned build’s old success, failed snapshot or orientation prompts', async () => {
  for (const script of ['print-queue.js', 'print-build.js']) for (const status of ['succeeded', 'failed']) {
    const f = fixture({ script });
    f.state.current = { ...running(), operation: script === 'print-build.js' ? 'repack' : 'prepare', projectId: 'project-1',
      status, ...(status === 'succeeded' ? { result: { success: true, project: project(),
        downloads: { reviewForm: project().reviewDownloadUrl }, repackedBuildCount: 1 } } : {
        error: { code: 'PRINT_ORIENTATION_REQUIRED', message: 'Old orientation failure', project: project(),
          orientationRequired: [{ sku: 'OLD-PART' }] },
      }) };
    f.state.authoritativeProject = { ...project(), revision: 4, isRedundant: true,
      returnedToQueueAt: new Date().toISOString(), canReturnToQueue: false };
    f.stored.set('printQueue.latestPreformDownloadActions', JSON.stringify([{ href: project().reviewDownloadUrl, label: 'Old review download' }]));
    if (script === 'print-queue.js') f.run('initializeQueuePreformTasks()');
    else f.run(`savedProject = ${JSON.stringify(project())}; activeBuildKey = 'scene-1'; initializeBuildTasks();`);
    await new Promise(resolve => setImmediate(resolve));
    const prefix = script === 'print-queue.js' ? 'printQueueBuild' : 'buildTask';
    assert.match(f.element(`${prefix}ProgressLabel`).textContent, /Redundant build/);
    assert.equal(f.element(`${prefix}ProgressBar`).hidden, true);
    const statusId = script === 'print-queue.js' ? 'printQueueStatus' : 'buildStatus';
    assert.equal(f.element(statusId).dataset.type, 'warning');
    assert.match(f.element(statusId).textContent, /[Rr]edundant/);
    assert.doesNotMatch(f.element(script === 'print-queue.js' ? 'printQueueStatusActions' : 'buildStatusActions').innerHTML, /walkthrough|Orient flagged/);
    assert.deepEqual(JSON.parse(f.stored.get('printQueue.latestPreformDownloadActions')), []);
    if (script === 'print-build.js') assert.equal(f.run('savedProject.revision'), 4);
  }
});

test('a failed task’s project snapshot and orientation prompt are superseded by newer saved metadata', async () => {
  const f = fixture(); f.monitor();
  f.state.current = { ...running(), status: 'failed', projectId: 'project-1',
    error: { code: 'PRINT_ORIENTATION_REQUIRED', message: 'Old failure', project: project(), orientationRequired: [{ sku: 'OLD' }] } };
  f.state.authoritativeProject = { ...project(), revision: 4 };
  await f.run('monitor.discover()');
  assert.equal(f.finished[0].error.project.revision, 4);
  assert.equal(f.finished[0].error.code, 'PREFORM_TASK_SUPERSEDED');
  assert.deepEqual(f.finished[0].error.orientationRequired, []);
});
