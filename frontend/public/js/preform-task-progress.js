(function () {
  const ACTIVE = new Set(['queued', 'running', 'recovering']);
  const SEEN_KEY = 'preformTasks.handled';
  const interval = 1500;
  const operationLabels = { prepare: 'Preparing builds', repack: 'Repacking builds', rebuild: 'Regenerating builds',
    overstock: 'Adding overstock', fill_queue: 'Adding queued parts', remove_overstock: 'Removing overstock', release: 'Releasing build' };

  window.createPreformTaskMonitor = function ({ prefix, onState = () => {}, onFinished = () => {}, onUnsupported = () => {}, persistHandled = true } = {}) {
    let task = null, timer = null, requestSequence = 0, discovering = false, connectionError = false, supported = true;
    const handled = new Set();
    if (persistHandled) {
      try { for (const id of JSON.parse(window.localStorage?.getItem(SEEN_KEY) || '[]')) handled.add(id); } catch (_) {}
    }
    const element = suffix => document.getElementById(`${prefix}${suffix}`);
    const active = () => Boolean(task && ACTIVE.has(task.status));
    const clearTimer = () => { if (timer !== null) window.clearTimeout?.(timer); timer = null; };
    const remember = id => {
      handled.add(id);
      if (persistHandled) {
        try { window.localStorage?.setItem(SEEN_KEY, JSON.stringify([...handled].slice(-20))); } catch (_) {}
      }
    };
    function render() {
      const panel = element('Progress');
      if (!panel) return;
      panel.hidden = !task && !discovering;
      const reconnecting = connectionError || task?.progress?.stage === 'reconnecting' && ACTIVE.has(task.status);
      panel.dataset.state = reconnecting ? 'reconnecting' : task?.status || 'checking';
      const label = element('ProgressLabel'), detail = element('ProgressDetail'), bar = element('ProgressBar');
      if (!task) {
        if (label) label.textContent = 'Checking for a running build…';
        if (detail) detail.textContent = 'Looking up the saved build task.';
        bar?.removeAttribute?.('value');
        return;
      }
      const progress = task.progress || {};
      const total = Number(progress.total), completed = Number(progress.completed);
      const measured = Number.isFinite(total) && total > 0 && Number.isFinite(completed) && completed >= 0;
      const terminal = !ACTIVE.has(task.status);
      const currentProject = task.result?.project || task.error?.project;
      const redundant = Boolean(currentProject?.returnedToQueueAt || currentProject?.isRedundant);
      const stage = progress.label || progress.message || operationLabels[task.operation] || 'Working on builds';
      if (label) label.textContent = connectionError ? 'Reconnecting to build progress…'
        : redundant ? 'Redundant build — parts returned to queue'
          : task.status === 'succeeded' ? 'Build task completed'
          : task.status === 'failed' ? 'Build task failed'
            : task.status === 'interrupted' ? 'Build task interrupted' : `${stage}${measured ? ` · ${Math.min(completed, total)} / ${total}${progress.unit ? ` ${progress.unit}` : ''}` : ''}`;
      if (bar) {
        bar.hidden = redundant || terminal && task.status !== 'succeeded';
        if (task.status === 'succeeded') { bar.max = 1; bar.value = 1; }
        else if (measured) { bar.max = total; bar.value = Math.min(completed, total); }
        else bar.removeAttribute?.('value');
      }
      const start = Date.parse(task.startedAt || task.createdAt || '');
      const end = terminal ? Date.parse(task.completedAt || task.updatedAt || '') : Date.now();
      const seconds = Number.isFinite(start) && Number.isFinite(end) ? Math.max(0, Math.floor((end - start) / 1000)) : 0;
      const elapsed = `${Math.floor(seconds / 60)}m ${String(seconds % 60).padStart(2, '0')}s`;
      if (detail) detail.textContent = connectionError
        ? 'The connection was lost. The build may still be running; this page will reconnect automatically. Refreshing does not start another build.'
        : redundant ? 'The old layout is redundant. Prepare a new build from Needs Printed; do not print the old file.'
          : task.status === 'succeeded' ? `Finished · ${elapsed}`
          : terminal ? (task.error?.message || task.error?.error || 'The build stopped. Review the message below before retrying.')
            : progress.stage === 'reconnecting' ? `${elapsed} elapsed · Checking the saved worker job after a lost connection. This page will reconnect automatically without starting another build.`
              : `${elapsed} elapsed · ${task.status === 'recovering' ? 'Reconnecting to the saved worker task.' : 'You can leave or refresh this page; the build continues.'}${!measured ? ' This step does not report a percentage.' : ''}`;
      const diagnosticUrl = `/api/preform-tasks/${encodeURIComponent(task.id)}/diagnostics/form`;
      if (detail && task.status === 'failed' && task.error?.code === 'PREFORM_PACKING_INVALID'
        && task.error.buildDiagnostics?.downloadUrl === diagnosticUrl) {
        detail.innerHTML += `<br><a href="${diagnosticUrl}" download>Download failed layout (.form) — REVIEW ONLY</a><br><strong>Do not print this layout. It failed packing validation.</strong>`;
      }
    }
    function notify() { render(); onState(task, { active: active(), discovering }); }
    function schedule() {
      clearTimer();
      timer = window.setTimeout(() => poll(), interval);
    }
    async function accept(next) {
      const sequence = requestSequence;
      let accepted = next || null;
      task = accepted;
      const savedProject = accepted?.status === 'succeeded' ? accepted.result?.project : accepted?.error?.project;
      if (savedProject?.id) {
        const response = await fetch(`/api/preform-projects/${encodeURIComponent(savedProject.id)}`, {
          headers: { Accept: 'application/json' }, cache: 'no-store',
        });
        const data = await response.json().catch(() => null);
        if (!response.ok || !data?.project) throw new Error('Could not verify the current saved project.');
        accepted = accepted.status === 'succeeded'
          ? { ...accepted, result: { ...accepted.result, project: data.project } }
          : { ...accepted, error: { ...accepted.error, project: data.project,
            ...(Number(data.project.revision) > Number(savedProject.revision) ? {
              code: 'PREFORM_TASK_SUPERSEDED', orientationRequired: [], reviewStatus: data.project.reviewStatus,
              message: 'This earlier build task was superseded by a newer saved project. Review the current build before retrying.',
            } : {}),
          } };
      }
      if (sequence !== requestSequence) return;
      task = accepted;
      connectionError = false; discovering = false;
      notify();
      if (active()) { schedule(); return; }
      clearTimer();
      if (task?.id && !handled.has(task.id)) {
        remember(task.id);
        await onFinished(task);
      }
    }
    async function request(path) {
      const response = await fetch(path, { headers: { Accept: 'application/json' }, cache: 'no-store' });
      const data = await response.json().catch(() => null);
      if (!response.ok || !data || data.success === false) {
        const error = new Error(data?.error || 'Could not check build progress.');
        error.status = response.status;
        throw error;
      }
      return data.task || null;
    }
    async function poll() {
      const sequence = ++requestSequence;
      try {
        const next = await request(task?.id ? `/api/preform-tasks/${encodeURIComponent(task.id)}` : '/api/preform-tasks/current');
        if (sequence !== requestSequence) return;
        await accept(next);
      } catch (error) {
        if (sequence !== requestSequence) return;
        if (error.status === 404 && !task) {
          supported = false; discovering = false; connectionError = false;
          clearTimer(); notify(); onUnsupported();
          return;
        }
        if (error.status === 404 && task) {
          await accept({ ...task, status: 'interrupted', completedAt: new Date().toISOString(),
            error: { code: 'PREFORM_TASK_NOT_FOUND', message: 'The saved build task could not be found. Check saved builds before retrying; this page has not started another build.' } });
          return;
        }
        connectionError = true;
        // A lost connection cannot prove that the task has stopped.
        discovering = !task;
        notify(); schedule();
      }
    }
    return {
      async discover() { if (!supported) return; clearTimer(); task = null; discovering = true; notify(); await poll(); },
      watch(next) { requestSequence += 1; clearTimer(); return accept(next); },
      get task() { return task; },
      get active() { return active() || discovering; },
      get supported() { return supported; },
      stop() { requestSequence += 1; clearTimer(); },
    };
  };
})();
