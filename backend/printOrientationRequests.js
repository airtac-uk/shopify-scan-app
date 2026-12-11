function createPrintOrientationRequestStore(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS print_orientation_requests (
      shop TEXT NOT NULL,
      sku TEXT NOT NULL,
      driveFileId TEXT NOT NULL,
      driveFileName TEXT NOT NULL,
      driveModifiedTime TEXT NOT NULL,
      driveWebViewLink TEXT NOT NULL,
      status TEXT NOT NULL,
      requestedBy TEXT,
      createdAt TEXT NOT NULL,
      updatedAt TEXT NOT NULL,
      PRIMARY KEY (shop, sku)
    );
    CREATE INDEX IF NOT EXISTS idx_print_orientation_requests_shop_created
      ON print_orientation_requests (shop, createdAt, sku);
  `);
  // Older builds could incorrectly flag native FORM poses for manual setup.
  db.prepare("DELETE FROM print_orientation_requests WHERE lower(trim(driveFileName)) LIKE '%.form'").run();

  const normalizeSku = (value) => String(value || '').trim().toUpperCase();
  const toRequirement = (row) => row ? {
    sku: row.sku,
    status: row.status,
    urgent: true,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    driveFile: {
      id: row.driveFileId,
      name: row.driveFileName,
      modifiedTime: row.driveModifiedTime,
      webViewLink: row.driveWebViewLink,
    },
  } : null;
  const list = (shop) => db.prepare(`
    SELECT * FROM print_orientation_requests WHERE shop = ? ORDER BY createdAt, sku
  `).all(shop).map(toRequirement);

  return {
    flagPrintOrientationRequests({ shop, requirements = [], requestedBy = null }) {
      const normalizedShop = String(shop || '').trim();
      if (!normalizedShop) return [];
      const now = new Date().toISOString();
      const insert = db.prepare(`
        INSERT INTO print_orientation_requests
          (shop, sku, driveFileId, driveFileName, driveModifiedTime, driveWebViewLink, status, requestedBy, createdAt, updatedAt)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(shop, sku) DO UPDATE SET
          driveFileId = excluded.driveFileId,
          driveFileName = excluded.driveFileName,
          driveModifiedTime = excluded.driveModifiedTime,
          driveWebViewLink = excluded.driveWebViewLink,
          status = excluded.status,
          requestedBy = COALESCE(excluded.requestedBy, print_orientation_requests.requestedBy),
          updatedAt = excluded.updatedAt
      `);
      db.transaction(() => {
        for (const requirement of requirements) {
          const sku = normalizeSku(requirement?.sku);
          const file = requirement?.driveFile;
          if (!sku || !file?.id) continue;
          if (/\.form$/i.test(String(file.name || '').trim())) {
            db.prepare('DELETE FROM print_orientation_requests WHERE shop = ? AND sku = ?').run(normalizedShop, sku);
            continue;
          }
          insert.run(normalizedShop, sku, String(file.id), String(file.name || sku),
            String(file.modifiedTime || ''), String(file.webViewLink || ''),
            requirement.status === 'stale' ? 'stale' : 'missing',
            requestedBy ? String(requestedBy) : null, now, now);
        }
      })();
      return list(normalizedShop);
    },

    listPrintOrientationRequests({ shop }) {
      return list(String(shop || '').trim());
    },

    getPrintOrientationRequest({ shop, sku }) {
      return toRequirement(db.prepare(`
        SELECT * FROM print_orientation_requests WHERE shop = ? AND sku = ?
      `).get(String(shop || '').trim(), normalizeSku(sku)));
    },

    resolvePrintOrientationRequest({ shop, sku, expectedRequest }) {
      if (!expectedRequest) return false;
      // A newer flag may arrive while Drive is being checked. Leave it for review.
      return db.prepare(`
        DELETE FROM print_orientation_requests
        WHERE shop = ? AND sku = ? AND driveFileId = ? AND driveModifiedTime = ? AND updatedAt = ?
      `).run(String(shop || '').trim(), normalizeSku(sku), expectedRequest.driveFile.id,
        expectedRequest.driveFile.modifiedTime, expectedRequest.updatedAt).changes > 0;
    },
  };
}

module.exports = { createPrintOrientationRequestStore };
