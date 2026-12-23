const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const source = fs.readFileSync(path.join(__dirname, '../../frontend/public/js/pick-list.js'), 'utf8');
const group = { id: 'group-1', title: 'Kit', quantity: 2 };
const plate = { sku: 'PLATE', quantity: 2, pickType: 'DROP IN', location: 'A1-B2' };
const extras = {
  orderLineId: 'BUNDLE:group-1', bundleExtras: true, sku: 'KIT', title: 'Bundle extras', quantity: 2,
  bundleGroupId: group.id, bundleGroupTitle: group.title, bundleGroupQuantity: group.quantity, ownPickRow: null,
  mustPick: [plate], deskItems: [{ sku: 'SCREW', quantity: 4, pickType: 'DESK ITEM' }], reviewItems: [],
  builderItems: [],
};

function frontend(lines, items = []) {
  const nodes = [];
  function createElement(tag) {
    const node = {
      tag, classList: { add() {}, toggle() {} }, appendChild() {}, append() {}, setAttribute() {},
      addEventListener(event, callback) { this[event] = callback; },
    };
    nodes.push(node);
    return node;
  }
  const context = vm.createContext({
    console, URL, lines, items, setTimeout() {},
    document: { createElement, addEventListener() {}, getElementById: () => createElement('div') },
    window: { location: { origin: 'http://fixture' } },
  });
  const run = (script) => vm.runInContext(script, context);
  run(source);
  run(`lastRenderedLineItems = lines; currentOrderBarcode = 'AT38664'; hasRenderedPickList = true;`);
  function render(picker) {
    nodes.length = 0;
    run(`pickerModeEnabled = ${picker}; renderCurrentOrderSection();`);
    return nodes.map((node) => node.textContent).filter(Boolean);
  }
  return { run, render, nodes };
}

test('bundle extras identify the parent but only components can be picked or requested', () => {
  const { render, nodes, run } = frontend([extras]);
  const picker = render(true);
  assert.ok(picker.includes('Bundle extras'));
  assert.ok(picker.includes('For KIT x2'));
  assert.ok(picker.includes('PLATE x2'));
  assert.ok(!picker.includes('SCREW x4'));
  assert.equal(nodes.filter(node => node.type === 'checkbox').length, 1);
  assert.deepEqual(Array.from(run('buildAwaitingPartsCatalog(lines).keys()')), ['PLATE', 'SCREW']);
  assert.ok(render(false).includes('SCREW x4'));
});

test('desk-only extras are hidden in picker mode and builder-only extras never create blank cards', () => {
  const { render } = frontend([{ ...extras, mustPick: [] }]);
  assert.ok(!render(true).includes('Bundle extras'));
  assert.ok(render(false).includes('Bundle extras'));
  const builderOnly = { ...extras, mustPick: [], deskItems: [], builderItems: [{ sku: 'RACK', pickType: 'RACKED' }] };
  assert.ok(!frontend([builderOnly]).render(false).includes('Bundle extras'));
});

test('two bundles and an identical standalone row keep separate picked counts after a refresh', () => {
  const standalone = { orderLineId: 'line-1', sku: 'PLATE', quantity: 2, mustPick: [plate] };
  const other = { ...extras, orderLineId: 'BUNDLE:group-2', bundleGroupId: 'group-2' };
  const { render, nodes, run } = frontend([standalone, extras, other]);
  run('currentPickedRowCounts.set(getPickRowKey(lines[0].mustPick[0], "Must Pick", 0), 2)');
  const boxes = () => nodes.filter(node => node.type === 'checkbox');
  render(true);
  assert.deepEqual(boxes().map(node => node.checked), [true, false, false]);
  const second = boxes()[1];
  second.checked = true;
  second.click({ stopPropagation() {} });
  render(true);
  assert.deepEqual(boxes().map(node => node.checked), [true, true, false]);
});

test('children with no parent SKU retain separate picking progress and only use unambiguous old counts', () => {
  const child = { orderLineId: 'a', bundleGroupId: 'group-a', sku: 'A', mustPick: [plate] };
  const other = { ...child, orderLineId: 'b', bundleGroupId: 'group-b' };
  const standalone = { orderLineId: 'c', sku: 'PLATE', mustPick: [plate] };
  for (const [lines, expected] of [
    [[child], [true]],
    [[child, other], [false, false]],
    [[child, standalone], [false, true]],
  ]) {
    const { nodes, render, run } = frontend(lines);
    run('pickerModeEnabled = true; currentPickedRowCounts.set(getPickRowKey(lines[0].mustPick[0], "Must Pick", 0), 2); prunePickedRowCountsToRenderedRows()');
    render(true);
    assert.deepEqual(nodes.filter(node => node.type === 'checkbox').map(node => node.checked), expected);
  }
});

test('Awaiting Parts counts actual pieces across a child and a partially covered parent requirement', () => {
  const bolt = { sku: 'BOLT', quantity: 1, note: '2pcs' };
  const { run } = frontend([
    { orderLineId: 'a', sku: 'A', bundleGroupId: group.id, mustPick: [bolt] },
    { ...extras, mustPick: [{ ...bolt, quantity: 3, note: '' }] },
  ]);
  assert.equal(run('buildAwaitingPartsCatalog(lines).get("BOLT").quantity'), 5);
});

test('builder adds eligible extras to the existing bundle once and packer and QC keep the ordered items', () => {
  const items = [
    { id: 'a', sku: 'BASE', quantity: 2, bundleGroup: group },
    { id: 'b', sku: 'OTHER', quantity: 2, bundleGroup: group },
    { id: 'sale', sku: 'KIT', quantity: 1 },
  ];
  const base = { sku: 'BASE', quantity: 2, pickType: 'RACKED' };
  const lines = [
    { orderLineId: 'a', sku: 'BASE', bundleGroupId: group.id, mustPick: [base], builderItems: [base] },
    { orderLineId: 'b', sku: 'OTHER', bundleGroupId: group.id, builderItems: [] },
    { orderLineId: 'sale', sku: 'KIT', builderItems: [] },
    { ...extras, builderItems: [plate, { sku: 'RACK', quantity: 6, pickType: 'RACKED', hiddenByShowPick: true },
      { sku: 'INSERT', quantity: 2, typeRaw: 'Adapter' }] },
  ];
  const { run } = frontend(lines, items);
  assert.deepEqual(Array.from(run('findLineSummariesForOrderItem(items[2]).map(line => line.orderLineId)')), ['sale']);
  run('verifyModeEnabled = true; buildVerifyState(items, {})');
  assert.deepEqual(Array.from(run('verifyItems.map(row => row.sku).sort()')), ['BASE', 'KIT', 'OTHER']);
  run('verifyModeEnabled = false; qcModeEnabled = true; buildVerifyState(items, {})');
  assert.deepEqual(Array.from(run('verifyItems[0].bundleParts.map(part => part.sku)')), ['BASE', 'OTHER']);
  run('qcModeEnabled = false; wholesaleModeEnabled = true; buildVerifyState(items, {"bundle:group-1": 1})');
  assert.equal(run('verifyItems.length'), 1);
  assert.equal(run('verifyItems[0].requiredQty'), 2);
  assert.equal(run('verifyItems[0].scannedQty'), 1);
  assert.deepEqual(Array.from(run('verifyItems[0].bundleParts.map(part => part.sku + "/" + part.quantity)')),
    ['BASE/2', 'RACK/6', 'INSERT/2']);
  assert.equal(run('getBuilderOrderItems([items[2]]).length'), 0);
});
