const { CAGE_POLICY, planCageBatches, isCompactCageLayout } = require('./preformCagePolicy');
const { reportPreformProgress } = require('./preformProgress');
const { getPreformCageCohortKey } = require('./preformCandidatePlanner');
const { physicalJobs } = require('./preformNativeCage');

const CAGE_PACK_SEEDS = [42, 43, 44];

// All parts and cages remain in the final scene. Native PreForm arranges each
// current batch, creates its cage, then packs all whole cages and ordinary parts
// together. Reopen the complete scene after each cage to materialize its native
// geometry before the next packing operation. Never prescribe part positions.
function cleanCageJob(job) {
  const { modelId, cageModelId, cageName, cageSettings, ...source } = job;
  return source;
}

function createPreformCaging({ request, getScene, importModel, deleteModel,
  partitionPackResult, partLabel, lockMode, refreshScene: defaultRefreshScene, validateCage, validateScene }) {
  const label = job => job.sku || job.title || partLabel(job);
  const fail = (message, code = 'PREFORM_CAGE_INVALID', status = 502) => {
    const error = new Error(message); error.code = code; error.status = status; return error;
  };
  const selectionIds = jobs => [...new Set(jobs.map(job => job.cageModelId || job.modelId))];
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
      const group = job.cageName ? groups.get(job.cageName) : null;
      if (job.nativeCage && group) return { ...job, modelId: group.id, cageModelId: group.id };
      const model = models.get(job.instanceName);
      if (!model || job.cageName && (!group || group.type !== 'CAGE'
        || !group.model_ids.includes(model.id) || model.group_id !== group.id)) {
        throw fail('PreForm did not retain the complete named parts and cages when reopening the build. No changes were saved.');
      }
      const { cageModelId, ...source } = job;
      return { ...source, modelId: model.id, ...(group ? { cageModelId: group.id } : {}) };
    });
  }
  function describeCages(scene, jobs) {
    jobs = physicalJobs(scene, jobs);
    return (scene.groups || []).filter(group => group.type === 'CAGE').map(group => {
      const ids = new Set(group.model_ids || []);
      const members = jobs.filter(job => ids.has(job.modelId));
      if (!members.length || members.length !== ids.size) throw fail('A cage does not contain exactly its recorded parts. No build was saved.');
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
  function checkCageMembers(members, models, stage, checkEnvelope = true) {
    // Supplied layouts are checked against their original rigid arrangement
    // in physicalJobs, instead of applying the generated layout heuristic.
    if (members[0].nativeCage) return;
    const name = members[0].cageName;
    if (!isCompactCageLayout(members.map(job => models.get(job.modelId)), { partLabel: name, checkEnvelope })) {
      throw fail(`The contents of ${name} separated during ${stage}. No build was saved.`, 'PREFORM_PACKING_INVALID');
    }
  }
  async function pack({ sceneId, jobs, packingConfig, maxPartsPerCage = CAGE_POLICY.maximumPartsPerCage,
    refreshScene = defaultRefreshScene }) {
    if (!jobs.length) return { sceneId, buildJobs: [], overflowJobs: [] };
    const before = await getScene(sceneId);
    if (before.models?.length || before.groups?.length) {
      throw fail('Caged build preparation needs a fresh scene. Rebuild the complete build from its source parts.', 'PREFORM_CAGE_FRESH_SCENE_REQUIRED');
    }
    const supplied = jobs.filter(job => job.nativeFormCage);
    const cagedJobs = jobs.filter(job => job.requiresCage && !job.nativeFormCage);
    if ((cagedJobs.length || supplied.length) && typeof refreshScene !== 'function') {
      throw fail('Native cages must be saved and reopened before packing. No changes were saved.', 'PREFORM_CAGE_REFRESH_REQUIRED');
    }
    if (!Number.isInteger(maxPartsPerCage) || maxPartsPerCage < 1 || maxPartsPerCage > 1000) {
      throw fail('Small-part cage limits are invalid.', 'PREFORM_CAGE_POLICY_INVALID', 422);
    }
    const names = new Set(), importedNames = new Set(), templates = new Map(), overflowJobs = [];
    let units = [], ordinary = [], sequence = 0, cagedCount = 0;
    reportPreformProgress({ stage: 'importing', completed: 0, total: jobs.length, unit: 'models' });
    async function importJob(job) {
      const result = await importModel(sceneId, cleanCageJob(job), templates);
      importedNames.add(job.instanceName);
      reportPreformProgress({ stage: 'importing', completed: importedNames.size, total: jobs.length, unit: 'models' });
      return result;
    }
    async function checkpoint() {
      const refreshed = await refreshScene(sceneId);
      if (!refreshed?.id) throw fail('PreForm did not reopen the complete cage scene. No changes were saved.');
      sceneId = refreshed.id;
      units = units.map(unit => {
        const members = remapJobs(refreshed, unit.members);
        return { modelId: members[0].cageModelId, members };
      });
      ordinary = remapJobs(refreshed, ordinary);
      templates.clear(); // FORM templates cannot retain IDs from an old scene.
      for (const unit of units) await request('/v1/scene/model/update/', {
        scene_id: sceneId, model_ids: [unit.modelId], lock: lockMode,
      });
      const models = new Map(refreshed.models.map(model => [model.id, model]));
      if (physicalJobs(refreshed, units.flatMap(unit => unit.members)).some(job => models.get(job.modelId)?.lock !== lockMode)) {
        throw fail('PreForm did not retain the saved orientation locks for the cage contents. No changes were saved.');
      }
      for (const unit of units) checkCageMembers(unit.members, models, 'scene reopening');
    }
    async function packContents(members, memberIds, plan) {
      // A successful auto-pack only proves the selected copies fit. Earlier
      // cages are fixed obstacles, so inspect these copies before enclosing
      // them. Retry only scattered layouts, keeping the original pose locks.
      for (const seed of CAGE_PACK_SEEDS) {
        const packed = await request('/v1/scene/model/auto-pack/?async=false', {
          scene_id: sceneId, model_ids: memberIds, model_spacing_mm: plan.modelSpacingMm,
          distance_from_wall_mm: packingConfig.wallSpacingMm + plan.barThicknessMm + plan.distanceToCageMm,
          packing_mode: 'PACK_VOLUME', seed, on_pack_failure: 'FAIL_AND_LEAVE_SCENE_UNCHANGED',
        });
        if (partitionPackResult(packed, members).overflowJobs.length) return false;
        if (memberIds.length === 1) return true;
        const scene = await getScene(sceneId);
        const byId = new Map(scene.models.map(model => [model.id, model]));
        if (isCompactCageLayout(memberIds.map(id => byId.get(id)), { partLabel: label(members[0]) })) return true;
      }
      return false;
    }
    async function makeCage(sourceJobs) {
      // Unarranged copies from other batches must not become fixed obstacles.
      const members = [];
      for (const job of sourceJobs) members.push(await importJob(job));
      const importedScene = await getScene(sceneId);
      const models = new Map(importedScene.models.map(model => [model.id, model]));
      const memberIds = members.map(job => job.modelId);
      const expected = new Set(memberIds);
      if (members.some(job => !models.has(job.modelId) || models.get(job.modelId).lock !== lockMode)) {
        throw fail('PreForm did not import all cage contents with their saved orientation locks. No changes were saved.');
      }
      if (expected.size !== members.length || memberIds.some(id => models.get(id).group_id != null)
        || importedScene.groups?.some(group => group.model_ids?.some(id => expected.has(id)))) {
        throw fail(`PreForm returned duplicate or already grouped parts for ${label(members[0])}. No cage was created.`);
      }
      const [plan] = planCageBatches({ bounds: members.map(job => models.get(job.modelId)),
        maxPartsPerCage: members.length, partLabel: label(members[0]) });
      const contentLabel = `${label(members[0])} x${members.length}`;
      let name = contentLabel;
      while (names.has(name)) name = `${contentLabel} #${++sequence}`;
      let generated, rejection;
      reportPreformProgress({ stage: 'caging', completed: cagedCount, total: cagedJobs.length, unit: 'models' });
      try {
        if (await packContents(members, memberIds, plan)) {
          generated = await request('/v1/scene/model/cage/', {
            scene_id: sceneId, model_ids: memberIds, cage_label: name,
            generate_mesh_label: true, bar_spacing_mm: plan.holeSizeMm,
            bar_thickness_mm: plan.barThicknessMm, bar_width_mm: plan.barWidthMm,
            distance_to_cage_mm: plan.distanceToCageMm, enable_round_edges: false, enable_square_bars: true,
          });
        } else {
          rejection = fail(`PreForm could not fit the complete batch of ${label(members[0])} together in a compact cage.`);
        }
      } catch (error) {
        if (!cageFitFailure(error)) throw error;
        rejection = error;
      }
      if (rejection) {
        const failed = await getScene(sceneId);
        // A fit rejection must leave the attempted batch complete and ungrouped.
        if (failed.groups?.some(group => group.model_ids?.some(id => memberIds.includes(id)))
          || memberIds.some(id => !failed.models.some(model => model.id === id && model.group_id == null))) throw rejection;
        if (sourceJobs.length === 1 && !units.length) {
          const reason = rejection.data?.error?.message || rejection.message;
          throw fail(`PreForm could not fit a cage for ${label(sourceJobs[0])} inside an empty build volume: ${reason}. No changes were saved.`,
            'PREFORM_CAGE_TOO_LARGE', 422);
        }
        // Delete the entire trial before importing smaller batches; its other
        // half must not obstruct the native arrangement of the current half.
        for (const id of memberIds) await deleteModel(sceneId, id);
        templates.clear();
        // A previous cage can crowd this scene without the new batch being
        // intrinsically too large. Keep the whole batch for a fresh build;
        // splitting here creates tiny cages for an adapter's trailing parts.
        if (units.length) {
          overflowJobs.push(...sourceJobs.map(cleanCageJob));
          return;
        }
        const middle = Math.ceil(sourceJobs.length / 2);
        await makeCage(sourceJobs.slice(0, middle));
        await makeCage(sourceJobs.slice(middle));
        return;
      }
      names.add(name);
      const rootId = generated?.cage_model_id;
      const after = await getScene(sceneId);
      const group = after.groups?.find(entry => entry.id === rootId && entry.type === 'CAGE');
      if (!rootId || !group || group.model_ids.length !== expected.size
        || new Set(group.model_ids).size !== expected.size || group.model_ids.some(id => !expected.has(id))) {
        throw fail('PreForm did not return the expected cage and its complete contents. No build was saved.');
      }
      await request('/v1/scene/model/update/', { scene_id: sceneId, model_ids: [rootId], lock: lockMode });
      if (typeof validateCage === 'function') await validateCage({ sceneId, scene: after,
        jobs: members, packingConfig, cageModelId: rootId });
      const cageSettings = { holeSizeMm: plan.holeSizeMm, modelSpacingMm: plan.modelSpacingMm,
        barThicknessMm: plan.barThicknessMm, barWidthMm: plan.barWidthMm,
        distanceToCageMm: plan.distanceToCageMm, label: name, embossedLabel: true };
      const caged = members.map(job => ({ ...job, cageModelId: rootId, cageName: name, cageSettings }));
      checkCageMembers(caged, new Map(after.models.map(model => [model.id, model])), 'cage creation');
      units.push({ modelId: rootId, members: caged });
      cagedCount += members.length;
      reportPreformProgress({ stage: 'caging', completed: cagedCount, total: cagedJobs.length, unit: 'models' });
      // Fresh cage geometry otherwise makes native pack acknowledge subsequent
      // copies without arranging them. Reopen this complete final scene.
      await checkpoint();
    }
    for (const source of supplied) {
      const job = await importJob(source);
      if (!job.nativeCage || names.has(job.cageName)) throw fail('The supplied FORM cage could not be identified.');
      names.add(job.cageName);
      units.push({ modelId: job.cageModelId, members: [job] });
      await checkpoint();
    }
    const cohorts = new Map();
    for (const job of cagedJobs) {
      const key = getPreformCageCohortKey(job);
      if (!cohorts.has(key)) cohorts.set(key, []);
      cohorts.get(key).push(job);
    }
    for (const cohort of cohorts.values()) {
      const batchCount = Math.ceil(cohort.length / maxPartsPerCage);
      let offset = 0;
      for (let index = 0; index < batchCount; index++) {
        const count = Math.ceil((cohort.length - offset) / (batchCount - index));
        await makeCage(cohort.slice(offset, offset + count));
        offset += count;
      }
    }
    for (const job of jobs.filter(job => !job.requiresCage && !job.nativeFormCage)) ordinary.push(await importJob(job));
    if (units.length && ordinary.length) await checkpoint();
    const allUnits = [...ordinary.map(job => ({ modelId: job.modelId, members: [job] })), ...units];
    reportPreformProgress({ stage: 'packing' });
    const result = await request('/v1/scene/model/auto-pack/?async=false', {
      scene_id: sceneId, model_ids: allUnits.map(unit => unit.modelId),
      model_spacing_mm: packingConfig.modelSpacingMm, distance_from_wall_mm: packingConfig.wallSpacingMm,
      packing_mode: 'PACK_HEIGHT', seed: 42, on_pack_failure: 'PARK_OUTSIDE_BUILD_VOLUME',
    });
    const partition = partitionPackResult(result, allUnits);
    for (const unit of partition.overflowJobs) {
      // Removing a cage ungroups its children. Delete both the parked root and
      // every child so none can accidentally enter the valid saved scene.
      const children = unit.members[0].nativeCage ? physicalJobs(await getScene(sceneId), unit.members) : unit.members;
      if (unit.members[0].cageModelId) await deleteModel(sceneId, unit.modelId);
      for (const job of children) await deleteModel(sceneId, job.modelId);
      overflowJobs.push(...unit.members.map(cleanCageJob));
    }
    const buildJobs = partition.buildJobs.flatMap(unit => unit.members);
    const after = await getScene(sceneId), byId = new Map(after.models.map(model => [model.id, model]));
    const fitted = physicalJobs(after, buildJobs);
    if (fitted.some(job => job.requiresCage && byId.get(job.modelId)?.lock !== lockMode)) {
      throw fail('PreForm did not retain the saved orientation locks for the cage contents. No changes were saved.');
    }
    if (fitted.some(job => byId.get(job.modelId)?.in_bounds !== true
      || job.requiresCage && byId.get(job.modelId)?.group_id !== job.cageModelId)) {
      throw fail('A packed cage or one of its contents is outside the build volume. No changes were saved.');
    }
    // Whole cages can rotate around Z, changing their axis-aligned envelope.
    // Their contents must still form a single cluster after the round trips.
    for (const unit of partition.buildJobs) {
      if (unit.members[0].cageModelId) checkCageMembers(unit.members, byId, 'final packing', false);
    }
    if (typeof validateScene === 'function') await validateScene({ sceneId, scene: after, jobs: fitted, packingConfig });
    return { sceneId, buildJobs, overflowJobs };
  }
  return { pack, describeCages, selectionIds, remapJobs };
}

module.exports = { createPreformCaging, cleanCageJob };
