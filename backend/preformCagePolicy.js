const AXES = ['x', 'y', 'z'];
const CAGE_POLICY = Object.freeze({
  modelSpacingMm: 1.5,
  distanceToCageMm: 1.5,
  barThicknessMm: 1.5,
  barWidthMm: 1.5,
  minimumHoleSizeMm: 0.5,
  maximumHoleSizeMm: 3,
  holeSizeFraction: 0.35,
  maximumPartsPerCage: 128,
  maximumNeighbourGapMm: 6,
  maximumEnvelopeRatio: 3,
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

// PreForm can report a complete pack even when fixed obstacles split the
// selected copies into distant pockets. A cage wraps the entire selection.
// Check the actual packed boxes, never the import positions or solid mass.
function isCompactCageLayout(models, { partLabel, checkEnvelope = true } = {}) {
  const boxes = models.map(model => getOrientedBounds(model, { partLabel }));
  if (boxes.length < 2) return true;

  // Follow chains of neighbours in 3D. A long row is fine, two separated
  // clusters are not. Box separation is a lower bound on mesh separation.
  const connected = new Set([boxes[0]]);
  for (const a of connected) {
    for (const b of boxes) {
      if (connected.has(b)) continue;
      let distanceSquared = 0;
      for (const axis of AXES) {
        const gap = Math.max(0, a.min[axis] - b.max[axis], b.min[axis] - a.max[axis]);
        distanceSquared += gap * gap;
      }
      if (distanceSquared <= CAGE_POLICY.maximumNeighbourGapMm ** 2) connected.add(b);
    }
    if (connected.size === boxes.length) break;
  }
  if (connected.size !== boxes.length) return false;
  if (!checkEnvelope) return true;

  // A few bridging parts can hide a large void. Allow generous slack for
  // irregular shapes and unused slots, including the spacing for thin shims.
  const paddedVolume = boxes.reduce((total, box) => total + AXES.reduce((volume, axis) =>
    volume * (box.dimensions[axis] + CAGE_POLICY.modelSpacingMm), 1), 0);
  const envelope = AXES.reduce((volume, axis) => volume * (
    Math.max(...boxes.map(box => box.max[axis])) - Math.min(...boxes.map(box => box.min[axis]))), 1);
  return envelope <= paddedVolume * CAGE_POLICY.maximumEnvelopeRatio;
}

// PreForm decides the arrangement. Use the original oriented bounds for the
// retention holes even if a later packing attempt rotates parts around Z.
function planCageBatches({ bounds = [], maxPartsPerCage = CAGE_POLICY.maximumPartsPerCage,
  partLabel = 'Small part' } = {}) {
  if (!Array.isArray(bounds)) {
    throw cageError(`${partLabel} needs a cage review: its oriented bounding boxes are missing or invalid.`,
      'PREFORM_CAGE_BOUNDS_INVALID');
  }
  if (!bounds.length) return [];
  if (!Number.isInteger(maxPartsPerCage) || maxPartsPerCage < 1 || maxPartsPerCage > 1000) {
    throw cageError('Small-part cage limits are invalid.', 'PREFORM_CAGE_POLICY_INVALID');
  }
  const models = bounds.map(value => getOrientedBounds(value, { partLabel }));
  const holeSizeMm = Math.min(...models.map(model => getCageHoleSize(model.dimensions, { partLabel })));
  const batchCount = Math.ceil(models.length / maxPartsPerCage);
  const cages = [];
  let offset = 0;
  for (let batchIndex = 0; batchIndex < batchCount; batchIndex++) {
    const count = Math.ceil((models.length - offset) / (batchCount - batchIndex));
    cages.push({ count, indices: Array.from({ length: count }, (_, index) => offset + index),
      holeSizeMm, barThicknessMm: CAGE_POLICY.barThicknessMm, barWidthMm: CAGE_POLICY.barWidthMm,
      distanceToCageMm: CAGE_POLICY.distanceToCageMm, modelSpacingMm: CAGE_POLICY.modelSpacingMm });
    offset += count;
  }
  return cages;
}

module.exports = { CAGE_POLICY, getOrientedBounds, getCageHoleSize, planCageBatches, isCompactCageLayout };
