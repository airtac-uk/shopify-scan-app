const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const Database = require('better-sqlite3');
const { createPreformTaskStore } = require('../preformTasks');

function fixture(t, database = ':memory:') {
  const db = new Database(database);
  t.after(() => db.open && db.close());
  let sequence = 0;
  let timestamp = Date.parse('2026-12-14T12:00:00Z');
  const store = createPreformTaskStore(db, { createId: () => `task-${++sequence}`, now: () => timestamp });
  const start = (options = {}) => store.startPreformTask({ shop: 'shop-a', userId: 'Alex', operation: 'prepare', input: {}, ...options });
  return { db, store, start, advance: milliseconds => { timestamp += milliseconds; } };
}

test('identical starts share one durable task while conflicting work is refused per shop', t => {
  const f = fixture(t);
  const first = f.start({ operation: 'overstock', projectId: 'project-a', input: { parts: [{ sku: 'A', quantity: 2 }], revision: 3 } });
  const duplicate = f.start({ userId: 'Other operator', operation: 'overstock', projectId: 'project-a', input: { revision: 3, parts: [{ quantity: 2, sku: 'A' }] } });
  assert.equal(first.created, true);
  assert.equal(duplicate.created, false);
  assert.equal(first.task.id, duplicate.task.id);
  assert.equal(first.task.status, 'queued');
  assert.throws(() => f.start(), error => error.status === 409 && error.task.id === first.task.id);
  assert.equal(f.start({ shop: 'shop-b' }).created, true);
  assert.equal(f.store.listActivePreformTasks({ includeInput: false }).length, 2);
});

test('refreshing or reopening the database retains progress and hides private run selections', t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'preform-tasks-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const database = path.join(directory, 'tasks.sqlite');
  const f = fixture(t, database);
  const started = f.start({ runToken: 'process-a', input: { queueItemIds: [1, 2] } }).task;
  f.advance(5000);
  f.store.updatePreformTask({ shop: 'shop-a', id: started.id, status: 'running',
    progress: { stage: 'importing', message: 'Importing models', completed: 3, total: 8, unit: 'models' } });
  f.db.close();
  const reopened = new Database(database);
  t.after(() => reopened.close());
  const store = createPreformTaskStore(reopened);
  const publicTask = store.getCurrentPreformTask({ shop: 'shop-a' });
  assert.equal(publicTask.id, started.id);
  assert.equal(publicTask.status, 'running');
  assert.equal(publicTask.progress.completed, 3);
  assert.equal(publicTask.progress.total, 8);
  assert.equal(publicTask.progress.message, publicTask.progress.label);
  assert.equal(publicTask.input, undefined);
  assert.equal(publicTask.shop, undefined);
  assert.equal(publicTask.runToken, undefined);
  assert.equal(publicTask.userId, undefined);
  assert.deepEqual(store.getPreformTask({ shop: 'shop-a', id: started.id, includeInput: true }).input, { queueItemIds: [1, 2] });
  assert.equal(store.listActivePreformTasks()[0].runToken, 'process-a');
});

test('results survive refresh and late progress or failure cannot reverse a completed build', t => {
  const f = fixture(t);
  const task = f.start().task;
  f.store.updatePreformTask({ shop: 'shop-a', id: task.id, status: 'running', progress: { stage: 'packing', label: 'Packing the current build' } });
  f.advance(60000);
  const saved = f.store.updatePreformTask({ shop: 'shop-a', id: task.id, status: 'succeeded',
    result: { success: true, project: { id: 'saved-project', revision: 1 } } });
  assert.ok(saved.startedAt);
  assert.ok(saved.completedAt);
  assert.equal(f.store.getCurrentPreformTask({ shop: 'shop-a' }).result.project.id, 'saved-project');
  const late = f.store.updatePreformTask({ shop: 'shop-a', id: task.id, status: 'failed',
    progress: { stage: 'packing', completed: 1 }, error: { message: 'late failure' } });
  assert.deepEqual(late, saved);
  const next = f.start();
  assert.equal(next.created, true);
  assert.notEqual(next.task.id, task.id);
  assert.equal(f.store.getCurrentPreformTask({ shop: 'shop-a' }).id, next.task.id);
});

test('tasks, updates, current progress and explicit recovery are tenant scoped', t => {
  const f = fixture(t);
  const a = f.start().task;
  const b = f.start({ shop: 'shop-b' }).task;
  assert.equal(f.store.getPreformTask({ shop: 'shop-b', id: a.id }), null);
  assert.equal(f.store.updatePreformTask({ shop: 'shop-b', id: a.id, status: 'failed' }), null);
  f.store.recoverInterruptedPreformTasks({ shop: 'shop-a' });
  assert.equal(f.store.getCurrentPreformTask({ shop: 'shop-a' }).status, 'interrupted');
  assert.equal(f.store.getCurrentPreformTask({ shop: 'shop-b' }).id, b.id);
  assert.equal(f.store.getCurrentPreformTask({ shop: 'shop-b' }).status, 'queued');
});

test('restart recovery is explicit and resuming an interrupted task never creates a second active job', t => {
  const f = fixture(t);
  const task = f.start({ input: { revision: 4 }, runToken: 'process-a' }).task;
  const recreated = createPreformTaskStore(f.db);
  assert.equal(recreated.getCurrentPreformTask({ shop: 'shop-a' }).status, 'queued');
  recreated.updatePreformTask({ shop: 'shop-a', id: task.id, status: 'recovering', runToken: 'process-b' });
  assert.throws(() => recreated.updatePreformTask({ shop: 'shop-a', id: task.id,
    status: 'running', expectedRunToken: 'process-a' }), /already running/);
  assert.equal(recreated.recoverInterruptedPreformTasks({ shop: 'shop-a', id: task.id }).length, 1);
  assert.equal(recreated.getCurrentPreformTask({ shop: 'shop-a' }).error.code, 'PREFORM_TASK_INTERRUPTED');
  const resumed = recreated.requeuePreformTask({ shop: 'shop-a', id: task.id, userId: 'Sam', runToken: 'process-c' });
  assert.equal(resumed.id, task.id);
  assert.equal(resumed.status, 'queued');
  assert.equal(resumed.error, null);
  assert.deepEqual(recreated.getPreformTask({ shop: 'shop-a', id: task.id, includeInput: true }).input, { revision: 4 });
  assert.throws(() => recreated.requeuePreformTask({ shop: 'shop-a', id: task.id }), /interrupted/);
  recreated.recoverInterruptedPreformTasks({ shop: 'shop-a' });
  const next = f.start().task;
  assert.notEqual(next.id, task.id);
  assert.throws(() => recreated.requeuePreformTask({ shop: 'shop-a', id: task.id }), /already running/);
});

test('separate store connections observe the same active task and completed results expire from current status', t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'preform-task-lock-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const f = fixture(t, path.join(directory, 'tasks.sqlite'));
  const otherDb = new Database(path.join(directory, 'tasks.sqlite'));
  t.after(() => otherDb.close());
  const other = createPreformTaskStore(otherDb);
  const first = f.start().task;
  assert.equal(other.startPreformTask({ shop: 'shop-a', operation: 'prepare' }).created, false);
  assert.throws(() => other.startPreformTask({ shop: 'shop-a', operation: 'repack', projectId: 'project-a' }), /already running/);
  f.store.updatePreformTask({ shop: 'shop-a', id: first.id, status: 'failed', error: { message: 'Packing failed', code: 'PACKING_FAILED' } });
  f.advance(24 * 60 * 60 * 1000 + 1);
  assert.equal(f.store.getCurrentPreformTask({ shop: 'shop-a' }), null);
  assert.equal(f.store.getPreformTask({ shop: 'shop-a', id: first.id }).status, 'failed');
});

test('task selections reject credentials and progress counts cannot imply false measurable completion', t => {
  const f = fixture(t);
  for (const input of [{ accessToken: 'secret' }, { nested: { private_key: 'secret' } }, { PREFORM_WORKER_TOKEN: 'secret' }]) {
    assert.throws(() => f.start({ input }), error => error.code === 'PREFORM_TASK_INVALID');
  }
  const task = f.start().task;
  const updated = f.store.updatePreformTask({ shop: 'shop-a', id: task.id,
    progress: { stage: 'packing', message: 'Packing', completed: 3, total: 2, fakePercent: 99 } });
  assert.equal(updated.progress.completed, undefined);
  assert.equal(updated.progress.fakePercent, undefined);
  assert.equal(updated.progress.total, 2);
});
