const test = require('node:test');
const assert = require('node:assert/strict');
const Database = require('better-sqlite3');
const { createPartStageNoteStore } = require('../partStageNotes');

const part = { shop: 'shop-a', sku: 'adapter-1', staff: 'operator' };
const empty = { build: '', shipping: '', qc: '' };

function fixture(t) {
  const db = new Database(':memory:');
  t.after(() => db.close());
  return { db, ...createPartStageNoteStore(db) };
}

test('stage notes persist in SQLite per shop and normalized SKU, preserving line breaks', t => {
  const store = fixture(t);
  assert.deepEqual(store.getPartStageNotes(part), empty);
  const notes = { build: 'Fit spring\nTighten', shipping: 'Wrap in foam', qc: 'Check fit' };
  store.savePartStageNotes({ ...part, notes: { ...notes, build: ` ${notes.build} ` }, expected: empty });

  const savedDb = new Database(store.db.serialize());
  t.after(() => savedDb.close());
  const reopened = createPartStageNoteStore(savedDb);
  assert.deepEqual(reopened.getPartStageNotes({ ...part, sku: '  ADAPTER-1 ' }), notes);
  assert.deepEqual(reopened.getPartStageNotes({ ...part, shop: 'shop-b' }), empty);
  assert.deepEqual(reopened.getPartStageNotes({ ...part, sku: 'adapter-2' }), empty);
});

test('batch lookup returns only requested parts with notes and clearing a field preserves the rest', t => {
  const store = fixture(t);
  const other = { ...part, sku: 'other' };
  const notes = { build: 'Fit spring', shipping: 'Wrap', qc: '' };
  for (const key of [part, other, { ...part, shop: 'shop-b' }]) {
    store.savePartStageNotes({ ...key, notes, expected: empty });
  }
  const lookup = () => store.getPartStageNotesBySku({ shop: part.shop, skus: [' Adapter-1 ', 'ADAPTER-1', 'missing'] });
  assert.deepEqual(lookup(), new Map([['ADAPTER-1', notes]]));
  store.savePartStageNotes({ ...part, notes: { build: '   ' }, expected: { build: 'Fit spring' } });
  assert.deepEqual(lookup(), new Map([['ADAPTER-1', { ...notes, build: '' }]]));
  store.savePartStageNotes({ ...part, notes: { shipping: '' }, expected: { shipping: 'Wrap' } });
  assert.deepEqual(lookup(), new Map());
  assert.deepEqual(store.getPartStageNotes(part), empty);
});

test('independent edits merge but any stale edited field rejects the whole change', t => {
  const store = fixture(t);
  store.savePartStageNotes({ ...part, notes: { qc: 'Gauge' }, expected: { qc: '' } });
  const current = store.savePartStageNotes({ ...part, notes: { build: 'Align' }, expected: { build: '' } });
  assert.deepEqual(current, { build: 'Align', shipping: '', qc: 'Gauge' });
  assert.throws(() => store.savePartStageNotes({
    ...part, notes: { shipping: 'Box', qc: 'Test' }, expected: { shipping: '', qc: '' },
  }), { status: 409, stageNotes: current });
  assert.deepEqual(store.getPartStageNotes(part), current);
});

test('invalid stages, missing previous values and invalid note text cannot overwrite a part', t => {
  const store = fixture(t);
  for (const [notes, expected] of [
    [null, {}], [[], {}], [{}, {}], [{ pick: 'A' }, { pick: '' }],
    [{ build: 4 }, { build: '' }], [{ qc: '' }, null], [{ qc: '' }, { qc: 0 }],
    [{ build: 'A', shipping: 'B' }, { build: '' }], [{ shipping: 'A'.repeat(2001) }, { shipping: '' }],
  ]) {
    assert.throws(() => store.savePartStageNotes({ ...part, notes, expected }), { status: 400 });
  }
  assert.deepEqual(store.getPartStageNotes(part), empty);
  const qc = 'A'.repeat(2000);
  assert.equal(store.savePartStageNotes({ ...part, notes: { qc }, expected: { qc: '' } }).qc, qc);
});
