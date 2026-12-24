'use strict';

const { createHash } = require('node:crypto');
const { indexFuseBuilds, matchFuseRun, getFuseAllocations, underway } = require('./fuseBuildMatching');
const { expandQueueItemToBuildParts } = require('./preformBuildService');
const { getReleasedQueueItemIds } = require('./preformProjects');

const terminal = new Set(['FINISHED', 'ABORTED', 'ERROR']);

// Approval changes the project revision without changing the actual print.
// Never carry a previous attempt's totals over to a repacked scene.
function layoutKey(build) {
  return createHash('sha256').update(JSON.stringify([
    build.projectId, build.buildId, build.checkedAt, build.layerCount, build.jobs,
  ])).digest('hex');
}

// Parent quantities aren't physical copy counts. Reuse the saved PreForm
// selections, including optional components, custom files and overstock.
function finishedCards({ projects, builds, byCard }, attempts) {
  const candidates = new Map();
  for (const { id, manifest } of projects) {
    // Apply the same missing-file and skipped-upload checks as a full release.
    const covered = manifest.missingFiles?.length || manifest.skippedCustomItems?.length
      ? new Set(getReleasedQueueItemIds({ ...manifest,
        preformBuilds: (manifest.preformBuilds || []).map(b => ({ ...b, releasedAt: true })) })) : null;
    const stock = (manifest.overstockQueueItems || []).map(item => ({ ...item, sourceType: 'catalog' }));
    for (const item of [...(manifest.sourceQueueItems || []), ...stock]) {
      const card = byCard.get(Number(item.id));
      if (card?.projectId !== id || !(manifest.approvedAt || card.released)
        || card.quantity !== Number(item.quantity) || (covered && !covered.has(card.id))) continue;
      const remaining = new Map();
      try {
        for (const part of expandQueueItemToBuildParts(item)) {
          remaining.set(part.sku, (remaining.get(part.sku) || 0) + part.quantity);
        }
      } catch (err) {
        if (err.code === 'PREFORM_COMPONENT_QUANTITY_INVALID') continue;
        throw err;
      }
      if (remaining.size) candidates.set(card.id, { card, remaining, runs: [] });
    }
  }

  for (const build of builds) {
    const run = attempts.get(build.key);
    const printed = new Map(run?.confirmed && run.status === 'FINISHED'
      ? JSON.parse(run.allocationsJson).map(a => [a.queueItemId, a.fullyPrinted]) : []);
    for (const id of build.ambiguousQueueItemIds) {
      if (byCard.get(id)?.projectId === build.projectId) candidates.delete(id);
    }
    for (const { queueItemId, quantity } of build.movable) {
      const candidate = candidates.get(queueItemId);
      if (!candidate) continue;
      if (printed.get(queueItemId) !== quantity) candidates.delete(queueItemId);
      else candidate.runs.push(run);
    }
    for (const job of build.jobs) {
      const candidate = candidates.get(Number(job.queueItemIds?.[0]));
      if (candidate?.card.projectId !== build.projectId) continue;
      const sku = String(job.sku || '').trim().toUpperCase();
      candidate.remaining.set(sku, (candidate.remaining.get(sku) || 0) - 1);
    }
  }
  return [...candidates.values()].filter(c => c.runs.length && [...c.remaining.values()].every(n => n === 0));
}

function createFuseTrackingStore(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS fuse_fleet (
      shop TEXT PRIMARY KEY, syncedAt TEXT NOT NULL, printersJson TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS fuse_print_runs (
      shop TEXT NOT NULL, guid TEXT NOT NULL, layoutKey TEXT NOT NULL,
      printer TEXT NOT NULL, startedAt TEXT NOT NULL, status TEXT NOT NULL,
      layer INTEGER, layerCount INTEGER, allocationsJson TEXT NOT NULL,
      promoted INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (shop, guid)
    );
    CREATE INDEX IF NOT EXISTS idx_fuse_runs_layout ON fuse_print_runs(shop, layoutKey, startedAt DESC);
    CREATE TABLE IF NOT EXISTS fuse_finished_cards (
      shop TEXT NOT NULL, queueItemId INTEGER NOT NULL, runGuids TEXT NOT NULL, handledAt TEXT NOT NULL,
      previousStage TEXT NOT NULL, moved INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (shop, queueItemId, runGuids)
    );
  `);

  function loadBuilds(shop) {
    const cards = db.prepare(`SELECT q.id, q.stageKey, q.quantity, i.projectId
      FROM print_queue_items q LEFT JOIN preform_project_items i ON i.shop = q.shop AND i.queueItemId = q.id
      WHERE q.shop = ? AND q.queueKey = 'sls' AND q.removedAt IS NULL AND q.putAwayAt IS NULL
        AND (i.projectId IS NOT NULL OR q.stageKey != 'needs_printed')`).all(shop);
    const byCard = new Map(cards.map(card => [card.id, card]));
    if (!cards.length) return { builds: [], projects: [], byCard };
    // Legacy individual scene releases removed reservations. Only use such an
    // association if the card is still in production and has no newer owner.
    const projects = db.prepare(`SELECT id, revision, createdAt, updatedAt, manifestJson
      FROM preform_projects p WHERE p.shop = ? AND p.status != 'returned'
      AND (id IN (SELECT value FROM json_each(?)) OR EXISTS (
        SELECT 1 FROM json_each(p.manifestJson, '$.releasedQueueItemIds')
        WHERE value IN (SELECT value FROM json_each(?)))) ORDER BY createdAt DESC`).all(shop,
      JSON.stringify([...new Set(cards.map(c => c.projectId).filter(Boolean))]),
      JSON.stringify(cards.filter(c => !c.projectId).map(c => c.id)))
      .map(({ manifestJson, ...row }) => ({ ...row, manifest: JSON.parse(manifestJson) }));
    for (const project of projects) {
      for (const id of project.manifest.releasedQueueItemIds || []) {
        const card = byCard.get(Number(id));
        if (card && !card.projectId) {
          card.projectId = project.id;
          card.released = true;
        }
      }
    }
    const approved = new Set(projects.filter(p => p.manifest.approvedAt).map(p => p.id));
    const builds = indexFuseBuilds(projects).map(build => {
      const ambiguous = new Set(build.ambiguousQueueItemIds);
      const allocations = getFuseAllocations(build).filter(a =>
        byCard.get(a.queueItemId)?.projectId === build.projectId && !ambiguous.has(a.queueItemId));
      return { ...build, key: layoutKey(build), allocations,
        movable: allocations.filter(a => approved.has(build.projectId) || byCard.get(a.queueItemId).released) };
    });
    return { builds, projects, byCard };
  }

  // A reprint replaces an earlier attempt. Never add copy counts from two runs
  // of the same layout or choose between two printers running it concurrently.
  function currentAttempts(shop, builds, printers) {
    const rows = db.prepare(`SELECT * FROM fuse_print_runs WHERE shop = ?
      AND layoutKey IN (SELECT value FROM json_each(?)) ORDER BY startedAt DESC`)
      .all(shop, JSON.stringify(builds.map(b => b.key)));
    const active = new Map(printers.filter(p => p.run?.projectId).map(p => [p.run.guid, p]));
    const attempts = new Map();
    for (const row of rows) {
      const device = active.get(row.guid);
      const current = attempts.get(row.layoutKey);
      if (current && !device) continue;
      if (current?.active) {
        current.confirmed = false;
        continue;
      }
      attempts.set(row.layoutKey, { ...row, active: Boolean(device),
        confirmed: terminal.has(row.status) || (device?.online === true && device.serial === row.printer) });
    }
    return attempts;
  }

  const saveFuseFleet = db.transaction(({ shop, printers, runs, syncedAt }) => {
    const plan = loadBuilds(shop);
    const { builds } = plan;
    const insert = db.prepare(`INSERT INTO fuse_print_runs
      (shop, guid, layoutKey, printer, startedAt, status, layer, layerCount, allocationsJson)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(shop, guid) DO UPDATE SET status = excluded.status, layer = excluded.layer,
      layerCount = excluded.layerCount, allocationsJson = excluded.allocationsJson,
      startedAt = CASE WHEN ? THEN excluded.startedAt ELSE startedAt END
      WHERE layoutKey = excluded.layoutKey AND printer = excluded.printer
        AND (status NOT IN ('FINISHED','ABORTED','ERROR')
          OR (status = excluded.status AND ? AND allocationsJson != excluded.allocationsJson))`);
    const matched = new Map();
    for (const run of runs) {
      const build = matchFuseRun(run, builds);
      if (!build) continue;
      // History may add part ranges after the first terminal snapshot. Accept
      // those details without reviving the job on a delayed active response.
      const saved = insert.run(shop, run.guid, build.key, run.printer,
        run.startedAt || run.createdAt || run.finishedAt || syncedAt, run.status, run.layer,
        run.layerCount, JSON.stringify(getFuseAllocations(build, run)), run.startedAt ? 1 : 0, run.parts?.length ? 1 : 0);
      if (saved.changes) matched.set(run.guid, build);
    }
    const snapshot = printers.map(({ activeRunGuid, ...printer }) => {
      const run = runs.find(r => r.guid === activeRunGuid && r.printer === printer.serial);
      const build = matched.get(activeRunGuid);
      return { ...printer, run: run ? { guid: run.guid, name: run.name, status: run.status,
        layer: run.layer, layerCount: run.layerCount, buildNumber: build?.buildNumber || null,
        projectId: build?.projectId || null, buildId: build?.buildId || null } : null };
    });
    db.prepare(`INSERT INTO fuse_fleet(shop, syncedAt, printersJson) VALUES (?, ?, ?)
      ON CONFLICT(shop) DO UPDATE SET syncedAt = excluded.syncedAt, printersJson = excluded.printersJson`)
      .run(shop, syncedAt, JSON.stringify(snapshot));

    const attempts = currentAttempts(shop, builds, snapshot);
    const promote = db.prepare(`UPDATE print_queue_items SET stageKey = 'printing', updatedAt = ?
      WHERE shop = ? AND id = ? AND queueKey = 'sls' AND stageKey IN ('needs_printed','in_build')
        AND removedAt IS NULL AND completedAt IS NULL AND putAwayAt IS NULL`);
    for (const build of builds) {
      const run = attempts.get(build.key);
      if (!run?.active || !run.confirmed || run.promoted || !underway.has(run.status) || !build.movable.length) continue;
      const present = new Set(JSON.parse(run.allocationsJson)
        .filter(a => (a.omitted || 0) < a.quantity).map(a => a.queueItemId));
      for (const card of build.movable) {
        if (present.has(card.queueItemId)) promote.run(syncedAt, shop, card.queueItemId);
      }
      // Apply the automatic transition only once so an operator's later move wins.
      db.prepare('UPDATE fuse_print_runs SET promoted = 1 WHERE shop = ? AND guid = ?').run(shop, run.guid);
    }
    // One move per card and set of runs. This also catches jobs that finished
    // between polls, without replaying history after an operator moves a card.
    const record = db.prepare(`INSERT INTO fuse_finished_cards
      (shop, queueItemId, runGuids, handledAt, previousStage) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(shop, queueItemId, runGuids) DO NOTHING`);
    const advance = db.prepare(`UPDATE print_queue_items SET stageKey = 'pre_dye', updatedAt = ?
      WHERE shop = ? AND id = ? AND queueKey = 'sls' AND stageKey IN ('needs_printed','in_build','printing')
        AND removedAt IS NULL AND completedAt IS NULL AND putAwayAt IS NULL`);
    let preDye = 0;
    for (const { card, runs: finished } of finishedCards(plan, attempts)) {
      const runGuids = JSON.stringify(finished.map(r => r.guid).sort());
      const audit = record.run(shop, card.id, runGuids, syncedAt, card.stageKey);
      if (!audit.changes) continue;
      if (card.stageKey !== 'printing' && finished.some(r => r.promoted)) continue;
      if (advance.run(syncedAt, shop, card.id).changes) {
        db.prepare('UPDATE fuse_finished_cards SET moved = 1 WHERE rowid = ?').run(audit.lastInsertRowid);
        preDye++;
      }
    }
    return { active: snapshot.filter(p => p.run).length, matched: snapshot.filter(p => p.run?.buildId).length, preDye };
  });

  function getFuseQueue({ shop }) {
    const { builds } = loadBuilds(shop);
    const saved = db.prepare('SELECT syncedAt, printersJson FROM fuse_fleet WHERE shop = ?').get(shop);
    const printers = saved ? JSON.parse(saved.printersJson) : [];
    const attempts = currentAttempts(shop, builds, printers);
    const items = {};
    for (const build of builds) {
      const attempt = attempts.get(build.key);
      const counts = new Map(attempt?.confirmed
        ? JSON.parse(attempt.allocationsJson).map(a => [a.queueItemId, a]) : []);
      for (const allocation of build.allocations) {
        const id = allocation.queueItemId;
        const { quantity, fullyPrinted, partial, notStarted, unknown, omitted } = counts.get(id) || allocation;
        items[id] ||= { builds: [] };
        items[id].builds.push({ projectId: build.projectId, buildId: build.buildId, buildNumber: build.buildNumber,
          printer: attempt?.printer || '', status: !attempt ? 'IN_BUILD' : attempt.confirmed ? attempt.status : 'UNCONFIRMED',
          layer: attempt?.confirmed ? attempt.layer : null, layerCount: attempt?.layerCount || build.layerCount,
          quantity, fullyPrinted, partial, notStarted, unknown, ...(omitted ? { omitted } : {}) });
      }
    }
    return { items, fleet: { printers, syncedAt: saved?.syncedAt || null } };
  }

  return { saveFuseFleet, getFuseQueue,
    getFuseShops: () => db.prepare('SELECT shop FROM fuse_fleet').all().map(row => row.shop) };
}

module.exports = { createFuseTrackingStore };
