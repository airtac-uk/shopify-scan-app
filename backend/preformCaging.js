const { CAGE_POLICY, getOrientedBounds, planCageBatches } = require('./preformCagePolicy');
const { reportPreformProgress } = require('./preformProgress');

// The native spacing parameter is a minimum: its packer can leave wider gaps.
// Place oriented copies on a 1.5 mm grid before caging, then pack only whole
// cages with the ordinary 4 mm spacing. Never pack their children separately.

function cleanCageJob(job) {
  const { modelId, cageModelId, cageName, cageSettings, ...source } = job;
  return source;
}

function assertPreformNormalPackingSupported(scene, jobs) {
  if (jobs.some(job => !job.requiresCage) && (scene.groups || []).some(group => group.type === 'CAGE')) {
    const error = new Error('PreForm cannot reliably add ordinary parts to a build that already contains cages. Put these parts into a new build. The saved build is unchanged.');
    error.code = 'PREFORM_CAGE_PACKING_UNSUPPORTED';
    error.status = 409;
    throw error;
  }
}

function createPreformCaging({ request, getScene, importModel, deleteModel,
  partitionPackResult, partKey, partLabel, lockMode }) {
  const label = (job) => job.sku || job.title || partLabel(job);
  const fail = (message, code = 'PREFORM_CAGE_INVALID', status = 502) => {
    const error = new Error(message); error.code = code; error.status = status; return error;
  };
  const selectionIds = (jobs) => [...new Set(jobs.map(job => job.cageModelId || job.modelId))];
  const fixedPose = model => JSON.stringify([model.position, model.orientation, model.scale, model.lock, model.name, model.group_id]);
  function describeCages(scene, jobs) {
    return (scene.groups || []).filter(group => group.type === 'CAGE').map(group => {
      const ids = new Set(group.model_ids || []);
      const members = jobs.filter(job => ids.has(job.modelId));
      if (!members.length || members.length !== ids.size) {
        throw fail('A cage does not contain exactly its recorded parts. No build was saved.');
      }
      const settings = members[0].cageSettings;
      if (!settings || members.some(job => !job.requiresCage || job.cageName !== group.name
        || JSON.stringify(job.cageSettings) !== JSON.stringify(settings))) {
        throw fail('The saved small-part cage settings could not be verified. Repack this build.');
      }
      return { name: group.name, quantity: members.length, ...settings, lockMode };
    });
  }
  function cageFitFailure(error) {
    return error.data?.error?.code === 'OPERATION_FAILED'
      && /fit|volume|too (?:large|big)/i.test(error.data?.error?.message || error.message || '');
  }
  async function pack({ sceneId, jobs, packingConfig, maxPartsPerCage }) {
    if (!jobs.length) return { buildJobs: [], overflowJobs: [] };
    const before = await getScene(sceneId);
    assertPreformNormalPackingSupported(before, jobs);
    const fixed = new Map((before.models || []).map(model => [model.id, fixedPose(model)]));
    const names = new Set([...(before.models || []), ...(before.groups || [])].map(model => model.name));
    const imported = [], templates = new Map();
    let importCount = 0;
    reportPreformProgress({ stage: 'importing', completed: 0, total: jobs.length, unit: 'models' });
    const importJob = async job => {
      const result = await importModel(sceneId, cleanCageJob(job), templates);
      reportPreformProgress({ stage: 'importing', completed: ++importCount, total: jobs.length, unit: 'models' });
      return result;
    };
    const ordinary = [];
    for (const job of jobs.filter(job => !job.requiresCage)) {
      ordinary.push(await importJob(job));
    }
    const ordinaryOverflow = [];
    let ordinaryFitted = [];
    if (ordinary.length) {
      reportPreformProgress({ stage: 'packing' });
      // PreForm 3.66 can report normal models as packed while leaving them
      // coincident when cages are present. Pack ordinary models first, before
      // creating any new cages; the cage pass must then leave them fixed.
      const result = await request('/v1/scene/model/auto-pack/?async=false', {
        scene_id: sceneId, model_ids: ordinary.map(job => job.modelId),
        model_spacing_mm: packingConfig.modelSpacingMm, distance_from_wall_mm: packingConfig.wallSpacingMm,
        packing_mode: 'PACK_HEIGHT', seed: 42, on_pack_failure: 'PARK_OUTSIDE_BUILD_VOLUME',
      });
      const partition = partitionPackResult(result, ordinary);
      ordinaryFitted = partition.buildJobs;
      for (const job of partition.overflowJobs) {
        await deleteModel(sceneId, job.modelId);
        ordinaryOverflow.push(cleanCageJob(job));
      }
      const fittedIds = new Set(ordinaryFitted.map(job => job.modelId));
      const packed = await getScene(sceneId);
      for (const model of packed.models || []) if (fittedIds.has(model.id)) fixed.set(model.id, fixedPose(model));
    }
    for (const job of jobs.filter(job => job.requiresCage)) imported.push(await importJob(job));
    const scene = await getScene(sceneId);
    const dimensions = scene.build_volume?.dimensions_mm;
    const cohorts = new Map(), units = [];
    for (const job of imported) {
      const key = partKey(job);
      if (!cohorts.has(key)) cohorts.set(key, []);
      cohorts.get(key).push(job);
    }
    let sequence = 0, cagedCount = 0;
    async function makeCages(cohort) {
      const current = await getScene(sceneId);
      const models = new Map(current.models.map(model => [model.id, model]));
      const plans = planCageBatches({ bounds: cohort.map(job => models.get(job.modelId)),
        buildDimensions: dimensions, wallSpacingMm: packingConfig.wallSpacingMm,
        ...(maxPartsPerCage ? { maxPartsPerCage } : {}), partLabel: label(cohort[0]) });
      for (const plan of plans) {
        const members = plan.indices.map(index => cohort[index]);
        for (const placement of plan.placements) {
          const job = cohort[placement.index];
          const bounds = getOrientedBounds(models.get(job.modelId), { partLabel: label(job) });
          const position = Object.fromEntries(['x', 'y', 'z'].map(axis => [axis,
            placement.minCorner[axis] - bounds.min[axis]]));
          await request('/v1/scene/model/translate/', {
            scene_id: sceneId, model_ids: [job.modelId], position, mode: 'RELATIVE',
          });
        }
        const contentLabel = `${label(members[0])} x${members.length}`;
        let name = contentLabel;
        while (names.has(name)) name = `${contentLabel} #${++sequence}`;
        names.add(name);
        let generated;
        reportPreformProgress({ stage: 'caging', completed: cagedCount, total: imported.length, unit: 'models' });
        try {
          generated = await request('/v1/scene/model/cage/', {
            scene_id: sceneId, model_ids: members.map(job => job.modelId), cage_label: name,
            generate_mesh_label: true, bar_spacing_mm: plan.holeSizeMm,
            bar_thickness_mm: plan.barThicknessMm, bar_width_mm: plan.barWidthMm,
            distance_to_cage_mm: plan.distanceToCageMm, enable_round_edges: false, enable_square_bars: true,
          });
        } catch (error) {
          if (!cageFitFailure(error)) throw error;
          if (members.length === 1) {
            throw fail(`The cage and label for ${label(members[0])} cannot fit in the build volume. Check its saved orientation or CAGE flag.`,
              'PREFORM_CAGE_TOO_LARGE', 422);
          }
          // The native generator can require slightly more room than its bar
          // settings suggest. Split only a rejected batch; never print it bare.
          const middle = Math.ceil(members.length / 2);
          await makeCages(members.slice(0, middle));
          await makeCages(members.slice(middle));
          continue;
        }
        const rootId = generated?.cage_model_id;
        const after = await getScene(sceneId);
        const group = after.groups?.find(entry => entry.id === rootId && entry.type === 'CAGE');
        const expected = new Set(members.map(job => job.modelId));
        if (!rootId || !group || group.model_ids.length !== expected.size
          || group.model_ids.some(id => !expected.has(id))) {
          throw fail('PreForm did not return the expected cage and its complete contents. No build was saved.');
        }
        await request('/v1/scene/model/update/', { scene_id: sceneId, model_ids: [rootId], lock: lockMode });
        const cageSettings = { holeSizeMm: plan.holeSizeMm, modelSpacingMm: plan.modelSpacingMm,
          barThicknessMm: plan.barThicknessMm, barWidthMm: plan.barWidthMm,
          distanceToCageMm: plan.distanceToCageMm, label: name, embossedLabel: true };
        units.push({ modelId: rootId, members: members.map(job => ({ ...job,
          cageModelId: rootId, cageName: name, cageSettings })) });
        cagedCount += members.length;
        reportPreformProgress({ stage: 'caging', completed: cagedCount, total: imported.length, unit: 'models' });
      }
    }
    for (const cohort of cohorts.values()) await makeCages(cohort);
    // A cage is a group, but this endpoint selects it through model_ids. An
    // implicit all-model selection also includes its children, breaking counts.
    reportPreformProgress({ stage: 'packing' });
    const result = await request('/v1/scene/model/auto-pack/?async=false', {
      scene_id: sceneId, model_ids: units.map(unit => unit.modelId),
      model_spacing_mm: packingConfig.modelSpacingMm, distance_from_wall_mm: packingConfig.wallSpacingMm,
      packing_mode: 'PACK_HEIGHT', seed: 42, on_pack_failure: 'PARK_OUTSIDE_BUILD_VOLUME',
    });
    const partition = partitionPackResult(result, units);
    const overflowJobs = [...ordinaryOverflow];
    for (const unit of partition.overflowJobs) {
      if (unit.members[0].cageModelId) {
        // Removing a cage only ungroups its children. Remove those as well so
        // parked parts cannot accidentally enter the saved scene.
        await deleteModel(sceneId, unit.modelId);
      }
      for (const job of unit.members) {
        await deleteModel(sceneId, job.modelId);
        overflowJobs.push(cleanCageJob(job));
      }
    }
    const fitted = [...ordinaryFitted, ...partition.buildJobs.flatMap(unit => unit.members)];
    const after = await getScene(sceneId);
    for (const model of after.models || []) {
      if (fixed.has(model.id) && fixed.get(model.id) !== fixedPose(model)) {
        throw fail('PreForm moved an existing part while adding cages. No changes were saved.');
      }
    }
    for (const id of fixed.keys()) if (!after.models.some(model => model.id === id)) {
      throw fail('An existing part disappeared while adding cages. No changes were saved.');
    }
    const byId = new Map(after.models.map(model => [model.id, model]));
    if (fitted.some(job => byId.get(job.modelId)?.in_bounds !== true
      || (job.requiresCage && byId.get(job.modelId)?.group_id !== job.cageModelId))) {
      throw fail('A packed cage or one of its contents is outside the build volume. No changes were saved.');
    }
    return { buildJobs: fitted, overflowJobs };
  }
  async function fillRemaining({ sceneId, job, packingConfig }) {
    const maximum = 1000;
    const fitted = [];
    let batchSize = CAGE_POLICY.maximumPartsPerCage, sequence = 0;
    const initial = await getScene(sceneId);
    const names = new Set(initial.models.map(model => model.name));
    while (fitted.length < maximum) {
      const count = Math.min(batchSize, maximum - fitted.length);
      const candidates = Array.from({ length: count }, () => {
        let name;
        do { name = `${label(job)} caged fill ${++sequence}`; } while (names.has(name));
        names.add(name);
        return { ...cleanCageJob(job), quantity: 1, instanceName: name,
          instanceIndex: sequence, instanceTotal: maximum, sourcePartQuantity: maximum };
      });
      const result = await pack({ sceneId, jobs: candidates, packingConfig, maxPartsPerCage: count });
      fitted.push(...result.buildJobs);
      if (!result.buildJobs.length && count === 1) break;
      if (result.buildJobs.length < count) batchSize = Math.max(1, Math.floor(count / 2));
    }
    return { buildJobs: fitted, fillLimitReached: fitted.length === maximum };
  }
  return { pack, fillRemaining, describeCages, selectionIds };
}

module.exports = { createPreformCaging, cleanCageJob, assertPreformNormalPackingSupported };
