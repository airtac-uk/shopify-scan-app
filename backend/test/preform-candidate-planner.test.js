const test = require('node:test');
const assert = require('node:assert/strict');
const { CANDIDATE_POLICY, assignPlanningPriorities, createPreformCandidatePlanner, getPreformCageCohortKey } = require('../preformCandidatePlanner');

function copies(sku, count, extra = {}) {
  return Array.from({ length: count }, (_, index) => ({
    sku, quantity: 1, instanceName: `${sku} ${index + 1}/${count}`,
    planningEstimate: { massKg: 0.1, envelopeMl: 10, confidence: 'native' }, ...extra,
  }));
}
const valid = { packingValidation: { valid: true }, heightRatio: 0.98, massPackingDensity: 0.3 };
function fit(planner, offer, count = offer.jobs.length, metrics = valid) {
  return planner.recordResult({ offered: offer.jobs, buildJobs: offer.jobs.slice(0, count),
    overflowJobs: offer.jobs.slice(count), buildMetrics: metrics });
}

test('offers twice a useful material load instead of importing the whole backlog', () => {
  const planner = createPreformCandidatePlanner({ jobs: copies('ADAPTER', 100) });
  const offer = planner.next();
  assert.equal(offer.jobs.length, 24);
  assert.equal(offer.budget.offeredMassKg, 2.4);
  assert.equal(offer.deferredCount, 76);
  assert.equal(planner.remainingCount, 100, 'selection is not allocation');
  assert.equal(offer.estimated.massKg, 2.4);
});

test('space and ordinary-unit limits independently bound low-mass candidates', () => {
  const spatial = createPreformCandidatePlanner({
    jobs: copies('HOLLOW', 100, { planningEstimate: { massKg: 0.001, envelopeMl: 100, confidence: 'native' } }),
    packingConfig: { usableVolumeMl: 100 },
  });
  assert.equal(spatial.next().jobs.length, 4);
  const counted = createPreformCandidatePlanner({ jobs: copies('CLIP', 1000,
    { planningEstimate: { massKg: 0.0001, envelopeMl: 0.5, confidence: 'native' } }) });
  assert.equal(counted.next().jobs.length, CANDIDATE_POLICY.maxOrdinaryUnits);
});

test('small caged members cost whole cage units, so a thousand tiny parts can share one candidate', () => {
  const planner = createPreformCandidatePlanner({ jobs: copies('SHIM', 1000, { requiresCage: true,
    planningEstimate: { massKg: 0.0001, envelopeMl: 0.5, confidence: 'native' } }) });
  const offer = planner.next();
  assert.equal(offer.jobs.length, 1000);
  assert.equal(offer.estimated.ordinaryUnits, 0);
  assert.equal(offer.estimated.cageUnits, 8);
  assert.equal(offer.estimated.packingUnits, 8);
  assert.equal(offer.estimated.massKg, 0.22, 'part mass plus eight estimated cage frames');
  assert.equal(offer.estimated.envelopeMl, 820);
});

test('cage frame and label reserves are charged once per native-sized cohort batch', () => {
  const planner = createPreformCandidatePlanner({ jobs: copies('SHIM', 129, { requiresCage: true,
    planningEstimate: { massKg: 0.001, envelopeMl: 1, confidence: 'native', cageOverheadMassKg: 0.02, cageOverheadMl: 50 } }) });
  const offer = planner.next();
  assert.equal(offer.estimated.cageUnits, 2);
  assert.equal(offer.estimated.massKg, 0.169);
  assert.equal(offer.estimated.envelopeMl, 229);
});

test('raw model count remains bounded even for extremely small measured caged parts', () => {
  const planner = createPreformCandidatePlanner({ jobs: copies('PIN', 3000, { requiresCage: true,
    planningEstimate: { massKg: 0.00001, envelopeMl: 0.1, confidence: 'native' } }) });
  assert.equal(planner.next().jobs.length, 1000, 'three balanced batches stay under the 1200-model hard cap');
  assert.equal(planner.remainingCount, 3000);
});

test('an adapter spill does not divide its project-wide shim cohort into per-body cages', () => {
  const bodies = copies('ADAPTER', 3, { planningEstimate: { massKg: 1.1, envelopeMl: 10, confidence: 'native' } })
    .map((job, index) => ({ ...job, planning: { bundleKey: `adapter-${index}`, familyKey: 'ADAPTER', queuedAt: '2026-01-01' } }));
  const shims = copies('SHIM', 6, { requiresCage: true,
    planningEstimate: { massKg: .05, envelopeMl: 1, confidence: 'native' } })
    .map((job, index) => ({ ...job, planning: { bundleKey: `adapter-${Math.floor(index / 2)}`, familyKey: 'ADAPTER', queuedAt: '2026-01-02' } }));
  const planner = createPreformCandidatePlanner({ jobs: [...bodies, ...shims] });
  const first = planner.next();
  assert.deepEqual(first.jobs.map(job => job.sku), ['ADAPTER', 'ADAPTER'],
    'the whole shim cohort defers instead of using a body batch\'s remaining budget for a few shims');
  fit(planner, first);
  const second = planner.next();
  assert.equal(second.jobs.filter(job => job.sku === 'SHIM').length, 6);
  assert.equal(second.jobs.filter(job => job.sku === 'ADAPTER').length, 1);
  fit(planner, second);
  assert.equal(planner.remainingCount, 0);
  assert.equal(planner.summary().cageGrouping, 'project-sku-cohorts');
  assert.equal(planner.summary().fittedModels, 9);
});

test('same-SKU cage contents pool across parent families, queue dates and printer windows', () => {
  const caged = copies('FEED-LIP', 12, { requiresCage: true,
    planningEstimate: { massKg: .001, envelopeMl: 1, confidence: 'native' } })
    .map((job, index) => ({ ...job, planning: { familyKey: index < 2 ? 'ADAPTER-A' : 'ADAPTER-B',
      bundleKey: `different-kit-${index}`, queuedAt: `2026-01-${index < 2 ? '01' : '02'}` } }));
  const planner = createPreformCandidatePlanner({ jobs: [...copies('BODY', 1, { planning: { familyKey: 'ADAPTER-A' } }), ...caged] });
  const offer = planner.next({ buildIndex: 3 });
  assert.equal(offer.jobs.filter(job => job.requiresCage).length, 12);
  assert.equal(offer.estimated.cageUnits, 1);
  fit(planner, offer);
  assert.equal(planner.remainingCount, 0);
});

test('a complete equally dated cage cohort travels with the first bodies instead of after every body batch', () => {
  const planning = { familyKey: 'ADAPTER', queuedAt: '2026-12-18T10:00:00Z' };
  const planner = createPreformCandidatePlanner({ jobs: [...copies('BODY', 200, { planning }),
    ...copies('SHIM', 100, { planning, requiresCage: true,
      planningEstimate: { massKg: .001, envelopeMl: 1, confidence: 'native' } })] });
  const first = planner.next();
  assert.equal(first.jobs.filter(job => job.sku === 'SHIM').length, 100);
  assert(first.jobs.some(job => job.sku === 'BODY'));
  assert.equal(first.jobs[0].sku, 'SHIM');
  fit(planner, first);
  assert.equal(planner.remainingJobs.filter(job => job.sku === 'SHIM').length, 0);
  while (planner.remainingCount) fit(planner, planner.next());
  assert.equal(planner.summary().fittedModels, 300);
});

test('a cohort exceeding an empty candidate is balanced instead of leaving a one-model tail', () => {
  const planner = createPreformCandidatePlanner({ jobs: copies('SHIM', 13, { requiresCage: true,
    planningEstimate: { massKg: .001, envelopeMl: 1, confidence: 'native' } }), options: { maxModelInstances: 12 } });
  const counts = [];
  while (planner.remainingCount) { const offer = planner.next(); counts.push(offer.jobs.length); fit(planner, offer); }
  assert.deepEqual(counts, [7, 6]);
  assert.equal(planner.summary().fittedModels, 13);
});

test('independent SKU and purpose cohorts can fit separately without being combined or fragmented', () => {
  const planner = createPreformCandidatePlanner({ jobs: [
    ...copies('SHIM', 10, { requiresCage: true, planningEstimate: { massKg: .15, envelopeMl: 1, confidence: 'native' } }),
    ...copies('LIP', 10, { requiresCage: true, planningEstimate: { massKg: .15, envelopeMl: 1, confidence: 'native' } }),
    ...copies('SHIM-stock', 1, { sku: 'SHIM', purpose: 'overstock', requiresCage: true }),
  ] });
  const first = planner.next();
  assert.equal(first.jobs.filter(job => job.sku === 'SHIM' && job.purpose !== 'overstock').length, 10);
  assert.equal(first.jobs.filter(job => job.sku === 'LIP').length, 0);
  assert.equal(first.estimated.cageUnits, 2, 'queued and overstock shims retain separate cages');
  fit(planner, first);
  assert.equal(planner.next().jobs.filter(job => job.sku === 'LIP').length, 10);
});

test('prototype and awaiting cohorts retain priority over ordinary cage stock', () => {
  const small = { requiresCage: true, planningEstimate: { massKg: .001, envelopeMl: 1, confidence: 'native' } };
  const jobs = [...copies('STOCK', 2, small),
    ...copies('AWAITED', 2, { ...small, planning: { awaiting: true, waitingSince: '2026-01-01' } }),
    ...copies('PROTOTYPE', 2, { ...small, sourceType: 'custom', customFileUrl: 'https://drive.google.com/file/d/proto/view' })];
  const planner = createPreformCandidatePlanner({ jobs, options: { maxModelInstances: 2 } });
  const order = [];
  while (planner.remainingCount) { const offer = planner.next(); order.push(offer.jobs[0].sku); fit(planner, offer); }
  assert.deepEqual(order, ['PROTOTYPE', 'AWAITED', 'STOCK']);
});

test('cage cohort identity preserves exact custom files, catalogue revisions, orientations and queued purpose', () => {
  const catalog = { sku: 'SHIM', sourceType: 'catalog', driveFileId: 'file-1', driveModifiedTime: 'v1',
    orientation: { x: 1, y: 2, z: 3 } };
  const key = getPreformCageCohortKey(catalog);
  for (const changed of [{ driveFileId: 'file-2' }, { driveModifiedTime: 'v2' }, { purpose: 'overstock' },
    { orientation: { x: 1, y: 2, z: 4 } }, { sourceType: 'custom', customFileUrl: 'https://drive.google.com/file/d/file-1/view' }]) {
    assert.notEqual(getPreformCageCohortKey({ ...catalog, ...changed }), key);
  }
  assert.equal(getPreformCageCohortKey({ ...catalog, localPath: '/old/cache.stl' }),
    getPreformCageCohortKey({ ...catalog, localPath: '/new/cache.stl' }), 'same Drive revision can use another local cache path');
  const custom = { sourceType: 'custom', customFileUrl: 'https://drive.google.com/file/d/MiXeD_42/view' };
  assert.equal(getPreformCageCohortKey(custom), getPreformCageCohortKey({ ...custom,
    customFileUrl: 'https://drive.google.com/open?id=MiXeD_42' }));
  assert.equal(getPreformCageCohortKey({ ...custom, localPath: '/old/upload.stl' }),
    getPreformCageCohortKey({ ...custom, localPath: '/new/upload.stl', driveFileId: 'MiXeD_42' }),
    'the exact custom Drive file remains authoritative across saved cache paths');
  assert.notEqual(getPreformCageCohortKey(custom), getPreformCageCohortKey({ ...custom,
    customFileUrl: 'https://drive.google.com/open?id=mixed_42' }));
});

test('unknown files consume real budgets and only a bounded number of copies are admitted', () => {
  const planner = createPreformCandidatePlanner({ jobs: [...copies('UNKNOWN-A', 50, { planningEstimate: {} }),
    ...copies('UNKNOWN-B', 50, { planningEstimate: { confidence: 'unknown', massKg: 0, envelopeMl: 0 } })] });
  const offer = planner.next();
  assert.equal(offer.jobs.filter(job => job.sku === 'UNKNOWN-A').length, 8);
  assert.equal(offer.jobs.filter(job => job.sku === 'UNKNOWN-B').length, 8);
  assert.equal(offer.estimated.unknownModels, 16);
  assert(offer.estimated.massKg > 0);
  assert(offer.estimated.envelopeMl > 0);
});

test('an oversized priority part is offered alone for native fitting and is never silently rejected by bounds', () => {
  const oversized = copies('LONG-ROTATABLE', 1, { planning: { awaiting: true, waitingSince: '2020-01-01' },
    planningEstimate: { massKg: 4, envelopeMl: 100000, confidence: 'native', dimensionsMm: { x: 200, y: 10, z: 10 } } });
  const planner = createPreformCandidatePlanner({ jobs: [...copies('FILLER', 20), ...oversized] });
  const offer = planner.next();
  assert.deepEqual(offer.jobs.map(job => job.sku), ['LONG-ROTATABLE']);
  assert.equal(offer.isolatedOversize, true);
  fit(planner, offer);
  assert.equal(planner.remainingCount, 20);
});

test('awaiting demand marks only the requested copies, oldest order first, without mutating input', () => {
  const input = copies('FEED-LIP', 100);
  const result = assignPlanningPriorities(input, [
    { orderKey: 'new-order', sku: 'feed-lip', quantity: 1, waitingSince: '2026-12-12T10:00:00Z' },
    { orderKey: 'old-order', sku: 'FEED-LIP', quantity: 2, waitingSince: '2026-12-01T10:00:00Z' },
  ]);
  assert.equal(result.filter(job => job.planning.awaiting).length, 3);
  assert.deepEqual(result.slice(0, 3).map(job => job.planning.awaitingOrderKeys), [['old-order'], ['old-order'], ['new-order']]);
  assert(result.slice(0, 3).every(job => job.planning.blockedOrderCount === 2));
  assert(result.slice(3).every(job => !job.planning.awaiting));
  assert(input.every(job => job.planning == null));
  const planner = createPreformCandidatePlanner({ jobs: result, options: { maxOrdinaryUnits: 3 } });
  fit(planner, planner.next());
  assert.equal(planner.remainingJobs.filter(job => job.planning.awaiting).length, 0,
    'the remaining stock copies must not inherit another three urgency tokens');
});

test('duplicate awaiting rows do not multiply demand; unrelated custom uploads cannot inherit it', () => {
  const input = [...copies('A', 5), { instanceName: 'custom-upload', sourceType: 'custom' }];
  const result = assignPlanningPriorities(input, [
    { orderKey: 'order', sku: 'A', quantity: 2, waitingSince: '2020-01-02' },
    { orderKey: 'order', sku: 'A', quantity: 2, waitingSince: '2020-01-01' },
    { orderKey: 'other', sku: '', quantity: 100 },
  ]);
  assert.equal(result.filter(job => job.planning.awaiting).length, 2);
  assert.equal(result[0].planning.waitingSince, '2020-01-01');
  assert.equal(result.at(-1).planning.awaiting, false);
});

test('fresh awaiting snapshots remove obsolete urgency and prefer queued copies to suggested overstock', () => {
  const input = [...copies('A', 2, { purpose: 'overstock' }), ...copies('A-queued', 2).map((job, n) => ({ ...job, sku: 'A',
    planning: { awaiting: true, waitingSince: 'old', queuedAt: `2026-01-0${n + 1}` } }))];
  const marked = assignPlanningPriorities(input, [{ orderKey: 'order', sku: 'A', quantity: 1, waitingSince: '2026-01-01' }]);
  assert.equal(marked[2].planning.awaiting, true);
  assert(marked.slice(0, 2).every(job => !job.planning.awaiting));
  assert(assignPlanningPriorities(marked, []).every(job => !job.planning.awaiting));
});

test('awaiting work outranks family affinity and uses oldest waiting date before blocked-order count', () => {
  const values = [
    ...copies('A-first', 1, { planning: { awaiting: true, waitingSince: '2020-01-01', blockedOrderCount: 1, familyKey: 'A' } }),
    ...copies('A-stock', 1, { planning: { familyKey: 'A' } }),
    ...copies('B-waiting', 1, { planning: { awaiting: true, waitingSince: '2020-01-02', blockedOrderCount: 20, familyKey: 'B' } }),
  ];
  const planner = createPreformCandidatePlanner({ jobs: values, options: { maxOrdinaryUnits: 1 } });
  let offer = planner.next({ buildIndex: 0 });
  assert.equal(offer.jobs[0].sku, 'A-first'); fit(planner, offer);
  offer = planner.next({ buildIndex: 1 });
  assert.equal(offer.jobs[0].sku, 'B-waiting', 'urgent B wins over stock matching batch family A');
});

test('related families prefer the same four-build batch, but later batches still plan all work', () => {
  const values = [...copies('A', 5, { planning: { familyKey: 'A', queuedAt: '2026-01-03' } }),
    ...copies('B', 1, { planning: { familyKey: 'B', queuedAt: '2026-01-02' } })];
  values[0].planning = { familyKey: 'A', queuedAt: '2025-01-01' };
  const planner = createPreformCandidatePlanner({ jobs: values, options: { maxOrdinaryUnits: 1 } });
  const chosen = [];
  for (let buildIndex = 0; planner.remainingCount; buildIndex++) {
    const offer = planner.next({ buildIndex });
    chosen.push([offer.batchIndex, offer.jobs[0].sku]); fit(planner, offer);
  }
  assert.deepEqual(chosen, [[0, 'A'], [0, 'A'], [0, 'A'], [0, 'A'], [1, 'B'], [1, 'A']]);
  assert.equal(planner.summary().fittedModels, 6);
});

test('queued prototypes precede awaiting demand, catalogue stock and overstock', () => {
  const values = [
    ...copies('OVERSTOCK', 1, { sourceType: 'custom', purpose: 'overstock' }),
    ...copies('CATALOGUE', 2, { sourceType: 'catalog', planning: { familyKey: 'ADAPTER', queuedAt: '2020-01-01' } }),
    ...copies('PROTOTYPE', 2, { sourceType: 'custom', planning: { queuedAt: '2026-12-15' } }),
    ...copies('AWAITED', 1, { sourceType: 'catalog', planning: {
      awaiting: true, waitingSince: '2026-12-15', familyKey: 'ADAPTER' } }),
  ];
  const planner = createPreformCandidatePlanner({ jobs: values, options: { maxOrdinaryUnits: 1 } });
  const selected = [];
  while (planner.remainingCount) {
    const offer = planner.next(); selected.push(offer.jobs[0].sku); fit(planner, offer);
  }
  assert.deepEqual(selected, ['PROTOTYPE', 'PROTOTYPE', 'AWAITED', 'CATALOGUE', 'CATALOGUE', 'OVERSTOCK']);
  assert.equal(planner.summary().fittedModels, values.length);
});

test('prototype age wins over the current family window and survives native overflow', () => {
  const values = [
    ...copies('ANCHOR-PROTO', 1, { sourceType: 'custom', planning: { familyKey: 'FAMILY-A', queuedAt: '2026-12-13' } }),
    ...copies('NEWER-PROTO', 2, { sourceType: 'custom', planning: { familyKey: 'FAMILY-A', queuedAt: '2026-12-15' } }),
    ...copies('OLDER-PROTO', 1, { sourceType: 'custom', planning: { familyKey: 'FAMILY-B', queuedAt: '2026-12-14' } }),
    ...copies('AWAITED', 1, { planning: { awaiting: true, familyKey: 'FAMILY-A' } }),
    ...copies('STOCK', 1, { planning: { familyKey: 'FAMILY-A' } }),
  ];
  const planner = createPreformCandidatePlanner({ jobs: values, options: { maxOrdinaryUnits: 2 } });
  const first = planner.next();
  assert.deepEqual(first.jobs.map(job => job.sku), ['ANCHOR-PROTO', 'OLDER-PROTO']);
  fit(planner, first, 1);
  const retry = planner.next();
  assert.deepEqual(retry.jobs.map(job => job.sku), ['OLDER-PROTO', 'NEWER-PROTO']);
  fit(planner, retry);
  const rest = planner.next();
  assert.deepEqual(rest.jobs.map(job => job.sku), ['NEWER-PROTO', 'AWAITED']);
  fit(planner, rest);
  const final = planner.next();
  assert.deepEqual(final.jobs.map(job => job.sku), ['STOCK']);
  fit(planner, final);
  assert.equal(planner.remainingCount, 0);
  assert.equal(planner.summary().fittedModels, 6);
});

test('Drive-backed catalogue parts are not prototypes and saved custom jobs retain priority without a SKU', () => {
  const planner = createPreformCandidatePlanner({ jobs: [
    ...copies('CATALOGUE', 1, { sourceType: 'catalog', driveFileId: 'catalogue-file',
      customFileUrl: 'https://drive.google.com/file/d/catalogue-file/view' }),
    { instanceName: 'Uploaded saved FORM', sourceType: 'custom', quantity: 1,
      customFileUrl: 'https://drive.google.com/file/d/prototype-file/view',
      orientationSource: 'form', planningEstimate: { massKg: .1, envelopeMl: 10, confidence: 'native' } },
  ], options: { maxOrdinaryUnits: 1 } });
  assert.equal(planner.next().jobs[0].instanceName, 'Uploaded saved FORM');
});

test('deferral age eventually overrides a family preference', () => {
  const values = [...copies('A', 5, { planning: { familyKey: 'A', queuedAt: '2020-01-03' } }),
    ...copies('B', 1, { planning: { familyKey: 'B', queuedAt: '2020-01-02' } })];
  values[0].planning = { familyKey: 'A', queuedAt: '2020-01-01' };
  const planner = createPreformCandidatePlanner({ jobs: values, options: { maxOrdinaryUnits: 1, maxFamilyDeferrals: 2 } });
  fit(planner, planner.next()); fit(planner, planner.next());
  assert.equal(planner.next().jobs[0].sku, 'B');
});

test('source adapter unit bundles keep bodies and components adjacent before the mass cutoff', () => {
  const values = ['body-1', 'body-2', 'lip-1', 'lip-2'].map((sku, index) => copies(sku, 1, {
    planning: { familyKey: 'ADAPTER', queuedAt: '2020-01-01', bundleKey: index % 2 ? 'kit-2' : 'kit-1' },
  })[0]);
  const planner = createPreformCandidatePlanner({ jobs: values, options: { maxOrdinaryUnits: 2 } });
  assert.deepEqual(planner.next().jobs.map(job => job.sku), ['body-1', 'lip-1']);
});

test('one bounded expansion can be tried without losing or double allocating initial candidates', () => {
  const planner = createPreformCandidatePlanner({ jobs: copies('A', 100), options: { targetMassKg: 1 } });
  assert.equal(planner.next().jobs.length, 20);
  const expanded = planner.next({ expansion: 1.5 });
  assert.equal(expanded.jobs.length, 30);
  assert.equal(planner.remainingCount, 100);
  fit(planner, expanded, 30, { packingValidation: { valid: true }, heightRatio: 0.5, massPackingDensity: 0.3 });
  assert.equal(planner.remainingCount, 70);
  assert.equal(planner.summary().fittedModels, 30);
});

test('a rejected expansion leaves the original result recordable and allocates no discarded copies', () => {
  const planner = createPreformCandidatePlanner({ jobs: copies('A', 100), options: { targetMassKg: 1 } });
  const initial = planner.next();
  const discarded = planner.next({ expansion: 1.5 });
  fit(planner, initial, initial.jobs.length, { packingValidation: { valid: true }, heightRatio: 0.5, massPackingDensity: 0.3 });
  assert.equal(planner.remainingCount, 80);
  assert.equal(planner.summary().fittedModels, 20);
  assert.deepEqual(planner.remainingJobs.slice(0, 10).map(job => job.instanceName),
    discarded.jobs.slice(20).map(job => job.instanceName));
  assert.throws(() => fit(planner, discarded), /account|not selected/,
    'discarded candidate models cannot later allocate the same physical copies again');
  assert.equal(planner.remainingCount, 80);
});

test('only qualified verified full builds update useful-mass learning, with bounded changes', () => {
  const planner = createPreformCandidatePlanner({ jobs: copies('A', 100), options: { targetMassKg: 1 } });
  const first = planner.next();
  const event = fit(planner, first, 10, { ...valid, massPackingDensity: 0.2, totalPowderKg: 5, totalSinteredPowderKg: 1 });
  assert.equal(event.qualifiedLearning, true);
  assert.equal(event.targetMassKg, 1.25, 'a single result can increase the bootstrap by at most25%');
  const next = planner.next();
  const unverified = fit(planner, next, 10, { ...valid, packingValidation: { valid: false }, totalPowderKg: 100 });
  assert.equal(unverified.qualifiedLearning, false);
  assert.equal(unverified.targetMassKg, 1.25);
});

test('native captured sinteredMassKg calibrates useful part mass after cage frame overhead', () => {
  const planner = createPreformCandidatePlanner({ jobs: copies('A', 100), options: { targetMassKg: 1 } });
  const offer = planner.next();
  const event = fit(planner, offer, 10, { ...valid, totalPowderKg: 1.4 / .3, sinteredMassKg: 1.4 });
  assert.equal(event.fittedUsefulMassKg, 1);
  assert.equal(event.targetMassKg, 1,
    'the additional 0.4kg of native cage/frame material must not become useful part budget');
});

test('unknown part estimates cannot train the useful-mass target even in a verified full build', () => {
  const planner = createPreformCandidatePlanner({ jobs: copies('UNKNOWN', 100, { planningEstimate: {} }),
    options: { targetMassKg: 1 } });
  const event = fit(planner, planner.next(), 4, { ...valid, totalPowderKg: 50, sinteredMassKg: 15 });
  assert.equal(event.qualifiedLearning, false);
  assert.equal(event.targetMassKg, 1);
});

test('heavy native overflow reduces subsequent offers without deleting deferred quantities', () => {
  const planner = createPreformCandidatePlanner({ jobs: copies('AWKWARD', 100), options: { targetMassKg: 1 } });
  const offer = planner.next();
  const event = fit(planner, offer, 1, { packingValidation: { valid: true }, heightRatio: 0.98, massPackingDensity: 0.1 });
  assert.equal(event.offerMassFactor, 1.7);
  assert.equal(planner.remainingCount, 99);
  assert(planner.next().jobs.length < offer.jobs.length);
});

test('invalid native partitions and zero progress fail without mutating the quantity ledger', () => {
  for (const mutate of [
    offer => ({ buildJobs: offer.jobs.slice(1), overflowJobs: [] }),
    offer => ({ buildJobs: [offer.jobs[0]], overflowJobs: [offer.jobs[0], ...offer.jobs.slice(1)] }),
    offer => ({ buildJobs: [{ instanceName: 'unknown-model' }], overflowJobs: offer.jobs.slice(1) }),
    offer => ({ buildJobs: [], overflowJobs: offer.jobs }),
  ]) {
    const planner = createPreformCandidatePlanner({ jobs: copies('A', 3) });
    const offer = planner.next();
    assert.throws(() => planner.recordResult({ offered: offer.jobs, ...mutate(offer) }), /account|No offered/);
    assert.equal(planner.remainingCount, 3);
  }
});

test('normal daily queue is fully planned with much less repeated import work than whole-backlog retries', () => {
  const all = copies('DAILY-ADAPTER', 1409, { planningEstimate: { massKg: 0.01, envelopeMl: 60, confidence: 'native' } });
  const planner = createPreformCandidatePlanner({ jobs: all });
  const fitted = [], imported = [], nativeCapacity = 165;
  while (planner.remainingCount) {
    const offer = planner.next();
    assert(offer.jobs.length <= 350);
    assert(offer.jobs.every(job => !fitted.includes(job.instanceName)));
    imported.push(offer.jobs.length);
    const count = Math.min(nativeCapacity, offer.jobs.length);
    fitted.push(...offer.jobs.slice(0, count).map(job => job.instanceName));
    fit(planner, offer, count, { ...valid, totalPowderKg: 5.5, totalSinteredPowderKg: count * 0.01 });
  }
  let naiveImports = 0;
  for (let remaining = all.length; remaining > 0; remaining -= nativeCapacity) naiveImports += remaining;
  assert.equal(fitted.length, 1409);
  assert.equal(new Set(fitted).size, 1409);
  assert(imported.reduce((sum, value) => sum + value, 0) < naiveImports / 2);
  assert.deepEqual(planner.summary().history.map(event => event.batchIndex), [0, 0, 0, 0, 1, 1, 1, 1, 2]);
});

test('policy and identity errors are rejected before selection', () => {
  for (const options of [{ targetMassKg: 0 }, { maxOrdinaryUnits: 0 }, { maxUnknownPerSource: -1 }, { maximumExpansion: 100 }]) {
    assert.throws(() => createPreformCandidatePlanner({ jobs: copies('A', 1), options }), { code: 'PREFORM_CANDIDATE_POLICY_INVALID' });
  }
  assert.throws(() => createPreformCandidatePlanner({ jobs: [{ instanceName: 'A', quantity: 2 }] }), /one physical model/);
  assert.throws(() => createPreformCandidatePlanner({ jobs: [{ instanceName: 'A' }, { instanceName: 'A' }] }), /unique/);
});
