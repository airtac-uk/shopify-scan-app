const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

function editorFixture() {
  function element(tagName) {
    return {
      tagName, children: [], dataset: {}, handlers: {},
      set innerHTML(_) { this.children = []; },
      append(...children) { this.children.push(...children); },
      appendChild(child) { this.children.push(child); },
      addEventListener(name, handler) { this.handlers[name] = handler; },
      setAttribute(key, value) { this[key] = value; },
    };
  }
  function collect(node, tag) {
    return node.tagName === tag ? [node] : node.children.flatMap(child => collect(child, tag));
  }
  const results = element('div');
  const document = Object.assign(element('document'), {
    body: { dataset: { enableHidScan: 'true' } },
    getElementById: id => id === 'putAwayResults' ? results : null,
    createElement: element, createTextNode: () => element('text'), querySelectorAll: () => [],
  });
  const item = { sku: 'SKU/1', note: 'Sheet note', stageNotes: { build: 'Old', shipping: 'Box', qc: '' } };
  const context = vm.createContext({ document, window: { addEventListener() {}, confirm: () => false } });
  vm.runInContext(fs.readFileSync(path.join(__dirname, '../../frontend/public/js/putting-away.js'), 'utf8'), context);
  context.addScannedItem(item);
  context.renderScannedItems();
  const [panel] = collect(results, 'fieldset');
  const fields = Object.fromEntries(collect(panel, 'textarea').map(input => [input.name, input]));
  const [reset, save] = collect(panel, 'button');
  const status = collect(panel, 'span').find(node => node.role === 'status');
  function edit(key, value) {
    fields[key].value = value;
    fields[key].handlers.input();
  }
  return { context, item, panel, fields, edit, save, reset, status, inputs: () => collect(results, 'textarea') };
}

test('Part Explorer saves only edited fields, including a cleared note, and adopts the returned values', async () => {
  const f = editorFixture();
  assert.deepEqual(Object.keys(f.fields), ['build', 'shipping', 'qc']);
  assert.equal(f.fields.build.value, 'Old');
  assert.equal(f.fields.build.dataset.hasNote, 'true');
  assert.equal(f.fields.qc.dataset.hasNote, 'false');
  assert.equal(f.fields.shipping.value, 'Box');
  assert.equal(f.save.disabled, true);
  f.edit('build', '   ');
  f.edit('qc', '  First\n<second>  ');
  const stageNotes = { build: '', shipping: 'Changed elsewhere', qc: 'First\n<second>' };
  let request;
  f.context.fetch = async (url, options) => {
    request = { url, method: options.method, data: JSON.parse(options.body) };
    return { ok: true, json: async () => ({ success: true, stageNotes }) };
  };
  const saving = f.save.handlers.click();
  assert.equal(f.panel.disabled, true);
  await saving;
  assert.deepEqual(request, {
    url: '/api/parts/SKU%2F1/stage-notes', method: 'POST',
    data: { notes: { build: '', qc: 'First\n<second>' }, expected: { build: 'Old', qc: '' } },
  });
  assert.equal(f.panel.disabled, false);
  assert.equal(f.save.disabled, true);
  assert.equal(f.fields.shipping.value, 'Changed elsewhere');
  assert.equal(f.fields.qc.value, stageNotes.qc);
  assert.equal(f.fields.build.dataset.hasNote, 'false');
  assert.equal(f.fields.qc.dataset.hasNote, 'true');
  assert.equal(f.item.note, 'Sheet note');
  assert.equal(f.status.dataset.type, 'success');
});

test('Multiline typing, related card updates, cancelled navigation and network errors preserve the draft', async () => {
  const f = editorFixture();
  f.context.setupHidScan();
  for (const key of ['A', 'B', 'Enter']) f.context.document.handlers.keydown({ key, target: f.fields.build });
  f.edit('build', 'A\nB');
  f.context.renderScannedItems();
  assert.equal(f.inputs()[0].value, 'A\nB');
  assert.equal(f.context.canLeaveSelectedPart(), false);
  f.context.fetch = async () => { throw new Error('Connection lost'); };
  await f.save.handlers.click();
  assert.match(f.status.textContent, /Connection lost/);
  assert.equal(f.fields.build.value, 'A\nB');
  assert.equal(f.save.disabled, false);
  assert.equal(f.item.stageNotes.build, 'Old');
});

test('A concurrent edit keeps the draft, exposes the saved note and lets the operator discard changes', async () => {
  const f = editorFixture();
  f.edit('build', 'My draft');
  const stageNotes = { build: 'Another edit', shipping: 'New box', qc: '' };
  f.context.fetch = async () => ({ ok: false, json: async () => ({ success: false, stageNotes }) });
  await f.save.handlers.click();
  assert.match(f.status.textContent, /Another edit/);
  assert.equal(f.fields.build.value, 'My draft');
  assert.equal(f.fields.shipping.value, 'New box');
  f.reset.handlers.click();
  assert.equal(f.fields.build.value, 'Another edit');
  assert.equal(f.context.canLeaveSelectedPart(), true);
  assert.equal(f.save.disabled, true);
});
