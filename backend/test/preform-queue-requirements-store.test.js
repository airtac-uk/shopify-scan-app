const test = require('node:test');
const assert = require('node:assert/strict');
const Database = require('better-sqlite3');
const { createPreformQueueRequirementsStore } = require('../preformQueueRequirementsStore');
const { createPreformComponentChoicesStore } = require('../preformComponentChoicesStore');
const { createPreformComponentReview, getPreformComponentScope } = require('../preformComponentSelection');

function fixture(t) {
  const db = new Database(':memory:'); t.after(() => db.close());
  const store = createPreformQueueRequirementsStore(db);
  const choices = createPreformComponentChoicesStore(db);
  db.exec(`CREATE TABLE print_queue_items(id INTEGER PRIMARY KEY,shop TEXT,queueKey TEXT,sourceType TEXT,
    sku TEXT,rootSku TEXT,parentSku TEXT,quantity INTEGER,childItemsJson TEXT,stageKey TEXT,
    removedAt TEXT,putAwayAt TEXT,updatedAt TEXT,requiresModelFile INTEGER NOT NULL DEFAULT 1);
    CREATE TABLE preform_project_items(shop TEXT,queueItemId INTEGER,projectId TEXT);`);
  const sheet = new Map([
    ['PARENT', { type: 'Adapter', componentItems: [{ sku: 'LIPS', quantityMultiplier: 1, note: '2PCS' }] }],
    ['LIPS', { type: 'SLS', note: '9PCS' }],
  ]);
  const add = (id, extra = {}) => {
    const row = { shop: 'shop', queueKey: 'sls', sourceType: 'catalog', stageKey: 'needs_printed',
      quantity: 3, ...extra };
    db.prepare(`INSERT INTO print_queue_items(id,shop,queueKey,sourceType,sku,rootSku,quantity,childItemsJson,stageKey,removedAt,putAwayAt)
      VALUES(?,?,?,?,?,?,?,?,?,?,?)`).run(id, row.shop, row.queueKey, row.sourceType, 'PARENT', 'PARENT', row.quantity,
      JSON.stringify([{ sku: 'LIPS', parentSku: 'PARENT', quantity: 3, quantityMultiplier: 1, notes: 'old', location: 'L-1-A' }]),
      row.stageKey, row.removedAt || null, row.putAwayAt || null);
  };
  const item = id => { const row = db.prepare('SELECT * FROM print_queue_items WHERE id=?').get(id);
    return { ...row, childItems: JSON.parse(row.childItemsJson) }; };
  return { db, store, choices, sheet, add, item };
}

test('current 2PCS notes correct unallocated queued requirements and the corrected card can save its reviewed print quantity', t => {
  const f = fixture(t); f.add(1);
  assert.deepEqual(f.store.syncPreformQueueRequirements({ shop: 'shop', skuMap: f.sheet, notesLoaded: true }), { updatedCount: 1 });
  const item = f.item(1), child = item.childItems[0];
  assert.equal(child.quantity, 6); assert.equal(child.quantityMultiplier, 2); assert.equal(child.notes, '2PCS');
  assert.equal(child.location, 'L-1-A');
  const review = createPreformComponentReview({ items: [item], skuMap: f.sheet,
    scope: getPreformComponentScope({ shop: 'shop', items: [item] }) });
  const key = review.groups[0].parts[0].key;
  f.choices.savePreformComponentChoices({ shop: 'shop', items: [item], review,
    selection: { fingerprint: review.fingerprint, selectedKeys: [key], quantities: [{ key, quantity: 4 }] } });
  assert.equal(f.choices.getPreformComponentChoices({ shop: 'shop', items: [item] })[key], 4);
  assert.deepEqual(f.store.syncPreformQueueRequirements({ shop: 'shop', skuMap: f.sheet, notesLoaded: true }), { updatedCount: 0 });
});

test('quantity synchronization leaves custom files, saved builds, historical stages and other shops untouched', t => {
  const f = fixture(t); f.add(1); f.add(2, { sourceType: 'custom' }); f.add(3, { stageKey: 'in_build' });
  f.add(4); f.add(5, { stageKey: 'complete' }); f.add(6, { shop: 'elsewhere' }); f.add(7, { removedAt: 'removed' });
  f.db.prepare('INSERT INTO preform_project_items VALUES(?,?,?)').run('shop', 4, 'saved-project');
  f.store.syncPreformQueueRequirements({ shop: 'shop', skuMap: f.sheet, notesLoaded: true });
  assert.equal(f.item(1).childItems[0].quantity, 6);
  for (const id of [2, 3, 4, 5, 6, 7]) assert.equal(f.item(id).childItems[0].quantity, 3, `card ${id}`);
});

test('an unavailable notes response cannot overwrite already queued quantities', t => {
  const f = fixture(t); f.add(1);
  f.store.syncPreformQueueRequirements({ shop: 'shop', skuMap: f.sheet });
  assert.deepEqual(f.store.syncPreformQueueRequirements({ shop: 'shop', skuMap: f.sheet, notesLoaded: false }), { updatedCount: 0 });
  assert.equal(f.item(1).childItems[0].quantity, 3);
});

test('sheet file eligibility refreshes without notes and includes reserved cards without changing their quantities', t => {
  const f = fixture(t); f.add(1); f.add(2); f.add(3, { sourceType: 'custom' });
  f.add(4, { shop: 'elsewhere' }); f.add(5, { stageKey: 'in_build' });
  f.db.prepare('INSERT INTO preform_project_items VALUES(?,?,?)').run('shop', 2, 'saved-project');
  f.sheet.get('PARENT').hideOwnPickRow = true;
  f.sheet.get('LIPS').hideOwnPickRow = true;
  assert.deepEqual(f.store.syncPreformQueueRequirements({ shop: 'shop', skuMap: f.sheet }), { updatedCount: 2 });
  for (const id of [1, 2]) {
    assert.equal(f.item(id).requiresModelFile, 0);
    assert.equal(f.item(id).childItems[0].requiresModelFile, false);
    assert.equal(f.item(id).childItems[0].quantity, 3);
  }
  for (const id of [3, 4, 5]) assert.equal(f.item(id).requiresModelFile, 1);
  f.sheet.get('PARENT').hideOwnPickRow = false;
  f.sheet.get('LIPS').hideOwnPickRow = false;
  f.store.syncPreformQueueRequirements({ shop: 'shop', skuMap: f.sheet, notesLoaded: true });
  assert.equal(f.item(1).requiresModelFile, 1);
  assert.equal(f.item(1).childItems[0].requiresModelFile, true);
  assert.equal(f.item(1).childItems[0].quantity, 6);
  assert.equal(f.item(2).childItems[0].quantity, 3, 'reserved geometry keeps its prepared quantity');
});

test('a running build retains its source quantities even before it has saved a reservation', t => {
  const f = fixture(t); f.add(1);
  f.db.exec('CREATE TABLE preform_tasks(shop TEXT,status TEXT)');
  f.db.prepare('INSERT INTO preform_tasks VALUES(?,?)').run('shop', 'running');
  assert.deepEqual(f.store.syncPreformQueueRequirements({ shop: 'shop', skuMap: f.sheet, notesLoaded: true }), { updatedCount: 0 });
  assert.equal(f.item(1).childItems[0].quantity, 3);
  f.db.prepare("UPDATE preform_tasks SET status='succeeded'").run();
  assert.deepEqual(f.store.syncPreformQueueRequirements({ shop: 'shop', skuMap: f.sheet, notesLoaded: true }), { updatedCount: 1 });
});
