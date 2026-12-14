const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { createRequire } = require('node:module');
const { createCageFlagSheetService } = require('../cageFlagSheetService');
const { createCageFlagRouter } = require('../cageFlagRoutes');
const { buildPrintQueueItemsForCatalogSku, buildPrintCatalogFromSheet, applySheetPackingFlags, canCageSheetRow } = require('../printQueueService');
const clone = value => JSON.parse(JSON.stringify(value));

const cell = value => value === '' ? {} : {
  userEnteredValue: typeof value === 'boolean' ? { boolValue: value } : { stringValue: value },
  effectiveValue: typeof value === 'boolean' ? { boolValue: value } : { stringValue: value },
};
const valueOf = entry => {
  const value = entry?.effectiveValue || entry?.userEnteredValue || {};
  return value.stringValue ?? value.boolValue ?? value.numberValue ?? '';
};
function columnIndex(name) { return [...name].reduce((sum, char) => sum * 26 + char.charCodeAt(0) - 64, 0) - 1; }
function sheetFixture() {
  const state = { headers: ['SKU', 'REWORK', 'Location', 'CAGE'], columns: 6, writes: [], invalidations: 0,
    rows: [['A', 'Yes', 'A-01-01', 'No'], ['B', 'No', 'B-02-02', 'Yes'], ['A', 'No', 'A-03-03', 'No']].map(row => row.map(cell)) };
  const fetchImpl = async (url, options) => {
    const parsed = new URL(url); let data;
    assert.equal(options.headers.Authorization, 'Bearer fixture-token');
    if (parsed.pathname.endsWith(':batchUpdate')) {
      if (state.protected) return { ok: false, status: 400,
        json: async () => ({ error: { message: 'Invalid requests[0].appendDimension: You are trying to edit a protected cell or object.' } }) };
      if (state.failWrite) return { ok: false, status: 503, json: async () => ({}) };
      const body = JSON.parse(options.body); state.writes.push(body);
      for (const request of body.requests) {
        if (request.appendDimension) { state.columns += request.appendDimension.length; continue; }
        const change = request.updateCells, range = change.range;
        assert.equal(change.fields, 'userEnteredValue');
        assert.equal(range.endColumnIndex - range.startColumnIndex, 1);
        assert.equal(range.endRowIndex - range.startRowIndex, 1);
        const next = change.rows[0].values[0].userEnteredValue;
        const value = next.stringValue ?? next.boolValue;
        if (range.startRowIndex === 0) state.headers[range.startColumnIndex] = value;
        else state.rows[range.startRowIndex - 1][range.startColumnIndex] = cell(value);
      }
      if (state.afterWrite) state.afterWrite();
      data = {};
    } else if (parsed.pathname.endsWith('/values:batchGet')) {
      data = { valueRanges: parsed.searchParams.getAll('ranges').map(range => {
        const column = columnIndex(range.match(/!([A-Z]+)2:/)[1]);
        return { values: state.rows.map(row => { const value = valueOf(row[column]); return value === '' ? [] : [value]; }) };
      }) };
    } else if (parsed.pathname.includes('/values/')) data = { values: [state.headers] };
    else if (parsed.searchParams.has('includeGridData')) {
      state.beforeGrid?.();
      data = { sheets: [{ data: parsed.searchParams.getAll('ranges').map(range => {
        const [, first, rowNumber, last] = range.match(/!([A-Z]+)(\d+):([A-Z]+)\d+$/);
        const start = columnIndex(first), end = columnIndex(last);
        return { startRow: Number(rowNumber) - 1, startColumn: start,
          rowData: [{ values: Array.from({ length: end - start + 1 }, (_, index) => clone(state.rows[Number(rowNumber) - 2][start + index] || {})) }] };
      }) }] };
    } else data = { sheets: [{ properties: { sheetId: 0, title: 'Pick List', gridProperties: { rowCount: 20, columnCount: state.columns } } }] };
    return { ok: true, status: 200, json: async () => data };
  };
  const service = createCageFlagSheetService({ fetchImpl, getToken: async () => 'fixture-token',
    getConfig: () => ({ sheetId: 'sheet', sheetName: 'Pick List' }), invalidate: () => { state.invalidations++; } });
  const save = async (sku, requiresCage) => {
    const before = await service.read({ sku });
    return service.set({ sku, requiresCage, expectedToken: before.token });
  };
  return { state, service, save };
}

test('CAGE writes only matching SKU cage cells, including duplicates, then reads the Sheet back', async () => {
  const f = sheetFixture();
  const before = clone(f.state.rows);
  const saved = await f.save(' a ', true);
  assert.equal(saved.requiresCage, true);
  assert.equal(f.state.writes.length, 1);
  assert.deepEqual(f.state.writes[0].requests.map(request => request.updateCells.range), [
    { sheetId: 0, startRowIndex: 1, endRowIndex: 2, startColumnIndex: 3, endColumnIndex: 4 },
    { sheetId: 0, startRowIndex: 3, endRowIndex: 4, startColumnIndex: 3, endColumnIndex: 4 },
  ]);
  for (let index = 0; index < f.state.rows.length; index++) {
    assert.deepEqual(f.state.rows[index].slice(0, 3), before[index].slice(0, 3));
  }
  assert.deepEqual(f.state.rows[1], before[1]);
  assert.equal(f.state.invalidations, 1);
  f.state.rows[2][3] = cell('No');
  assert.equal((await f.service.read({ sku: 'A' })).requiresCage, false, 'a manual Sheet edit remains authoritative');
});

test('CAGE creates only a new appended header column when missing, preserving unlabeled data', async () => {
  const f = sheetFixture(); f.state.headers[3] = '';
  f.state.rows[0][5] = cell('unlabeled data');
  const original = clone(f.state.rows[0]);
  await f.save('A', true);
  assert.equal(f.state.headers[6], 'CAGE'); assert.equal(f.state.columns, 7);
  assert.deepEqual(clone(f.state.rows[0].slice(0, 6)), original);
  assert.deepEqual(f.state.writes[0].requests[0], { appendDimension: { sheetId: 0, dimension: 'COLUMNS', length: 1 } });
  assert.equal(valueOf(f.state.rows[0][6]), 'Yes');
});

test('CAGE header provisioning is idempotent and does not change any part flags', async () => {
  const f = sheetFixture(); f.state.headers[3] = '';
  const before = clone(f.state.rows);
  assert.deepEqual(await f.service.ensureColumn(), { column: 'G', created: true });
  assert.deepEqual(await f.service.ensureColumn(), { column: 'G', created: false });
  assert.deepEqual(f.state.rows, before);
  assert.equal(f.state.writes.length, 1);
  assert.equal(f.state.writes[0].requests[1].updateCells.range.startRowIndex, 0);
});

test('manual changes and moved SKU rows reject stale writes before any cell is changed', async () => {
  const f = sheetFixture(); const read = await f.service.read({ sku: 'A' });
  f.state.rows[0][3] = cell('Yes');
  await assert.rejects(f.service.set({ sku: 'A', requiresCage: true, expectedToken: read.token }), error => error.status === 409);
  assert.equal(f.state.writes.length, 0);
  f.state.beforeGrid = () => { f.state.rows[0][0] = cell('OTHER'); };
  await assert.rejects(f.save('A', true), /sheet rows or CAGE values changed/i);
  assert.equal(f.state.writes.length, 0);
});

test('CAGE preserves formulas and validation rules, and supports checkbox cells', async () => {
  const f = sheetFixture();
  f.state.rows[0][3].userEnteredValue = { formulaValue: '=FALSE()' };
  await assert.rejects(f.save('A', true), /formula/);
  assert.equal(f.state.writes.length, 0);
  f.state.rows[0][3] = { ...cell('No'), dataValidation: { strict: true, condition: { type: 'ONE_OF_LIST', values: [{ userEnteredValue: 'ALLOWED' }] } } };
  await assert.rejects(f.save('A', true), /validation/);
  f.state.rows[0][3] = { ...cell(false), dataValidation: { strict: true, condition: { type: 'BOOLEAN' } } };
  f.state.rows[2][3] = { ...cell(false), dataValidation: { strict: true, condition: { type: 'BOOLEAN' } } };
  assert.equal((await f.save('A', true)).requiresCage, true);
  assert.deepEqual(f.state.writes[0].requests[0].updateCells.rows[0].values[0], { userEnteredValue: { boolValue: true } });
});

test('failed Sheet writes and failed read-back do not report a successful toggle', async () => {
  const f = sheetFixture(); f.state.failWrite = true;
  await assert.rejects(f.save('A', true), /HTTP 503/);
  assert.equal((await f.service.read({ sku: 'A' })).requiresCage, false);
  f.state.failWrite = false; f.state.afterWrite = () => { f.state.rows[2][3] = cell('No'); };
  await assert.rejects(f.save('A', true), /did not confirm/);
  assert.equal((await f.service.read({ sku: 'A' })).requiresCage, false);
});

test('CAGE rejects unknown SKUs, non-boolean requests and ambiguous duplicate columns', async () => {
  const f = sheetFixture();
  await assert.rejects(f.service.read({ sku: 'missing' }), error => error.status === 404);
  await assert.rejects(f.service.set({ sku: 'A', requiresCage: 'Yes', expectedToken: 'a'.repeat(64) }), /Read the current/);
  f.state.headers.push('CAGE');
  await assert.rejects(f.service.read({ sku: 'A' }), /more than one CAGE/);
  assert.equal(f.state.writes.length, 0);
});

for (const creatingHeader of [false, true]) {
  test(`protected ${creatingHeader ? 'headers' : 'CAGE cells'} return an actionable permission error without changing the Sheet`, async () => {
    const f = sheetFixture(); f.state.protected = true;
    if (creatingHeader) f.state.headers[3] = '';
    const before = clone(f.state.rows);
    await assert.rejects(creatingHeader ? f.service.ensureColumn() : f.save('A', true), error => {
      assert.equal(error.status, 403);
      assert.match(error.message, /sheet owner/i);
      assert.match(error.message, /CAGE header/i);
      assert.doesNotMatch(error.message, /Invalid requests/);
      return true;
    });
    assert.equal(f.state.writes.length, 0);
    assert.deepEqual(f.state.rows, before);
  });
}

function pickListWithFetch(fetchImpl, globals = {}) {
  const localRequire = createRequire(path.join(__dirname, '../pickListService.js'));
  const context = vm.createContext({ process: { env: {} }, module: { exports: {} }, console,
    require: name => name === 'node-fetch' ? fetchImpl : localRequire(name), ...globals,
  });
  vm.runInContext(fs.readFileSync(path.join(__dirname, '../pickListService.js'), 'utf8'), context);
  return context.module.exports;
}

async function parseSheet(headers, values) {
  const service = pickListWithFetch(async () => ({ ok: true, text: async () => JSON.stringify({ table: {
    cols: headers.map(label => ({ label })), rows: values.map(row => ({ c: row.map(v => ({ v })) })),
  } }) }));
  return { service, sheet: await service.fetchPickListSheet() };
}

function cachedSheetFixture() {
  const state = { value: 'No', calls: [], fail: false, pauseNext: false, release: null };
  const cachedResponses = new Map();
  const service = pickListWithFetch(async url => {
    state.calls.push(url);
    if (state.fail) return { ok: false, status: 503 };
    // Model a GViz response cache which ignores the new Sheet value until
    // its URL changes, independently of the app's own five-minute cache.
    const requested = new URL(url).searchParams.has('_')
      ? (cachedResponses.has(url) ? cachedResponses.get(url) : state.value) : 'No';
    cachedResponses.set(url, requested);
    if (state.pauseNext) {
      state.pauseNext = false;
      await new Promise(resolve => { state.release = resolve; });
    }
    return { ok: true, text: async () => JSON.stringify({ table: {
      cols: ['SKU', 'TYPE', 'CAGE'].map(label => ({ label })),
      rows: [{ c: ['A', 'SLS', requested].map(v => ({ v })) }],
    } }) };
  }, { Date: class extends Date { static now() { return 1700000000000; } } });
  return { state, service };
}

test('a CAGE cache invalidation refreshes GViz at the source before returning to normal cached reads', async () => {
  const f = cachedSheetFixture();
  assert.equal((await f.service.fetchPickListSheet()).skuMap.get('A').cage, 'No');
  assert.equal(new URL(f.state.calls[0]).searchParams.has('_'), false);
  f.state.value = 'Yes'; f.service.invalidatePickListSheetCache();
  const fresh = await f.service.fetchPickListSheet();
  assert.equal(fresh.skuMap.get('A').cage, 'Yes');
  assert.equal(new URL(f.state.calls[1]).searchParams.has('_'), true);
  assert.equal(await f.service.fetchPickListSheet(), fresh);
  assert.equal(f.state.calls.length, 2);
});

test('a failed source refresh leaves the CAGE invalidation pending for the next request', async () => {
  const f = cachedSheetFixture(); await f.service.fetchPickListSheet();
  f.state.value = 'Yes'; f.service.invalidatePickListSheetCache(); f.state.fail = true;
  await assert.rejects(f.service.fetchPickListSheet(), /Failed to load pick list sheet/);
  const failedCalls = f.state.calls.length; f.state.fail = false;
  assert.equal((await f.service.fetchPickListSheet()).skuMap.get('A').cage, 'Yes');
  assert.equal(new URL(f.state.calls.at(-1)).searchParams.has('_'), true);
  assert.equal(f.state.calls.length, failedCalls + 1);
});

for (const newerFinishesFirst of [false, true]) {
  test(`an older in-flight fetch cannot consume a later CAGE invalidation (${newerFinishesFirst ? 'newer' : 'older'} response first)`, async () => {
    const f = cachedSheetFixture(); await f.service.fetchPickListSheet();
    f.state.value = 'Yes'; f.service.invalidatePickListSheetCache(); f.state.pauseNext = true;
    const oldRequest = f.service.fetchPickListSheet();
    assert.equal(typeof f.state.release, 'function');
    f.state.value = 'No'; f.service.invalidatePickListSheetCache();
    let current;
    if (newerFinishesFirst) current = await f.service.fetchPickListSheet();
    f.state.release(); assert.equal((await oldRequest).skuMap.get('A').cage, 'Yes');
    if (!newerFinishesFirst) current = await f.service.fetchPickListSheet();
    assert.equal(current.skuMap.get('A').cage, 'No');
    const calls = f.state.calls.length;
    assert.equal(await f.service.fetchPickListSheet(), current);
    assert.equal(f.state.calls.length, calls);
    assert.notEqual(f.state.calls[1], f.state.calls[2], 'separate invalidations need distinct source URLs even in the same millisecond');
    assert.equal(new URL(f.state.calls.at(-1)).searchParams.has('_'), true);
  });
}

test('CAGE sheet header and Yes/No flags reach print parents, sub-SKUs, picking and Part Explorer', async () => {
  const { service, sheet } = await parseSheet(['SKU', 'TYPE', 'PICK', 'PL1', ' Cage ', 'REWORK'], [
    ['A', 'Adapter', 'RACKED', 'B', ' yEs ', 'No'], ['B', 'SLS', 'RACKED', '', 'No', 'Yes'],
  ]);
  const skuMap = new Map(sheet.skuMap);
  const [item] = buildPrintQueueItemsForCatalogSku({ skuMap, sku: 'A' });
  assert.equal(item.requiresCage, true); assert.equal(item.childItems[0].requiresCage, false);
  assert.equal(item.childItems[0].isRework, true);
  assert.equal(buildPrintCatalogFromSheet({ skuMap }).find(part => part.sku === 'A').requiresCage, true);
  assert.equal(service.buildPutAwaySkuLookup({ skuMap: sheet.skuMap, sku: 'A' }).requiresCage, true);
  assert.equal(service.buildPartExplorerCatalogFromSheet({ skuMap: sheet.skuMap }).find(part => part.sku === 'A').requiresCage, true);
  const pick = service.buildPickListForOrder({ skuMap: sheet.skuMap, lineItems: [{ sku: 'A', quantity: 1 }] });
  assert.equal(pick.lineItems[0].ownPickRow.requiresCage, true);
  const original = [{ sku: 'A', requiresCage: false, childItems: [{ sku: 'B', requiresCage: true }] }];
  const refreshed = applySheetPackingFlags({ items: original, skuMap });
  assert.equal(refreshed[0].requiresCage, true); assert.equal(refreshed[0].childItems[0].requiresCage, false);
  assert.equal(original[0].requiresCage, false);
});

test('Requires Cage alias and checkbox values are supported, with CAGE preferred when both exist', async () => {
  const alias = await parseSheet(['SKU', 'TYPE', 'Requires Cage'], [['A', 'SLS', true]]);
  assert.equal(canCageSheetRow(alias.sheet.skuMap.get('A')), true);
  const explicit = await parseSheet(['SKU', 'TYPE', 'Requires Cage', 'CAGE'], [['A', 'SLS', 'Yes', 'No']]);
  assert.equal(canCageSheetRow(explicit.sheet.skuMap.get('A')), false);
  for (const value of ['', 'No', '0', '1', 'false']) assert.equal(canCageSheetRow({ cage: value }), false);
});

test('CAGE API requires authentication and an operator for writes', async () => {
  const calls = [];
  const router = createCageFlagRouter({
    resolveAuth(req, res, options) { calls.push(options); if (!req.auth) { res.status(401).json({ success: false }); return null; } return req.auth; },
    service: { read: async args => ({ ...args, requiresCage: false, token: 'x' }), set: async args => ({ sku: args.sku, requiresCage: args.requiresCage }) },
  });
  async function invoke(method, auth, body = {}) {
    const route = router.stack.find(layer => layer.route?.methods[method]);
    const result = { status: 200 }; const res = { status(value) { result.status = value; return this; }, json(data) { result.data = data; }, setHeader() {} };
    await route.route.stack[0].handle({ auth, params: { sku: 'A' }, body }, res); return result;
  }
  assert.equal((await invoke('get', null)).status, 401);
  assert.equal((await invoke('get', { shop: 'test' })).data.cage.requiresCage, false);
  assert.equal((await invoke('post', { shop: 'test', userId: 'operator' }, { requiresCage: true, token: 'x' })).data.cage.requiresCage, true);
  assert.deepEqual(calls, [{ requireUser: false }, { requireUser: false }, { requireUser: true }]);
});

function explorerFixture(fetchImpl) {
  const statuses = [], item = { sku: 'A', requiresCage: false };
  const context = vm.createContext({ console, URL, setTimeout, clearTimeout,
    window: { addEventListener() {} }, document: { addEventListener() {} }, fetch: fetchImpl,
  });
  vm.runInContext(fs.readFileSync(path.join(__dirname, '../../frontend/public/js/putting-away.js'), 'utf8'), context);
  context.renderScannedItems = () => {}; context.renderPartExplorerCatalog = () => {};
  context.setStatus = (message, type) => statuses.push({ message, type }); context.item = item;
  vm.runInContext('scannedItems.set("A",{item});partExplorerCatalogItems=[item]', context);
  return { context, item, statuses };
}
const response = (cage, ok = true) => ({ ok, json: async () => ok ? { success: true, cage } : { success: false, error: 'Network failed' } });

test('Part Explorer refreshes a changed sheet value without overwriting it from stale UI state', async () => {
  const calls = [];
  const f = explorerFixture(async (url, options) => { calls.push(options); return response({ sku: 'A', requiresCage: true, token: 'a'.repeat(64) }); });
  await f.context.changeCageFlag(f.item, true);
  assert.equal(calls.length, 1); assert.equal(calls[0].method, undefined);
  assert.equal(f.item.requiresCage, true); assert.match(f.statuses.at(-1).message, /changed in the Google Sheet/);
});

test('Part Explorer re-reads the source after a failed save response instead of assuming rollback', async () => {
  const calls = [];
  const f = explorerFixture(async (url, options) => {
    calls.push(options.method || 'GET');
    return options.method === 'POST' ? response(null, false) : response({ sku: 'A', requiresCage: calls.length > 1, token: 'a'.repeat(64) });
  });
  await f.context.changeCageFlag(f.item, true);
  assert.deepEqual(calls, ['GET', 'POST', 'GET']);
  assert.equal(f.item.requiresCage, true); assert.equal(f.statuses.at(-1).type, 'error');
  assert.equal(vm.runInContext('pendingCageFlags.size', f.context), 0);
});
