const fetch = require('node-fetch');
const { getGoogleServiceAccessToken } = require('./preformBuildService');
const { getPickListSheetConfig, invalidatePickListSheetCache } = require('./pickListService');
const { isOverstockType } = require('./secondaryLocations');
const SCOPE = 'https://www.googleapis.com/auth/spreadsheets';
const normalize = (value) => String(value || '').trim();
const headerKey = (value) => normalize(value).toUpperCase().replace(/[^A-Z0-9]/g, '');
function columnName(index) {
  let value = index + 1, name = '';
  while (value > 0) { value -= 1; name = String.fromCharCode(65 + value % 26) + name; value = Math.floor(value / 26); }
  return name;
}

function createSecondaryLocationSheetSync({ store, getConfig = getPickListSheetConfig,
  getToken = () => getGoogleServiceAccessToken(SCOPE), fetchImpl = fetch, invalidate = invalidatePickListSheetCache } = {}) {
  let metadataCache = null, snapshotCache = null, tail = Promise.resolve();
  async function api(suffix, body) {
    const token = await getToken();
    if (!token) throw new Error('The app needs Google service-account credentials to update Secondary Location.');
    const { sheetId } = getConfig();
    const response = await fetchImpl(`https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(sheetId)}${suffix}`, {
      method: body ? 'POST' : 'GET', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    const data = await response.json();
    if (!response.ok) throw new Error(`Google Sheets ${response.status}: ${data.error?.message || 'Secondary Location could not sync.'}`);
    return data;
  }
  async function metadata() {
    if (metadataCache?.expires > Date.now()) return metadataCache;
    const data = await api('?fields=sheets.properties');
    const config = getConfig();
    const sheet = (data.sheets || []).map((entry) => entry.properties)
      .find((entry) => entry.title === config.sheetName);
    if (!sheet) throw new Error('The configured pick list tab could not be found in Google Sheets.');
    const title = `'${sheet.title.replace(/'/g, "''")}'`;
    const range = `${title}!A1:${columnName(sheet.gridProperties.columnCount - 1)}1`;
    const headers = await api(`/values/${encodeURIComponent(range)}`);
    const names = (headers.values?.[0] || []).map(headerKey);
    const skuColumn = names.indexOf('SKU'), locationColumn = names.indexOf('SECONDARYLOCATION');
    if (skuColumn < 0 || locationColumn < 0) throw new Error('The pick list needs SKU and Secondary Location column headers.');
    metadataCache = { ...sheet, title, skuColumn, locationColumn, typeColumn: names.indexOf('TYPE'), expires: Date.now() + 5000 };
    return metadataCache;
  }
  async function snapshot({ force = false } = {}) {
    if (!force && snapshotCache?.expires > Date.now()) return snapshotCache;
    const meta = await metadata();
    const ranges = [meta.skuColumn, meta.locationColumn, ...(meta.typeColumn >= 0 ? [meta.typeColumn] : [])]
      .map((column) => `${meta.title}!${columnName(column)}2:${columnName(column)}${meta.gridProperties.rowCount}`);
    const data = await api(`/values:batchGet?${new URLSearchParams(ranges.map((range) => ['ranges', range]))}`);
    const skus = data.valueRanges?.[0]?.values || [], locations = data.valueRanges?.[1]?.values || [];
    const rows = new Map();
    skus.forEach((values, index) => {
      const sku = normalize(values[0]).toUpperCase();
      if (!sku) return;
      if (!rows.has(sku)) rows.set(sku, []);
      rows.get(sku).push({ rowIndex: index + 1, location: normalize(locations[index]?.[0]), type: normalize(data.valueRanges?.[2]?.values?.[index]?.[0]) });
    });
    snapshotCache = { rows, meta, expires: Date.now() + 5000 };
    return snapshotCache;
  }
  async function readSecondaryLocations({ force = false } = {}) {
    const current = await snapshot({ force });
    return new Map([...current.rows].map(([sku, entries]) => [sku, entries.at(-1).location]));
  }
  async function readCells(ranges, meta) {
    const query = new URLSearchParams({ includeGridData: 'true', fields: 'sheets(data(startRow,startColumn,rowData(values(userEnteredValue,effectiveValue,dataValidation))))' });
    ranges.forEach((range) => query.append('ranges', range));
    const data = await api(`?${query}`);
    const cells = new Map();
    for (const sheet of data.sheets || []) for (const grid of sheet.data || []) {
      (grid.rowData || []).forEach((row, offset) => cells.set((grid.startRow || 0) + offset, {
        location: row.values?.[meta.locationColumn - (grid.startColumn || 0)] || {},
        sku: row.values?.[meta.skuColumn - (grid.startColumn || 0)] || {},
      }));
    }
    return cells;
  }
  async function performSync() {
    const pending = store.getPendingSecondaryLocationSyncs();
    if (!pending.length) return;
    try {
      metadataCache = null;
      const current = await snapshot({ force: true });
      const plans = pending.map((record) => ({ record, rows: current.rows.get(record.sku) || [] }));
      const firstColumn = columnName(Math.min(current.meta.skuColumn, current.meta.locationColumn));
      const lastColumn = columnName(Math.max(current.meta.skuColumn, current.meta.locationColumn));
      const ranges = [...new Set(plans.flatMap((plan) => plan.rows.map((row) => `${current.meta.title}!${firstColumn}${row.rowIndex + 1}:${lastColumn}${row.rowIndex + 1}`)))];
      const cells = ranges.length ? await readCells(ranges, current.meta) : new Map();
      const accepted = [], requests = [];
      for (const plan of plans) {
        const { record, rows } = plan;
        let conflict = !rows.length ? 'The SKU was removed from the sheet. Its secondary location was not overwritten.' : '';
        for (const row of rows) {
          const cell = cells.get(row.rowIndex)?.location || {};
          const skuCell = cells.get(row.rowIndex)?.sku || {};
          const actual = normalize(cell.effectiveValue?.stringValue ?? cell.effectiveValue?.numberValue ?? cell.userEnteredValue?.stringValue);
          const validation = cell.dataValidation;
          if (normalize(skuCell.effectiveValue?.stringValue ?? skuCell.userEnteredValue?.stringValue).toUpperCase() !== record.sku) conflict = 'The sheet rows moved during the update. Review the secondary location and try again.';
          else if (!record.location && !isOverstockType(row.type)) conflict = 'This part now has a permanent secondary location. The sheet location has been kept.';
          else if (cell.userEnteredValue?.formulaValue) conflict = 'Secondary Location contains a formula. Update it in the sheet.';
          else if (actual !== record.sheetLocation && actual !== record.location) conflict = 'Secondary Location was edited in the sheet. The sheet value has been kept; review the location before trying again.';
          else if (validation?.strict && record.location && (validation.condition?.type !== 'ONE_OF_LIST'
            || !(validation.condition.values || []).some((value) => value.userEnteredValue === record.location))) {
            conflict = 'The secondary location does not match the sheet’s validation rule. Update it in the sheet.';
          }
        }
        if (conflict) { store.finishSecondaryLocationSync({ ...record, error: conflict, retry: false }); continue; }
        accepted.push(record);
        rows.forEach((row) => requests.push({ updateCells: {
          range: { sheetId: current.meta.sheetId, startRowIndex: row.rowIndex, endRowIndex: row.rowIndex + 1,
            startColumnIndex: current.meta.locationColumn, endColumnIndex: current.meta.locationColumn + 1 },
          rows: [{ values: [record.location ? { userEnteredValue: { stringValue: record.location } } : {}] }], fields: 'userEnteredValue',
        } }));
      }
      if (requests.length) {
        await api(':batchUpdate', { requests });
        const verified = await readCells(ranges, current.meta);
        for (const record of accepted) {
          const rows = current.rows.get(record.sku);
          const matches = rows.every((row) => {
            const cell = verified.get(row.rowIndex)?.location || {};
            const sku = verified.get(row.rowIndex)?.sku || {};
            return normalize(cell.effectiveValue?.stringValue ?? cell.userEnteredValue?.stringValue) === record.location
              && normalize(sku.effectiveValue?.stringValue ?? sku.userEnteredValue?.stringValue).toUpperCase() === record.sku;
          });
          store.finishSecondaryLocationSync({ ...record, error: matches ? null : 'Google Sheets read-back did not confirm the secondary location.' });
        }
      }
      snapshotCache = null; invalidate();
    } catch (error) {
      metadataCache = null; snapshotCache = null;
      pending.forEach((record) => store.finishSecondaryLocationSync({ ...record, error: error.message }));
    }
  }
  function sync() {
    const next = tail.then(performSync);
    tail = next.catch(() => {});
    return next;
  }
  return { sync, readSecondaryLocations };
}
module.exports = { createSecondaryLocationSheetSync };
