const test = require('node:test');
const assert = require('node:assert/strict');
const { preformBuildName, preformProjectName, preformDownloadName } = require('../preformBuildNames');

test('build labels lead with London day/month and exact position before the unique identifier', () => {
  assert.equal(preformBuildName({ id: 'sls-build-unique-02', createdAt: '2026-12-16T12:00:00Z', index: 2, total: 4 }),
    '16/12 2 of 4 - sls-build-unique-02');
  assert.equal(preformBuildName({ id: 'sls-build-summer', createdAt: '2026-07-01T23:30:00Z', total: 1 }),
    '02/07 1 of 1 - sls-build-summer');
});

test('legacy timestamp IDs provide a stable date, and download names use safe date separators', () => {
  const manifest = { buildId: 'sls-build-2026-12-14T15-30-00-000Z-hash', preformBuilds: [{}, {}, {}] };
  assert.equal(preformProjectName(manifest), `14/12 1 of 3 - ${manifest.buildId}`);
  assert.equal(preformDownloadName(manifest), `14-12 1 of 3 - ${manifest.buildId}-review.form`);
  assert.doesNotMatch(preformDownloadName(manifest), /[\/\r\n]/);
});

test('invalid build positions cannot create misleading labels', () => {
  for (const pair of [[0, 2], [3, 2], [1.5, 3], [1, 0]]) {
    assert.throws(() => preformBuildName({ index: pair[0], total: pair[1] }), TypeError);
  }
});
