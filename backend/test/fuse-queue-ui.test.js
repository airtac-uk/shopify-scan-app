'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const source = fs.readFileSync(path.join(__dirname, '../../frontend/public/js/print-queue.js'), 'utf8');
const custom = {
  id: 1, sourceType: 'custom', title: 'Left adapter', customFileName: 'adapter <left>.stl', quantity: 6, stageKey: 'printing',
};
const build = {
  projectId: 'one/two', buildId: 'build #1', buildNumber: '23/12 · 1 of 4', quantity: 3, printer: 'SLS-1',
  status: 'PRINTING', layer: 32, layerCount: 80, buildHeightMm: 145, fullyPrinted: 1, partial: 1, notStarted: 1, unknown: 0,
};
const live = {
  status: 'live', syncedAt: '2026-12-24T03:00:00Z', printers: [
    { serial: 'SLS-1', name: 'Workshop A', online: true, run: build },
    { serial: 'SLS-2', name: 'Workshop B', online: true, run: { name: 'Unlinked <run>', status: 'PAUSED' } },
    { serial: 'SLS-3', missing: true },
    { serial: 'SLS-4', online: false, lastSeenAt: '2026-12-23T18:00:00Z' },
  ],
};

function queue(data, key = 'sls') {
  const elements = new Map();
  const element = id => {
    if (!elements.has(id)) elements.set(id, {
      classList: { toggle() {} }, addEventListener() {}, value: '', dataset: {}, style: {}, innerHTML: '', hidden: true,
    });
    return elements.get(id);
  };
  const state = { data };
  const context = vm.createContext({
    URL, URLSearchParams, window: { location: { origin: 'http://queue.test' }, addEventListener() {} },
    document: {
      body: { dataset: { printQueueKey: key }, classList: { toggle() {} } },
      addEventListener(name, callback) { if (name === 'DOMContentLoaded') state.start = callback; },
      querySelectorAll: () => [], getElementById: element,
    },
    setInterval(callback, delay) { state.poll = callback; state.delay = delay; },
    async fetch(url) {
      const isQueue = url.startsWith('/api/print-queue?');
      if (isQueue && !state.data) throw new Error('Network unavailable');
      return { ok: true, json: async () => ({ success: true, ...(isQueue ? state.data : {}) }) };
    },
  });
  vm.runInContext(source, context);
  const rendered = () => [...elements.values()].flatMap(node => [node.innerHTML, node.textContent]).join('\n');
  return { state, element, rendered, html: id => element(id).innerHTML, load: context.fetchPrintQueue };
}

// The column title and data-print-item-stage still identify the Printing stage.
function cardText(board) {
  return [...board.matchAll(/<article\b[^>]*>([\s\S]*?)<\/article>/g)]
    .map(match => match[1].replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim()).join('\n');
}
const progressDetails = /\b(?:printing|layers?|height|partial|started)\b|\d+\s+unknown|\d+\s*\/\s*80\b|145\s*mm/i;

test('SLS cards show split allocations by build and printer, with paused and unmatched work visible', async () => {
  const builds = [build, { ...build, buildId: 'build #2', buildNumber: '23/12 · 2 of 4', printer: 'SLS-2', status: 'PAUSED',
    quantity: 2, layer: 0, fullyPrinted: 0, partial: 0, notStarted: 0, unknown: 2 }];
  const { load, html } = queue({ items: [{ ...custom, fuseTracking: { builds } }], fuseTracking: live });
  await load();
  const page = fs.readFileSync(path.join(__dirname, '../../frontend/public/print_queue.html'), 'utf8');
  assert.doesNotMatch(page, /fuseCustomList|fuseCustomParts|Custom parts|fuseTracking|fusePrinters|Fuse printers|fuse-printer/);
  assert.match(page, /<p\b[^>]*id="fuseSyncWarning"[^>]*hidden/);
  const board = html('printQueueBoard');
  const stages = Array.from(board.matchAll(/data-print-drop-stage="([^"]+)"/g), m => m[1]);
  assert.deepEqual(stages, ['needs_printed', 'in_build', 'printing', 'pre_dye', 'post_dye', 'complete']);
  assert.match(board, /<h2>Printing<\/h2>/);
  assert.match(board, /<h3>Left adapter<\/h3>/);
  assert.doesNotMatch(board, /<p>adapter &lt;left&gt;\.stl<\/p>/);
  assert.match(board, /\/print_build\.html\?project=one%2Ftwo&amp;scene=build%20%231/);
  assert.match(board, /\/print_build\.html\?project=one%2Ftwo&amp;scene=build%20%232/);
  const card = cardText(board);
  assert.match(card, /×3.*Build 23\/12 · 1 of 4.*Workshop A.*×2.*Build 23\/12 · 2 of 4.*Workshop B.*Paused/);
  assert.match(card, /×1.*No matched build/);
  assert.doesNotMatch(card, /SLS-1|SLS-2/);
  assert.doesNotMatch(card, progressDetails);
});

test('one full allocation uses the card quantity once and retains the build link and printer name', async () => {
  const item = { ...custom, quantity: 3, savedBuild: { projectId: build.projectId, approved: true },
    fuseTracking: { builds: [build] } };
  const { state, load, html } = queue({ items: [item], fuseTracking: live });
  await load();
  const board = html('printQueueBoard');
  const card = cardText(board);
  assert.match(board, /class="print-queue-card__qty"[^>]*>x3<\/span>/);
  assert.equal(card.match(/[x×]\s*3\b/g)?.length, 1);
  assert.match(card, /Build 23\/12 · 1 of 4.*Workshop A/);
  assert.doesNotMatch(card, /SLS-1/);
  assert.doesNotMatch(card, progressDetails);
  state.data.items = [{ ...item, stageKey: 'complete', location: 'A12',
    fuseTracking: { builds: [{ ...build, status: 'FINISHED' }] } }];
  await load();
  const complete = cardText(html('printQueueBoard'));
  assert.match(complete, /A12.*×3.*Build 23\/12 · 1 of 4.*Workshop A/);
  assert.doesNotMatch(complete, /Finished/);
});

test('partial allocations keep their quantities, use serials without aliases and distinguish finished builds', async () => {
  const second = { ...build, buildId: 'build #2', buildNumber: '23/12 · 2 of 4', printer: 'SLS-2', quantity: 2, fullyPrinted: 0 };
  const finished = b => ({ ...b, status: 'FINISHED', fullyPrinted: b.quantity, partial: 0, notStarted: 0 });
  const data = (builds, stageKey = 'printing') => ({
    items: [{ ...custom, quantity: 5, stageKey, fuseTracking: { builds } }],
    fuseTracking: { ...live, printers: builds.map(b => ({
      serial: b.printer, online: true, run: b.status === 'FINISHED' ? null : b,
    })) },
  });
  const { state, load, html } = queue(data([build]));
  await load();
  assert.match(cardText(html('printQueueBoard')), /×3.*Build 23\/12 · 1 of 4.*SLS-1.*×2.*No matched build/);
  state.data = data([build, second]);
  await load();
  assert.doesNotMatch(cardText(html('printQueueBoard')), /Finished|No matched build/);
  state.data = data([build, finished(second)]);
  await load();
  const split = cardText(html('printQueueBoard'));
  assert.match(split, /×3.*SLS-1.*×2.*SLS-2.*Finished/);
  assert.doesNotMatch(split, progressDetails);
  state.data = data([finished(build), finished(second)], 'pre_dye');
  await load();
  assert.match(html('printQueueBoard'), /data-print-drop-stage="pre_dye"[\s\S]*data-print-item-stage="pre_dye"/);
  assert.doesNotMatch(cardText(html('printQueueBoard')), progressDetails);
});

test('an offline printer still warns on the job card without showing last-known amounts', async () => {
  const offline = { ...live.printers[0], online: false };
  const { load, html } = queue({ items: [{ ...custom, fuseTracking: { builds: [build] } }],
    fuseTracking: { ...live, printers: [offline] } });
  await load();
  const card = cardText(html('printQueueBoard'));
  assert.match(card, /Workshop A.*Offline/);
  assert.doesNotMatch(card, progressDetails);
});

test('custom STL cards hide the filename line but keep the original file for preview and download', async () => {
  const item = { ...custom, stageKey: 'needs_printed', customFileName: 'adapter <left>.STL',
    customFileUrl: 'https://drive.google.com/file/d/adapter/view' };
  const { load, html } = queue({ items: [item] });
  await load();
  const board = html('printQueueBoard');
  assert.doesNotMatch(board, /<p>adapter &lt;left&gt;\.STL<\/p>/);
  assert.match(board, /aria-label="Preview adapter &lt;left&gt;\.STL in 3D"/);
  assert.match(board, />Download file<\/a>/);
});

test('build-prep overstock uses a small badge and leaves operator notes intact', async () => {
  const stock = { id: 1, sku: 'BASE', typeRaw: 'SLS', sourceType: 'catalog', stageKey: 'in_build', quantity: 3,
    notes: 'Overstock added in build prep: sls-build-2026-12-23T10-58-22-283Z-51adae' };
  const { load, html } = queue({ items: [
    { ...stock, fuseTracking: { builds: [{ ...build, unknown: 1, omitted: 1, notStarted: 0 }] } },
    { ...stock, id: 2, stageKey: 'pre_dye', notes: stock.notes + '\r\nKeep <undyed>' },
    { ...stock, id: 3, notes: 'Check overstock before packing' },
  ] });
  await load();
  const board = html('printQueueBoard');
  assert.equal(board.match(/>Overstock<\/span>/g)?.length, 2);
  assert.equal(board.match(/class="print-queue-card__notes"/g)?.length, 2);
  assert.doesNotMatch(board, /Overstock added in build prep/);
  assert.match(board, /2 of 3 reported by Formlabs/);
  assert.doesNotMatch(cardText(board), progressDetails);
  assert.match(board, /Keep &lt;undyed&gt;/);
  assert.match(board, /Check overstock before packing/);
});

test('an old rework flag cannot put the PreForm exclusion badge on a prototype', async () => {
  const { load, html } = queue({ items: [{ ...custom, isRework: true, childItems: [{ sku: 'OLD', isRework: true }] }] });
  await load();
  assert.match(html('printQueueBoard'), /print-queue-card--custom/);
  assert.doesNotMatch(html('printQueueBoard'), /REWORK|Excluded from PreForm|print-queue-card--rework/);
});

test('live printer assignments refresh only on cards and a lost connection shows a compact warning', async () => {
  const data = run => ({ items: [{ ...custom, fuseTracking: { builds: [run] } }], fuseTracking: live });
  const { state, html, element, rendered } = queue(data(build));
  state.start();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(state.delay, 30000);
  const warning = element('fuseSyncWarning');
  assert.equal(warning.hidden, true);
  assert.match(cardText(html('printQueueBoard')), /Workshop A/);
  assert.doesNotMatch(rendered(), /Fuse printers|fuse-printer|Workshop B|Unlinked|SLS-3|SLS-4/);
  const poll = async next => {
    state.data = next;
    state.poll();
    await new Promise(resolve => setImmediate(resolve));
  };
  await poll(data({ ...build, printer: 'SLS-2', status: 'PAUSED' }));
  assert.match(cardText(html('printQueueBoard')), /Workshop B.*Paused/);
  assert.doesNotMatch(rendered(), /Fuse printers|fuse-printer|Workshop A|Unlinked|SLS-3|SLS-4/);
  await poll(null);
  assert.equal(warning.hidden, false);
  assert.match(warning.textContent, /Out of date.*Last sync/);
  assert.match(cardText(html('printQueueBoard')), /Workshop B.*Last reported · Paused/);
  await poll({ items: [], fuseTracking: live });
  assert.equal(warning.hidden, true);
  assert.doesNotMatch(rendered(), /Fuse printers|fuse-printer|Workshop [AB]|Unlinked|SLS-[1-4]/);
});

test('printer sync errors show text without a printer list', async () => {
  const { load, element, rendered } = queue({ items: [],
    fuseTracking: { ...live, status: 'error', message: 'Dashboard unavailable' } });
  await load();
  assert.equal(element('fuseSyncWarning').hidden, false);
  assert.match(element('fuseSyncWarning').textContent, /Dashboard unavailable/);
  assert.doesNotMatch(rendered(), /Fuse printers|fuse-printer|Workshop [AB]|Unlinked|SLS-[1-4]/);
});

test('manual jobs remain visible without credentials, complete cards and catalog parts stay on the board', async () => {
  const items = [
    { ...custom, stageKey: 'needs_printed', customFileName: 'Manual.step' },
    { ...custom, id: 2, stageKey: 'complete', customFileName: 'Done.3mf', fuseTracking: { builds: [build] } },
    { id: 3, sku: 'CATALOG', sourceType: 'catalog', quantity: 3, stageKey: 'printing', fuseTracking: { builds: [build] } },
  ];
  const { load, html, element } = queue({ items, fuseTracking: { status: 'unconfigured', message: 'Set up <credentials>' } });
  await load();
  assert.equal(element('fuseSyncWarning').hidden, false);
  assert.match(element('fuseSyncWarning').textContent, /Not connected.*Set up <credentials>/);
  assert.equal(html('fuseSyncWarning'), '');
  assert.match(html('printQueueBoard'), /Manual.step[\s\S]*Manual preparation · No matched build · Printer unassigned/);
  assert.match(html('printQueueBoard'), /CATALOG[\s\S]*SLS-1[\s\S]*Done\.3mf[\s\S]*SLS-1/);
});

test('unconfirmed runs retain a warning on the card', async () => {
  const builds = [{ ...build, status: 'UNCONFIRMED', printer: '' }];
  const items = [
    { ...custom, id: 2, customFileName: 'backlog.form', stageKey: 'needs_printed' },
    { ...custom, fuseTracking: { builds } },
  ];
  const { load, html } = queue({ items, fuseTracking: live });
  await load();
  assert.match(cardText(html('printQueueBoard')), /Printer unassigned.*Unconfirmed.*Verify this run/);
  assert.doesNotMatch(cardText(html('printQueueBoard')), progressDetails);
});

test('FDM keeps On printer and three columns without Fuse tracking', async () => {
  const item = { ...custom, stageKey: 'in_build', fuseTracking: { builds: [build] } };
  const { load, html, rendered } = queue({ items: [item], fuseTracking: live }, 'fdm');
  await load();
  assert.match(html('printQueueBoard'), /On printer/);
  assert.match(html('printQueueBoard'), /<p>adapter &lt;left&gt;\.stl<\/p>/);
  assert.equal(html('printQueueBoard').match(/data-print-drop-stage/g).length, 3);
  assert.doesNotMatch(html('printQueueBoard'), /SLS-1|fuse-allocation|data-print-drop-stage="printing"/);
  assert.doesNotMatch(rendered(), /Fuse printers|fuse-printer|Workshop [AB]/);
});
