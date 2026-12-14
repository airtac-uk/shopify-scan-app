const crypto = require('node:crypto');

const skuKey = (sku) => String(sku || '').trim().toUpperCase();
const isOverstockType = (type) => /\b(?:ADAPTER|SLS)\b/i.test(String(type || ''));
const LOCATION_FORMAT_HELP = 'Start the location with a letter and use at least three groups of letters or digits separated by dashes, e.g. A-12-B or AB-1234-CD.';
const normalizeLocation = (value) => String(value || '').trim().toUpperCase().replace(/\s*[-\u2010-\u2015\u2212]\s*/g, '-');
const isValidLocation = (value) => value.length <= 120 && /^[A-Z][A-Z0-9]*(?:-[A-Z0-9]+){2,}$/.test(value);
function locationError(message, status = 400) { const error = new Error(message); error.status = status; return error; }

function createSecondaryLocationStore(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS part_secondary_locations (
      shop TEXT NOT NULL, sku TEXT NOT NULL, location TEXT NOT NULL,
      revision INTEGER NOT NULL, updatedAt TEXT NOT NULL, updatedBy TEXT,
      syncPending INTEGER NOT NULL DEFAULT 0, syncError TEXT, syncedAt TEXT,
      sheetLocation TEXT NOT NULL DEFAULT '',
      PRIMARY KEY (shop, sku)
    );
    CREATE TABLE IF NOT EXISTS part_secondary_location_checks (
      id INTEGER PRIMARY KEY AUTOINCREMENT, shop TEXT NOT NULL, sku TEXT NOT NULL,
      location TEXT NOT NULL, outcome TEXT NOT NULL, cleared INTEGER NOT NULL,
      orderNumber TEXT, staff TEXT, createdAt TEXT NOT NULL
    );
  `);
  if (!db.prepare('PRAGMA table_info(part_secondary_locations)').all().some((column) => column.name === 'sheetLocation')) {
    db.exec("ALTER TABLE part_secondary_locations ADD COLUMN sheetLocation TEXT NOT NULL DEFAULT ''");
  }
  const readStatement = db.prepare('SELECT * FROM part_secondary_locations WHERE shop = ? AND sku = ?');
  const read = (shop, sku) => readStatement.get(shop, skuKey(sku));
  function state({ shop, sku, row, syncToSheet = false }) {
    const record = read(shop, sku);
    const useRecord = record && (!syncToSheet || record.syncPending);
    const location = String(useRecord ? record.location : row?.secondaryLocation || '').trim();
    const overstock = isOverstockType(row?.type || row?.typeRaw);
    const token = crypto.createHash('sha256').update(JSON.stringify([skuKey(sku), location, overstock, record?.revision || 0])).digest('hex');
    return { sku: skuKey(sku), location, hasSecondaryLocation: Boolean(location),
      primaryLocation: String(row?.location || '').trim(), isOverstock: overstock,
      token, syncPending: Boolean(record?.syncPending), syncError: record?.syncError || null };
  }
  function save({ shop, sku, row, location, expectedToken, staff, syncToSheet = false }) {
    return db.transaction(() => {
      const current = state({ shop, sku, row, syncToSheet });
      if (!expectedToken || expectedToken !== current.token) throw locationError('This secondary location changed. Refresh it before saving.', 409);
      if (typeof location !== 'string' || location.length > 120) throw locationError('Enter a location of up to 120 characters.');
      const next = normalizeLocation(location);
      if (!next && !current.isOverstock && current.location) throw locationError('This part has a permanent secondary location. It is kept when stock is checked.');
      if (next && next.toUpperCase() === current.primaryLocation.toUpperCase()) throw locationError('Choose a secondary location different from the main stock location.');
      if (next && !isValidLocation(next)) throw locationError(LOCATION_FORMAT_HELP);
      const record = read(shop, sku);
      db.prepare(`INSERT INTO part_secondary_locations (shop,sku,location,revision,updatedAt,updatedBy,syncPending,sheetLocation)
        VALUES (?,?,?,?,?,?,?,?) ON CONFLICT(shop,sku) DO UPDATE SET location=excluded.location,
        revision=excluded.revision,updatedAt=excluded.updatedAt,updatedBy=excluded.updatedBy,
        syncPending=excluded.syncPending,syncError=NULL,syncedAt=NULL,sheetLocation=excluded.sheetLocation`)
        .run(shop, skuKey(sku), next, (record?.revision || 0) + 1, new Date().toISOString(), staff || null, syncToSheet ? 1 : 0,
          record?.syncPending ? record.sheetLocation : String(row?.secondaryLocation || '').trim());
      return state({ shop, sku, row, syncToSheet });
    })();
  }
  return {
    getSecondaryLocation: state,
    setSecondaryLocation: save,
    commitSecondaryLocationUpdates(updates, action) {
      return db.transaction(() => {
        const result = action();
        if (result.reason) throw locationError(result.reason === 'not_complete' ? 'Only complete print jobs can be put away.' : 'Print job not found.', 409);
        if (result.alreadyPutAway) return { result, locations: [] };
        const locations = updates.map(save);
        return { result, locations };
      })();
    },
    recordSecondaryLocationCheck(args) {
      return db.transaction(() => {
        const current = state(args);
        if (!args.expectedToken || args.expectedToken !== current.token) throw locationError('This secondary location changed. Check its current location again.', 409);
        if (!current.location) throw locationError('This part no longer has a secondary location.', 409);
        if (!['found', 'not_found'].includes(args.outcome)) throw locationError('Choose whether the parts were found.');
        if (args.clear && !current.isOverstock) throw locationError('Permanent secondary locations are kept after a stock check.');
        const clear = current.isOverstock && (args.clear || args.outcome === 'not_found');
        const result = clear ? save({ ...args, location: '' }) : current;
        db.prepare(`INSERT INTO part_secondary_location_checks (shop,sku,location,outcome,cleared,orderNumber,staff,createdAt)
          VALUES (?,?,?,?,?,?,?,?)`).run(args.shop, skuKey(args.sku), current.location, args.outcome,
          clear ? 1 : 0, String(args.orderNumber || '').slice(0, 100), args.staff || null, new Date().toISOString());
        return result;
      })();
    },
    getPendingSecondaryLocationSyncs() {
      return db.prepare('SELECT * FROM part_secondary_locations WHERE syncPending = 1 ORDER BY updatedAt LIMIT 100').all();
    },
    finishSecondaryLocationSync({ shop, sku, revision, error = null, retry = true, location, sheetLocation }) {
      db.prepare(`UPDATE part_secondary_locations SET syncPending=?,syncError=?,syncedAt=?
        WHERE shop=? AND sku=? AND revision=? AND syncPending=1`).run(error && retry ? 1 : 0, error, error ? null : new Date().toISOString(), shop, skuKey(sku), revision);
      if (!error) db.prepare(`UPDATE part_secondary_locations SET sheetLocation=?
        WHERE shop=? AND sku=? AND revision>? AND syncPending=1 AND sheetLocation=?`)
        .run(location || '', shop, skuKey(sku), revision, sheetLocation || '');
    },
  };
}

module.exports = { createSecondaryLocationStore, isOverstockType, locationError, normalizeLocation, isValidLocation, LOCATION_FORMAT_HELP };
