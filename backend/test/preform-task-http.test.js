const assert = require('node:assert/strict');
const http = require('node:http');
const test = require('node:test');
const express = require('express');
const Database = require('better-sqlite3');
const { createPreformTaskStore } = require('../preformTasks');
const { createPreformTaskRunner, createPreformTaskRouter } = require('../preformTaskRunner');

test('HTTP refresh reconnects to an asynchronous build after its original client disconnects', { timeout: 10000 }, async t => {
  const db = new Database(':memory:');
  const store = createPreformTaskStore(db);
  const runner = createPreformTaskRunner({ store });
  const app = express();
  app.use(express.json());
  const resolveAuth = (req, res) => {
    if (req.headers['x-test-shop']) return { shop: req.headers['x-test-shop'], userId: 'Synthetic operator' };
    res.status(401).json({ success: false, error: 'Test authentication required' });
    return null;
  };
  let finish, entered;
  const gate = new Promise(resolve => { finish = resolve; });
  const started = new Promise(resolve => { entered = resolve; });
  let calls = 0;
  app.post('/api/prepare', async (req, res, next) => {
    const auth = resolveAuth(req, res);
    if (!auth) return;
    try {
      await runner.respond({ res, auth, operation: 'prepare', input: { queueKey: 'sls' }, handler: async (taskReq, taskRes) => {
        calls += 1;
        taskReq.preformTaskProgress({ stage: 'importing', message: 'Importing models', completed: 2, total: 5, unit: 'models' });
        entered();
        await gate;
        taskRes.json({ success: true, project: { id: 'synthetic-saved-build', revision: 1 } });
      } });
    } catch (error) { next(error); }
  });
  app.use(createPreformTaskRouter({ store, resolveAuth }));
  const server = await new Promise((resolve, reject) => {
    const listening = app.listen(0, '127.0.0.1', () => resolve(listening));
    listening.once('error', reject);
  });
  const originalClient = new http.Agent({ keepAlive: true });
  t.after(async () => {
    finish();
    await runner.waitForIdle();
    originalClient.destroy();
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    db.close();
  });
  const request = (path, { method = 'GET', agent = false, shop = 'test-shop' } = {}) => new Promise((resolve, reject) => {
    const connection = http.request({ hostname: '127.0.0.1', port: server.address().port, path, method, agent,
      headers: { 'x-test-shop': shop, ...(method === 'POST' ? { 'Content-Type': 'application/json' } : {}) } }, response => {
      const chunks = [];
      response.on('data', chunk => chunks.push(chunk));
      response.on('end', () => resolve({ status: response.statusCode, data: JSON.parse(Buffer.concat(chunks).toString('utf8')) }));
      response.on('error', reject);
    });
    connection.on('error', reject);
    connection.end(method === 'POST' ? JSON.stringify({ async: true }) : undefined);
  });

  const accepted = await request('/api/prepare', { method: 'POST', agent: originalClient });
  assert.equal(accepted.status, 202);
  const id = accepted.data.task.id;
  originalClient.destroy(); // The browser page and its original HTTP connection are gone.
  await started;
  const refreshed = await request('/api/preform-tasks/current');
  const byId = await request(`/api/preform-tasks/${id}`);
  assert.equal(refreshed.data.task.id, id);
  assert.equal(refreshed.data.task.status, 'running');
  assert.deepEqual(byId.data.task, refreshed.data.task);
  assert.equal(refreshed.data.task.progress.completed, 2);
  assert.equal(refreshed.data.task.progress.total, 5);
  const duplicate = await request('/api/prepare', { method: 'POST' });
  assert.equal(duplicate.status, 202);
  assert.equal(duplicate.data.task.id, id);
  assert.equal(calls, 1);
  assert.equal((await request(`/api/preform-tasks/${id}`, { shop: 'different-test-shop' })).status, 404);
  finish();
  await runner.waitForIdle();
  const completed = await request('/api/preform-tasks/current');
  assert.equal(completed.data.task.id, id);
  assert.equal(completed.data.task.status, 'succeeded');
  assert.equal(completed.data.task.result.project.id, 'synthetic-saved-build');
  assert.equal(calls, 1);
});
