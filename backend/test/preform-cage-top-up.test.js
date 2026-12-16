const assert = require('node:assert/strict');
const test = require('node:test');
const { rebuildCagedTopUp } = require('../preformCageTopUp');
const jobs = (prefix, count) => Array.from({ length: count }, (_, n) => ({ instanceName: `${prefix}-${n}` }));

test('cage top-up packs saved and incoming work together in fresh scenes and reports exact overflow', async () => {
  const originalJobs = jobs('saved', 3), additions = jobs('new', 4), calls = [], discarded = [];
  const result = await rebuildCagedTopUp({ originalJobs, additions,
    async createCandidate(input) {
      calls.push(input);
      return { id: calls.length, jobs: input.slice(0, 5) };
    }, async discardCandidate(build) { discarded.push(build.id); },
  });
  assert.deepEqual(calls, [[...originalJobs, ...additions]]);
  assert.deepEqual(result.build.jobs, [...originalJobs, ...additions.slice(0, 2)]);
  assert.deepEqual(result.acceptedJobs, additions.slice(0, 2));
  assert.deepEqual(result.overflowJobs, additions.slice(2));
  assert.deepEqual(discarded, []);
});

test('a native candidate that displaces saved parts is discarded, never committed', async () => {
  const originalJobs = jobs('saved', 3), additions = jobs('new', 8), discarded = [];
  let sequence = 0;
  const result = await rebuildCagedTopUp({ originalJobs, additions,
    async createCandidate(input) { return { id: ++sequence, jobs: input.slice(-5) }; },
    async discardCandidate(build) { discarded.push(build.id); },
  });
  assert.deepEqual(discarded, [1, 2]);
  assert.deepEqual(result.build.jobs, [...originalJobs, ...additions.slice(0, 2)]);
  assert.equal(result.acceptedJobs.length + result.overflowJobs.length, additions.length);
});

test('quantity-free cage fill tries the native capacity once and retains every saved and fixed addition', async () => {
  const originalJobs = jobs('saved', 3), additions = jobs('fixed', 2), fillJobs = jobs('fill', 1000);
  const calls = [], discarded = [];
  const result = await rebuildCagedTopUp({ originalJobs, additions, fillJobs,
    async createCandidate(input) { calls.push(input); return { id: calls.length, jobs: input.slice(0, 205) }; },
    async discardCandidate(build) { discarded.push(build.id); },
  });
  assert.equal(result.fillCount, 200);
  assert.equal(result.fillLimitReached, false);
  assert.equal(result.build.jobs.length, 205);
  assert.ok(calls.every(input => originalJobs.every(job => input.includes(job))));
  assert.ok(calls.slice(1).every(input => additions.every(job => input.includes(job))));
  assert.deepEqual(calls.map(input => input.length), [5, 1005], 'no growing 128/256/512-copy trials');
  assert.deepEqual(discarded, [1]);
});

test('a small native capacity is used exactly rather than replaced with a fixed guess', async () => {
  const originalJobs = jobs('saved', 2), fillJobs = jobs('fill', 19), calls = [];
  const result = await rebuildCagedTopUp({ originalJobs, additions: [], fillJobs,
    async createCandidate(input) { calls.push(input); return { jobs: input }; },
    async discardCandidate() { assert.fail('the first complete native-capacity trial fits'); },
  });
  assert.deepEqual(calls, [[...originalJobs, ...fillJobs]]);
  assert.equal(result.fillCount, 19);
  assert.equal(result.fillLimitReached, true);
});

test('an overflowing native fill cannot evict saved work or prior accepted additions', async () => {
  const originalJobs = jobs('saved', 3), additions = jobs('fixed', 2), fillJobs = jobs('fill', 1000);
  let sequence = 0;
  const result = await rebuildCagedTopUp({ originalJobs, additions, fillJobs,
    async createCandidate(input) { return { id: ++sequence, jobs: input.slice(-25) }; },
    async discardCandidate() {},
  });
  assert.ok(result.build.jobs.some(job => job.instanceName === 'saved-0'));
  assert.ok(result.build.jobs.some(job => job.instanceName === 'fixed-0'));
  assert.ok(result.fillCount > 0 && result.fillCount <= 20);
});

test('fixed additions use the final cage metadata when later fill candidates regroup their cohort', async () => {
  const originalJobs = jobs('saved', 1), additions = jobs('stock', 2), fillJobs = jobs('fill', 1000);
  const result = await rebuildCagedTopUp({ originalJobs, additions, fillJobs,
    async createCandidate(input) {
      return { jobs: input.slice(0, 10).map(job => ({ ...job, cageName: `Cage for ${input.length}`,
        cageSettings: { label: `Cage for ${input.length}` } })) };
    }, async discardCandidate() {},
  });
  for (const job of result.acceptedJobs) {
    assert.deepEqual(job, result.build.jobs.find(final => final.instanceName === job.instanceName));
  }
  assert.equal(result.acceptedJobs.find(job => job.instanceName === 'stock-0').cageName, 'Cage for 1003');
});

test('a full build offers no candidate and does not replace the original layout', async () => {
  const originalJobs = jobs('saved', 3), additions = jobs('new', 2);
  const result = await rebuildCagedTopUp({ originalJobs, additions, fillJobs: jobs('fill', 1000),
    async createCandidate() { return { jobs: originalJobs }; }, async discardCandidate() {},
  });
  assert.equal(result.build, null);
  assert.deepEqual(result.acceptedJobs, []);
  assert.deepEqual(result.overflowJobs, additions);
});

test('fill reduces a complete cage batch when that cage does not fit the remaining space', async () => {
  const originalJobs = jobs('saved', 3), fillJobs = jobs('fill', 1000);
  const offered = [];
  const result = await rebuildCagedTopUp({ originalJobs, additions: [], fillJobs,
    async createCandidate(input) {
      offered.push(input.length - originalJobs.length);
      return { jobs: input.length > 19 ? originalJobs : input };
    }, async discardCandidate() {},
  });
  assert.equal(result.fillCount, 15);
  assert.deepEqual(offered, [1000, 500, 250, 125, 62, 31, 15]);
  assert.deepEqual(result.build.jobs, [...originalJobs, ...fillJobs.slice(0, 15)]);
});

test('a failed fill preserves accepted fixed additions and tries the final single copy', async () => {
  const originalJobs = jobs('saved', 2), additions = jobs('fixed', 1), fillJobs = jobs('fill', 3);
  const offered = [], discarded = [];
  const result = await rebuildCagedTopUp({ originalJobs, additions, fillJobs,
    async createCandidate(input) {
      offered.push(input);
      return { id: offered.length, jobs: input.filter(job => !job.instanceName.startsWith('fill-')) };
    }, async discardCandidate(build) { discarded.push(build.id); },
  });
  assert.deepEqual(offered.map(input => input.length), [3, 6, 4]);
  assert.deepEqual(discarded, [2, 3]);
  assert.deepEqual(result.build.jobs, [...originalJobs, ...additions]);
  assert.deepEqual(result.acceptedJobs, additions);
  assert.equal(result.fillCount, 0);
});

test('native errors remain errors and cannot turn into a smaller successful layout', async () => {
  const error = Object.assign(new Error('Invalid native cage'), { code: 'PREFORM_PACKING_INVALID' });
  await assert.rejects(rebuildCagedTopUp({ originalJobs: jobs('saved', 1), additions: jobs('new', 1),
    async createCandidate() { throw error; }, async discardCandidate() {},
  }), value => value === error);
});
