const { CAGE_POLICY, planCageBatches } = require('./preformCagePolicy');
const { reportPreformProgress } = require('./preformProgress');

// PreForm packs each small-part batch in an otherwise empty native scene,
// then generates its cage around those poses. Reopen the complete scene to
// materialize cage geometry before the single mixed packing pass. Never select
// cage children independently in that outer pass.

function cleanCageJob(job) {
  const { modelId, cageModelId, cageName, cageSettings, ...source } = job;
  return source;
}

function createPreformCaging({ request, getScene, importModel, deleteModel,
  partitionPackResult, partKey, partLabel, lockMode, refreshScene: defaultRefreshScene }) {
  const label = (job) => job.sku || job.title || partLabel(job);
  const fail = (message, code = 'PREFORM_CAGE_INVALID', status = 502) => {
    const error = new Error(message); error.code = code; error.status = status; return error;
  };
  const selectionIds = (jobs) => [...new Set(jobs.map(job => job.cageModelId || job.modelId))];
  const fixedPose = (model, scene) => ({ position: model.position, orientation: model.orientation,
    scale: model.scale, lock: model.lock, name: model.name,
    group: (scene.groups || []).find(group => group.id === model.group_id)?.name || null });
  function sameValues(first, second, tolerance) {
    if (typeof first === 'number' && typeof second === 'number') return Math.abs(first - second) <= tolerance;
    if (first && second && typeof first === 'object' && typeof second === 'object') {
      const keys = Object.keys(first);
      return keys.length === Object.keys(second).length && keys.every(key => sameValues(first[key], second[key], tolerance));
    }
    return first === second;
  }
  function sameFixedPose(first, second) {
    // FORM round trips can perturb single-precision Euler values by ~0.00002
    // degrees. Compare within tolerance rather than rounding into bins, which
    // can reject values either side of a rounding boundary.
    return sameValues(first.position, second.position, 0.0001)
      && sameValues(first.orientation, second.orientation, 0.0001)
      && sameValues(first.scale, second.scale, 0.000001)
      && first.lock === second.lock && first.name === second.name && first.group === second.group;
  }
  function namedEntries(entries, kind) {
    const result = new Map();
    for (const entry of entries || []) {
      if (!entry.name || result.has(entry.name)) throw fail(`The ${kind} names are not unique. No changes were saved.`);
      result.set(entry.name, entry);
    }
    return result;
  }
  function remapJobs(scene, jobs) {
    const models = namedEntries(scene.models, 'model');
    const groups = namedEntries(scene.groups, 'group');
    return jobs.map(job => {
      const model = models.get(job.instanceName);
      const group = job.cageName ? groups.get(job.cageName) : null;
      if (!model || job.cageName && (!group || group.type !== 'CAGE'
        || !group.model_ids.includes(model.id) || model.group_id !== group.id)) {
        throw fail('PreForm did not retain the complete named parts and cages when reopening the build. No changes were saved.');
      }
      const { cageModelId, ...source } = job;
      return { ...source, modelId: model.id, ...(group ? { cageModelId: group.id } : {}) };
    });
  }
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
  async function pack({ sceneId, jobs, packingConfig, maxPartsPerCage, refreshScene = defaultRefreshScene }) {
    if (!jobs.length) return { sceneId, buildJobs: [], overflowJobs: [] };
    const before = await getScene(sceneId);
    const fixed = new Map((before.models || []).map(model => [model.name, fixedPose(model, before)]));
    const needsRefresh = jobs.some(job => job.requiresCage) || (before.groups || []).some(group => group.type === 'CAGE');
    if (needsRefresh && typeof refreshScene !== 'function') {
      throw fail('Native cages must be saved and reopened before packing. No changes were saved.', 'PREFORM_CAGE_REFRESH_REQUIRED');
    }
    const names = new Set([...(before.models || []), ...(before.groups || [])].map(model => model.name));
    const imported = [], templates = new Map();
    let importCount = 0;
    reportPreformProgress({ stage: 'importing', completed: 0, total: jobs.length, unit: 'models' });
    const importJob = async job => {
      const result = await importModel(sceneId, cleanCageJob(job), templates);
      reportPreformProgress({ stage: 'importing', completed: ++importCount, total: jobs.length, unit: 'models' });
      return result;
    };
    let ordinary = [];
    for (const job of jobs.filter(job => !job.requiresCage)) {
      ordinary.push(await importJob(job));
    }
    for (const job of jobs.filter(job => job.requiresCage)) imported.push(await importJob(job));
    // Keep the retention-hole estimate tied to each saved orientation. Native
    // Z rotations during retries can change its scene-space bounding box.
    const importedScene = await getScene(sceneId);
    const originalBounds = new Map(importedScene.models.map(model => [model.id, model]));
    const cohorts = new Map();
    let units = [];
    for (const job of imported) {
      const key = partKey(job);
      if (!cohorts.has(key)) cohorts.set(key, []);
      cohorts.get(key).push(job);
    }
    let sequence = 0, cagedCount = 0;
    async function makeCages(cohort) {
      const plans = planCageBatches({ bounds: cohort.map(job => originalBounds.get(job.modelId)),
        ...(maxPartsPerCage ? { maxPartsPerCage } : {}), partLabel: label(cohort[0]) });
      for (const plan of plans) {
        const members = plan.indices.map(index => cohort[index]);
        const contentLabel = `${label(members[0])} x${members.length}`;
        let name = contentLabel;
        while (names.has(name)) name = `${contentLabel} #${++sequence}`;
        names.add(name);
        let generated;
        reportPreformProgress({ stage: 'caging', completed: cagedCount, total: imported.length, unit: 'models' });
        const settings = before.scene_settings;
        if (!settings) throw fail('PreForm did not return the build settings needed for native cage packing. No changes were saved.');
        const created = await request('/v1/scene/create/', {
          machine_type: settings.machine_type, material_code: settings.material_code,
          print_setting: settings.print_setting, layer_thickness_mm: Number(settings.layer_thickness_mm),
        });
        const scratchId = created?.scene_id || created?.id || created?.sceneId;
        if (!scratchId || scratchId === sceneId) throw fail('PreForm did not create a separate scene for cage packing. No changes were saved.');
        const memberIds = members.map(job => job.modelId);
        let fitError;
        try {
          await request('/v1/scene/model/send-to-scene/', {
            scene_id: sceneId, target_scene_id: scratchId, model_ids: memberIds,
          });
          const isolated = await getScene(scratchId);
          if (isolated.groups?.length || isolated.models.length !== memberIds.length
            || isolated.models.some(model => !memberIds.includes(model.id) || model.lock !== lockMode)) {
            throw fail('PreForm did not isolate all cage contents with their saved orientation locks. No changes were saved.');
          }
          // Unselected geometry is a fixed obstacle to the native packer.
          // Isolate the complete batch so existing builds and other queued
          // models cannot distort its cage layout or cause a false fit failure.
          const packed = await request('/v1/scene/model/auto-pack/?async=false', {
            scene_id: scratchId, model_ids: memberIds, model_spacing_mm: plan.modelSpacingMm,
            distance_from_wall_mm: packingConfig.wallSpacingMm + plan.barThicknessMm + plan.distanceToCageMm,
            packing_mode: 'PACK_VOLUME', seed: 42, on_pack_failure: 'FAIL_AND_LEAVE_SCENE_UNCHANGED',
          });
          const partition = partitionPackResult(packed, members);
          if (partition.overflowJobs.length) {
            const message = 'Not all selected cage contents fit inside the build volume.';
            const error = fail(message);
            error.data = { error: { code: 'OPERATION_FAILED', message } };
            throw error;
          }
          generated = await request('/v1/scene/model/cage/', {
            scene_id: scratchId, model_ids: memberIds, cage_label: name,
            generate_mesh_label: true, bar_spacing_mm: plan.holeSizeMm,
            bar_thickness_mm: plan.barThicknessMm, bar_width_mm: plan.barWidthMm,
            distance_to_cage_mm: plan.distanceToCageMm, enable_round_edges: false, enable_square_bars: true,
          });
          const scratch = await getScene(scratchId);
          const group = scratch.groups?.find(entry => entry.id === generated?.cage_model_id && entry.type === 'CAGE');
          if (!group || group.model_ids.length !== memberIds.length
            || group.model_ids.some(id => !memberIds.includes(id))) {
            throw fail('PreForm did not return the expected cage and its complete contents. No build was saved.');
          }
          await request('/v1/scene/model/send-to-scene/', {
            scene_id: scratchId, target_scene_id: sceneId, model_ids: [generated.cage_model_id],
          });
        } catch (error) {
          if (!cageFitFailure(error)) throw error;
          fitError = error;
          const scratch = await getScene(scratchId);
          // A native fit rejection is expected to be atomic. Do not retry a
          // partially generated cage, or silently lose any of its parts.
          if (scratch.groups?.length || scratch.models.length !== memberIds.length
            || scratch.models.some(model => !memberIds.includes(model.id))) throw error;
          await request('/v1/scene/model/send-to-scene/', {
            scene_id: scratchId, target_scene_id: sceneId, model_ids: memberIds,
          });
        } finally {
          try { await request('/v1/scene/delete/', { scene_id: scratchId }, 'DELETE'); }
          catch (error) { console.warn('Could not clean up a native cage packing scene:', error.message); }
        }
        if (fitError) {
          if (members.length === 1) {
            const reason = fitError.data?.error?.message || fitError.message;
            throw fail(`PreForm could not fit a cage for ${label(members[0])} inside an empty build volume: ${reason}. No changes were saved.`,
              'PREFORM_CAGE_TOO_LARGE', 422);
          }
          // Split only after PreForm rejects a real packed batch. Bounding-box
          // grids and guessed cage dimensions must never decide the layout.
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
    if (needsRefresh) {
      const refreshed = await refreshScene(sceneId);
      if (!refreshed?.id) throw fail('PreForm did not reopen the complete cage scene. No changes were saved.');
      sceneId = refreshed.id;
      ordinary = remapJobs(refreshed, ordinary);
      units = units.map(unit => {
        const members = remapJobs(refreshed, unit.members);
        return { modelId: members[0].cageModelId, members };
      });
      // Reassert the intended cage lock on the reopened native roots.
      for (const unit of units) await request('/v1/scene/model/update/', {
        scene_id: sceneId, model_ids: [unit.modelId], lock: lockMode,
      });
    }
    units = [...ordinary.map(job => ({ modelId: job.modelId, members: [job] })), ...units];
    // A cage is a group, but this endpoint selects it through model_ids. An
    // implicit all-model selection also includes its children, breaking counts.
    reportPreformProgress({ stage: 'packing' });
    const result = await request('/v1/scene/model/auto-pack/?async=false', {
      scene_id: sceneId, model_ids: units.map(unit => unit.modelId),
      model_spacing_mm: packingConfig.modelSpacingMm, distance_from_wall_mm: packingConfig.wallSpacingMm,
      packing_mode: 'PACK_HEIGHT', seed: 42, on_pack_failure: 'PARK_OUTSIDE_BUILD_VOLUME',
    });
    const partition = partitionPackResult(result, units);
    const overflowJobs = [];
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
    const fitted = partition.buildJobs.flatMap(unit => unit.members);
    const after = await getScene(sceneId);
    const afterByName = namedEntries(after.models, 'model');
    for (const model of after.models || []) {
      if (fixed.has(model.name) && !sameFixedPose(fixed.get(model.name), fixedPose(model, after))) {
        throw fail('PreForm moved an existing part while adding cages. No changes were saved.');
      }
    }
    for (const name of fixed.keys()) if (!afterByName.has(name)) {
      throw fail('An existing part disappeared while adding cages. No changes were saved.');
    }
    const byId = new Map(after.models.map(model => [model.id, model]));
    if (fitted.some(job => job.requiresCage && byId.get(job.modelId)?.lock !== lockMode)) {
      throw fail('PreForm did not retain the saved orientation locks for the cage contents. No changes were saved.');
    }
    if (fitted.some(job => byId.get(job.modelId)?.in_bounds !== true
      || (job.requiresCage && byId.get(job.modelId)?.group_id !== job.cageModelId))) {
      throw fail('A packed cage or one of its contents is outside the build volume. No changes were saved.');
    }
    return { sceneId, buildJobs: fitted, overflowJobs };
  }
  async function fillRemaining({ sceneId, job, packingConfig, refreshScene = defaultRefreshScene }) {
    const maximum = 1000;
    let fitted = [];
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
      const result = await pack({ sceneId, jobs: candidates, packingConfig, maxPartsPerCage: count, refreshScene });
      sceneId = result.sceneId;
      fitted = remapJobs(await getScene(sceneId), fitted);
      fitted.push(...result.buildJobs);
      if (!result.buildJobs.length && count === 1) break;
      if (result.buildJobs.length < count) batchSize = Math.max(1, Math.floor(count / 2));
    }
    return { sceneId, buildJobs: fitted, fillLimitReached: fitted.length === maximum };
  }
  return { pack, fillRemaining, describeCages, selectionIds, remapJobs };
}

module.exports = { createPreformCaging, cleanCageJob };
