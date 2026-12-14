const test = require('node:test');
const assert = require('node:assert/strict');
const { createPreformNativeValidation } = require('../preformNativeValidation');

const clone = value => JSON.parse(JSON.stringify(value));
function fixture({ bounds, physical = [], exterior = [], interior = [], reject, configure = () => {} } = {}) {
  const scene = { models: [
    { id: 'ordinary-a' }, { id: 'ordinary-b' },
    { id: 'child-a', group_id: 'cage-a' }, { id: 'child-b', group_id: 'cage-a' },
  ], groups: [{ id: 'cage-a', type: 'CAGE', model_ids: ['child-a', 'child-b'] }] };
  configure(scene);
  const calls = [];
  const validator = createPreformNativeValidation({ request: async (endpoint, body) => {
    calls.push({ endpoint, body: clone(body) });
    if (reject) throw reject;
    if (endpoint.endsWith('/in-bounds/')) return bounds === undefined
      ? { all_in_bounds: true, per_model_results: Object.fromEntries(body.model_ids.map(id => [id, { in_bounds: true }])) } : bounds;
    const pairs = body.collision_offset_mm === 0 ? physical : body.collision_offset_mm === 3.999 ? exterior : interior;
    return pairs?.response || { model_ids: pairs };
  } });
  const args = () => ({ sceneId: 'scene-a', scene, packingConfig: { modelSpacingMm: 4, wallSpacingMm: 5 } });
  return { calls, scene, run: () => validator.validateCages(args()),
    runCage: (cageModelId = 'cage-a') => validator.validateCage({ ...args(), cageModelId }) };
}

test('construction checks only the new cage interior; the final mixed pack checks external collisions', async () => {
  const f = fixture({ physical: [['cage-a', 'ordinary-a'], ['child-a', 'child-c']],
    exterior: [['cage-a', 'cage-b']], interior: [['child-c', 'child-d']], configure(scene) {
      scene.models.push({ id: 'child-c', group_id: 'cage-b' }, { id: 'child-d', group_id: 'cage-b' });
      scene.groups.push({ id: 'cage-b', type: 'CAGE', model_ids: ['child-c', 'child-d'] });
    } });
  const result = await f.runCage();
  assert.equal(result.cageCount, 1);
  assert.deepEqual(result.checks, [], 'An internal construction check cannot certify the final packed build');
  assert.equal(result.cageFrameValidation.exteriorOffsetMm, undefined);
  assert.deepEqual(f.calls.map(call => call.body), [
    { scene_id: 'scene-a', model_ids: ['cage-a'] },
    { scene_id: 'scene-a', collision_offset_mm: 0 },
    { scene_id: 'scene-a', collision_offset_mm: 1.499 },
  ]);
  await assert.rejects(f.run(), error => error.packingValidation.stage === 'cage-physical-clearance');
});

test('construction rejects new-cage frame contacts, internal overlaps, invalid bounds and missing cage metadata', async () => {
  for (const pair of [['cage-a', 'child-a'], ['child-a', 'child-b']]) {
    await assert.rejects(fixture({ physical: [pair] }).runCage(), error => error.packingValidation.stage === 'cage-physical-clearance');
  }
  await assert.rejects(fixture({ interior: [['child-a', 'child-b']] }).runCage(),
    error => error.packingValidation.stage === 'cage-internal-spacing');
  await assert.rejects(fixture({ bounds: {} }).runCage(), error => error.packingValidation.stage === 'cage-bounds');
  const unknown = fixture();
  await assert.rejects(unknown.runCage('missing'), error => error.packingValidation.stage === 'cage-membership');
  assert.equal(unknown.calls.length, 0);
});

test('native cage checks include complete frame roots and distinguish exterior spacing from internal part spacing', async () => {
  const f = fixture({ exterior: [['cage-a', 'child-a'], ['child-a', 'child-b']],
    interior: [['cage-a', 'child-a'], ['cage-a', 'child-b']] });
  const result = await f.run();
  assert.deepEqual(result.checks, ['cage-frame-clearance']);
  assert.equal(result.cageCount, 1);
  assert.equal(result.cageFrameValidation.native, true);
  assert.deepEqual(f.calls.map(call => call.body), [
    { scene_id: 'scene-a', model_ids: ['cage-a'] },
    { scene_id: 'scene-a', collision_offset_mm: 0 },
    { scene_id: 'scene-a', collision_offset_mm: 3.999 },
    { scene_id: 'scene-a', collision_offset_mm: 1.499 },
  ]);
});

test('ordinary scenes skip native cage checks and ordinary-only pairs are outside this guard', async () => {
  const none = fixture({ configure(scene) { scene.groups = []; scene.models = [{ id: 'ordinary-a' }]; } });
  assert.equal((await none.run()).cageCount, 0);
  assert.equal(none.calls.length, 0);
  const ordinaryPairs = [['ordinary-a', 'ordinary-b']];
  assert.equal((await fixture({ physical: ordinaryPairs, exterior: ordinaryPairs, interior: ordinaryPairs }).run()).cageCount, 1);
});

test('physical overlap rejects cage frames, contents and their own frame contacts before any spacing checks', async () => {
  for (const pair of [['cage-a', 'ordinary-a'], ['child-a', 'ordinary-a'], ['cage-a', 'child-a'], ['child-a', 'child-b']]) {
    const f = fixture({ physical: [pair] });
    await assert.rejects(f.run(), error => error.code === 'PREFORM_PACKING_INVALID' && error.status === 502
      && error.packingValidation.version === 2 && error.packingValidation.stage === 'cage-physical-clearance');
    assert.equal(f.calls.length, 2);
  }
});

test('collision diagnostics identify safe names and classify frame contacts, internal parts and external units', async () => {
  const pairs = [['cage-a', 'child-a'], ['child-a', 'child-b'], ['cage-a', 'ordinary-a']];
  const f = fixture({ physical: pairs, configure(scene) {
    scene.groups[0].name = 'SHIM x20';
    scene.models[0].name = 'ADAPTER 1/3';
    scene.models[2].name = 'SHIM 1/20';
    scene.models[3].name = 'SHIM 2/20';
  } });
  await assert.rejects(f.run(), error => {
    const diagnostics = error.packingValidation;
    assert.equal(diagnostics.collisionPairCount, 3);
    assert.equal(diagnostics.collisionPairsTruncated, false);
    assert.deepEqual(diagnostics.collisionPairs.map(pair => pair.kind), ['root-child', 'internal', 'external']);
    assert.deepEqual(diagnostics.collisionPairs[0].models, [
      { id: 'cage-a', type: 'cage', name: 'SHIM x20' },
      { id: 'child-a', type: 'part', name: 'SHIM 1/20' },
    ]);
    assert.match(error.message, /Involved: SHIM x20 and SHIM 1\/20/);
    return true;
  });
});

test('collision diagnostics are bounded and never copy paths, URLs or raw scene data', async () => {
  const pairs = Array.from({ length: 30 }, () => ['cage-a', 'ordinary-a']);
  const f = fixture({ physical: pairs, configure(scene) {
    scene.groups[0].name = '/private/secret/cage.form';
    scene.models[0].name = 'https://private.example/model?token=secret';
    scene.models[0].original_file = '/private/secret/model.stl';
  } });
  await assert.rejects(f.run(), error => {
    const diagnostics = error.packingValidation;
    assert.equal(diagnostics.collisionPairCount, 30);
    assert.equal(diagnostics.collisionPairs.length, 12);
    assert.equal(diagnostics.collisionPairsTruncated, true);
    assert.doesNotMatch(JSON.stringify(diagnostics) + error.message, /private|secret|https|original_file/);
    return true;
  });
});

test('exterior clearance rejects cage-to-part, child-to-part and cage-to-cage spacing failures', async () => {
  for (const pair of [['cage-a', 'ordinary-a'], ['child-a', 'ordinary-a'], ['cage-a', 'cage-b'], ['child-a', 'child-c']]) {
    const f = fixture({ exterior: [pair], configure(scene) {
      scene.models.push({ id: 'child-c', group_id: 'cage-b' });
      scene.groups.push({ id: 'cage-b', type: 'CAGE', model_ids: ['child-c'] });
    } });
    await assert.rejects(f.run(), error => error.code === 'PREFORM_PACKING_INVALID'
      && error.packingValidation.stage === 'cage-exterior-spacing');
    assert.equal(f.calls.length, 3);
  }
});

test('internal 1.5 mm clearance checks only children sharing a cage, without treating its root as another part', async () => {
  await assert.rejects(fixture({ interior: [['child-a', 'child-b']] }).run(), error => error.code === 'PREFORM_PACKING_INVALID'
    && error.packingValidation.stage === 'cage-internal-spacing');
  const f = fixture({ interior: [['cage-a', 'child-a'], ['child-a', 'child-c']], configure(scene) {
    scene.models.push({ id: 'child-c', group_id: 'cage-b' });
    scene.groups.push({ id: 'cage-b', type: 'CAGE', model_ids: ['child-c'] });
  } });
  assert.equal((await f.run()).cageCount, 2);
});

test('frame bounds must explicitly account for every requested cage and reject incomplete, contradictory or extra results', async () => {
  for (const bounds of [null, {}, { all_in_bounds: true, per_model_results: {} },
    { all_in_bounds: false, per_model_results: { 'cage-a': { in_bounds: true } } },
    { all_in_bounds: true, per_model_results: { 'cage-a': { in_bounds: false } } },
    { all_in_bounds: true, per_model_results: { 'cage-a': { in_bounds: true }, unknown: { in_bounds: true } } },
  ]) await assert.rejects(fixture({ bounds }).run(), { code: 'PREFORM_PACKING_INVALID', status: 502 });
});

test('invalid interference shapes and unknown identifiers fail closed without exposing server response contents', async () => {
  for (const physical of [null, {}, [['unknown-secret-path', 'ordinary-a']], [['cage-a']],
    [['cage-a', 'cage-a']], [['cage-a', 1]], { response: {} }, { response: { model_ids: 'not-a-list' } },
  ]) {
    await assert.rejects(fixture({ physical }).run(), error => error.code === 'PREFORM_PACKING_INVALID'
      && !error.message.includes('unknown-secret-path'));
  }
  await assert.rejects(fixture({ reject: new Error('private token and /private/model/path') }).run(), error => error.code === 'PREFORM_PACKING_INVALID'
    && !/private token|private\/model/.test(error.message));
});

test('ambiguous cage membership is rejected before requesting native validation', async () => {
  const f = fixture({ configure(scene) { scene.groups.push({ id: 'cage-b', type: 'CAGE', model_ids: ['child-a'] }); } });
  await assert.rejects(f.run(), { code: 'PREFORM_PACKING_INVALID' });
  assert.equal(f.calls.length, 0);
});
