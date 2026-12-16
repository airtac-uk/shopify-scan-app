const test = require('node:test');
const assert = require('node:assert/strict');
const { availableFeeds, suggestSlots, feedName } = require('../fdmFilamentRouting');

const now = Date.parse('2026-12-16T12:00:00Z');
const feed = (slotId, colourHex, extra = {}) => ({ amsId: 0, slotId, material: 'PLA', colourHex,
  verified: true, observedAt: new Date(now).toISOString(), ...extra });

test('AMS suggestions use fresh reported colours and never select a slot', () => {
  const feeds = availableFeeds({ filamentFeeds: [feed(0, '#161616'), feed(1, '#00AE42'), feed(2, '#A03CF7')] }, now);
  assert.deepEqual(suggestSlots({ name: 'AIRTAC Green / Standard' }, feeds).suggestedSlots, [{ amsId: 0, slotId: 1 }]);
  assert.deepEqual(suggestSlots({ name: 'Black' }, feeds).suggestedSlots, [{ amsId: 0, slotId: 0 }]);
  assert.deepEqual(suggestSlots({ colourHex: '#A03CF7' }, feeds).suggestedSlots, [{ amsId: 0, slotId: 2 }]);
  assert.ok(!('selectedSlot' in suggestSlots({ name: 'Green' }, feeds)));
  assert.match(suggestSlots({ name: 'Green' }, feeds).message, /Verify/);
});

test('unknown, stale, future and wrong-material feeds cannot be suggested', () => {
  const feeds = availableFeeds({ filamentFeeds: [feed(0, '#00AE42', { verified: false }),
    feed(1, '#00AE42', { observedAt: new Date(now - 30001).toISOString() }),
    feed(2, '#00AE42', { observedAt: new Date(now + 5001).toISOString() }),
    feed(3, '#00AE42', { material: 'PETG' })] }, now);
  assert.ok(feeds.every(entry => !entry.verified));
  assert.deepEqual(suggestSlots({ name: 'Green' }, feeds).suggestedSlots, []);
  assert.deepEqual(suggestSlots({ name: 'Black and white' }, feeds).suggestedSlots, []);
});

test('slot labels use the physical one-based display numbers', () => {
  assert.equal(feedName({ amsId: 0, slotId: 3 }), 'AMS 1 · Slot 4');
  assert.equal(feedName({ amsId: 255, slotId: 0 }), 'External spool 1');
});
