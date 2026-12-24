const STAGES = ['build', 'shipping', 'qc'];
const skuKey = value => String(value || '').trim().toUpperCase();
const invalid = message => Object.assign(new Error(message), { status: 400 });

function validatePatch(notes, expected) {
  for (const values of [notes, expected]) {
    if (!values || typeof values !== 'object' || Array.isArray(values)
      || Object.keys(values).some(key => !STAGES.includes(key) || typeof values[key] !== 'string')) {
      throw invalid('Provide text for Build, Shipping or QC notes and their previous values.');
    }
  }
  const stages = Object.keys(notes);
  if (!stages.length || stages.some(stage => !Object.hasOwn(expected, stage))) {
    throw invalid('Provide at least one note with its previous value.');
  }
  if (stages.some(stage => notes[stage].length > 2000)) {
    throw invalid('Each note can contain up to 2000 characters.');
  }
  return stages;
}

function createPartStageNoteStore(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS part_stage_notes (
      shop TEXT NOT NULL, sku TEXT NOT NULL,
      build TEXT NOT NULL, shipping TEXT NOT NULL, qc TEXT NOT NULL,
      updatedAt TEXT NOT NULL, updatedBy TEXT,
      PRIMARY KEY (shop, sku)
    )
  `);
  const read = db.prepare('SELECT build, shipping, qc FROM part_stage_notes WHERE shop = ? AND sku = ?');
  const batch = db.prepare(`
    SELECT sku, build, shipping, qc FROM part_stage_notes
    WHERE shop = ? AND sku IN (SELECT value FROM json_each(?))
  `);
  const write = db.prepare(`
    INSERT INTO part_stage_notes (shop, sku, build, shipping, qc, updatedAt, updatedBy)
    VALUES (?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT (shop, sku) DO UPDATE SET
      build = excluded.build, shipping = excluded.shipping, qc = excluded.qc,
      updatedAt = excluded.updatedAt, updatedBy = excluded.updatedBy
  `);
  const clear = db.prepare('DELETE FROM part_stage_notes WHERE shop = ? AND sku = ?');

  function getPartStageNotes({ shop, sku }) {
    return read.get(shop, skuKey(sku)) || { build: '', shipping: '', qc: '' };
  }

  function getPartStageNotesBySku({ shop, skus = [] }) {
    const keys = Array.from(skus, skuKey).filter(Boolean);
    if (!keys.length) return new Map();
    const rows = batch.all(shop, JSON.stringify(keys));
    return new Map(rows.map(({ sku, ...notes }) => [sku, notes]));
  }

  // Compare only the edited fields, so edits at other stations can coexist.
  const savePartStageNotes = db.transaction(({ shop, sku, notes, expected, staff }) => {
    const key = skuKey(sku);
    if (!shop?.trim() || !key) throw invalid('A shop and SKU are required.');
    const stages = validatePatch(notes, expected);
    const current = getPartStageNotes({ shop, sku: key });
    if (stages.some(stage => current[stage] !== expected[stage])) {
      throw Object.assign(new Error('These notes have changed. Review the latest notes before saving.'), {
        status: 409, stageNotes: current,
      });
    }
    const next = { ...current };
    for (const stage of stages) next[stage] = notes[stage].trim();
    if (next.build || next.shipping || next.qc) {
      write.run(shop, key, next.build, next.shipping, next.qc, new Date().toISOString(), staff || null);
    } else {
      clear.run(shop, key);
    }
    return next;
  }).immediate;

  return { getPartStageNotes, getPartStageNotesBySku, savePartStageNotes };
}

module.exports = { createPartStageNoteStore };
