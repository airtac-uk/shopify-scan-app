const test = require('node:test');
const assert = require('node:assert/strict');
const { createPreformCaging } = require('../preformCaging');
const { withPreformProgress } = require('../preformProgress');
const { createPreformCandidatePlanner } = require('../preformCandidatePlanner');

const clone = value => JSON.parse(JSON.stringify(value));
const axes = ['x', 'y', 'z'];
const lockMode = 'LOCKED_XY_ROTATION_FREE_TRANSLATION';
const packingConfig = { modelSpacingMm: 4, wallSpacingMm: 5 };
let sequence = 0;
const job = (sku, options = {}) => ({ sourceType: 'catalog', purpose: 'queued', sku, title: sku,
  localPath: `/fixture/${sku}.stl`, orientation: { x: 10, y: 20, z: 0 }, quantity: 1,
  queueItemIds: [++sequence], instanceName: `${sku} instance ${sequence}`, ...options });

function fixture({ fitsRoot = () => true, maximumCageChildren = Infinity, fillCapacity = Infinity, mutateImport,
  moveExistingOnPack = false, mutateCage, labelFitFailure = () => false, refreshIds = false, mutateRefresh,
  internalPackError, internalCapacity = Infinity, partialInternalPack = false, mutateInternalPack, validateScene, validateCage } = {}) {
  const scene = { id: 'fixture-scene', models: [], groups: [],
    build_volume: { dimensions_mm: { x: 165, y: 165, z: 300 } }, layer_count: 100,
    scene_settings: { machine_type: 'FS30-1-0', material_code: 'FLP12G01', print_setting: 'DEFAULT', layer_thickness_mm: '0.11' } };
  const scenes = new Map([[scene.id, scene]]);
  const calls = [];
  let modelId = 0, groupId = 0, refreshed = 0, cageGeometryDirty = false;
  function translate(model, delta) {
    for (const axis of axes) {
      model.position[axis] += delta[axis];
      model.bounding_box.min_corner[axis] += delta[axis];
      model.bounding_box.max_corner[axis] += delta[axis];
    }
  }
  function rootModels(id, target = scene) {
    const group = target.groups.find(group => group.id === id);
    return group ? target.models.filter(model => group.model_ids.includes(model.id))
      : target.models.filter(model => model.id === id);
  }
  function addModel(value, fixed = false) {
    const dimensions = value.fixtureDimensions || { x: 6, y: 8, z: 12 };
    const min = value.fixtureMin || { x: 0, y: 0, z: 0 };
    const model = { id: `model-${++modelId}`, name: value.instanceName || value.sku,
      position: { ...min }, orientation: clone(value.orientation || { x: 0, y: 0, z: 0 }),
      group_id: null, visible: true, in_bounds: fixed, lock: lockMode, scale: 1,
      bounding_box: { min_corner: { ...min }, max_corner: Object.fromEntries(axes.map(axis => [axis, min[axis] + dimensions[axis]])) } };
    scene.models.push(model);
    return model;
  }
  async function request(path, body, method = 'POST') {
    calls.push({ path: path.split('?')[0], body: clone(body), method });
    const endpoint = path.split('?')[0];
    assert.notEqual(endpoint, '/v1/scene/create/', 'Never create a scratch cage scene');
    assert.notEqual(endpoint, '/v1/scene/model/send-to-scene/', 'Never transfer cage contents or cages');
    const targetScene = scenes.get(body.scene_id);
    assert(targetScene, `Unknown scene ${body.scene_id}`);
    if (endpoint === '/v1/scene/delete/') {
      assert.equal(method, 'DELETE');
      assert.notEqual(body.scene_id, scene.id);
      scenes.delete(body.scene_id);
      return {};
    }
    return sceneRequest(targetScene);
    async function sceneRequest(scene) {
    if (endpoint === '/v1/scene/model/cage/') {
      assert(body.model_ids?.length, 'Never cage unselected or pre-existing parts');
      const labelDoesNotFit = labelFitFailure(body);
      if (body.model_ids.length > maximumCageChildren || labelDoesNotFit) {
        const error = Object.assign(new Error(labelDoesNotFit
          ? 'Cage and embossed label do not fit within build volume' : 'Not all models fit within build volume'), { status: 400, code: 'OPERATION_FAILED' });
        error.data = { error: { code: error.code, message: error.message } };
        throw error;
      }
      const group = { id: `cage-${++groupId}`, name: body.cage_label, type: 'CAGE',
        model_ids: [...body.model_ids], lock: 'FREE' };
      for (const id of group.model_ids) {
        const model = scene.models.find(model => model.id === id);
        assert(model);
        assert.equal(model.group_id, null);
        model.group_id = group.id;
      }
      scene.groups.push(group);
      cageGeometryDirty = true;
      if (mutateCage) mutateCage(group);
      return { cage_model_id: group.id };
    }
    if (endpoint === '/v1/scene/model/update/') {
      assert(body.model_ids?.length, 'Always update only selected roots');
      for (const id of body.model_ids) {
        const item = scene.groups.find(group => group.id === id) || scene.models.find(model => model.id === id);
        assert(item, `Unknown model/group ${id}`);
        if (body.lock) item.lock = body.lock;
        if (body.name) item.name = body.name;
      }
      return { modified_model_ids: body.model_ids, warnings: [] };
    }
    if (endpoint === '/v1/scene/model/auto-pack/') {
      assert(body.model_ids?.length, 'Packing must explicitly select root IDs');
      if (body.packing_mode === 'PACK_VOLUME') {
        assert.equal(cageGeometryDirty, false, 'Reopen after each cage before another native pack');
        assert.deepEqual(scene.models.filter(model => !model.group_id).map(model => model.id).sort(), [...body.model_ids].sort(),
          'Import only the current batch; other unpacked copies must not obstruct it');
        assert.equal(body.model_spacing_mm, 1.5);
        assert.equal(body.distance_from_wall_mm, 8);
        assert.equal(body.on_pack_failure, 'FAIL_AND_LEAVE_SCENE_UNCHANGED');
        assert(scene.models.every(model => model.lock === lockMode), 'Retain every saved XY tilt');
        if (internalPackError) throw internalPackError;
        if (scene.models.length > internalCapacity) {
          const message = 'Not all selected models fit within build volume';
          throw Object.assign(new Error(message), { data: { error: { code: 'OPERATION_FAILED', message } } });
        }
        const partial = partialInternalPack && body.model_ids.length > 2;
        const packed_model_ids = partial ? body.model_ids.slice(0, 2) : [...body.model_ids];
        for (const [index, id] of packed_model_ids.entries()) {
          const model = scene.models.find(model => model.id === id);
          const desired = { x: index * 7.5, y: 8, z: 8 };
          translate(model, Object.fromEntries(axes.map(axis => [axis, desired[axis] - model.bounding_box.min_corner[axis]])));
          model.in_bounds = true;
        }
        if (mutateInternalPack) mutateInternalPack(scene, body.model_ids);
        return { packed_model_ids, unpacked_model_ids: body.model_ids.filter(id => !packed_model_ids.includes(id)) };
      }
      assert.equal(new Set(body.model_ids).size, body.model_ids.length);
      assert.equal(cageGeometryDirty, false, 'Materialize every cage before the mixed native pack');
      assert.equal(body.model_spacing_mm, 4);
      assert.equal(body.distance_from_wall_mm, 5);
      assert.equal(body.on_pack_failure, 'PARK_OUTSIDE_BUILD_VOLUME');
      assert.equal(body.packing_mode, 'PACK_HEIGHT');
      const selectedChildren = new Set(body.model_ids.flatMap(id => rootModels(id, scene).map(model => model.id)));
      if (moveExistingOnPack) {
        const existing = scene.models.find(model => !selectedChildren.has(model.id));
        if (existing) translate(existing, { x: 1, y: 0, z: 0 });
      }
      let acceptedParts = scene.models.filter(model => !selectedChildren.has(model.id)).length;
      const result = { packed_model_ids: [], unpacked_model_ids: [] };
      for (const [index, id] of body.model_ids.entries()) {
        const group = scene.groups.find(group => group.id === id);
        const models = rootModels(id, scene);
        assert(models.length, `Unknown packing root ${id}`);
        if (!group) assert.equal(models[0].group_id, null, 'Never pack a child without its cage');
        const fits = acceptedParts + models.length <= fillCapacity && fitsRoot({ id, group, models, seed: body.seed });
        result[fits ? 'packed_model_ids' : 'unpacked_model_ids'].push(id);
        for (const model of models) {
          translate(model, { x: fits ? index * 25 - 25 : 200, y: 5, z: 10 });
          model.in_bounds = fits;
        }
        if (fits) acceptedParts += models.length;
      }
      return result;
    }
    if (endpoint === '/v1/scene/model/delete/') {
      assert.equal(method, 'DELETE');
      assert(body.model_ids?.length, 'An empty selection would delete every part');
      for (const id of body.model_ids) {
        const group = scene.groups.find(group => group.id === id);
        if (group) {
          // Actual PreForm removes the cage geometry but retains/ungroups its parts.
          for (const model of rootModels(id, scene)) model.group_id = null;
          scene.groups = scene.groups.filter(group => group.id !== id);
        } else scene.models = scene.models.filter(model => model.id !== id);
      }
      return {};
    }
    throw new Error(`Unexpected endpoint ${endpoint}`);
    }
  }
  const service = createPreformCaging({ request,
    getScene: async id => { assert(scenes.has(id), `Unknown scene ${id}`); return clone(scenes.get(id)); },
    refreshScene: async id => {
      assert.equal(id, scene.id);
      calls.push({ path: 'refreshScene', sceneId: id });
      refreshed += 1;
      cageGeometryDirty = false;
      if (refreshIds) {
        const models = new Map(scene.models.map(model => [model.id, `reopened-${refreshed}-${model.id}`]));
        const groups = new Map(scene.groups.map(group => [group.id, `reopened-${refreshed}-${group.id}`]));
        scenes.delete(scene.id);
        scene.id = `reopened-scene-${refreshed}`;
        scenes.set(scene.id, scene);
        scene.models.forEach(model => { model.id = models.get(model.id); model.group_id = groups.get(model.group_id) || null; });
        scene.groups.forEach(group => { group.id = groups.get(group.id); group.model_ids = group.model_ids.map(id => models.get(id)); });
      }
      if (mutateRefresh) mutateRefresh(scene);
      return clone(scene);
    },
    importModel: async (id, value) => {
      assert.equal(id, scene.id);
      calls.push({ path: 'importModel', job: clone(value) });
      const imported = addModel(value);
      if (mutateImport) mutateImport(imported);
      return { ...value, modelId: imported.id, lockMode };
    },
    deleteModel: async (id, modelId) => request('/v1/scene/model/delete/', { scene_id: id, model_ids: [modelId] }, 'DELETE'),
    partitionPackResult: (result, jobs) => {
      const requested = jobs.map(value => value.modelId);
      const reported = [...result.packed_model_ids, ...result.unpacked_model_ids];
      assert.equal(new Set(reported).size, reported.length);
      assert.deepEqual([...reported].sort(), [...requested].sort());
      return { buildJobs: jobs.filter(value => result.packed_model_ids.includes(value.modelId)),
        overflowJobs: jobs.filter(value => result.unpacked_model_ids.includes(value.modelId)) };
    },
    partKey: value => `${value.sourceType}:${value.purpose}:${value.sku || value.customFileUrl}`,
    partLabel: value => value.sku || value.title,
    lockMode, validateScene, validateCage,
  });
  return { service, scene, scenes, calls, addFixed: value => addModel(value, true),
    pack: jobs => service.pack({ sceneId: scene.id, jobs, packingConfig }) };
}

function minimumSeparation(models) {
  let gap = Infinity;
  for (let a = 0; a < models.length; a++) for (let b = a + 1; b < models.length; b++) {
    const first = models[a].bounding_box, second = models[b].bounding_box;
    gap = Math.min(gap, Math.max(...axes.map(axis => Math.max(second.min_corner[axis] - first.max_corner[axis],
      first.min_corner[axis] - second.max_corner[axis]))));
  }
  return gap;
}

function moveFixtureModelsToZ(scene, modelIds, targetZ) {
  for (const [index, id] of modelIds.entries()) {
    const model = scene.models.find(model => model.id === id);
    assert(model);
    const delta = targetZ(index) - model.bounding_box.min_corner.z;
    model.position.z += delta;
    model.bounding_box.min_corner.z += delta;
    model.bounding_box.max_corner.z += delta;
  }
}

function assertCompactFixtureCage(scene, group) {
  const members = group.model_ids.map(id => scene.models.find(model => model.id === id));
  assert(members.every(Boolean));
  const height = Math.max(...members.map(model => model.bounding_box.max_corner.z))
    - Math.min(...members.map(model => model.bounding_box.min_corner.z));
  assert(height <= 12 + 1e-6, 'Never generate a cage around the fixture’s separated Z clusters');
}

function assertAllFixtureJobsAccounted(requested, fitted, overflow = []) {
  const all = [...fitted, ...overflow];
  assert.equal(all.length, requested.length);
  assert.equal(new Set(all.map(value => value.instanceName)).size, requested.length);
  assert.deepEqual(all.map(value => value.instanceName).sort(), requested.map(value => value.instanceName).sort());
  const originals = new Map(requested.map(value => [value.instanceName, value]));
  for (const value of all) {
    assert.equal(value.quantity, 1);
    assert.deepEqual(value.queueItemIds, originals.get(value.instanceName).queueItemIds);
  }
}

async function packAcrossFreshScenes(requested, options) {
  const rounds = [], fitted = [];
  let pending = requested;
  while (pending.length) {
    assert(rounds.length < requested.length, 'Every fresh build must make progress');
    const f = fixture(options), result = await f.pack(pending);
    assert(result.buildJobs.length > 0);
    rounds.push(f); fitted.push(...result.buildJobs); pending = result.overflowJobs;
  }
  assert.deepEqual(fitted.map(value => value.instanceName).sort(), requested.map(value => value.instanceName).sort());
  assert.equal(new Set(fitted.map(value => value.instanceName)).size, requested.length);
  return { rounds, fitted };
}

test('PreForm packs cage contents in the final scene at 1.5 mm, then selects each whole cage once', async () => {
  const f = fixture(), jobs = Array.from({ length: 8 }, () => job('TINY', { requiresCage: true }));
  const result = await f.pack(jobs);
  assert.equal(result.buildJobs.length, 8);
  assert.deepEqual(result.overflowJobs, []);
  assert.equal(f.scene.models.length, 8, 'A cage is not an extra queue part');
  assert.equal(f.scene.groups.length, 1);
  const cage = f.scene.groups[0];
  assert.equal(cage.type, 'CAGE');
  assert.equal(cage.lock, lockMode);
  assert.equal(cage.model_ids.length, 8);
  assert(f.scene.models.every(model => JSON.stringify(model.orientation) === JSON.stringify({ x: 10, y: 20, z: 0 })));
  assert(Math.abs(minimumSeparation(f.scene.models) - 1.5) < 1e-7);
  const packing = f.calls.filter(call => call.path === '/v1/scene/model/auto-pack/' && call.body.packing_mode === 'PACK_HEIGHT');
  assert.equal(packing.length, 1);
  assert.equal(f.calls.some(call => call.path === '/v1/scene/model/translate/'), false);
  assert.equal(f.scenes.size, 1, 'Only the final scene exists');
  assert.deepEqual(packing[0].body.model_ids, [cage.id]);
  const caging = f.calls.find(call => call.path === '/v1/scene/model/cage/').body;
  assert.equal(caging.bar_spacing_mm, 2.8);
  assert.equal(caging.bar_thickness_mm, 1.5);
  assert.equal(caging.bar_width_mm, 1.5);
  assert.equal(caging.distance_to_cage_mm, 1.5);
  assert.equal(caging.generate_mesh_label, true);
  assert.equal(caging.cage_label, 'TINY x8');
  assert(result.buildJobs.every(value => value.cageName && value.cageModelId === cage.id
    && value.cageSettings.holeSizeMm === 2.8 && value.cageSettings.modelSpacingMm === 1.5
    && value.cageSettings.label === caging.cage_label && value.cageSettings.embossedLabel === true));
  assert.deepEqual(new Set(serviceIds(f.service, result.buildJobs)), new Set([cage.id]));
});

function serviceIds(service, jobs) { return service.selectionIds(jobs); }

test('a successful but Z-separated native pack is retried before creating one compact cage', async () => {
  let internalAttempts = 0;
  const f = fixture({ mutateInternalPack: (scene, ids) => {
    internalAttempts++;
    if (internalAttempts === 1) {
      // All twelve models are reported as packed and in bounds, but the three
      // four-part bands have ninety millimetres of empty space between them.
      moveFixtureModelsToZ(scene, ids, index => 8 + Math.floor(index / 4) * 102);
    }
  }, mutateCage: group => assertCompactFixtureCage(f.scene, group) });
  const requested = Array.from({ length: 12 }, () => job('POOLED-SHIM', { requiresCage: true }));
  const result = await f.pack(requested);
  assert(internalAttempts >= 2, 'Native success alone must not accept a hollow cage layout');
  const attempts = f.calls.filter(call => call.body?.packing_mode === 'PACK_VOLUME');
  assert.notEqual(attempts[0].body.seed, attempts[1].body.seed);
  assert.deepEqual(attempts[0].body.model_ids, attempts[1].body.model_ids);
  assert.equal(result.buildJobs.length, 12);
  assert.deepEqual(result.overflowJobs, []);
  assert.equal(f.scene.groups.length, 1);
  assert.equal(f.scene.groups[0].model_ids.length, 12);
  assert.equal(f.scene.groups[0].name, 'POOLED-SHIM x12');
  assert.equal(f.calls.filter(call => call.path === '/v1/scene/model/cage/').length, 1);
  assert(f.scene.models.every(model => model.lock === lockMode && model.orientation.x === 10 && model.orientation.y === 20));
  assert.equal(f.scene.groups[0].lock, lockMode);
  assert(result.buildJobs.every(value => value.cageSettings.modelSpacingMm === 1.5));
  assertAllFixtureJobsAccounted(requested, result.buildJobs, result.overflowJobs);
});

test('repacking two old cages pools all loose copies before a single cage call and only packs the root afterwards', async () => {
  const f = fixture({ refreshIds: true });
  const jobs = Array.from({ length: 100 }, (_, index) => job('RET', {
    requiresCage: true, modelId: `saved-${index}`, cageModelId: index < 60 ? 'old-one' : 'old-two',
    cageName: index < 60 ? 'RET x60' : 'RET x40', cageSettings: { label: 'old' },
    queueItemIds: [index < 60 ? 1 : 2],
  }));
  const result = await f.pack([...jobs, job('BODY')]);
  const imports = f.calls.filter(call => call.path === 'importModel' && call.job.requiresCage);
  assert.equal(imports.length, 100);
  assert(imports.every(({ job }) => !job.modelId && !job.cageName && !job.cageModelId && !job.cageSettings));
  const steps = f.calls.filter(call => call.body?.packing_mode || call.path === '/v1/scene/model/cage/');
  assert.deepEqual(steps.map(call => call.body.packing_mode || call.body.cage_label),
    ['PACK_VOLUME', 'RET x100', 'PACK_HEIGHT']);
  assert(f.calls.indexOf(imports.at(-1)) < f.calls.indexOf(steps[0]));
  assert.equal(new Set(steps[0].body.model_ids).size, 100);
  assert.deepEqual(steps[1].body.model_ids, steps[0].body.model_ids);
  const body = result.buildJobs.find(value => value.sku === 'BODY');
  assert.deepEqual(steps[2].body.model_ids, [body.modelId, f.scene.groups[0].id]);
  assertAllFixtureJobsAccounted(jobs, result.buildJobs.filter(value => value.requiresCage));
});

test('an already grouped import cannot be wrapped in another cage', async () => {
  const f = fixture({ mutateImport: model => { model.group_id = 'source-cage'; } });
  await assert.rejects(f.pack([job('SHIM', { requiresCage: true })]), /already grouped.*SHIM/);
  assert(!f.calls.some(call => call.body?.packing_mode || call.path === '/v1/scene/model/cage/'));
});

test('a Z-separated later SKU is deferred whole without using earlier cage bounds as its own', async () => {
  const crowdedBatchSizes = [];
  const f = fixture({ mutateInternalPack: (scene, ids) => {
    const names = ids.map(id => scene.models.find(model => model.id === id).name);
    if (names.every(name => name.startsWith('EARLIER '))) {
      // This valid earlier cage is far above the compact later SKU. Its bounds
      // must not be included when assessing that later SKU's own compactness.
      moveFixtureModelsToZ(scene, ids, () => 220);
    } else if (names.every(name => name.startsWith('GAPPED '))) {
      assert(scene.groups.length > 0);
      crowdedBatchSizes.push(ids.length);
      moveFixtureModelsToZ(scene, ids, index => 8 + Math.floor(index / 4) * 102);
    }
  }, mutateCage: group => assertCompactFixtureCage(f.scene, group) });
  const requested = [
    ...Array.from({ length: 2 }, () => job('EARLIER', { requiresCage: true })),
    ...Array.from({ length: 12 }, () => job('GAPPED', { requiresCage: true })),
    ...Array.from({ length: 2 }, () => job('COMPACT', { requiresCage: true })),
  ];
  const result = await f.pack(requested);
  assert(crowdedBatchSizes.length >= 1);
  assert(crowdedBatchSizes.every(count => count === 12), 'A crowded build must not divide the pooled SKU into trial fragments');
  assert.deepEqual(f.scene.groups.map(group => group.name), ['EARLIER x2', 'COMPACT x2']);
  assert.equal(result.buildJobs.filter(value => value.sku === 'COMPACT').length, 2);
  assert.equal(result.overflowJobs.length, 12);
  assert(result.overflowJobs.every(value => value.sku === 'GAPPED' && !value.modelId && !value.cageModelId));
  assertAllFixtureJobsAccounted(requested, result.buildJobs, result.overflowJobs);
  const fresh = fixture(), next = await fresh.pack(result.overflowJobs);
  assert.equal(next.buildJobs.length, 12);
  assert.deepEqual(next.overflowJobs, []);
  assert.equal(fresh.scene.groups.length, 1);
  assert.equal(fresh.scene.groups[0].name, 'GAPPED x12');
  assertAllFixtureJobsAccounted(requested, [...result.buildJobs, ...next.buildJobs]);
});

test('persistent Z-separated packing in an empty scene falls back to balanced six-part cages', async () => {
  const nativeBatchSizes = [];
  const f = fixture({ mutateInternalPack: (scene, ids) => {
    nativeBatchSizes.push(ids.length);
    if (ids.length > 6) moveFixtureModelsToZ(scene, ids, index => 8 + Math.floor(index / 6) * 102);
  }, mutateCage: group => assertCompactFixtureCage(f.scene, group) });
  const requested = Array.from({ length: 12 }, () => job('LARGE-COHORT', { requiresCage: true }));
  const result = await f.pack(requested);
  assert(nativeBatchSizes.some(count => count === 12));
  assert(nativeBatchSizes.filter(count => count === 6).length >= 2);
  assert.equal(result.buildJobs.length, 12);
  assert.deepEqual(result.overflowJobs, []);
  assert.deepEqual(f.scene.groups.map(group => group.model_ids.length), [6, 6]);
  assert.equal(new Set(f.scene.groups.map(group => group.name)).size, 2);
  assert(f.scene.groups.every(group => group.lock === lockMode));
  assert(f.scene.models.every(model => model.lock === lockMode));
  assert(f.calls.filter(call => call.path === '/v1/scene/model/cage/').every(call => call.body.model_ids.length === 6));
  assertAllFixtureJobsAccounted(requested, result.buildJobs, result.overflowJobs);
});

test('only flagged parts cage, with queued and overstock quantities kept in separate cages', async () => {
  const f = fixture(), jobs = [job('SMALL', { requiresCage: true }), job('SMALL', { requiresCage: true }),
    job('SMALL', { requiresCage: true, purpose: 'overstock', queueItemIds: [] }),
    job('SMALL', { requiresCage: true, purpose: 'overstock', queueItemIds: [] }), job('REGULAR')];
  const result = await f.pack(jobs);
  assert.equal(result.buildJobs.length, 5);
  assert.equal(f.scene.groups.length, 2);
  const regular = result.buildJobs.find(value => value.sku === 'REGULAR');
  assert.equal(f.scene.models.find(model => model.id === regular.modelId).group_id, null);
  const queued = result.buildJobs.filter(value => value.purpose === 'queued' && value.requiresCage);
  const overstock = result.buildJobs.filter(value => value.purpose === 'overstock');
  assert.equal(queued[0].cageModelId, queued[1].cageModelId);
  assert.notEqual(queued[0].cageModelId, overstock[0].cageModelId);
  assert(f.scene.groups.every(group => /^SMALL x2(?: #\d+)?$/.test(group.name)));
  assert.equal(new Set(f.scene.groups.map(group => group.name)).size, 2);
  assert(result.buildJobs.filter(value => value.requiresCage).every(value => value.cageSettings.label === value.cageName
    && value.cageSettings.embossedLabel === true));
  assert.equal(f.service.selectionIds(result.buildJobs).length, 3);
});

test('mixed builds create cages, reopen their geometry, then pack ordinary models and cage roots in one pass', async () => {
  const f = fixture();
  const result = await f.pack([job('NORMAL'), job('NORMAL'), job('TINY', { requiresCage: true }), job('TINY', { requiresCage: true })]);
  const packs = f.calls.filter(call => call.path === '/v1/scene/model/auto-pack/' && call.body.packing_mode === 'PACK_HEIGHT');
  assert.equal(packs.length, 1);
  const ordinaryIds = result.buildJobs.filter(value => !value.requiresCage).map(value => value.modelId);
  assert.deepEqual(packs[0].body.model_ids, [...ordinaryIds, ...f.scene.groups.map(group => group.id)]);
  const firstPack = f.calls.indexOf(packs[0]);
  const firstCageImport = f.calls.findIndex(call => call.path === 'importModel' && call.job.requiresCage);
  const firstOrdinaryImport = f.calls.findIndex(call => call.path === 'importModel' && !call.job.requiresCage);
  const lastCage = f.calls.map((call, index) => ({ call, index })).filter(({ call }) =>
    call.path === '/v1/scene/model/cage/').at(-1).index;
  const refresh = f.calls.findIndex(call => call.path === 'refreshScene');
  const cage = f.calls.findIndex(call => call.path === '/v1/scene/model/cage/');
  assert(firstCageImport < cage && cage < refresh && refresh < firstPack);
  assert(lastCage < refresh && refresh < firstOrdinaryImport,
    'Each cage is reopened before the next batch or ordinary model import');
  assert(f.calls.some((call, index) => call.path === 'refreshScene' && index > firstOrdinaryImport && index < firstPack));
  assert.equal(new Set(result.buildJobs.map(value => value.modelId)).size, 4);
  assert.equal(f.scene.models.length, 4);
});

const collisionError = (stage = 'cage-physical-clearance') => Object.assign(new Error('Native geometry collision'), {
  code: 'PREFORM_PACKING_INVALID', packingValidation: { valid: false, version: 2, stage, collisionPairCount: 1 },
});

test('multiple cohorts materialize each cage before importing the next batch into the same final scene', async () => {
  const f = fixture({ refreshIds: true }), requested = [];
  for (const sku of ['SHIM', 'RET', 'VORSK', 'KN', 'MP7', 'TINY']) {
    requested.push(...Array.from({ length: 3 }, () => job(sku, { requiresCage: true })));
  }
  requested.push(job('NORMAL'));
  const result = await f.pack(requested);
  assert.equal(result.buildJobs.length, 19);
  assert.equal(f.scene.models.length, 19);
  assert.equal(f.scene.groups.length, 6);
  assert.equal(f.calls.filter(call => call.path === 'refreshScene').length, 7);
  const packs = f.calls.filter(call => call.path === '/v1/scene/model/auto-pack/');
  assert.deepEqual(packs.map(call => call.body.packing_mode), [...Array(6).fill('PACK_VOLUME'), 'PACK_HEIGHT']);
  assert.equal(new Set(packs.map(call => call.body.scene_id)).size, 7, 'Reopened native IDs are followed after each cage');
  assert.equal(packs.at(-1).body.model_ids.length, 7);
  assert.equal(f.calls.some(call => /send-to-scene|translate|\/create\//.test(call.path)), false);
  assert.deepEqual(new Set(result.buildJobs.map(value => value.instanceName)), new Set(requested.map(value => value.instanceName)));
});

test('populated scenes are rejected before any import or mutation, including ordinary additions to a caged build', async () => {
  for (const caged of [false, true]) {
    const f = fixture();
    if (caged) await f.pack([job('TINY', { requiresCage: true })]);
    else f.addFixed(job('EXISTING'));
    const before = clone(f.scene), calls = f.calls.length;
    await assert.rejects(f.pack([job('NEW', { requiresCage: !caged })]), { code: 'PREFORM_CAGE_FRESH_SCENE_REQUIRED' });
    assert.deepEqual(f.scene, before);
    assert.equal(f.calls.length, calls);
  }
});

test('a complete SKU batch blocked by earlier cages stays together for the next fresh build', async () => {
  const f = fixture({ internalCapacity: 3 });
  const requested = [job('FIRST', { requiresCage: true }), job('FIRST', { requiresCage: true }),
    job('SECOND', { requiresCage: true }), job('SECOND', { requiresCage: true }), job('NORMAL')];
  const progress = [];
  const result = await withPreformProgress(value => progress.push(value), () => f.pack(requested));
  assert.equal(result.buildJobs.length, 3);
  assert.equal(result.overflowJobs.length, 2);
  assert(result.overflowJobs.every(value => value.sku === 'SECOND' && !value.modelId && !value.cageModelId));
  assert.equal(f.scene.models.length, 3);
  assert.deepEqual(f.scene.groups.map(group => group.name), ['FIRST x2']);
  assert.deepEqual(f.calls.filter(call => call.path === '/v1/scene/model/auto-pack/'
    && call.body.packing_mode === 'PACK_VOLUME').map(call => call.body.model_ids.length), [2, 2],
  'A crowded scene must not retry singleton fragments of the second SKU');
  const next = fixture({ internalCapacity: 3 }), later = await next.pack(result.overflowJobs);
  assert.equal(later.buildJobs.length, 2);
  assert.equal(later.overflowJobs.length, 0);
  assert.deepEqual(next.scene.groups.map(group => group.name), ['SECOND x2']);
  const names = [...result.buildJobs, ...result.overflowJobs].map(value => value.instanceName);
  assert.deepEqual([...names].sort(), requested.map(value => value.instanceName).sort());
  assert.equal(new Set(names).size, requested.length);
  assert(progress.every(value => value.completed == null || value.completed <= value.total));
  assert.equal(progress.filter(value => value.stage === 'importing').at(-1).completed, requested.length);
});

test('each new cage is checked internally before its checkpoint and final validation checks the complete packed scene', async () => {
  const checks = [];
  const f = fixture({ validateCage: async args => {
    checks.push({ scope: 'new-cage', id: args.cageModelId, models: args.scene.models.length });
    assert(args.scene.groups.find(group => group.id === args.cageModelId));
    assert(args.jobs.every(value => value.requiresCage));
    assert.deepEqual(args.packingConfig, packingConfig);
  }, validateScene: async args => {
    checks.push({ scope: 'final', models: args.scene.models.length });
    assert.equal(args.jobs.length, 4);
  } });
  await f.pack([job('A', { requiresCage: true }), job('A', { requiresCage: true }), job('B', { requiresCage: true }), job('NORMAL')]);
  assert.deepEqual(checks.map(check => [check.scope, check.models]), [['new-cage', 2], ['new-cage', 3], ['final', 4]]);
});

test('internal validation failures retain failed geometry for review and never run the final pack', async () => {
  const error = collisionError('cage-internal-spacing');
  const f = fixture({ validateCage: async () => { throw error; } });
  await assert.rejects(f.pack([job('TINY', { requiresCage: true }), job('TINY', { requiresCage: true })]), value => value === error);
  assert.equal(f.scene.models.length, 2);
  assert.equal(f.scene.groups.length, 1);
  assert.equal(f.calls.some(call => call.path === '/v1/scene/model/delete/' || call.path === 'refreshScene'), false);
  assert.equal(f.calls.filter(call => call.path === '/v1/scene/model/auto-pack/').length, 1);
});

test('final collisions, missing native checks and authentication failures fail closed without retrying layouts', async () => {
  for (const error of [collisionError(), new Error('Native check unavailable'), Object.assign(new Error('Unauthorized'), { status: 401 })]) {
    const f = fixture({ validateScene: async () => { throw error; } });
    await assert.rejects(f.pack([job('TINY', { requiresCage: true })]), value => value === error);
    assert.equal(f.calls.filter(call => call.path === '/v1/scene/model/auto-pack/' && call.body.packing_mode === 'PACK_HEIGHT').length, 1);
    assert.equal(f.scene.models.length, 1);
    assert.equal(f.scene.groups.length, 1);
  }
});

test('ordinary overflow remains pending exactly once after the combined cage and ordinary packing pass', async () => {
  const f = fixture({ fitsRoot: ({ group, models }) => Boolean(group) || models[0].name === 'ordinary-fit' });
  const result = await f.pack([job('NORMAL', { instanceName: 'ordinary-fit' }), job('NORMAL', { instanceName: 'ordinary-overflow' }),
    job('TINY', { requiresCage: true }), job('TINY', { requiresCage: true })]);
  assert.equal(result.buildJobs.length, 3);
  assert.equal(result.overflowJobs.length, 1);
  assert.equal(result.overflowJobs[0].instanceName, 'ordinary-overflow');
  assert.equal(result.overflowJobs[0].modelId, undefined);
  assert.equal(f.scene.models.length, 3);
  assert(!f.scene.models.some(model => model.name === 'ordinary-overflow'));
  const deletion = f.calls.findIndex(call => call.path === '/v1/scene/model/delete/');
  const firstCageImport = f.calls.findIndex(call => call.path === 'importModel' && call.job.requiresCage);
  assert(firstCageImport >= 0 && deletion > firstCageImport);
});

test('reopening remaps every new ordinary and cage member ID before selecting packing units', async () => {
  const f = fixture({ refreshIds: true });
  const result = await f.pack([job('NORMAL'), job('TINY', { requiresCage: true }), job('TINY', { requiresCage: true })]);
  assert.equal(result.sceneId, f.scene.id);
  assert.notEqual(result.sceneId, 'fixture-scene');
  assert(result.buildJobs.every(value => value.modelId.startsWith('reopened-2-')));
  assert(result.buildJobs.filter(value => value.requiresCage).every(value => value.cageModelId.startsWith('reopened-2-')));
  const selected = f.calls.find(call => call.path === '/v1/scene/model/auto-pack/' && call.body.packing_mode === 'PACK_HEIGHT').body.model_ids;
  assert(selected.every(id => id.startsWith('reopened-2-')));
  assert.equal(selected.length, 2);
});

test('cage packing fails before import if the checkpoint reopening hook is unavailable', async () => {
  const service = createPreformCaging({ getScene: async () => ({ models: [], groups: [] }) });
  await assert.rejects(service.pack({ sceneId: 'unopened', jobs: [job('TINY', { requiresCage: true })], packingConfig }), {
    code: 'PREFORM_CAGE_REFRESH_REQUIRED',
  });
});

test('overflow removes cage roots and all ungrouped children from the final scene', async () => {
  const f = fixture({ fitsRoot: ({ group }) => !group });
  const requested = Array.from({ length: 3 }, () => job('SMALL', { requiresCage: true }));
  const result = await f.pack([...requested, job('NORMAL')]);
  assert.equal(result.buildJobs.length, 1);
  assert.equal(result.buildJobs[0].sku, 'NORMAL');
  assert.equal(result.overflowJobs.length, 3);
  assert.deepEqual(result.overflowJobs.map(value => value.queueItemIds), requested.map(value => value.queueItemIds));
  assert(result.overflowJobs.every(value => value.requiresCage && !value.cageModelId));
  assert.equal(f.scene.groups.length, 0);
  assert.equal(f.scene.models.length, 1, 'Only the newly packed normal part remains');
  assert(f.calls.some(call => call.path === '/v1/scene/model/delete/' && call.body.model_ids.some(id => id.startsWith('cage-'))));
});

test('cage fit failures split batches and account for every real part', async () => {
  const f = fixture({ maximumCageChildren: 2 });
  const result = await f.pack(Array.from({ length: 5 }, () => job('SMALL', { requiresCage: true })));
  assert.equal(result.buildJobs.length, 5);
  assert.equal(result.overflowJobs.length, 0);
  assert.equal(f.scene.models.length, 5);
  assert(f.scene.groups.length >= 3);
  assert(f.scene.groups.every(group => group.model_ids.length <= 2 && group.lock === lockMode));
  assert.equal(new Set(f.scene.groups.flatMap(group => group.model_ids)).size, 5);
  for (const call of f.calls.filter(call => call.path === '/v1/scene/model/cage/')) {
    assert.equal(call.body.generate_mesh_label, true);
    assert.match(call.body.cage_label, new RegExp(`^SMALL x${call.body.model_ids.length}(?: #\\d+)?$`));
  }
});

test('a partial native internal pack retries smaller cages without losing or repeating any part', async () => {
  const jobs = Array.from({ length: 7 }, () => job('SMALL', { requiresCage: true }));
  const { rounds, fitted } = await packAcrossFreshScenes(jobs, { partialInternalPack: true });
  assert.equal(fitted.length, jobs.length);
  assert.equal(rounds.reduce((sum, f) => sum + f.scene.models.length, 0), jobs.length);
  assert(rounds.flatMap(f => f.scene.groups).every(group => group.model_ids.length <= 2));
  assert(rounds.every(f => f.scenes.size === 1));
  assert.equal(rounds.flatMap(f => f.calls).some(call => call.path === '/v1/scene/model/translate/'), false);
});

test('a single part rejected by native caging retains the cause without blaming its orientation', async () => {
  const f = fixture({ maximumCageChildren: 0 });
  await assert.rejects(f.pack([job('SMALL', { requiresCage: true })]), error => {
    assert.equal(error.code, 'PREFORM_CAGE_TOO_LARGE');
    assert.match(error.message, /PreForm could not fit a cage for SMALL.*Not all models fit/i);
    assert.doesNotMatch(error.message, /check.*orientation|CAGE flag/i);
    return true;
  });
  assert.equal(f.calls.some(call => call.path === '/v1/scene/model/auto-pack/' && call.body.packing_mode === 'PACK_HEIGHT'), false);
  assert.equal(f.scenes.size, 1, 'Failed geometry remains in its final scene for diagnosis');
});

test('an unrelated native error is retained without splitting or moving parts', async () => {
  const error = Object.assign(new Error('Native packer unavailable'), {
    data: { error: { code: 'SERVICE_UNAVAILABLE', message: 'Native packer unavailable' } },
  });
  const f = fixture({ internalPackError: error });
  await assert.rejects(f.pack([job('SMALL', { requiresCage: true }), job('SMALL', { requiresCage: true })]), value => value === error);
  assert.equal(f.scenes.size, 1);
  assert.equal(f.calls.filter(call => call.path === '/v1/scene/create/').length, 0);
  assert.equal(f.calls.some(call => call.path === '/v1/scene/model/cage/'), false);
});

test('native retry Z rotations cannot enlarge holes calculated from the original saved orientation', async () => {
  const f = fixture({ maximumCageChildren: 2, mutateInternalPack: scene => {
    for (const model of scene.models) {
      for (const axis of axes) model.bounding_box.max_corner[axis] = model.bounding_box.min_corner[axis] + 60;
      model.orientation.z = 45;
    }
  } });
  const result = await f.pack(Array.from({ length: 5 }, () => job('SMALL', { requiresCage: true })));
  assert.equal(result.buildJobs.length, 5);
  assert(f.calls.filter(call => call.path === '/v1/scene/model/cage/').every(call => call.body.bar_spacing_mm === 2.8));
});

test('checkpoint reopening cannot silently discard cage-content orientation locks', async () => {
  const f = fixture({ mutateRefresh: scene => { scene.models[0].lock = 'FREE'; } });
  await assert.rejects(f.pack([job('SMALL', { requiresCage: true })]), /retain the saved orientation locks/i);
});

test('a compact cage whose members separate on reopening stops before the mixed pack', async () => {
  const f = fixture({ refreshIds: true, mutateRefresh: scene => {
    moveFixtureModelsToZ(scene, scene.groups[0].model_ids, index => index < 3 ? 8 : 180);
  } });
  await assert.rejects(f.pack(Array.from({ length: 6 }, () => job('SHIM', { requiresCage: true }))),
    { code: 'PREFORM_PACKING_INVALID', message: /SHIM x6.*separated.*reopening/ });
  assert(!f.calls.some(call => call.body?.packing_mode === 'PACK_HEIGHT'));
});

test('a split during cage creation or final root packing identifies the failing stage', async () => {
  for (const stage of ['cage creation', 'final packing']) {
    const separate = group => moveFixtureModelsToZ(f.scene, group.model_ids, index => index ? 8 : 180);
    const f = fixture(stage === 'cage creation' ? { mutateCage: separate } : {
      fitsRoot: ({ group }) => { separate(group); return true; },
    });
    await assert.rejects(f.pack([job('SHIM', { requiresCage: true }), job('SHIM', { requiresCage: true })]),
      { code: 'PREFORM_PACKING_INVALID', message: new RegExp(`SHIM x2.*separated.*${stage}`) });
  }
});

test('cage descriptions count only jobs in actual native cage groups', async () => {
  const f = fixture(), result = await f.pack([job('SMALL', { requiresCage: true }), job('SMALL', { requiresCage: true }), job('NORMAL')]);
  const cages = f.service.describeCages(clone(f.scene), result.buildJobs);
  assert.equal(cages.length, 1);
  assert.equal(cages[0].quantity, 2);
  assert.equal(cages[0].name, f.scene.groups[0].name);
  assert.equal(cages[0].holeSizeMm, 2.8);
  assert.equal(cages[0].modelSpacingMm, 1.5);
  assert.equal(cages[0].barThicknessMm, 1.5);
  assert.equal(cages[0].distanceToCageMm, 1.5);
  assert.equal(cages[0].lockMode, lockMode);
  assert.equal(cages[0].label, 'SMALL x2');
  assert.equal(cages[0].embossedLabel, true);
});

test('physical labels show the contents of each balanced cage rather than the entire requested quantity', async () => {
  for (const [requested, expectedCounts] of [[129, [65, 64]], [256, [128, 128]]]) {
    const f = fixture();
    const result = await f.pack(Array.from({ length: requested }, () => job('BATCH-PART', { requiresCage: true })));
    assert.equal(result.buildJobs.length, requested);
    assert.deepEqual(f.scene.groups.map(group => group.model_ids.length), expectedCounts);
    assert.equal(new Set(f.scene.groups.map(group => group.name)).size, expectedCounts.length);
    for (const group of f.scene.groups) {
      assert.match(group.name, new RegExp(`^BATCH-PART x${group.model_ids.length}(?: #\\d+)?$`));
      const call = f.calls.find(call => call.path === '/v1/scene/model/cage/' && call.body.cage_label === group.name);
      assert.equal(call.body.generate_mesh_label, true);
      assert.equal(call.body.model_ids.length, group.model_ids.length);
      assert(result.buildJobs.filter(value => value.cageModelId === group.id).every(value => value.cageSettings.label === group.name));
    }
  }
});

test('a native fit rejection caused by the physical label splits the cage and never prints it bare', async () => {
  const requested = Array.from({ length: 7 }, () => job('LABELED-PART', { requiresCage: true }));
  const { rounds, fitted } = await packAcrossFreshScenes(requested,
    { labelFitFailure: body => body.generate_mesh_label === true && body.model_ids.length > 2 });
  const cages = rounds.flatMap(f => f.scene.groups), calls = rounds.flatMap(f => f.calls);
  assert.equal(fitted.length, 7);
  assert.equal(cages.length, 4);
  assert(cages.every(group => group.model_ids.length <= 2));
  assert(fitted.every(value => value.cageSettings.embossedLabel === true));
  assert(calls.some(call => call.path === '/v1/scene/model/cage/' && call.body.model_ids.length === 7));
  assert(calls.filter(call => call.path === '/v1/scene/model/cage/').every(call => call.body.generate_mesh_label === true));
});

test('automatic candidates pool one shim cage across adapter body spill and retain every parent contribution', async () => {
  const requested = [];
  for (let index = 0; index < 11; index++) {
    const planning = { familyKey: 'ADAPTER', bundleKey: `adapter:${index}`, queuedAt: '2026-12-18' };
    requested.push(job('ADAPTER', { queueItemIds: [index + 1], planning,
      planningEstimate: { massKg: .1, envelopeMl: 20, confidence: 'native' } }));
    for (let shim = 0; shim < 2; shim++) requested.push(job('SHIM', { queueItemIds: [index + 1], planning,
      requiresCage: true, planningEstimate: { massKg: .02, envelopeMl: 2, confidence: 'native' } }));
  }
  const planner = createPreformCandidatePlanner({ jobs: requested, options: { targetMassKg: .5 } });
  const fitted = [], scenes = [];
  while (planner.remainingCount) {
    assert(scenes.length < requested.length);
    let bodies = 0;
    const f = fixture({ fitsRoot: ({ group }) => Boolean(group) || ++bodies <= 4 });
    const offer = planner.next(), packed = await f.pack(offer.jobs);
    planner.recordResult({ offered: offer.jobs, buildJobs: packed.buildJobs, overflowJobs: packed.overflowJobs });
    fitted.push(...packed.buildJobs); scenes.push(f.scene);
  }
  assert(scenes.length > 1, 'Adapter bodies genuinely spill across multiple builds');
  const cages = scenes.flatMap(scene => scene.groups);
  assert.equal(cages.length, 1, 'An overflowing adapter must not get a separate two-shim cage');
  assert.equal(cages[0].name, 'SHIM x22');
  assert.equal(cages[0].model_ids.length, 22);
  assert.equal(fitted.length, requested.length);
  assert.equal(new Set(fitted.map(value => value.instanceName)).size, requested.length);
  for (let index = 1; index <= 11; index++) {
    assert.equal(fitted.filter(value => value.sku === 'SHIM' && value.queueItemIds[0] === index).length, 2);
  }
});

test('a malformed native cage response cannot silently drop a recorded part', async () => {
  const f = fixture({ mutateCage: group => group.model_ids.pop() });
  await assert.rejects(f.pack([job('SMALL', { requiresCage: true }), job('SMALL', { requiresCage: true })]),
    /expected cage|complete contents|recorded parts/i);
  assert.equal(f.calls.some(call => call.path === '/v1/scene/model/auto-pack/' && call.body.packing_mode === 'PACK_HEIGHT'), false);
});
