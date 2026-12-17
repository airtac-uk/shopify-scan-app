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

test('requested colour swatches describe the request independently from a suggested physical spool', () => {
  const feeds = availableFeeds({ filamentFeeds: [feed(0, '#00AE42'), feed(2, '#A03CF7')] }, now);
  const purple = suggestSlots({ name: 'Purple' }, feeds);
  assert.equal(purple.requestedColour, 'Purple'); assert.equal(purple.requestedColourHex, '#9030C0');
  assert.deepEqual(purple.suggestedSlots, [{ amsId: 0, slotId: 2 }]);
  assert.notEqual(purple.requestedColourHex, feeds[1].colourHex, 'a named colour family is not the exact loaded spool colour');
  assert.equal(suggestSlots({ colourHex: '#161616FF' }, feeds).requestedColourHex, '#000000');
  assert.equal(suggestSlots({ colourHex: '#42A1FF' }, feeds).requestedColourHex, '#42A1FF');
  assert.equal(suggestSlots({ name: 'Unspecified finish' }, feeds).requestedColourHex, null);
  assert.equal(suggestSlots({ name: 'Black and white' }, feeds).requestedColourHex, null);
});

test('charcoal may be suggested for Black without being represented as an exact Black match', () => {
  const feeds = availableFeeds({ filamentFeeds: [feed(2, '#202020')] }, now);
  const match = suggestSlots({ name: 'Black' }, feeds);
  assert.equal(match.requestedColourHex, '#000000'); assert.equal(feeds[0].colourHex, '#202020');
  assert.deepEqual(match.suggestedSlots, [{ amsId: 0, slotId: 2 }]);
  assert.equal('automaticSlot' in match, false); assert.equal('selectedSlot' in match, false);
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
