'use strict';

function normaliseColour(value) {
  const match = /^#?([0-9a-f]{6})(?:ff)?$/i.exec(String(value || '').trim());
  if (!match) return null;
  const hex = `#${match[1].toUpperCase()}`;
  return hex === '#161616' ? '#000000' : hex;
}

function feedName(feed) {
  if (feed.amsId === 255) return `External spool ${feed.slotId + 1}`;
  if (feed.amsId === 254) return 'External spool ID 254';
  const ams = feed.amsId < 16 ? `AMS ${feed.amsId + 1}` : `AMS ID ${feed.amsId}`;
  return `${ams} · Slot ${feed.slotId + 1}`;
}

function availableFeeds(status, now = Date.now()) {
  return (Array.isArray(status?.filamentFeeds) ? status.filamentFeeds : []).map(feed => {
    const age = now - Date.parse(feed.observedAt || '');
    const colourHex = normaliseColour(feed.colourHex);
    return { ...feed, colourHex, name: colourHex === '#000000' ? 'Black' : colourHex || 'Unknown colour',
      slotLabel: feedName(feed), verified: feed.verified === true
      && Number.isFinite(age) && age >= -5000 && age <= 30000 && feed.material === 'PLA' && Boolean(colourHex) };
  });
}

const references = {
  black: '#000000', white: '#FFFFFF', grey: '#808080', red: '#E03030', orange: '#FF8000',
  yellow: '#FFD800', green: '#00A040', blue: '#2050D0', purple: '#9030C0', pink: '#F070B0',
  brown: '#804820', tan: '#C8AA78', gold: '#D8AF30', silver: '#B8B8B8', cyan: '#00C0C8',
};
const aliases = { gray: 'grey', olive: 'green', lime: 'green', navy: 'blue', turquoise: 'cyan', teal: 'cyan',
  violet: 'purple', magenta: 'pink', beige: 'tan', sand: 'tan', bronze: 'brown' };
function colourName(value) {
  const tokens = String(value || '').toLowerCase().match(/[a-z]+/g) || [];
  const names = [...new Set(tokens.map(token => aliases[token] || token).filter(token => references[token]))];
  return names.length === 1 ? names[0] : null;
}
const rgb = hex => [1, 3, 5].map(offset => parseInt(hex.slice(offset, offset + 2), 16));
function distance(a, b) {
  const first = rgb(a), second = rgb(b);
  return Math.sqrt(first.reduce((sum, channel, index) => sum + (channel - second[index]) ** 2, 0));
}
function colourFamily(hex) {
  const [r, g, b] = rgb(hex), high = Math.max(r, g, b), low = Math.min(r, g, b), delta = high - low;
  if (high < 55) return 'black';
  if (delta < 28) return low > 215 ? 'white' : 'grey';
  let hue = high === r ? ((g - b) / delta) % 6 : high === g ? (b - r) / delta + 2 : (r - g) / delta + 4;
  hue = (hue * 60 + 360) % 360;
  if (hue < 18 || hue >= 345) return 'red';
  if (hue < 45) return high < 160 ? 'brown' : delta / high < .55 ? 'tan' : 'orange';
  if (hue < 70) return 'yellow';
  if (hue < 165) return 'green';
  if (hue < 200) return 'cyan';
  if (hue < 265) return 'blue';
  if (hue < 305) return 'purple';
  return 'pink';
}

// A suggestion is deliberately separate from the operator's selected slot.
// Colour names describe families; the loaded spool still needs checking.
function suggestSlots({ name = '', colourHex = null } = {}, feeds = []) {
  const hex = normaliseColour(colourHex), family = colourName(name), reference = hex || references[family];
  const verified = feeds.filter(feed => feed.verified && feed.material === 'PLA' && feed.colourHex);
  const requestedColour = String(name || hex || '').trim() || null;
  if (!reference) return { requestedColour, requestedColourHex: null, suggestedSlots: [], message: 'Choose a slot and verify its material and colour.' };
  const ranked = verified.map(feed => ({ feed, distance: distance(reference, feed.colourHex) }))
    .filter(entry => hex ? entry.distance <= 90
      : colourFamily(entry.feed.colourHex) === family
        || family === 'gold' && ['yellow', 'orange'].includes(colourFamily(entry.feed.colourHex))
        || family === 'silver' && colourFamily(entry.feed.colourHex) === 'grey')
    .sort((a, b) => a.distance - b.distance || a.feed.amsId - b.feed.amsId || a.feed.slotId - b.feed.slotId);
  const best = ranked[0];
  return { requestedColour, requestedColourHex: reference, suggestedSlots: best ? ranked.filter(entry => entry.distance <= best.distance + 12)
    .map(({ feed }) => ({ amsId: feed.amsId, slotId: feed.slotId })) : [],
  message: best ? 'Suggested from the reported colour. Verify the actual spool and slot before printing.'
    : 'No close colour match is reported. Load the required filament or choose and verify the correct slot.' };
}

module.exports = { normaliseColour, availableFeeds, feedName, suggestSlots };
