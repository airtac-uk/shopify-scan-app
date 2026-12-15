(function () {
  'use strict';
  const state = { status: null, error: '', reading: false, refreshing: false, sequence: 0, timer: null, initialized: false };
  const element = name => document.getElementById(`fdmLookahead${name}`);
  const count = value => Number.isSafeInteger(value) && value >= 0 ? value : null;
  const plural = (value, singular, multiple = `${singular}s`) => `${value.toLocaleString('en-GB')} ${value === 1 ? singular : multiple}`;
  function checkedTime(value) {
    if (!value || !Number.isFinite(Date.parse(value))) return '';
    return new Date(value).toLocaleString('en-GB', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
  }
  function render() {
    const panel = element('Panel');
    if (!panel) return;
    const status = state.status || {}, running = state.refreshing || status.state === 'running';
    const error = state.error || (status.state === 'error' ? status.error || 'The latest order scan could not finish.' : '');
    panel.dataset.state = error ? 'error' : running ? 'running' : 'idle';
    panel.setAttribute('aria-busy', String(running));
    const summary = [];
    if (count(status.orderCount) !== null) summary.push(plural(status.orderCount, 'order to pick', 'orders to pick'));
    if (count(status.requiredQuantity) !== null) summary.push(plural(status.requiredQuantity, 'FDM unit'));
    if (count(status.coveredQuantity) !== null) summary.push(`${status.coveredQuantity.toLocaleString('en-GB')} already covered`);
    if (count(status.queuedQuantity) !== null) summary.push(`${status.queuedQuantity.toLocaleString('en-GB')} queued`);
    element('Summary').textContent = summary.length ? summary.join(' · ') : 'Checks unpicked orders for required FDM parts.';
    const checked = checkedTime(status.lastScannedAt);
    element('Updated').textContent = checked ? `Last completed scan ${checked}` : 'Waiting for the first completed scan.';
    const message = error ? `${error}${checked ? ' Showing the last completed scan; these figures may be out of date.' : ''}`
      : running ? 'Scanning unpicked orders…'
        : count(status.addedQuantity) > 0 ? `${plural(status.addedQuantity, 'unit')} added to Needs Printed in the last scan.`
          : checked ? 'Lookahead is up to date. No additional units were needed in the last scan.' : '';
    element('Message').textContent = message;
    element('Message').hidden = !message;
    const historyWarning = typeof status.historyWarning === 'string' ? status.historyWarning.trim() : '';
    if (element('HistoryWarning')) {
      element('HistoryWarning').textContent = historyWarning;
      element('HistoryWarning').hidden = !historyWarning;
    }
    element('Refresh').disabled = running;
    element('Refresh').textContent = running ? 'Scanning…' : 'Refresh lookahead';
  }
  function schedule() {
    if (state.timer !== null) window.clearTimeout(state.timer);
    const delay = document.hidden ? 30000 : state.status?.state === 'running' || state.refreshing ? 5000 : 15000;
    state.timer = window.setTimeout(() => { state.timer = null; return read(); }, delay);
  }
  async function json(response) {
    const body = await response.json();
    if (!response.ok || !body.success) throw new Error(body.error || 'The order lookahead could not be refreshed.');
    if (!body.status || !['idle', 'running', 'error'].includes(body.status.state)) throw new Error('The order lookahead returned an incomplete status.');
    return body.status;
  }
  function accept(status) {
    state.status = status;
    state.error = '';
  }
  async function read() {
    if (!element('Panel') || state.reading || state.refreshing) return;
    state.reading = true;
    const sequence = ++state.sequence;
    try {
      const response = await fetch('/api/fdm/lookahead', { headers: { Accept: 'application/json' }, cache: 'no-store' });
      const status = await json(response);
      if (sequence === state.sequence) accept(status);
    } catch (error) {
      if (sequence === state.sequence) state.error = error.message || 'The order lookahead status is unavailable.';
    } finally {
      state.reading = false;
      render(); schedule();
    }
  }
  async function refresh() {
    if (!element('Panel') || state.refreshing || state.status?.state === 'running') return;
    state.refreshing = true;
    const sequence = ++state.sequence;
    state.error = ''; render();
    try {
      const response = await fetch('/api/fdm/lookahead/refresh', { method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' }, body: '{}' });
      const status = await json(response);
      if (sequence === state.sequence) {
        accept(status);
        if (status.state === 'idle' && typeof window.dispatchEvent === 'function' && typeof CustomEvent === 'function') {
          window.dispatchEvent(new CustomEvent('fdm-lookahead-updated', { detail: { lastScannedAt: status.lastScannedAt } }));
        }
      }
    } catch (error) {
      if (sequence === state.sequence) state.error = error.message || 'The order scan was not confirmed. Its status will be checked again automatically.';
    } finally {
      state.refreshing = false;
      render(); schedule();
    }
  }
  function initialize() {
    if (state.initialized || !element('Panel')) return;
    state.initialized = true;
    element('Refresh').addEventListener('click', refresh);
    document.addEventListener('visibilitychange', () => { if (!document.hidden) return read(); });
    render(); return read();
  }
  window.FdmLookahead = { read, refresh };
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', initialize);
  else initialize();
}());
