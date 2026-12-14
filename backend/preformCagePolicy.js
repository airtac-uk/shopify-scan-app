const AXES = ['x', 'y', 'z'];
const CAGE_POLICY = Object.freeze({
  modelSpacingMm: 1.5,
  distanceToCageMm: 1.5,
  barThicknessMm: 1.5,
  barWidthMm: 1.5,
  minimumHoleSizeMm: 0.5,
  maximumHoleSizeMm: 3,
  holeSizeFraction: 0.35,
  maximumCageSideMm: 80,
  maximumPartsPerCage: 128,
});

function cageError(message, code = 'PREFORM_CAGE_REVIEW_REQUIRED') {
  const error = new Error(message);
  error.status = 422;
  error.code = code;
  return error;
}

function getOrientedBounds(value, { partLabel = 'Small part' } = {}) {
  const bounds = value?.bounding_box || value;
  const min = bounds?.min_corner || bounds?.min;
  const max = bounds?.max_corner || bounds?.max;
  if (!min || !max || AXES.some(axis => !Number.isFinite(min[axis])
    || !Number.isFinite(max[axis]) || max[axis] <= min[axis])) {
    throw cageError(`${partLabel} needs a cage review: its oriented bounding box is missing or invalid.`,
      'PREFORM_CAGE_BOUNDS_INVALID');
  }
  return {
    min: Object.fromEntries(AXES.map(axis => [axis, min[axis]])),
    max: Object.fromEntries(AXES.map(axis => [axis, max[axis]])),
    dimensions: Object.fromEntries(AXES.map(axis => [axis, max[axis] - min[axis]])),
  };
}

function validDimensions(value, partLabel) {
  const dimensions = value?.dimensions || value;
  if (!dimensions || AXES.some(axis => !Number.isFinite(dimensions[axis]) || dimensions[axis] <= 0)) {
    throw cageError(`${partLabel} needs a cage review: its oriented dimensions are missing or invalid.`,
      'PREFORM_CAGE_BOUNDS_INVALID');
  }
  return dimensions;
}

function getCageHoleSize(value, { partLabel = 'Small part' } = {}) {
  const dimensions = validDimensions(value, partLabel);
  // A thin shim's thickness alone would produce nearly closed cage walls.
  // Use its middle extent so its other two extents retain it, with a generous
  // margin for a square opening's diagonal. This remains a bounding-box
  // heuristic, not a proof of retention for every hollow or irregular shape.
  const middle = AXES.map(axis => dimensions[axis]).sort((a, b) => a - b)[1];
  const requested = Math.min(CAGE_POLICY.maximumHoleSizeMm, middle * CAGE_POLICY.holeSizeFraction);
  const opening = Math.floor((requested + Number.EPSILON * 10) * 10) / 10;
  if (opening < CAGE_POLICY.minimumHoleSizeMm) {
    throw cageError(`${partLabel} needs a cage review: the estimated hole size is below ${CAGE_POLICY.minimumHoleSizeMm} mm. Do not enlarge the holes automatically.`);
  }
  return opening;
}

function chooseGrid(count, cell, capacity) {
  const padding = CAGE_POLICY.barThicknessMm + CAGE_POLICY.distanceToCageMm;
  const spacing = CAGE_POLICY.modelSpacingMm;
  const candidates = [];
  let smallestVolume = Infinity;
  for (let x = 1; x <= Math.min(capacity.x, count); x++) {
    for (let y = 1; y <= Math.min(capacity.y, Math.ceil(count / x)); y++) {
      const z = Math.ceil(count / (x * y));
      if (z > capacity.z) continue;
      const grid = { x, y, z };
      const dimensions = Object.fromEntries(AXES.map(axis => [axis,
        grid[axis] * cell[axis] + (grid[axis] - 1) * spacing + 2 * padding]));
      const volume = dimensions.x * dimensions.y * dimensions.z;
      smallestVolume = Math.min(smallestVolume, volume);
      candidates.push({ grid, dimensions, volume,
        longest: Math.max(...AXES.map(axis => dimensions[axis])),
        wastedCells: x * y * z - count });
    }
  }
  // Stay within 10% of the smallest box, then prefer a shorter, balanced cage
  // over an unnecessarily long row or stack of parts.
  const compact = candidates.filter(candidate => candidate.volume <= smallestVolume * 1.1 + 1e-8);
  compact.sort((a, b) => a.longest - b.longest || a.volume - b.volume
    || a.wastedCells - b.wastedCells || a.dimensions.z - b.dimensions.z
    || a.grid.x - b.grid.x || a.grid.y - b.grid.y);
  return compact[0];
}

function planCageBatches({ bounds = [], buildDimensions = { x: 165, y: 165, z: 300 },
  wallSpacingMm = 5, maxPartsPerCage = CAGE_POLICY.maximumPartsPerCage,
  maxCageSideMm = CAGE_POLICY.maximumCageSideMm, partLabel = 'Small part' } = {}) {
  if (!Array.isArray(bounds)) {
    throw cageError(`${partLabel} needs a cage review: its oriented bounding boxes are missing or invalid.`,
      'PREFORM_CAGE_BOUNDS_INVALID');
  }
  if (!bounds.length) return [];
  const build = validDimensions(buildDimensions, 'Build volume');
  if (!Number.isFinite(wallSpacingMm) || wallSpacingMm < 0
    || !Number.isFinite(maxCageSideMm) || maxCageSideMm <= 0
    || !Number.isInteger(maxPartsPerCage) || maxPartsPerCage < 1 || maxPartsPerCage > 1000) {
    throw cageError('Small-part cage limits are invalid.', 'PREFORM_CAGE_POLICY_INVALID');
  }
  const models = bounds.map(value => getOrientedBounds(value, { partLabel }));
  const holeSizeMm = Math.min(...models.map(model => getCageHoleSize(model.dimensions, { partLabel })));
  const cell = Object.fromEntries(AXES.map(axis => [axis, Math.max(...models.map(model => model.dimensions[axis]))]));
  const padding = CAGE_POLICY.barThicknessMm + CAGE_POLICY.distanceToCageMm;
  const usable = Object.fromEntries(AXES.map(axis => [axis, build[axis] - 2 * wallSpacingMm]));
  const single = Object.fromEntries(AXES.map(axis => [axis, cell[axis] + 2 * padding]));
  if (AXES.some(axis => single[axis] > usable[axis] + 1e-8)) {
    throw cageError(`${partLabel} cannot fit inside a cage with ${wallSpacingMm} mm build-wall clearance.`,
      'PREFORM_CAGE_TOO_LARGE');
  }
  const limits = Object.fromEntries(AXES.map(axis => [axis,
    Math.min(usable[axis], Math.max(maxCageSideMm, single[axis]))]));
  const capacity = Object.fromEntries(AXES.map(axis => [axis, Math.min(maxPartsPerCage,
    Math.floor((limits[axis] - 2 * padding + CAGE_POLICY.modelSpacingMm + 1e-8)
      / (cell[axis] + CAGE_POLICY.modelSpacingMm)))]));
  const maximumCount = Math.min(maxPartsPerCage, capacity.x * capacity.y * capacity.z);
  const batchCount = Math.ceil(models.length / maximumCount);
  const cages = [];
  let offset = 0;
  for (let batchIndex = 0; batchIndex < batchCount; batchIndex++) {
    const count = Math.ceil((models.length - offset) / (batchCount - batchIndex));
    const planned = chooseGrid(count, cell, capacity);
    if (!planned) throw cageError(`${partLabel} could not be arranged in a cage.`, 'PREFORM_CAGE_TOO_LARGE');
    const placements = models.slice(offset, offset + count).map((model, index) => {
      const slot = { x: index % planned.grid.x,
        y: Math.floor(index / planned.grid.x) % planned.grid.y,
        z: Math.floor(index / (planned.grid.x * planned.grid.y)) };
      const minCorner = Object.fromEntries(AXES.map(axis => [axis,
        (axis === 'z' ? wallSpacingMm : -planned.dimensions[axis] / 2)
        + padding + slot[axis] * (cell[axis] + CAGE_POLICY.modelSpacingMm)
        + (cell[axis] - model.dimensions[axis]) / 2]));
      return { index: offset + index, minCorner };
    });
    cages.push({ count, indices: placements.map(placement => placement.index),
      grid: planned.grid, dimensions: planned.dimensions, cellDimensions: { ...cell },
      holeSizeMm, barThicknessMm: CAGE_POLICY.barThicknessMm, barWidthMm: CAGE_POLICY.barWidthMm,
      distanceToCageMm: CAGE_POLICY.distanceToCageMm,
      modelSpacingMm: CAGE_POLICY.modelSpacingMm, placements });
    offset += count;
  }
  return cages;
}

module.exports = { CAGE_POLICY, getOrientedBounds, getCageHoleSize, planCageBatches };
