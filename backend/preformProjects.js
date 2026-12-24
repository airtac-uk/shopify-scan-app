const FULL_HEIGHT_RATIO = 0.9;
const MIN_PACKING_DENSITY = 0.2;
const IDEAL_PACKING_DENSITY = 0.3;
const { syncPreformOverstockQueue } = require('./preformOverstockQueue');
const { getPreformReviewStatus, makePreformReviewError } = require('./preformReviewStatus');
const { hasPreformBuildCages, isPreformBuildPackingVerified } = require('./preformPackingValidation');
const { preformBuildName, preformProjectName } = require('./preformBuildNames');

function getBuildReadiness(build) {
  const heightRatio = Number(build.heightRatio) || 0;
  const density = Number(build.massPackingDensity ?? build.buildDensity) || 0;
  return {
    heightRatio, density,
    minimumHeightRatio: FULL_HEIGHT_RATIO,
    minimumDensity: MIN_PACKING_DENSITY,
    idealDensity: IDEAL_PACKING_DENSITY,
    eligible: heightRatio >= FULL_HEIGHT_RATIO && density >= MIN_PACKING_DENSITY,
  };
}

function getReleasedQueueItemIds(manifest) {
  const pending = new Set();
  const released = new Set();
  for (const build of manifest.preformBuilds || []) {
    for (const part of build.parts || []) {
      for (const id of part.queueItemIds || []) (build.releasedAt ? released : pending).add(Number(id));
    }
  }
  for (const issue of [...(manifest.missingFiles || []), ...(manifest.skippedCustomItems || [])]) {
    let ids = issue.queueItemIds;
    if (!Array.isArray(ids)) {
      const sku = String(issue.sku || '').trim().toUpperCase();
      const sources = manifest.sourceQueueItems || [];
      ids = sources.filter((item) => sku
        ? [item, ...(item.childItems || [])].some((part) => String(part.sku || '').trim().toUpperCase() === sku)
        : item.sourceType === 'custom' && (issue.customFileUrl
          ? item.customFileUrl === issue.customFileUrl
          : Boolean(issue.title) && [item.title, item.customFileName].includes(issue.title))).map((item) => item.id);
      // Older warnings without source metadata cannot prove a queue card is
      // complete. They still do not prevent exporting the available builds.
      if (!ids.length && (!sources.length || (!sku && !issue.title && !issue.customFileUrl))) ids = [...released];
    }
    ids.forEach((id) => pending.add(Number(id)));
  }
  return [...released].filter((id) => !pending.has(id));
}

// A reservation can include missing files, or a top-up that only fitted
// some copies. Count actual jobs across the entire project. A supplied FORM
// cage is one job, irrespective of the number of models inside its frame.
function packedQueueCards(manifest) {
  // The build service also uses this module for readiness and error handling.
  const { getRequiredPreformCopies } = require('./preformBuildService');
  const builds = manifest.preformBuilds.map(build => {
    const individual = Boolean(build.jobs?.length);
    // Older uncaged layouts may only have their per-instance job list.
    const valid = isPreformBuildPackingVerified(build)
      || (individual && !build.packingValidation && !hasPreformBuildCages(build));
    return { parts: individual ? build.jobs : build.parts || [], individual, valid };
  });
  // Apply the same missing-file and skipped-upload rules as a full release.
  // Never set release markers on the saved project or free reservations.
  const covered = new Set(getReleasedQueueItemIds({ ...manifest,
    preformBuilds: builds.map(build => ({ parts: build.parts, releasedAt: true })) }));
  const candidates = new Map();
  const stock = (manifest.overstockQueueItems || []).map(item => ({ ...item, sourceType: 'catalog' }));
  for (const item of [...(manifest.sourceQueueItems || []), ...stock]) {
    const id = Number(item.id);
    if (!covered.has(id)) continue;
    const remaining = getRequiredPreformCopies(item);
    if (remaining.size) candidates.set(id, { id, quantity: Number(item.quantity), remaining });
  }
  for (const { parts, individual, valid } of builds) {
    for (const part of parts) {
      const ids = (part.queueItemIds || []).map(Number);
      const count = Number(part.quantity ?? (individual ? 1 : 0));
      if (!valid || ids.length !== 1 || !Number.isSafeInteger(count) || count <= 0 || (individual && count !== 1)) {
        for (const id of ids) candidates.delete(id);
        continue;
      }
      const card = candidates.get(ids[0]);
      if (!card) continue;
      const sku = String(part.sku || '').trim().toUpperCase();
      card.remaining.set(sku, (card.remaining.get(sku) || 0) - count);
    }
  }
  return [...candidates.values()].filter(card => [...card.remaining.values()].every(count => count === 0));
}

function summarizeProject(manifest) {
  const builds = (manifest.preformBuilds || []).map((build, index) => ({
    key: build.buildId,
    index: index + 1,
    displayName: preformBuildName({ id: build.buildId, createdAt: manifest.createdAt,
      index: index + 1, total: manifest.preformBuilds.length }),
    state: manifest.returnedToQueueAt ? 'returned' : manifest.approvedAt ? 'approved'
      : build.releasedAt ? 'released' : (getBuildReadiness(build).eligible ? 'ready' : 'open'),
    readiness: getBuildReadiness(build),
    count: build.importedCount,
  }));
  return { builds, displayName: preformProjectName(manifest), approvedAt: manifest.approvedAt || null, returnedToQueueAt: manifest.returnedToQueueAt || null,
    isRedundant: Boolean(manifest.returnedToQueueAt),
    statusLabel: manifest.returnedToQueueAt ? 'Redundant — parts returned to queue' : manifest.approvedAt ? 'Builds approved' : null,
    hasIssues: Boolean(manifest.missingFiles?.length || manifest.skippedCustomItems?.length),
    reviewStatus: getPreformReviewStatus(manifest) };
}

function projectError(message, status = 409) {
  const error = new Error(message);
  error.status = status;
  return error;
}

function getProjectQueueItemIds(manifest) {
  const array = value => Array.isArray(value) ? value : [];
  const parts = [...array(manifest.parts), ...array(manifest.preformBuilds)
    .flatMap(build => [...array(build.parts), ...array(build.jobs)])];
  return [...new Set([
    ...array(manifest.sourceQueueItems).map(item => item.id),
    ...array(manifest.overstockQueueItems).map(item => item.id),
    ...array(manifest.queueItemIds), ...array(manifest.releasedQueueItemIds),
    ...parts.flatMap(part => array(part.queueItemIds)),
  ].map(Number).filter(value => Number.isSafeInteger(value) && value > 0))];
}

function createPreformProjectStore(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS preform_projects (
      id TEXT NOT NULL, shop TEXT NOT NULL, revision INTEGER NOT NULL,
      manifestJson TEXT NOT NULL, summaryJson TEXT NOT NULL,
      status TEXT NOT NULL, createdBy TEXT, createdAt TEXT NOT NULL, updatedAt TEXT NOT NULL,
      PRIMARY KEY (shop, id)
    );
    CREATE TABLE IF NOT EXISTS preform_project_items (
      shop TEXT NOT NULL, queueItemId INTEGER NOT NULL, projectId TEXT NOT NULL,
      PRIMARY KEY (shop, queueItemId)
    );
    CREATE TABLE IF NOT EXISTS preform_project_artifacts (
      shop TEXT NOT NULL, buildId TEXT NOT NULL, projectId TEXT NOT NULL,
      PRIMARY KEY (shop, buildId)
    );
    CREATE INDEX IF NOT EXISTS idx_preform_projects_shop_status ON preform_projects (shop, status, updatedAt);
  `);
  if (!db.prepare('PRAGMA table_info(preform_projects)').all().some(column => column.name === 'reviewErrorJson')) {
    db.prepare('ALTER TABLE preform_projects ADD COLUMN reviewErrorJson TEXT').run();
  }
  const read = (shop, id) => {
    const row = db.prepare('SELECT * FROM preform_projects WHERE shop = ? AND id = ?').get(shop, id);
    return row ? { id: row.id, revision: row.revision, createdAt: row.createdAt, updatedAt: row.updatedAt,
      manifest: JSON.parse(row.manifestJson), reviewError: row.reviewErrorJson ? JSON.parse(row.reviewErrorJson) : null } : null;
  };
  const getReservation = ({ shop, id }) => {
    const row = db.prepare(`SELECT i.projectId, p.manifestJson FROM preform_project_items i
      JOIN preform_projects p ON p.shop = i.shop AND p.id = i.projectId
      WHERE i.shop = ? AND i.queueItemId = ?`).get(shop, Number(id));
    if (!row) return null;
    const manifest = JSON.parse(row.manifestJson);
    return { projectId: row.projectId,
      ...(manifest.approvedAt || manifest.approvedQueueItemIds?.includes(Number(id)) ? { approved: true } : {}) };
  };
  const guard = (args) => {
    const reservation = getReservation(args);
    if (reservation) throw projectError(`This queue card is saved in build ${reservation.projectId}. Review that build before changing the card.`);
  };
  function moveApprovedCards(shop, { id, manifest, reviewError }, now) {
    if (!manifest.approvedAt || manifest.returnedToQueueAt || !manifest.preformFormFilePath
      || !manifest.preformBuilds?.length || reviewError?.layoutInvalid || reviewError?.code === 'PREFORM_PACKING_INVALID') return [];
    const move = db.prepare(`UPDATE print_queue_items SET stageKey = 'in_build', updatedAt = ?
      WHERE shop = ? AND id = ? AND quantity = ? AND queueKey = 'sls' AND stageKey = 'needs_printed'
        AND removedAt IS NULL AND completedAt IS NULL AND putAwayAt IS NULL
        AND EXISTS (SELECT 1 FROM preform_project_items i WHERE i.shop = print_queue_items.shop
          AND i.queueItemId = print_queue_items.id AND i.projectId = ?)`);
    const moved = [];
    for (const card of packedQueueCards(manifest)) {
      if (move.run(now, shop, card.id, card.quantity, id).changes) moved.push(card.id);
    }
    return moved;
  }
  function componentSelections(shop, queueItemId) {
    const records = db.prepare(`SELECT i.queueItemId,i.projectId FROM preform_project_items i
      WHERE i.shop=?${queueItemId === undefined ? '' : ' AND i.queueItemId=?'}`)
      .all(...(queueItemId === undefined ? [shop] : [shop, Number(queueItemId)]));
    if (!records.length) return {};
    const saved = db.prepare(`SELECT p.id,p.manifestJson FROM preform_projects p WHERE p.shop=? AND p.id IN
      (SELECT i.projectId FROM preform_project_items i WHERE i.shop=?${queueItemId === undefined ? '' : ' AND i.queueItemId=?'})`)
      .all(...(queueItemId === undefined ? [shop, shop] : [shop, shop, Number(queueItemId)]));
    const projects = new Map(saved.map(record => {
      const manifest = JSON.parse(record.manifestJson);
      return [record.id, manifest.returnedToQueueAt ? new Map()
        : new Map((manifest.sourceQueueItems || []).map(item => [Number(item.id), item]))];
    })), result = {};
    for (const record of records) {
      const source = projects.get(record.projectId)?.get(Number(record.queueItemId));
      const children = source?.childItems || [];
      if (!children.some(child => Object.prototype.hasOwnProperty.call(child, 'preformBuildExcluded')
        || Object.prototype.hasOwnProperty.call(child, 'preformBuildQuantity'))) continue;
      result[record.queueItemId] = { projectId: record.projectId, childItems: children.map((child, index) => ({ index,
        sku: String(child.sku || '').trim().toUpperCase(), preformBuildExcluded: child.preformBuildExcluded === true,
        ...(Object.prototype.hasOwnProperty.call(child, 'preformBuildQuantity') ? { preformBuildQuantity: child.preformBuildQuantity } : {}) })) };
    }
    return result;
  }

  return {
    getPreformProject({ shop, id }) { return read(shop, id); },
    getPreformProjectForArtifact({ shop, buildId }) {
      const row = db.prepare('SELECT projectId FROM preform_project_artifacts WHERE shop = ? AND buildId = ?').get(shop, buildId);
      return row ? read(shop, row.projectId) : null;
    },
    getPrintBuildReservation: getReservation,
    getPreformQueueItemComponentSelections({ shop }) { return componentSelections(shop); },
    getPreformQueueItemComponentSelection({ shop, id }) { return componentSelections(shop, id)[Number(id)] || null; },
    assertPrintQueueItemUnreserved: guard,
    assertPrintQueueItemStageMovable(args) {
      if (!getReservation(args)?.approved) guard(args);
    },
    getPrintBuildReservations({ shop }) {
      const rows = db.prepare('SELECT queueItemId, projectId FROM preform_project_items WHERE shop = ?').all(shop);
      const approvals = new Map([...new Set(rows.map(row => row.projectId))].map(id => {
        const project = read(shop, id);
        return [id, { approved: Boolean(project?.manifest.approvedAt),
          ids: new Set(project?.manifest.approvedQueueItemIds || []) }];
      }));
      return Object.fromEntries(rows.map(row => [row.queueItemId, { projectId: row.projectId,
        ...(approvals.get(row.projectId)?.approved || approvals.get(row.projectId)?.ids.has(row.queueItemId)
          ? { approved: true } : {}) }]));
    },
    listPreformProjects({ shop }) {
      return db.prepare(`SELECT id, revision, createdAt, updatedAt, summaryJson, manifestJson, reviewErrorJson FROM preform_projects
        WHERE shop = ? AND status != 'returned' AND (status NOT IN ('released', 'approved') OR id IN (
          SELECT id FROM preform_projects WHERE shop = ? AND status IN ('released', 'approved') ORDER BY updatedAt DESC LIMIT 25
        )) ORDER BY status IN ('released', 'approved'), updatedAt DESC`).all(shop, shop).map((row) => {
          const manifest = { ...JSON.parse(row.manifestJson), buildId: row.id };
          manifest.createdAt ||= row.createdAt;
          return { id: row.id, revision: row.revision, createdAt: row.createdAt, updatedAt: row.updatedAt,
            ...summarizeProject(manifest),
            reviewStatus: getPreformReviewStatus({ manifest,
              reviewError: row.reviewErrorJson ? JSON.parse(row.reviewErrorJson) : null }),
          };
        });
    },
    reconcileApprovedPreformCards() {
      // Catch up existing approvals on deployment. Explicit redo removes the
      // reservation, so restarting the app cannot reclaim a returned card.
      return db.transaction(() => {
        const projects = db.prepare(`SELECT DISTINCT p.shop, p.id FROM preform_projects p
          JOIN preform_project_items i ON i.shop = p.shop AND i.projectId = p.id
          JOIN print_queue_items q ON q.shop = i.shop AND q.id = i.queueItemId
          WHERE p.status = 'approved' AND q.queueKey = 'sls' AND q.stageKey = 'needs_printed'
            AND q.removedAt IS NULL AND q.putAwayAt IS NULL AND q.completedAt IS NULL`).all();
        const now = new Date().toISOString();
        let count = 0;
        for (const { shop, id } of projects) count += moveApprovedCards(shop, read(shop, id), now).length;
        return count;
      })();
    },
    approvePreformProject({ shop, id, expectedRevision, userId }) {
      return db.transaction(() => {
        const project = read(shop, id);
        if (!project) throw projectError('Saved build project not found.', 404);
        if (project.revision !== Number(expectedRevision)) {
          throw projectError('This saved build changed in another session. Refresh it before trying again.');
        }
        if (project.manifest.returnedToQueueAt) throw projectError('These builds are redundant because their parts were returned to the queue.');
        if (!project.manifest.preformBuilds?.length || !project.manifest.preformFormFilePath) {
          throw projectError('Prepare and download a saved build project before approving it.');
        }
        if (project.manifest.approvedAt) return { ...project, movedItemIds: [] };
        const now = new Date().toISOString();
        const manifest = { ...project.manifest, approvedAt: now,
          approvedBy: userId == null ? null : String(userId) };
        const previouslyManaged = new Set((project.manifest.approvedQueueItemIds || []).map(Number));
        const ids = getProjectQueueItemIds(manifest);
        manifest.approvedQueueItemIds = [...new Set([...previouslyManaged, ...ids])];
        // Keep allocations through approval and printer tracking. Never
        // reclaim a card explicitly queued again after an earlier approval.
        for (const queueItemId of ids) {
          if (previouslyManaged.has(queueItemId)) continue;
          const row = db.prepare('SELECT stageKey, removedAt FROM print_queue_items WHERE shop = ? AND id = ?').get(shop, queueItemId);
          const reservation = getReservation({ shop, id: queueItemId });
          if (row && !row.removedAt && row.stageKey === 'needs_printed' && !reservation) {
            db.prepare('INSERT OR IGNORE INTO preform_project_items (shop, queueItemId, projectId) VALUES (?, ?, ?)').run(shop, queueItemId, id);
          }
        }
        // Old per-scene release markers are superseded by this project-wide
        // acknowledgement. The existing FORM and its warnings stay unchanged.
        manifest.releasedQueueItemIds = [...new Set([
          ...(manifest.releasedQueueItemIds || []), ...getReleasedQueueItemIds(project.manifest),
        ])];
        manifest.preformBuilds = manifest.preformBuilds.map(({ releasedAt, ...build }) => build);
        manifest.exportFilePath = null;
        const summary = { ...summarizeProject(manifest),
          reviewStatus: getPreformReviewStatus({ manifest, reviewError: project.reviewError }) };
        db.prepare(`UPDATE preform_projects SET revision = revision + 1, manifestJson = ?, summaryJson = ?,
          status = 'approved', updatedAt = ? WHERE shop = ? AND id = ?`)
          .run(JSON.stringify(manifest), JSON.stringify(summary), now, shop, id);
        const approved = read(shop, id);
        return { ...approved, movedItemIds: moveApprovedCards(shop, approved, now) };
      })();
    },
    returnPreformProjectToQueue({ shop, id, expectedRevision, userId }) {
      return db.transaction(() => {
        const project = read(shop, id);
        if (!project) throw projectError('Saved build project not found.', 404);
        if (project.revision !== Number(expectedRevision)) {
          throw projectError('This saved build changed in another session. Refresh it before trying again.');
        }
        if (project.manifest.returnedToQueueAt) {
          throw projectError('These parts have already been returned to Needs Printed. Prepare a new build from the queue.');
        }
        const ids = new Set([
          ...getProjectQueueItemIds(project.manifest),
          ...db.prepare('SELECT queueItemId FROM preform_project_items WHERE shop = ? AND projectId = ?')
            .all(shop, id).map(row => row.queueItemId),
        ].filter(value => Number.isSafeInteger(value) && value > 0));
        const cards = [...ids].map(queueItemId => db.prepare('SELECT * FROM print_queue_items WHERE shop = ? AND id = ?')
          .get(shop, queueItemId)).filter(row => row && !row.removedAt);
        for (const card of cards) {
          if (!['needs_printed', 'in_build'].includes(card.stageKey) || card.putAwayAt || card.completedAt) {
            throw projectError('Some parts from this project have already progressed past In Build. Return only projects that have not been printed.');
          }
          const reservation = getReservation({ shop, id: card.id });
          if (reservation && reservation.projectId !== id) {
            throw projectError('Some parts are now saved in another build. Return them from that project instead.');
          }
        }
        // Released cards no longer have reservations. A newer saved project
        // can have reused one after a manual stage change; its ownership wins
        // over this older manifest's historical source snapshot.
        const rowId = db.prepare('SELECT rowid FROM preform_projects WHERE shop = ? AND id = ?').get(shop, id).rowid;
        const cardIds = new Set(cards.map(card => card.id));
        const newerProjects = db.prepare(`SELECT manifestJson FROM preform_projects
          WHERE shop = ? AND id != ? AND status != 'returned' AND rowid > ?`).all(shop, id, rowId);
        if (newerProjects.some(row => {
          const manifest = JSON.parse(row.manifestJson);
          return getProjectQueueItemIds(manifest).some(queueItemId => cardIds.has(queueItemId));
        })) {
          throw projectError('Some parts are now linked to a newer build. Return them from that project instead.');
        }
        const now = new Date().toISOString();
        for (const card of cards) {
          db.prepare(`UPDATE print_queue_items SET stageKey = 'needs_printed', updatedAt = ?, completedAt = NULL
            WHERE shop = ? AND id = ?`).run(now, shop, card.id);
        }
        const manifest = { ...project.manifest, returnedToQueueAt: now,
          returnedToQueueBy: userId == null ? null : String(userId),
          returnedQueueItemIds: cards.map(card => card.id), exportFilePath: null, approvedAt: null, approvedBy: null };
        const summary = { ...summarizeProject(manifest), reviewStatus: getPreformReviewStatus({ manifest, reviewError: project.reviewError }) };
        db.prepare(`UPDATE preform_projects SET revision = revision + 1, manifestJson = ?, summaryJson = ?,
          status = 'returned', updatedAt = ? WHERE shop = ? AND id = ?`)
          .run(JSON.stringify(manifest), JSON.stringify(summary), now, shop, id);
        db.prepare('DELETE FROM preform_project_items WHERE shop = ? AND projectId = ?').run(shop, id);
        return { project: read(shop, id), returnedItemCount: cards.length,
          returnedQuantity: cards.reduce((sum, card) => sum + Number(card.quantity), 0) };
      })();
    },
    recordPreformProjectFailure({ shop, id, expectedRevision, operation, error }) {
      return db.transaction(() => {
        const current = read(shop, id);
        if (!current || current.revision !== Number(expectedRevision)) return null;
        const reviewError = makePreformReviewError({ operation, error, revision: expectedRevision });
        // A later failed attempt must not make an already invalid checkpoint
        // look safe. Only a newly committed layout can clear that finding.
        reviewError.layoutInvalid ||= current.reviewError?.layoutInvalid === true
          || current.reviewError?.code === 'PREFORM_PACKING_INVALID';
        db.prepare(`UPDATE preform_projects SET reviewErrorJson = ?
          WHERE shop = ? AND id = ? AND revision = ?`)
          .run(JSON.stringify(reviewError), shop, id, Number(expectedRevision));
        return read(shop, id);
      })();
    },
    savePreformProjectRecord({ shop, id, manifest, expectedRevision = null, createdBy = null }) {
      return db.transaction(() => {
        const existing = read(shop, id);
        if (expectedRevision == null ? Boolean(existing) : !existing || existing.revision !== expectedRevision) {
          throw projectError('This saved build changed in another session. Refresh it before trying again.');
        }
        if (existing?.manifest.returnedToQueueAt) {
          throw projectError('These parts were returned to Needs Printed. Prepare a new build from the queue.');
        }
        const now = new Date().toISOString();
        const revision = (existing?.revision || 0) + 1;
        if (existing) {
          const sameLayout = manifest.preformFormFilePath === existing.manifest.preformFormFilePath;
          manifest.approvedAt = sameLayout ? existing.manifest.approvedAt || null : null;
          manifest.approvedBy = sameLayout ? existing.manifest.approvedBy || null : null;
          // Only stored approval history can establish manually managed cards.
          manifest.approvedQueueItemIds = existing.manifest.approvedQueueItemIds || [];
        } else {
          delete manifest.approvedAt;
          delete manifest.approvedBy;
          delete manifest.approvedQueueItemIds;
        }
        const previousReleasedScenes = new Map((existing?.manifest.preformBuilds || [])
          .filter(build => build.releasedAt).map(build => [build.buildId, build.releasedAt]));
        for (const build of manifest.preformBuilds || []) {
          if (build.releasedAt && !getBuildReadiness(build).eligible) {
            throw projectError('Only complete builds meeting the height and density requirements can be released.');
          }
          const retainedRelease = previousReleasedScenes.get(build.buildId) === build.releasedAt;
          if (build.releasedAt && !retainedRelease && hasPreformBuildCages(build)
            && !isPreformBuildPackingVerified(build)) {
            const error = projectError('Cage frame clearance must be verified before releasing this layout. Repack with the updated PreForm worker and review the build first.');
            error.code = 'PREFORM_CAGE_CLEARANCE_UNVERIFIED';
            throw error;
          }
        }
        const sourceItems = manifest.sourceQueueItems || [];
        const previouslyReleased = new Set(existing ? [
          ...(existing.manifest.releasedQueueItemIds || []), ...getReleasedQueueItemIds(existing.manifest),
        ] : []);
        const previouslyManaged = new Set([...previouslyReleased, ...(existing?.manifest.approvedQueueItemIds || []).map(Number)]);
        for (const item of sourceItems) {
          const row = db.prepare('SELECT stageKey, removedAt, sku, quantity, childItemsJson FROM print_queue_items WHERE shop = ? AND id = ?').get(shop, Number(item.id));
          const reservation = getReservation({ shop, id: item.id });
          const wasReleased = previouslyManaged.has(Number(item.id));
          if (!wasReleased && reservation && reservation.projectId !== id) throw projectError('Some queue items are already saved in another build. Refresh the queue.');
          if (!wasReleased && (!row || row.removedAt || row.stageKey !== 'needs_printed')) {
            throw projectError('A source queue card changed while the build was being prepared. Refresh the queue.');
          }
          const signature = (sku, quantity, children) => JSON.stringify({
            sku: String(sku || ''), quantity: Number(quantity),
            children: (children || []).map((child) => ({ sku: child.sku, quantity: Number(child.quantity) })),
          });
          if (!wasReleased && signature(row.sku, row.quantity, JSON.parse(row.childItemsJson || '[]'))
            !== signature(item.sku, item.quantity, item.childItems || [])) {
            throw projectError('Queue quantities changed during preparation. Refresh and prepare the build again.');
          }
          if (!wasReleased) db.prepare('INSERT OR IGNORE INTO preform_project_items (shop, queueItemId, projectId) VALUES (?, ?, ?)').run(shop, Number(item.id), id);
        }
        syncPreformOverstockQueue({ db, shop, projectId: id, manifest, previousManifest: existing?.manifest,
          previouslyReleased: previouslyManaged, now, createdBy: createdBy || existing?.createdBy || null });
        const releasedNow = getReleasedQueueItemIds(manifest);
        // Repacking resets scene approvals, while source queue cards that were
        // already released stay in their current production stage. Keep this
        // history across subsequent reviews, top-ups and repacks.
        manifest.releasedQueueItemIds = [...new Set([...previouslyReleased, ...releasedNow])];
        const previousLayoutInvalid = existing?.reviewError?.layoutInvalid
          || existing?.reviewError?.code === 'PREFORM_PACKING_INVALID';
        const freshCheckpoint = typeof manifest.preformFormFilePath === 'string'
          && manifest.preformFormFilePath.trim().length > 0
          && manifest.preformFormFilePath !== existing?.manifest.preformFormFilePath;
        const retainedReviewError = previousLayoutInvalid
          && !(freshCheckpoint && manifest.preformBuilds?.length && manifest.preformBuilds.every(isPreformBuildPackingVerified))
          ? existing.reviewError : null;
        const summary = { ...summarizeProject(manifest),
          reviewStatus: getPreformReviewStatus({ manifest, reviewError: retainedReviewError }) };
        const status = manifest.approvedAt ? 'approved'
          : !summary.hasIssues && summary.builds.length && summary.builds.every((build) => build.state === 'released') ? 'released' : 'open';
        db.prepare(`INSERT INTO preform_projects (shop, id, revision, manifestJson, summaryJson, status, createdBy, createdAt, updatedAt, reviewErrorJson)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(shop, id) DO UPDATE SET revision = excluded.revision, manifestJson = excluded.manifestJson,
            summaryJson = excluded.summaryJson, status = excluded.status, updatedAt = excluded.updatedAt, reviewErrorJson = excluded.reviewErrorJson`)
          .run(shop, id, revision, JSON.stringify(manifest), JSON.stringify(summary), status, createdBy, existing?.createdAt || now, now,
            retainedReviewError ? JSON.stringify(retainedReviewError) : null);
        db.prepare('INSERT OR IGNORE INTO preform_project_artifacts (shop, buildId, projectId) VALUES (?, ?, ?)').run(shop, manifest.buildId, id);
        for (const queueItemId of releasedNow) {
          if (previouslyReleased.has(queueItemId)) continue;
          db.prepare(`UPDATE print_queue_items SET stageKey = 'in_build', updatedAt = ?, completedAt = NULL
            WHERE shop = ? AND id = ? AND stageKey = 'needs_printed' AND removedAt IS NULL`).run(now, shop, queueItemId);
          db.prepare('DELETE FROM preform_project_items WHERE shop = ? AND queueItemId = ? AND projectId = ?').run(shop, queueItemId, id);
        }
        return read(shop, id);
      })();
    },
  };
}

module.exports = { createPreformProjectStore, getBuildReadiness, getReleasedQueueItemIds, summarizeProject, projectError };
