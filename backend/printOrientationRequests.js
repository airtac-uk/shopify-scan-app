function createPrintOrientationRequestStore(db, { getDemand } = {}) {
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
    CREATE TABLE IF NOT EXISTS print_orientation_request_projects (
      shop TEXT NOT NULL,
      sku TEXT NOT NULL,
      projectId TEXT NOT NULL,
      PRIMARY KEY (shop, sku, projectId)
    );
  `);
  // Older builds could incorrectly flag native FORM poses for manual setup.
  db.transaction(() => {
    db.prepare("DELETE FROM print_orientation_requests WHERE lower(trim(driveFileName)) LIKE '%.form'").run();
    db.prepare(`DELETE FROM print_orientation_request_projects
      WHERE NOT EXISTS (SELECT 1 FROM print_orientation_requests
        WHERE print_orientation_requests.shop = print_orientation_request_projects.shop
          AND print_orientation_requests.sku = print_orientation_request_projects.sku)`).run();
  })();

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
  const readList = (shop) => db.prepare(`
    SELECT * FROM print_orientation_requests WHERE shop = ? ORDER BY createdAt, sku
  `).all(shop).map(toRequirement);
  const deleteReferences = db.prepare('DELETE FROM print_orientation_request_projects WHERE shop = ? AND sku = ?');
  const deleteRequest = (shop, sku) => {
    deleteReferences.run(shop, sku);
    return db.prepare('DELETE FROM print_orientation_requests WHERE shop = ? AND sku = ?').run(shop, sku).changes;
  };
  const prune = (shop) => {
    if (!shop || typeof getDemand !== 'function') return 0;
    return db.transaction(() => {
      const demand = getDemand({ shop });
      if (!demand || !demand.skus || !demand.projectIds) throw new Error('Print orientation demand could not be determined.');
      const skus = new Set([...demand.skus].map(normalizeSku));
      const projectIds = new Set([...demand.projectIds].map(id => String(id)));
      const referencedSkus = new Set();
      const references = db.prepare('SELECT sku, projectId FROM print_orientation_request_projects WHERE shop = ?').all(shop);
      for (const reference of references) {
        if (projectIds.has(reference.projectId)) referencedSkus.add(reference.sku);
        else db.prepare('DELETE FROM print_orientation_request_projects WHERE shop = ? AND sku = ? AND projectId = ?')
          .run(shop, reference.sku, reference.projectId);
      }
      let removed = 0;
      for (const row of db.prepare('SELECT sku FROM print_orientation_requests WHERE shop = ?').all(shop)) {
        if (!skus.has(row.sku) && !referencedSkus.has(row.sku)) removed += deleteRequest(shop, row.sku);
      }
      return removed;
    })();
  };
  const list = (shop) => {
    prune(shop);
    return readList(shop);
  };

  return {
    flagPrintOrientationRequests({ shop, requirements = [], requestedBy = null, projectId = null }) {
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
      return db.transaction(() => {
        for (const requirement of requirements) {
          const sku = normalizeSku(requirement?.sku);
          const file = requirement?.driveFile;
          if (!sku || !file?.id) continue;
          if (/\.form$/i.test(String(file.name || '').trim())) {
            deleteRequest(normalizedShop, sku);
            continue;
          }
          insert.run(normalizedShop, sku, String(file.id), String(file.name || sku),
            String(file.modifiedTime || ''), String(file.webViewLink || ''),
            requirement.status === 'stale' ? 'stale' : 'missing',
            requestedBy ? String(requestedBy) : null, now, now);
          const normalizedProjectId = String(projectId || '').trim();
          if (normalizedProjectId) db.prepare(`INSERT OR IGNORE INTO print_orientation_request_projects (shop, sku, projectId)
            VALUES (?, ?, ?)`).run(normalizedShop, sku, normalizedProjectId);
        }
        prune(normalizedShop);
        return readList(normalizedShop);
      })();
    },

    prunePrintOrientationRequests({ shop }) {
      return prune(String(shop || '').trim());
    },

    listPrintOrientationRequests({ shop }) {
      return list(String(shop || '').trim());
    },

    getPrintOrientationRequest({ shop, sku }) {
      const normalizedShop = String(shop || '').trim();
      prune(normalizedShop);
      return toRequirement(db.prepare(`
        SELECT * FROM print_orientation_requests WHERE shop = ? AND sku = ?
      `).get(normalizedShop, normalizeSku(sku)));
    },

    resolvePrintOrientationRequest({ shop, sku, expectedRequest }) {
      if (!expectedRequest) return false;
      // A newer flag may arrive while Drive is being checked. Leave it for review.
      const normalizedShop = String(shop || '').trim();
      const normalizedSku = normalizeSku(sku);
      return db.transaction(() => {
        const removed = db.prepare(`
          DELETE FROM print_orientation_requests
          WHERE shop = ? AND sku = ? AND driveFileId = ? AND driveModifiedTime = ? AND updatedAt = ?
        `).run(normalizedShop, normalizedSku, expectedRequest.driveFile.id,
          expectedRequest.driveFile.modifiedTime, expectedRequest.updatedAt).changes > 0;
        if (removed) deleteReferences.run(normalizedShop, normalizedSku);
        return removed;
      })();
    },
  };
}

module.exports = { createPrintOrientationRequestStore };
