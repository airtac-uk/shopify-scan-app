const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const test = require('node:test');
const { createPreformPlanningContext, getPreformPlanningContext, getPreformPlanningSkus,
  getPreformProjectPlanningItems, reusePreformPlanningContext } = require('../preformPlanningContext');
const { createPreformProjectRouter, serializePreformProject } = require('../preformProjectRoutes');
const { checkPreformOperationFiles, setPreformSheetFileRequirements } = require('../preformBuildPreflight');
const { createPreformFileCheck } = require('../preformFilePreflight');
const { createPreformComponentReview, applyPreformComponentSelection, getPreformComponentScope } = require('../preformComponentSelection');

const shop = 'example.myshopify.com';
const clone = value => JSON.parse(JSON.stringify(value));
const cards = [{ id: 1, sourceType: 'catalog', sku: 'ADAPTER', rootSku: 'ADAPTER', quantity: 100,
  stageKey: 'needs_printed', childItems: [{ sku: 'SHIM', parentSku: 'ADAPTER', quantity: 200 }] }];
const demand = quantity => [{ orderId: 'order-1', orderNumber: '#SECRET', reportedBy: 'PRIVATE STAFF',
  partSku: 'SHIM', quantity, createdAt: '2026-12-14T10:00:00Z' }];

test('context retains exact awaiting demand rather than the queue replenishment quantity', () => {
  const before = clone(cards);
  const context = createPreformPlanningContext({ shop, items: cards, awaitingRows: demand(2) });
  assert.deepEqual(context, { version: 1, batchSize: 4, awaiting: [{
    orderKey: context.awaiting[0].orderKey, sku: 'SHIM', quantity: 2, waitingSince: '2026-12-14T10:00:00.000Z',
  }] });
  assert.match(context.awaiting[0].orderKey, /^[a-f0-9]{64}$/);
  assert.deepEqual(cards, before);
  assert.doesNotMatch(JSON.stringify(context), /order-1|SECRET|PRIVATE STAFF/);
});

test('parent and nested child SKU lookups are unique, including outstanding excluded dependencies', () => {
  assert.deepEqual(getPreformPlanningSkus([...cards, { sku: 'shim', isRework: true,
    childItems: [{ sku: ' PIN ' }, { sku: 'SHIM' }] }]), ['ADAPTER', 'PIN', 'SHIM']);
  let lookup;
  getPreformPlanningContext({ shop, items: cards, store: {
    getOpenAwaitingPartsItemsForSkus(args) { lookup = args; return []; },
  } });
  assert.deepEqual(lookup, { shop, skus: ['ADAPTER', 'SHIM'] });
});

test('demand is deterministic across row/card order, deduplicated per order/SKU and tenant scoped', () => {
  const rows = [...demand(2), ...demand(2), { ...demand(1)[0], orderId: 'order-2', createdAt: '2026-12-13T10:00:00Z' },
    { ...demand(9)[0], partSku: 'UNRELATED' }, { ...demand(0)[0], orderId: 'invalid' }];
  const context = createPreformPlanningContext({ shop, items: [...cards, ...cards], awaitingRows: rows });
  assert.equal(context.awaiting.length, 2);
  assert.deepEqual(context.awaiting.map(entry => entry.quantity), [1, 2]);
  assert.deepEqual(context, createPreformPlanningContext({ shop, items: [...cards].reverse(), awaitingRows: rows.reverse() }));
  assert.notEqual(context.awaiting[0].orderKey,
    createPreformPlanningContext({ shop: 'another.myshopify.com', items: cards, awaitingRows: rows }).awaiting[0].orderKey);
});

test('invalid dates remain unknown and do not introduce a changing current timestamp', () => {
  const context = createPreformPlanningContext({ shop, items: cards, awaitingRows: [{ ...demand(2)[0], createdAt: 'bad-date' }] });
  assert.equal(context.awaiting[0].waitingSince, null);
  assert.deepEqual(context, createPreformPlanningContext({ shop, items: cards, awaitingRows: [{ ...demand(2)[0], createdAt: 'bad-date' }] }));
});

test('retries reuse the durable action snapshot even when live demand changes', () => {
  const planning = createPreformPlanningContext({ shop, items: cards, awaitingRows: demand(2) });
  const input = { operation: 'repack', revision: 4, sceneKey: 'scene-1' };
  const task = { shop, id: 'task-1', operation: 'repack', projectId: 'project-1', status: 'failed', input: { ...input, planning } };
  const store = { getCurrentPreformTask: () => task,
    getOpenAwaitingPartsItemsForSkus: () => { throw new Error('A retry must use its original snapshot'); } };
  assert.deepEqual(getPreformPlanningContext({ store, shop, operation: 'repack', projectId: 'project-1', items: cards, input }), planning);
  assert.equal(reusePreformPlanningContext({ task, shop, operation: 'repack', projectId: 'project-1', input: { ...input, revision: 5 } }), null);
  assert.equal(reusePreformPlanningContext({ task: { ...task, status: 'succeeded' }, shop, operation: 'repack', projectId: 'project-1', input }), null);
  assert.equal(reusePreformPlanningContext({ task: { ...task, shop: 'other' }, shop, operation: 'repack', projectId: 'project-1', input }), null);
});

test('a fresh attempt after orientation or terminal packing failures captures current demand', () => {
  const planning = createPreformPlanningContext({ shop, items: cards, awaitingRows: demand(2) });
  for (const error of [{ code: 'PRINT_ORIENTATION_REQUIRED', status: 409 },
    { code: 'PREFORM_PACKING_INVALID' }, { mayStillBeRunning: false, workerJobId: 'finished-job' }]) {
    const task = { shop, operation: 'prepare', projectId: null, status: 'failed', input: { queueKey: 'sls', planning }, error };
    const context = getPreformPlanningContext({ shop, items: cards, input: { queueKey: 'sls' }, store: {
      getCurrentPreformTask: () => task, getOpenAwaitingPartsItemsForSkus: () => demand(9),
    } });
    assert.equal(context.awaiting[0].quantity, 9);
  }
});

test('file-check receipts preserve the demand snapshot without weakening the actual action selection', () => {
  const planning = createPreformPlanningContext({ shop, items: cards, awaitingRows: demand(2) });
  const input = { operation: 'repack', revision: 4, sceneKey: 'scene-1' };
  const task = { shop, operation: 'repack', projectId: 'project-1', status: 'running',
    input: { ...input, planning, preflight: { fingerprint: 'receipt' }, acceptedFilePreflight: { allowedMissingKeys: ['B'] } } };
  assert.deepEqual(reusePreformPlanningContext({ task, shop, operation: 'repack', projectId: 'project-1', input }), planning);
  assert.equal(reusePreformPlanningContext({ task, shop, operation: 'repack', projectId: 'project-1',
    input: { ...input, sceneKey: 'another' } }), null);
});

test('project serialization exposes valid batch counts without leaking source or order planning details', () => {
  const build = index => ({ buildId: `scene-${index + 1}`, importedCount: 3, heightRatio: .95,
    massPackingDensity: .3, parts: [], previews: {} });
  const builds = Array.from({ length: 7 }, (_, index) => build(index));
  builds[4].planning = { batchIndex: 1, batchSize: 4, candidateCount: 6, deferredCount: 20, awaitingCount: 2,
    orderKeys: ['private-order-key'], planningSources: [{ queueItemId: 99 }] };
  builds[5].planning = { batchIndex: 0, batchSize: 4, awaitingCount: 2 };
  builds[6].planning = { batchIndex: 1, batchSize: 4, candidateCount: 'bad', deferredCount: -1, awaitingCount: 50 };
  const project = serializePreformProject({ id: 'project', revision: 1, manifest: { preformBuilds: builds } });
  assert.deepEqual(project.builds[4].planning,
    { batchIndex: 1, batchSize: 4, candidateCount: 6, deferredCount: 20, awaitingCount: 2 });
  assert.equal(project.builds[0].planning, undefined);
  assert.equal(project.builds[5].planning, undefined, 'a mismatched batch cannot mislabel the current build index');
  assert.deepEqual(project.builds[6].planning, { batchIndex: 1, batchSize: 4 });
  assert.doesNotMatch(JSON.stringify(project), /private-order-key|planningSources|queueItemId/);
});

test('legacy project jobs and missing files are included when source-card metadata is absent', () => {
  const items = getPreformProjectPlanningItems({ manifest: { parts: [{ sku: 'A' }], missingFiles: [{ sku: 'B' }],
    preformBuilds: [{ jobs: [{ sku: 'C' }], parts: [{ sku: 'D' }] }] } }, [{ sku: 'E' }]);
  assert.deepEqual(getPreformPlanningSkus(items), ['A', 'B', 'C', 'D', 'E']);
});

function prepareFixture() {
  let rows = demand(2), task = null, handler;
  const calls = [];
  const store = { getPrintBuildReservations: () => ({ 99: { projectId: 'another-project' } }),
    getActivePrintQueueItems: () => [...clone(cards), { id: 99, sku: 'RESERVED', stageKey: 'needs_printed' }],
    getCurrentPreformTask: () => task, getPreformTask: () => task,
    getOpenAwaitingPartsItemsForSkus: () => rows, getPrintQueueSettings: () => ({}),
    getPrintPartOrientationsForSkus: () => ({}) };
  const context = vm.createContext({
    console: { error() {} }, router: { post: (_, callback) => { handler = callback; } },
    DEFAULT_PRINT_QUEUE_KEY: 'sls', DEFAULT_PRINT_QUEUE_STAGE: 'needs_printed',
    resolveAuthenticatedRequest: () => ({ shop, userId: 'operator' }), getPrintQueueKeyFromRequest: () => 'sls',
    sessionsStore: store, getPreformPlanningContext, fetchPickListSheetWithSecondaryLocations: async () => ({ skuMap: new Map() }),
    applySheetReworkFlags: ({ items }) => items, isPreformQueueItemEligible: () => true,
    createPreformComponentReview, applyPreformComponentSelection, getPreformComponentScope,
    findPrintQueueOrientationRequirements: async () => [], getPrintQueueOrientationKeys: () => [],
    checkPreformOperationFiles,
    setPreformSheetFileRequirements,
    getPreformBuildPreflight: async ({ scope }) => createPreformFileCheck({ scope, entries: [] }),
    prepareAndSavePreformProject: async args => { calls.push(args); return { project: null, buildResult: { manifest: {} } }; },
    preparePreformBuildFromQueueItems() {}, completePreformWorkerRequest() {}, getPreformBuildDownloads: () => ({}),
    preformErrorDiagnostics: () => ({}),
    preformTaskRunner: { respond: async ({ res, input }) => {
      task = { id: 'task-1', shop, operation: 'prepare', projectId: null, status: 'queued', input: clone(input) };
      return res.status(202).json({ success: true });
    } },
  });
  const source = fs.readFileSync(path.join(__dirname, '../routes.js'), 'utf8');
  const start = source.indexOf("router.post('/api/print-queue/preform-build',");
  vm.runInContext(source.slice(start, source.indexOf("router.post('/api/print-queue/:id/quantity'", start)), context);
  async function call(body, internal = false) {
    const result = { status: 200 };
    const res = { setHeader() {}, status(value) { result.status = value; return this; }, json(value) { result.data = value; return this; } };
    const review = createPreformComponentReview({ items: clone(cards),
      scope: getPreformComponentScope({ shop, operation: 'prepare', items: cards }) });
    const componentSelection = { fingerprint: review.fingerprint, selectedKeys: review.groups.flatMap(group => group.parts.map(part => part.key)) };
    await handler({ body: { componentSelection, ...body }, ...(internal ? { preformTaskId: task.id } : {}) }, res);
    return result;
  }
  return { call, calls, changeDemand: value => { rows = demand(value); }, task: () => task };
}

test('prepare snapshots server demand before dispatch and ignores browser-supplied planning values', async () => {
  const f = prepareFixture();
  assert.equal((await f.call({ async: true, planning: { awaiting: [{ quantity: 999 }] } })).status, 202);
  assert.equal(f.task().input.planning.awaiting[0].quantity, 2);
  f.changeDemand(9);
  const response = await f.call({ ...f.task().input, async: false }, true);
  assert.equal(response.status, 200);
  assert.equal(f.calls[0].settings.planning.awaiting[0].quantity, 2);
  assert.deepEqual(f.calls[0].items.map(item => item.id), [1]);
  assert.equal(f.calls[0].items[0].quantity, 100);
  assert.equal(f.calls[0].items[0].childItems[0].quantity, 200);
});

for (const operation of ['repack', 'rebuild', 'fill_queue']) {
  test(`${operation} persists its server snapshot before async dispatch and reuses it in the worker payload`, async () => {
    let rows = demand(2), task, received;
    const project = { id: 'sls-build-planning', revision: 3, manifest: { sourceQueueItems: clone(cards),
      preformBuilds: [{ buildId: 'scene-1', importedCount: 1, parts: [] }], missingFiles: [] } };
    const incoming = { id: 2, sourceType: 'catalog', sku: 'INCOMING', quantity: 5, stageKey: 'needs_printed', childItems: [] };
    const lookupSkus = [];
    const store = { getPreformProject: () => project, getCurrentPreformTask: () => task, getPreformTask: () => task,
      getPrintQueueSettings: () => ({}), getPrintPartOrientationsForSkus: () => ({}),
      getPrintBuildReservations: () => ({ 1: { projectId: project.id }, 99: { projectId: 'other' } }),
      getActivePrintQueueItems: () => [incoming, { id: 99, sku: 'RESERVED', stageKey: 'needs_printed' }],
      getOpenAwaitingPartsItemsForSkus: ({ skus }) => { lookupSkus.push(skus); return rows; },
      savePreformProjectRecord: ({ manifest }) => ({ ...project, revision: 4, manifest }) };
    const router = createPreformProjectRouter({ store, resolveAuth: () => ({ shop, userId: 'operator' }),
      fetchSheet: async () => ({ skuMap: new Map() }), buildCatalog: () => [],
      service: { getPrintQueueOrientationKeys: () => [], getPendingPreformProjectParts: () => [],
        getPreformBuildPreflight: async ({ scope }) => createPreformFileCheck({ scope, entries: [] }),
        updateSavedPreformProject: async args => {
        received = args; return { manifest: clone(project.manifest) };
      } },
      taskRunner: { respond: async ({ res, input }) => {
        task = { id: 'task-1', shop, operation, projectId: project.id, status: 'queued', input: clone(input) };
        return res.status(202).json({ success: true });
      } },
    });
    const handler = router.stack.find(entry => entry.route?.methods.post && entry.route.path.endsWith('/actions')).route.stack[0].handle;
    const call = async (body, internal = false) => {
      const result = { status: 200 };
      const res = { headersSent: false, status(value) { result.status = value; return this; },
        setHeader() {}, json(value) { result.data = value; return this; } };
      await handler({ body, params: { id: project.id }, ...(internal ? { preformTaskId: task.id } : {}) }, res);
      return result;
    };
    assert.equal((await call({ operation, revision: 3, async: true, queueItemIds: [2], planning: { awaiting: [] } })).status, 202);
    assert.equal(task.input.planning.awaiting[0].quantity, 2);
    assert.deepEqual(lookupSkus[0], operation === 'fill_queue' ? ['ADAPTER', 'INCOMING', 'SHIM'] : ['ADAPTER', 'SHIM']);
    rows = demand(20);
    assert.equal((await call({ ...task.input, async: false }, true)).status, 200);
    assert.equal(received.settings.planning.awaiting[0].quantity, 2);
    assert.equal(lookupSkus.length, 1, 'execution reuses the persisted snapshot');
    if (operation === 'fill_queue') assert.deepEqual(received.queueItems.map(item => item.id), [2]);
  });
}
