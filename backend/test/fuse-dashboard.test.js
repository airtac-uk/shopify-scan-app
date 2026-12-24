'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createFuseDashboardClient } = require('../fuseDashboard');

const env = { FORMLABS_CLIENT_ID: 'client id', FORMLABS_CLIENT_SECRET: 'test&secret=+' };
const host = 'https://api.formlabs.com/developer/v1/';
const instant = Date.parse('2026-12-24T10:00:00Z');
const token = { access_token: 'test-token', expires_in: 100 };
const device = { serial: 'Smith', machine_type_id: 'FS30-1-0' };
const empty = { results: [] };
const failure = (status, after) => ({ ok: false, status, headers: { get: () => after } });

function fixture(queue, options = {}) {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, ...init });
    const response = queue.shift();
    if (response instanceof Error) throw response;
    if (response?.ok === false) return response;
    return { ok: true, json: async () => response };
  };
  return { calls, ...createFuseDashboardClient({ env, fetchImpl, now: () => instant, ...options }) };
}

test('finds four physical Fuses and polls each once, merging live layers with per-copy print history', async () => {
  const current = { guid: 'run', status: 'printing', currently_printing_layer: 0 };
  const part = { guid: 'one', name: 'custom.stl', display_name: 'custom', start_layer: 0, end_layer: 9, raw_mesh_hash: 'hash' };
  const history = { results: [
    { guid: 'run', name: 'Build 42', printer: 'Alpha', layer_count: 50, print_started_at: '2026-12-24T09:45:00Z',
      parts: [part, { ...part, guid: 'two', start_layer: -1 }] },
    { guid: 'wrong', printer: 'Bravo' }, { status: 'FINISHED' },
  ] };
  const devices = [
    { ...device, serial: 'Alpha', alias: 'Back', printer_status: {
      status: 'busy', last_pinged_at: '2026-12-24T09:59:00Z', current_print_run: current } },
    { serial: 'Bravo', machine_type_id: 'PILK-1-0', printer_status: { last_pinged_at: '2026-12-24T09:00:00Z' } },
    { serial: 'Charlie', machine_type_id: 'FUSX-1-0', printer_status: { status: 'OFFLINE', last_pinged_at: new Date(instant).toISOString() } },
    { serial: 'Fuse1-Delta' },
    { serial: 'Fake', alias: 'Fuse 1+' }, { serial: 'Fuse1-Alien', machine_type_id: 'FORM3' },
    { ...device, is_virtual: true }, { ...device, serial: 'DummyPrinter' }, { ...device, serial: '../wrong' },
  ];
  const client = fixture([token, devices, history, empty, empty, empty]);
  const { printers, runs } = await client.fetchFleet();
  assert.equal(client.configured, true);
  assert.deepEqual(printers.map(p => p.serial), ['Alpha', 'Bravo', 'Charlie', 'Fuse1-Delta']);
  assert.deepEqual(printers.map(p => p.online), [true, false, false, null]);
  assert.equal(printers[0].name, 'Back');
  assert.equal(printers[0].activeRunGuid, 'run');
  assert.deepEqual(runs, [{ guid: 'run', name: 'Build 42', printer: 'Alpha', status: 'PRINTING',
    startedAt: '2026-12-24T09:45:00.000Z', createdAt: null, finishedAt: null, layer: 0, layerCount: 50,
    parts: ['one', 'two'].map(guid => ({ guid, name: 'custom.stl', displayName: 'custom', rawMeshHash: 'hash',
      startLayer: guid === 'one' ? 0 : null, endLayer: 9 })),
  }]);
  const [auth, ...reads] = client.calls;
  assert.equal(auth.url, host + 'o/token/');
  assert.equal(auth.method, 'POST');
  assert.deepEqual(Object.fromEntries(new URLSearchParams(auth.body)), {
    grant_type: 'client_credentials', client_id: env.FORMLABS_CLIENT_ID, client_secret: env.FORMLABS_CLIENT_SECRET,
  });
  assert.deepEqual(reads.map(c => c.url), [host + 'printers/',
    ...printers.map(p => host + 'printers/' + p.serial + '/prints/?per_page=5')]);
  for (const call of reads) {
    assert.equal(call.method, 'GET');
    assert.equal(call.headers.Authorization, 'Bearer test-token');
    assert.equal(call.redirect, 'error');
    assert.equal(call.timeout, 25000);
  }
});

test('a slow printer history still leaves all live statuses and other printers available', async () => {
  const current = { guid: 'running', status: 'PRINTING', currently_printing_layer: 12 };
  const slow = { ...device, printer_status: { current_print_run: current } };
  const timeout = Object.assign(new Error('timeout'), { type: 'request-timeout' });
  const data = await fixture([token, [slow, { ...device, serial: 'West' }], timeout,
    { results: [{ guid: 'done', status: 'FINISHED' }] }]).fetchFleet();
  assert.equal(data.printers[0].historyUnavailable, true);
  assert.equal(data.printers[1].historyUnavailable, false);
  assert.deepEqual(data.runs.map(r => r.guid), ['running', 'done']);
  assert.equal(data.runs[0].layer, 12);
});

test('catch-up reads dated terminal runs before refreshing live devices and prefers detailed, recent history', async () => {
  const stamp = '2026-12-23T10:00:00Z';
  const old = { guid: 'old', status: 'finished', print_started_at: stamp };
  const overlap = { ...old, guid: 'overlap' };
  const west = { ...device, serial: 'West' };
  const active = { guid: 'live', status: 'PRINTING', currently_printing_layer: 42 };
  const refreshed = [
    { ...west, previous_print_run: overlap },
    { ...device, previous_print_run: old, printer_status: { current_print_run: active } },
  ];
  const client = fixture([token, [device, west],
    { results: [
      { ...old, parts: [{ name: 'old part' }] },
      { guid: 'stopped', status: 'ABORTED', print_finished_at: stamp },
      { guid: 'failed', status: 'ERROR', created_at: stamp },
      { ...old, guid: 'not-terminal', status: 'PRINTING' },
      { ...old, guid: 'undated', print_started_at: 'invalid' },
    ] },
    { results: [{ ...overlap, name: 'older name' }] },
    refreshed, { results: [{ ...active, parts: [{ name: 'live part' }] }] },
    { results: [{ ...overlap, name: 'fresh name', parts: [{ name: 'recent part' }] }] },
  ], { includePreviousPage: true });
  const { printers, runs } = await client.fetchFleet();
  assert.deepEqual(client.calls.slice(1).map(c => c.url.slice(host.length)), [
    'printers/', 'printers/Smith/prints/?per_page=5&page=2', 'printers/West/prints/?per_page=5&page=2',
    'printers/', 'printers/Smith/prints/?per_page=5', 'printers/West/prints/?per_page=5',
  ]);
  assert.ok(client.calls.every(c => c.timeout === 25000));
  assert.equal(printers[0].activeRunGuid, 'live');
  assert.deepEqual(runs.map(r => [r.guid, r.parts[0]?.name]), [
    ['old', 'old part'], ['stopped', undefined], ['failed', undefined], ['live', 'live part'], ['overlap', 'recent part'],
  ]);
  assert.equal(runs.at(-1).name, 'fresh name');
});

test('catch-up rejects incomplete or conflicting snapshots before they can be saved', async () => {
  const timeout = Object.assign(new Error('timeout'), { type: 'request-timeout' });
  const west = { ...device, serial: 'West' };
  const history = { results: [{ guid: 'same', status: 'FINISHED', print_started_at: '2026-12-23T10:00:00Z' }] };
  for (const [responses, message] of [
    [[[device], timeout], /timed out/],
    [[[device], history, [device], timeout], /timed out/],
    [[[device], { results: null }], /invalid print history/],
    [[[device], history, [west]], /printer list changed/],
    [[[device, west], history, empty, [device, west], empty, history], /multiple printers/],
  ]) {
    await assert.rejects(fixture([token, ...responses], { includePreviousPage: true }).fetchFleet(), message);
  }
});

test('keeps live and previous runs even when history lags, retaining unidentified part slots', async () => {
  const current = { guid: 'live', status: 'PREHEAT' };
  const previous = { guid: 'older', status: 'FINISHED', parts: [null] };
  const printer = { ...device, printer_status: { current_print_run: current }, previous_print_run: previous };
  const { printers, runs } = await fixture([token, [printer], empty]).fetchFleet();
  assert.equal(printers[0].activeRunGuid, 'live');
  assert.deepEqual(runs.map(r => [r.guid, r.parts.length]), [['older', 1], ['live', 0]]);
  assert.equal(runs[0].parts[0].endLayer, null);
});

test('preserves pinned order, flags missing devices and never revives completed or stopped jobs', async () => {
  const active = { guid: 'active', status: 'PRINTING' };
  const devices = [
    { ...device, printer_status: { current_print_run: active } },
    { ...device, serial: 'Oak', printer_status: { current_print_run: { guid: 'stop', status: 'ABORTED' } } },
    { ...device, serial: 'Spare' },
  ];
  const history = { results: [{ ...active, status: 'FINISHED', print_finished_at: '2026-12-24T09:59:00Z' }] };
  const client = fixture([token, devices, empty, history], { env: { ...env, FORMLABS_FUSE_SERIALS: 'Oak, Lost, smith' } });
  const { printers, runs } = await client.fetchFleet();
  assert.deepEqual(printers.map(p => [p.serial, p.missing, p.activeRunGuid]),
    [['Oak', false, null], ['Lost', true, null], ['Smith', false, null]]);
  assert.deepEqual(runs.map(r => r.status), ['ABORTED', 'FINISHED']);
  assert.equal(runs[1].finishedAt, '2026-12-24T09:59:00.000Z');
  assert.equal(client.calls.length, 4);
});

test('rejects missing credentials, invalid configuration and empty or ambiguous discovery', async () => {
  const offline = fixture([], { env: {} });
  assert.equal(offline.configured, false);
  await assert.rejects(offline.fetchFleet(), /Connect Formlabs/);
  assert.equal(offline.calls.length, 0);
  await assert.rejects(fixture([], { env: { ...env, FORMLABS_FUSE_SERIALS: 'a,A' } }).fetchFleet(), /distinct/);
  await assert.rejects(fixture([token, [{ ...device, is_simulated: true }]]).fetchFleet(), /No physical/);
  const tooMany = Array.from('ABCDE', serial => ({ ...device, serial }));
  await assert.rejects(fixture([token, tooMany]).fetchFleet(), /FORMLABS_FUSE_SERIALS/);
});

test('shares concurrent syncs, reuses credentials, refreshes on expiry and retries a 401 only once', async () => {
  let time = instant;
  const fleet = [[device], empty];
  const client = fixture([token, ...fleet, ...fleet, token, ...fleet, failure(401), token, failure(401)], { now: () => time });
  await Promise.all([client.fetchFleet(), client.fetchFleet()]);
  await client.fetchFleet();
  time += 100000;
  await client.fetchFleet();
  await assert.rejects(client.fetchFleet(), { status: 401 });
  assert.equal(client.calls.filter(c => c.method === 'POST').length, 3);
});

test('blocks requests during Retry-After and redacts transport and service errors', async () => {
  for (const after of ['10', new Date(instant + 10000).toUTCString()]) {
    let time = instant;
    const client = fixture([token, failure(429, after), [device], empty], { now: () => time });
    await assert.rejects(client.fetchFleet(), { status: 429, retryAfterMs: 10000 });
    time += 9000;
    await assert.rejects(client.fetchFleet(), { status: 429, retryAfterMs: 1000 });
    assert.equal(client.calls.length, 2);
    time += 1000;
    await client.fetchFleet();
  }
  const secret = env.FORMLABS_CLIENT_SECRET;
  for (const bad of [new Error(secret), { ...failure(403), detail: secret }, { detail: secret }]) {
    await assert.rejects(fixture([token, [device], bad]).fetchFleet(), err =>
      err.message.includes('Formlabs') && !err.message.includes(secret));
  }
});
