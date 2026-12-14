const assert = require('node:assert/strict');
const test = require('node:test');
const Database = require('better-sqlite3');
const { createPreformTaskStore } = require('../preformTasks');
const { createPreformTaskRunner, createPreformTaskRouter } = require('../preformTaskRunner');

const auth = { shop: 'shop-a', userId: 'Alex' };
const clone = value => JSON.parse(JSON.stringify(value));
const deferred = () => {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
};
function response() {
  return { statusCode: 200, headers: {}, data: null, disconnected: false,
    setHeader(key, value) { if (this.disconnected) throw new Error('HTTP connection is closed'); this.headers[key] = value; },
    status(value) { if (this.disconnected) throw new Error('HTTP connection is closed'); this.statusCode = value; return this; },
    json(value) { if (this.disconnected) throw new Error('HTTP connection is closed'); this.data = clone(value); return this; },
  };
}
function fixture(t) {
  const db = new Database(':memory:');
  t.after(() => db.close());
  const store = createPreformTaskStore(db);
  const scheduled = [];
  const runner = createPreformTaskRunner({ store, recover: false, schedule: callback => scheduled.push(callback) });
  const router = () => createPreformTaskRouter({ store, resolveAuth(req, res) {
    if (req.auth) return req.auth;
    res.status(401).json({ success: false, error: 'Sign in required' });
    return null;
  } });
  const call = async (endpoint, { requestAuth = auth, id, instance = router() } = {}) => {
    const route = instance.stack.find(layer => layer.route?.path === endpoint);
    assert.ok(route, endpoint);
    const res = response();
    await route.route.stack[0].handle({ auth: requestAuth, params: { id } }, res);
    return res;
  };
  const dispatch = async () => {
    while (scheduled.length) scheduled.shift()();
    await new Promise(setImmediate);
  };
  const start = async (handler, options = {}) => {
    const res = response();
    await runner.respond({ auth, operation: 'prepare', input: { queueKey: 'sls' }, handler, ...options, res });
    return res;
  };
  return { db, store, runner, scheduled, router, call, dispatch, start };
}

test('an accepted task returns 202 immediately and finishes independently of its closed browser connection', async t => {
  const f = fixture(t);
  const completion = deferred();
  let invoked = 0;
  const accepted = await f.start(async (req, res) => {
    invoked += 1;
    assert.deepEqual(req.preformTaskAuth, auth);
    assert.equal(req.body.async, false);
    await completion.promise;
    res.json({ success: true, project: { id: 'saved-build' } });
  });
  assert.equal(accepted.statusCode, 202);
  assert.equal(accepted.headers['Cache-Control'], 'private, no-store');
  assert.equal(accepted.data.task.status, 'queued');
  assert.equal(invoked, 0);
  accepted.disconnected = true;
  await f.dispatch();
  assert.equal(invoked, 1);
  assert.equal(f.store.getCurrentPreformTask({ shop: auth.shop }).status, 'running');
  completion.resolve();
  await f.runner.waitForIdle();
  const finished = f.store.getCurrentPreformTask({ shop: auth.shop });
  assert.equal(finished.status, 'succeeded');
  assert.equal(finished.result.project.id, 'saved-build');
});

test('a refreshed router reconnects to the same task and its persisted measured progress', async t => {
  const f = fixture(t);
  const finish = deferred();
  const accepted = await f.start(async (req, res) => {
    req.preformTaskProgress({ stage: 'importing', message: 'Importing models', completed: 4, total: 10, unit: 'models' });
    await finish.promise;
    res.json({ success: true, downloads: { form: '/saved-build.form' } });
  });
  await f.dispatch();
  const refreshed = f.router();
  const current = await f.call('/api/preform-tasks/current', { instance: refreshed });
  const byId = await f.call('/api/preform-tasks/:id', { instance: refreshed, id: accepted.data.task.id });
  assert.equal(current.data.task.id, accepted.data.task.id);
  assert.deepEqual(current.data.task, byId.data.task);
  assert.equal(byId.data.task.progress.completed, 4);
  assert.equal(byId.data.task.progress.total, 10);
  assert.equal(byId.data.task.progress.unit, 'models');
  assert.equal(byId.data.task.input, undefined);
  assert.equal(byId.data.task.runToken, undefined);
  finish.resolve();
  await f.runner.waitForIdle();
  assert.equal((await f.call('/api/preform-tasks/:id', { id: accepted.data.task.id })).data.task.status, 'succeeded');
});

test('duplicate starts schedule one operation and a conflicting active operation returns 409 with its task', async t => {
  const f = fixture(t);
  let invoked = 0;
  const handler = async (_req, res) => { invoked += 1; res.json({ success: true }); };
  const first = await f.start(handler);
  const duplicate = await f.start(handler, { auth: { shop: auth.shop, userId: 'Other operator' } });
  const conflict = await f.start(handler, { operation: 'repack', projectId: 'different-project' });
  assert.equal(first.statusCode, 202);
  assert.equal(duplicate.statusCode, 202);
  assert.equal(duplicate.data.task.id, first.data.task.id);
  assert.equal(conflict.statusCode, 409);
  assert.equal(conflict.data.success, false);
  assert.equal(conflict.data.task.id, first.data.task.id);
  assert.equal(f.scheduled.length, 1);
  await f.dispatch();
  await f.runner.waitForIdle();
  assert.equal(invoked, 1);
});

test('task status requires authentication and never exposes another tenant’s work', async t => {
  const f = fixture(t);
  const accepted = await f.start(async (_req, res) => res.json({ success: true }));
  const id = accepted.data.task.id;
  assert.equal((await f.call('/api/preform-tasks/current', { requestAuth: null })).statusCode, 401);
  assert.equal((await f.call('/api/preform-tasks/:id', { id, requestAuth: null })).statusCode, 401);
  const otherAuth = { shop: 'shop-b', userId: 'Sam' };
  assert.equal((await f.call('/api/preform-tasks/:id', { id, requestAuth: otherAuth })).statusCode, 404);
  assert.equal((await f.call('/api/preform-tasks/current', { requestAuth: otherAuth })).data.task, null);
  assert.equal((await f.call('/api/preform-tasks/:id', { id: 'missing' })).statusCode, 404);
  await f.dispatch();
  await f.runner.waitForIdle();
});

test('failed background responses preserve orientation details and a saved review project', async t => {
  const f = fixture(t);
  const error = { success: false, code: 'PRINT_ORIENTATION_REQUIRED', error: 'Save the shim orientation first',
    orientationRequired: [{ sku: 'SHIM', driveFile: { id: 'drive-file', name: 'shim.stl' } }],
    project: { id: 'existing-build', revision: 2, reviewDownloadUrl: '/review', reviewStatus: { level: 'warning' } } };
  const accepted = await f.start(async (_req, res) => res.status(409).json(error),
    { operation: 'repack', projectId: 'existing-build', input: { revision: 2, operation: 'repack' } });
  await f.dispatch();
  await f.runner.waitForIdle();
  const task = (await f.call('/api/preform-tasks/:id', { id: accepted.data.task.id })).data.task;
  assert.equal(task.status, 'failed');
  assert.equal(task.error.status, 409);
  assert.equal(task.error.code, 'PRINT_ORIENTATION_REQUIRED');
  assert.deepEqual(task.error.orientationRequired, error.orientationRequired);
  assert.deepEqual(task.error.project, error.project);
  assert.equal(task.error.message, error.error);
});

test('a thrown background error becomes a terminal task and current status follows the latest completion', async t => {
  const f = fixture(t);
  const first = await f.start(async () => { throw Object.assign(new Error('Packing service is unavailable'), { code: 'PACKING_UNAVAILABLE', status: 503 }); });
  await f.dispatch();
  await f.runner.waitForIdle();
  const failed = await f.call('/api/preform-tasks/current');
  assert.equal(failed.data.task.id, first.data.task.id);
  assert.equal(failed.data.task.status, 'failed');
  assert.equal(failed.data.task.error.code, 'PACKING_UNAVAILABLE');
  const second = await f.start(async (_req, res) => res.json({ success: true, project: { id: 'new-build' } }));
  await f.dispatch();
  await f.runner.waitForIdle();
  const latest = await f.call('/api/preform-tasks/current');
  assert.equal(latest.data.task.id, second.data.task.id);
  assert.equal(latest.data.task.status, 'succeeded');
  assert.equal((await f.call('/api/preform-tasks/:id', { id: first.data.task.id })).data.task.status, 'failed');
});

test('a new process runner marks old unfinished tasks interrupted without executing geometry again', async t => {
  const f = fixture(t);
  const unfinished = f.store.startPreformTask({ shop: auth.shop, userId: auth.userId, operation: 'prepare',
    input: { queueKey: 'sls' }, runToken: 'old-process' }).task;
  f.store.updatePreformTask({ shop: auth.shop, id: unfinished.id, status: 'running',
    progress: { stage: 'packing', message: 'Packing' } });
  let scheduled = 0;
  const restarted = createPreformTaskRunner({ store: f.store, schedule: () => { scheduled += 1; } });
  await restarted.waitForIdle();
  const recovered = await f.call('/api/preform-tasks/current');
  assert.equal(recovered.data.task.id, unfinished.id);
  assert.equal(recovered.data.task.status, 'interrupted');
  assert.equal(recovered.data.task.error.code, 'PREFORM_TASK_INTERRUPTED');
  assert.equal(scheduled, 0);
});
