const { CAGE_POLICY } = require('./preformCagePolicy');
const { CAGE_FRAME_CLEARANCE_CHECK } = require('./preformPackingValidation');
const { MAX_COLLISION_PAIRS, safePackingLabel, normalizePreformPackingDiagnostics } = require('./preformPackingDiagnostics');

const INTERFERENCE_TOLERANCE_MM = 0.001;

function createPreformNativeValidation({ request }) {
  const invalid = (message, details = {}) => {
    const error = new Error(`${message} The layout was not saved as a valid packed build.`);
    error.code = 'PREFORM_PACKING_INVALID';
    error.status = 502;
    error.packingValidation = { valid: false, version: 2, ...details };
    return error;
  };
  async function validateCages({ sceneId, scene, jobs = [], packingConfig, cageModelId } = {}) {
    if (scene?.groups != null && !Array.isArray(scene.groups)) {
      throw invalid('PreForm returned invalid cage membership metadata.', { stage: 'cage-membership' });
    }
    if ((scene?.groups || []).some(group => !group || typeof group !== 'object')) {
      throw invalid('PreForm returned invalid cage membership metadata.', { stage: 'cage-membership' });
    }
    const cages = (scene?.groups || []).filter(group => group.type === 'CAGE');
    const scoped = cageModelId != null;
    if (scoped && !cages.some(cage => cage.id === cageModelId)) {
      throw invalid('The newly generated cage could not be identified for validation.', { stage: 'cage-membership' });
    }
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
    const roots = cages.filter(cage => !scoped || cage.id === cageModelId).map(cage => cage.id);
    const rootIds = new Set(cages.map(cage => cage.id));
    const groups = new Map(cages.map(cage => [cage.id, cage]));
    const jobsById = new Map((Array.isArray(jobs) ? jobs : []).map(job => [job.modelId, job]));
    function collisionDetails(pairs, stage) {
      const collisionPairs = pairs.slice(0, MAX_COLLISION_PAIRS).map(([a, b]) => {
        const sameCage = cageById.has(a) && cageById.get(a) === cageById.get(b);
        return {
          kind: sameCage ? (rootIds.has(a) || rootIds.has(b) ? 'root-child' : 'internal') : 'external',
          models: [a, b].map(id => {
            const entity = groups.get(id) || models.get(id);
            const job = jobsById.get(id);
            const type = rootIds.has(id) ? 'cage' : 'part';
            return { id, type, name: safePackingLabel(entity?.name) || safePackingLabel(job?.sku)
              || safePackingLabel(job?.title) || (type === 'cage' ? 'Cage' : 'Part') };
          }),
        };
      });
      return normalizePreformPackingDiagnostics({ valid: false, version: 2, stage, cageCount: cages.length,
        collisionPairCount: pairs.length, collisionPairs, collisionPairsTruncated: pairs.length > collisionPairs.length });
    }
    function failCollisions(message, pairs, stage, extra = {}) {
      const details = collisionDetails(pairs, stage);
      const first = details.collisionPairs[0];
      const involved = first ? ` Involved: ${first.models.map(model => model.name).join(' and ')}.` : '';
      throw invalid(`${message}${involved}`, { ...details, ...extra });
    }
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
    const physicalCollisions = physical.filter(pair => scoped
      ? pair.every(id => cageById.get(id) === cageModelId) : pair.some(id => cageById.has(id)));
    if (physicalCollisions.length) {
      failCollisions('A cage frame or its contents physically overlap another model.', physicalCollisions, 'cage-physical-clearance');
    }
    const exteriorOffsetMm = Math.max(0, spacing - INTERFERENCE_TOLERANCE_MM);
    // Before the final mixed pack, different completed cages may overlap.
    // Check only a new cage's own frame and contents during its construction;
    // the final full-scene validation still verifies every exterior pair.
    const exterior = scoped ? [] : await interferences(exteriorOffsetMm, 'cage-exterior-spacing');
    const exteriorCollisions = exterior.filter(([a, b]) => (cageById.has(a) || cageById.has(b)) && cageById.get(a) !== cageById.get(b));
    if (exteriorCollisions.length) {
      failCollisions('A cage does not have the required spacing from the other packed parts or cages.',
        exteriorCollisions, 'cage-exterior-spacing', { requiredSpacingMm: spacing });
    }
    const internalOffsetMm = Math.max(0, CAGE_POLICY.modelSpacingMm - INTERFERENCE_TOLERANCE_MM);
    const interior = await interferences(internalOffsetMm, 'cage-internal-spacing');
    const internalCollisions = interior.filter(([a, b]) => cageById.has(a) && cageById.get(a) === cageById.get(b)
      && (!scoped || cageById.get(a) === cageModelId)
      && !rootIds.has(a) && !rootIds.has(b));
    if (internalCollisions.length) {
      failCollisions('Parts inside a cage do not have the required 1.5 mm spacing.',
        internalCollisions, 'cage-internal-spacing', { requiredSpacingMm: CAGE_POLICY.modelSpacingMm });
    }
    return {
      checks: scoped ? [] : [CAGE_FRAME_CLEARANCE_CHECK], cageCount: roots.length,
      cageFrameValidation: { native: true, inBounds: true, physicalOffsetMm: 0, ...(!scoped ? { exteriorOffsetMm } : {}), internalOffsetMm },
    };
  }
  return { validateCages, validateCage: args => validateCages({ ...args, cageModelId: args?.cageModelId || '' }) };
}

module.exports = { createPreformNativeValidation };
