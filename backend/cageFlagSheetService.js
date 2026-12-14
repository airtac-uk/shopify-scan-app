const crypto = require('node:crypto');
const fetch = require('node-fetch');
const { getGoogleServiceAccessToken } = require('./preformBuildService');
const { getPickListSheetConfig, invalidatePickListSheetCache } = require('./pickListService');

const SCOPE = 'https://www.googleapis.com/auth/spreadsheets';
const clean = value => String(value ?? '').trim();
const headerKey = value => clean(value).toUpperCase().replace(/[^A-Z0-9]/g, '');
const flag = value => /^(?:yes|true)$/i.test(clean(value));
function cageFlagError(message, status = 400) { return Object.assign(new Error(message), { status }); }
function columnName(index) {
  let number = index + 1, result = '';
  while (number > 0) { number--; result = String.fromCharCode(65 + number % 26) + result; number = Math.floor(number / 26); }
  return result;
}
function cellValue(cell) {
  const value = cell?.effectiveValue || cell?.userEnteredValue || {};
  return clean(value.stringValue ?? value.boolValue ?? value.numberValue ?? '');
}

function createCageFlagSheetService({ getConfig = getPickListSheetConfig,
  getToken = () => getGoogleServiceAccessToken(SCOPE), fetchImpl = fetch,
  invalidate = invalidatePickListSheetCache } = {}) {
  let tail = Promise.resolve();
  async function api(suffix, body) {
    const accessToken = await getToken();
    if (!accessToken) throw cageFlagError('The app needs Google service-account access to update CAGE.', 503);
    const { sheetId } = getConfig();
    const response = await fetchImpl(`https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(sheetId)}${suffix}`, {
      method: body ? 'POST' : 'GET',
      headers: { Authorization: `Bearer ${accessToken}`, 'Content-Type': 'application/json' },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    const data = await response.json();
    if (!response.ok) {
      if (/protected (?:cell|object)|edit a protected/i.test(String(data.error?.message || ''))) {
        throw cageFlagError('Google Sheet protection prevents changing CAGE. Ask the sheet owner to add the CAGE header or allow the app to edit its cells.', 403);
      }
      throw cageFlagError(`Google Sheets could not ${body ? 'save' : 'read'} CAGE (HTTP ${response.status}).`, 502);
    }
    return data;
  }
  async function metadata() {
    const config = getConfig();
    const data = await api('?fields=sheets.properties');
    const sheet = (data.sheets || []).map(entry => entry.properties).find(entry => entry.title === config.sheetName);
    if (!sheet) throw cageFlagError('The configured pick-list tab could not be found in Google Sheets.', 503);
    const title = `'${sheet.title.replace(/'/g, "''")}'`;
    const headerRange = `${title}!A1:${columnName(sheet.gridProperties.columnCount - 1)}1`;
    const headers = await api(`/values/${encodeURIComponent(headerRange)}`);
    const names = (headers.values?.[0] || []).map(headerKey);
    const cageColumns = names.map((name, index) => name === 'CAGE' ? index : -1).filter(index => index >= 0);
    if (cageColumns.length > 1) throw cageFlagError('The pick list has more than one CAGE column. Keep one CAGE column before editing it here.', 409);
    const skuColumn = names.indexOf('SKU');
    if (skuColumn < 0) throw cageFlagError('The pick list needs a SKU column.', 503);
    return { ...sheet, title, skuColumn, cageColumn: cageColumns[0] ?? names.indexOf('REQUIRESCAGE') };
  }
  async function snapshot(sku, suppliedMeta) {
    const key = clean(sku).toUpperCase();
    if (!key || key.length > 200 || /[\x00-\x1f\x7f]/.test(key)) throw cageFlagError('Select a valid SKU.');
    const meta = suppliedMeta || await metadata();
    const columns = [meta.skuColumn, ...(meta.cageColumn >= 0 ? [meta.cageColumn] : [])];
    const ranges = columns.map(column => `${meta.title}!${columnName(column)}2:${columnName(column)}${meta.gridProperties.rowCount}`);
    const data = await api(`/values:batchGet?${new URLSearchParams(ranges.map(range => ['ranges', range]))}`);
    const rows = [];
    (data.valueRanges?.[0]?.values || []).forEach((values, index) => {
      if (clean(values[0]).toUpperCase() === key) rows.push({ rowIndex: index + 1, raw: clean(data.valueRanges?.[1]?.values?.[index]?.[0]) });
    });
    if (!rows.length) throw cageFlagError('SKU not found in the pick list.', 404);
    const token = crypto.createHash('sha256').update(JSON.stringify([key, meta.sheetId, meta.cageColumn, rows])).digest('hex');
    return { sku: key, requiresCage: flag(rows.at(-1).raw), token, rows, meta };
  }
  const publicState = current => ({ sku: current.sku, requiresCage: current.requiresCage, token: current.token });
  async function ensureColumn(meta) {
    if (meta.cageColumn >= 0) return meta;
    // Append a new column after the grid, preserving any unlabeled data columns.
    await api(':batchUpdate', { requests: [
      { appendDimension: { sheetId: meta.sheetId, dimension: 'COLUMNS', length: 1 } },
      { updateCells: { range: { sheetId: meta.sheetId, startRowIndex: 0, endRowIndex: 1,
        startColumnIndex: meta.gridProperties.columnCount, endColumnIndex: meta.gridProperties.columnCount + 1 },
      rows: [{ values: [{ userEnteredValue: { stringValue: 'CAGE' } }] }], fields: 'userEnteredValue' } },
    ] });
    invalidate();
    const fresh = await metadata();
    if (fresh.cageColumn < 0) throw cageFlagError('Google Sheets did not confirm the new CAGE column.', 502);
    return fresh;
  }
  function writeValue(cell, requiresCage) {
    if (cell.userEnteredValue?.formulaValue) throw cageFlagError('CAGE contains a formula. Change that cell in the Google Sheet.', 409);
    const validation = cell.dataValidation;
    const condition = validation?.condition;
    const desired = requiresCage ? 'Yes' : 'No';
    if (condition?.type === 'BOOLEAN' && !condition.values?.length) return { boolValue: requiresCage };
    if (condition?.type === 'ONE_OF_LIST' || condition?.type === 'BOOLEAN') {
      const matching = (condition.values || []).map(value => value.userEnteredValue)
        .find(value => requiresCage ? /^(?:yes|true)$/i.test(clean(value)) : /^(?:no|false)$/i.test(clean(value)));
      if (matching != null) return { stringValue: matching };
      if (validation.strict || condition.type === 'BOOLEAN') throw cageFlagError('CAGE does not accept Yes/No with its current validation rule. Update the cell in the Google Sheet.', 409);
    } else if (validation?.strict) {
      throw cageFlagError('CAGE has a validation rule that cannot be changed here. Update the cell in the Google Sheet.', 409);
    }
    return { stringValue: desired };
  }
  async function setNow({ sku, requiresCage, expectedToken }) {
    if (typeof requiresCage !== 'boolean' || !/^[0-9a-f]{64}$/.test(expectedToken || '')) throw cageFlagError('Read the current CAGE flag before changing it.');
    let current = await snapshot(sku);
    if (current.token !== expectedToken) throw cageFlagError('CAGE changed in the sheet. Refresh this part before changing it.', 409);
    if (current.meta.cageColumn < 0) current = await snapshot(sku, await ensureColumn(current.meta));
    const meta = current.meta;
    const first = columnName(Math.min(meta.skuColumn, meta.cageColumn));
    const last = columnName(Math.max(meta.skuColumn, meta.cageColumn));
    const query = new URLSearchParams({ includeGridData: 'true', fields: 'sheets(data(startRow,startColumn,rowData(values(userEnteredValue,effectiveValue,dataValidation))))' });
    current.rows.forEach(row => query.append('ranges', `${meta.title}!${first}${row.rowIndex + 1}:${last}${row.rowIndex + 1}`));
    const grid = await api(`?${query}`);
    const cells = new Map();
    for (const sheet of grid.sheets || []) for (const block of sheet.data || []) {
      (block.rowData || []).forEach((row, index) => cells.set((block.startRow || 0) + index, {
        sku: row.values?.[meta.skuColumn - (block.startColumn || 0)] || {},
        cage: row.values?.[meta.cageColumn - (block.startColumn || 0)] || {},
      }));
    }
    const requests = current.rows.map(row => {
      const cell = cells.get(row.rowIndex);
      if (!cell || cellValue(cell.sku).toUpperCase() !== current.sku || cellValue(cell.cage) !== row.raw) {
        throw cageFlagError('The sheet rows or CAGE values changed during the update. Refresh this part and try again.', 409);
      }
      return { updateCells: { range: { sheetId: meta.sheetId, startRowIndex: row.rowIndex, endRowIndex: row.rowIndex + 1,
        startColumnIndex: meta.cageColumn, endColumnIndex: meta.cageColumn + 1 },
      rows: [{ values: [{ userEnteredValue: writeValue(cell.cage, requiresCage) }] }], fields: 'userEnteredValue' } };
    });
    try { await api(':batchUpdate', { requests }); }
    finally { invalidate(); }
    const verified = await snapshot(sku);
    if (verified.rows.length !== current.rows.length || verified.rows.some(row => flag(row.raw) !== requiresCage)) {
      throw cageFlagError('Google Sheets did not confirm the CAGE change. Refresh this part to see the current sheet value.', 502);
    }
    return publicState(verified);
  }
  return {
    read: async ({ sku }) => publicState(await snapshot(sku)),
    set(args) { const next = tail.then(() => setNow(args)); tail = next.catch(() => {}); return next; },
    ensureColumn() {
      const next = tail.then(async () => {
        const previous = await metadata();
        const meta = await ensureColumn(previous);
        return { column: columnName(meta.cageColumn), created: previous.cageColumn < 0 };
      });
      tail = next.catch(() => {});
      return next;
    },
  };
}
module.exports = { createCageFlagSheetService };
