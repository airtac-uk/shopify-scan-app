const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const source = fs.readFileSync(path.join(__dirname, '../../frontend/public/js/pick-list.js'), 'utf8');
const frontend = vm.createContext({
  console, URL, document: { cookie: '', addEventListener() {} },
  window: { location: { origin: 'http://test.local' } },
});
vm.runInContext(source, frontend);
const format = update => frontend.formatAwaitingPrintQueueMessage(update);

test('FDM order-linked reuse is reported without claiming printed or put-away parts are still queued', () => {
  const message = format({ queues: { fdm: { queueKey: 'fdm', existingOrderSkus: ['FDM-PART'], alreadyQueuedSkus: ['FDM-PART'] } } });
  assert.equal(message, 'FDM Print Queue: FDM-PART already requested for this order.');
  assert.doesNotMatch(message, /already queued|already in the print queue|Needs Printed/);
});

test('source reuse alone is visible, and newly added units take precedence over existing-order and generic queue status', () => {
  assert.equal(format({ queues: { fdm: { queueKey: 'fdm', existingOrderSkus: ['OLD'] } } }),
    'FDM Print Queue: OLD already requested for this order.');
  const message = format({ queues: { fdm: { queueKey: 'fdm', addedSkus: [' same ', 'SAME'],
    existingOrderSkus: ['SAME', 'old'], alreadyQueuedSkus: ['same', 'OLD', 'OTHER'] } } });
  assert.equal(message, 'FDM Print Queue: added SAME to Needs Printed; OLD already requested for this order; OTHER already queued.');
});

test('mixed-queue feedback retains SLS wording and applies order-linked wording only to FDM', () => {
  assert.equal(format({ queues: {
    sls: { queueKey: 'sls', addedSkus: ['SLS-NEW'], alreadyQueuedSkus: ['SLS-OLD'], existingOrderSkus: ['SLS-OLD'] },
    fdm: { queueKey: 'fdm', existingOrderSkus: ['FDM-OLD'], alreadyQueuedSkus: ['FDM-OLD'] },
  } }), 'Print Queue: added SLS-NEW to Needs Printed; SLS-OLD already queued. FDM Print Queue: FDM-OLD already requested for this order.');
});

test('top-level fallback also avoids duplicate or misleading same-order status', () => {
  assert.equal(format({ addedSkus: ['new'], existingOrderSkus: ['NEW', 'old'], alreadyQueuedSkus: ['new', 'old', 'OTHER'] }),
    'Print queue: added NEW to Needs Printed; OLD already requested for this order; OTHER already in the print queue.');
});

test('empty updates and prior SLS-only responses keep their existing output', () => {
  assert.equal(format(null), '');
  assert.equal(format({}), '');
  assert.equal(format({ queues: { sls: { queueKey: 'sls', alreadyQueuedSkus: ['SLS-PART'] } } }), 'Print Queue: SLS-PART already queued.');
});

test('dismissed FDM requests explain that the deleted print job was not added again', () => {
  const message = format({ queues: { fdm: { queueKey: 'fdm', dismissedSkus: [' old ', 'OLD'],
    existingOrderSkus: ['OLD'], alreadyQueuedSkus: ['old'] } } });
  assert.equal(message, 'FDM Print Queue: OLD previously removed from print list; not added again.');
  assert.doesNotMatch(message, /already requested|already queued|Needs Printed/);
});

test('fresh additions retain priority and top-level dismissed results work with old response shapes', () => {
  assert.equal(format({ addedSkus: ['new'], dismissedSkus: ['NEW', 'old'], existingOrderSkus: ['OLD'],
    alreadyQueuedSkus: ['new', 'OLD', 'OTHER'] }),
  'Print queue: added NEW to Needs Printed; OLD previously removed from print list; not added again; OTHER already in the print queue.');
  assert.equal(format({ queues: { sls: { queueKey: 'sls', addedSkus: ['SLS'] },
    fdm: { queueKey: 'fdm', dismissedSkus: ['FDM'] } } }),
  'Print Queue: added SLS to Needs Printed. FDM Print Queue: FDM previously removed from print list; not added again.');
});
