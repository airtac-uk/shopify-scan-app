'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createFuseTracking } = require('../fuseTracking');
const { createFuseDashboardClient } = require('../fuseDashboard');

const shop = 'primary.myshopify.com';
const second = 'other.myshopify.com';
const minute = 60000;
const fleet = { printers: Array.from('ABCD', serial => ({ serial })), runs: [{ guid: 'running' }] };

function setup({ env = {}, client = { configured: true, fetchFleet: async () => fleet } } = {}) {
  let time = Date.parse('2026-12-24T10:00:00Z');
  const sessions = [{ shop, accessToken: 'active' }];
  const saved = new Map();
  const store = {
    list: () => sessions,
    getFuseShops: () => [...saved.keys()],
    saveFuseFleet(snapshot) {
      saved.set(snapshot.shop, snapshot);
      return { active: 1, matched: 0 };
    },
    getFuseQueue({ shop }) {
      const { printers = [], syncedAt = null } = saved.get(shop) || {};
      return { fleet: { printers, syncedAt }, items: { 1: { builds: [] } } };
    },
  };
  const logs = [];
  const tracking = createFuseTracking({ store, env, now: () => time, client, log: message => logs.push(message) });
  return { ...tracking, client, sessions, saved, logs, advance(ms) { time += ms; },
    state: (target = shop) => tracking.getQueue({ shop: target }).fleet };
}

test('starts one unrefed minute timer, shares a pending poll, and flags stale or missing printers', async t => {
  const unref = t.mock.fn();
  const interval = t.mock.method(globalThis, 'setInterval', () => ({ unref }));
  const tracker = setup();
  const fetchFleet = t.mock.method(tracker.client, 'fetchFleet');
  tracker.start();
  tracker.start();
  assert.equal(interval.mock.callCount(), 1);
  assert.equal(unref.mock.callCount(), 1);
  const [tick, delay] = interval.mock.calls[0].arguments;
  assert.equal(delay, minute);
  assert.equal(tracker.state().status, 'syncing');
  await tracker.refresh();
  assert.equal(fetchFleet.mock.callCount(), 1);
  assert.match(tracker.logs[0], /4 printers found, 1 current runs, 0 matched/);
  assert.deepEqual(tracker.saved.get(shop), { shop, ...fleet, syncedAt: '2026-12-24T10:00:00.000Z' });
  assert.equal(tracker.state().status, 'live');
  assert.equal(tracker.state().message, '');
  assert.deepEqual(tracker.getQueue({ shop }).items, { 1: { builds: [] } });
  tracker.advance(3 * minute + 1);
  assert.equal(tracker.state().status, 'stale');
  fetchFleet.mock.mockImplementation(async () => ({
    printers: [...fleet.printers.slice(0, 3), { serial: 'D', missing: true }], runs: [],
  }));
  await tick();
  assert.equal(tracker.state().status, 'live');
  assert.match(tracker.state().message, /3 of 4/);
});

test('without Dashboard credentials there is no timer, polling, or live status for cached data', async t => {
  const interval = t.mock.method(globalThis, 'setInterval', () => ({ unref() {} }));
  const client = { configured: false, fetchFleet: t.mock.fn() };
  const tracker = setup({ client });
  tracker.start();
  await tracker.refresh();
  assert.equal(interval.mock.callCount(), 0);
  assert.equal(client.fetchFleet.mock.callCount(), 0);
  assert.equal(tracker.state().status, 'unconfigured');
  tracker.saved.set(shop, { ...fleet, syncedAt: '2026-12-24T10:00:00Z' });
  assert.equal(tracker.state().status, 'stale');
});

test('multiple connected shops require explicit selection and never receive one another’s fleet', async t => {
  for (const selected of ['', 'unknown.myshopify.com', ' OTHER.MYSHOPIFY.COM ']) {
    const tracker = setup({ env: { FORMLABS_SHOP: selected } });
    tracker.sessions.push({ shop: second, accessToken: 'active' });
    const poll = t.mock.method(tracker.client, 'fetchFleet');
    await tracker.refresh();
    const expected = selected.trim().toLowerCase() === second;
    assert.equal(poll.mock.callCount(), expected ? 1 : 0);
    assert.deepEqual([...tracker.saved.keys()], expected ? [second] : []);
    assert.equal(tracker.state(second).status, expected ? 'live' : 'unconfigured');
    assert.match(tracker.state().message, /FORMLABS_SHOP/);
    assert.deepEqual(tracker.state().printers, []);
  }
});

test('checks shop ownership again after fetching and never transfers a saved fleet on disconnect', async () => {
  const tracker = setup();
  tracker.sessions.push({ shop: second, accessToken: null });
  const pending = tracker.refresh();
  tracker.sessions[1].accessToken = 'active';
  await pending;
  assert.equal(tracker.saved.size, 0);
  tracker.sessions[1].accessToken = null;
  await tracker.refresh();
  assert.equal(tracker.state().status, 'live');
  tracker.sessions[0].accessToken = null;
  tracker.sessions[1].accessToken = 'active';
  await tracker.refresh();
  assert.deepEqual([...tracker.saved.keys()], [shop]);
  assert.equal(tracker.state().status, 'stale');
  assert.equal(tracker.state(second).status, 'unconfigured');
});

test('passes only sanitized Dashboard errors to the queue and honors the full retry delay', async t => {
  const fetchImpl = t.mock.fn(async () => ({ ok: false, status: 429, headers: { get: () => '120' } }));
  const client = createFuseDashboardClient({ fetchImpl, now: () => 0,
    env: { FORMLABS_CLIENT_ID: 'id', FORMLABS_CLIENT_SECRET: 'secret' } });
  const tracker = setup({ client });
  const poll = t.mock.method(client, 'fetchFleet');
  await tracker.refresh();
  assert.equal(tracker.state().status, 'error');
  assert.match(tracker.state().message, /rate limiting/);
  tracker.advance(2 * minute - 1);
  await tracker.refresh();
  assert.equal(poll.mock.callCount(), 1);
  tracker.advance(1);
  poll.mock.mockImplementation(async () => fleet);
  await tracker.refresh();
  assert.equal(tracker.state().status, 'live');
  assert.equal(tracker.state().message, '');
});

test('unknown failures preserve cached results, hide private details and retry after a minute', async t => {
  const tracker = setup();
  await tracker.refresh();
  const cached = tracker.saved.get(shop);
  const poll = t.mock.method(tracker.client, 'fetchFleet', async () => { throw new Error('private'); });
  await tracker.refresh();
  assert.equal(tracker.state().status, 'stale');
  assert.doesNotMatch(tracker.state().message, /private/);
  assert.doesNotMatch(tracker.logs.join(' '), /private/);
  assert.equal(tracker.saved.get(shop), cached);
  tracker.advance(minute - 1);
  await tracker.refresh();
  assert.equal(poll.mock.callCount(), 1);
  tracker.advance(1);
  await tracker.refresh();
  assert.equal(poll.mock.callCount(), 2);
});
