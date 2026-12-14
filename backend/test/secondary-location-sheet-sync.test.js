const test = require('node:test');
const assert = require('node:assert/strict');
const Database = require('better-sqlite3');
const { createSecondaryLocationStore } = require('../secondaryLocations');
const { createSecondaryLocationSheetSync } = require('../secondaryLocationSheetSync');

function fixture(t) {
  const db = new Database(':memory:'); t.after(() => db.close());
  const store = createSecondaryLocationStore(db);
  const rows = [{ sku: 'A', type: 'Adapter', location: 'RACK 4' }, { sku: 'S', type: 'SLS', location: '' }];
  const state = { writes: [], failWrite: false, formula: false, validation: false };
  const cell = (value) => value ? { userEnteredValue: { stringValue: value }, effectiveValue: { stringValue: value } } : {};
  const fetchImpl = async (url, options) => {
    const parsed = new URL(url);
    let data;
    if (parsed.pathname.endsWith(':batchUpdate')) {
      if (state.failWrite) return { ok: false, status: 503, json: async () => ({ error: { message: 'Temporary Sheets failure' } }) };
      const body = JSON.parse(options.body); state.writes.push(body);
      for (const request of body.requests) {
        const update = request.updateCells;
        assert.equal(update.range.startColumnIndex, 22); assert.equal(update.range.endColumnIndex, 23);
        assert.equal(update.range.endRowIndex - update.range.startRowIndex, 1);
        assert.equal(update.fields, 'userEnteredValue');
        rows[update.range.startRowIndex - 1].location = update.rows[0].values[0].userEnteredValue?.stringValue || '';
      }
      data = {};
    } else if (parsed.pathname.includes('/values/') && !parsed.pathname.includes('batchGet')) {
      const headers = Array(26).fill(''); headers[0] = 'SKU'; headers[20] = 'TYPE'; headers[22] = 'Secondary Location';
      data = { values: [headers] };
    } else if (parsed.pathname.endsWith('/values:batchGet')) {
      data = { valueRanges: [
        { values: rows.map((row) => [row.sku]) }, { values: rows.map((row) => [row.location]) }, { values: rows.map((row) => [row.type]) },
      ] };
    } else if (parsed.searchParams.has('includeGridData')) {
      data = { sheets: [{ data: parsed.searchParams.getAll('ranges').map((range) => {
        const rowNumber = Number(range.match(/!A(\d+)/)[1]);
        const row = rows[rowNumber - 2]; const values = Array.from({ length: 23 }, () => ({}));
        values[0] = cell(row.sku); values[22] = cell(row.location);
        if (state.formula) values[22].userEnteredValue = { formulaValue: '=A1' };
        if (state.validation) values[22].dataValidation = { strict: true, condition: { type: 'ONE_OF_LIST', values: [{ userEnteredValue: 'ALLOWED' }] } };
        return { startRow: rowNumber - 1, startColumn: 0, rowData: [{ values }] };
      }) }] };
    } else data = { sheets: [{ properties: { sheetId: 0, title: 'PICK LIST BY SKU', gridProperties: { rowCount: 20, columnCount: 26 } } }] };
    return { ok: true, status: 200, json: async () => data };
  };
  const syncer = createSecondaryLocationSheetSync({ store, fetchImpl, getToken: async () => 'fixture-token',
    getConfig: () => ({ sheetId: 'sheet', sheetName: 'PICK LIST BY SKU' }), invalidate() {} });
  const args = (sku) => ({ shop: 'shop', sku, row: { type: rows.find((row) => row.sku === sku).type,
    secondaryLocation: rows.find((row) => row.sku === sku).location }, syncToSheet: true });
  const save = (sku, location) => store.setSecondaryLocation({ ...args(sku), location,
    expectedToken: store.getSecondaryLocation(args(sku)).token, staff: 'operator' });
  return { db, store, rows, state, syncer, args, save };
}

test('writes only matching SKU Secondary Location cells and verifies before accepting the sheet as truth', async (t) => {
  const f = fixture(t);
  f.save('A', 'R-08-A');
  await f.syncer.sync();
  assert.equal(f.rows[0].location, 'R-08-A');
  assert.equal(f.store.getPendingSecondaryLocationSyncs().length, 0);
  f.rows[0].location = 'MANUAL SHEET EDIT';
  const source = await f.syncer.readSecondaryLocations({ force: true });
  const effective = f.store.getSecondaryLocation({ ...f.args('A'), row: { type: 'Adapter', secondaryLocation: source.get('A') } });
  assert.equal(effective.location, 'MANUAL SHEET EDIT');
  assert.equal(f.state.writes.length, 1);
});

test('clearing exhausted overstock empties its sheet cell without changing its main location or other columns', async (t) => {
  const f = fixture(t); f.save('A', ''); await f.syncer.sync();
  assert.equal(f.rows[0].location, '');
  assert.deepEqual(f.state.writes[0].requests[0].updateCells.rows, [{ values: [{}] }]);
});

test('requesting missing parts clears overstock in the app and the Google Sheet without a clear checkbox', async (t) => {
  const f = fixture(t);
  const args = f.args('A');
  f.store.recordSecondaryLocationCheck({ ...args, expectedToken: f.store.getSecondaryLocation(args).token,
    outcome: 'not_found', clear: false, orderNumber: '#AT12345', staff: 'operator' });
  assert.equal(f.store.getSecondaryLocation(args).location, '');
  await f.syncer.sync();
  assert.equal(f.rows[0].location, '');
  assert.equal(f.store.getPendingSecondaryLocationSyncs().length, 0);
});

test('temporary sync failures remain durable and are retried', async (t) => {
  const f = fixture(t); f.save('A', 'R-08-A'); f.state.failWrite = true;
  await f.syncer.sync();
  assert.equal(f.store.getPendingSecondaryLocationSyncs().length, 1);
  assert.equal(f.store.getSecondaryLocation(f.args('A')).location, 'R-08-A');
  f.state.failWrite = false; await f.syncer.sync();
  assert.equal(f.rows[0].location, 'R-08-A'); assert.equal(f.store.getPendingSecondaryLocationSyncs().length, 0);
});

test('a manual sheet edit wins over an unsynced app update', async (t) => {
  const f = fixture(t); f.save('A', 'R-08-A'); f.rows[0].location = 'MANUAL';
  await f.syncer.sync();
  assert.equal(f.rows[0].location, 'MANUAL'); assert.equal(f.state.writes.length, 0);
  assert.equal(f.store.getPendingSecondaryLocationSyncs().length, 0);
  assert.equal(f.store.getSecondaryLocation(f.args('A')).location, 'MANUAL');
});

test('formula cells, validation constraints and a newly permanent type are preserved', async (t) => {
  const f = fixture(t); f.save('A', 'R-08-A'); f.state.formula = true;
  await f.syncer.sync(); assert.equal(f.state.writes.length, 0);
  f.state.formula = false; f.state.validation = true; f.save('A', 'R-09-A');
  await f.syncer.sync(); assert.equal(f.state.writes.length, 0);
  f.state.validation = false; f.save('A', ''); f.rows[0].type = 'Fixing';
  await f.syncer.sync(); assert.equal(f.state.writes.length, 0); assert.equal(f.rows[0].location, 'RACK 4');
});
