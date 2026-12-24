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
  status: 'PRINTING', layer: 32, layerCount: 80, fullyPrinted: 1, partial: 1, notStarted: 1, unknown: 0,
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
  return { state, element, html: id => element(id).innerHTML, load: context.fetchPrintQueue };
}

test('SLS renders each allocation, its layer coverage and any unmatched copies only on queue cards', async () => {
  const builds = [build, { ...build, buildId: 'build #2', buildNumber: '23/12 · 2 of 4', printer: 'SLS-2', status: 'PAUSED',
    quantity: 2, layer: 0, fullyPrinted: 0, partial: 0, notStarted: 0, unknown: 2 }];
  const { load, html } = queue({ items: [{ ...custom, fuseTracking: { builds } }], fuseTracking: live });
  await load();
  const page = fs.readFileSync(path.join(__dirname, '../../frontend/public/print_queue.html'), 'utf8');
  assert.doesNotMatch(page, /fuseCustomList|fuseCustomParts|Custom parts/);
  assert.doesNotMatch(html('fusePrinters'), /adapter/);
  assert.match(html('printQueueBoard'), /3 of 6 printing/);
  assert.match(html('printQueueBoard'), /1 of 6 through final layer/);
  assert.match(html('printQueueBoard'), /project=one%2Ftwo&amp;scene=build%20%231/);
  const stages = Array.from(html('printQueueBoard').matchAll(/data-print-drop-stage="([^"]+)"/g), m => m[1]);
  assert.deepEqual(stages, ['needs_printed', 'in_build', 'printing', 'pre_dye', 'post_dye', 'complete']);
  assert.match(html('printQueueBoard'), /<h3>Left adapter<\/h3>/);
  assert.doesNotMatch(html('printQueueBoard'), /<p>adapter &lt;left&gt;\.stl<\/p>/);
  assert.match(html('printQueueBoard'), /×3.*\/print_build\.html\?project=one%2Ftwo.*Build 23\/12 · 1 of 4[\s\S]*Workshop A[\s\S]*SLS-1/);
  assert.match(html('printQueueBoard'), /Layer 32 \/ 80.*1\/3 through final layer · inspect · 1 partial · 1 not started/);
  assert.match(html('printQueueBoard'), /×2.*2 of 4[\s\S]*Workshop B[\s\S]*Paused.*Layer 0 \/ 80.*2 unknown/);
  assert.match(html('printQueueBoard'), /×1 · No matched build · Printer unassigned/);
});

test('custom cards count copies on active printers separately from completed builds and refresh into Pre Dye', async () => {
  const second = { ...build, buildId: 'build #2', printer: 'SLS-2', quantity: 2, fullyPrinted: 0 };
  const finished = b => ({ ...b, status: 'FINISHED', fullyPrinted: b.quantity, partial: 0, notStarted: 0 });
  const data = (builds, stageKey = 'printing') => ({
    items: [{ ...custom, quantity: 5, stageKey, fuseTracking: { builds } }],
    fuseTracking: { ...live, printers: builds.map(b => ({
      serial: b.printer, online: true, run: b.status === 'FINISHED' ? null : b,
    })) },
  });
  const { state, load, html } = queue(data([build]));
  await load();
  assert.match(html('printQueueBoard'), /3 of 5 printing/);
  assert.match(html('printQueueBoard'), /×2 · No matched build/);
  state.data = data([build, second]);
  await load();
  assert.match(html('printQueueBoard'), /5 of 5 printing/);
  state.data = data([build, finished(second)]);
  await load();
  assert.match(html('printQueueBoard'), /3 of 5 printing/);
  assert.match(html('printQueueBoard'), /3 of 5 through final layer/);
  state.data = data([finished(build), finished(second)], 'pre_dye');
  await load();
  assert.doesNotMatch(html('printQueueBoard'), /of 5 printing/);
  assert.match(html('printQueueBoard'), /data-print-drop-stage="pre_dye"[\s\S]*data-print-item-stage="pre_dye"[\s\S]*5 of 5 through final layer/);
});

test('custom cards suppress live counts for stale, unconfirmed, inactive or inconsistent allocations', async () => {
  const { state, load, html } = queue();
  const offline = { ...live.printers[0], online: false };
  for (const [fleet, builds] of [
    [{ ...live, status: 'stale' }, [build]],
    [{ ...live, printers: [offline] }, [build]],
    [{ ...live, printers: [] }, [build]],
    [live, [build, build]],
    [live, [build, { ...build, buildId: 'build #2', quantity: 4 }]],
    ...['PAUSED', 'POSTCOAT', 'ABORTED', 'UNCONFIRMED', 'IN_BUILD'].map(status => [live, [{ ...build, status }]]),
  ]) {
    state.data = { items: [{ ...custom, fuseTracking: { builds } }], fuseTracking: fleet };
    await load();
    assert.match(html('printQueueBoard'), /Left adapter/);
    assert.doesNotMatch(html('printQueueBoard'), /of 6 printing/);
  }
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
  const stock = { id: 1, sku: 'BASE', sourceType: 'catalog', stageKey: 'in_build', quantity: 3,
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
  assert.doesNotMatch(board, /1 unknown/);
  assert.match(board, /Keep &lt;undyed&gt;/);
  assert.match(board, /Check overstock before packing/);
});

test('an old rework flag cannot put the PreForm exclusion badge on a prototype', async () => {
  const { load, html } = queue({ items: [{ ...custom, isRework: true, childItems: [{ sku: 'OLD', isRework: true }] }] });
  await load();
  assert.match(html('printQueueBoard'), /print-queue-card--custom/);
  assert.doesNotMatch(html('printQueueBoard'), /REWORK|Excluded from PreForm|print-queue-card--rework/);
});

test('the normal queue poll refreshes all Fuse printers even if no cards changed and flags a lost connection', async () => {
  const { state, html } = queue({ items: [], fuseTracking: live });
  state.start();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(state.delay, 30000);
  const fleet = html('fusePrinters');
  assert.equal(fleet.match(/class="fuse-printer"/g).length, 4);
  assert.match(fleet, /Workshop A.*Printing[\s\S]*Layer 32 \/ 80/);
  assert.match(fleet, /Workshop B.*Paused[\s\S]*Unmatched build[\s\S]*Unlinked &lt;run&gt;/);
  assert.match(fleet, /SLS-3.*Missing[\s\S]*SLS-4.*Offline[\s\S]*Last seen/);
  state.data = { items: [], fuseTracking: { ...live, printers: [{ ...live.printers[0], run: { ...build, layer: 35 } }] } };
  state.poll();
  await new Promise(resolve => setImmediate(resolve));
  assert.match(html('fusePrinters'), /Layer 35 \/ 80/);
  state.data = null;
  state.poll();
  await new Promise(resolve => setImmediate(resolve));
  assert.match(html('fusePrinters'), /Out of date[\s\S]*Last sync[\s\S]*Last reported · Printing/);
});

test('manual jobs remain visible without credentials, complete cards and catalog parts stay on the board', async () => {
  const items = [
    { ...custom, stageKey: 'needs_printed', customFileName: 'Manual.step' },
    { ...custom, id: 2, stageKey: 'complete', customFileName: 'Done.3mf', fuseTracking: { builds: [build] } },
    { id: 3, sku: 'CATALOG', sourceType: 'catalog', quantity: 3, stageKey: 'printing', fuseTracking: { builds: [build] } },
  ];
  const { load, html } = queue({ items, fuseTracking: { status: 'unconfigured', message: 'Set up <credentials>' } });
  await load();
  assert.match(html('fusePrinters'), /Not connected[\s\S]*Set up &lt;credentials&gt;/);
  assert.doesNotMatch(html('fusePrinters'), /class="fuse-printer"/);
  assert.match(html('printQueueBoard'), /Manual.step[\s\S]*Manual preparation · No matched build · Printer unassigned/);
  assert.match(html('printQueueBoard'), /CATALOG[\s\S]*SLS-1[\s\S]*Done\.3mf[\s\S]*SLS-1/);
});

test('unconfirmed runs cannot claim that a part has passed its final layer', async () => {
  const builds = [{ ...build, status: 'UNCONFIRMED', printer: '' }];
  const items = [
    { ...custom, id: 2, customFileName: 'backlog.form', stageKey: 'needs_printed' },
    { ...custom, fuseTracking: { builds } },
  ];
  const { load, html } = queue({ items, fuseTracking: live });
  await load();
  assert.match(html('printQueueBoard'), /Printer unassigned[\s\S]*Unconfirmed[\s\S]*Verify this run/);
  assert.doesNotMatch(html('printQueueBoard'), /through final layer/);
});

test('FDM keeps On printer and three columns without Fuse tracking', async () => {
  const item = { ...custom, stageKey: 'in_build', fuseTracking: { builds: [build] } };
  const { load, html } = queue({ items: [item], fuseTracking: live }, 'fdm');
  await load();
  assert.match(html('printQueueBoard'), /On printer/);
  assert.match(html('printQueueBoard'), /<p>adapter &lt;left&gt;\.stl<\/p>/);
  assert.equal(html('printQueueBoard').match(/data-print-drop-stage/g).length, 3);
  assert.doesNotMatch(html('printQueueBoard'), /SLS-1|fuse-allocation|data-print-drop-stage="printing"/);
  assert.equal(html('fusePrinters'), '');
});
