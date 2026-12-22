const test = require('node:test');
const assert = require('node:assert/strict');
const { CAGE_POLICY, getOrientedBounds, getCageHoleSize, planCageBatches, isCompactCageLayout } = require('../preformCagePolicy');

const box = (x, y, z, min = { x: -7, y: 4, z: 10 }) => ({
  min_corner: { ...min }, max_corner: { x: min.x + x, y: min.y + y, z: min.z + z },
});
const copies = (count, bounds = box(6, 8, 12)) => Array.from({ length: count }, () => structuredClone(bounds));

function verifyBatches(cages, inputs) {
  assert.deepEqual(cages.flatMap(cage => cage.indices), inputs.map((_, index) => index));
  for (const cage of cages) {
    assert.equal(cage.count, cage.indices.length);
    assert.equal(cage.modelSpacingMm, 1.5);
    assert.equal(cage.distanceToCageMm, 1.5);
    assert.equal(cage.barThicknessMm, 1.5);
    assert.equal(cage.barWidthMm, 1.5);
    for (const field of ['grid', 'placements', 'dimensions', 'cellDimensions']) {
      assert.equal(Object.hasOwn(cage, field), false, 'Only PreForm should decide the cage layout');
    }
  }
}

test('oriented bounds use scene-space min/max corners without changing the input', () => {
  const input = { bounding_box: box(6, 8, 12), position: { x: 100, y: 100, z: 100 } };
  const before = JSON.stringify(input);
  assert.deepEqual(getOrientedBounds(input), { min: { x: -7, y: 4, z: 10 }, max: { x: -1, y: 12, z: 22 }, dimensions: { x: 6, y: 8, z: 12 } });
  assert.deepEqual(getOrientedBounds(getOrientedBounds(input)).dimensions, { x: 6, y: 8, z: 12 });
  assert.equal(JSON.stringify(input), before);
});

test('missing, nonfinite, flat and reversed bounds produce a named review error', () => {
  for (const value of [null, {}, box(0, 8, 12), box(-1, 8, 12), box(Infinity, 8, 12), box(6, NaN, 12)]) {
    assert.throws(() => getOrientedBounds(value, { partLabel: 'TEST-SHIM' }), error => error.code === 'PREFORM_CAGE_BOUNDS_INVALID'
      && error.status === 422 && error.message.includes('TEST-SHIM'));
  }
});

test('hole sizing accommodates thin shims, rounds down, and caps larger openings', () => {
  assert.equal(getCageHoleSize({ x: 0.5, y: 8, z: 12 }), 2.8);
  assert.equal(getCageHoleSize({ x: 20, y: 2, z: 2 }), 0.7);
  assert.equal(getCageHoleSize({ x: 6, y: 9, z: 12 }), 3);
  assert.equal(getCageHoleSize({ x: 1, y: 1.5, z: 12 }), 0.5);
  assert(Object.isFrozen(CAGE_POLICY));
});

test('compactness follows neighbours in any direction and includes clearance for thin shims', () => {
  const row = Array.from({ length: 64 }, (_, index) => box(0.5, 8, 12, { x: index * 2, y: 0, z: 0 }));
  assert(isCompactCageLayout(row.slice().reverse()));
  assert(isCompactCageLayout([box(100, 1, 2)]));
  for (const axis of ['x', 'y', 'z']) {
    const displaced = box(0.5, 8, 12, { x: 0, y: 0, z: 0, [axis]: 150 });
    assert.equal(isCompactCageLayout([...row, displaced]), false);
  }
  // Neither axis has a 6 mm gap, but the gap between the corners exceeds 6 mm.
  assert.equal(isCompactCageLayout([box(6, 8, 12, { x: 0, y: 0, z: 0 }),
    box(6, 8, 12, { x: 11, y: 13, z: 0 })]), false);
  assert.throws(() => isCompactCageLayout([row[0], undefined], { partLabel: 'SHIM' }),
    { code: 'PREFORM_CAGE_BOUNDS_INVALID', message: /SHIM/ });
});

test('a sparse layout with a thin bridge between clusters still fails the envelope check', () => {
  const diagonal = Array.from({ length: 12 }, (_, index) =>
    box(6, 6, 6, { x: index * 7.5, y: index * 7.5, z: 0 }));
  assert.equal(isCompactCageLayout(diagonal, { checkEnvelope: false }), true);
  assert.equal(isCompactCageLayout(diagonal), false);
});

test('a hole estimate below the printable policy floor is rejected rather than enlarged', () => {
  assert.throws(() => getCageHoleSize({ x: 0.1, y: 1.4, z: 10 }, { partLabel: 'TINY-PIN' }), error =>
    error.code === 'PREFORM_CAGE_REVIEW_REQUIRED' && error.message.includes('TINY-PIN') && error.message.includes('0.5 mm'));
  assert.throws(() => getCageHoleSize({ x: 1, y: -2, z: 3 }), error => error.code === 'PREFORM_CAGE_BOUNDS_INVALID');
});

test('cage policy specifies native spacing without planning any model positions', () => {
  const bounds = copies(24), before = JSON.stringify(bounds);
  const cages = planCageBatches({ bounds });
  assert.equal(cages.length, 1);
  verifyBatches(cages, bounds);
  assert.equal(JSON.stringify(bounds), before);
});

test('a cohort uses the smallest suitable retention hole for unequal parts', () => {
  const bounds = [box(6, 8, 12), box(5, 7, 11), box(5.5, 7.5, 11.5)];
  const cages = planCageBatches({ bounds });
  assert.equal(cages[0].holeSizeMm, 2.4);
  verifyBatches(cages, bounds);
});

test('large quantities split into balanced bounded batches without losing or repeating parts', () => {
  const bounds = copies(129), cages = planCageBatches({ bounds });
  assert.deepEqual(cages.map(cage => cage.count), [65, 64]);
  verifyBatches(cages, bounds);
  const smallBatches = planCageBatches({ bounds: copies(49), maxPartsPerCage: 16 });
  assert.deepEqual(smallBatches.map(cage => cage.count), [13, 12, 12, 12]);
  verifyBatches(smallBatches, copies(49));
});

test('fit decisions use native packing rather than an invented 80 mm cage or axis-aligned capacity', () => {
  for (const bounds of [copies(128, box(20, 25, 2)), copies(1, box(150, 2, 2))]) {
    const cages = planCageBatches({ bounds });
    assert.equal(cages.length, 1);
    verifyBatches(cages, bounds);
  }
});

test('no parts require no cage, while invalid batch inputs cannot silently omit them', () => {
  assert.deepEqual(planCageBatches(), []);
  assert.deepEqual(planCageBatches({ bounds: [] }), []);
  assert.throws(() => planCageBatches({ bounds: {} }), error => error.code === 'PREFORM_CAGE_BOUNDS_INVALID');
  for (const maxPartsPerCage of [0, 2.5, Infinity, 1001]) {
    assert.throws(() => planCageBatches({ bounds: copies(1), maxPartsPerCage }), error => error.code === 'PREFORM_CAGE_POLICY_INVALID');
  }
});
