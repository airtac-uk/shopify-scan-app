(function () {
  const METRICS = [
    { key: 'personalToday', group: 'builds', label: 'Your builds', detail: 'adapters / wholesale', legacy: 'personalLegacyOrders' },
    { key: 'teamToday', group: 'builds', label: 'Team builds', detail: 'adapters / wholesale', legacy: 'teamLegacyOrders' },
    { key: 'awaitingQc', group: 'orders', label: 'Awaiting QC', detail: 'orders waiting' },
    { key: 'waitingQcToday', group: 'orders', label: 'Waiting QC today', detail: 'distinct orders marked waiting QC today, including orders that have since moved on' },
    { key: 'qcdToday', group: 'orders', label: 'QC’d today', detail: 'orders checked' },
    { key: 'awaitingShipping', group: 'orders', label: 'Packaged', detail: 'awaiting shipping' },
    { key: 'shippedToday', group: 'orders', label: 'Shipped today', detail: 'orders shipped' },
  ];

  function init() {
    const shell = document.querySelector('.employee-shell');
    if (!shell || document.querySelector('.order-summary')) return;

    const bar = document.createElement('section');
    bar.className = 'order-summary';
    bar.setAttribute('aria-label', 'Today’s order summary, UK time');
    bar.tabIndex = 0;
    bar.title = 'Daily totals use UK time. Waiting QC today counts orders marked waiting QC today, even after they move on. Awaiting QC and packaged figures show current queues. Scroll sideways to see all stats on smaller screens.';
    bar.dataset.state = 'loading';

    const caption = document.createElement('div');
    caption.className = 'order-summary__caption';
    const heading = document.createElement('strong');
    heading.textContent = 'Today';
    const status = document.createElement('span');
    status.className = 'order-summary__status';
    status.setAttribute('role', 'status');
    status.textContent = 'Loading…';
    caption.append(heading, status);

    const metrics = document.createElement('dl');
    metrics.className = 'order-summary__metrics';
    const values = new Map();
    METRICS.forEach((metric) => {
      const cell = document.createElement('div');
      cell.className = 'order-summary__metric';
      cell.title = `${metric.label}: ${metric.detail}`;
      const label = document.createElement('dt');
      label.textContent = metric.label;
      const value = document.createElement('dd');
      value.textContent = '—';
      value.dataset.metric = metric.key;
      cell.append(label, value);
      metrics.appendChild(cell);
      values.set(metric.key, value);
    });
    bar.append(caption, metrics);
    shell.prepend(bar);

    let inFlight = false;
    let refreshQueued = false;
    let hasData = false;
    let active = false;
    const numberFormat = new Intl.NumberFormat('en-GB');

    async function refresh({ afterAction = false } = {}) {
      if (!active || document.hidden) return;
      if (inFlight) {
        refreshQueued = refreshQueued || afterAction;
        return;
      }
      inFlight = true;
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 20000);
      try {
        const response = await fetch('/api/pick-list/summary', {
          credentials: 'same-origin', cache: 'no-store', signal: controller.signal,
        });
        const data = await response.json();
        if (!response.ok || !data.success) throw new Error('Summary unavailable');

        METRICS.forEach((metric) => {
          const value = values.get(metric.key);
          const count = Number(data[metric.group]?.[metric.key]);
          if (!Number.isFinite(count) || count < 0) throw new Error('Incomplete summary');
          const minimum = metric.legacy && Number(data.builds?.[metric.legacy]) > 0;
          value.textContent = `${minimum ? '≥' : ''}${numberFormat.format(count)}`;
          value.title = minimum
            ? 'At least this many units. Older build history recorded only the first build on each order.'
            : '';
        });
        bar.dataset.state = 'ready';
        bar.setAttribute('aria-label', `Order summary for ${data.day.date}, UK time`);
        status.textContent = 'UK time · live';
        status.title = `Updated ${new Date(data.generatedAt).toLocaleTimeString('en-GB', { timeZone: 'Europe/London' })}`;
        hasData = true;
      } catch (error) {
        bar.dataset.state = hasData ? 'stale' : 'error';
        status.textContent = hasData ? 'Update delayed' : 'Unavailable';
        status.title = 'Retrying automatically. Figures may be out of date.';
      } finally {
        clearTimeout(timeout);
        inFlight = false;
        if (refreshQueued) {
          refreshQueued = false;
          refresh();
        }
      }
    }

    document.addEventListener('order-summary:refresh', () => refresh({ afterAction: true }));
    document.addEventListener('visibilitychange', () => {
      if (!document.hidden) refresh();
    });
    window.addEventListener('focus', () => refresh());
    const auth = window.authGuard?.getAuthStatus
      ? window.authGuard.getAuthStatus()
      : fetch('/api/auth/status', { credentials: 'same-origin', cache: 'no-store' }).then((response) => response.json());
    auth.then((session) => {
      if (!session?.authenticated) {
        status.textContent = 'Sign in to view';
        return;
      }
      active = true;
      refresh();
      setInterval(refresh, 30000);
    }).catch(() => {
      status.textContent = 'Unavailable';
      bar.dataset.state = 'error';
    });
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init, { once: true });
  } else {
    init();
  }
}());
