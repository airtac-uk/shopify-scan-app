const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const source = fs.readFileSync(path.join(__dirname, '../../frontend/public/js/pick-list.js'), 'utf8');

function scanner({ touch = true } = {}) {
  let keydown;
  const orders = [];
  const parts = [];
  const focus = [];
  const input = {
    tagName: 'INPUT',
    type: 'text',
    focus: options => focus.push(options.preventScroll ? 'focus in place' : 'focus'),
    blur: () => focus.push('blur'),
  };
  const document = {
    body: { dataset: { enableHidScan: 'true' } },
    activeElement: input,
    getElementById: id => id === 'pickListBarcode' ? input : null,
    addEventListener(name, listener) { if (name === 'keydown') keydown = listener; },
  };
  const context = vm.createContext({
    orders, parts, document,
    window: {
      location: { origin: 'http://orders.test' },
      matchMedia: query => ({ matches: touch && query === '(pointer: coarse)' }),
      setTimeout: callback => callback(),
    },
    setTimeout: () => 1, clearTimeout() {},
    Date: { now: () => 100 },
  });
  vm.runInContext(source, context);
  vm.runInContext(`
    verifyModeEnabled = true;
    hasRenderedPickList = true;
    fetchPickList = code => orders.push(code);
    processVerifyScan = code => parts.push(code);
    setupHidScan();
  `, context);
  async function scan(code, target) {
    const prevented = [];
    for (const key of [...code, 'Enter']) {
      await keydown({ key, target, preventDefault: () => prevented.push(key) });
    }
    return prevented;
  }
  return { document, input, orders, parts, focus, scan, refocus: context.refocusBarcodeInputForScanner };
}

test('touch verification dismisses lookup without reopening the keyboard after a tap', () => {
  const { document, focus, refocus } = scanner();
  refocus();
  document.activeElement = { tagName: 'BUTTON' };
  refocus();
  assert.deepEqual(focus, ['blur']);
});

test('keyboard workstations keep the scanner input focused without scrolling', () => {
  const { focus, refocus } = scanner({ touch: false });
  refocus();
  assert.deepEqual(focus, ['focus in place']);
});

test('a scan after changing mode or tapping a button consumes Enter only for a scan', async () => {
  const { scan, orders, parts } = scanner();
  const button = { tagName: 'BUTTON' };
  assert.deepEqual(await scan('PART-123', { tagName: 'INPUT', type: 'checkbox' }), ['Enter']);
  assert.deepEqual(await scan('AT12345', button), ['Enter']);
  assert.deepEqual(await scan('', button), []);
  assert.deepEqual(orders, ['AT12345']);
  assert.deepEqual(parts, ['PART-123']);
});

test('typing in fields and working inside native dialogs does not trigger a document scan', async () => {
  const { scan, orders, parts, input } = scanner();
  for (const target of [
    input, { tagName: 'SELECT' }, { tagName: 'TEXTAREA' }, { isContentEditable: true },
    { tagName: 'INPUT', type: 'checkbox', closest: selector => selector === 'dialog[open]' },
  ]) {
    assert.deepEqual(await scan('AT12345', target), []);
  }
  assert.deepEqual(orders, []);
  assert.deepEqual(parts, []);
});
