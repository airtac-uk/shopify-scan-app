const test = require('node:test');
const assert = require('node:assert/strict');
const { createPreformCaging } = require('../preformCaging');

const clone = value => JSON.parse(JSON.stringify(value));
const axes = ['x', 'y', 'z'];
const lockMode = 'LOCKED_XY_ROTATION_FREE_TRANSLATION';
const packingConfig = { modelSpacingMm: 4, wallSpacingMm: 5 };
let sequence = 0;
const job = (sku, options = {}) => ({ sourceType: 'catalog', purpose: 'queued', sku, title: sku,
  localPath: `/fixture/${sku}.stl`, orientation: { x: 10, y: 20, z: 0 }, quantity: 1,
  queueItemIds: [++sequence], instanceName: `${sku} instance ${sequence}`, ...options });

function fixture({ fitsRoot = () => true, maximumCageChildren = Infinity, fillCapacity = Infinity,
  moveExistingOnPack = false, mutateCage, labelFitFailure = () => false, refreshIds = false, mutateRefresh,
  internalPackError, partialInternalPack = false, mutateInternalPack } = {}) {
  const scene = { id: 'fixture-scene', models: [], groups: [],
    build_volume: { dimensions_mm: { x: 165, y: 165, z: 300 } }, layer_count: 100,
    scene_settings: { machine_type: 'FS30-1-0', material_code: 'FLP12G01', print_setting: 'DEFAULT', layer_thickness_mm: '0.11' } };
  const scenes = new Map([[scene.id, scene]]);
  const calls = [];
  let modelId = 0, groupId = 0, refreshed = 0;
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
      group_id: null, visible: true, in_bounds: fixed, lock: lockMode,
      bounding_box: { min_corner: { ...min }, max_corner: Object.fromEntries(axes.map(axis => [axis, min[axis] + dimensions[axis]])) } };
    scene.models.push(model);
    return model;
  }
  async function request(path, body, method = 'POST') {
    calls.push({ path: path.split('?')[0], body: clone(body), method });
    const endpoint = path.split('?')[0];
    if (endpoint === '/v1/scene/create/') {
      assert.deepEqual(body, { ...scene.scene_settings, layer_thickness_mm: 0.11 });
      const scratch = { ...clone(scene), id: `scratch-${++groupId}`, models: [], groups: [] };
      scenes.set(scratch.id, scratch);
      return { scene_id: scratch.id };
    }
    const targetScene = scenes.get(body.scene_id);
    assert(targetScene, `Unknown scene ${body.scene_id}`);
    if (endpoint === '/v1/scene/delete/') {
      assert.equal(method, 'DELETE');
      assert.notEqual(body.scene_id, scene.id);
      scenes.delete(body.scene_id);
      return {};
    }
    if (endpoint === '/v1/scene/model/send-to-scene/') {
      const target = scenes.get(body.target_scene_id);
      assert(target);
      for (const id of body.model_ids) {
        const members = rootModels(id, targetScene);
        assert(members.length, `Unknown transfer root ${id}`);
        const group = targetScene.groups.find(group => group.id === id);
        if (group) {
          targetScene.groups = targetScene.groups.filter(entry => entry.id !== id);
          target.groups.push(group);
        }
        const ids = new Set(members.map(model => model.id));
        targetScene.models = targetScene.models.filter(model => !ids.has(model.id));
        target.models.push(...members);
      }
      return { modified_model_ids: body.model_ids };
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
        assert(scene.id.startsWith('scratch-'), 'Internal packing must use an isolated scene');
        assert.deepEqual(scene.models.map(model => model.id).sort(), [...body.model_ids].sort(),
          'Unselected queued or fixed parts cannot obstruct cage packing');
        assert.equal(scene.groups.length, 0);
        assert.equal(body.model_spacing_mm, 1.5);
        assert.equal(body.distance_from_wall_mm, 8);
        assert.equal(body.on_pack_failure, 'FAIL_AND_LEAVE_SCENE_UNCHANGED');
        assert(scene.models.every(model => model.lock === lockMode), 'Retain every saved XY tilt');
        if (internalPackError) throw internalPackError;
        const partial = partialInternalPack && body.model_ids.length > 2;
        const packed_model_ids = partial ? body.model_ids.slice(0, 2) : [...body.model_ids];
        for (const [index, id] of packed_model_ids.entries()) {
          const model = scene.models.find(model => model.id === id);
          const desired = { x: index * 7.5, y: 8, z: 8 };
          translate(model, Object.fromEntries(axes.map(axis => [axis, desired[axis] - model.bounding_box.min_corner[axis]])));
          model.in_bounds = true;
        }
        if (mutateInternalPack) mutateInternalPack(scene);
        return { packed_model_ids, unpacked_model_ids: body.model_ids.filter(id => !packed_model_ids.includes(id)) };
      }
      assert.equal(new Set(body.model_ids).size, body.model_ids.length);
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
        const fits = acceptedParts + models.length <= fillCapacity && fitsRoot({ id, group, models });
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
      return { ...value, modelId: addModel(value).id, lockMode };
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
    lockMode,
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

test('PreForm packs isolated cage contents at 1.5 mm, then outer packing selects each cage once', async () => {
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
  assert.equal(f.scenes.size, 1, 'Temporary cage scenes are always cleaned up');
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
  const refresh = f.calls.findIndex(call => call.path === 'refreshScene');
  const cage = f.calls.findIndex(call => call.path === '/v1/scene/model/cage/');
  assert(firstCageImport < cage && cage < refresh && refresh < firstPack);
  assert.equal(new Set(result.buildJobs.map(value => value.modelId)).size, 4);
  assert.equal(f.scene.models.length, 4);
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

test('ordinary and caged top-ups preserve existing cages while packing all new units together', async () => {
  const f = fixture();
  await f.pack([job('TINY', { requiresCage: true }), job('TINY', { requiresCage: true })]);
  const before = clone(f.scene);
  const result = await f.pack([job('NORMAL'), job('TINY', { requiresCage: true })]);
  assert.equal(result.buildJobs.length, 2);
  for (const model of before.models) assert.deepEqual(f.scene.models.find(value => value.id === model.id), model);
});

test('reopening remaps every new ordinary and cage member ID before selecting packing units', async () => {
  const f = fixture({ refreshIds: true });
  const result = await f.pack([job('NORMAL'), job('TINY', { requiresCage: true }), job('TINY', { requiresCage: true })]);
  assert.equal(result.sceneId, f.scene.id);
  assert.notEqual(result.sceneId, 'fixture-scene');
  assert(result.buildJobs.every(value => value.modelId.startsWith('reopened-1-')));
  assert(result.buildJobs.filter(value => value.requiresCage).every(value => value.cageModelId.startsWith('reopened-1-')));
  const selected = f.calls.find(call => call.path === '/v1/scene/model/auto-pack/' && call.body.packing_mode === 'PACK_HEIGHT').body.model_ids;
  assert(selected.every(id => id.startsWith('reopened-1-')));
  assert.equal(selected.length, 2);
});

test('cage packing fails before import if the checkpoint reopening hook is unavailable', async () => {
  const service = createPreformCaging({ getScene: async () => ({ models: [], groups: [] }) });
  await assert.rejects(service.pack({ sceneId: 'unopened', jobs: [job('TINY', { requiresCage: true })], packingConfig }), {
    code: 'PREFORM_CAGE_REFRESH_REQUIRED',
  });
});

test('overflow removes cage roots and their ungrouped children without moving existing parts', async () => {
  const f = fixture({ fitsRoot: ({ group }) => !group });
  const fixed = f.addFixed(job('EXISTING', { fixtureMin: { x: -70, y: -50, z: 5 } }));
  const before = clone(fixed);
  const requested = Array.from({ length: 3 }, () => job('SMALL', { requiresCage: true }));
  const result = await f.pack([...requested, job('NORMAL')]);
  assert.equal(result.buildJobs.length, 1);
  assert.equal(result.buildJobs[0].sku, 'NORMAL');
  assert.equal(result.overflowJobs.length, 3);
  assert.deepEqual(result.overflowJobs.map(value => value.queueItemIds), requested.map(value => value.queueItemIds));
  assert(result.overflowJobs.every(value => value.requiresCage && !value.cageModelId));
  assert.equal(f.scene.groups.length, 0);
  assert.equal(f.scene.models.length, 2, 'Only the fixed part and newly packed normal part remain');
  assert.deepEqual(f.scene.models.find(model => model.id === fixed.id), before);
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
  const f = fixture({ partialInternalPack: true });
  const jobs = Array.from({ length: 7 }, () => job('SMALL', { requiresCage: true }));
  const result = await f.pack(jobs);
  assert.equal(result.buildJobs.length, jobs.length);
  assert.equal(new Set(result.buildJobs.map(value => value.modelId)).size, jobs.length);
  assert.equal(f.scene.models.length, jobs.length);
  assert(f.scene.groups.every(group => group.model_ids.length <= 2));
  assert.equal(f.scenes.size, 1);
  assert.equal(f.calls.some(call => call.path === '/v1/scene/model/translate/'), false);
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
  assert.equal(f.scenes.size, 1, 'Failed native cage scenes are also cleaned up');
});

test('an unrelated native error is retained and cleans up the scratch scene without splitting', async () => {
  const error = Object.assign(new Error('Native packer unavailable'), {
    data: { error: { code: 'SERVICE_UNAVAILABLE', message: 'Native packer unavailable' } },
  });
  const f = fixture({ internalPackError: error });
  await assert.rejects(f.pack([job('SMALL', { requiresCage: true }), job('SMALL', { requiresCage: true })]), value => value === error);
  assert.equal(f.scenes.size, 1);
  assert.equal(f.calls.filter(call => call.path === '/v1/scene/create/').length, 1);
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
  const f = fixture({ labelFitFailure: body => body.generate_mesh_label === true && body.model_ids.length > 2 });
  const result = await f.pack(Array.from({ length: 7 }, () => job('LABELED-PART', { requiresCage: true })));
  assert.equal(result.buildJobs.length, 7);
  assert.equal(f.scene.models.length, 7);
  assert.equal(f.scene.groups.length, 4);
  assert(f.scene.groups.every(group => group.model_ids.length <= 2));
  assert(result.buildJobs.every(value => value.cageSettings.embossedLabel === true));
  assert(f.calls.some(call => call.path === '/v1/scene/model/cage/' && call.body.model_ids.length === 7));
  assert(f.calls.filter(call => call.path === '/v1/scene/model/cage/').every(call => call.body.generate_mesh_label === true));
});

test('adaptive small-part fill stops at capacity and cleans all failed trial cages', async () => {
  const f = fixture({ fillCapacity: 7 });
  const fixed = f.addFixed(job('EXISTING', { fixtureMin: { x: -70, y: -50, z: 5 } }));
  const before = clone(fixed);
  const result = await f.service.fillRemaining({ sceneId: f.scene.id,
    job: job('FILL', { purpose: 'overstock', requiresCage: true, queueItemIds: [] }), packingConfig });
  assert.equal(result.buildJobs.length, 6);
  assert.equal(result.fillLimitReached, false);
  assert.equal(f.scene.models.length, 7);
  assert.deepEqual(f.scene.models.find(model => model.id === fixed.id), before);
  const cagedChildren = new Set(f.scene.groups.flatMap(group => group.model_ids));
  assert.equal(cagedChildren.size, 6);
  assert(result.buildJobs.every(value => cagedChildren.has(value.modelId)));
  assert(f.calls.filter(call => call.path === 'importModel').length < 1000, 'Adaptive retries must stop once one part cannot fit');
});

test('adaptive fill remaps earlier accepted cages after every checkpoint reopening', async () => {
  const f = fixture({ fillCapacity: 7, refreshIds: true });
  f.addFixed(job('EXISTING', { fixtureMin: { x: -70, y: -50, z: 5 } }));
  const result = await f.service.fillRemaining({ sceneId: f.scene.id,
    job: job('FILL', { purpose: 'overstock', requiresCage: true, queueItemIds: [] }), packingConfig });
  assert.equal(result.sceneId, f.scene.id);
  assert.equal(result.buildJobs.length, 6);
  assert(f.calls.filter(call => call.path === 'refreshScene').length > 1);
  const currentModels = new Map(f.scene.models.map(model => [model.id, model]));
  const currentGroups = new Map(f.scene.groups.map(group => [group.id, group]));
  assert(result.buildJobs.every(value => currentModels.has(value.modelId)
    && currentGroups.get(value.cageModelId)?.model_ids.includes(value.modelId)));
  assert.equal(new Set(result.buildJobs.map(value => value.modelId)).size, 6);
});

test('a malformed native cage response cannot silently drop a recorded part', async () => {
  const f = fixture({ mutateCage: group => group.model_ids.pop() });
  await assert.rejects(f.pack([job('SMALL', { requiresCage: true }), job('SMALL', { requiresCage: true })]),
    /expected cage|complete contents|recorded parts/i);
  assert.equal(f.calls.some(call => call.path === '/v1/scene/model/auto-pack/' && call.body.packing_mode === 'PACK_HEIGHT'), false);
});

test('unexpected movement of a previously packed part stops the update', async () => {
  const f = fixture({ moveExistingOnPack: true });
  f.addFixed(job('EXISTING'));
  await assert.rejects(f.pack([job('SMALL', { requiresCage: true })]), /moved an existing part/i);
});

test('fixed parts tolerate observed FORM float precision but reject a real pose change after reopening', async () => {
  for (const [drift, allowed] of [[0.00002, true], [0.001, false]]) {
    const f = fixture({ refreshIds: true, mutateRefresh: scene => {
      const fixed = scene.models.find(model => model.name === 'EXISTING');
      fixed.orientation.y += drift;
    } });
    f.addFixed(job('EXISTING', { instanceName: 'EXISTING' }));
    const requested = f.pack([job('SMALL', { requiresCage: true })]);
    if (allowed) assert.equal((await requested).buildJobs.length, 1);
    else await assert.rejects(requested, /moved an existing part/i);
  }
});

test('fill requests stop at their explicit upper limit even if the API keeps reporting space', async () => {
  const f = fixture();
  const result = await f.service.fillRemaining({ sceneId: f.scene.id,
    job: job('FILL', { purpose: 'overstock', requiresCage: true, queueItemIds: [] }), packingConfig });
  assert.equal(result.buildJobs.length, 1000);
  assert.equal(result.fillLimitReached, true);
  assert.equal(f.scene.models.length, 1000);
  assert.equal(f.calls.filter(call => call.path === 'importModel').length, 1000);
  assert.equal(new Set(result.buildJobs.map(value => value.instanceName)).size, 1000);
});
