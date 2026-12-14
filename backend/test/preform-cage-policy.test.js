const test = require('node:test');
const assert = require('node:assert/strict');
const { CAGE_POLICY, getOrientedBounds, getCageHoleSize, planCageBatches } = require('../preformCagePolicy');

const axes = ['x', 'y', 'z'];
const box = (x, y, z, min = { x: -7, y: 4, z: 10 }) => ({
  min_corner: { ...min }, max_corner: { x: min.x + x, y: min.y + y, z: min.z + z },
});
const copies = (count, bounds = box(6, 8, 12)) => Array.from({ length: count }, () => structuredClone(bounds));
function near(actual, expected) { assert(Math.abs(actual - expected) < 1e-7, `${actual} != ${expected}`); }

function verifyCages(cages, inputs, build = { x: 165, y: 165, z: 300 }, wall = 5) {
  assert.deepEqual(cages.flatMap(cage => cage.indices), inputs.map((_, index) => index));
  for (const cage of cages) {
    assert.equal(cage.placements.length, cage.count);
    assert.equal(cage.modelSpacingMm, 1.5);
    assert.equal(cage.distanceToCageMm, 1.5);
    assert.equal(cage.barThicknessMm, 1.5);
    assert.equal(cage.barWidthMm, 1.5);
    assert(axes.every(axis => cage.dimensions[axis] <= build[axis] - 2 * wall + 1e-7));
    const placed = cage.placements.map(placement => {
      const dimensions = getOrientedBounds(inputs[placement.index]).dimensions;
      const maxCorner = Object.fromEntries(axes.map(axis => [axis, placement.minCorner[axis] + dimensions[axis]]));
      for (const axis of axes) {
        const start = axis === 'z' ? wall : -cage.dimensions[axis] / 2;
        assert(placement.minCorner[axis] >= start + 3 - 1e-7);
        assert(maxCorner[axis] <= start + cage.dimensions[axis] - 3 + 1e-7);
      }
      return { min: placement.minCorner, max: maxCorner };
    });
    for (let first = 0; first < placed.length; first++) {
      for (let second = first + 1; second < placed.length; second++) {
        const a = placed[first], b = placed[second];
        const separatingGap = Math.max(...axes.map(axis => Math.max(b.min[axis] - a.max[axis], a.min[axis] - b.max[axis])));
        assert(separatingGap >= 1.5 - 1e-7, `Parts ${first} and ${second} are closer than 1.5 mm`);
      }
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

test('a hole estimate below the printable policy floor is rejected rather than enlarged', () => {
  assert.throws(() => getCageHoleSize({ x: 0.1, y: 1.4, z: 10 }, { partLabel: 'TINY-PIN' }), error =>
    error.code === 'PREFORM_CAGE_REVIEW_REQUIRED' && error.message.includes('TINY-PIN') && error.message.includes('0.5 mm'));
  assert.throws(() => getCageHoleSize({ x: 1, y: -2, z: 3 }), error => error.code === 'PREFORM_CAGE_BOUNDS_INVALID');
});

test('regular parts receive exactly 1.5 mm face separation along X, Y and Z', () => {
  const bounds = copies(24), before = JSON.stringify(bounds);
  const cages = planCageBatches({ bounds });
  assert.equal(cages.length, 1);
  const cage = cages[0];
  assert(axes.every(axis => cage.grid[axis] > 1));
  near(cage.placements[1].minCorner.x - cage.placements[0].minCorner.x, 6 + 1.5);
  near(cage.placements[cage.grid.x].minCorner.y - cage.placements[0].minCorner.y, 8 + 1.5);
  near(cage.placements[cage.grid.x * cage.grid.y].minCorner.z - cage.placements[0].minCorner.z, 12 + 1.5);
  assert(Math.max(...Object.values(cage.dimensions)) / Math.min(...Object.values(cage.dimensions)) < 2);
  verifyCages(cages, bounds);
  assert.equal(JSON.stringify(bounds), before);
});

test('a cohort uses the smallest suitable hole and conservative cell sizes for unequal parts', () => {
  const bounds = [box(6, 8, 12), box(5, 7, 11), box(5.5, 7.5, 11.5)];
  const cages = planCageBatches({ bounds });
  assert.equal(cages[0].holeSizeMm, 2.4);
  assert.deepEqual(cages[0].cellDimensions, { x: 6, y: 8, z: 12 });
  verifyCages(cages, bounds);
});

test('large quantities split into balanced limited cages without losing or repeating parts', () => {
  const bounds = copies(129), cages = planCageBatches({ bounds });
  assert.deepEqual(cages.map(cage => cage.count), [65, 64]);
  assert(cages.every(cage => Math.max(...Object.values(cage.dimensions)) <= 80));
  verifyCages(cages, bounds);
  const smallBatches = planCageBatches({ bounds: copies(49), maxPartsPerCage: 16 });
  assert.deepEqual(smallBatches.map(cage => cage.count), [13, 12, 12, 12]);
  verifyCages(smallBatches, copies(49));
});

test('actual usable build volume takes precedence over the soft cage size limit', () => {
  const buildDimensions = { x: 45, y: 38, z: 50 }, bounds = copies(64);
  const cages = planCageBatches({ bounds, buildDimensions });
  assert(cages.length > 1);
  verifyCages(cages, bounds, buildDimensions);
});

test('a single larger part may exceed the soft cage size while still fitting the real build', () => {
  const bounds = copies(1, box(90, 20, 5)), cages = planCageBatches({ bounds });
  near(cages[0].dimensions.x, 96);
  verifyCages(cages, bounds);
  const exact = copies(1, box(149, 2, 2));
  near(planCageBatches({ bounds: exact })[0].dimensions.x, 155);
  verifyCages(planCageBatches({ bounds: exact }), exact);
});

test('a part too large for one cage fails visibly with its identity', () => {
  assert.throws(() => planCageBatches({ bounds: copies(1, box(150, 2, 2)), partLabel: 'LARGE-PART' }), error =>
    error.code === 'PREFORM_CAGE_TOO_LARGE' && error.message.includes('LARGE-PART') && error.message.includes('5 mm'));
});

test('no parts require no cage, while invalid planner inputs cannot silently omit them', () => {
  assert.deepEqual(planCageBatches(), []);
  assert.deepEqual(planCageBatches({ bounds: [] }), []);
  assert.throws(() => planCageBatches({ bounds: {} }), error => error.code === 'PREFORM_CAGE_BOUNDS_INVALID');
  for (const options of [{ wallSpacingMm: -1 }, { maxPartsPerCage: 0 }, { maxPartsPerCage: 2.5 }, { maxCageSideMm: Infinity }]) {
    assert.throws(() => planCageBatches({ bounds: copies(1), ...options }), error => error.code === 'PREFORM_CAGE_POLICY_INVALID');
  }
});
