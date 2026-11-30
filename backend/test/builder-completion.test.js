const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const source = fs.readFileSync(path.join(__dirname, '../../frontend/public/js/pick-list.js'), 'utf8');

function builder({ mode = 'builder', quantities = [2, 1] } = {}) {
  const status = { textContent: '', dataset: {} };
  const requests = [];
  const context = vm.createContext({
    console, URL, Event, quantities, mode,
    document: { cookie: '', addEventListener() {}, dispatchEvent() {}, getElementById: (id) => id === 'pickListStatus' ? status : null },
    window: { location: { origin: 'http://test.local' } },
    failQc: false, failBuild: false, pendingQc: null,
    fetch: async (url, options) => {
      const body = JSON.parse(options.body);
      requests.push(body);
      if (body.tag === 'waiting_qc' && context.pendingQc) await context.pendingQc;
      const failed = (body.tag === 'waiting_qc' && context.failQc)
        || (body.tag === 'wholesale_adapter_built' && context.failBuild);
      return {
        ok: !failed,
        json: async () => failed ? { success: false, error: 'Service unavailable' } : {
          success: true, orderNumber: 'AT1', staff: 'Alex', orderTags: [body.tag],
          currentStage: { key: body.tag === 'waiting_qc' ? 'quality_check' : 'building' },
          qcBuilderStaff: body.tag === 'waiting_qc' ? 'Alex' : '',
        },
      };
    },
  });
  vm.runInContext(source, context);
  vm.runInContext(`
    wholesaleModeEnabled = mode === 'builder';
    verifyModeEnabled = mode === 'verify';
    currentOrderBarcode = currentOrderNumber = 'AT1';
    hasRenderedPickList = true;
    verifyItems = quantities.map((requiredQty, index) => ({
      key: 'item-' + index, sku: 'ADAPTER-' + index, productName: 'Adapter ' + index,
      requiredQty, scannedQty: 0,
    }));
    verifyCodeIndex = new Map(verifyItems.map((row) => [row.sku, [row]]));
    setLoading = (value) => { loading = value; };
    isAnyDialogOpen = () => false;
    renderVerifyOrderCards = renderCurrentOrderSection = renderOrderHeaderMeta = () => {};
    setCurrentAwaitingPartsItems = () => {};
    scheduleWholesaleProgressSave = scheduleVerifyProgressSave = () => {};
    startBuilderTimerForRow = stopActiveBuilderTimer = syncBuilderTimerForCurrentState = async () => true;
    playVerifyCompleteSound = playVerifyScanSound = () => {};
  `, context);
  return {
    context, requests, status,
    run: (code) => vm.runInContext(code, context),
    rows: () => JSON.parse(vm.runInContext('JSON.stringify(verifyItems)', context)),
  };
}

for (const input of ['manual', 'scan']) {
  test(`final ${input} build automatically marks Waiting QC and confirms the handover`, async () => {
    const { requests, status, run } = builder();
    const build = (index) => run(input === 'manual'
      ? `processVerifyManual('item-${index}')`
      : `processVerifyScan('ADAPTER-${index}')`);
    await build(0);
    await build(0);
    assert.equal(requests.filter((request) => request.tag === 'waiting_qc').length, 0);
    await build(1);
    assert.deepEqual(requests.map((request) => request.tag), [
      'wholesale_adapter_built', 'wholesale_adapter_built', 'wholesale_adapter_built', 'waiting_qc',
    ]);
    assert.equal(requests.at(-1).barcode, 'AT1');
    assert.equal(run('currentOrderStageKey'), 'quality_check');
    assert.equal(run('currentQcBuilderStaff'), 'Alex');
    assert.match(status.textContent, /Build complete.*automatically marked Waiting QC/);
    assert.equal(status.dataset.type, 'success');
  });
}

test('a failed Waiting QC update keeps built counts and offers a manual retry', async () => {
  const { context, requests, status, run, rows } = builder({ quantities: [1] });
  context.failQc = true;
  await run("processVerifyManual('item-0')");
  assert.equal(rows()[0].scannedQty, 1);
  assert.equal(run('currentOrderStageKey'), 'building');
  assert.match(status.textContent, /Waiting QC could not be applied.*Press Waiting QC to retry/);
  assert.equal(status.dataset.type, 'error');
  context.failQc = false;
  assert.equal(await run("runOrderAction('waiting_qc')"), true);
  assert.equal(requests.filter((request) => request.tag === 'wholesale_adapter_built').length, 1);
  assert.equal(run('currentOrderStageKey'), 'quality_check');
});

test('a failed build action never increments the unit or tags Waiting QC', async () => {
  const { context, requests, run, rows } = builder({ quantities: [1] });
  context.failBuild = true;
  await run("processVerifyManual('item-0')");
  assert.equal(rows()[0].scannedQty, 0);
  assert.equal(requests.length, 1);
  assert.equal(requests[0].tag, 'wholesale_adapter_built');
});

test('verification mode completion does not tag an order Waiting QC', async () => {
  const { requests, status, run } = builder({ mode: 'verify', quantities: [1] });
  await run("processVerifyManual('item-0')");
  assert.equal(requests.length, 0);
  assert.match(status.textContent, /fully verified/);
});

test('empty, partial, blocked or changed orders are never automatically handed over', async () => {
  const { requests, run } = builder({ quantities: [1] });
  await run("maybeApplyWaitingQcForCompleteBuild('AT1')");
  await run("verifyItems[0].scannedQty = 1; currentOrderBarcode = 'AT2'; maybeApplyWaitingQcForCompleteBuild('AT1')");
  await run("currentOrderBarcode = 'AT1'; currentWorkflowBlock = { blocked: true }; maybeApplyWaitingQcForCompleteBuild('AT1')");
  await run("currentWorkflowBlock = null; verifyItems = []; maybeApplyWaitingQcForCompleteBuild('AT1')");
  assert.equal(requests.length, 0);
});

test('concurrent completion checks and repeated checks do not tag Waiting QC twice', async () => {
  const { context, requests, run } = builder({ quantities: [1] });
  let release;
  context.pendingQc = new Promise((resolve) => { release = resolve; });
  const first = run("verifyItems[0].scannedQty = 1; maybeApplyWaitingQcForCompleteBuild('AT1')");
  await run("maybeApplyWaitingQcForCompleteBuild('AT1')");
  assert.equal(requests.length, 1);
  release();
  await first;
  await run("maybeApplyWaitingQcForCompleteBuild('AT1')");
  assert.equal(requests.length, 1);
});
