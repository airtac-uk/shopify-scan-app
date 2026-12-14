const assert = require('node:assert/strict');
const test = require('node:test');
const { normalizePreformProgress, reportPreformProgress, withPreformProgress } = require('../preformProgress');

test('progress admits only fixed stages and real counters, never arbitrary worker labels or paths', () => {
  const value = normalizePreformProgress({ stage: 'importing', message: 'private token', label: '/private/file.stl',
    file: '/private/file.stl', completed: 3, total: 8, unit: 'models' });
  assert.equal(value.label, 'Adding models to the build');
  assert.equal(value.message, value.label);
  assert.equal(value.completed, 3);
  assert.equal(value.total, 8);
  assert.doesNotMatch(JSON.stringify(value), /private|token|\.stl/);
  const packing = normalizePreformProgress({ stage: 'packing', completed: -1, total: 100, percent: 97 });
  assert.equal(packing.completed, undefined);
  assert.equal(packing.total, undefined);
  assert.equal(packing.percent, undefined);
  assert.equal(normalizePreformProgress({ stage: 'untrusted' }), null);
  const reconnecting = normalizePreformProgress({ stage: 'reconnecting', message: 'private connection error' });
  assert.equal(reconnecting.label, 'Reconnecting to the build worker');
  assert.doesNotMatch(JSON.stringify(reconnecting), /private connection error/);
});

test('concurrent build contexts cannot report progress to each other and reporting failures do not fail packing', async () => {
  const a = [], b = [];
  await Promise.all([
    withPreformProgress(value => a.push(value.stage), async () => {
      reportPreformProgress({ stage: 'downloading' });
      await Promise.resolve();
      reportPreformProgress({ stage: 'packing' });
    }),
    withPreformProgress(value => b.push(value.stage), async () => {
      reportPreformProgress({ stage: 'importing' });
      await Promise.resolve();
      reportPreformProgress({ stage: 'saving' });
    }),
  ]);
  assert.deepEqual(a, ['downloading', 'packing']);
  assert.deepEqual(b, ['importing', 'saving']);
  assert.equal(await withPreformProgress(() => { throw new Error('Progress unavailable'); }, async () => {
    reportPreformProgress({ stage: 'packing' }); return 'packed';
  }), 'packed');
});
