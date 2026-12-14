const skuOf = (value) => String(value || '').trim().toUpperCase();
const positiveInteger = (value) => Number.isSafeInteger(Number(value)) && Number(value) > 0;
const stockError = (message) => Object.assign(new Error(message), { status: 409 });

// Called only inside the project save transaction. The previous stored manifest,
// rather than IDs supplied by a worker result, establishes ownership of cards.
function syncPreformOverstockQueue({ db, shop, projectId, manifest, previousManifest,
  previouslyReleased, now, createdBy }) {
  const previous = Array.isArray(previousManifest?.overstockQueueItems) ? previousManifest.overstockQueueItems : [];
  const owned = new Map();
  for (const item of previous) {
    const id = Number(item.id), sku = skuOf(item.sku);
    if (!positiveInteger(id) || !sku || !positiveInteger(item.quantity) || owned.has(id)) {
      throw stockError('Saved overstock tracking is incomplete. Refresh the build before trying again.');
    }
    owned.set(id, { ...item, id, sku, quantity: Number(item.quantity) });
  }
  const sourceIds = new Set((manifest.sourceQueueItems || []).map(item => Number(item.id)));
  if ([...owned.keys()].some(id => sourceIds.has(id))) {
    throw stockError('Overstock tracking cannot also be a source print job. Refresh the build.');
  }
  const getRow = db.prepare('SELECT * FROM print_queue_items WHERE shop = ? AND id = ?');
  const getReservation = db.prepare('SELECT projectId FROM preform_project_items WHERE shop = ? AND queueItemId = ?');
  for (const entry of owned.values()) {
    if (previouslyReleased.has(entry.id)) continue;
    const row = getRow.get(shop, entry.id);
    const reservation = getReservation.get(shop, entry.id);
    if (!row || row.removedAt || row.putAwayAt || row.stageKey !== 'needs_printed'
      || skuOf(row.sku) !== entry.sku || Number(row.quantity) !== entry.quantity
      || row.sourceType !== 'catalog' || row.queueKey !== 'sls'
      || JSON.parse(row.childItemsJson || '[]').length
      || reservation && reservation.projectId !== projectId) {
      throw stockError('An overstock print card changed while the build was being prepared. Refresh the build.');
    }
  }

  const units = [], recordsByBuild = new Map();
  for (const build of manifest.preformBuilds || []) {
    const records = [];
    const jobs = Array.isArray(build.jobs) && build.jobs.length ? build.jobs : null;
    const parts = (build.parts || []).filter(part => part.purpose === 'overstock');
    if (jobs) {
      for (const job of jobs.filter(job => job.purpose === 'overstock')) {
        if (!skuOf(job.sku) || job.quantity != null && Number(job.quantity) !== 1) {
          throw stockError('The saved overstock model list is incomplete. No changes were saved.');
        }
        records.push({ sku: skuOf(job.sku), value: job, build });
      }
      // A summary may omit ownership IDs, but its physical quantities must agree
      // with the actual saved models before any print card can be created.
      for (const sku of new Set(parts.map(part => skuOf(part.sku)))) {
        const quantity = parts.filter(part => skuOf(part.sku) === sku)
          .reduce((sum, part) => sum + Number(part.quantity), 0);
        if (!positiveInteger(quantity) || quantity !== records.filter(unit => unit.sku === sku).length) {
          throw stockError('The saved overstock quantities do not match the models. No changes were saved.');
        }
      }
    } else {
      // Older saved manifests can have summaries without model records. Only an
      // unambiguous single cohort can be reconstructed from those summaries.
      for (const part of parts) {
        if (!skuOf(part.sku) || !positiveInteger(part.quantity)) {
          throw stockError('The saved overstock quantities are incomplete. No changes were saved.');
        }
        for (let index = 0; index < Number(part.quantity); index += 1) {
          records.push({ sku: skuOf(part.sku), value: part, build });
        }
      }
    }
    if (records.length && Number.isFinite(Number(build.importedCount)) && records.length > Number(build.importedCount)) {
      throw stockError('The saved overstock quantity exceeds the build contents. No changes were saved.');
    }
    for (const unit of records) {
      const suppliedIds = Array.isArray(unit.value.queueItemIds) ? unit.value.queueItemIds : [];
      const ids = [...new Set(suppliedIds.map(Number).filter(id => owned.has(id)))];
      if (ids.length > 1 || ids.some(id => owned.get(id).sku !== unit.sku)) {
        throw stockError('The saved overstock card links are ambiguous. Refresh the build.');
      }
      unit.id = ids[0] || null;
      units.push(unit);
    }
    recordsByBuild.set(build, { records, jobs, parts });
  }
  if (!units.length && !owned.size) {
    delete manifest.overstockQueueItems;
    return;
  }

  const unlinked = new Map();
  for (const unit of units.filter(unit => !unit.id)) {
    const key = JSON.stringify([unit.sku, Boolean(unit.build.releasedAt)]);
    if (!unlinked.has(key)) unlinked.set(key, []);
    unlinked.get(key).push(unit);
  }
  for (const group of unlinked.values()) {
    const first = group[0], value = first.value;
    let entry = !first.build.releasedAt && [...owned.values()].find(item => item.sku === first.sku
      && !previouslyReleased.has(item.id));
    if (!entry) {
      const title = String(value.title || first.sku).trim();
      const typeRaw = String(value.typeRaw || 'SLS').trim().toUpperCase();
      const location = String(value.location || '').trim();
      const notes = [`Overstock added in build prep: ${projectId}`, String(value.notes || '').trim()].filter(Boolean).join('\n');
      const inserted = db.prepare(`INSERT INTO print_queue_items (
        shop, queueKey, sourceType, sku, rootSku, parentSku, title, typeRaw, location, quantity, rsq,
        stageKey, childItemsJson, customFileName, customFileUrl, notes, createdBy, createdAt, updatedAt, completedAt, isRework
      ) VALUES (?, 'sls', 'catalog', ?, ?, NULL, ?, ?, ?, ?, NULL, 'needs_printed', '[]', NULL, NULL, ?, ?, ?, ?, NULL, 0)`)
        .run(shop, first.sku, first.sku, title, typeRaw, location || null, group.length, notes,
          createdBy || null, now, now);
      entry = { id: Number(inserted.lastInsertRowid), sku: first.sku, title, typeRaw, location, notes, quantity: group.length };
      owned.set(entry.id, entry);
    }
    for (const unit of group) unit.id = entry.id;
  }

  const counts = new Map();
  for (const unit of units) {
    counts.set(unit.id, (counts.get(unit.id) || 0) + 1);
    if (recordsByBuild.get(unit.build).jobs) unit.value.queueItemIds = [unit.id];
  }
  const tracking = [];
  for (const entry of owned.values()) {
    const count = counts.get(entry.id) || 0;
    if (previouslyReleased.has(entry.id)) {
      if (count > entry.quantity) throw stockError('Released overstock cannot be added to an existing print batch. Refresh the build.');
      tracking.push(entry);
      continue;
    }
    if (!count) {
      db.prepare(`UPDATE print_queue_items SET removedAt = ?, removedBy = ?, updatedAt = ?
        WHERE shop = ? AND id = ? AND removedAt IS NULL`).run(now, createdBy || null, now, shop, entry.id);
      db.prepare('DELETE FROM preform_project_items WHERE shop = ? AND queueItemId = ? AND projectId = ?')
        .run(shop, entry.id, projectId);
      continue;
    }
    db.prepare('UPDATE print_queue_items SET quantity = ?, updatedAt = ? WHERE shop = ? AND id = ?')
      .run(count, now, shop, entry.id);
    db.prepare('INSERT OR IGNORE INTO preform_project_items (shop, queueItemId, projectId) VALUES (?, ?, ?)')
      .run(shop, entry.id, projectId);
    tracking.push({ ...entry, quantity: count });
  }

  const summaries = new Map();
  for (const [build, { records, parts }] of recordsByBuild) {
    const grouped = new Map();
    for (const unit of records) {
      if (!grouped.has(unit.sku)) grouped.set(unit.sku, []);
      grouped.get(unit.sku).push(unit);
    }
    const stockParts = [...grouped].map(([sku, members]) => ({
      ...(parts.find(part => skuOf(part.sku) === sku) || members[0].value),
      sku, purpose: 'overstock', quantity: members.length,
      queueItemIds: [...new Set(members.map(unit => unit.id))],
    }));
    build.parts = [...(build.parts || []).filter(part => part.purpose !== 'overstock'), ...stockParts];
    for (const part of stockParts) {
      if (!summaries.has(part.sku)) summaries.set(part.sku, { ...part, quantity: 0, queueItemIds: [] });
      const summary = summaries.get(part.sku);
      summary.quantity += part.quantity;
      summary.queueItemIds = [...new Set([...summary.queueItemIds, ...part.queueItemIds])];
    }
  }
  manifest.parts = [...(manifest.parts || []).filter(part => part.purpose !== 'overstock'), ...summaries.values()];
  manifest.overstockQueueItems = tracking;
}

module.exports = { syncPreformOverstockQueue };
