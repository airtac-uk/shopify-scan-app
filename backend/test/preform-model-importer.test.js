const test = require('node:test');
const assert = require('node:assert/strict');
const { createPreformModelImporter } = require('../preformModelImporter');

const lockMode = 'LOCKED_XY_ROTATION_FREE_TRANSLATION';
const job = (options = {}) => ({ localPath: '/models/part.stl', fileVersion: 'v1', orientation: { x: 1, y: 2, z: 3 },
  instanceName: 'PART 1/2', sku: 'PART', purpose: 'queued', queueItemIds: [10], sourcePartQuantity: 2, ...options });

function fixture({ duplicateResult, duplicateError, updateError, maxTemplates } = {}) {
  const calls = [], freshCalls = [], models = new Map();
  let sequence = 0;
  const sourceKey = value => JSON.stringify([value.localPath, value.fileVersion, value.orientation, value.units, value.scale]);
  const importer = createPreformModelImporter({ lockMode, maxTemplates, getTemplateKey: sourceKey,
    importFresh: async (sceneId, value) => {
      freshCalls.push({ sceneId, job: value });
      const modelId = `model-${++sequence}`;
      models.set(modelId, { sceneId, name: value.instanceName, orientation: value.orientation,
        scale: value.scale || 1, units: value.units || 'MILLIMETERS', lock: lockMode, group_id: null });
      return { ...value, modelId, lockMode, nativeForm: false };
    },
    request: async (endpoint, body) => {
      calls.push({ endpoint, body });
      if (endpoint === '/v1/scene/model/duplicate/') {
        if (duplicateError) throw duplicateError;
        const source = models.get(body.model_ids[0]);
        assert.equal(source.sceneId, body.scene_id);
        if (source.group_id) throw Object.assign(new Error('The template is already caged.'), { status: 400 });
        if (duplicateResult) return duplicateResult(body, models);
        const id = `model-${++sequence}`;
        models.set(id, { ...source });
        return { results: [{ source_model_id: body.model_ids[0], new_model_ids: [id] }] };
      }
      assert.equal(endpoint, '/v1/scene/model/update/');
      if (updateError) throw updateError;
      for (const id of body.model_ids) Object.assign(models.get(id), { name: body.name, lock: body.lock });
      return {};
    },
  });
  return { ...importer, calls, freshCalls, models };
}

test('identical meshes import and orient once, then native copies retain pose, units and scale', async () => {
  const f = fixture(), templates = new Map();
  const first = await f.importModel('scene', job({ units: 'INCHES', scale: 0.5 }), templates);
  const secondJob = job({ instanceName: 'PART overstock 1/1', purpose: 'overstock', queueItemIds: [],
    sourcePartQuantity: 1, quantity: 1, notes: 'Keep separate', units: 'INCHES', scale: 0.5 });
  const second = await f.importModel('scene', secondJob, templates);
  assert.equal(f.freshCalls.length, 1);
  assert.deepEqual(f.calls.map(call => call.endpoint), ['/v1/scene/model/duplicate/', '/v1/scene/model/update/']);
  assert.deepEqual(f.calls[0].body, { scene_id: 'scene', model_ids: [first.modelId], count: 1 });
  assert.deepEqual(f.calls[1].body, { scene_id: 'scene', model_ids: [second.modelId], name: secondJob.instanceName, lock: lockMode });
  assert.deepEqual(second, { ...secondJob, lockMode, nativeForm: false, modelId: second.modelId });
  const source = f.models.get(first.modelId), copy = f.models.get(second.modelId);
  assert.deepEqual(copy.orientation, source.orientation);
  assert.equal(copy.units, source.units);
  assert.equal(copy.scale, source.scale);
});

test('changed source version, saved orientation, units, scale or scene imports fresh geometry', async () => {
  const f = fixture(), templates = new Map();
  for (const value of [job(), job({ fileVersion: 'v2' }), job({ orientation: { x: 4, y: 2, z: 3 } }),
    job({ units: 'INCHES' }), job({ scale: 2 })]) await f.importModel('scene', value, templates);
  await f.importModel('other-scene', job(), templates);
  assert.equal(f.freshCalls.length, 6);
  assert.equal(f.calls.length, 0);
});

test('batch clearing after caging prevents reuse of a completed cage child', async () => {
  const f = fixture(), templates = new Map();
  const first = await f.importModel('scene', job(), templates);
  f.models.get(first.modelId).group_id = 'completed-cage';
  templates.clear();
  const next = await f.importModel('scene', job({ instanceName: 'PART next cage' }), templates);
  assert.notEqual(first.modelId, next.modelId);
  assert.equal(f.freshCalls.length, 2);
  assert.equal(f.calls.length, 0);
});

test('grouped source errors fail closed without hiding a missing lifecycle clear', async () => {
  const f = fixture(), templates = new Map();
  const first = await f.importModel('scene', job(), templates);
  f.models.get(first.modelId).group_id = 'completed-cage';
  await assert.rejects(f.importModel('scene', job(), templates), /already caged/);
  assert.equal(f.freshCalls.length, 1);
});

test('source template limits evict only mesh entries and preserve native FORM cache entries', async () => {
  const f = fixture({ maxTemplates: 2 }), templates = new Map([['existing-form-template', 'form-model']]);
  for (const version of ['a', 'b', 'c', 'a']) await f.importModel('scene', job({ fileVersion: version }), templates);
  assert.equal(f.freshCalls.length, 4);
  assert.equal(templates.get('existing-form-template'), 'form-model');
});

test('native FORM and unsupported formats use their existing fresh importer', async () => {
  const f = fixture(), templates = new Map();
  for (const extension of ['form', 'step', 'stp']) {
    const value = job({ localPath: `/models/part.${extension}` });
    await f.importModel('scene', value, templates);
    await f.importModel('scene', value, templates);
  }
  assert.equal(f.freshCalls.length, 6);
  assert.equal(f.calls.length, 0);
});

test('3MF and uppercase STL geometry can use saved-pose templates', async () => {
  const f = fixture(), templates = new Map();
  for (const extension of ['3mf', 'STL', 'obj']) {
    const value = job({ localPath: `/models/part.${extension}` });
    await f.importModel('scene', value, templates);
    await f.importModel('scene', value, templates);
  }
  assert.equal(f.freshCalls.length, 3);
  assert.equal(f.calls.filter(call => call.endpoint.endsWith('/duplicate/')).length, 3);
});

for (const [name, duplicateResult] of [
  ['missing result', () => ({})],
  ['wrong source', () => ({ results: [{ source_model_id: 'another-source', new_model_ids: ['copy'] }] })],
  ['multiple copies', body => ({ results: [{ source_model_id: body.model_ids[0], new_model_ids: ['copy-a', 'copy-b'] }] })],
  ['reused source ID', body => ({ results: [{ source_model_id: body.model_ids[0], new_model_ids: [body.model_ids[0]] }] })],
  ['duplicate response entries', body => ({ results: [{ source_model_id: body.model_ids[0], new_model_ids: ['copy-a'] },
    { source_model_id: body.model_ids[0], new_model_ids: ['copy-b'] }] })],
]) {
  test(`invalid native duplication fails closed: ${name}`, async () => {
    const f = fixture({ duplicateResult }), templates = new Map();
    await f.importModel('scene', job(), templates);
    await assert.rejects(f.importModel('scene', job(), templates), { code: 'PREFORM_MODEL_IMPORT_INVALID' });
    assert.equal(f.freshCalls.length, 1);
    assert.equal(f.calls.length, 1);
  });
}

test('a copy cannot reuse an ID returned by an earlier duplicate', async () => {
  const f = fixture({ duplicateResult: body => ({ results: [{ source_model_id: body.model_ids[0], new_model_ids: ['same-copy'] }] }) });
  const templates = new Map();
  await f.importModel('scene', job(), templates);
  // This native-result stub does not create a model; use its existing source
  // entry for the metadata update to keep the assertion focused on identity.
  f.models.set('same-copy', {});
  await f.importModel('scene', job(), templates);
  await assert.rejects(f.importModel('scene', job(), templates), { code: 'PREFORM_MODEL_IMPORT_INVALID' });
});

test('transport and metadata-update failures propagate without reimporting', async () => {
  for (const options of [{ duplicateError: new Error('Worker unreachable') }, { updateError: new Error('Rename failed') }]) {
    const f = fixture(options), templates = new Map();
    await f.importModel('scene', job(), templates);
    await assert.rejects(f.importModel('scene', job(), templates), /Worker unreachable|Rename failed/);
    assert.equal(f.freshCalls.length, 1);
  }
});
