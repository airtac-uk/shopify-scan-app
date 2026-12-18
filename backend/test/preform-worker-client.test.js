const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { Readable } = require('node:stream');
const test = require('node:test');
const { Response } = require('node-fetch');
const { createPreformWorkerClient, validateArtifactHandle } = require('../preformWorkerClient');

const id = '29377273-5278-452e-8cf1-570016fe83fb';
const shop = 'fixture.myshopify.com';
const token = 'fixture-worker-token-that-is-at-least-32-characters';
const env = { PREFORM_WORKER_URL: 'http://worker.fixture:10000', PREFORM_WORKER_TOKEN: token };
const handle = (file = 'build-ready.form', tenantShop = shop) => `preform-worker://${crypto.createHash('sha256').update(tenantShop).digest('hex')}/sls-build-fixture/${file}`;
const json = (data, status = 200) => new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json' } });
const job = (status, extra = {}) => json({ success: true, job: { id, shop, operation: 'prepare', status, ...extra } });
const input = { shop, operation: 'prepare', payload: { items: [{ id: 1, sku: 'A', quantity: 2 }], settings: {} } };

function fixture(responses, options = {}) {
  const requests = [], sleeps = [];
  let instant = 0;
  const client = createPreformWorkerClient({ env, createJobId: () => id,
    now: () => instant,
    sleep: async milliseconds => { sleeps.push(milliseconds); instant += milliseconds; },
    fetchImpl: async (url, request) => {
      requests.push({ url, ...request });
      const response = responses.shift();
      if (response instanceof Error) throw response;
      assert.ok(response, 'Unexpected worker request');
      return typeof response === 'function' ? response(url, request) : response;
    }, ...options,
  });
  return { client, requests, sleeps };
}

test('worker client performs no network access until explicitly called and validates configuration safely', async () => {
  let calls = 0;
  for (const invalid of [
    {}, { ...env, PREFORM_WORKER_TOKEN: 'short' },
    { ...env, PREFORM_WORKER_URL: 'file:///private/secret' },
    { ...env, PREFORM_WORKER_URL: 'https://user:private-password@worker.fixture' },
    { ...env, PREFORM_WORKER_URL: 'https://worker.fixture/?key=private-key' },
  ]) {
    const client = createPreformWorkerClient({ env: invalid, fetchImpl: () => { calls++; } });
    assert.equal(calls, 0);
    await assert.rejects(client.runJob(input), error => {
      assert.equal(error.code, 'PREFORM_WORKER_CONFIG');
      assert.doesNotMatch(error.message, /private-password|private-key/);
      return true;
    });
  }
  assert.equal(calls, 0);
});

test('queued jobs are polled with Bearer authentication and return only the operation result', async () => {
  const result = { manifest: { preformFormFilePath: handle() } };
  const f = fixture([job('queued'), job('running'), job('succeeded', { result })]);
  assert.deepEqual(await f.client.runJob(input), result);
  assert.equal(f.requests.length, 3);
  assert.deepEqual(JSON.parse(f.requests[0].body), { id, ...input });
  assert.match(f.requests[1].url, new RegExp(`/v1/jobs/${id}\\?shop=fixture.myshopify.com$`));
  for (const request of f.requests) {
    assert.equal(request.headers.Authorization, `Bearer ${token}`);
    assert.equal(request.redirect, 'error');
    assert.ok(request.timeout > 0 && request.timeout <= 30000);
  }
});

test('an older or unsupported worker cannot receive jobs with excluded child parts', async () => {
  const variants = [json({ success: false, error: 'Worker endpoint not found.' }, 404),
    new Response('Not found', { status: 404, headers: { 'Content-Type': 'text/html' } }),
    json({ success: true, capabilities: { componentSelection: false } }),
    json({ success: true, capabilities: {} })];
  for (const response of variants) {
    const f = fixture([response]);
    await assert.rejects(f.client.runJob({ ...input, payload: { items: [{ id: 1, sku: 'A', quantity: 2,
      childItems: [{ sku: 'SKIPPED', quantity: 4, preformBuildExcluded: true }] }] } }), error => {
      assert.equal(error.status, 409); assert.equal(error.code, 'PREFORM_COMPONENT_WORKER_UPDATE_REQUIRED');
      assert.equal(error.mayStillBeRunning, false); assert.match(error.message, /Update the PreForm worker/);
      return true;
    });
    assert.equal(f.requests.length, 1); assert.equal(f.requests[0].method, 'GET');
    assert.equal(new URL(f.requests[0].url).pathname, '/v1/capabilities');
    assert.equal(f.requests[0].headers.Authorization, `Bearer ${token}`);
  }
});

test('supported workers accept exclusions from new items, queue top-ups and saved project sources before any POST', async () => {
  const excluded = { id: 1, sku: 'A', quantity: 2, childItems: [{ sku: 'SKIPPED', quantity: 4, preformBuildExcluded: true }] };
  for (const payload of [{ items: [excluded] }, { queueItems: [excluded] }, { project: { manifest: { sourceQueueItems: [excluded] } } }]) {
    const f = fixture([json({ success: true, capabilities: { componentSelection: 1 } }), job('succeeded', { result: { ready: true } })]);
    assert.deepEqual(await f.client.runJob({ ...input, payload }), { ready: true });
    assert.deepEqual(f.requests.map(request => request.method), ['GET', 'POST']);
    assert.equal(new URL(f.requests[0].url).pathname, '/v1/capabilities');
    assert.deepEqual(JSON.parse(f.requests[1].body).payload, payload);
  }
});

test('version-one workers cannot receive positive partial component quantities in any build operation', async () => {
  const partial = { id: 1, sku: 'A', quantity: 2,
    childItems: [{ sku: 'B', quantity: 4, preformBuildExcluded: false, preformBuildQuantity: 1 }] };
  for (const payload of [{ items: [partial] }, { queueItems: [partial] },
    { project: { manifest: { sourceQueueItems: [partial] } } }]) {
    const f = fixture([json({ success: true, capabilities: { componentSelection: 1 } })]);
    await assert.rejects(f.client.runJob({ ...input, payload }), error => {
      assert.equal(error.status, 409);
      assert.equal(error.code, 'PREFORM_COMPONENT_WORKER_UPDATE_REQUIRED');
      assert.equal(error.mayStillBeRunning, false);
      return true;
    });
    assert.deepEqual(f.requests.map(request => request.method), ['GET']);
    assert.equal(new URL(f.requests[0].url).pathname, '/v1/capabilities');
  }
});

test('version-two workers receive exact partial component quantities with full source quantities retained', async () => {
  const partial = { id: 1, sku: 'A', quantity: 2,
    childItems: [{ sku: 'B', quantity: 4, preformBuildExcluded: false, preformBuildQuantity: 1 }] };
  for (const payload of [{ items: [partial] }, { queueItems: [partial] },
    { project: { manifest: { sourceQueueItems: [partial] } } }]) {
    const f = fixture([json({ success: true, capabilities: { componentSelection: 2 } }),
      job('succeeded', { result: { ready: true } })]);
    assert.deepEqual(await f.client.runJob({ ...input, payload }), { ready: true });
    assert.deepEqual(f.requests.map(request => request.method), ['GET', 'POST']);
    assert.deepEqual(JSON.parse(f.requests[1].body).payload, payload);
  }
});

test('ordinary jobs and explicitly included children require no capability request', async () => {
  const payload = { items: [{ id: 1, sku: 'A', childItems: [{ sku: 'B', preformBuildExcluded: false }] }] };
  const f = fixture([job('succeeded', { result: { ready: true } })]);
  assert.deepEqual(await f.client.runJob({ ...input, payload }), { ready: true });
  assert.equal(f.requests.length, 1); assert.equal(f.requests[0].method, 'POST');
});

test('workers without authenticated custom-file isolation support never receive uploaded model jobs', async () => {
  const custom = { id: 1, sourceType: 'custom', sku: 'SAME-AS-CATALOGUE', quantity: 2,
    customFileName: 'SAME-AS-CATALOGUE.3mf', customFileUrl: 'https://drive.google.com/file/d/custom-file/view',
    childItems: [{ sku: 'CATALOGUE-CHILD', quantity: 99 }] };
  const responses = [() => json({ success: false, error: 'Not found' }, 404),
    () => new Response('Not found', { status: 404, headers: { 'Content-Type': 'text/html' } }),
    ...[undefined, false, 0, '1', 1.5].map(customFileIsolation => () => json({ success: true,
      capabilities: { componentSelection: 2, ...(customFileIsolation === undefined ? {} : { customFileIsolation }) } }))];
  for (const response of responses) {
    const f = fixture([response()]);
    await assert.rejects(f.client.runJob({ ...input, payload: { items: [custom] } }), error => {
      assert.equal(error.status, 409); assert.equal(error.code, 'PREFORM_CUSTOM_FILE_WORKER_UPDATE_REQUIRED');
      assert.equal(error.mayStillBeRunning, false); assert.match(error.message, /upload.*separate.*catalogue/i);
      assert.doesNotMatch(error.message, new RegExp(token)); return true;
    });
    assert.deepEqual(f.requests.map(request => request.method), ['GET']);
    assert.equal(new URL(f.requests[0].url).pathname, '/v1/capabilities');
    assert.equal(f.requests[0].headers.Authorization, `Bearer ${token}`);
  }
});

test('custom-file guard covers preparation, incoming work, overstock, saved manifests and preview payloads', async () => {
  const custom = { sourceType: 'custom', sku: 'A', quantity: 2, childItems: [{ sku: 'IGNORED', quantity: 99 }] };
  const operations = [
    ['prepare', { items: [custom] }],
    ['update', { operation: 'fill_queue', queueItems: [custom] }],
    ['update', { operation: 'overstock', parts: [custom] }],
    ['update', { operation: 'repack', project: { manifest: { sourceQueueItems: [custom] } } }],
    ['update', { operation: 'rebuild', project: { manifest: { preformBuilds: [{ parts: [custom] }] } } }],
    ['preview', { project: { manifest: { preformBuilds: [{ parts: [custom] }] } } }],
    ['update', { operation: 'overstock', parts: [{ customFileName: 'uploaded.stl', quantity: 1 }] }],
  ];
  for (const [operation, payload] of operations) {
    const denied = fixture([json({ success: true, capabilities: { componentSelection: 2 } })]);
    await assert.rejects(denied.client.runJob({ ...input, operation, payload }),
      error => error.code === 'PREFORM_CUSTOM_FILE_WORKER_UPDATE_REQUIRED' && error.mayStillBeRunning === false);
    assert.deepEqual(denied.requests.map(request => request.method), ['GET']);
    const supported = fixture([json({ success: true, capabilities: { customFileIsolation: 1, componentSelection: 2 } }),
      job('succeeded', { operation, result: { ready: true } })]);
    assert.deepEqual(await supported.client.runJob({ ...input, operation, payload }), { ready: true });
    assert.deepEqual(supported.requests.map(request => request.method), ['GET', 'POST']);
    assert.deepEqual(JSON.parse(supported.requests[1].body).payload, payload, 'capability checks retain the exact source snapshot');
  }
});

test('custom-file isolation and partial-component support are checked together before one unchanged submission', async () => {
  const payload = { items: [{ sourceType: 'custom', customFileUrl: 'https://drive.google.com/file/d/custom-file/view', quantity: 2,
    childItems: [{ sku: 'RAW-METADATA', quantity: 4, preformBuildQuantity: 1 }] }] };
  const oldComponents = fixture([json({ success: true, capabilities: { customFileIsolation: 1, componentSelection: 1 } })]);
  await assert.rejects(oldComponents.client.runJob({ ...input, payload }),
    error => error.code === 'PREFORM_COMPONENT_WORKER_UPDATE_REQUIRED' && error.mayStillBeRunning === false);
  assert.deepEqual(oldComponents.requests.map(request => request.method), ['GET']);
  const snapshot = JSON.parse(JSON.stringify(payload));
  const supported = fixture([() => {
    payload.items[0].childItems[0].quantity = 100;
    return json({ success: true, capabilities: { customFileIsolation: 1, componentSelection: 2 } });
  }, job('succeeded', { result: { ready: true } })]);
  await supported.client.runJob({ ...input, payload });
  assert.deepEqual(JSON.parse(supported.requests[1].body).payload, snapshot);
  assert.deepEqual(supported.requests.map(request => request.method), ['GET', 'POST']);
});

test('custom capability failures are unsubmitted while accepted UUIDs reconnect without another capability check or job', async () => {
  const value = { ...input, jobId: id, resumeExisting: true, payload: { items: [{ sourceType: 'custom', quantity: 2 }] } };
  const existing = fixture([job('succeeded', { result: { original: true } })]);
  assert.deepEqual(await existing.client.runJob(value), { original: true });
  assert.equal(existing.requests.length, 1); assert.match(existing.requests[0].url, /\/v1\/jobs\//);
  const absent = fixture([json({ success: false, error: 'Not found' }, 404),
    json({ success: false, error: 'Not found' }, 404)]);
  await assert.rejects(absent.client.runJob(value), error => error.code === 'PREFORM_CUSTOM_FILE_WORKER_UPDATE_REQUIRED'
    && error.mayStillBeRunning === false);
  assert.deepEqual(absent.requests.map(request => request.method), ['GET', 'GET']);
  const offline = fixture([new Error('offline')], { maxRequestAttempts: 1 });
  await assert.rejects(offline.client.runJob({ ...value, resumeExisting: false }), error => error.code === 'PREFORM_WORKER_UNAVAILABLE'
    && error.mayStillBeRunning === false);
  assert.ok(offline.requests.every(request => request.method === 'GET'));
  const lost = fixture([json({ success: true, capabilities: { customFileIsolation: 1 } }), new Error('lost POST response')], { maxRequestAttempts: 1 });
  await assert.rejects(lost.client.runJob({ ...value, resumeExisting: false }), error => error.code === 'PREFORM_WORKER_UNAVAILABLE'
    && error.mayStillBeRunning === true);
  assert.deepEqual(lost.requests.map(request => request.method), ['GET', 'POST']);
});

test('older workers cannot receive SHOW PICK model exclusions even when all other capabilities are current', async () => {
  for (const marker of [undefined, false, 0, '1', 1.5]) {
    const f = fixture([json({ success: true, capabilities: { componentSelection: 2, customFileIsolation: 1,
      ...(marker === undefined ? {} : { modelFileEligibility: marker }) } })]);
    await assert.rejects(f.client.runJob({ ...input, payload: { items: [{ sku: 'KIT', requiresModelFile: false,
      childItems: [{ sku: 'LIP', quantity: 2 }] }] } }), error => {
      assert.equal(error.status, 409); assert.equal(error.code, 'PREFORM_MODEL_FILE_WORKER_UPDATE_REQUIRED');
      assert.equal(error.mayStillBeRunning, false); assert.match(error.message, /SHOW PICK/);
      assert.doesNotMatch(error.message, new RegExp(token)); return true;
    });
    assert.deepEqual(f.requests.map(request => request.method), ['GET']);
    assert.equal(new URL(f.requests[0].url).pathname, '/v1/capabilities');
    assert.equal(f.requests[0].headers.Authorization, `Bearer ${token}`);
  }
  const absent = fixture([json({ success: false, error: 'Not found' }, 404)]);
  await assert.rejects(absent.client.runJob({ ...input, payload: { settings: { partFileRequirements: { KIT: false } } } }),
    error => error.code === 'PREFORM_MODEL_FILE_WORKER_UPDATE_REQUIRED' && error.mayStillBeRunning === false);
  assert.deepEqual(absent.requests.map(request => request.method), ['GET']);
});

test('model-file guard covers root, child, incoming, saved, direct overstock and recovery requirements', async () => {
  const excluded = { sku: 'KIT', requiresModelFile: false, quantity: 3, childItems: [{ sku: 'LIP', quantity: 6 }] };
  const operations = [
    ['prepare', { items: [excluded] }],
    ['prepare', { items: [{ sku: 'KIT', childItems: [{ sku: 'LABEL', quantity: 3, requiresModelFile: false }] }] }],
    ['update', { operation: 'fill_queue', queueItems: [excluded] }],
    ['update', { operation: 'repack', project: { manifest: { sourceQueueItems: [excluded] } } }],
    ['update', { operation: 'rebuild', project: { manifest: { preformBuilds: [{ parts: [excluded] }] } } }],
    ['update', { operation: 'overstock', parts: [{ sku: 'KIT', quantity: 2 }], settings: { partFileRequirements: { KIT: false, LIP: true } } }],
    ['update', { operation: 'rebuild', project: { manifest: { missingFiles: [{ sku: 'KIT' }] } },
      settings: { partFileRequirements: { KIT: false } } }],
    ['preview', { project: { manifest: { parts: [{ sku: 'OLD', hideOwnPickRow: true }] } } }],
  ];
  for (const [operation, payload] of operations) {
    const denied = fixture([json({ success: true, capabilities: {} })]);
    await assert.rejects(denied.client.runJob({ ...input, operation, payload }),
      error => error.code === 'PREFORM_MODEL_FILE_WORKER_UPDATE_REQUIRED' && error.mayStillBeRunning === false);
    assert.deepEqual(denied.requests.map(request => request.method), ['GET']);
    const supported = fixture([json({ success: true, capabilities: { modelFileEligibility: 1 } }),
      job('succeeded', { operation, result: { ready: true } })]);
    assert.deepEqual(await supported.client.runJob({ ...input, operation, payload }), { ready: true });
    assert.deepEqual(supported.requests.map(request => request.method), ['GET', 'POST']);
    assert.deepEqual(JSON.parse(supported.requests[1].body).payload, payload);
  }
});

test('model, custom and reduced component requirements are checked together against the submitted snapshot', async () => {
  const payload = { items: [{ sourceType: 'custom', customFileName: 'KIT.stl', requiresModelFile: true,
    childItems: [{ sku: 'RAW', quantity: 3, preformBuildQuantity: 1, requiresModelFile: false }] }] };
  const oldComponents = fixture([json({ success: true, capabilities: { customFileIsolation: 1, modelFileEligibility: 1, componentSelection: 1 } })]);
  await assert.rejects(oldComponents.client.runJob({ ...input, payload }),
    error => error.code === 'PREFORM_COMPONENT_WORKER_UPDATE_REQUIRED');
  assert.deepEqual(oldComponents.requests.map(request => request.method), ['GET']);
  const snapshot = JSON.parse(JSON.stringify(payload));
  const f = fixture([() => {
    payload.items[0].childItems[0].requiresModelFile = true;
    return json({ success: true, capabilities: { customFileIsolation: 1, modelFileEligibility: 1, componentSelection: 2 } });
  }, job('succeeded', { result: { ready: true } })]);
  assert.deepEqual(await f.client.runJob({ ...input, payload }), { ready: true });
  assert.deepEqual(f.requests.map(request => request.method), ['GET', 'POST']);
  assert.deepEqual(JSON.parse(f.requests[1].body).payload, snapshot);
});

test('model exclusions reconnect accepted UUIDs without resubmission but absent jobs still require support', async () => {
  const value = { ...input, jobId: id, resumeExisting: true,
    payload: { items: [{ sku: 'KIT', requiresModelFile: false }] } };
  const accepted = fixture([job('succeeded', { result: { original: true } })]);
  assert.deepEqual(await accepted.client.runJob(value), { original: true });
  assert.equal(accepted.requests.length, 1); assert.match(accepted.requests[0].url, /\/v1\/jobs\//);
  const missing = fixture([json({ success: false, error: 'Not found' }, 404), json({ success: true, capabilities: {} })]);
  await assert.rejects(missing.client.runJob(value), error => error.code === 'PREFORM_MODEL_FILE_WORKER_UPDATE_REQUIRED'
    && error.mayStillBeRunning === false);
  assert.deepEqual(missing.requests.map(request => request.method), ['GET', 'GET']);
  const included = fixture([job('succeeded', { result: { ready: true } })]);
  assert.deepEqual(await included.client.runJob({ ...input, payload: { items: [{ sku: 'KIT', requiresModelFile: true }],
    settings: { partFileRequirements: { KIT: true } } } }), { ready: true });
  assert.deepEqual(included.requests.map(request => request.method), ['POST']);
});

test('an explicit full component quantity needs no new worker capability', async () => {
  const payload = { items: [{ id: 1, sku: 'A', quantity: 2,
    childItems: [{ sku: 'B', quantity: 4, preformBuildExcluded: false, preformBuildQuantity: 4 }] }] };
  const f = fixture([job('succeeded', { result: { ready: true } })]);
  assert.deepEqual(await f.client.runJob({ ...input, payload }), { ready: true });
  assert.deepEqual(f.requests.map(request => request.method), ['POST']);
});

test('capability checks preserve the exact JSON payload and distinguish an unsubmitted job from a lost POST response', async () => {
  const value = { ...input, payload: { items: [{ id: 1, sku: 'A', childItems: [{ sku: 'B', preformBuildExcluded: true }] }] } };
  const snapshot = JSON.parse(JSON.stringify(value.payload));
  const supported = fixture([() => { value.payload.items[0].childItems[0].preformBuildExcluded = false;
    return json({ success: true, capabilities: { componentSelection: 1 } }); }, job('succeeded', { result: { ready: true } })]);
  await supported.client.runJob(value);
  assert.deepEqual(JSON.parse(supported.requests[1].body).payload, snapshot);
  const offline = fixture([new Error('offline')], { maxRequestAttempts: 1 });
  await assert.rejects(offline.client.runJob({ ...input, payload: snapshot }), error => error.code === 'PREFORM_WORKER_UNAVAILABLE'
    && error.mayStillBeRunning === false);
  assert.ok(offline.requests.every(request => request.method === 'GET'));
  const lost = fixture([json({ success: true, capabilities: { componentSelection: 1 } }), new Error('lost POST response')], { maxRequestAttempts: 1 });
  await assert.rejects(lost.client.runJob({ ...input, payload: snapshot }), error => error.code === 'PREFORM_WORKER_UNAVAILABLE'
    && error.mayStillBeRunning === true);
  assert.deepEqual(lost.requests.map(request => request.method), ['GET', 'POST']);
});

test('resuming an existing excluded-parts job uses status reads while a not-yet-submitted UUID still requires capability support', async () => {
  const value = { ...input, jobId: id, resumeExisting: true,
    payload: { items: [{ id: 1, sku: 'A', childItems: [{ sku: 'B', preformBuildExcluded: true }] }] } };
  const existing = fixture([job('succeeded', { result: { original: true } })]);
  assert.deepEqual(await existing.client.runJob(value), { original: true });
  assert.equal(existing.requests.length, 1); assert.match(existing.requests[0].url, /\/v1\/jobs\//);
  const absent = fixture([json({ success: false, error: 'Not found' }, 404),
    json({ success: false, error: 'Not found' }, 404)]);
  await assert.rejects(absent.client.runJob(value), error => error.code === 'PREFORM_COMPONENT_WORKER_UPDATE_REQUIRED'
    && error.mayStillBeRunning === false);
  assert.deepEqual(absent.requests.map(request => request.method), ['GET', 'GET']);
});

test('status polling forwards safe measured progress and remains compatible with older workers', async () => {
  const progress = [];
  const f = fixture([job('queued'), job('running', { progress: { stage: 'importing', completed: 2, total: 5,
    unit: 'models', label: token, privatePath: '/private/model.stl' } }), job('running'),
    job('succeeded', { result: { ready: true } })]);
  assert.deepEqual(await f.client.runJob({ ...input, onProgress: value => progress.push(value) }), { ready: true });
  assert.deepEqual(progress.map(value => value.stage), ['queued', 'importing', 'packing']);
  assert.equal(progress[1].completed, 2);
  assert.equal(progress[1].total, 5);
  assert.equal(progress[2].total, undefined);
  assert.doesNotMatch(JSON.stringify(progress), /privatePath|\/private\/|fixture-worker-token/);
  assert.equal(JSON.parse(f.requests[0].body).onProgress, undefined);
});

test('invalid operations and unserializable payloads fail before contacting the worker', async () => {
  const f = fixture([]);
  const circular = {}; circular.self = circular;
  for (const args of [{ ...input, operation: 'delete' }, { ...input, payload: [] }, { ...input, payload: circular }, { ...input, payload: { quantity: 1n } }]) {
    await assert.rejects(f.client.runJob(args), error => error.code === 'PREFORM_WORKER_JOB_INVALID');
  }
  assert.equal(f.requests.length, 0);
});

test('a lost POST response retries with exactly the same job ID and payload', async () => {
  const f = fixture([new Error('connection lost'), job('succeeded', { result: { buildId: 'one-build' } })]);
  assert.deepEqual(await f.client.runJob(input), { buildId: 'one-build' });
  assert.equal(f.requests.length, 2);
  assert.equal(f.requests[0].body, f.requests[1].body);
  assert.equal(f.sleeps.length, 1);
});

test('resumed IDs are canonical and retry payloads cannot change through caller mutation', async () => {
  const value = { ...input, payload: { items: [{ quantity: 2 }] }, jobId: id.toUpperCase() };
  const f = fixture([
    () => { value.payload.items[0].quantity = 999; throw new Error('response lost'); },
    job('succeeded', { result: { complete: true } }),
  ]);
  await f.client.runJob(value);
  assert.equal(JSON.parse(f.requests[0].body).id, id);
  assert.equal(f.requests[0].body, f.requests[1].body);
  assert.equal(JSON.parse(f.requests[1].body).payload.items[0].quantity, 2);
});

test('independent invocations create new job IDs while an explicit job ID resumes the original', async () => {
  let lastId;
  const ids = [];
  const client = createPreformWorkerClient({ env, fetchImpl: async (_url, request) => {
    lastId = JSON.parse(request.body).id; ids.push(lastId);
    return json({ success: true, job: { id: lastId, status: 'succeeded', result: { complete: true } } });
  } });
  await client.runJob(input);
  await client.runJob(input);
  await client.runJob({ ...input, jobId: ids[0] });
  assert.notEqual(ids[0], ids[1]);
  assert.equal(ids[0], ids[2]);
});

test('a pending prepare resumes its original result even when the current queue payload changed', async () => {
  const original = { manifest: { sourceQueueItems: [{ id: 1, sku: 'A', quantity: 2 }] } };
  const f = fixture([job('running'), job('succeeded', { result: original })]);
  const changed = { ...input, payload: { items: [{ id: 2, sku: 'NEW', quantity: 8 }], settings: {} },
    jobId: id, resumeExisting: true };
  assert.deepEqual(await f.client.runJob(changed), original);
  assert.equal(f.requests.length, 2);
  assert.ok(f.requests.every(request => request.method === 'GET' && request.body === undefined));
});

test('a journaled UUID not yet accepted by the worker is submitted once after a 404 status read', async () => {
  const f = fixture([json({ success: false, error: 'Not found' }, 404), job('succeeded', { result: { complete: true } })]);
  assert.deepEqual(await f.client.runJob({ ...input, jobId: id, resumeExisting: true }), { complete: true });
  assert.deepEqual(f.requests.map(request => request.method), ['GET', 'POST']);
  assert.deepEqual(JSON.parse(f.requests[1].body), { id, ...input });
});

test('a raced submission conflict resumes the already accepted UUID without another packing job', async () => {
  const f = fixture([json({ success: false, error: 'Not found' }, 404),
    json({ success: false, error: 'This UUID already belongs to the original payload' }, 409),
    job('succeeded', { result: { originalBuild: true } })]);
  assert.deepEqual(await f.client.runJob({ ...input, jobId: id, resumeExisting: true }), { originalBuild: true });
  assert.deepEqual(f.requests.map(request => request.method), ['GET', 'POST', 'GET']);
  assert.equal(f.requests[0].url, f.requests[2].url);
  assert.equal(JSON.parse(f.requests[1].body).id, id);
});

test('resuming requires authenticated matching shop and operation metadata and never bypasses access errors', async () => {
  for (const status of [401, 403]) {
    const f = fixture([json({ success: false, error: 'Access denied' }, status)]);
    await assert.rejects(f.client.runJob({ ...input, jobId: id, resumeExisting: true }), error => error.status === status);
    assert.equal(f.requests.length, 1);
    assert.equal(f.requests[0].method, 'GET');
  }
  for (const value of [
    { id, operation: 'prepare', status: 'succeeded', result: {} },
    { id, shop, status: 'succeeded', result: {} },
    { id, shop: 'other-shop', operation: 'prepare', status: 'succeeded', result: {} },
    { id, shop, operation: 'preview', status: 'succeeded', result: {} },
    { id, shop, operation: 'prepare', status: 'unknown', result: {} },
  ]) {
    const f = fixture([json({ success: true, job: value })]);
    await assert.rejects(f.client.runJob({ ...input, jobId: id, resumeExisting: true }),
      error => error.code === 'PREFORM_WORKER_INVALID_RESPONSE');
    assert.equal(f.requests.length, 1);
  }
  const deniedAfterConflict = fixture([json({ success: false, error: 'Not found' }, 404),
    json({ success: false, error: 'Conflict' }, 409), json({ success: false, error: 'Access denied' }, 403)]);
  await assert.rejects(deniedAfterConflict.client.runJob({ ...input, jobId: id, resumeExisting: true }), error => error.status === 403);
  assert.equal(deniedAfterConflict.requests.length, 3);
});

test('terminal failures retain orientation details, status and job ID without retrying a failed job', async () => {
  const orientationRequired = [{ sku: 'A', status: 'stale' }];
  const f = fixture([job('failed', { error: { status: 409, code: 'PRINT_ORIENTATION_REQUIRED', message: 'Orient part A first', orientationRequired } })]);
  await assert.rejects(f.client.runJob(input), error => {
    assert.equal(error.message, 'Orient part A first');
    assert.equal(error.status, 409);
    assert.equal(error.code, 'PRINT_ORIENTATION_REQUIRED');
    assert.equal(error.workerJobId, id);
    assert.equal(error.mayStillBeRunning, false);
    assert.deepEqual(error.orientationRequired, orientationRequired);
    return true;
  });
  assert.equal(f.requests.length, 1);
});

test('terminal file-check decisions preserve bounded public preflight details without leaking worker fields', async () => {
  const missing = { key: 'queued:missing', sku: 'MISSING', title: 'Missing part', quantity: 2,
    status: 'missing', reason: `Unavailable /private/worker/source.stl ${token}`,
    localPath: '/private/worker/source.stl', rawBody: { token } };
  const ready = { key: 'queued:ready', sku: 'READY', title: 'Ready part', quantity: 1,
    status: 'ready', driveFile: { id: 'drive-ready', name: 'READY.form', modifiedTime: '', localPath: '/private/worker/ready.form' } };
  const preflight = { fingerprint: 'f'.repeat(64), checkedCount: 2, readyCount: 1,
    missingFiles: [missing], orientationRequired: [], entries: [ready, missing], localPath: '/private/worker' };
  const f = fixture([job('failed', { error: { status: 409, code: 'PREFORM_FILES_CONFIRMATION_REQUIRED',
    message: 'Decide whether to continue without missing files', preflight } })]);
  await assert.rejects(f.client.runJob(input), error => {
    assert.equal(error.code, 'PREFORM_FILES_CONFIRMATION_REQUIRED');
    assert.equal(error.status, 409);
    assert.equal(error.mayStillBeRunning, false);
    assert.equal(error.preflight.fingerprint, preflight.fingerprint);
    assert.equal(error.preflight.readyCount, 1);
    assert.equal(error.preflight.missingFiles[0].sku, 'MISSING');
    assert.doesNotMatch(JSON.stringify(error.preflight), /localPath|rawBody|\/private\/|fixture-worker-token/);
    return true;
  });
  assert.equal(f.requests.length, 1, 'a missing-file decision must never automatically resubmit packing');
});

test('malformed file-check metadata is omitted from terminal worker errors', async () => {
  const f = fixture([job('failed', { error: { status: 409, code: 'PREFORM_FILES_CONFIRMATION_REQUIRED',
    message: 'Model files need review', preflight: { fingerprint: 'not-a-fingerprint', localPath: '/private/worker' } } })]);
  await assert.rejects(f.client.runJob(input), error => {
    assert.equal(error.preflight, undefined);
    return true;
  });
});

test('terminal packing failures forward only bounded safe collision diagnostics', async () => {
  const collisionPairs = Array.from({ length: 20 }, () => ({ kind: 'external', rawScene: { token }, models: [
    { id: 'cage-a', type: 'cage', name: `SHIM x20 ${token}`, localPath: '/private/model.form' },
    { id: 'part-a', type: 'part', name: '/private/model.stl' },
  ] }));
  const f = fixture([job('failed', { error: { status: 502, code: 'PREFORM_PACKING_INVALID', message: 'Native collision check failed',
    packingValidation: { valid: false, version: 2, stage: 'cage-physical-clearance', cageCount: 1,
      collisionPairCount: 20, collisionPairs, rawScene: { token, localPath: '/private/full-scene' } },
  } })]);
  await assert.rejects(f.client.runJob(input), error => {
    assert.equal(error.mayStillBeRunning, false);
    assert.equal(error.packingValidation.collisionPairs.length, 12);
    assert.equal(error.packingValidation.collisionPairCount, 20);
    assert.equal(error.packingValidation.collisionPairsTruncated, true);
    assert.equal(error.packingValidation.collisionPairs[0].models[1].name, 'Part');
    const safe = JSON.stringify(error.packingValidation);
    assert.doesNotMatch(safe, /private|rawScene|localPath/);
    assert.ok(!safe.includes(token));
    assert.match(safe, /\[redacted\]/);
    return true;
  });
  assert.equal(f.requests.length, 1);
});

test('unknown diagnostic stages and malformed model references cannot cross the worker boundary', async () => {
  for (const packingValidation of [
    { valid: false, version: 2, stage: '/private/raw-scene' },
    { valid: true, version: 2, stage: 'cage-bounds', secret: token },
  ]) {
    const f = fixture([job('failed', { error: { code: 'PREFORM_PACKING_INVALID', packingValidation } })]);
    await assert.rejects(f.client.runJob(input), error => error.packingValidation === undefined);
  }
  const f = fixture([job('failed', { error: { code: 'PREFORM_PACKING_INVALID', packingValidation: {
    valid: false, version: 2, stage: 'cage-physical-clearance', collisionPairs: [
      { kind: 'unknown', models: [{ id: 'cage-a', type: 'cage' }, { id: 'part-a', type: 'part' }] },
      { kind: 'external', models: [{ id: '/private/id', type: 'cage' }, { id: 'part-a', type: 'part' }] },
    ],
  } } })]);
  await assert.rejects(f.client.runJob(input), error => error.packingValidation.collisionPairs.length === 0);
});

test('failed-layout artifact handles must belong to the authenticated shop and remain review-only', async () => {
  const buildDiagnostics = { formFilePath: handle('failed-layout.form'), filename: 'WARNING-REVIEW-ONLY-failed-layout.form',
    rawScene: 'do not forward' };
  const f = fixture([job('failed', { error: { code: 'PREFORM_PACKING_INVALID', buildDiagnostics } })]);
  await assert.rejects(f.client.runJob(input), error => {
    assert.deepEqual(error.buildDiagnostics, { formFilePath: buildDiagnostics.formFilePath, filename: buildDiagnostics.filename });
    return true;
  });
  for (const file of [handle('failed.form', 'another-shop'), handle('../failed.form'), '/private/worker/failed.form',
    'https://outside.example/failed.form', handle('failed.form?token=private')]) {
    const invalid = fixture([job('failed', { error: { code: 'PREFORM_PACKING_INVALID', buildDiagnostics: { ...buildDiagnostics, formFilePath: file } } })]);
    await assert.rejects(invalid.client.runJob(input), error => error.buildDiagnostics === undefined && error.code === 'PREFORM_PACKING_INVALID');
  }
});


test('authorization and idempotency conflicts fail immediately rather than resubmitting jobs', async () => {
  for (const status of [401, 403, 409]) {
    const f = fixture([json({ success: false, error: { message: 'Rejected', code: 'WORKER_REJECTED' } }, status)]);
    await assert.rejects(f.client.runJob(input), error => error.status === status && error.code === 'WORKER_REJECTED');
    assert.equal(f.requests.length, 1);
  }
});

test('transient status reads retry with the same job reference', async () => {
  const f = fixture([job('queued'), json({ success: false, error: 'Try later' }, 503), job('succeeded', { result: { ready: true } })]);
  assert.deepEqual(await f.client.runJob(input), { ready: true });
  assert.equal(f.requests[1].url, f.requests[2].url);
});

test('accepted jobs reconnect beyond a failed request retry batch without another submission', async () => {
  const progress = [];
  const f = fixture([job('running'), ...Array.from({ length: 6 }, () => new Error(`connection lost ${token}`)),
    job('running', { progress: { stage: 'saving' } }), job('succeeded', { result: { ready: true } })]);
  assert.deepEqual(await f.client.runJob({ ...input, onProgress: value => progress.push(value) }), { ready: true });
  assert.equal(f.requests.filter(request => request.method === 'POST').length, 1);
  assert.ok(f.requests.slice(1).every(request => request.method === 'GET' && request.url === f.requests[1].url));
  assert.deepEqual(progress.map(value => value.stage), ['packing', 'reconnecting', 'reconnecting', 'saving']);
  assert.doesNotMatch(JSON.stringify(progress), /connection lost|fixture-worker-token/);
});

test('journaled jobs reconnect on their original status lookup without resubmitting a payload', async () => {
  const progress = [];
  const f = fixture([...Array.from({ length: 3 }, () => json({ success: false, error: 'Temporarily unavailable' }, 503)),
    job('running'), job('succeeded', { result: { originalBuild: true } })]);
  assert.deepEqual(await f.client.runJob({ ...input, jobId: id, resumeExisting: true,
    onProgress: value => progress.push(value) }), { originalBuild: true });
  assert.ok(f.requests.every(request => request.method === 'GET' && request.body === undefined));
  assert.equal(progress[0].stage, 'reconnecting');
});

test('reconnecting status reads remain bounded by the original job deadline', async () => {
  const f = fixture([job('running'), ...Array.from({ length: 20 }, () => new Error('connection lost'))],
    { jobTimeoutMs: 2000, pollIntervalMs: 100 });
  await assert.rejects(f.client.runJob(input), error => {
    assert.equal(error.code, 'PREFORM_WORKER_TIMEOUT');
    assert.equal(error.status, 504);
    assert.equal(error.workerJobId, id);
    assert.equal(error.mayStillBeRunning, true);
    return true;
  });
  assert.equal(f.requests.filter(request => request.method === 'POST').length, 1);
  assert.equal(f.sleeps.reduce((sum, delay) => sum + delay, 0), 2000);
});

test('a restarted worker reports its definitive interrupted job after reconnecting', async () => {
  const f = fixture([job('running'), ...Array.from({ length: 3 }, () => new Error('connection reset')),
    job('failed', { error: { code: 'PREFORM_WORKER_INTERRUPTED', status: 409,
      message: 'This build was interrupted by a worker restart. Submit a new job to retry.' } })]);
  await assert.rejects(f.client.runJob(input), error => {
    assert.equal(error.code, 'PREFORM_WORKER_INTERRUPTED');
    assert.equal(error.status, 409);
    assert.equal(error.mayStillBeRunning, false);
    assert.match(error.message, /interrupted by a worker restart/);
    return true;
  });
  assert.equal(f.requests.filter(request => request.method === 'POST').length, 1);
});

test('accepted-job reconnects never bypass authentication or malformed success responses', async () => {
  for (const response of [json({ success: false, error: 'Denied' }, 401),
    json({ success: false, error: 'Denied' }, 403),
    new Response('not JSON', { status: 200, headers: { 'Content-Type': 'application/json' } }),
    json({ success: true, job: { id, shop: 'wrong-shop', operation: 'prepare', status: 'running' } })]) {
    const f = fixture([job('running'), response]);
    await assert.rejects(f.client.runJob(input), error => [401, 403].includes(error.status)
      || error.code === 'PREFORM_WORKER_INVALID_RESPONSE');
    assert.equal(f.requests.length, 2);
    assert.equal(f.requests.filter(request => request.method === 'POST').length, 1);
  }
});

test('the default monitoring budget lets a healthy worker job complete after 45 virtual minutes', async () => {
  const pollIntervalMs = 15 * 60 * 1000;
  const result = { buildId: 'large-production-build' };
  const f = fixture([job('queued'),
    job('running', { progress: { stage: 'importing', completed: 500, total: 1409, unit: 'models' } }),
    job('running', { progress: { stage: 'importing', completed: 1200, total: 1409, unit: 'models' } }),
    job('succeeded', { result })], { pollIntervalMs });
  assert.deepEqual(await f.client.runJob(input), result);
  assert.deepEqual(f.sleeps, [pollIntervalMs, pollIntervalMs, pollIntervalMs]);
  assert.equal(f.sleeps.reduce((sum, milliseconds) => sum + milliseconds, 0), 45 * 60 * 1000);
  assert.equal(f.requests.filter(request => request.method === 'POST').length, 1);
  assert.equal(f.requests.length, 4);
  assert(f.requests.slice(1).every(request => request.method === 'GET' && request.url === f.requests[1].url));
});

test('the default monitoring deadline is still bounded at two virtual hours', async () => {
  const f = fixture([job('running'), job('running')], { pollIntervalMs: 60 * 60 * 1000 });
  await assert.rejects(f.client.runJob(input), error => error.code === 'PREFORM_WORKER_TIMEOUT'
    && error.workerJobId === id && error.mayStillBeRunning === true);
  assert.equal(f.sleeps.reduce((sum, milliseconds) => sum + milliseconds, 0), 2 * 60 * 60 * 1000);
  assert.equal(f.requests.filter(request => request.method === 'POST').length, 1);
});

test('environment monitoring deadlines and explicit overrides retain their shorter budgets', async () => {
  for (const options of [
    { env: { ...env, PREFORM_WORKER_JOB_TIMEOUT_MS: '1500' } },
    { env: { ...env, PREFORM_WORKER_JOB_TIMEOUT_MS: '1' }, jobTimeoutMs: 1500 },
  ]) {
    const f = fixture([job('running'), job('running')], { ...options, pollIntervalMs: 1000 });
    await assert.rejects(f.client.runJob(input), error => error.code === 'PREFORM_WORKER_TIMEOUT'
      && error.workerJobId === id && error.mayStillBeRunning === true);
    assert.deepEqual(f.sleeps, [1000, 500]);
    assert.equal(f.requests.length, 2);
    assert.equal(f.requests.filter(request => request.method === 'POST').length, 1);
  }
});

test('polling has a bounded deadline and exposes a resumable job ID without starting another job', async () => {
  const f = fixture([job('running'), job('running')], { jobTimeoutMs: 1500, pollIntervalMs: 1000 });
  await assert.rejects(f.client.runJob(input), error => {
    assert.equal(error.status, 504);
    assert.equal(error.workerJobId, id);
    assert.equal(error.mayStillBeRunning, true);
    return true;
  });
  assert.equal(f.requests.filter(request => request.method === 'POST').length, 1);
  assert.equal(f.requests.length, 2);
});

test('transport retries are bounded and never expose the configured token', async () => {
  const f = fixture(Array.from({ length: 3 }, () => new Error(`network failure ${token}`)));
  await assert.rejects(f.client.runJob(input), error => {
    assert.equal(error.workerJobId, id);
    assert.equal(error.code, 'PREFORM_WORKER_UNAVAILABLE');
    assert.ok(!error.message.includes(token));
    return true;
  });
  assert.equal(f.requests.length, 3);
});

test('malformed or cross-shop status responses never become a successful result', async () => {
  for (const value of [
    { id: 'another-job', status: 'succeeded', result: {} },
    { id, shop: 'another-shop', status: 'succeeded', result: {} },
    { id, operation: 'preview', status: 'succeeded', result: {} },
    { id, status: 'unknown' }, { id, status: 'succeeded' }, { id, status: 'succeeded', result: [] },
  ]) {
    const f = fixture([json({ success: true, job: value })]);
    await assert.rejects(f.client.runJob(input), error => error.code === 'PREFORM_WORKER_INVALID_RESPONSE');
  }
});

test('artifact references reject other shops, traversal, encoded separators and noncanonical URLs before contacting the worker', async () => {
  const f = fixture([]);
  for (const file of [
    handle('build.form', 'other-shop'), 'https://outside.example/file.form',
    handle('../secret'), handle('%2e%2e/secret'), handle('%2Fetc%2Fpasswd'),
    handle('a%5Cb'), handle('a//b'), handle('x?file=secret'), handle('x#secret'),
    handle('%00secret'), handle('%zz'), handle('file name.form'),
  ]) await assert.rejects(f.client.openArtifact({ shop, file }), error => error.code === 'PREFORM_WORKER_ARTIFACT_INVALID');
  assert.equal(f.requests.length, 0);
  assert.equal(validateArtifactHandle({ shop, file: handle('revision-2/scene_queued.stl') }), handle('revision-2/scene_queued.stl'));
});

test('artifact downloads preserve streaming and authentication without buffering file data', async () => {
  const stream = Readable.from([Buffer.from('native FORM bytes')]);
  const response = new Response(stream, { headers: { 'Content-Type': 'application/octet-stream' } });
  const f = fixture([response]);
  const actual = await f.client.openArtifact({ shop, file: handle() });
  assert.equal(actual, response);
  assert.equal(actual.body, stream);
  const requested = new URL(f.requests[0].url);
  assert.equal(requested.searchParams.get('file'), handle());
  assert.equal(requested.searchParams.get('shop'), shop);
  assert.equal(f.requests[0].headers.Authorization, `Bearer ${token}`);
  assert.equal(await actual.text(), 'native FORM bytes');
});

test('JSON manifests are legitimate artifacts while JSON or HTML cannot masquerade as a FORM download', async () => {
  const manifest = new Response('{"buildId":"fixture"}', { headers: { 'Content-Type': 'application/json' } });
  const f = fixture([manifest]);
  assert.equal(await (await f.client.openArtifact({ shop, file: handle('manifest.json') })).text(), '{"buildId":"fixture"}');
  for (const type of ['application/json', 'text/html']) {
    const invalid = fixture([new Response('not a FORM file', { headers: { 'Content-Type': type } })]);
    await assert.rejects(invalid.client.openArtifact({ shop, file: handle() }), error => error.code === 'PREFORM_WORKER_INVALID_RESPONSE');
  }
});

test('large native FORM downloads use a separate configurable transfer timeout', async () => {
  const f = fixture([new Response('native FORM bytes', { headers: { 'Content-Type': 'application/octet-stream' } })], {
    env: { ...env, PREFORM_WORKER_ARTIFACT_TIMEOUT_MS: '600123' },
  });
  await f.client.openArtifact({ shop, file: handle() });
  assert.equal(f.requests[0].timeout, 600123);
});
