const test = require('node:test');
const assert = require('node:assert/strict');
const Database = require('better-sqlite3');
const { createPreformComponentChoicesStore } = require('../preformComponentChoicesStore');
const { createPreformComponentReview, getPreformComponentScope } = require('../preformComponentSelection');

const shop = 'choice-shop';
const card = (id, extra = {}) => ({ id, sku: 'A', rootSku: 'A', quantity: 2, sourceType: 'catalog', stageKey: 'needs_printed',
  childItems: [{ sku: 'B', quantity: 6 }, { sku: 'C', quantity: 4 }], ...extra });
function fixture(t) {
  const db = new Database(':memory:'); t.after(() => db.close());
  // sessionsStore initializes this store before its queue-table migration.
  const store = createPreformComponentChoicesStore(db, { now: () => new Date('2026-12-17T10:00:00Z') });
  db.exec(`CREATE TABLE print_queue_items (id INTEGER PRIMARY KEY,shop TEXT,sku TEXT,rootSku TEXT,parentSku TEXT,
    quantity INTEGER,childItemsJson TEXT,stageKey TEXT,removedAt TEXT);
    CREATE TABLE preform_project_items (shop TEXT,queueItemId INTEGER,projectId TEXT);`);
  const add = (item, tenant = shop) => db.prepare(`INSERT INTO print_queue_items
    (id,shop,sku,rootSku,parentSku,quantity,childItemsJson,stageKey) VALUES(?,?,?,?,?,?,?,?)`)
    .run(item.id, tenant, item.sku, item.rootSku || '', item.parentSku || '', item.quantity, JSON.stringify(item.childItems), item.stageKey);
  const review = items => createPreformComponentReview({ items, choices: store.getPreformComponentChoices({ shop, items }),
    scope: getPreformComponentScope({ shop, items }) });
  const save = (items, amount = 2) => {
    const checked = review(items), [b] = checked.groups[0].parts;
    const selection = { fingerprint: checked.fingerprint, selectedKeys: amount ? [b.key] : [],
      quantities: [{ key: b.key, quantity: amount }] };
    return store.savePreformComponentChoices({ shop, items, review: checked, selection, userId: 'Alex' });
  };
  return { db, store, add, review, save };
}

test('confirmed per-instance quantities and explicit zero persist across reconstruction without affecting another queue ID', t => {
  const f = fixture(t), first = card(1), second = card(2); f.add(first); f.add(second);
  assert.deepEqual(f.store.getPreformComponentChoices({ shop, items: [first, second] }), {});
  assert.deepEqual(f.save([first]), { savedItemCount: 1, savedComponentCount: 2, confirmedAt: '2026-12-17T10:00:00.000Z' });
  const restored = createPreformComponentChoicesStore(f.db);
  assert.deepEqual(restored.getPreformComponentChoices({ shop, items: [first, second] }), { '[1,0,"B"]': 2, '[1,1,"C"]': 0 });
  const suggested = f.review([first, second]).groups[0].parts;
  assert.equal(suggested.find(part => part.queueItemId === 1 && part.sku === 'C').suggestedQuantity, 0);
  assert.equal(Object.hasOwn(suggested.find(part => part.queueItemId === 2), 'suggestedQuantity'), false);
  const audit = f.db.prepare('SELECT * FROM preform_component_choices').get();
  assert.equal(audit.confirmedBy, 'Alex'); assert.equal(audit.confirmedAt, '2026-12-17T10:00:00.000Z');
  assert.deepEqual(JSON.parse(f.db.prepare('SELECT childItemsJson FROM print_queue_items WHERE id=1').get().childItemsJson), first.childItems);
  f.save([first], 0);
  assert.equal(f.store.getPreformComponentChoices({ shop, items: [first] })['[1,0,"B"]'], 0);
});

test('source quantity or ordered child identity changes invalidate choices while sheet flags and locations do not', t => {
  for (const changed of [card(1, { quantity: 3 }), card(1, { childItems: [{ sku: 'B', quantity: 7 }, { sku: 'C', quantity: 4 }] }),
    card(1, { childItems: [{ sku: 'C', quantity: 4 }, { sku: 'B', quantity: 6 }] })]) {
    const f = fixture(t), original = card(1); f.add(original); f.save([original]);
    assert.deepEqual(f.store.getPreformComponentChoices({ shop, items: [changed] }), {});
    f.db.prepare('UPDATE print_queue_items SET quantity=?,childItemsJson=? WHERE id=1').run(changed.quantity, JSON.stringify(changed.childItems));
    assert.deepEqual(f.store.getPreformComponentChoices({ shop, items: [original, changed] }), {});
  }
  const f = fixture(t), original = card(1); f.add(original); f.save([original]);
  const overlay = { ...original, location: 'CHANGED', isRework: true, requiresCage: true,
    childItems: original.childItems.map(child => ({ ...child, location: 'OTHER', isRework: true, requiresCage: true })) };
  assert.equal(f.store.getPreformComponentChoices({ shop, items: [overlay] })['[1,0,"B"]'], 2);
});

test('choices remain for the same returned queue card and cannot leak across shops or deleted cards', t => {
  const f = fixture(t), original = card(1); f.add(original); f.save([original]);
  f.db.prepare("UPDATE print_queue_items SET stageKey='in_build' WHERE id=1").run();
  f.db.prepare("UPDATE print_queue_items SET stageKey='needs_printed' WHERE id=1").run();
  assert.equal(f.store.getPreformComponentChoices({ shop, items: [original] })['[1,0,"B"]'], 2);
  assert.deepEqual(f.store.getPreformComponentChoices({ shop: 'another-shop', items: [original] }), {});
  f.db.prepare("UPDATE print_queue_items SET removedAt='deleted' WHERE id=1").run();
  assert.deepEqual(f.store.getPreformComponentChoices({ shop, items: [original] }), {});
});

test('invalid, changed and reserved confirmations do not alter prior saved decisions and multi-card writes roll back', t => {
  const f = fixture(t), first = card(1), second = card(2); f.add(first); f.add(second); f.save([first], 1);
  const before = f.db.prepare('SELECT * FROM preform_component_choices').all();
  f.db.prepare("INSERT INTO preform_project_items VALUES(?,?,?)").run(shop, 2, 'reserved');
  assert.throws(() => f.save([first, second], 3), { code: 'PREFORM_COMPONENT_SELECTION_STALE' });
  assert.deepEqual(f.db.prepare('SELECT * FROM preform_component_choices').all(), before, 'a later reserved card rolls back the earlier write');
  f.db.prepare('DELETE FROM preform_project_items').run();
  f.db.prepare('UPDATE print_queue_items SET quantity=5 WHERE id=1').run();
  assert.throws(() => f.save([first], 2), { code: 'PREFORM_COMPONENT_SELECTION_STALE' });
  assert.deepEqual(f.db.prepare('SELECT * FROM preform_component_choices').all(), before);
  const checked = f.review([second]);
  assert.throws(() => f.store.savePreformComponentChoices({ shop, items: [second], review: checked,
    selection: { fingerprint: checked.fingerprint, selectedKeys: [checked.groups[0].parts[0].key],
      quantities: [{ key: checked.groups[0].parts[0].key, quantity: 99 }] }, userId: 'Alex' }), { code: 'PREFORM_COMPONENT_QUANTITY_INVALID' });
  assert.deepEqual(f.db.prepare('SELECT * FROM preform_component_choices').all(), before);
});
