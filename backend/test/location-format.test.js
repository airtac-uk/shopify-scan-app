const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const test = require('node:test');
const Database = require('better-sqlite3');
const { createSecondaryLocationStore, normalizeLocation, isValidLocation } = require('../secondaryLocations');

const frontend = { window: {} };
vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../../frontend/public/js/secondary-locations.js'), 'utf8'), frontend);

test('locations support variable length letter/digit groups, begin with a letter and have at least two dashes', () => {
  for (const input of ['XX-XX-XX', 'X-XX-X', 'XX-XXXX-XX', 'A-1-B', 'AB12-1234-9Z', 'A1-B2-C3-D4', `A-${'1'.repeat(116)}-B`]) {
    assert.equal(isValidLocation(input), true, input);
    assert.equal(frontend.window.SecondaryLocations.isValidLocation(input), true, input);
  }
  for (const input of ['', '1-AB-CD', '12-34-56', 'AB-CD', 'AB', 'AB--CD', '-A-B-C', 'A-B-C-', 'A-B-C D', 'A/B/C', 'A_B_C', 'A-B-C!', `A-${'1'.repeat(117)}-B`]) {
    assert.equal(isValidLocation(input), false, input);
    assert.equal(frontend.window.SecondaryLocations.isValidLocation(input), false, input);
  }
});

test('normalization capitalizes letters and standardizes dash spacing without guessing missing separators', () => {
  for (const [input, expected] of [
    [' ab - 1234 - cd ', 'AB-1234-CD'], ['a–12—b', 'A-12-B'], ['a-1-b-2', 'A-1-B-2'],
    ['rack 4', 'RACK 4'], ['a/b/c', 'A/B/C'], ['a--b', 'A--B'],
  ]) {
    assert.equal(normalizeLocation(input), expected);
    assert.equal(frontend.window.SecondaryLocations.normalizeLocation(input), expected);
  }
});

function fixture(t) {
  const db = new Database(':memory:'); t.after(() => db.close());
  const store = createSecondaryLocationStore(db);
  const row = { type: 'SLS', location: 'A-01-B', secondaryLocation: 'Legacy shelf location' };
  const args = (sku = 'PART') => ({ shop: 'shop', sku, row, syncToSheet: true, staff: 'Alex' });
  const state = (sku) => store.getSecondaryLocation(args(sku));
  const save = (location) => store.setSecondaryLocation({ ...args(), expectedToken: state().token, location });
  return { db, store, args, state, save };
}

test('the server persists uppercase locations for sheet sync and rejects malformed direct saves', (t) => {
  const f = fixture(t);
  assert.equal(f.save(' ab - 12 - c ').location, 'AB-12-C');
  assert.equal(f.store.getPendingSecondaryLocationSyncs()[0].location, 'AB-12-C');
  for (const value of ['1-12-C', 'AB-12', 'AB--C', 'AB/12/C']) {
    assert.throws(() => f.save(value), /Start the location with a letter/);
    assert.equal(f.state().location, 'AB-12-C');
  }
});

test('a malformed overstock location rolls back the entire put-away and all location updates', (t) => {
  const f = fixture(t);
  f.db.exec('CREATE TABLE job (putAway INTEGER); INSERT INTO job VALUES (0)');
  const updates = ['A-12-B', '1-12-B'].map((location, index) => ({
    ...f.args(`PART-${index}`), location, expectedToken: f.state(`PART-${index}`).token,
  }));
  assert.throws(() => f.store.commitSecondaryLocationUpdates(updates, () => {
    f.db.prepare('UPDATE job SET putAway = 1').run();
    return { reason: null };
  }), /Start the location with a letter/);
  assert.equal(f.db.prepare('SELECT putAway FROM job').get().putAway, 0);
  assert.equal(f.store.getPendingSecondaryLocationSyncs().length, 0);
});

test('legacy sheet locations remain readable and can still be cleared when overstock is empty', (t) => {
  const f = fixture(t);
  assert.equal(f.state().location, 'Legacy shelf location');
  assert.equal(f.save('').location, '');
});
