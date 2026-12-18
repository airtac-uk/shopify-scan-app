const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const test = require('node:test');
const { createPreformComponentReview, applyPreformComponentSelection, getPreformComponentScope } = require('../preformComponentSelection');
const { applySheetReworkFlags, isPreformQueueItemEligible } = require('../printQueueService');
const { getPrintQueueOrientationKeys } = require('../preformBuildService');
const { checkPreformOperationFiles, setPreformSheetFileRequirements } = require('../preformBuildPreflight');
const { createPreformFileCheck } = require('../preformFilePreflight');
const { getPreformPlanningContext } = require('../preformPlanningContext');
const { prepareAndSavePreformProject, serializePreformProject } = require('../preformProjectRoutes');

const shop = 'component-test.myshopify.com';
const clone = value => JSON.parse(JSON.stringify(value));

function fixture() {
  const f = { items: [{ id: 1, sourceType: 'catalog', sku: 'ADAPTER', rootSku: 'ADAPTER',
    quantity: 2, stageKey: 'needs_printed', childItems: [
      { sku: 'SHIM', parentSku: 'ADAPTER', quantity: 4 },
      { sku: 'PIN', parentSku: 'ADAPTER', quantity: 2 },
    ] }], sheet: { skuMap: new Map() }, fileChecks: [], orientationLookups: [], flags: [],
    workerCalls: [], saved: [], tasks: [], choiceSaves: [], badFile: null };
  let handler;
  const store = {
    getActivePrintQueueItems: () => clone(f.items), getPrintBuildReservations: () => ({}),
    getCurrentPreformTask: () => null, getPrintQueueSettings: () => ({ driveFolderIds: ['test-only'] }),
    getPrintPartOrientationsForSkus: ({ skus }) => { f.orientationLookups.push([...skus]); return {}; },
    flagPrintOrientationRequests: args => { f.flags.push(args); return args.requirements; },
    getOpenAwaitingPartsItemsForSkus: () => [],
    savePreformComponentChoices: args => { f.choiceSaves.push(clone(args)); },
    savePreformProjectRecord: args => {
      f.saved.push(clone(args));
      return { id: args.id, revision: 1, manifest: args.manifest, createdAt: '2026-12-17T12:00:00Z' };
    },
  };
  const context = vm.createContext({
    console: { error() {} }, router: { post: (_, callback) => { handler = callback; } },
    DEFAULT_PRINT_QUEUE_KEY: 'sls', DEFAULT_PRINT_QUEUE_STAGE: 'needs_printed',
    resolveAuthenticatedRequest: () => ({ shop, userId: 'test-operator' }),
    getPrintQueueKeyFromRequest: () => 'sls', sessionsStore: store,
    fetchPickListSheetWithSecondaryLocations: async () => f.sheet,
    applySheetReworkFlags, isPreformQueueItemEligible,
    createPreformComponentReview, applyPreformComponentSelection, getPreformComponentScope,
    checkPreformOperationFiles, setPreformSheetFileRequirements, getPrintQueueOrientationKeys, getPreformPlanningContext,
    getPreformBuildPreflight: async args => {
      f.fileChecks.push(clone(args));
      return createPreformFileCheck({ scope: args.scope,
        entries: getPrintQueueOrientationKeys(args.items).map(sku => ({ sku, sourceType: 'catalog', quantity: 1,
          status: f.badFile?.sku === sku ? f.badFile.status : 'ready',
          ...(f.badFile?.sku === sku && f.badFile.status === 'missing' ? {} : {
            driveFile: { id: `test-${sku}`, name: `${sku}.stl`, modifiedTime: 'v1' },
          }),
        })) });
    },
    prepareAndSavePreformProject, serializePreformProject,
    preparePreformBuildFromQueueItems: async (items, settings) => {
      f.workerCalls.push(clone({ items, settings }));
      return { manifest: { buildId: 'test-new-project', preformBuilds: [] }, preform: { formFilePath: '/test-only/review.form' } };
    },
    completePreformWorkerRequest() {}, getPreformBuildDownloads: () => ({}), preformErrorDiagnostics: () => ({}),
    preformTaskRunner: { respond: async ({ res, input }) => {
      f.tasks.push(clone(input));
      return res.status(202).json({ success: true, task: { id: 'test-task' } });
    } },
  });
  const source = fs.readFileSync(path.join(__dirname, '../routes.js'), 'utf8');
  const start = source.indexOf("router.post('/api/print-queue/preform-build',");
  vm.runInContext(source.slice(start, source.indexOf("router.post('/api/print-queue/:id/quantity'", start)), context);
  f.review = () => {
    const items = applySheetReworkFlags({ items: f.items, skuMap: f.sheet.skuMap })
      .filter(item => isPreformQueueItemEligible(item) && item.stageKey === 'needs_printed');
    return createPreformComponentReview({ items, skuMap: f.sheet.skuMap,
      scope: getPreformComponentScope({ shop, operation: 'prepare', items }) });
  };
  f.selection = skus => {
    const review = f.review();
    return { fingerprint: review.fingerprint,
      selectedKeys: review.groups.flatMap(group => group.parts.filter(part => skus.includes(part.sku)).map(part => part.key)) };
  };
  f.call = async (body = {}, internal = false) => {
    const result = { status: 200 };
    const res = { setHeader() {}, status(value) { result.status = value; return this; },
      json(value) { result.data = clone(value); return this; } };
    await handler({ body, ...(internal ? { preformTaskId: 'test-task', preformTaskAuth: { shop, userId: 'test-operator' } } : {}) }, res);
    return result;
  };
  return f;
}

test('prepare requires component review before any file lookup, orientation lookup, task or worker', async () => {
  const f = fixture();
  const result = await f.call({ async: true });
  assert.equal(result.status, 409);
  assert.equal(result.data.code, 'PREFORM_COMPONENT_SELECTION_REQUIRED');
  assert.equal(f.fileChecks.length, 0);
  assert.equal(f.orientationLookups.length, 0);
  assert.equal(f.flags.length, 0);
  assert.equal(f.tasks.length, 0);
  assert.equal(f.workerCalls.length, 0);
  assert.equal(f.saved.length, 0);
});

test('prepare rejects a changed quantity or secondary location before file work', async () => {
  const f = fixture();
  const selection = f.selection(['SHIM']);
  f.items[0].childItems[0].quantity = 6;
  let result = await f.call({ componentSelection: selection, async: true });
  assert.equal(result.status, 409);
  assert.equal(result.data.code, 'PREFORM_COMPONENT_SELECTION_STALE');
  f.items[0].childItems[0].quantity = 4;
  f.sheet.skuMap.set('SHIM', { sku: 'SHIM', type: 'SLS', secondaryLocation: 'B-2-1' });
  result = await f.call({ componentSelection: selection });
  assert.equal(result.status, 409);
  assert.equal(result.data.code, 'PREFORM_COMPONENT_SELECTION_STALE');
  assert.equal(f.fileChecks.length, 0);
  assert.equal(f.orientationLookups.length, 0);
  assert.equal(f.workerCalls.length, 0);
});

for (const status of ['missing', 'orientation_required']) {
  test(`an excluded ${status} child does not block prepare and remains in the saved source snapshot`, async () => {
    const f = fixture();
    f.badFile = { sku: 'PIN', status };
    const result = await f.call({ componentSelection: f.selection(['SHIM']) });
    assert.equal(result.status, 200);
    assert.equal(f.workerCalls.length, 1);
    assert.deepEqual(f.orientationLookups.map(skus => [...skus].sort()), [['ADAPTER', 'SHIM'], ['ADAPTER', 'SHIM']]);
    assert.deepEqual(f.fileChecks[0].items[0].childItems.map(part => [part.sku, part.preformBuildExcluded]),
      [['SHIM', false], ['PIN', true]]);
    assert.equal(f.workerCalls[0].items[0].childItems[0].preformBuildQuantity, 4,
      'legacy selected-key receipts still print the full component requirement');
    assert.equal(f.flags.length, 0);
    const source = f.saved[0].manifest.sourceQueueItems[0];
    assert.equal(source.quantity, 2);
    assert.deepEqual(source.childItems.map(part => [part.sku, part.quantity, part.preformBuildExcluded]),
      [['SHIM', 4, false], ['PIN', 2, true]]);
    assert.equal(f.items[0].childItems[1].preformBuildExcluded, undefined, 'the queue is not edited');
  });
}

test('prepare keeps its selected receipt through async dispatch and revalidates it before execution', async () => {
  const f = fixture();
  const componentSelection = f.selection(['SHIM']);
  componentSelection.quantities = [{ key: componentSelection.selectedKeys[0], quantity: 1 }];
  const accepted = await f.call({ componentSelection, async: true });
  assert.equal(accepted.status, 202);
  assert.deepEqual(f.tasks[0].componentSelection, componentSelection);
  assert.equal(f.workerCalls.length, 0);
  const completed = await f.call({ ...f.tasks[0], async: false }, true);
  assert.equal(completed.status, 200);
  assert.equal(f.workerCalls[0].items[0].childItems[0].quantity, 4);
  assert.equal(f.workerCalls[0].items[0].childItems[0].preformBuildQuantity, 1);
  assert.equal(f.workerCalls[0].items[0].childItems[1].preformBuildExcluded, true);
  assert.equal(f.saved[0].manifest.sourceQueueItems[0].childItems[0].quantity, 4);
  assert.equal(f.saved[0].manifest.sourceQueueItems[0].childItems[0].preformBuildQuantity, 1);
  f.items[0].quantity += 1;
  const stale = await f.call({ ...f.tasks[0], async: false }, true);
  assert.equal(stale.status, 409);
  assert.equal(stale.data.code, 'PREFORM_COMPONENT_SELECTION_STALE');
  assert.equal(f.workerCalls.length, 1);
});

for (const quantity of [-1, 0, 1.5, 5, '2', null]) {
  test(`prepare rejects component quantity ${JSON.stringify(quantity)} before files, tasks or worker calls`, async () => {
    const f = fixture();
    const componentSelection = f.selection(['SHIM']);
    componentSelection.quantities = [{ key: componentSelection.selectedKeys[0], quantity }];
    const result = await f.call({ componentSelection, async: true });
    assert.equal(result.status, 400);
    assert.equal(result.data.code, 'PREFORM_COMPONENT_QUANTITY_INVALID');
    assert.equal(f.fileChecks.length, 0);
    assert.equal(f.orientationLookups.length, 0);
    assert.equal(f.tasks.length, 0);
    assert.equal(f.workerCalls.length, 0);
    assert.equal(f.saved.length, 0);
    assert.equal(f.choiceSaves.length, 0);
  });
}

test('a valid prepare quantity is remembered even when orientation requirements stop the build', async () => {
  const f = fixture();
  f.badFile = { sku: 'SHIM', status: 'orientation_required' };
  const componentSelection = f.selection(['SHIM']);
  componentSelection.quantities = [{ key: componentSelection.selectedKeys[0], quantity: 1 }];
  const result = await f.call({ componentSelection, async: true });
  assert.equal(result.status, 409);
  assert.equal(result.data.code, 'PRINT_ORIENTATION_REQUIRED');
  assert.equal(f.choiceSaves.length, 1);
  assert.deepEqual(f.choiceSaves[0].selection, componentSelection);
  assert.equal(f.choiceSaves[0].items[0].childItems[0].quantity, 4);
  assert.equal(f.choiceSaves[0].items[0].childItems[0].preformBuildQuantity, undefined,
    'the remembered choice is validated against the original queue source');
  assert.equal(f.tasks.length, 0);
  assert.equal(f.workerCalls.length, 0);
});

test('prepare still starts automatically when queued work has no child components', async () => {
  const f = fixture();
  f.items[0].childItems = [];
  const result = await f.call();
  assert.equal(result.status, 200);
  assert.equal(f.workerCalls.length, 1);
});
