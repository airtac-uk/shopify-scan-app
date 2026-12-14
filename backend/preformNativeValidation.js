const { CAGE_POLICY } = require('./preformCagePolicy');
const { CAGE_FRAME_CLEARANCE_CHECK } = require('./preformPackingValidation');

const INTERFERENCE_TOLERANCE_MM = 0.001;

function createPreformNativeValidation({ request }) {
  const invalid = (message, details = {}) => {
    const error = new Error(`${message} The layout was not saved as a valid packed build.`);
    error.code = 'PREFORM_PACKING_INVALID';
    error.status = 502;
    error.packingValidation = { valid: false, version: 2, ...details };
    return error;
  };
  async function validateCages({ sceneId, scene, packingConfig } = {}) {
    if (scene?.groups != null && !Array.isArray(scene.groups)) {
      throw invalid('PreForm returned invalid cage membership metadata.', { stage: 'cage-membership' });
    }
    if ((scene?.groups || []).some(group => !group || typeof group !== 'object')) {
      throw invalid('PreForm returned invalid cage membership metadata.', { stage: 'cage-membership' });
    }
    const cages = (scene?.groups || []).filter(group => group.type === 'CAGE');
    if (!cages.length) return { checks: [], cageCount: 0, cageFrameValidation: null };
    const spacing = packingConfig?.modelSpacingMm;
    if (typeof sceneId !== 'string' || !sceneId || !Number.isFinite(spacing) || spacing < 0
      || !Array.isArray(scene.models)) {
      throw invalid('Cage frame validation is missing its scene or clearance settings.', { stage: 'cage-settings' });
    }
    const models = new Map();
    const knownIds = new Set();
    const cageById = new Map();
    const isId = value => typeof value === 'string' && value.length > 0;
    for (const model of scene.models) {
      if (!model || !isId(model.id) || knownIds.has(model.id)) {
        throw invalid('PreForm returned invalid model identifiers for cage validation.', { stage: 'cage-membership' });
      }
      knownIds.add(model.id); models.set(model.id, model);
    }
    for (const group of scene.groups) {
      if (!group || !isId(group.id) || knownIds.has(group.id)) {
        throw invalid('PreForm returned invalid group identifiers for cage validation.', { stage: 'cage-membership' });
      }
      knownIds.add(group.id);
    }
    for (const cage of cages) {
      if (!Array.isArray(cage.model_ids) || !cage.model_ids.length
        || new Set(cage.model_ids).size !== cage.model_ids.length) {
        throw invalid('A cage does not have a complete, unique child-model list.', { stage: 'cage-membership' });
      }
      cageById.set(cage.id, cage.id);
      for (const id of cage.model_ids) {
        const model = models.get(id);
        if (!model || cageById.has(id) || model.group_id != null && model.group_id !== cage.id) {
          throw invalid('A cage child could not be matched to its recorded group.', { stage: 'cage-membership' });
        }
        cageById.set(id, cage.id);
      }
    }
    async function check(endpoint, body, stage) {
      try { return await request(endpoint, { scene_id: sceneId, ...body }); }
      catch (_) {
        // Server errors can contain local paths and internal response bodies.
        // Keep operator guidance safe while failing closed on missing checks.
        throw invalid('PreForm could not verify cage frame clearance. Check the server connection and repack before printing.', { stage });
      }
    }
    const roots = cages.map(cage => cage.id);
    const bounds = await check('/v1/scene/model/validate/in-bounds/', { model_ids: roots }, 'cage-bounds');
    const perRoot = bounds?.per_model_results;
    if (bounds?.all_in_bounds !== true || !perRoot || typeof perRoot !== 'object' || Array.isArray(perRoot)
      || Object.keys(perRoot).length !== roots.length
      || Object.keys(perRoot).some(id => !roots.includes(id))
      || roots.some(id => !Object.hasOwn(perRoot, id) || perRoot[id]?.in_bounds !== true)) {
      throw invalid('A cage frame is outside the build volume, or its full bounds could not be verified.',
        { stage: 'cage-bounds', cageCount: cages.length });
    }
    async function interferences(offset, stage) {
      const result = await check('/v1/scene/model/validate/interferences/', { collision_offset_mm: offset }, stage);
      if (!Array.isArray(result?.model_ids) || result.model_ids.some(pair => !Array.isArray(pair) || pair.length !== 2
        || pair[0] === pair[1] || pair.some(id => !isId(id) || !knownIds.has(id)))) {
        throw invalid('PreForm returned an incomplete or invalid cage interference result.', { stage });
      }
      return result.model_ids;
    }
    const physical = await interferences(0, 'cage-physical-clearance');
    if (physical.some(pair => pair.some(id => cageById.has(id)))) {
      throw invalid('A cage frame or its contents physically overlap another model.', { stage: 'cage-physical-clearance', cageCount: cages.length });
    }
    const exteriorOffsetMm = Math.max(0, spacing - INTERFERENCE_TOLERANCE_MM);
    const exterior = await interferences(exteriorOffsetMm, 'cage-exterior-spacing');
    if (exterior.some(([a, b]) => (cageById.has(a) || cageById.has(b)) && cageById.get(a) !== cageById.get(b))) {
      throw invalid('A cage does not have the required spacing from the other packed parts or cages.',
        { stage: 'cage-exterior-spacing', cageCount: cages.length, requiredSpacingMm: spacing });
    }
    const internalOffsetMm = Math.max(0, CAGE_POLICY.modelSpacingMm - INTERFERENCE_TOLERANCE_MM);
    const interior = await interferences(internalOffsetMm, 'cage-internal-spacing');
    const rootIds = new Set(roots);
    if (interior.some(([a, b]) => cageById.has(a) && cageById.get(a) === cageById.get(b)
      && !rootIds.has(a) && !rootIds.has(b))) {
      throw invalid('Parts inside a cage do not have the required 1.5 mm spacing.',
        { stage: 'cage-internal-spacing', cageCount: cages.length, requiredSpacingMm: CAGE_POLICY.modelSpacingMm });
    }
    return {
      checks: [CAGE_FRAME_CLEARANCE_CHECK], cageCount: cages.length,
      cageFrameValidation: { native: true, inBounds: true, physicalOffsetMm: 0, exteriorOffsetMm, internalOffsetMm },
    };
  }
  return { validateCages };
}

module.exports = { createPreformNativeValidation };
