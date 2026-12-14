const CAGE_FRAME_CLEARANCE_CHECK = 'cage-frame-clearance';

function hasPreformBuildCages(build) {
  if (!build || typeof build !== 'object') return false;
  const entries = value => Array.isArray(value) ? value : [];
  return entries(build.cages).length > 0 || Number(build.cageCount) > 0
    || [...entries(build.jobs), ...entries(build.parts)].some(part => part && (
      part.requiresCage === true || part.cageModelId || part.cageName || part.cageSettings
    ));
}

function isPreformBuildPackingVerified(build) {
  const validation = build?.packingValidation;
  if (validation?.valid !== true) return false;
  // Earlier checkpoints checked child models, not the cage's virtual frame.
  // They cannot certify an enclosing cage's clearance, even when marked valid.
  if (!hasPreformBuildCages(build)) return true;
  return Number.isInteger(validation.version) && validation.version >= 2
    && Array.isArray(validation.checks) && validation.checks.includes(CAGE_FRAME_CLEARANCE_CHECK);
}

module.exports = { CAGE_FRAME_CLEARANCE_CHECK, hasPreformBuildCages, isPreformBuildPackingVerified };
