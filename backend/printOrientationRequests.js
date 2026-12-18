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
      projectRevision INTEGER,
      PRIMARY KEY (shop, sku, projectId)
    );
  `);
  const projectReferenceColumns = db.prepare('PRAGMA table_info(print_orientation_request_projects)').all();
  if (!projectReferenceColumns.some(column => column.name === 'projectRevision')) {
    db.prepare('ALTER TABLE print_orientation_request_projects ADD COLUMN projectRevision INTEGER').run();
  }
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
  const readDemand = (shop, partFileRequirements) => {
    if (typeof getDemand !== 'function') {
      throw Object.assign(new Error('Print orientation demand could not be determined.'), { status: 503 });
    }
    const demand = getDemand({ shop, partFileRequirements });
    if (!demand || !demand.skus || !demand.projectIds || typeof demand.projectRevisions?.get !== 'function') {
      throw Object.assign(new Error('Print orientation demand could not be determined.'), { status: 503 });
    }
    return demand;
  };
  const prune = (shop, { clearSuggestions = false, partFileRequirements } = {}) => {
    if (!shop) return 0;
    if (typeof getDemand !== 'function' && !clearSuggestions) return 0;
    return db.transaction(() => {
      const demand = readDemand(shop, partFileRequirements);
      const skus = new Set([...demand.skus].map(normalizeSku));
      const projectIds = new Set([...demand.projectIds].map(id => String(id)));
      const referencedSkus = new Set();
      const references = db.prepare('SELECT sku, projectId, projectRevision FROM print_orientation_request_projects WHERE shop = ?').all(shop);
      for (const reference of references) {
        // Explicitly abandoning suggestions affects only flags with no actual
        // demand. Their references are removed by deleteRequest below.
        if (clearSuggestions) continue;
        const currentRevision = Number(demand.projectRevisions.get(reference.projectId));
        const savedRevision = Number(reference.projectRevision);
        const current = projectIds.has(reference.projectId) && reference.projectRevision != null
          && Number.isSafeInteger(currentRevision) && currentRevision > 0 && savedRevision === currentRevision;
        if (current && !demand.excludedSkus?.has(reference.sku)) referencedSkus.add(reference.sku);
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
  const list = (shop, options) => {
    prune(shop, options);
    return readList(shop);
  };

  return {
    flagPrintOrientationRequests({ shop, requirements = [], requestedBy = null, projectId = null,
      projectRevision: expectedProjectRevision = null }) {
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
        const normalizedProjectId = String(projectId || '').trim();
        const projectDemand = normalizedProjectId && typeof getDemand === 'function' ? readDemand(normalizedShop) : null;
        const projectRevision = Number(projectDemand?.projectRevisions.get(normalizedProjectId));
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
          if (normalizedProjectId && projectDemand?.projectIds.has(normalizedProjectId)
            && Number.isSafeInteger(projectRevision) && projectRevision > 0
            && (expectedProjectRevision == null || Number(expectedProjectRevision) === projectRevision)) {
            db.prepare(`INSERT INTO print_orientation_request_projects (shop, sku, projectId, projectRevision)
              VALUES (?, ?, ?, ?)
              ON CONFLICT(shop, sku, projectId) DO UPDATE SET projectRevision = excluded.projectRevision`)
              .run(normalizedShop, sku, normalizedProjectId, projectRevision);
          }
        }
        prune(normalizedShop);
        return readList(normalizedShop);
      })();
    },

    prunePrintOrientationRequests({ shop }) {
      return prune(String(shop || '').trim());
    },

    clearUnusedPrintOrientationRequests({ shop }) {
      return prune(String(shop || '').trim(), { clearSuggestions: true });
    },

    listPrintOrientationRequests({ shop, partFileRequirements }) {
      return list(String(shop || '').trim(), { partFileRequirements });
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
