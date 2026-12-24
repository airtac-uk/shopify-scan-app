const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const Database = require('better-sqlite3');
const { createPreformTaskStore } = require('../preformTasks');
const { createPreformTaskRunner } = require('../preformTaskRunner');

const serviceSource = fs.readFileSync(path.join(__dirname, '../preformBuildService.js'), 'utf8');
const routesSource = fs.readFileSync(path.join(__dirname, '../routes.js'), 'utf8');
const clean = (value) => JSON.parse(JSON.stringify(value));
const zero = { x: 0, y: 0, z: 0 };
const item = (sku, quantity = 1, extra = {}) => ({ id: 1, sourceType: 'catalog', sku, quantity, stageKey: 'needs_printed', ...extra });
const file = (sku, extra = {}) => ({ id: `file-${sku}`, name: `${sku}.stl`, modifiedTime: '2026-12-11T10:00:00Z', ...extra });
const saved = (model, orientation = zero) => ({ driveFileId: model.id, driveModifiedTime: model.modifiedTime, orientation });

const triangleStl = Buffer.from('solid fixture\nfacet normal 0 0 1\nouter loop\nvertex 1 0 0\nvertex 0 1 0\nvertex 0 0 0\nendloop\nendfacet\nendsolid fixture');

const profile = (label, print_setting) => ({ label, scene_settings: {
  machine_type: 'FS30-1-0', material_code: 'FLP12G01', print_setting, layer_thickness_mm: 0.11,
} });

for (const configured of ['', 'Default']) {
  test(`Default resolves by canonical code when labelled Speed Optimized (configured: ${configured || 'automatic'})`, async (t) => {
    const f = fixture(t, { env: { PREFORM_MATERIAL_SETTING_LABEL: configured }, materialSettings: [
      profile('0.110 mm (Legacy v2.2 settings)', 'LEGACY_V2'),
      profile('0.110 mm (Legacy v4.1 settings)', 'LEGACY_V4'),
      profile('0.110 mm (Speed Optimized settings)', 'DEFAULT_V5'),
      profile('0.110 mm (Balanced settings)', 'BALANCED_V6'),
    ] });
    const result = await f.prepare([item('A')]);
    assert.equal(result.manifest.preformSceneSettings.print_setting, 'DEFAULT_V5');
    assert.ok(f.calls.filter((call) => call.path === '/v1/scene/create/').every((call) => call.body.print_setting === 'DEFAULT_V5'));
  });
}

test('Default never falls back to Legacy when the current profile is unavailable', async (t) => {
  const f = fixture(t, { materialSettings: [profile('Default (Legacy)', 'LEGACY_V2')] });
  await assert.rejects(f.prepare([item('A')]), /No PreForm Default material setting/);
  assert.equal(f.calls.some((call) => call.path === '/v1/scene/create/'), false);
});

function fixture(t, { files = [file('A'), file('B')], capacity = 2, partMassKg = .012, mutatePack, failPath, failDownload, failDriveLookup = false, rejectOrientation = null, rejectExport = null, materialSettings = null, modelBuffer = triangleStl, fileBuffers = {}, formModels = [{ name: 'A', orientation: { x: -64, y: 180, z: -63 }, scale: 1.25, texture: { pattern: 'rough', strength: .2 } }], onOpenScene = () => {}, env = {} } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'preform-build-test-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const calls = [];
  const scenes = new Map();
  const forms = [];
  let sceneSequence = 0;
  let modelSequence = 0;
  const response = (data = {}, status = 200, bytes = modelBuffer) => ({
    ok: status < 400, status,
    json: async () => data,
    buffer: async () => bytes,
    text: async () => JSON.stringify(data),
    headers: new Map([['content-type', 'application/octet-stream'], ['content-length', String(bytes.length)]]),
    body: require('node:stream').Readable.from(bytes),
  });
  const fetch = async (url, options = {}) => {
    const target = new URL(url);
    const body = options.body ? JSON.parse(options.body) : {};
    const call = { path: target.pathname, method: options.method || 'GET', body, search: target.search };
    calls.push(call);
    if (target.hostname === 'www.googleapis.com') {
      if (failDriveLookup) return response({ error: { message: 'Drive unavailable' } }, 503);
      const id = target.pathname.split('/').pop();
      if (target.searchParams.get('alt') === 'media') return response({}, id === failDownload ? 500 : 200, fileBuffers[id] || modelBuffer);
      if (target.pathname.endsWith('/files')) return response({ files });
      return response(files.find((entry) => entry.id === id));
    }
    assert.equal(target.hostname, 'preform.fixture');
    assert.match(call.path, /^\/v1\//);
    if (call.path === failPath) return response({ error: { code: 'OPERATION_FAILED', message: 'Packing operation rejected' } }, 400);
    const scene = scenes.get(body.scene_id);
    switch (call.path) {
      case '/v1/':
        assert.equal(call.method, 'GET');
        return response({ version: 'fixture-3.66', api_version: '1.0.0-alpha.2' });
      case '/v1/scene/open/': {
        assert.match(body.file, /\.form$/i);
        const source = fs.readFileSync(body.file, 'utf8');
        const sourceScenes = source.startsWith('[') ? JSON.parse(source) : [formModels];
        return response({ scenes: sourceScenes.map((sourceScene) => {
          const scene_id = `scene-${++sceneSequence}`;
          const entries = Array.isArray(sourceScene) ? sourceScene : sourceScene.models;
          // Reopening a FORM allocates fresh IDs for both the cage and its members.
          const groupIds = new Map((sourceScene.groups || []).map(group => [group.id, `group-${++modelSequence}`]));
          const models = entries.map((model) => ({
            visible: true, in_bounds: true, position: { x: 0, y: 0, z: 0 },
            orientation: { x: 0, y: 0, z: 0 }, scale: 1,
            bounding_box: { min_corner: { x: 0, y: 0, z: 0 }, max_corner: { x: 20, y: 30, z: 10 } },
            ...clean(model), id: `model-${++modelSequence}`,
            ...(model.group_id ? { group_id: groupIds.get(model.group_id) || model.group_id } : {}),
          }));
          const modelIds = new Map(entries.map((model, i) => [model.id, models[i].id]));
          const groups = (sourceScene.groups || []).map(group => ({ ...group, id: groupIds.get(group.id),
            model_ids: group.model_ids.map(id => modelIds.get(id) || id) }));
          const scene = { models, groups };
          onOpenScene(scene);
          scenes.set(scene_id, scene);
          return { scene_id, new_model_ids: models.map((model) => model.id) };
        }) });
      }
      case '/v1/scene/model/send-to-scene/': {
        const destination = scenes.get(body.target_scene_id);
        const groups = scene.groups.filter(group => body.model_ids.includes(group.id));
        const moved = new Set([...body.model_ids, ...groups.flatMap(group => group.model_ids)]);
        destination.groups.push(...groups);
        destination.models.push(...scene.models.filter(model => moved.has(model.id)));
        scene.groups = scene.groups.filter(group => !moved.has(group.id));
        scene.models = scene.models.filter(model => !moved.has(model.id));
        return response({ modified_model_ids: [...moved], warnings: [] });
      }
      case '/v1/scene/model/duplicate/': {
        assert.equal(body.count, 1);
        const source = scene.models.find((model) => model.id === body.model_ids[0]);
        const copy = { ...clean(source), id: `model-${++modelSequence}` };
        scene.models.push(copy);
        return response({ results: [{ source_model_id: source.id, new_model_ids: [copy.id] }] });
      }
      case '/v1/scene/model/translate/':
        assert.equal(body.mode, 'RELATIVE');
        return response({ modified_model_ids: body.model_ids });
      case '/v1/print-setting/list/':
        return response({ printer_types: [
          { label: 'Fuse 1', materials: [] },
          { label: 'Fuse 1+', materials: [{ label: 'Nylon 12', material_settings: materialSettings || [{ label: 'Default', scene_settings: { machine_type: 'FS30-1-0', material_code: 'FLP12G01', print_setting: 'DEFAULT', layer_thickness_mm: 0.11 } }] }] },
        ] });
      case '/v1/scene/create/': {
        assert.equal(body.machine_type, 'FS30-1-0', 'the legacy Fuse 1+ 30W label matches Fuse 1+, never Fuse 1');
        const id = `scene-${++sceneSequence}`;
        scenes.set(id, { models: [], groups: [] });
        return response({ scene_id: id });
      }
      case '/v1/scene/model/import/': {
        assert.equal(call.method, 'POST');
        assert.equal(body.split_multi_model_file, false);
        assert.equal('orientation' in body, false, 'orientation is not a v1 import field');
        assert.ok(fs.existsSync(body.file));
        const id = `model-${++modelSequence}`;
        scene.models.push({ id, name: body.name, file: body.file, in_bounds: false,
          position: { x: 0, y: 0, z: 0 }, orientation: { x: 0, y: 0, z: 0 }, scale: 1,
          visible: true, group_id: null,
          bounding_box: { min_corner: { x: 0, y: 0, z: 0 }, max_corner: { x: 20, y: 30, z: 10 } } });
        return response({ new_models: [{ model_id: id }] });
      }
      case '/v1/scene/model/orient/':
        if (rejectOrientation) return response({ error: rejectOrientation }, 422);
        scene.models.find((model) => model.id === body.model_ids[0]).orientation = body.orientation;
        return response({ modified_model_ids: body.model_ids });
      case '/v1/scene/model/update/':
        for (const id of body.model_ids) {
          const entry = [...scene.models, ...scene.groups].find(model => model.id === id);
          assert.ok(entry);
          if (body.lock) entry.lock = body.lock;
          if (body.name) entry.name = body.name;
        }
        return response({ modified_model_ids: body.model_ids });
      case '/v1/scene/model/auto-pack/': {
        assert.equal(call.method, 'POST');
        assert.equal(target.searchParams.get('async'), 'false');
        assert.equal(body.model_spacing_mm, 4);
        assert.equal(body.distance_from_wall_mm, 5);
        assert.equal(body.on_pack_failure, 'PARK_OUTSIDE_BUILD_VOLUME');
        assert.equal(body.packing_mode, 'PACK_HEIGHT');
        assert.equal(body.seed, 42);
        assert.ok(body.model_ids.length > 0, 'pack all requested models in one selection');
        const selected = new Set(body.model_ids);
        const roots = [...scene.models.filter(model => !model.group_id), ...scene.groups];
        const requested = roots.filter((model) => selected.has(model.id));
        const fixed = roots.length - requested.length;
        requested.forEach((model, index) => {
          model.in_bounds = index < Math.max(0, capacity - fixed);
          if (model.type === 'CAGE') {
            const shift = model.in_bounds ? 10 + index * 40 : 200;
            for (const child of scene.models.filter(child => child.group_id === model.id)) {
              child.in_bounds = model.in_bounds;
              child.position.x += shift;
              child.bounding_box.min_corner.x += shift;
              child.bounding_box.max_corner.x += shift;
            }
            return;
          }
          model.position = { x: scene.models.indexOf(model) * 30, y: 0, z: 0 };
        });
        const result = {
          packed_model_ids: requested.filter((model) => model.in_bounds).map((model) => model.id).reverse(),
          unpacked_model_ids: requested.filter((model) => !model.in_bounds).map((model) => model.id).reverse(),
        };
        return response(mutatePack ? mutatePack(result, scene) : result);
      }
      case '/v1/scene/model/delete/':
        assert.equal(call.method, 'DELETE');
        assert.ok(body.model_ids.length > 0, 'never delete all models accidentally');
        scene.models = scene.models.filter((model) => !body.model_ids.includes(model.id));
        scene.groups = scene.groups.filter(group => !body.model_ids.includes(group.id));
        for (const model of scene.models) if (body.model_ids.includes(model.group_id)) model.group_id = null;
        return response();
      case '/v1/scene/get/':
        return response({ ...scene, id: body.scene_id, build_volume: { dimensions_mm: { x: 165, y: 165, z: 300 } }, layer_count: 100,
          material_usage: { total_sintered_powder_ml: scene.models.length ? 12 : 0,
            total_sintered_powder_kg: scene.models.length * partMassKg,
            total_powder_kg: 1, mass_packing_density: 0.07, volume_packing_density: 0.15 } });
      case '/v1/scene/model/validate/in-bounds/':
        return response({ all_in_bounds: true, per_model_results: Object.fromEntries(body.model_ids.map(id => [id, { in_bounds: true }])) });
      case '/v1/scene/model/validate/interferences/':
        return response({ model_ids: [] });
      case '/v1/scene/model/export/': {
        if (rejectExport) return response({ error: rejectExport }, 422);
        const output = path.join(body.folder_path, `${body.scene_id}${body.filename_postfix}.stl`);
        fs.writeFileSync(output, body.export_mode === 'CANONICAL_MODEL' || body.filename_postfix === '_base_preview' ? triangleStl : 'solid fixture\nendsolid fixture');
        return response({ exported_files: [output] });
      }
      case '/v1/scene/save/': {
        assert.ok(body.scene_ids.length > 0);
        const builds = body.scene_ids.map((id) => clean(scenes.get(id).models));
        if (!body.file.includes('.packing-checkpoints')) assert.ok(builds.flat().every((model) => model.in_bounds));
        forms.push(...builds);
        fs.writeFileSync(body.file, JSON.stringify(body.scene_ids.map(id => {
          const saved = scenes.get(id);
          return saved.groups.length ? saved : saved.models;
        })));
        return response();
      }
      case '/v1/scene/delete/':
        assert.equal(call.method, 'DELETE');
        scenes.delete(body.scene_id);
        return response();
      default: throw new Error(`Unexpected PreForm endpoint ${call.path}`);
    }
  };
  const context = vm.createContext({
    Buffer, URL, console: { info() {}, warn() {} }, __dirname: path.join(__dirname, '..'),
    process: { env: { GOOGLE_API_KEY: 'fixture-key', PREFORM_SERVER_URL: 'http://preform.fixture', PRINT_STL_DOWNLOAD_DIR: root, PREFORM_VERBOSE_LOGS: '0', PREFORM_LOG_FULL_RESPONSES: '0', ...env } },
    module: { exports: {} },
    require: (name) => {
      if (name === 'node-fetch') return fetch;
      if (name === './pickListService') return { normalizeSku: (value) => String(value || '').trim().toUpperCase() };
      if (name === './printQueueService') return require('../printQueueService');
      if (name === './preformProjects') return require('../preformProjects');
      if (name === './preformCaging') return require('../preformCaging');
      if (name === './preformCageTopUp') return require('../preformCageTopUp');
      if (name === './preformProgress') return require('../preformProgress');
      if (name === './preformNativeValidation') return require('../preformNativeValidation');
      if (name === './preformNativeCage') return require('../preformNativeCage');
      if (name === './preformPackingValidation') return require('../preformPackingValidation');
      if (name === './preformCagePolicy') return require('../preformCagePolicy');
      if (name === './preformPartMetrics') return require('../preformPartMetrics');
      if (name === './preformModelImporter') return require('../preformModelImporter');
      if (name === './preformCandidatePlanner') return require('../preformCandidatePlanner');
      if (name === './preformFilePreflight') return require('../preformFilePreflight');
      if (name === './preformBuildNames') return require('../preformBuildNames');
      return require(name);
    },
  });
  vm.runInContext(serviceSource, context);
  const service = context.module.exports;
  const settings = { partOrientations: Object.fromEntries(files.map((entry) => [entry.name.replace(/\.(stl|3mf|form)$/i, ''), saved(entry)])) };
  const prepare = (items, overrides = {}) => service.preparePreformBuildFromQueueItems(items, { ...settings, ...overrides });
  const preformCalls = () => calls.filter((call) => call.path.startsWith('/v1/'));
  const mediaCalls = () => calls.filter((call) => call.search.includes('alt=media'));
  return { root, calls, forms, scenes, service, settings, prepare, preformCalls, mediaCalls };
}

async function approvedMissingSettings(f, items, overrides = {}) {
  const settings = { ...f.settings, ...overrides };
  const check = await f.service.getPreformBuildPreflight({ items, settings });
  return { ...settings, filePreflight: { fingerprint: check.fingerprint, scope: {}, entries: check.entries,
    allowedMissingKeys: check.missingFiles.map(part => part.key) } };
}

test('mixed quantities overflow into three complete builds, exactly once, with 4 mm between parts and 5 mm at walls', async (t) => {
  const f = fixture(t, { env: { PREFORM_MODEL_SPACING_MM: '5', PREFORM_WALL_SPACING_MM: '4', PREFORM_AUTO_PACK: '0' } });
  const result = await f.prepare([item('A', 3), item('B', 2, { id: 2 }), item('A', 99, { id: 3, stageKey: 'printed' })]);
  assert.deepEqual(clean(result.preform.builds.map((build) => build.importedCount)), [2, 2, 1]);
  assert.equal(result.preform.importedCount, 5);
  assert.equal(result.hasBuildIssues, false);
  assert.deepEqual(clean(result.manifest.queueItemIds), [1, 2]);
  const names = f.forms.flat().map((model) => model.name).sort();
  assert.deepEqual(names, ['A 1/3', 'A 2/3', 'A 3/3', 'B 1/2', 'B 2/2']);
  assert.deepEqual(f.forms[0].map((model) => model.name), ['A 1/3', 'A 2/3']);
  assert.equal(result.preform.sceneCount, 3);
  assert.deepEqual(clean(result.preform.builds.map((build) => build.sceneIndex)), [1, 2, 3]);
  assert.equal(result.manifest.preformFormFilePath, result.preform.formFilePath);
  assert.equal(result.manifest.preformSceneCount, 3);
  assert.ok(fs.existsSync(result.preform.formFilePath));
  const exports = f.calls.filter((call) => call.path === '/v1/scene/save/');
  assert.equal(exports.length, 1, 'one export request for all builds');
  assert.deepEqual(exports[0].body.scene_ids, clean(result.preform.builds.map((build) => build.sceneId)));
  const { preformBuildName } = require('../preformBuildNames');
  assert.equal(exports[0].body.project_name, preformBuildName({ id: result.manifest.buildId, total: 3 }));
  assert.deepEqual(clean(result.preform.builds.map(build => build.displayName)), clean(result.preform.builds.map((build, index) =>
    preformBuildName({ id: build.buildId, index: index + 1, total: 3 }))));
  assert.deepEqual(fs.readdirSync(result.manifest.buildDir).filter((name) => name.endsWith('.form')), [`${result.manifest.buildId}.form`]);
  assert.deepEqual(JSON.parse(fs.readFileSync(result.preform.formFilePath, 'utf8')).map((models) => models.length), [2, 2, 1]);
  for (const build of result.preform.builds) {
    assert.equal(build.materialVolumeMl, 12);
    assert.equal(build.buildDensity, 0.15);
    assert.equal(build.massPackingDensity, 0.07);
  }
  assert.deepEqual(clean(result.preform.builds.map((build) => build.parts.map((part) => [part.sku, part.quantity]))), [[['A', 2]], [['A', 1], ['B', 1]], [['B', 1]]]);
  assert.equal(f.scenes.size, 0);
});

test('local preparation reports measured file and model counts with indeterminate packing', async t => {
  const f = fixture(t);
  const progress = [];
  const result = await f.service.preparePreformBuildFromQueueItems([item('A', 2)], f.settings,
    { onProgress: value => progress.push(value) });
  assert.ok(result.preform.formFilePath);
  assert.ok(progress.some(value => value.stage === 'checking_files' && value.completed === 1 && value.total === 1));
  assert.ok(progress.some(value => value.stage === 'downloading' && value.completed === 1 && value.total === 1));
  assert.ok(progress.some(value => value.stage === 'importing' && value.completed === 2 && value.total === 2));
  assert.ok(progress.some(value => value.stage === 'packing' && value.total == null));
  assert.equal(progress.at(-1).stage, 'saving');
  assert.ok(progress.every(value => value.percent == null && value.file == null));
});

test('one-copy native measurements stay out of saved builds and source-pose templates avoid repeated orientation', async t => {
  const f = fixture(t, { capacity: 3 });
  const orientation = { x: .3, y: -.2, z: .1 };
  const result = await f.prepare([item('A', 3)], { partOrientations: { A: saved(file('A'), orientation) } });
  const packs = f.calls.filter(call => call.path === '/v1/scene/model/auto-pack/');
  const imports = f.calls.filter(call => call.path === '/v1/scene/model/import/');
  assert.equal(imports.length, 2, 'one measurement copy and one fresh build template');
  assert.equal(f.calls.filter(call => call.path === '/v1/scene/model/orient/').length, 2);
  assert.equal(f.calls.filter(call => call.path === '/v1/scene/model/duplicate/').length, 2);
  assert.equal(packs.length, 1);
  assert.notEqual(imports[0].body.scene_id, packs[0].body.scene_id,
    'the measurement scene never becomes a packing candidate');
  const measurementDeleted = f.calls.findIndex(call => call.path === '/v1/scene/delete/'
    && call.body.scene_id === imports[0].body.scene_id);
  assert.ok(measurementDeleted >= 0 && measurementDeleted < f.calls.indexOf(packs[0]));
  assert.deepEqual(f.forms.flat().map(model => model.name), ['A 1/3', 'A 2/3', 'A 3/3']);
  assert.ok(f.forms[0].every(model => JSON.stringify(model.orientation) === JSON.stringify(f.forms[0][0].orientation)));
  assert.ok(result.preform.builds[0].jobs.every(job => job.planningEstimate.confidence === 'native'
    && job.planningEstimate.massKg === .012));
  assert.equal(f.scenes.size, 0);
});

test('native metrics are reused for the same Drive version and saved pose across preparations', async t => {
  const f = fixture(t, { capacity: 3 });
  const first = await f.prepare([item('A', 3)]);
  const offset = f.calls.length;
  const second = await f.prepare([item('A', 3)]);
  const next = f.calls.slice(offset);
  assert.equal(next.filter(call => call.path === '/v1/scene/create/').length, 1,
    'a matching persisted native metric removes the preflight measurement scene');
  assert.equal(next.filter(call => call.path === '/v1/scene/model/import/').length, 1);
  assert.equal(next.filter(call => call.path === '/v1/scene/model/orient/').length, 1);
  assert.equal(next.filter(call => call.path === '/v1/scene/model/duplicate/').length, 2);
  assert.notEqual(first.manifest.buildId, second.manifest.buildId);
  assert.equal(second.preform.importedCount, 3);
  assert.equal(f.scenes.size, 0);
});

test('unknown native mass is bounded conservatively without losing pending quantities', async t => {
  const f = fixture(t, { capacity: 50, partMassKg: 0 });
  const result = await f.prepare([item('A', 20)]);
  const packs = f.calls.filter(call => call.path === '/v1/scene/model/auto-pack/');
  assert.ok(packs.length > 1);
  assert.ok(packs.every(call => call.body.model_ids.length <= 8),
    'unknown geometry cannot become an unbounded candidate');
  assert.equal(result.preform.importedCount, 20);
  const names = JSON.parse(fs.readFileSync(result.preform.formFilePath, 'utf8')).flat().map(model => model.name);
  assert.equal(names.length, 20);
  assert.equal(new Set(names).size, 20);
  assert.equal(f.scenes.size, 0);
});

test('a shared child SKU retains exact parent-card contributions through merging, duplication and overflow', async t => {
  const f = fixture(t, { files: [file('A'), file('B'), file('SMALL')], capacity: 3 });
  const items = [item('A', 1, { childItems: [{ sku: 'SMALL', quantity: 2 }] }),
    item('B', 1, { id: 2, childItems: [{ sku: 'SMALL', quantity: 3 }] })];
  const result = await f.prepare(items);
  const jobs = result.manifest.preformBuilds.flatMap(build => build.jobs);
  assert.equal(jobs.length, 7);
  assert.equal(new Set(jobs.map(job => job.instanceName)).size, 7);
  const children = jobs.filter(job => job.sku === 'SMALL');
  assert.deepEqual(clean(children.map(job => job.queueItemIds)), [[1], [1], [2], [2], [2]]);
  assert.deepEqual(clean(children.map(job => job.planning.familyKey)), ['A', 'A', 'B', 'B', 'B']);
  assert.deepEqual(clean(children.map(job => job.planning.bundleKey)), ['1:0', '1:0', '2:0', '2:0', '2:0']);
  const released = clean(result.manifest);
  released.sourceQueueItems = items;
  released.preformBuilds[0].releasedAt = '2026-12-14T10:00:00Z';
  assert.deepEqual(require('../preformProjects').getReleasedQueueItemIds(released), [1],
    'the first parent can finish once its own components are released; the other parent remains pending');
  assert.equal(f.scenes.size, 0);
});

test('coincident models are rejected and retained only as a warning-marked review file', async t => {
  const f = fixture(t, { mutatePack: (result, scene) => {
    scene.models.forEach(model => { model.position = { x: 10, y: 10, z: 10 }; });
    return result;
  } });
  await assert.rejects(f.prepare([item('A', 2)]), error => {
    assert.equal(error.code, 'PREFORM_PACKING_INVALID');
    assert.match(error.message, /overlapping copies/);
    assert.deepEqual(clean(error.packingValidation.skus), ['A']);
    assert.match(error.buildDiagnostics.filename, /^WARNING-REVIEW-ONLY-.*\.form$/);
    assert.ok(error.buildDiagnostics.formFilePath.includes(`${path.sep}failed-review${path.sep}`));
    assert.ok(fs.statSync(error.buildDiagnostics.formFilePath).size > 0);
    return true;
  });
  assert.equal(f.forms.length, 1, 'Only the separate diagnostic FORM is saved');
  assert.ok(f.calls.filter(call => call.path === '/v1/scene/save/').every(call => path.basename(call.body.file).startsWith('WARNING-REVIEW-ONLY-')));
  assert.equal(f.scenes.size, 0, 'Temporary scenes are removed after failure');
});

test('packing validation allows shared bounds when actual model poses differ', async t => {
  const native = file('A', { name: 'A.form' });
  const f = fixture(t, { files: [native] });
  const result = await f.prepare([item('A', 2)], { partOrientations: {} });
  const models = f.forms[0];
  assert.deepEqual(models[0].bounding_box, models[1].bounding_box);
  assert.notDeepEqual(models[0].position, models[1].position);
  assert.equal(result.manifest.preformBuilds[0].packingValidation.valid, true);
  assert.equal(result.manifest.preformBuilds[0].packingValidation.modelCount, 2);
});

test('missing or invalid packed transforms cannot be presented as verified', async t => {
  for (const position of [undefined, { x: null, y: 0, z: 0 }]) {
    const f = fixture(t, { mutatePack: (result, scene) => {
      scene.models[0].position = position; return result;
    } });
    await assert.rejects(f.prepare([item('A')]), { code: 'PREFORM_PACKING_INVALID' });
    assert.equal(f.forms.length, 1);
    assert.ok(f.calls.filter(call => call.path === '/v1/scene/save/').every(call => path.basename(call.body.file).startsWith('WARNING-REVIEW-ONLY-')));
  }
});

test('a failed diagnostic export preserves the original packing error and still cleans up', async t => {
  const f = fixture(t, { failPath: '/v1/scene/save/', mutatePack: (result, scene) => {
    scene.models.forEach(model => { model.position = { x: 10, y: 10, z: 10 }; });
    return result;
  } });
  await assert.rejects(f.prepare([item('A', 2)]), error => {
    assert.equal(error.code, 'PREFORM_PACKING_INVALID');
    assert.match(error.message, /overlapping copies/);
    assert.equal(error.buildDiagnostics, undefined);
    return true;
  });
  assert.equal(f.forms.length, 0);
  assert.equal(f.scenes.size, 0);
});

test('a later rejected scene preserves every current scene in one diagnostic project', async t => {
  let packs = 0;
  const f = fixture(t, { mutatePack: (result, scene) => {
    if (++packs === 2) scene.models.forEach(model => { model.position = { x: 10, y: 10, z: 10 }; });
    return result;
  } });
  await assert.rejects(f.prepare([item('A', 5)]), error => {
    const scenes = JSON.parse(fs.readFileSync(error.buildDiagnostics.formFilePath));
    assert.deepEqual(scenes.map(models => models.length), [2, 2]);
    assert.equal(error.code, 'PREFORM_PACKING_INVALID');
    return true;
  });
  assert.equal(f.scenes.size, 0);
});

test('a shared FORM output directory preserves successful checkpoints through repacks and failures', async t => {
  const output = fs.mkdtempSync(path.join(os.tmpdir(), 'preform-output-'));
  t.after(() => fs.rmSync(output, { recursive: true, force: true }));
  let collide = false;
  const f = fixture(t, { env: { PREFORM_OUTPUT_DIR: output }, mutatePack: (result, scene) => {
    if (collide) scene.models.forEach(model => { model.position = { x: 0, y: 0, z: 0 }; });
    return result;
  } });
  const initial = await f.prepare([item('A', 2)]);
  const firstPath = initial.manifest.preformFormFilePath;
  const firstBytes = fs.readFileSync(firstPath);
  const repacked = await f.service.updateSavedPreformProject({
    project: { id: initial.manifest.buildId, revision: 1, manifest: initial.manifest }, operation: 'repack', settings: f.settings,
  });
  const nextPath = repacked.manifest.preformFormFilePath;
  assert.notEqual(nextPath, firstPath);
  assert.ok(path.resolve(nextPath).startsWith(`${path.resolve(output)}${path.sep}`));
  assert.deepEqual(fs.readFileSync(firstPath), firstBytes);
  const nextBytes = fs.readFileSync(nextPath);
  collide = true;
  await assert.rejects(f.service.updateSavedPreformProject({
    project: { id: initial.manifest.buildId, revision: 2, manifest: repacked.manifest }, operation: 'repack', settings: f.settings,
  }), error => {
    assert.equal(error.code, 'PREFORM_PACKING_INVALID');
    const captured = JSON.parse(fs.readFileSync(error.buildDiagnostics.formFilePath));
    assert.ok(captured.some(models => models.length === 2
      && JSON.stringify(models[0].position) === JSON.stringify(models[1].position)),
    'The diagnostic must include the rejected layout, even when original source scenes are still loaded');
    return true;
  });
  assert.deepEqual(fs.readFileSync(firstPath), firstBytes);
  assert.deepEqual(fs.readFileSync(nextPath), nextBytes);
  const diagnosticSaves = f.calls.filter(call => call.path === '/v1/scene/save/' && path.basename(call.body.file).startsWith('WARNING-REVIEW-ONLY-'));
  assert.equal(diagnosticSaves.length, 1);
  const diagnosticSave = diagnosticSaves[0];
  assert.ok(diagnosticSave.body.file.includes(`${path.sep}failed-review${path.sep}`));
  assert.equal(path.resolve(diagnosticSave.body.file).startsWith(`${path.resolve(output)}${path.sep}`), false);
});

test('explicit recovery during Repack All includes newly available oriented parts', async t => {
  const files = [file('A')];
  const f = fixture(t, { files });
  const items = [item('A'), item('B', 1, { id: 2 })];
  const initial = await f.prepare(items, await approvedMissingSettings(f, items));
  initial.manifest.sourceQueueItems = items;
  files.push(file('B'));
  const recovered = await f.service.updateSavedPreformProject({
    project: { id: initial.manifest.buildId, revision: 1, manifest: initial.manifest }, operation: 'repack',
    settings: { recoverMissingParts: true, partOrientations: { ...f.settings.partOrientations, B: saved(files[1]) } },
  });
  assert.equal(recovered.manifest.missingFiles.length, 0);
  assert.deepEqual(clean(recovered.manifest.parts.map(part => [part.sku, part.quantity])), [['A', 1], ['B', 1]]);
  assert.equal(recovered.manifest.preformBuilds[0].packingValidation.valid, true);
});

test('an unrecorded cage cannot become a valid top-up checkpoint or replace its original saved FORM', async t => {
  const f = fixture(t, { onOpenScene: scene => {
    scene.groups = [{ id: 'existing-cage', type: 'CAGE', name: 'Existing cage', model_ids: [scene.models[0].id] }];
    scene.models[0].group_id = 'existing-cage';
  } });
  const initial = await f.prepare([item('A')]);
  const before = fs.readFileSync(initial.manifest.preformFormFilePath);
  const start = f.calls.length;
  await assert.rejects(f.service.updateSavedPreformProject({
    project: { id: initial.manifest.buildId, revision: 1, manifest: initial.manifest },
    operation: 'overstock', sceneKey: initial.manifest.preformBuilds[0].buildId,
    parts: [{ sku: 'B', quantity: 1 }], settings: f.settings,
  }), { code: 'PREFORM_CAGE_INVALID', status: 502 });
  assert.equal(f.calls.slice(start).some(call => call.path === '/v1/scene/model/import/'), false,
    'unrecorded cage settings are rejected before any new model is imported');
  assert.deepEqual(fs.readFileSync(initial.manifest.preformFormFilePath), before);
  const checkpoints = f.calls.slice(start).filter(call => call.path === '/v1/scene/save/');
  assert.equal(checkpoints.length, 0);
});

test('a single build is exported as one project with one scene', async (t) => {
  const f = fixture(t);
  const result = await f.prepare([item('A')]);
  assert.equal(result.preform.sceneCount, 1);
  assert.equal(result.manifest.preformSceneCount, 1);
  const exports = f.calls.filter((call) => call.path === '/v1/scene/save/');
  assert.equal(exports.length, 1);
  assert.equal(exports[0].body.scene_ids.length, 1);
  assert.deepEqual(JSON.parse(fs.readFileSync(result.preform.formFilePath, 'utf8')).map((models) => models.length), [1]);
  assert.equal(f.scenes.size, 0);
});

test('legacy whole-build caging configuration cannot cage ordinary parts during prepare or repack', async t => {
  const f = fixture(t, { env: { PREFORM_PACK_AND_CAGE: '1' } });
  const initial = await f.prepare([item('A', 2), item('B', 1, { id: 2 })]);
  const repacked = await f.service.updateSavedPreformProject({
    project: { id: initial.manifest.buildId, revision: 1, manifest: initial.manifest },
    operation: 'repack', settings: f.settings,
  });
  assert.equal(f.calls.some(call => call.path === '/v1/scene/model/cage/'), false,
    'Only selected CAGE-flagged parts can ever be sent to the cage endpoint');
  assert.equal(initial.manifest.preformBuilds.reduce((sum, build) => sum + build.importedCount, 0), 3);
  assert.equal(repacked.manifest.preformBuilds.reduce((sum, build) => sum + build.importedCount, 0), 3);
  assert(initial.manifest.preformBuilds.every(build => build.cageCount === 0));
  assert(repacked.manifest.preformBuilds.every(build => build.cageCount === 0));
  assert.equal(f.scenes.size, 0);
});

test('soft family windows keep every selected SKU in one native packing pass', async (t) => {
  const f = fixture(t, { files: [file('COMPACT-MP5'), file('OTHER-PART'), file('COMPACT-FT')], capacity: 4 });
  const result = await f.prepare([item('COMPACT-MP5', 2), item('OTHER-PART', 2, { id: 2 }), item('COMPACT-FT', 2, { id: 3 })]);
  assert.deepEqual(clean(result.preform.builds.map((build) => build.parts.map((part) => [part.sku, part.quantity]))), [
    [['COMPACT-MP5', 2], ['OTHER-PART', 2]], [['COMPACT-FT', 2]],
  ]);
  assert.equal(result.preform.packing.grouping, 'soft-four-build-family-windows');
  assert.equal(result.preform.packing.batchSize, 4);
  assert.equal(result.preform.packing.savedTiltLocked, true);
  assert.equal(result.preform.packing.zRotationUnlocked, true);
  const packs = f.calls.filter((call) => call.path === '/v1/scene/model/auto-pack/');
  assert.deepEqual(packs.map((call) => call.body.model_ids.length), [6, 2]);
  assert.equal(f.scenes.size, 0);
});

test('spare capacity is filled instead of deferring whole model batches', async (t) => {
  const f = fixture(t, { capacity: 3 });
  const result = await f.prepare([item('A', 2), item('B', 3, { id: 2 })]);
  assert.deepEqual(clean(result.preform.builds.map((build) => build.parts.map((part) => [part.sku, part.quantity]))), [
    [['A', 2], ['B', 1]], [['B', 2]],
  ]);
  assert.equal(result.preform.importedCount, 5);
  assert.equal(f.scenes.size, 0);
});

test('parts with different saved poses are packed together while their X/Y tilt stays locked', async (t) => {
  const f = fixture(t, { capacity: 4 });
  const result = await f.prepare([item('A', 2), item('B', 1, { id: 2 })], { partOrientations: {
    A: saved(file('A'), { x: .3, y: -.2, z: 0 }),
    B: saved(file('B'), { x: -.6, y: .1, z: .5 }),
  } });
  const packs = f.calls.filter((call) => call.path === '/v1/scene/model/auto-pack/');
  assert.equal(packs.length, 1);
  assert.equal(packs[0].body.model_ids.length, 3);
  assert.equal(result.preform.importedCount, 3);
  assert.notDeepEqual(f.forms[0][0].orientation, f.forms[0][2].orientation);
  assert.ok(f.forms[0].every((model) => model.lock === 'LOCKED_XY_ROTATION_FREE_TRANSLATION'));
});

test('an error packing a later scene cleans up earlier scenes without exporting an incomplete project', async (t) => {
  let attempt = 0;
  const f = fixture(t, { mutatePack: (result) => ++attempt === 1 ? result : { packed_model_ids: [], unpacked_model_ids: [...result.packed_model_ids, ...result.unpacked_model_ids] } });
  await assert.rejects(f.prepare([item('A', 5)]), { code: 'PREFORM_UNPLACEABLE_MODELS' });
  assert.equal(f.calls.filter((call) => call.path === '/v1/scene/create/').length, 3,
    'one isolated measurement scene and two native build attempts');
  assert.equal(f.forms.length, 0);
  assert.equal(f.scenes.size, 0);
});

test('failed combined export leaves queue cards in place and cleans up every generated scene', async (t) => {
  const f = fixture(t, { failPath: '/v1/scene/save/' });
  const result = await route(f, [item('A', 5)])();
  assert.equal(result.status, 400);
  assert.match(result.data.error, /Packing operation rejected/);
  assert.deepEqual(result.moved, []);
  assert.equal(f.calls.filter((call) => call.path === '/v1/scene/create/').length, 4,
    'one isolated measurement scene and three generated builds');
  assert.equal(f.calls.filter((call) => call.path === '/v1/scene/save/').length, 1);
  assert.equal(f.forms.length, 0);
  assert.equal(f.scenes.size, 0);
});

for (const [name, record] of [
  ['missing', null],
  ['different model file', { driveFileId: 'replaced-file', driveModifiedTime: file('B').modifiedTime, orientation: zero }],
  ['changed file', { ...saved(file('B')), driveModifiedTime: 'old' }],
  ['unbound legacy pose', { orientation: zero }],
  ['invalid pose', { ...saved(file('B')), orientation: { x: null, y: 0, z: 0 } }],
]) {
  test(`a ${name} orientation blocks the entire build before model downloads or PreForm calls`, async (t) => {
    const f = fixture(t);
    const settings = { partOrientations: { ...f.settings.partOrientations, B: record } };
    await assert.rejects(f.prepare([item('A'), item('B')], settings), (err) => {
      assert.equal(err.code, 'PRINT_ORIENTATION_REQUIRED');
      assert.equal(err.orientationRequired[0].sku, 'B');
      return true;
    });
    assert.equal(f.preformCalls().length, 0);
    assert.equal(f.mediaCalls().length, 0);
  });
}

test('parent and sub SKU orientations are both required', async (t) => {
  const f = fixture(t);
  await assert.rejects(f.prepare([item('A', 2, { childItems: [{ sku: 'B', quantity: 4 }] })], { partOrientations: { A: saved(file('A')) } }), { code: 'PRINT_ORIENTATION_REQUIRED' });
  assert.equal(f.preformCalls().length, 0);
});

test('the saved viewer rotation is sent as an XYZ matrix with X/Y tilt locked and Z rotation free', async (t) => {
  const f = fixture(t);
  const pose = { x: 0.37, y: -0.51, z: 0.84 };
  await f.prepare([item('A')], { partOrientations: { A: saved(file('A'), pose) } });
  const matrix = f.forms[0][0].orientation.linear;
  const [cx, cy, cz] = [Math.cos(pose.x), Math.cos(pose.y), Math.cos(pose.z)];
  const [sx, sy, sz] = [Math.sin(pose.x), Math.sin(pose.y), Math.sin(pose.z)];
  const expected = [
    [cy * cz, -cy * sz, sy],
    [sx * sy * cz + cx * sz, -sx * sy * sz + cx * cz, -sx * cy],
    [-cx * sy * cz + sx * sz, cx * sy * sz + sx * cz, cx * cy],
  ];
  matrix.forEach((row, i) => row.forEach((value, j) => assert.ok(Math.abs(value - expected[i][j]) < 1e-12)));
  assert.equal(f.forms[0][0].lock, 'LOCKED_XY_ROTATION_FREE_TRANSLATION');
});

test('custom Drive files have a usable orientation-library key and cannot bypass the saved pose requirement', async (t) => {
  const customFile = file('Custom', { id: 'AbC_123-lowerCase' });
  const f = fixture(t, { files: [customFile] });
  const custom = { id: 10, sourceType: 'custom', title: 'Special part', quantity: 2, stageKey: 'needs_printed', customFileUrl: `https://drive.google.com/file/d/${customFile.id}/view` };
  const [key] = f.service.getPrintQueueOrientationKeys([custom]);
  await assert.rejects(f.prepare([custom]), (err) => err.code === 'PRINT_ORIENTATION_REQUIRED' && err.orientationRequired[0].sku === key);
  assert.equal(f.preformCalls().length, 0);
  const lookedUpFile = await f.service.getDriveModelFileForSku(key);
  assert.equal(lookedUpFile.id, customFile.id);
  const result = await f.prepare([custom], { partOrientations: { [key]: saved(customFile) } });
  assert.equal(result.preform.importedCount, 2);
  assert.deepEqual(clean(result.manifest.queueItemIds), [10]);
});

test('FORM files replace matching mesh copies and native duplication preserves edits, scale and exact quantities through overflow', async (t) => {
  const native = file('A', { id: 'native-A', name: 'A.form' });
  const f = fixture(t, { files: [file('A'), native] });
  const result = await f.prepare([item('A', 3)], { stlExtensions: 'stl,3mf', partOrientations: {} });
  assert.equal(result.manifest.parts[0].driveFileId, native.id);
  assert.deepEqual(clean(result.preform.builds.map((build) => build.importedCount)), [2, 1]);
  assert.deepEqual(f.forms.flat().map((model) => model.name), ['A 1/3', 'A 2/3', 'A 3/3']);
  assert.ok(f.forms.flat().every((model) => model.scale === 1.25 && model.texture.pattern === 'rough' && model.texture.strength === .2));
  assert.ok(f.forms.flat().every((model) => model.lock === 'LOCKED_XY_ROTATION_FREE_TRANSLATION'));
  assert.ok(f.forms.flat().every((model) => JSON.stringify(model.orientation) === JSON.stringify({ x: -64, y: 180, z: -63 })));
  assert.equal(f.calls.filter((call) => call.path === '/v1/scene/model/orient/').length, 0, 'native poses are never overwritten by the orientation library');
  assert.ok(result.preform.builds.flatMap((build) => build.jobs).every((job) => job.nativeForm && job.localPath.endsWith('.form')));
  assert.equal(f.calls.filter((call) => call.path === '/v1/scene/model/import/').length, 0, 'no printing path flattens FORM edits to STL');
  assert.equal(f.calls.filter((call) => call.path === '/v1/scene/open/').length, 3,
    'open once for measurement and once per build, rather than once per copy');
  assert.equal(f.calls.filter((call) => call.path === '/v1/scene/model/duplicate/').length, 2);
  assert.equal(f.scenes.size, 0);
});

test('an exact mesh filename wins over a loosely matching FORM filename', async (t) => {
  const f = fixture(t, { files: [file('A'), file('A-OTHER', { name: 'A-OTHER.form' })] });
  const result = await f.prepare([item('A')]);
  assert.equal(result.manifest.parts[0].driveFileName, 'A.stl');
});

test('CAD-based FORM preview failures do not block native multi-scene builds or lose any parts', async (t) => {
  const f = fixture(t, {
    files: [file('A', { name: 'A.form' })],
    rejectExport: { code: 'MODEL_NOT_EXPORTABLE', message: 'Models cannot be exported: native-A (imported from a CAD format)' },
  });
  const result = await f.prepare([item('A', 3)], { partOrientations: {} });
  assert.equal(result.hasBuildIssues, false);
  assert.equal(result.preform.importedCount, 3);
  assert.deepEqual(clean(result.preform.builds.map((build) => build.importedCount)), [2, 1]);
  for (const build of result.preform.builds) {
    assert.deepEqual(clean(build.previews), {});
    assert.equal(build.previewWarnings[0].code, 'MODEL_NOT_EXPORTABLE');
    assert.match(build.previewWarnings[0].message, /Download the FORM file/);
    assert.match(build.previewWarnings[0].details, /CAD format/);
  }
  assert.equal(JSON.parse(fs.readFileSync(result.preform.formFilePath, 'utf8')).flat().length, 3);
  assert.equal(f.calls.filter((call) => call.path === '/v1/scene/model/import/').length, 0);
  assert.equal(f.scenes.size, 0);
});

test('other optional preview errors also leave valid native builds downloadable', async (t) => {
  const f = fixture(t, { failPath: '/v1/scene/model/export/' });
  const result = await f.prepare([item('A')]);
  assert.equal(result.preform.importedCount, 1);
  assert.ok(fs.existsSync(result.preform.formFilePath));
  assert.equal(result.preform.builds[0].previewWarnings[0].code, 'OPERATION_FAILED');
});

test('a FORM with equivalent spacing and separators still replaces the matching STL', async (t) => {
  const native = file('T2-GRIP', { id: 'native-grip', name: 'T2 GRIP .form' });
  const f = fixture(t, { files: [file('T2-GRIP'), native] });
  const result = await f.prepare([item('T2-GRIP')], { partOrientations: { 'T2-GRIP': saved(native) } });
  assert.equal(result.manifest.parts[0].driveFileId, native.id);
  const query = new URLSearchParams(f.calls.find((call) => call.path === '/drive/v3/files').search).get('q');
  assert.match(query, /name contains 'T2 GRIP'/);
  assert.match(query, /name contains 'T2-GRIP'/);
  assert.equal(f.forms.flat().length, 1);
});

test('FORM files use their embedded pose despite stale, missing or conflicting library orientations', async (t) => {
  const native = file('A', { id: 'native-A', name: 'A.form' });
  const f = fixture(t, { files: [file('A'), native] });
  for (const partOrientations of [{}, { A: saved(file('A')) }, { A: saved(native, { x: 1, y: 2, z: 3 }) }]) {
    const result = await f.prepare([item('A')], { partOrientations });
    assert.equal(result.manifest.parts[0].orientation, null);
    assert.equal(result.manifest.parts[0].orientationSource, 'form');
    assert.equal(result.preform.importedCount, 1);
  }
  assert.equal(f.calls.filter((call) => call.path === '/v1/scene/model/orient/').length, 0);
});

test('custom FORM files need no library pose while unorientated STL siblings still block preparation', async (t) => {
  const native = file('CUSTOM', { id: 'native-custom', name: 'CUSTOM.form' });
  const f = fixture(t, { files: [native, file('B')] });
  const custom = item('', 2, { id: 10, sourceType: 'custom', title: 'Custom native part', customFileUrl: `https://drive.google.com/file/d/${native.id}/view` });
  const ready = await f.prepare([custom], { partOrientations: {} });
  assert.equal(ready.preform.importedCount, 2);
  await assert.rejects(f.prepare([custom, item('B')], { partOrientations: {} }), (err) => {
    assert.equal(err.code, 'PRINT_ORIENTATION_REQUIRED');
    assert.deepEqual(clean(err.orientationRequired.map((entry) => entry.sku)), ['B']);
    return true;
  });
});

test('uploaded custom STLs preserve their job name, quantity and special instructions through orientation and packing', async (t) => {
  const uploaded = file('upload', { id: 'Uploaded_File_Case', name: 'brace.stl', appProperties: { printQueueUpload: 'true' } });
  const f = fixture(t, { files: [uploaded] });
  const custom = item('', 3, { id: 90, sourceType: 'custom', title: 'Brace prototype', customFileName: 'brace.stl',
    customFileUrl: `https://drive.google.com/file/d/${uploaded.id}/view`, notes: 'Black; keep matching sets together' });
  await assert.rejects(f.prepare([custom], { partOrientations: {} }), { code: 'PRINT_ORIENTATION_REQUIRED' });
  const key = `DRIVEFILE:${Buffer.from(uploaded.id).toString('hex').toUpperCase()}`;
  const result = await f.prepare([custom], { partOrientations: { [key]: saved(uploaded) } });
  assert.equal(result.preform.importedCount, 3);
  assert.ok(result.preform.builds.flatMap((build) => build.jobs).every((job) => job.title === custom.title && job.notes === custom.notes && job.driveFileId === uploaded.id));
  assert.ok(result.preform.builds.flatMap((build) => build.parts).every((part) => part.notes === custom.notes));
});

test('custom uploads matching catalogue names use only their exact file, requested quantity and file orientation despite stale SKU or BOM metadata', async t => {
  const uploaded = file('A', { id: 'Uploaded_A_Exact', name: 'A.stl', appProperties: { printQueueUpload: 'true' } });
  const f = fixture(t, { files: [file('A'), file('B'), uploaded] });
  const custom = item('A', 3, { id: 90, sourceType: 'custom', isRework: true, rootSku: 'A', parentSku: 'A', title: 'A', customFileName: 'A.stl',
    customFileUrl: `https://drive.google.com/file/d/${uploaded.id}/view`, notes: '4PCS; prototype', rsq: 60,
    childItems: [{ sku: 'B', quantity: 240, notes: '4PCS', quantityMultiplier: 4 }] });
  const key = `DRIVEFILE:${Buffer.from(uploaded.id).toString('hex').toUpperCase()}`;
  assert.deepEqual(clean(f.service.getPrintQueueOrientationKeys([custom])), [key]);
  await assert.rejects(f.prepare([custom]), error => error.code === 'PRINT_ORIENTATION_REQUIRED'
    && error.orientationRequired.length === 1 && error.orientationRequired[0].sku === key);
  assert.equal(f.mediaCalls().length, 0); assert.equal(f.preformCalls().length, 0);
  const settings = { partOrientations: { [key]: saved(uploaded) } };
  const check = await f.service.getPreformBuildPreflight({ items: [custom], settings });
  assert.equal(check.entries.length, 1); assert.equal(check.entries[0].sourceType, 'custom');
  assert.equal(check.entries[0].sku, ''); assert.equal(check.entries[0].quantity, 3);
  assert.equal(check.entries[0].driveFile.id, uploaded.id);
  assert.equal(f.calls.filter(call => call.path === '/drive/v3/files').length, 0, 'custom uploads never search by catalogue basename');
  const result = await f.prepare([custom], settings);
  assert.equal(result.manifest.modelInstanceCount, 3);
  assert.ok(result.manifest.preformBuilds.flatMap(build => build.jobs).every(job => job.sourceType === 'custom'
    && job.sku === '' && job.driveFileId === uploaded.id && job.customFileUrl === custom.customFileUrl));
  assert.ok(result.manifest.preformBuilds.flatMap(build => build.parts).every(part => part.customFileUrl === custom.customFileUrl));
  assert.equal(custom.childItems[0].quantity, 240, 'raw source snapshot remains unchanged for reservation validation');
});

test('same-named custom and catalogue requests never merge geometry, BOM quantities or orientation identity', async t => {
  const uploaded = file('A', { id: 'Uploaded_A_Exact', name: 'A.stl', modifiedTime: '2030-01-01', appProperties: { printQueueUpload: 'true' } });
  const customBytes = Buffer.from(triangleStl.toString().replace('vertex 1 0 0', 'vertex 2 0 0'));
  const f = fixture(t, { files: [uploaded, file('A'), file('B')], capacity: 2, fileBuffers: { [uploaded.id]: customBytes } });
  const custom = item('A', 3, { id: 90, sourceType: 'custom', title: 'A', customFileName: 'A.stl',
    customFileUrl: `https://drive.google.com/file/d/${uploaded.id}/view`, childItems: [{ sku: 'B', quantity: 100 }] });
  const key = `DRIVEFILE:${Buffer.from(uploaded.id).toString('hex').toUpperCase()}`;
  const result = await f.prepare([item('A', 2, { childItems: [{ sku: 'B', quantity: 4 }] }), custom],
    { partOrientations: { A: saved(file('A')), B: saved(file('B')), [key]: saved(uploaded) } });
  const jobs = result.manifest.preformBuilds.flatMap(build => build.jobs);
  assert.equal(jobs.length, 9);
  assert.equal(jobs.filter(job => job.sourceType === 'custom' && job.driveFileId === uploaded.id).length, 3);
  assert.equal(jobs.filter(job => job.sourceType === 'catalog' && job.sku === 'A' && job.driveFileId === 'file-A').length, 2);
  assert.equal(jobs.filter(job => job.sourceType === 'catalog' && job.sku === 'B').length, 4);
  const customFile = result.manifest.parts.find(part => part.sourceType === 'custom');
  const catalogueFile = result.manifest.parts.find(part => part.sourceType === 'catalog' && part.sku === 'A');
  assert.notEqual(customFile.localPath, catalogueFile.localPath, 'same basenames must never overwrite another Drive file during download');
  assert.deepEqual(fs.readFileSync(customFile.localPath), customBytes);
  assert.deepEqual(fs.readFileSync(catalogueFile.localPath), triangleStl);
});

test('custom recovery and flat preflight keep separate uploaded IDs when their SKU and filenames are identical', async t => {
  const first = file('A', { id: 'Upload_A_First', name: 'A.stl', appProperties: { printQueueUpload: 'true' } });
  const second = file('A', { id: 'Upload_A_Second', name: 'A.stl', appProperties: { printQueueUpload: 'true' } });
  const f = fixture(t, { files: [first, second, file('A')] });
  const upload = (file, id, quantity) => item('A', quantity, { id, sourceType: 'custom', title: 'A',
    customFileName: 'A.stl', customFileUrl: `https://drive.google.com/file/d/${file.id}/view` });
  const items = [upload(first, 11, 2), upload(second, 12, 3)];
  const keys = [first, second].map(file => `DRIVEFILE:${Buffer.from(file.id).toString('hex').toUpperCase()}`);
  const settings = { partOrientations: { [keys[0]]: saved(first), [keys[1]]: saved(second) } };
  const check = await f.service.getPreformBuildPreflight({ parts: items, settings });
  assert.deepEqual(clean(check.entries.map(entry => [entry.sku, entry.quantity, entry.driveFile.id])), [['', 2, first.id], ['', 3, second.id]]);
  const manifest = { sourceQueueItems: items, preformBuilds: [{ jobs: [{ sourceType: 'custom', sku: 'A',
    title: 'A', customFileUrl: items[0].customFileUrl, queueItemIds: [11] }] }] };
  const pending = f.service.getPendingPreformProjectParts(manifest);
  assert.deepEqual(clean(pending.map(part => [part.sourceType, part.sku, part.quantity])), [['custom', '', 1], ['custom', '', 3]]);
  const recovery = await f.service.getPreformProjectRecoveryStatus({ manifest, settings });
  assert.deepEqual(clean(recovery.entries.map(entry => [entry.orientationKey, entry.quantity, entry.driveFile.id])),
    [[keys[0], 1, first.id], [keys[1], 3, second.id]]);
  assert.equal(f.calls.filter(call => call.path === '/drive/v3/files').length, 0);
});

test('a missing uploaded file never falls back to an available catalogue file with the same name', async t => {
  const f = fixture(t), custom = item('A', 3, { id: 90, sourceType: 'custom', title: 'A', customFileName: 'A.stl',
    customFileUrl: 'https://drive.google.com/file/d/Missing_Uploaded_A/view' });
  const check = await f.service.getPreformBuildPreflight({ items: [custom], settings: f.settings });
  assert.equal(check.missingCount, 1); assert.equal(check.orientationRequiredCount, 0);
  assert.equal(check.entries[0].sourceType, 'custom'); assert.equal(check.entries[0].quantity, 3);
  assert.equal(f.calls.filter(call => call.path === '/drive/v3/files').length, 0);
  assert.equal(f.mediaCalls().length, 0); assert.equal(f.preformCalls().length, 0);
  const cached = await f.service.getPreformBuildPreflight({ parts: [{ ...custom, _preflightSaved: true,
    driveFileId: 'file-A', driveFileName: 'A.stl', localPath: '/tmp/legacy-cached-upload.stl', orientation: zero }], settings: f.settings });
  assert.equal(cached.missingCount, 1); assert.match(cached.entries[0].reason, /uploaded model file could not be verified/);
});

test('uploaded prototypes precede awaited catalogue copies and stock across native capacity overflow', async t => {
  const uploaded = file('upload', { id: 'Dropped_Prototype_File', name: 'brace-prototype.stl',
    appProperties: { printQueueUpload: 'true' } });
  const f = fixture(t, { files: [file('A'), file('B'), uploaded], capacity: 1 });
  const custom = item('', 2, { id: 90, sourceType: 'custom', title: 'Brace prototype',
    customFileName: uploaded.name, customFileUrl: `https://drive.google.com/file/d/${uploaded.id}/view`,
    notes: 'Prototype fit check\nLeave undyed', createdAt: '2026-12-15T10:00:00Z' });
  const items = [item('A', 2, { createdAt: '2026-12-01T08:00:00Z' }),
    item('B', 2, { id: 2, createdAt: '2026-12-02T08:00:00Z' }), custom];
  const [key] = f.service.getPrintQueueOrientationKeys([custom]);
  await assert.rejects(f.prepare(items), error => error.code === 'PRINT_ORIENTATION_REQUIRED'
    && error.orientationRequired.some(requirement => requirement.sku === key));
  assert.equal(f.preformCalls().length, 0, 'prototype priority never bypasses the saved-pose gate');
  const orientation = { x: .3, y: -.2, z: .1 };
  const settings = { partOrientations: { ...f.settings.partOrientations, [key]: saved(uploaded, orientation) },
    planning: { version: 1, batchSize: 4, awaiting: [{ sku: 'B', quantity: 1,
      orderKey: 'a'.repeat(64), waitingSince: '2026-12-13T08:00:00Z' }] } };
  const result = await f.prepare(items, settings);
  const assertPriority = manifest => {
    const jobs = clean(manifest.preformBuilds.flatMap(build => build.jobs));
    assert.equal(jobs.length, 6);
    assert.equal(new Set(jobs.map(job => job.instanceName)).size, 6);
    assert.deepEqual(jobs.slice(0, 2).map(job => job.sourceType), ['custom', 'custom']);
    assert.equal(jobs[2].sku, 'B');
    assert.equal(jobs[2].planning.awaiting, true);
    assert.equal(jobs.filter(job => job.planning.awaiting).length, 1, 'surplus B copies remain ordinary stock');
    assert.ok(jobs.slice(3).every(job => job.sourceType === 'catalog' && !job.planning.awaiting));
    for (const job of jobs.slice(0, 2)) {
      assert.equal(job.title, custom.title);
      assert.equal(job.notes, custom.notes);
      assert.equal(job.customFileUrl, custom.customFileUrl);
      assert.equal(job.driveFileId, uploaded.id);
      assert.equal(job.quantity, 1);
      assert.equal(job.sourcePartQuantity, 2);
      assert.deepEqual(job.queueItemIds, [90]);
      assert.deepEqual(job.orientation, orientation);
    }
    assert.deepEqual(clean(manifest.preformBuilds.map(build => build.importedCount)), [1, 1, 1, 1, 1, 1]);
    const fileJobs = JSON.parse(fs.readFileSync(manifest.preformFormFilePath, 'utf8')).flat();
    assert.deepEqual(fileJobs.slice(0, 2).map(model => model.name), jobs.slice(0, 2).map(job => job.instanceName));
    assert.equal(f.scenes.size, 0);
  };
  // This fixture's native packer honours the admission order, exposing which
  // candidates the application offers first without asserting native geometry
  // will always choose the same fitted order for arbitrary real models.
  assertPriority(result.manifest);
  result.manifest.sourceQueueItems = items;
  const repacked = await f.service.updateSavedPreformProject({
    project: { id: result.manifest.buildId, revision: 1, manifest: result.manifest },
    operation: 'repack', settings,
  });
  assertPriority(repacked.manifest);
});

test('FORM builds repack and accept overstock without library records, preserving native poses and quantities', async (t) => {
  const native = file('A', { name: 'A.form' });
  const f = fixture(t, { files: [native] });
  const initial = await f.prepare([item('A')], { partOrientations: {} });
  // A legacy project may still contain a conflicting orientation-library pose.
  initial.manifest.preformBuilds[0].jobs[0].orientation = { x: 1, y: 2, z: 3 };
  const repacked = await f.service.updateSavedPreformProject({
    project: { revision: 1, manifest: initial.manifest }, operation: 'repack',
  });
  assert.equal(repacked.manifest.preformBuilds[0].jobs[0].orientation, null);
  const topped = await f.service.updateSavedPreformProject({
    project: { revision: 2, manifest: repacked.manifest }, operation: 'overstock',
    sceneKey: repacked.manifest.preformBuilds[0].buildId,
    parts: [{ sku: 'A', quantity: 1 }], settings: { partOrientations: {} },
  });
  assert.equal(topped.addedCount, 1);
  assert.equal(topped.manifest.preformBuilds[0].jobs.length, 2);
  const again = await f.service.updateSavedPreformProject({
    project: { revision: 3, manifest: topped.manifest }, operation: 'repack',
  });
  assert.equal(again.manifest.preformBuilds[0].jobs.length, 2);
  assert.ok(f.forms.flat().every((model) => JSON.stringify(model.orientation) === JSON.stringify({ x: -64, y: 180, z: -63 })));
  assert.equal(f.calls.filter((call) => call.path === '/v1/scene/model/orient/').length, 0);
  assert.equal(f.scenes.size, 0);
});

test('retrying missing files accepts recovered FORM parts and retains existing native poses without library records', async (t) => {
  const files = [file('A', { name: 'A.form' })];
  const f = fixture(t, { files });
  const items = [item('A'), item('B', 1, { id: 2 })];
  const initial = await f.prepare(items, await approvedMissingSettings(f, items, { partOrientations: {} }));
  assert.equal(initial.manifest.missingFiles.length, 1);
  initial.manifest.sourceQueueItems = items;
  files.push(file('B', { name: 'B.form' }));
  const recovered = await f.service.updateSavedPreformProject({
    project: { revision: 1, manifest: initial.manifest }, operation: 'rebuild', settings: { partOrientations: {} },
  });
  assert.equal(recovered.manifest.missingFiles.length, 0);
  assert.equal(recovered.manifest.preformBuilds[0].jobs.length, 2);
  assert.deepEqual(clean(recovered.manifest.preformBuilds[0].jobs.map((job) => job.sku)).sort(), ['A', 'B']);
  assert.equal(f.calls.filter((call) => call.path === '/v1/scene/model/orient/').length, 0);
  assert.equal(f.scenes.size, 0);
});

test('recovery checks detect a missing STL becoming available and then oriented, without downloading or packing', async (t) => {
  const files = [];
  const f = fixture(t, { files });
  const manifest = { sourceQueueItems: [item('A', 2)], preformBuilds: [], missingFiles: [{ sku: 'A', quantity: 2 }] };
  const original = JSON.stringify(manifest);
  const check = (partOrientations = {}) => f.service.getPreformProjectRecoveryStatus({ manifest, settings: { partOrientations } });
  assert.equal((await check()).entries[0].status, 'missing');
  files.push(file('A'));
  const found = await check();
  assert.equal(found.entries[0].status, 'orientation_required');
  assert.equal(found.orientationRequiredCount, 1);
  assert.equal(found.needsRegeneration, false);
  const ready = await check({ A: saved(files[0]) });
  assert.equal(ready.entries[0].status, 'ready');
  assert.equal(ready.entries[0].quantity, 2);
  assert.equal(ready.needsRegeneration, true);
  assert.equal(ready.canRegenerate, true);
  files[0].modifiedTime = 'new-version';
  const stale = await check({ A: saved(file('A')) });
  assert.equal(stale.entries[0].orientationStatus, 'stale');
  assert.equal(stale.canRegenerate, false);
  assert.equal(JSON.stringify(manifest), original);
  assert.equal(f.mediaCalls().length, 0);
  assert.equal(f.preformCalls().length, 0);
});

test('a recovered FORM is ready immediately without any separate orientation', async (t) => {
  const f = fixture(t, { files: [file('A', { name: 'A.form' })] });
  const status = await f.service.getPreformProjectRecoveryStatus({ manifest: {
    sourceQueueItems: [item('A')], preformBuilds: [], missingFiles: [{ sku: 'A' }],
  } });
  assert.equal(status.readyCount, 1);
  assert.equal(status.orientationRequiredCount, 0);
  assert.equal(f.preformCalls().length, 0);
});

test('recovery counts only outstanding queued quantities across released and held builds', async (t) => {
  const f = fixture(t);
  const manifest = {
    sourceQueueItems: [item('A', 3, { childItems: [{ sku: 'B', quantity: 6 }] })],
    preformBuilds: [
      { releasedAt: 'earlier', jobs: [{ sourceType: 'catalog', sku: 'A' }, { sourceType: 'catalog', sku: 'B' }] },
      { jobs: [
        { sourceType: 'catalog', sku: 'A' }, { sourceType: 'catalog', sku: 'A' },
        { sourceType: 'catalog', sku: 'B' }, { sourceType: 'catalog', sku: 'B', purpose: 'overstock' },
      ] },
    ], missingFiles: [{ sku: 'B', quantity: 6 }],
  };
  const status = await f.service.getPreformProjectRecoveryStatus({ manifest, settings: f.settings });
  assert.deepEqual(clean(status.entries.map((entry) => [entry.sku, entry.quantity, entry.status])), [['B', 4, 'ready']]);
  manifest.preformBuilds[1].jobs.push(...Array.from({ length: 4 }, () => ({ sourceType: 'catalog', sku: 'B' })));
  const incorporated = await f.service.getPreformProjectRecoveryStatus({ manifest, settings: f.settings });
  assert.equal(incorporated.needsRegeneration, false);
  assert.deepEqual(clean(incorporated.entries), []);
});

test('recovery checks handle custom Drive files and distinguish lookup errors from missing files', async (t) => {
  const native = file('CUSTOM', { id: 'MixedCase_File', name: 'CUSTOM.form' });
  const f = fixture(t, { files: [native] });
  const manifest = { sourceQueueItems: [item('', 3, { sourceType: 'custom', customFileUrl: `https://drive.google.com/file/d/${native.id}/view` })], preformBuilds: [], missingFiles: [{}] };
  const result = await f.service.getPreformProjectRecoveryStatus({ manifest });
  assert.equal(result.entries[0].driveFile.id, native.id);
  assert.equal(result.entries[0].status, 'ready');
  assert.match(result.entries[0].orientationKey, /^DRIVEFILE:/);
  const failed = fixture(t, { failDriveLookup: true });
  const unavailable = await failed.service.getPreformProjectRecoveryStatus({ manifest });
  assert.equal(unavailable.entries[0].status, 'error');
  assert.equal(unavailable.needsRegeneration, false);
  assert.match(unavailable.entries[0].reason, /Drive unavailable/);
});

test('a multi-model FORM selects only the model named for the SKU', async (t) => {
  const f = fixture(t, { files: [file('A', { name: 'A.form' })], formModels: [
    { name: 'A.stl', texture: 'keep-A' }, { name: 'B.stl', texture: 'not-B' },
  ] });
  await f.prepare([item('A', 2)]);
  assert.equal(f.forms.flat().length, 2);
  assert.ok(f.forms.flat().every((model) => model.texture === 'keep-A'));
  assert.equal(f.scenes.size, 0);
});

function suppliedCage() {
  const models = Array.from({ length: 16 }, (_, i) => {
    const x = 20 + (i % 4) * 8, y = 20 + Math.floor(i / 4) * 8;
    return {
      id: `child-${i}`, name: i === 0 ? 'A.stl' : 'Small part.stl', group_id: 'frame',
      visible: true, lock: 'FREE', raw_mesh_hash: 'same-part', scale: 1.125,
      position: { x, y, z: 12 }, orientation: { x: 0, y: 0, z: 90 },
      bounding_box: { min_corner: { x: x - 2, y: y - 2, z: 10 }, max_corner: { x: x + 2, y: y + 2, z: 14 } },
    };
  });
  return { models, groups: [{ id: 'frame', type: 'CAGE', name: 'As supplied', model_ids: models.map(m => m.id) }] };
}

test('a supplied 16-part FORM cage packs by root and remains one custom queue unit', async t => {
  const source = suppliedCage();
  const title = 'AMAROK MAG SMALL PART';
  const native = file('custom-cage', { name: `${title}.form` });
  const f = fixture(t, { files: [native], capacity: 1, modelBuffer: Buffer.from(JSON.stringify([source])) });
  const card = item('', 1, { id: 19, sourceType: 'custom', title, customFileName: native.name,
    customFileUrl: `https://drive.google.com/file/d/${native.id}/view` });
  const result = await f.prepare([card], { partOrientations: {} });
  const [build] = result.manifest.preformBuilds;
  assert.equal(result.manifest.preformBuilds.length, 1);
  assert.equal(build.jobs.length, 1);
  assert.equal(build.importedCount, 1);
  assert.equal(build.parts[0].quantity, 1);
  const [job] = build.jobs;
  assert.deepEqual(clean(job.queueItemIds), [card.id]);
  assert.equal(job.requiresCage, true);
  assert.equal(job.nativeForm, true);
  assert.equal(job.cageSettings.nativeForm, true);
  assert.equal(job.nativeCage.members.length, 16);
  assert.equal(build.packingValidation.valid, true);
  assert.equal(build.packingValidation.cageCount, 1);
  assert.equal(build.packingValidation.modelCount, 16);
  const [packed] = JSON.parse(fs.readFileSync(result.preform.formFilePath, 'utf8'));
  assert.equal(packed.groups.length, 1);
  const [frame] = packed.groups;
  assert.equal(frame.type, 'CAGE');
  assert.ok(job.cageName);
  assert.equal(frame.name, job.cageName);
  assert.equal(packed.models.length, 16);
  assert.deepEqual(new Set(frame.model_ids), new Set(packed.models.map(m => m.id)));
  const names = new Set(packed.models.map(m => m.name));
  assert.equal(names.size, 16);
  assert.ok(!names.has(job.cageName));
  assert.deepEqual(names, new Set(job.nativeCage.members.map(member => member.instanceName)));
  for (const [i, member] of packed.models.entries()) {
    const original = source.models[i];
    assert.equal(member.group_id, frame.id);
    assert.equal(member.lock, 'LOCKED_XY_ROTATION_FREE_TRANSLATION');
    assert.deepEqual(member.orientation, original.orientation);
    assert.equal(member.scale, original.scale);
    assert.deepEqual(member.position, { ...original.position, x: original.position.x + 10 });
  }
  const transfers = f.calls.filter(call => call.path === '/v1/scene/model/send-to-scene/');
  assert.ok(transfers.length && transfers.every(({ body }) =>
    body.model_ids.length === 1 && body.model_ids[0].startsWith('group-')));
  const packs = f.calls.filter(call => call.path === '/v1/scene/model/auto-pack/');
  assert.deepEqual(packs.map(call => call.body.model_ids), [[frame.id]]);
  const preview = f.calls.find(call => call.path === '/v1/scene/model/export/');
  assert.deepEqual(new Set(preview.body.model_ids), new Set(frame.model_ids));
  assert.ok(f.calls.some(call => call.path === '/v1/scene/open/' && call.body.file.includes('.packing-checkpoints')));
  assert.ok(f.calls.some(call => call.path === '/v1/scene/model/validate/in-bounds/' && call.body.model_ids.includes(frame.id)));
  assert.equal(f.calls.some(call => ['/v1/scene/model/import/', '/v1/scene/model/cage/'].includes(call.path)), false);
  const repacked = await f.service.updateSavedPreformProject({ operation: 'repack',
    project: { id: result.manifest.buildId, revision: 1, manifest: result.manifest } });
  const [again] = repacked.manifest.preformBuilds;
  assert.equal(again.jobs.length, 1);
  assert.equal(again.parts[0].nativeFormCage, true);
  assert.equal(again.packingValidation.modelCount, 16);
  assert.equal(f.scenes.size, 0);
});

test('two copies of a supplied cage overflow as complete units without leaving loose members behind', async t => {
  const f = fixture(t, { files: [file('A', { name: 'A.form' })], capacity: 1,
    modelBuffer: Buffer.from(JSON.stringify([suppliedCage()])) });
  const result = await f.prepare([item('A', 2)]);
  const scenes = JSON.parse(fs.readFileSync(result.preform.formFilePath, 'utf8'));
  assert.equal(scenes.length, 2);
  assert.equal(new Set(scenes.flatMap(scene => scene.models.map(member => member.name))).size, 32);
  for (const [i, scene] of scenes.entries()) {
    const build = result.manifest.preformBuilds[i];
    assert.equal(build.jobs.length, 1);
    assert.equal(build.parts[0].quantity, 1);
    assert.equal(scene.groups.length, 1);
    assert.equal(scene.models.length, 16);
    assert.deepEqual(new Set(scene.groups[0].model_ids), new Set(scene.models.map(m => m.id)));
  }
  assert.equal(f.calls.some(call => call.path === '/v1/scene/model/duplicate/'), false);
  assert.equal(f.scenes.size, 0);
});

test('a supplied cage rejects a child that drifts inside its frame during packing', async t => {
  const f = fixture(t, {
    files: [file('A', { name: 'A.form' })],
    modelBuffer: Buffer.from(JSON.stringify([suppliedCage()])),
    mutatePack(result, scene) {
      scene.models[4].position.z += 0.5;
      return result;
    },
  });
  await assert.rejects(f.prepare([item('A')]), { code: 'PREFORM_PACKING_INVALID', message: /retain the complete layout/ });
  assert.equal(f.calls.some(call => call.path === '/v1/scene/save/'
    && !call.body.file.includes('.packing-checkpoints') && !call.body.file.includes('WARNING-REVIEW-ONLY')), false);
  assert.equal(f.scenes.size, 0);
});

test('a matching SKU cannot extract one child from a mixed, partial or hidden FORM cage', async t => {
  for (const change of [
    scene => scene.models.push({ id: 'loose', name: 'Loose.stl' }),
    scene => scene.groups[0].model_ids.pop(),
    scene => { scene.models[1].group_id = null; },
    scene => { scene.models[1].visible = false; },
  ]) {
    const source = suppliedCage();
    change(source);
    const f = fixture(t, { files: [file('A', { name: 'A.form' })], modelBuffer: Buffer.from(JSON.stringify([source])) });
    await assert.rejects(f.prepare([item('A')]), /one complete visible cage/i);
    assert.equal(f.calls.some(call => call.path === '/v1/scene/model/send-to-scene/'), false);
    assert.equal(f.forms.length, 0);
    assert.equal(f.scenes.size, 0);
  }
});

test('ambiguous FORM contents are rejected without duplicating a build or leaking scenes', async (t) => {
  const f = fixture(t, { files: [file('A', { name: 'A.form' })], formModels: [{ name: 'Other' }, { name: 'Another' }] });
  await assert.rejects(f.prepare([item('A', 2)]), /must contain one visible part/);
  assert.equal(f.forms.length, 0);
  assert.equal(f.scenes.size, 0);
});

test('FORM preview conversion is cached by file version while ordinary downloads return the original FORM', async (t) => {
  const native = file('A', { name: 'A.form' });
  const f = fixture(t, { files: [native] });
  const raw = await f.service.openDriveModelFileStreamForSku('A');
  assert.equal(raw.file.name, 'A.form');
  assert.deepEqual(await raw.response.buffer(), triangleStl);
  assert.equal(f.preformCalls().length, 0);
  const [a, b] = await Promise.all([
    f.service.openDriveModelFileStreamForSku('A', {}, { preview: true }),
    f.service.openDriveModelFileStreamForSku('A', {}, { preview: true }),
  ]);
  assert.equal(a.previewFile, b.previewFile);
  assert.deepEqual(fs.readFileSync(a.previewFile), triangleStl);
  assert.equal(a.file.id, native.id, 'preview remains bound to the original FORM file');
  assert.equal(f.calls.filter((call) => call.path === '/v1/scene/open/').length, 1);
  assert.equal(f.calls.find((call) => call.path === '/v1/scene/model/export/').body.export_mode, 'NORMAL', 'previews retain the embedded pose');
  native.modifiedTime = 'updated';
  const updated = await f.service.openDriveModelFileStreamForSku('A', {}, { preview: true });
  assert.notEqual(updated.previewFile, a.previewFile);
  assert.equal(f.calls.filter((call) => call.path === '/v1/scene/open/').length, 2);
  assert.equal(f.scenes.size, 0);
});

test('the download endpoint returns intact FORM bytes and uses STL only for explicitly requested previews', async (t) => {
  const native = file('A', { name: 'A.form' });
  const original = Buffer.from('native-FORM-with-texture-settings');
  const f = fixture(t, { files: [native], modelBuffer: original });
  let handler;
  const orientation = saved(native, { x: 0, y: 0, z: Math.PI / 2 });
  const context = vm.createContext({
    Buffer, fs, path, console: { error() {} },
    router: { get: (_, fn) => { handler = fn; } },
    resolveAuthenticatedRequest: () => ({ shop: 'fixture' }), normalizeSku: (sku) => sku.toUpperCase(),
    sessionsStore: { getPrintQueueSettings: () => ({}), getPrintPartOrientation: () => orientation },
    openDriveModelFileStreamForSku: f.service.openDriveModelFileStreamForSku,
    getOrientationFileStatus: f.service.getPrintPartOrientationStatus,
    transformStlBufferOrientation: f.service.transformStlBufferOrientation,
  });
  const start = routesSource.indexOf("router.get('/api/print-queue/stl/:sku/download'");
  const end = routesSource.indexOf("router.get('/api/print-queue/qc/:sku/pdf'", start);
  vm.runInContext(routesSource.slice(start, end), context);
  const call = async (query = {}) => {
    const res = new (require('node:stream').PassThrough)();
    const chunks = []; const headers = new Map(); let status = 200;
    res.on('data', (chunk) => chunks.push(chunk));
    res.setHeader = (key, value) => headers.set(key, value);
    res.status = (value) => { status = value; return res; };
    res.send = (value) => res.end(value);
    res.json = (value) => res.end(JSON.stringify(value));
    const ended = require('node:events').once(res, 'end');
    await handler({ params: { sku: 'A' }, query }, res);
    await ended;
    return { status, headers, buffer: Buffer.concat(chunks) };
  };
  const download = await call();
  assert.equal(download.status, 200);
  assert.deepEqual(download.buffer, original);
  assert.match(download.headers.get('Content-Disposition'), /A\.form/);
  assert.equal(download.headers.get('X-Print-Orientation-Applied'), 'false');
  const preview = await call({ preview: '1', raw: '1' });
  assert.deepEqual(preview.buffer, triangleStl);
  assert.equal(preview.headers.get('X-Print-Preview'), 'base-mesh');
  assert.equal(preview.headers.get('X-Drive-File-Id'), native.id);
  assert.match(preview.headers.get('Content-Disposition'), /A\.stl/);
  const posed = await call({ preview: '1' });
  assert.deepEqual(posed.buffer, triangleStl, 'a legacy library pose cannot override the FORM preview');
  assert.equal(posed.headers.get('X-Print-Orientation-Applied'), 'false');
});

for (const [name, mutatePack] of [
  ['missing ID', (result) => ({ ...result, packed_model_ids: [] })],
  ['unknown ID', (result) => ({ ...result, packed_model_ids: ['unrequested'] })],
  ['duplicated ID', (result) => ({ ...result, unpacked_model_ids: result.packed_model_ids })],
  ['legacy scene response', () => ({ models: [] })],
]) {
  test(`packing results with ${name} stop instead of silently miscounting parts`, async (t) => {
    const f = fixture(t, { mutatePack });
    await assert.rejects(f.prepare([item('A')]));
    assert.equal(f.forms.length, 0);
    assert.equal(f.scenes.size, 0);
  });
}

test('parts that cannot fit an empty build are named and do not cause an endless retry', async (t) => {
  const f = fixture(t, { capacity: 0 });
  await assert.rejects(f.prepare([item('A'), item('B')]), (err) => {
    assert.equal(err.code, 'PREFORM_UNPLACEABLE_MODELS');
    assert.match(err.message, /A 1\/1.*B 1\/1/);
    return true;
  });
  assert.equal(f.calls.filter((call) => call.path.includes('auto-pack')).length, 1);
  assert.equal(f.forms.length, 0);
  assert.equal(f.scenes.size, 0);
});

test('API errors preserve the server message and never save an unpacked scene', async (t) => {
  const f = fixture(t, { failPath: '/v1/scene/model/auto-pack/' });
  await assert.rejects(f.prepare([item('A')]), /Packing operation rejected/);
  assert.equal(f.forms.length, 0);
  assert.equal(f.scenes.size, 0);
});

test('missing model files keep the result partial so queue cards stay in Needs Printed', async (t) => {
  const f = fixture(t, { files: [file('A')] });
  const items = [item('A'), item('MISSING', 1, { id: 2 })];
  const result = await f.prepare(items, await approvedMissingSettings(f, items));
  assert.equal(result.hasBuildIssues, true);
  assert.equal(result.partialBuild, true);
  assert.equal(result.manifest.missingFiles[0].sku, 'MISSING');
});

function route(f, items, settings = f.settings, taskRunner, taskStore, sheet = { skuMap: new Map() }) {
  let handler;
  const moved = [];
  const flagged = new Map();
  const context = vm.createContext({
    console: { error() {} },
    router: { post: (_, callback) => { handler = callback; } },
    preformTaskRunner: taskRunner,
    preformErrorDiagnostics: require('../preformPackingDiagnostics').preformErrorDiagnostics,
    getPreformPlanningContext: require('../preformPlanningContext').getPreformPlanningContext,
    DEFAULT_PRINT_QUEUE_KEY: 'sls', DEFAULT_PRINT_QUEUE_STAGE: 'needs_printed',
    resolveAuthenticatedRequest: () => ({ shop: 'fixture', userId: 'operator' }),
    getPrintQueueKeyFromRequest: () => 'sls',
    fetchPickListSheetWithSecondaryLocations: async () => sheet,
    applySheetReworkFlags: require('../printQueueService').applySheetReworkFlags,
    isPreformQueueItemEligible: require('../printQueueService').isPreformQueueItemEligible,
    ...require('../preformComponentSelection'),
    sessionsStore: {
      ...(taskStore ? { getCurrentPreformTask: args => taskStore.getCurrentPreformTask(args) } : {}),
      getActivePrintQueueItems: () => items,
      getPrintQueueSettings: () => ({ ...settings }),
      getPrintPartOrientation: ({ sku }) => settings.partOrientations[sku],
      getPrintOrientationRequest: ({ sku }) => flagged.get(sku),
      resolvePrintOrientationRequest: ({ sku }) => flagged.delete(sku),
      getPrintPartOrientationsForSkus: () => settings.partOrientations,
      getPrintBuildReservations: () => ({}),
      savePreformProjectRecord: ({ id, manifest }) => ({ id, revision: 1, manifest }),
      updatePrintQueueItemStage: ({ id, stageKey }) => { moved.push({ id, stageKey }); return { id }; },
      flagPrintOrientationRequests: ({ requirements }) => {
        requirements.forEach((item) => flagged.set(item.sku, { ...item, urgent: true }));
        return [...flagged.values()];
      },
    },
    getPrintQueueOrientationKeys: f.service.getPrintQueueOrientationKeys,
    getPreformBuildPreflight: f.service.getPreformBuildPreflight,
    checkPreformOperationFiles: require('../preformBuildPreflight').checkPreformOperationFiles,
    setPreformSheetFileRequirements: require('../preformBuildPreflight').setPreformSheetFileRequirements,
    getDriveModelFileForSku: f.service.getDriveModelFileForSku,
    getOrientationFileStatus: f.service.getPrintPartOrientationStatus,
    preparePreformBuildFromQueueItems: f.service.preparePreformBuildFromQueueItems,
    completePreformWorkerRequest: () => {},
    getPreformBuildDownloads: () => ({}),
    prepareAndSavePreformProject: require('../preformProjectRoutes').prepareAndSavePreformProject,
    serializePreformProject: require('../preformProjectRoutes').serializePreformProject,
  });
  vm.runInContext(routesSource.slice(routesSource.indexOf('async function findPrintQueueOrientationRequirements('), routesSource.indexOf('function getExistingPreformBuildArtifacts(')), context);
  const start = routesSource.indexOf("router.post('/api/print-queue/preform-build',");
  vm.runInContext(routesSource.slice(start, routesSource.indexOf("router.post('/api/print-queue/:id/quantity'", start)), context);
  return async (body = {}) => {
    let status = 200;
    let data;
    const res = { setHeader() {}, status: (value) => { status = value; return res; }, json: (value) => { data = value; } };
    await handler({ body }, res);
    return { status, data, moved, flagged: [...flagged.values()] };
  };
}

test('the build endpoint returns 409 with an orientation link target before doing any packing', async (t) => {
  const f = fixture(t);
  const result = await route(f, [item('A'), item('B')], { partOrientations: { A: saved(file('A')) } })();
  assert.equal(result.status, 409);
  assert.equal(result.data.code, 'PRINT_ORIENTATION_REQUIRED');
  assert.equal(result.data.orientationRequired[0].sku, 'B');
  assert.equal(result.data.orientationRequired[0].urgent, true);
  assert.equal(result.flagged[0].sku, 'B');
  assert.deepEqual(result.moved, []);
  assert.equal(f.preformCalls().length, 0);
});

test('orientation failures after the initial preflight also create urgent flags', async (t) => {
  const f = fixture(t);
  f.service.preparePreformBuildFromQueueItems = async () => {
    const err = new Error('Model changed during preparation');
    err.code = 'PRINT_ORIENTATION_REQUIRED';
    err.orientationRequired = [{ sku: 'A', status: 'stale', driveFile: file('A') }];
    throw err;
  };
  const result = await route(f, [item('A')])();
  assert.equal(result.status, 409);
  assert.equal(result.flagged[0].sku, 'A');
  assert.equal(result.flagged[0].urgent, true);
  assert.deepEqual(result.moved, []);
});

test('the build endpoint saves a project for review and holds its queue cards until release', async (t) => {
  const f = fixture(t);
  const result = await route(f, [item('A', 3), item('B', 2, { id: 2 })])();
  assert.equal(result.status, 200);
  assert.equal(result.data.preform.builds.length, 3);
  assert.deepEqual(result.moved, []);
  assert.equal(result.data.project.builds.length, 3);
});

test('the build endpoint returns immediately and saves its prepared result for a refreshed page', async t => {
  const f = fixture(t);
  const db = new Database(':memory:');
  t.after(() => db.close());
  const store = createPreformTaskStore(db);
  const runner = createPreformTaskRunner({ store });
  const call = route(f, [item('A', 3)], f.settings, runner, store);
  const response = await call({ async: true });
  assert.equal(response.status, 202);
  assert.equal(response.data.task.status, 'queued');
  assert.equal(f.preformCalls().length, 0);
  const legacy = await call();
  assert.equal(legacy.status, 409);
  assert.equal(legacy.data.task.id, response.data.task.id);
  await runner.waitForIdle();
  const task = store.getCurrentPreformTask({ shop: 'fixture' });
  assert.equal(task.id, response.data.task.id);
  assert.equal(task.status, 'succeeded');
  assert.ok(task.result.project.reviewDownloadUrl);
  assert.ok(task.result.preform.builds.length);
  assert.deepEqual(task.result.movedItemIds, []);
});

test('the build endpoint exempts FORM files from preflight orientation requirements', async (t) => {
  const f = fixture(t, { files: [file('A', { name: 'A.form' })] });
  const result = await route(f, [item('A')], { partOrientations: {} })();
  assert.equal(result.status, 200);
  assert.equal(result.data.preform.importedCount, 1);
  assert.deepEqual(result.flagged, []);
});

test('the build endpoint applies current SHOW PICK requirements before file checks and packing while retaining descendants', async t => {
  const f = fixture(t, { files: [file('B')] });
  const items = [item('A', 2, { childItems: [
    { sku: 'MIDDLE', parentSku: 'A', quantity: 4 },
    { sku: 'B', parentSku: 'MIDDLE', quantity: 6 },
  ] })];
  const sheet = { skuMap: new Map([
    ['A', { sku: 'A', type: 'SLS', hideOwnPickRow: true }],
    ['MIDDLE', { sku: 'MIDDLE', type: 'SLS', hideOwnPickRow: true }],
    ['B', { sku: 'B', type: 'SLS', hideOwnPickRow: false }],
  ]) };
  const { applySheetReworkFlags } = require('../printQueueService');
  const { createPreformComponentReview, getPreformComponentScope } = require('../preformComponentSelection');
  const eligible = applySheetReworkFlags({ items, skuMap: sheet.skuMap });
  const review = createPreformComponentReview({ items: eligible, skuMap: sheet.skuMap,
    scope: getPreformComponentScope({ shop: 'fixture', operation: 'prepare', items: eligible }) });
  const componentSelection = { fingerprint: review.fingerprint,
    selectedKeys: review.groups.flatMap(group => group.parts.map(part => part.key)) };
  let checked;
  let dispatched;
  const checkFiles = f.service.getPreformBuildPreflight;
  const prepare = f.service.preparePreformBuildFromQueueItems;
  f.service.getPreformBuildPreflight = args => { checked = clean(args); return checkFiles(args); };
  f.service.preparePreformBuildFromQueueItems = (queueItems, settings) => {
    dispatched = clean({ items: queueItems, settings });
    return prepare(queueItems, settings);
  };
  const result = await route(f, items, f.settings, undefined, undefined, sheet)({ componentSelection });
  assert.equal(result.status, 200);
  assert.deepEqual(checked.settings.partFileRequirements, { A: false, MIDDLE: false, B: true });
  assert.deepEqual(dispatched.settings.partFileRequirements, checked.settings.partFileRequirements);
  assert.equal(dispatched.items[0].requiresModelFile, false);
  assert.deepEqual(dispatched.items[0].childItems.map(child => [child.sku, child.quantity, child.requiresModelFile]),
    [['MIDDLE', 4, false], ['B', 6, true]]);
  assert.equal(result.data.preform.importedCount, 6);
  assert.deepEqual(clean(result.data.manifest.preformBuilds.flatMap(build => build.parts.map(part => part.sku))), ['B', 'B', 'B']);
  assert.deepEqual(clean(result.data.manifest.sourceQueueItems[0].childItems.map(child => [child.sku, child.quantity])),
    [['MIDDLE', 4], ['B', 6]]);
  assert.deepEqual(result.flagged, []);
  assert.equal(result.data.manifest.missingFiles.length, 0);
  assert.deepEqual(f.mediaCalls().map(call => call.path.split('/').pop()), ['file-B']);
});

test('the build endpoint leaves all queue cards in place after a packing error or partial build', async (t) => {
  const failed = fixture(t, { capacity: 0 });
  const result = await route(failed, [item('A')])();
  assert.equal(result.status, 500);
  assert.deepEqual(result.moved, []);
  const partial = fixture(t, { files: [file('A')] });
  const call = route(partial, [item('A'), item('MISSING', 1, { id: 2 })]);
  const check = await call();
  assert.equal(check.status, 409);
  assert.equal(check.data.code, 'PREFORM_FILES_CONFIRMATION_REQUIRED');
  assert.equal(partial.preformCalls().length, 0);
  const partialResult = await call({ preflight: { fingerprint: check.data.preflight.fingerprint,
    allowMissing: true, missingKeys: check.data.preflight.missingFiles.map(part => part.key) } });
  assert.equal(partialResult.status, 200);
  assert.equal(partialResult.data.hasBuildIssues, true);
  assert.deepEqual(partialResult.moved, []);
});

function downloadHelpers(f) {
  const context = vm.createContext({
    fs,
    readPreformBuildManifest: f.service.readPreformBuildManifest,
    resolvePreformBuildArtifact: f.service.resolvePreformBuildArtifact,
  });
  vm.runInContext(routesSource.slice(routesSource.indexOf('function getPreformBuildDownloadUrl('), routesSource.indexOf('async function findPrintQueueOrientationRequirements(')), context);
  vm.runInContext(routesSource.slice(routesSource.indexOf('function getExistingPreformBuildArtifacts('), routesSource.indexOf('function summarizeAwaitingPartsMatches(')), context);
  return context;
}

test('downloads serve the combined .form directly and optional ZIP includes it only once', async (t) => {
  const f = fixture(t);
  const result = await f.prepare([item('A', 5)]);
  const helpers = downloadHelpers(f);
  const downloads = helpers.getPreformBuildDownloads(result);
  assert.match(downloads.form, /\/form\/download$/);
  assert.equal(downloads.zip, undefined);
  const artifact = f.service.resolvePreformBuildArtifact(result.manifest.buildId, 'form');
  assert.equal(artifact.filePath, result.preform.formFilePath);
  const artifacts = helpers.getExistingPreformBuildArtifacts(result.manifest.buildId);
  assert.equal(artifacts.length, 2);
  assert.deepEqual(clean(artifacts.map((entry) => entry.artifact)), ['manifest', 'form']);
  assert.equal(artifacts[1].filePath, result.preform.formFilePath);
});

test('previous separate-build manifests still download through their existing ZIP links', (t) => {
  const f = fixture(t);
  const buildId = 'sls-build-legacy';
  const dir = path.join(f.root, buildId);
  fs.mkdirSync(dir);
  const manifest = { buildId, preformBuilds: [1, 2].map((index) => {
    const id = `${buildId}-${index}`;
    const formFilePath = path.join(dir, `${id}.form`);
    fs.writeFileSync(formFilePath, 'legacy project');
    return { buildId: id, formFilePath };
  }) };
  fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify(manifest));
  const helpers = downloadHelpers(f);
  const downloads = helpers.getPreformBuildDownloads({ manifest, preform: { builds: manifest.preformBuilds } });
  assert.match(downloads.zip, /\/zip\/download$/);
  assert.equal(downloads.form, undefined);
  assert.equal(helpers.getExistingPreformBuildArtifacts(buildId).length, 3);
});

test('saved builds expose one project review file through the SLS workspace, including every build', () => {
  const downloads = clean(downloadHelpers({ service: {} }).getPreformBuildDownloads({ savedProject: { id: 'saved-project' } }));
  assert.deepEqual(downloads, {
    reviewForm: '/api/preform-projects/saved-project/review',
    review: '/print_build.html?project=saved-project',
    manifest: '/api/preform-projects/saved-project/manifest',
  });
  const html = fs.readFileSync(path.join(__dirname, '../../frontend/public/print_build.html'), 'utf8');
  assert.equal((html.match(/id="buildReviewDownload"/g) || []).length, 1);
  assert.match(html, /FORM download includes every build/i);
});

const rotationBoundsError = { code: 'TRANSFORM_NOT_ALLOWED', message: 'Model cannot be rotated out of the build volume, because the scene keeps models inside it' };

for (const extension of ['stl', '3mf']) {
  test(`bounded ${extension.toUpperCase()} rotations use a preoriented mesh without duplicating models or changing the original file`, async (t) => {
    const model = file('A', { name: `A.${extension}` });
    const f = fixture(t, { files: [model], rejectOrientation: rotationBoundsError });
    const pose = { x: 0, y: Math.PI / 2, z: 0 };
    const result = await f.prepare([item('A', 3)], { partOrientations: { A: saved(model, pose) } });
    assert.equal(result.preform.importedCount, 3);
    assert.deepEqual(f.forms.flat().map((entry) => entry.name).sort(), ['A 1/3', 'A 2/3', 'A 3/3']);
    const importedFile = f.forms[0][0].file;
    assert.match(importedFile, /\.preform-oriented/);
    const mesh = fs.readFileSync(importedFile, 'utf8');
    const vertex = mesh.match(/vertex\s+([^\s]+)\s+([^\s]+)\s+([^\s]+)/).slice(1).map(Number);
    assert.ok(Math.abs(vertex[0]) < 1e-10);
    assert.ok(Math.abs(vertex[1]) < 1e-10);
    assert.ok(Math.abs(vertex[2] + 1) < 1e-10, 'saved XYZ pose is baked into the vertices exactly once');
    assert.equal(fs.readFileSync(result.manifest.parts[0].localPath, 'utf8'), triangleStl.toString());
    assert.equal(f.calls.filter((call) => call.path === '/v1/scene/model/orient/').length, 1, 'later copies reuse the prepared mesh');
    assert.equal(f.calls.filter((call) => call.path === '/v1/scene/model/export/' && call.body.export_mode === 'CANONICAL_MODEL').length, extension === '3mf' ? 1 : 0);
    assert.ok(f.forms.flat().every((entry) => entry.lock === 'LOCKED_XY_ROTATION_FREE_TRANSLATION'));
    assert.equal(f.scenes.size, 0);
  });
}

test('the bounds fallback rotates binary STL vertices and normals', async (t) => {
  const binary = Buffer.alloc(134);
  binary.writeUInt32LE(1, 80);
  binary.writeFloatLE(1, 92); // +Z facet normal.
  binary.writeFloatLE(1, 96); // First vertex on +X.
  const f = fixture(t, { rejectOrientation: rotationBoundsError, modelBuffer: binary });
  await f.prepare([item('A')], { partOrientations: { A: saved(file('A'), { x: 0, y: Math.PI / 2, z: 0 }) } });
  const result = fs.readFileSync(f.forms[0][0].file);
  assert.equal(result.length, binary.length);
  assert.ok(Math.abs(result.readFloatLE(84) - 1) < 1e-6, 'normal rotated from +Z to +X');
  assert.ok(Math.abs(result.readFloatLE(104) + 1) < 1e-6, 'vertex rotated from +X to -Z');
});

test('rotation errors unrelated to scene bounds are reported without substituting geometry', async (t) => {
  const f = fixture(t, { rejectOrientation: { code: 'TRANSFORM_NOT_ALLOWED', message: 'Model is fully locked' } });
  await assert.rejects(f.prepare([item('A')]), /fully locked/);
  assert.equal(f.forms.length, 0);
  assert.equal(f.calls.filter((call) => call.path === '/v1/scene/model/import/').length, 1);
  assert.equal(f.scenes.size, 0);
});

test('rework parts are excluded even when a normal print job shares their SKU', async (t) => {
  const f = fixture(t);
  const rework = item('A', 9, { id: 2, isRework: true, childItems: [{ sku: 'B', quantity: 10, isRework: true }] });
  assert.deepEqual(clean(f.service.getPrintQueueOrientationKeys([rework])), []);
  const result = await f.prepare([item('A', 2), rework]);
  assert.equal(result.manifest.queueItemCount, 1);
  assert.equal(result.manifest.modelInstanceCount, 2);
  assert.deepEqual(clean(result.manifest.queueItemIds), [1]);
  assert.equal(result.manifest.parts.length, 1);
  assert.equal(result.manifest.parts[0].quantity, 2);
});

test('mixed queue cards build only non-rework parent or component parts', async (t) => {
  const f = fixture(t);
  const result = await f.prepare([
    item('A', 9, { id: 1, isRework: true, childItems: [{ sku: 'B', quantity: 1 }] }),
    item('A', 1, { id: 2, childItems: [{ sku: 'MISSING', quantity: 10, isRework: true }] }),
  ]);
  assert.equal(result.manifest.modelInstanceCount, 2);
  assert.deepEqual(clean(result.manifest.parts).map((part) => [part.sku, part.quantity]).sort(), [['A', 1], ['B', 1]]);
  assert.deepEqual(clean(result.manifest.missingFiles), []);
});

test('SHOW PICK No omits each catalogue node own model while retaining its printable descendants and source quantities', async t => {
  const f = fixture(t), source = item('PARENT', 2, { requiresModelFile: false, hideOwnPickRow: true,
    childItems: [{ sku: 'MIDDLE', quantity: 2, requiresModelFile: false },
      { sku: 'B', parentSku: 'MIDDLE', quantity: 6, preformBuildQuantity: 4, requiresModelFile: true }] });
  assert.deepEqual(clean(f.service.getPrintQueueOrientationKeys([source])), ['B']);
  const check = await f.service.getPreformBuildPreflight({ items: [source], settings: f.settings });
  assert.deepEqual(clean(check.entries.map(part => [part.sku, part.quantity])), [['B', 4]]);
  const result = await f.prepare([source]);
  assert.equal(result.manifest.modelInstanceCount, 4);
  assert.deepEqual(clean(result.manifest.parts.map(part => [part.sku, part.quantity])), [['B', 4]]);
  assert.deepEqual(clean(result.manifest.missingFiles), []);
  assert.deepEqual(clean(result.manifest.queueItemIds), [1]);
  assert.ok(f.mediaCalls().every(call => call.path.endsWith('/file-B')));
  assert.equal(source.quantity, 2); assert.equal(source.childItems[1].quantity, 6);
});

test('current own-file requirements filter direct preflight parts while preserving saved geometry and exact custom uploads', async t => {
  const uploaded = file('A', { id: 'custom-hidden-A', name: 'A.form' });
  const f = fixture(t, { files: [file('A'), file('B'), uploaded] });
  const settings = { ...f.settings, partFileRequirements: { A: false, B: true } };
  const custom = item('A', 3, { id: 90, sourceType: 'custom', requiresModelFile: false, customFileName: uploaded.name,
    customFileUrl: `https://drive.google.com/file/d/${uploaded.id}/view` });
  const check = await f.service.getPreformBuildPreflight({ parts: [{ sourceType: 'catalog', sku: 'A', quantity: 4 },
    { sourceType: 'catalog', sku: 'B', quantity: 2 }, custom], settings });
  assert.deepEqual(clean(check.entries.map(part => [part.sourceType, part.sku, part.quantity])), [['catalog', 'B', 2], ['custom', '', 3]]);
  assert.equal(check.entries[1].driveFile.id, uploaded.id); assert.equal(check.entries[1].status, 'ready');
  const savedPart = { sourceType: 'catalog', sku: 'A', quantity: 1, requiresModelFile: false, _preflightSaved: true,
    localPath: '/tmp/saved-history.stl', driveFileId: 'file-A', driveFileName: 'A.stl', driveModifiedTime: file('A').modifiedTime, orientation: zero };
  const history = await f.service.getPreformBuildPreflight({ parts: [savedPart], settings });
  assert.equal(history.checkedCount, 1); assert.equal(history.readyCount, 1);
  const enabled = await f.service.getPreformBuildPreflight({ items: [item('A', 2, { requiresModelFile: false, hideOwnPickRow: true })],
    settings: { ...f.settings, partFileRequirements: { A: true } } });
  assert.deepEqual(clean(enabled.entries.map(part => [part.sku, part.quantity])), [['A', 2]], 'current Yes overrides a stale No snapshot');
});

test('No-own-file missing warnings never reappear during pending recovery, including legacy and overstock warnings', async t => {
  const f = fixture(t), settings = { ...f.settings, partFileRequirements: { PARENT: false, STOCK: false } };
  const manifest = { sourceQueueItems: [item('PARENT', 2, { requiresModelFile: false, childItems: [{ sku: 'B', quantity: 2 }] })],
    missingFiles: [{ sku: 'PARENT', quantity: 2 }, { sku: 'STOCK', purpose: 'overstock', quantity: 3 }],
    preformBuilds: [{ jobs: [{ sourceType: 'catalog', sku: 'B', queueItemIds: [1] }] }] };
  const pending = f.service.getPendingPreformProjectParts(manifest, settings);
  assert.deepEqual(clean(pending.map(part => [part.sku, part.quantity])), [['B', 1]]);
  const recovery = await f.service.getPreformProjectRecoveryStatus({ manifest, settings });
  assert.deepEqual(clean(recovery.entries.map(part => [part.sku, part.quantity])), [['B', 1]]);
  const legacy = f.service.getPendingPreformProjectParts({ missingFiles: [{ sku: 'PARENT', quantity: 2 },
    { sku: 'B', quantity: 1 }], preformBuilds: [] }, settings);
  assert.deepEqual(clean(legacy.map(part => part.sku)), ['B']);
});

test('No-own-file roots without printable descendants need no Drive lookup, orientation or PreForm work', async t => {
  const f = fixture(t), source = item('ABSENT', 4, { requiresModelFile: false });
  const result = await f.prepare([source]);
  assert.equal(result.manifest.modelInstanceCount, 0); assert.equal(result.manifest.requestedPartCount, 0);
  assert.deepEqual(clean(result.manifest.missingFiles), []); assert.equal(f.calls.length, 0);
});

test('explicitly skipped children never require files or orientations and stay excluded from saved-project recovery', async t => {
  const f = fixture(t), items = [item('A', 2, { childItems: [
    { sku: 'B', quantity: 2, preformBuildExcluded: false },
    { sku: 'MISSING', quantity: 6, preformBuildExcluded: true },
  ] })];
  assert.deepEqual(clean(f.service.getPrintQueueOrientationKeys(items)), ['A', 'B']);
  const check = await f.service.getPreformBuildPreflight({ items, settings: f.settings });
  assert.deepEqual(clean(check.entries.map(part => part.sku)), ['A', 'B']);
  const result = await f.prepare(items);
  assert.equal(result.manifest.modelInstanceCount, 4);
  assert.deepEqual(clean(result.manifest.parts.map(part => [part.sku, part.quantity])), [['A', 2], ['B', 2]]);
  assert.deepEqual(clean(result.manifest.missingFiles), []);
  const manifest = JSON.parse(JSON.stringify({ ...result.manifest, sourceQueueItems: items }));
  assert.deepEqual(clean(f.service.getPendingPreformProjectParts(manifest)), []);
  const recovery = await f.service.getPreformProjectRecoveryStatus({ manifest, settings: f.settings });
  assert.equal(recovery.needsRegeneration, false); assert.equal(recovery.orientationRequiredCount, 0);
  assert.deepEqual(clean(recovery.entries), []);
  assert.equal(manifest.sourceQueueItems[0].childItems[1].quantity, 6, 'full source quantity remains available for signature validation');
});

test('partial child quantities drive geometry, file checks, planning contributions and pending recovery independently per source', async t => {
  const f = fixture(t, { files: [file('A'), file('B'), file('SMALL')], capacity: 3 });
  const items = [item('A', 1, { childItems: [{ sku: 'SMALL', quantity: 6, preformBuildQuantity: 2, preformBuildExcluded: false }] }),
    item('B', 1, { id: 2, childItems: [{ sku: 'SMALL', quantity: 4, preformBuildQuantity: 1, preformBuildExcluded: false }] })];
  const check = await f.service.getPreformBuildPreflight({ items, settings: f.settings });
  assert.equal(check.entries.find(part => part.sku === 'SMALL').quantity, 3);
  const result = await f.prepare(items);
  assert.equal(result.manifest.modelInstanceCount, 5);
  const children = result.manifest.preformBuilds.flatMap(build => build.jobs).filter(job => job.sku === 'SMALL');
  assert.deepEqual(clean(children.map(job => job.queueItemIds)), [[1], [1], [2]]);
  const manifest = clean({ ...result.manifest, sourceQueueItems: items });
  assert.deepEqual(clean(f.service.getPendingPreformProjectParts(manifest)), []);
  for (const build of manifest.preformBuilds) build.jobs = build.jobs.filter(job => !(job.sku === 'SMALL' && job.queueItemIds[0] === 2));
  const [pending] = clean(f.service.getPendingPreformProjectParts(manifest));
  assert.equal(pending.sku, 'SMALL'); assert.equal(pending.quantity, 1);
  assert.deepEqual(pending.queueItemIds, [2]); assert.equal(pending.planningSources[0].quantity, 1);
  assert.equal(pending.planningSources[0].queueItemId, 2);
  const recovery = await f.service.getPreformProjectRecoveryStatus({ manifest, settings: f.settings });
  assert.deepEqual(clean(recovery.entries.map(part => [part.sku, part.quantity])), [['SMALL', 1]]);
  assert.deepEqual(items.map(card => card.childItems[0].quantity), [6, 4], 'original source requirements are never resized');
});

test('skipping every child of a rework root leaves no build work or PreForm calls', async t => {
  const f = fixture(t);
  const result = await f.prepare([item('REWORK', 2, { isRework: true,
    childItems: [{ sku: 'MISSING', quantity: 4, preformBuildExcluded: true }] })]);
  assert.equal(result.manifest.queueItemCount, 0); assert.equal(result.manifest.modelInstanceCount, 0);
  assert.equal(f.calls.length, 0);
});

test('a queue containing only rework needs no file lookup, orientation or PreForm calls', async (t) => {
  const f = fixture(t);
  const result = await f.prepare([item('MISSING', 5, { isRework: true })]);
  assert.equal(result.manifest.queueItemCount, 0);
  assert.equal(result.manifest.modelInstanceCount, 0);
  assert.deepEqual(clean(result.manifest.missingFiles), []);
  assert.equal(f.calls.length, 0);
});

for (const fileName of ['assembly.step', 'BRACKET.STP']) {
  test(`${fileName} remains manual work and never blocks normal print jobs or requests an orientation`, async (t) => {
    const f = fixture(t);
    const cad = { id: 2, sourceType: 'custom', customFileName: fileName, customFileUrl: 'https://drive.google.com/file/d/cad-file/view', quantity: 10, stageKey: 'needs_printed' };
    assert.deepEqual(clean(f.service.getPrintQueueOrientationKeys([cad])), []);
    const result = await f.prepare([item('A', 1), cad]);
    assert.equal(result.manifest.queueItemCount, 1); assert.equal(result.manifest.modelInstanceCount, 1);
    assert.deepEqual(clean(result.manifest.queueItemIds), [1]);
    assert.deepEqual(clean(result.manifest.skippedCustomItems), []);
    assert.deepEqual(clean(result.manifest.missingFiles), []);
  });
}


test('metadata preflight checks every available, missing and unoriented model without touching PreForm or downloading bytes', async t => {
  const f = fixture(t);
  const check = await f.service.getPreformBuildPreflight({ items: [item('A'), item('B'), item('MISSING')],
    settings: { partOrientations: { A: saved(file('A')) } } });
  assert.equal(check.checkedCount, 3);
  assert.equal(check.readyCount, 1);
  assert.equal(check.missingFiles[0].sku, 'MISSING');
  assert.equal(check.orientationRequired[0].sku, 'B');
  assert.equal(f.preformCalls().length, 0);
  assert.equal(f.mediaCalls().length, 0);
});

test('a newly available unoriented model blocks all downloading and PreForm work after a missing-file check', async t => {
  const files = [file('A')], f = fixture(t, { files });
  const items = [item('A'), item('B')];
  const settings = await approvedMissingSettings(f, items);
  files.push(file('B'));
  await assert.rejects(f.prepare(items, settings), error => {
    assert.equal(error.code, 'PRINT_ORIENTATION_REQUIRED');
    assert.equal(error.orientationRequired[0].sku, 'B');
    return true;
  });
  assert.equal(f.mediaCalls().length, 0);
  assert.equal(f.preformCalls().length, 0);
});

test('a media download failure stops before PreForm and can only be skipped by explicit consent for that file snapshot', async t => {
  const f = fixture(t, { failDownload: 'file-B' });
  const items = [item('A'), item('B')];
  const checked = await f.service.getPreformBuildPreflight({ items, settings: f.settings });
  let decision;
  await assert.rejects(f.prepare(items, { filePreflight: { fingerprint: checked.fingerprint, entries: checked.entries } }), error => {
    assert.equal(error.code, 'PREFORM_FILES_CONFIRMATION_REQUIRED');
    assert.equal(error.preflight.fingerprint, checked.fingerprint);
    assert.equal(error.preflight.missingFiles[0].sku, 'B');
    decision = error.preflight;
    return true;
  });
  assert.equal(f.preformCalls().length, 0);
  const failedDownloads = f.mediaCalls().filter(call => call.path.endsWith('/file-B')).length;
  const result = await f.prepare(items, { filePreflight: { fingerprint: checked.fingerprint, entries: checked.entries,
    allowedMissingKeys: decision.missingFiles.map(part => part.key) } });
  assert.equal(result.manifest.parts.length, 1);
  assert.equal(result.manifest.parts[0].sku, 'A');
  assert.equal(result.manifest.missingFiles[0].sku, 'B');
  assert.equal(f.mediaCalls().filter(call => call.path.endsWith('/file-B')).length, failedDownloads, 'explicitly skipped unavailable bytes are not fetched again');
});

test('consent to a missing model never permits a different model download failure', async t => {
  const f = fixture(t, { files: [file('B')], failDownload: 'file-B' });
  const items = [item('MISSING'), item('B')];
  const settings = await approvedMissingSettings(f, items);
  await assert.rejects(f.prepare(items, settings), error => {
    assert.equal(error.code, 'PREFORM_FILES_CONFIRMATION_REQUIRED');
    assert.ok(error.preflight.missingFiles.some(part => part.sku === 'B'));
    return true;
  });
  assert.equal(f.preformCalls().length, 0);
});


test('a saved cached part never hides a fresh pending quantity of the same SKU during file checks', async t => {
  const f = fixture(t, { files: [file('A', { modifiedTime: 'new-version' })] });
  const check = await f.service.getPreformBuildPreflight({ parts: [
    { sku: 'A', quantity: 1, sourceType: 'catalog', _preflightSaved: true, localPath: '/cached/A.stl',
      driveFileId: 'file-A', driveFileName: 'A.stl', driveModifiedTime: 'old-version', orientation: zero },
    { sku: 'A', quantity: 2, sourceType: 'catalog' },
  ], settings: { partOrientations: {} } });
  assert.equal(check.checkedCount, 2);
  assert.equal(check.readyCount, 1);
  assert.equal(check.orientationRequired[0].sku, 'A');
  assert.equal(check.orientationRequired[0].driveFile.modifiedTime, 'new-version');
  assert.ok(check.entries.find(entry => entry.key.startsWith('SAVED:')));
  assert.equal(f.preformCalls().length, 0);
  assert.equal(f.mediaCalls().length, 0);
});
