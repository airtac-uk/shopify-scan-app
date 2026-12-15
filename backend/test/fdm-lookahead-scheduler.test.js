const test = require('node:test');
const assert = require('node:assert/strict');
const { startFdmLookaheadScheduler } = require('../fdmLookaheadScheduler');

test('background lookahead starts once, coalesces overlapping ticks and stops cleanly without printer actions', async () => {
  const calls = [], timers = [], cleared = [];
  let release;
  const service = { async refresh({ shop }) { calls.push(shop); await new Promise(resolve => { release = resolve; }); } };
  const scheduler = startFdmLookaheadScheduler({ service, listShops: () => ['shop'], timers: {
    setTimeout: callback => { timers.push(callback); return 'initial'; }, setInterval: callback => { timers.push(callback); return 'repeat'; },
    clearTimeout: id => cleared.push(id), clearInterval: id => cleared.push(id) } });
  const first = scheduler.tick(); await Promise.resolve(); await scheduler.tick();
  assert.deepEqual(calls, ['shop']); release(); await first;
  scheduler.stop(); await scheduler.tick();
  assert.deepEqual(calls, ['shop']); assert.deepEqual(cleared, ['initial', 'repeat']);
});

test('one failed shop does not erase its old queue or stop another shop, and errors never leak secrets', async () => {
  const calls = [], logs = [];
  const scheduler = startFdmLookaheadScheduler({ listShops: () => ['bad', 'good'],
    service: { async refresh({ shop }) { calls.push(shop); if (shop === 'bad') throw new Error('Bearer private-test-credential'); } },
    log: message => logs.push(message), timers: { setTimeout() {}, setInterval() {}, clearTimeout() {}, clearInterval() {} } });
  await scheduler.tick(); scheduler.stop();
  assert.deepEqual(calls, ['bad', 'good']); assert.equal(logs.length, 1); assert.doesNotMatch(logs[0], /Bearer|private-test/);
});
