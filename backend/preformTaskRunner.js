const express = require('express');
const crypto = require('node:crypto');
const { normalizePreformBuildDiagnostics, preformErrorDiagnostics } = require('./preformPackingDiagnostics');

const OPERATIONS = new Set(['prepare', 'repack', 'rebuild', 'overstock', 'fill_queue', 'remove_overstock', 'release']);

function createPreformTaskRunner({ store, schedule = setImmediate, recover = true } = {}) {
  const running = new Map();
  const runToken = crypto.randomUUID();
  // A browser refresh leaves the process and its jobs alone. A process restart
  // is different: never silently rerun local geometry with uncertain results.
  if (recover) store.recoverInterruptedPreformTasks();

  async function execute(task, auth, input, handler) {
    const update = values => store.updatePreformTask({ shop: auth.shop, id: task.id,
      expectedRunToken: runToken, ...values });
    try {
      update({ status: 'running', progress: { stage: 'checking_files', label: 'Checking parts and saved orientations' } });
      const response = { status: 200, payload: null };
      const res = {
        headersSent: false,
        status(value) { response.status = value; return this; },
        json(value) { response.payload = value; this.headersSent = true; return this; },
        setHeader() {},
        destroy() { response.status = 500; response.payload = { error: 'The build response could not be completed.' }; },
      };
      await handler({ body: { ...input, async: false }, params: { id: task.projectId }, query: {},
        headers: {}, cookies: {}, preformTaskAuth: auth, preformTaskId: task.id,
        preformTaskProgress: progress => {
          try { update({ progress }); }
          catch (_) { /* A progress write must never interrupt packing. */ }
        },
      }, res);
      if (!response.payload) throw new Error('Build preparation ended without a result.');
      if (response.status >= 400 || response.payload.success === false) {
        const error = { ...response.payload,
          message: response.payload.error || response.payload.message || 'The build operation failed.',
          status: response.status };
        update({ status: 'failed', error });
      } else {
        update({ status: 'succeeded', result: response.payload,
          progress: { stage: 'complete', label: 'Build operation complete' } });
      }
    } catch (error) {
      update({ status: 'failed', error: { message: error.message || 'The build operation failed.',
        code: error.code || 'PREFORM_TASK_FAILED', status: Number(error.status) || 500,
        ...preformErrorDiagnostics(error, { includeArtifact: true }) } });
    }
  }

  return {
    async start({ auth, operation, projectId = null, input = {}, handler }) {
      if (!OPERATIONS.has(operation) || typeof handler !== 'function') throw Object.assign(new Error('Invalid build operation.'), { status: 400 });
      const { task, created } = store.startPreformTask({ shop: auth.shop, userId: auth.userId,
        operation, projectId, input, runToken });
      if (created) {
        // Dispatch independently of the HTTP response and browser connection.
        const promise = new Promise(resolve => schedule(resolve))
          .then(() => execute(task, auth, input, handler))
          .catch(() => { console.error('A background build task could not save its final status.'); })
          .finally(() => running.delete(task.id));
        running.set(task.id, promise);
      }
      return task;
    },
    async respond({ res, ...args }) {
      try {
        const task = await this.start(args);
        res.setHeader('Cache-Control', 'private, no-store');
        return res.status(202).json({ success: true, task });
      } catch (error) {
        if (!error.task) throw error;
        return res.status(409).json({ success: false, error: error.message, task: error.task });
      }
    },
    waitForIdle: () => Promise.all([...running.values()]),
  };
}

function serializePreformTask(task) {
  if (!task?.error) return task;
  const { buildDiagnostics: source, ...error } = task.error;
  const diagnostic = task.status === 'failed' && error.code === 'PREFORM_PACKING_INVALID'
    ? normalizePreformBuildDiagnostics(source, { allowLocal: true }) : undefined;
  return { ...task, error: { ...error, ...(diagnostic ? { buildDiagnostics: { filename: diagnostic.filename,
    downloadUrl: `/api/preform-tasks/${encodeURIComponent(task.id)}/diagnostics/form` } } : {}) } };
}

function createPreformTaskRouter({ store, resolveAuth,
  sendDiagnostic = args => require('./preformExecutionService').sendPreformTaskDiagnostic(args) }) {
  const router = express.Router();
  router.get('/api/preform-tasks/:id/diagnostics/form', async (req, res) => {
    try {
      const auth = resolveAuth(req, res);
      if (!auth) return;
      const task = store.getPreformTask({ shop: auth.shop, id: req.params.id });
      if (!task || task.status !== 'failed' || task.error?.code !== 'PREFORM_PACKING_INVALID'
        || !normalizePreformBuildDiagnostics(task.error.buildDiagnostics, { allowLocal: true })) {
        return res.status(404).json({ success: false, error: 'Failed build review file not found.' });
      }
      return await sendDiagnostic({ shop: auth.shop, task, res });
    } catch (error) {
      if (res.headersSent) { res.destroy(error); return; }
      return res.status(error.status || 500).json({ success: false, error: error.message || 'Could not download the failed build.' });
    }
  });
  for (const route of ['/api/preform-tasks/current', '/api/preform-tasks/:id']) {
    router.get(route, (req, res) => {
      try {
        const auth = resolveAuth(req, res);
        if (!auth) return;
        const task = route.endsWith('/current') ? store.getCurrentPreformTask({ shop: auth.shop })
          : store.getPreformTask({ shop: auth.shop, id: req.params.id });
        if (!task && !route.endsWith('/current')) return res.status(404).json({ success: false, error: 'Build task not found.' });
        res.setHeader('Cache-Control', 'private, no-store');
        return res.json({ success: true, task: serializePreformTask(task) });
      } catch (error) {
        return res.status(error.status || 500).json({ success: false, error: error.message || 'Could not check build progress.' });
      }
    });
  }
  return router;
}

module.exports = { createPreformTaskRunner, createPreformTaskRouter, serializePreformTask };
