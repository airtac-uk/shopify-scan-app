const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const Database = require('better-sqlite3');
const { createPreformProjectStore, getBuildReadiness, getReleasedQueueItemIds } = require('../preformProjects');
const { createPreformProjectRouter, serializePreformProject } = require('../preformProjectRoutes');
const { preformDownloadName } = require('../preformBuildNames');
const source = fs.readFileSync(path.join(__dirname, '../preformBuildService.js'), 'utf8');
const clone = (value) => JSON.parse(JSON.stringify(value));
const dimensions = { x: 165, y: 165, z: 300 };
const pose = { x: 0, y: 0, z: 0 };
const card = (id, sku = 'A', quantity = 1) => ({ id, sku, quantity, sourceType: 'catalog', stageKey: 'needs_printed', childItems: [] });

function fixture(t, { capacity = 3, builds = [['A']], queueItems = [card(1)], failPack = false, failFill = false, mutateFill = (result) => result, rejectExport = () => null, onSceneRead = () => {}, capacityMode = false, materialVolumePerModel, interferences } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'saved-preform-test-'));
  const db = new Database(':memory:');
  t.after(() => { db.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  db.exec(`CREATE TABLE print_queue_items (
    id INTEGER PRIMARY KEY AUTOINCREMENT, shop TEXT, queueKey TEXT DEFAULT 'sls', sourceType TEXT DEFAULT 'catalog',
    sku TEXT, rootSku TEXT, parentSku TEXT, title TEXT, typeRaw TEXT, location TEXT, quantity INTEGER, rsq INTEGER,
    stageKey TEXT, childItemsJson TEXT, customFileName TEXT, customFileUrl TEXT, notes TEXT, createdBy TEXT,
    createdAt TEXT, updatedAt TEXT, completedAt TEXT, putAwayAt TEXT, removedAt TEXT, removedBy TEXT,
    isRework INTEGER NOT NULL DEFAULT 0
  )`);
  const insertCard = (item) => db.prepare(`INSERT INTO print_queue_items
    (shop, id, stageKey, sku, quantity, childItemsJson) VALUES (?, ?, ?, ?, ?, ?)`)
    .run('shop-a', item.id, item.stageKey, item.sku, item.quantity, JSON.stringify(item.childItems || []));
  queueItems.forEach(insertCard);
  // Keep generated overstock IDs separate from the explicit incoming-card IDs
  // used later in these preparation scenarios.
  db.prepare("UPDATE sqlite_sequence SET seq = 1000 WHERE name = 'print_queue_items'").run();
  const store = createPreformProjectStore(db);
  const calls = [];
  const scenes = new Map();
  let sequence = 0;
  const files = ['A', 'B', 'SMALL'].map((sku) => ({ id: `file-${sku}`, name: `${sku}.stl`, modifiedTime: 'v1' }));
  const modelFile = path.join(dir, 'input.stl');
  fs.writeFileSync(modelFile, 'solid fixture\nendsolid fixture');
  const sceneModels = builds.map((skus, index) => skus.map((sku, n) => ({
    id: `original-${index}-${n}`, name: `${sku} ${n + 1}`, in_bounds: true,
    position: { x: 5 + n, y: 7, z: 5 }, orientation: { x: 0, y: 0, z: 0 }, scale: 1,
    bounding_box: { max_corner: { z: skus.length >= 3 ? 280 : 120 } },
  })));
  const savedBuilds = sceneModels.map((models, index) => {
    const jobs = models.map((model, n) => ({ sourceType: 'catalog', sku: builds[index][n], title: builds[index][n],
      quantity: 1, instanceName: model.name, localPath: modelFile, orientation: pose,
      driveFileId: `file-${builds[index][n]}`, queueItemIds: [queueItems[Math.min(index, queueItems.length - 1)].id] }));
    return { buildId: `sls-build-test-${index + 1}`, importedCount: jobs.length, jobs,
      packingValidation: { valid: true, version: 1, modelCount: jobs.length },
      parts: [...new Set(jobs.map((job) => job.sku))].map((sku) => ({ sku, purpose: 'queued', quantity: jobs.filter((job) => job.sku === sku).length, queueItemIds: jobs[0].queueItemIds })),
      buildHeightMm: models.length >= 3 ? 280 : 120, heightRatio: models.length >= 3 ? 280 / 300 : .4,
      massPackingDensity: models.length * .08, buildDensity: .4, buildDimensions: dimensions };
  });
  const form = path.join(dir, 'sls-build-test.form');
  fs.writeFileSync(form, JSON.stringify(sceneModels));
  const manifest = { buildId: 'sls-build-test', buildDir: dir, preformFormFilePath: form,
    sourceQueueItems: queueItems, preformBuilds: savedBuilds, missingFiles: [], skippedCustomItems: [] };
  let project = store.savePreformProjectRecord({ shop: 'shop-a', id: manifest.buildId, manifest });
  const response = (data, status = 200) => ({ ok: status < 400, status, json: async () => data, buffer: async () => Buffer.from('solid fixture\nendsolid fixture') });
  const context = vm.createContext({
    Buffer, URL, __dirname: path.join(__dirname, '..'), module: { exports: {} }, console: { info() {}, warn() {} },
    process: { env: { PREFORM_SERVER_URL: 'http://preform.fixture', GOOGLE_API_KEY: 'fixture', PREFORM_VERBOSE_LOGS: '0', PREFORM_LOG_FULL_RESPONSES: '0', PRINT_STL_DOWNLOAD_DIR: dir } },
    require: (name) => {
      if (name === './preformCaging') return require('../preformCaging');
      if (name === './preformNativeCage') return require('../preformNativeCage');
      if (name === './preformCageTopUp') return require('../preformCageTopUp');
      if (name === './preformProgress') return require('../preformProgress');
      if (name === './preformNativeValidation') return require('../preformNativeValidation');
      if (name === './preformPackingValidation') return require('../preformPackingValidation');
      if (name === './preformCagePolicy') return require('../preformCagePolicy');
      if (name === './preformPartMetrics') return require('../preformPartMetrics');
      if (name === './preformModelImporter') return require('../preformModelImporter');
      if (name === './preformCandidatePlanner') return require('../preformCandidatePlanner');
      if (name === './preformFilePreflight') return require('../preformFilePreflight');
      if (name === './preformBuildNames') return require('../preformBuildNames');
      if (name === './pickListService') return { normalizeSku: (sku) => String(sku || '').toUpperCase() };
      if (name === './printQueueService') return require('../printQueueService');
      if (name === './preformProjects') return require('../preformProjects');
      if (name !== 'node-fetch') return require(name);
      return async (url, options = {}) => {
        const target = new URL(url);
        const body = options.body ? JSON.parse(options.body) : {};
        if (target.hostname === 'www.googleapis.com') {
          if (target.searchParams.get('alt') === 'media') return response({});
          return response({ files });
        }
        calls.push({ path: target.pathname, body });
        const scene = scenes.get(body.scene_id);
        switch (target.pathname) {
          case '/v1/': return response({ version: 'fixture-3.66', api_version: '1.0.0-alpha.2' });
          case '/v1/print-setting/list/': return response({ printer_types: [{ label: 'Fuse 1+', materials: [{ label: 'Nylon 12', material_settings: [{ label: 'Default', scene_settings: { machine_type: 'FS30-1-0', material_code: 'FLP12G01', print_setting: 'DEFAULT', layer_thickness_mm: .11 } }] }] }] });
          case '/v1/scene/open/': {
            const loaded = JSON.parse(fs.readFileSync(body.file, 'utf8')).map((models) => {
              const scene_id = `scene-${++sequence}`;
              const copy = clone(models).map((model) => ({ ...model, id: `model-${++sequence}` }));
              scenes.set(scene_id, { models: copy });
              return { scene_id, new_model_ids: copy.map((model) => model.id) };
            });
            return response({ scenes: loaded });
          }
          case '/v1/scene/create/': {
            const scene_id = `scene-${++sequence}`; scenes.set(scene_id, { models: [] }); return response({ scene_id });
          }
          case '/v1/scene/model/send-to-scene/': {
            const models = scene.models.filter((model) => body.model_ids.includes(model.id));
            scene.models = scene.models.filter((model) => !body.model_ids.includes(model.id));
            scenes.get(body.target_scene_id).models.push(...models);
            return response({ modified_model_ids: body.model_ids });
          }
          case '/v1/scene/model/import/': {
            const model_id = `model-${++sequence}`;
            scene.models.push({ id: model_id, name: body.name, in_bounds: false, scale: 1,
              orientation: { x: 0, y: 0, z: 0 }, position: { x: 30, y: 30, z: 10 }, visible: true, group_id: null,
              bounding_box: { min_corner: { x: 0, y: 0, z: 0 }, max_corner: { x: 20, y: 30, z: 280 } } });
            return response({ new_models: [{ model_id }] });
          }
          case '/v1/scene/model/duplicate/': {
            assert.equal(body.count, 1);
            const source = scene.models.find(model => model.id === body.model_ids[0]);
            assert(source && !source.group_id, 'only an uncaged current-batch model may be duplicated');
            const copy = { ...clone(source), id: `model-${++sequence}` };
            scene.models.push(copy);
            return response({ results: [{ source_model_id: source.id, new_model_ids: [copy.id] }] });
          }
          case '/v1/scene/model/orient/':
            scene.models.find((model) => model.id === body.model_ids[0]).orientation = body.orientation;
            return response({ modified_model_ids: body.model_ids });
          case '/v1/scene/model/update/':
            for (const id of body.model_ids) {
              const model = scene.models.find((entry) => entry.id === id);
              if (body.name) model.name = body.name;
              if (body.lock) model.lock = body.lock;
            }
            return response({ modified_model_ids: body.model_ids });
          case '/v1/scene/model/fill-build-chamber/': {
            if (failFill) return response({ error: { code: 'OPERATION_FAILED', message: 'Synthetic fill failure' } }, 400);
            assert.equal(target.searchParams.get('async'), 'false');
            assert.equal(body.model_ids.length, 1);
            assert.equal(scene.models.length, 1, 'native fill must be isolated from the queued parts');
            assert.equal(body.fill_to_height_mm, dimensions.z);
            assert.deepEqual(body.packing_options, { model_spacing_mm: capacityMode ? 1.5 : 4, distance_from_wall_mm: capacityMode ? 8 : 5, seed: 42 });
            const template = scene.models.find((model) => model.id === body.model_ids[0]);
            const new_model_ids = [];
            const copies = Math.max(0, capacity - scene.models.length);
            for (let n = 0; n < copies; n += 1) {
              const id = `model-${++sequence}`;
              scene.models.push({ ...clone(template), id }); new_model_ids.push(id);
            }
            return response(mutateFill({ new_model_ids }, scene));
          }
          case '/v1/scene/model/auto-pack/': {
            if (failPack) return response({ error: { code: 'OPERATION_FAILED', message: 'Synthetic packing failure' } }, 400);
            assert.equal(body.model_spacing_mm, capacityMode ? 1.5 : 4); assert.equal(body.distance_from_wall_mm, capacityMode ? 8 : 5);
            const selected = body.model_ids || scene.models.map((model) => model.id);
            const fixed = scene.models.filter((model) => !selected.includes(model.id)).length;
            const requested = scene.models.filter((model) => selected.includes(model.id));
            requested.forEach((model, index) => {
              model.in_bounds = index < Math.max(0, capacity - fixed);
              model.position = { x: 30 + scene.models.indexOf(model), y: 30, z: 10 };
            });
            return response({ packed_model_ids: requested.filter((model) => model.in_bounds).map((model) => model.id), unpacked_model_ids: requested.filter((model) => !model.in_bounds).map((model) => model.id) });
          }
          case '/v1/scene/get/': onSceneRead(scene); return response(clone({ ...scene, build_volume: { dimensions_mm: dimensions },
            scene_settings: { machine_type: 'FS30-1-0', material_code: 'FLP12G01', print_setting: 'DEFAULT', layer_thickness_mm: '0.11' },
            material_usage: { total_sintered_powder_ml: materialVolumePerModel == null ? (scene.models.length ? 12 : 0) : scene.models.length * materialVolumePerModel,
              total_sintered_powder_kg: scene.models.length * .012,
              mass_packing_density: scene.models.length * .08, volume_packing_density: .4 } }));
          case '/v1/scene/model/validate/in-bounds/':
            return response({ all_in_bounds: true, per_model_results: Object.fromEntries(body.model_ids.map(id => [id, { in_bounds: true }])) });
          case '/v1/scene/model/validate/interferences/':
            return response({ model_ids: interferences ? interferences(body, scene) : body.collision_offset_mm === 0 && scene.groups?.length
              ? [[scene.groups[0].id, scene.models[0].id]] : [] });
          case '/v1/scene/model/delete/': scene.models = scene.models.filter((model) => !body.model_ids.includes(model.id)); return response({});
          case '/v1/scene/model/export/': {
            const error = rejectExport(body);
            if (error) return response({ error }, 422);
            const output = path.join(body.folder_path, `${body.scene_id}${body.filename_postfix}.stl`);
            fs.writeFileSync(output, 'solid preview\nendsolid preview'); return response({ exported_files: [output] });
          }
          case '/v1/scene/save/':
            fs.writeFileSync(body.file, JSON.stringify(body.scene_ids.map((id) => scenes.get(id).models)));
            return response({});
          case '/v1/scene/delete/': scenes.delete(body.scene_id); return response({});
          default: throw new Error(`Unexpected call ${target.pathname}`);
        }
      };
    },
  });
  vm.runInContext(source, context);
  const settings = { partOrientations: Object.fromEntries(files.map((file) => [file.name.replace('.stl', ''), { orientation: pose, driveFileId: file.id, driveModifiedTime: file.modifiedTime }])) };
  const act = async (operation, extra = {}) => {
    if (extra.project) project = extra.project;
    const result = await context.module.exports.updateSavedPreformProject({ project, sceneKey: project.manifest.preformBuilds[0].buildId, operation, settings, ...extra });
    project = store.savePreformProjectRecord({ shop: 'shop-a', id: project.id, expectedRevision: project.revision, manifest: result.manifest });
    return { ...result, project };
  };
  const estimateCapacity = (scene, job = {}) => vm.runInContext('estimatePreformCageFillCapacity', context)({
    scene, job: { ...savedBuilds[0].jobs[0], purpose: 'overstock', requiresCage: true, ...job },
    packingConfig: { modelSpacingMm: 4, wallSpacingMm: 5 },
  });
  const fillIsolated = (sceneId, modelId) => vm.runInContext('fillIsolatedPreformCopies', context)({
    sceneId, job: { modelId }, packingConfig: { modelSpacingMm: 4, wallSpacingMm: 5 }, fillToHeightMm: dimensions.z,
  });
  return { db, dir, store, calls, scenes, settings, manifest, form, act, insertCard, estimateCapacity, fillIsolated, service: context.module.exports, get project() { return project; } };
}

test('release needs 90% height and 20% mass packing density; 30% is ideal rather than mandatory', () => {
  assert.equal(getBuildReadiness({ heightRatio: .899, massPackingDensity: .3 }).eligible, false);
  assert.equal(getBuildReadiness({ heightRatio: .9, massPackingDensity: .199 }).eligible, false);
  assert.equal(getBuildReadiness({ heightRatio: .9, massPackingDensity: .2 }).eligible, true);
  assert.equal(getBuildReadiness({ heightRatio: .9, massPackingDensity: .2, buildDensity: .8 }).density, .2);
  assert.equal(getBuildReadiness({}).eligible, false);
});

test('open builds persist and reserve queue cards against duplicate preparation and edits', (t) => {
  const f = fixture(t);
  assert.equal(f.store.getPrintBuildReservations({ shop: 'shop-a' })[1].projectId, 'sls-build-test');
  assert.throws(() => f.store.assertPrintQueueItemUnreserved({ shop: 'shop-a', id: 1 }), /saved in build/);
  assert.throws(() => f.store.savePreformProjectRecord({ shop: 'shop-a', id: 'second-build', manifest: f.manifest }), /already saved/);
  const reloaded = createPreformProjectStore(f.db);
  assert.equal(reloaded.listPreformProjects({ shop: 'shop-a' })[0].builds[0].state, 'open');
  assert.equal(reloaded.getPreformProject({ shop: 'another-shop', id: f.project.id }), null);
});

test('component selection metadata follows only the current reserved source snapshot and survives approval without mutating queue quantities', t => {
  const source = { ...card(1), childItems: [{ sku: 'B', quantity: 4, preformBuildExcluded: false },
    { sku: 'SMALL', quantity: 6, preformBuildExcluded: true }] };
  const f = fixture(t, { queueItems: [source] });
  const plainChildren = source.childItems.map(({ preformBuildExcluded, ...child }) => child);
  f.db.prepare('UPDATE print_queue_items SET childItemsJson=? WHERE shop=? AND id=?').run(JSON.stringify(plainChildren), 'shop-a', 1);
  const expected = { projectId: f.project.id, childItems: [{ index: 0, sku: 'B', preformBuildExcluded: false },
    { index: 1, sku: 'SMALL', preformBuildExcluded: true }] };
  assert.deepEqual(f.store.getPreformQueueItemComponentSelection({ shop: 'shop-a', id: 1 }), expected);
  assert.deepEqual(f.store.getPreformQueueItemComponentSelections({ shop: 'shop-a' }), { 1: expected });
  assert.equal(f.store.getPreformQueueItemComponentSelection({ shop: 'other-shop', id: 1 }), null);
  assert.deepEqual(f.store.getPreformQueueItemComponentSelections({ shop: 'other-shop' }), {});
  const approved = f.store.approvePreformProject({ shop: 'shop-a', id: f.project.id, expectedRevision: f.project.revision, userId: 'Alex' });
  assert.deepEqual(f.store.getPreformQueueItemComponentSelection({ shop: 'shop-a', id: 1 }), expected);
  assert.deepEqual(JSON.parse(f.db.prepare('SELECT childItemsJson FROM print_queue_items WHERE id=?').get(1).childItemsJson), plainChildren);
  const restarted = createPreformProjectStore(f.db);
  assert.deepEqual(restarted.getPreformQueueItemComponentSelection({ shop: 'shop-a', id: 1 }), expected);
  restarted.returnPreformProjectToQueue({ shop: 'shop-a', id: approved.id, expectedRevision: approved.revision, userId: 'Alex' });
  assert.equal(restarted.getPreformQueueItemComponentSelection({ shop: 'shop-a', id: 1 }), null);
  assert.deepEqual(restarted.getPreformQueueItemComponentSelections({ shop: 'shop-a' }), {});
});

test('legacy projects without explicit child selection return no component exclusions', t => {
  const f = fixture(t, { queueItems: [{ ...card(1), childItems: [{ sku: 'B', quantity: 4 }] }] });
  assert.equal(f.store.getPreformQueueItemComponentSelection({ shop: 'shop-a', id: 1 }), null);
  assert.deepEqual(f.store.getPreformQueueItemComponentSelections({ shop: 'shop-a' }), {});
});

test('component selection lookup exposes partial and zero quantities while retaining the original saved source signature', t => {
  const source = { ...card(1), childItems: [{ sku: 'B', quantity: 4, preformBuildQuantity: 2, preformBuildExcluded: false },
    { sku: 'SMALL', quantity: 6, preformBuildQuantity: 0, preformBuildExcluded: true }] };
  const f = fixture(t, { queueItems: [source] });
  const original = source.childItems.map(({ preformBuildExcluded, preformBuildQuantity, ...child }) => child);
  f.db.prepare('UPDATE print_queue_items SET childItemsJson=? WHERE shop=? AND id=?').run(JSON.stringify(original), 'shop-a', 1);
  const snapshot = f.store.getPreformProject({ shop: 'shop-a', id: f.project.id });
  const saved = f.store.savePreformProjectRecord({ shop: 'shop-a', id: snapshot.id,
    manifest: snapshot.manifest, expectedRevision: snapshot.revision });
  const expected = { projectId: saved.id, childItems: [{ index: 0, sku: 'B', preformBuildQuantity: 2, preformBuildExcluded: false },
    { index: 1, sku: 'SMALL', preformBuildQuantity: 0, preformBuildExcluded: true }] };
  assert.deepEqual(f.store.getPreformQueueItemComponentSelection({ shop: 'shop-a', id: 1 }), expected);
  assert.deepEqual(f.store.getPreformQueueItemComponentSelections({ shop: 'shop-a' }), { 1: expected });
  assert.equal(saved.manifest.sourceQueueItems[0].childItems[0].quantity, 4);
  assert.deepEqual(JSON.parse(f.db.prepare('SELECT childItemsJson FROM print_queue_items WHERE id=1').get().childItemsJson), original);
});

test('a partial build cannot be released or downloaded as ready', async (t) => {
  const f = fixture(t);
  await assert.rejects(f.act('release'), /90% height and 20%/);
  assert.equal(f.project.revision, 1);
  assert.equal(f.scenes.size, 0);
  assert.equal(f.db.prepare('SELECT stageKey FROM print_queue_items').get().stageKey, 'needs_printed');
  assert.equal(serializePreformProject(f.project).exportUrl, null);
});

test('release checks retained scenes too and refuses a different scene whose cage physically intersects its contents', async t => {
  const f = fixture(t, { builds: [['A', 'A', 'A'], ['B', 'B', 'B']], queueItems: [card(1, 'A', 3), card(2, 'B', 3)],
    onSceneRead(scene) {
      if (scene.models[0]?.name.startsWith('B ')) {
        scene.groups = [{ id: 'retained-cage', type: 'CAGE', name: 'Retained cage', model_ids: [scene.models[0].id] }];
        scene.models[0].group_id = 'retained-cage';
      }
    },
  });
  // Simulate a previously released scene saved by an older worker, before
  // native frame validation existed. It must not slip into the next export.
  f.project.manifest.preformBuilds[1].releasedAt = '2026-12-14T10:00:00Z';
  f.db.prepare('UPDATE preform_projects SET manifestJson = ? WHERE id = ?')
    .run(JSON.stringify(f.project.manifest), f.project.id);
  f.db.prepare("UPDATE print_queue_items SET stageKey = 'in_build' WHERE id = 2").run();
  const stages = f.db.prepare('SELECT id,stageKey FROM print_queue_items ORDER BY id').all();
  const before = fs.readFileSync(f.form);
  await assert.rejects(f.act('release'), error => {
    assert.equal(error.code, 'PREFORM_PACKING_INVALID');
    assert.match(error.buildDiagnostics.filename, /^WARNING-REVIEW-ONLY-/);
    assert.equal(JSON.parse(fs.readFileSync(error.buildDiagnostics.formFilePath)).length, 2);
    return true;
  });
  assert.equal(f.project.revision, 1);
  assert.deepEqual(f.db.prepare('SELECT id,stageKey FROM print_queue_items ORDER BY id').all(), stages);
  assert.deepEqual(fs.readFileSync(f.form), before);
  assert.equal(f.calls.filter(call => call.path === '/v1/scene/save/').length, 1);
});

test('overstock fills available space while existing parts stay fixed, and non-fitting quantities stay out', async (t) => {
  const f = fixture(t);
  const before = fs.readFileSync(f.form, 'utf8');
  const result = await f.act('overstock', { parts: [{ sku: 'B', quantity: 5 }] });
  assert.equal(result.addedCount, 2);
  assert.equal(result.notFitCount, 3);
  assert.equal(result.notFitParts[0].quantity, 3);
  assert.equal(getBuildReadiness(result.manifest.preformBuilds[0]).eligible, true);
  const models = JSON.parse(fs.readFileSync(result.manifest.preformFormFilePath, 'utf8'))[0];
  assert.equal(models.length, 3);
  assert.deepEqual(models.find((model) => model.name === 'A 1').position, { x: 5, y: 7, z: 5 });
  assert.equal(fs.readFileSync(f.form, 'utf8'), before, 'previous checkpoint stays intact');
  assert.deepEqual(clone(result.manifest.preformBuilds[0].parts.map((part) => [part.sku, part.purpose, part.quantity])), [['A', 'queued', 1], ['B', 'overstock', 2]]);
  assert.ok(result.manifest.preformBuilds[0].previews.queued);
  assert.ok(result.manifest.preformBuilds[0].previews.overstock);
  assert.equal(f.scenes.size, 0);
  const stockCard = f.db.prepare("SELECT quantity, childItemsJson, sourceType FROM print_queue_items WHERE sku = 'B'").get();
  assert.deepEqual(stockCard, { quantity: 2, childItemsJson: '[]', sourceType: 'catalog' });
});

test('top-ups pack all additions together while leaving existing parts fixed', async (t) => {
  const f = fixture(t);
  const before = JSON.parse(fs.readFileSync(f.form, 'utf8'))[0][0];
  const result = await f.act('overstock', { parts: [{ sku: 'B', quantity: 2 }, { sku: 'A', quantity: 2 }] });
  assert.deepEqual(clone(result.acceptedParts).map((part) => [part.sku, part.quantity]), [['B', 2]]);
  assert.deepEqual(clone(result.notFitParts).map((part) => [part.sku, part.quantity]), [['A', 2]]);
  const models = JSON.parse(fs.readFileSync(result.manifest.preformFormFilePath, 'utf8'))[0];
  assert.deepEqual(models.find((model) => model.name === before.name).position, before.position);
  assert.equal(models.length, 3);
  const packs = f.calls.filter((call) => call.path === '/v1/scene/model/auto-pack/');
  assert.equal(packs.length, 1);
  assert.equal(packs[0].body.model_ids.length, 4);
  assert.equal(f.scenes.size, 0);
});

test('quantity-free overstock uses native fill, keeps existing parts fixed and saves the actual copy count', async (t) => {
  const f = fixture(t, { capacity: 8 });
  const original = fs.readFileSync(f.form, 'utf8');
  const result = await f.act('overstock', { parts: [{ sku: 'B', fillRemaining: true }] });
  assert.equal(result.addedCount, 7);
  assert.equal(result.manifest.preformBuilds[0].jobs.length, 8);
  assert.deepEqual(clone(result.acceptedParts.map((part) => [part.sku, part.quantity])), [['B', 7]]);
  assert.equal(result.notFitCount, 0);
  assert.equal(f.calls.filter((call) => call.path === '/v1/scene/model/import/').length, 1, 'import only a seed; PreForm determines the copy count');
  assert.equal(f.calls.filter((call) => call.path === '/v1/scene/model/fill-build-chamber/').length, 1);
  const models = JSON.parse(fs.readFileSync(result.manifest.preformFormFilePath, 'utf8'))[0];
  assert.equal(new Set(models.map((model) => model.name)).size, 8);
  assert.deepEqual(models.find((model) => model.name === 'A 1').position, { x: 5, y: 7, z: 5 });
  assert.ok(result.manifest.preformBuilds[0].jobs.every((job) => !job.fillRemaining));
  assert.equal(fs.readFileSync(f.form, 'utf8'), original);
  const repacked = await f.act('repack');
  assert.equal(repacked.manifest.preformBuilds[0].jobs.length, 8);
  assert.equal(f.scenes.size, 0);
});

test('fixed overstock quantities are packed before filling the remaining space', async (t) => {
  const f = fixture(t, { capacity: 6 });
  const result = await f.act('overstock', { parts: [{ sku: 'B', quantity: 2 }, { sku: 'SMALL', fillRemaining: true }] });
  assert.deepEqual(clone(result.acceptedParts.map((part) => [part.sku, part.quantity])), [['B', 2], ['SMALL', 3]]);
  assert.equal(result.addedCount, 5);
  const packs = f.calls.filter((call) => call.path === '/v1/scene/model/auto-pack/');
  assert.deepEqual(packs.slice(0, 2).map((call) => call.body.model_ids.length), [2, 1]);
});

test('a filler with only room for its first copy still succeeds without guessing a quantity', async (t) => {
  const f = fixture(t, { capacity: 2 });
  const result = await f.act('overstock', { parts: [{ sku: 'B', fillRemaining: true }] });
  assert.equal(result.addedCount, 1);
});

test('a full build cannot accept a filler and leaves the saved checkpoint unchanged', async (t) => {
  const f = fixture(t, { capacity: 1 });
  const original = fs.readFileSync(f.form, 'utf8');
  await assert.rejects(f.act('overstock', { parts: [{ sku: 'B', fillRemaining: true }] }), /None of the suggested parts fit/);
  assert.equal(f.project.revision, 1);
  assert.equal(fs.readFileSync(f.form, 'utf8'), original);
  assert.equal(f.calls.some((call) => call.path === '/v1/scene/model/fill-build-chamber/'), false);
  assert.equal(f.scenes.size, 0);
});

for (const [label, options] of [
  ['fill API failure', { failFill: true }],
  ['missing copy accounting', { mutateFill: () => ({ new_model_ids: [] }) }],
  ['duplicate copy IDs', { mutateFill: (result) => ({ new_model_ids: [result.new_model_ids[0], result.new_model_ids[0]] }) }],
  ['a copy with the wrong geometry', { mutateFill: (result, scene) => { scene.models[1].raw_mesh_hash = 'wrong-part'; return result; } }],
]) {
  test(`${label} cannot save a partially filled build`, async (t) => {
    const f = fixture(t, options);
    const original = fs.readFileSync(f.form, 'utf8');
    await assert.rejects(f.act('overstock', { parts: [{ sku: 'B', fillRemaining: true }] }));
    assert.equal(f.project.revision, 1);
    assert.equal(fs.readFileSync(f.form, 'utf8'), original);
    assert.equal(f.scenes.size, 0);
  });
}

test('fill mode still rejects missing files and missing saved STL orientations before opening a project', async (t) => {
  const f = fixture(t);
  await assert.rejects(f.act('overstock', { parts: [{ sku: 'MISSING', fillRemaining: true }] }), { code: 'PREFORM_FILES_CONFIRMATION_REQUIRED' });
  await assert.rejects(f.act('overstock', { parts: [{ sku: 'B', fillRemaining: true }], settings: { partOrientations: {} } }), { code: 'PRINT_ORIENTATION_REQUIRED' });
  assert.equal(f.calls.length, 0);
});

const capacityScene = (volume = 0) => ({
  scene_settings: { machine_type: 'FS30-1-0', material_code: 'FLP12G01', print_setting: 'DEFAULT', layer_thickness_mm: '.11' },
  build_volume: { dimensions_mm: dimensions }, material_usage: { total_sintered_powder_ml: volume },
});

test('cage fill measures one isolated native capacity and accounts for saved solid volume without exporting previews', async t => {
  const f = fixture(t, { capacity: 10, capacityMode: true, materialVolumePerModel: 12 });
  const before = fs.readFileSync(f.form);
  const result = await f.estimateCapacity(capacityScene(36), { orientation: { x: 15, y: 25, z: 0 } });
  assert.deepEqual(clone(result), { count: 7, capped: false });
  assert.equal(f.calls.filter(call => call.path === '/v1/scene/model/import/').length, 1);
  assert.equal(f.calls.filter(call => call.path === '/v1/scene/model/fill-build-chamber/').length, 1);
  const packs = f.calls.filter(call => call.path === '/v1/scene/model/auto-pack/');
  assert.equal(packs.length, 1, 'pack only the saved-pose seed; native fill determines capacity');
  assert.equal(packs[0].body.model_ids.length, 1);
  assert.equal(packs[0].body.model_spacing_mm, 1.5);
  assert.equal(packs[0].body.distance_from_wall_mm, 8, 'reserve cage walls and inner clearance');
  const orientation = f.calls.find(call => call.path === '/v1/scene/model/orient/');
  assert(orientation?.body.orientation?.linear, 'capacity seed retains the saved tilted orientation');
  assert.notDeepEqual(orientation.body.orientation.linear, [[1, 0, 0], [0, 1, 0], [0, 0, 1]]);
  assert.equal(f.calls.some(call => ['/v1/scene/open/', '/v1/scene/save/', '/v1/scene/model/export/', '/v1/scene/model/cage/'].includes(call.path)), false);
  assert.equal(f.scenes.size, 0, 'measurement copies never become saved build contents');
  assert.equal(f.project.revision, 1);
  assert.deepEqual(fs.readFileSync(f.form), before);
});

test('native cage capacity uses the actual count and caps large estimates at the operator limit', async t => {
  for (const [capacity, expected] of [[1, { count: 1, capped: false }], [19, { count: 19, capped: false }], [1200, { count: 1000, capped: true }]]) {
    const f = fixture(t, { capacity, capacityMode: true, materialVolumePerModel: 12 });
    assert.deepEqual(clone(await f.estimateCapacity(capacityScene())), expected);
    assert.equal(f.calls.filter(call => call.path === '/v1/scene/model/fill-build-chamber/').length, 1);
    assert.equal(f.scenes.size, 0);
  }
});

test('an unplaceable capacity seed never invokes fill or changes the saved project', async t => {
  const f = fixture(t, { capacity: 0, capacityMode: true });
  const before = fs.readFileSync(f.form);
  assert.deepEqual(clone(await f.estimateCapacity(capacityScene())), { count: 0, capped: false });
  assert.equal(f.calls.some(call => call.path === '/v1/scene/model/fill-build-chamber/'), false);
  assert.equal(f.scenes.size, 0);
  assert.equal(f.project.revision, 1);
  assert.deepEqual(fs.readFileSync(f.form), before);
});

for (const [label, options] of [
  ['native fill fails', { failFill: true }],
  ['a new ID is not a string', { mutateFill: () => ({ new_model_ids: [42] }) }],
  ['the seed ID is reported as a new copy', { mutateFill: (result, scene) => ({ new_model_ids: [scene.models[0].id] }) }],
  ['a copy has different geometry', { mutateFill: (result, scene) => { scene.models[1].raw_mesh_hash = 'different'; return result; } }],
  ['a copy loses its orientation lock', { mutateFill: (result, scene) => { scene.models[1].lock = 'FREE'; return result; } }],
  ['a copy is unexpectedly grouped', { mutateFill: (result, scene) => { scene.models[1].group_id = 'unexpected-cage'; return result; } }],
  ['a group is unexpectedly created', { mutateFill: (result, scene) => { scene.groups = [{ id: 'unexpected-cage', type: 'CAGE', model_ids: scene.models.map(model => model.id) }]; return result; } }],
  ['a copy is not accounted for', { mutateFill: () => ({ new_model_ids: [] }) }],
]) {
  test(`cage capacity failure cleans temporary scenes and preserves the saved FORM when ${label}`, async t => {
    const f = fixture(t, { capacity: 4, capacityMode: true, ...options });
    const before = fs.readFileSync(f.form);
    await assert.rejects(f.estimateCapacity(capacityScene()));
    assert.equal(f.scenes.size, 0);
    assert.equal(f.project.revision, 1);
    assert.deepEqual(fs.readFileSync(f.form), before);
    assert.equal(f.calls.some(call => ['/v1/scene/save/', '/v1/scene/model/export/'].includes(call.path)), false);
  });
}

test('native fill refuses multiple models or cage contents before calling the duplicating endpoint', async t => {
  const f = fixture(t);
  for (const contents of [
    { models: [{ id: 'seed' }, { id: 'queued' }] },
    { models: [{ id: 'seed', group_id: 'cage' }] },
    { models: [{ id: 'seed' }], groups: [{ id: 'cage', type: 'CAGE', model_ids: ['seed'] }] },
  ]) {
    f.scenes.set('isolated-test', contents);
    await assert.rejects(f.fillIsolated('isolated-test', 'seed'), /isolated overstock model/);
  }
  assert.equal(f.calls.some(call => call.path === '/v1/scene/model/fill-build-chamber/'), false);
  f.scenes.delete('isolated-test');
});

function withSavedCage(t, options = {}) {
  const cageName = 'A x1';
  const cageSettings = { holeSizeMm: 2, modelSpacingMm: 1.5, barThicknessMm: 1.5,
    barWidthMm: 1.5, distanceToCageMm: 1.5, label: cageName, embossedLabel: true };
  const f = fixture(t, { capacity: 8, interferences: () => [], ...options,
    onSceneRead(scene) {
      const member = scene.models.find(model => model.name === 'A 1');
      if (member) {
        member.group_id = 'saved-cage';
        member.lock = 'LOCKED_XY_ROTATION_FREE_TRANSLATION';
        scene.groups = [{ id: 'saved-cage', type: 'CAGE', name: cageName, model_ids: [member.id],
          lock: 'LOCKED_XY_ROTATION_FREE_TRANSLATION' }];
      }
    },
  });
  Object.assign(f.project.manifest.preformBuilds[0].jobs[0], { requiresCage: true, cageName, cageSettings });
  return { ...f, cageName, cageSettings };
}

test('ordinary native fill in a build with saved cages retains those cages without rebuilding their parts', async t => {
  const f = withSavedCage(t);
  const before = fs.readFileSync(f.form);
  const result = await f.act('overstock', { parts: [{ sku: 'B', fillRemaining: true }] });
  assert.equal(result.addedCount, 7);
  assert.equal(result.layoutRepacked, false);
  assert.equal(f.calls.filter(call => call.path === '/v1/scene/model/import/').length, 1, 'import only the new filler, never the saved cage contents');
  assert.equal(f.calls.filter(call => call.path === '/v1/scene/model/fill-build-chamber/').length, 1);
  assert.equal(f.calls.some(call => call.path === '/v1/scene/model/cage/'), false);
  assert.equal(f.calls.filter(call => call.path === '/v1/scene/create/').length, 1, 'the only temporary scene isolates native fill');
  assert.equal(f.calls.filter(call => call.path === '/v1/scene/open/').length, 1, 'open the saved project once, with no cage checkpoints or candidate rebuilds');
  const build = result.manifest.preformBuilds[0];
  const original = build.jobs.find(job => job.sku === 'A');
  assert.equal(original.requiresCage, true);
  assert.equal(original.cageName, f.cageName);
  assert.deepEqual(clone(original.cageSettings), f.cageSettings);
  assert.equal(build.cageCount, 1);
  assert.equal(build.cages[0].quantity, 1);
  assert.equal(build.packingValidation.valid, true);
  assert.equal(build.packingValidation.version, 2);
  assert.ok(build.packingValidation.checks.includes('cage-frame-clearance'));
  const storedModels = JSON.parse(fs.readFileSync(result.manifest.preformFormFilePath, 'utf8'))[0];
  assert.deepEqual(storedModels.find(model => model.name === 'A 1').position, { x: 5, y: 7, z: 5 });
  assert.equal(storedModels.find(model => model.name === 'A 1').group_id, 'saved-cage');
  assert.deepEqual(fs.readFileSync(f.form), before);
  assert.equal(f.scenes.size, 0);
});

test('fixed ordinary overstock packs around saved cages without recreating the complete scene', async t => {
  const f = withSavedCage(t);
  const result = await f.act('overstock', { parts: [{ sku: 'B', quantity: 2 }] });
  assert.equal(result.addedCount, 2);
  assert.equal(result.layoutRepacked, false);
  assert.equal(f.calls.filter(call => call.path === '/v1/scene/model/import/').length, 1);
  assert.equal(f.calls.filter(call => call.path === '/v1/scene/model/duplicate/').length, 1);
  assert.equal(f.calls.some(call => ['/v1/scene/create/', '/v1/scene/model/cage/'].includes(call.path)), false);
  const packs = f.calls.filter(call => call.path === '/v1/scene/model/auto-pack/');
  assert.equal(packs.length, 1);
  assert.equal(packs[0].body.model_ids.length, 2, 'only incoming models are selected; the saved cage stays fixed');
  assert.equal(result.manifest.preformBuilds[0].cageCount, 1);
  assert.ok(result.manifest.preformBuilds[0].packingValidation.checks.includes('cage-frame-clearance'));
  assert.equal(f.scenes.size, 0);
});

test('ordinary cage top-up still rejects native frame collisions and preserves its saved checkpoint', async t => {
  const f = withSavedCage(t, { interferences: (body, scene) => body.collision_offset_mm === 0 && scene.groups?.length
    ? [[scene.groups[0].id, scene.models.find(model => model.name !== 'A 1').id]] : [] });
  const before = fs.readFileSync(f.form);
  await assert.rejects(f.act('overstock', { parts: [{ sku: 'B', quantity: 1 }] }), { code: 'PREFORM_PACKING_INVALID' });
  assert.equal(f.project.revision, 1);
  assert.deepEqual(fs.readFileSync(f.form), before);
  assert.equal(f.scenes.size, 0);
});

test('a CAD preview failure during overstock preserves all parts and permits native review and release', async (t) => {
  const f = fixture(t, { rejectExport: (body) => body.filename_postfix === '_overstock'
    ? { code: 'MODEL_NOT_EXPORTABLE', message: 'Models cannot be exported (imported from a CAD format)' } : null });
  const original = fs.readFileSync(f.form, 'utf8');
  const result = await f.act('overstock', { parts: [{ sku: 'B', quantity: 2 }] });
  assert.equal(result.addedCount, 2);
  assert.equal(result.manifest.preformBuilds[0].jobs.length, 3);
  assert.equal(fs.readFileSync(f.form, 'utf8'), original);
  const build = result.manifest.preformBuilds[0];
  assert.ok(build.previews.queued);
  assert.equal(build.previews.overstock, undefined);
  assert.equal(build.previewWarnings[0].purpose, 'overstock');
  const serialized = serializePreformProject(f.project);
  assert.equal(serialized.hasIssues, false);
  assert.equal(serialized.builds[0].previewWarnings[0].code, 'MODEL_NOT_EXPORTABLE');
  assert.ok(serialized.reviewDownloadUrl);
  assert.equal(serialized.builds[0].readiness.eligible, true);
  await f.act('release');
  assert.equal(JSON.parse(fs.readFileSync(f.project.manifest.exportFilePath, 'utf8'))[0].length, 3);
  assert.equal(f.db.prepare('SELECT stageKey FROM print_queue_items WHERE id = 1').get().stageKey, 'in_build');
  assert.equal(f.scenes.size, 0);
});

test('preview failures do not block repacking, and regenerated previews clear previous warnings', async (t) => {
  let fail = true;
  const f = fixture(t, { rejectExport: () => fail
    ? { code: 'MODEL_NOT_EXPORTABLE', message: 'CAD model cannot be exported' } : null });
  const result = await f.act('repack');
  assert.equal(result.manifest.preformBuilds[0].previewWarnings.length, 1);
  assert.ok(fs.existsSync(result.manifest.preformFormFilePath));
  fail = false;
  const regenerated = await f.act('repack');
  assert.deepEqual(clone(regenerated.manifest.preformBuilds[0].previewWarnings), []);
  assert.ok(regenerated.manifest.preformBuilds[0].previews.queued);
});

test('repacking applies the current Default profile instead of reusing a cached Legacy profile', async (t) => {
  const f = fixture(t);
  const project = clone(f.project);
  project.manifest.preformSceneSettings = { machine_type: 'FS30-1-0', material_code: 'FLP12G01', print_setting: 'LEGACY_V2', layer_thickness_mm: .11 };
  const result = await f.act('repack', { project });
  assert.equal(result.manifest.preformSceneSettings.print_setting, 'DEFAULT');
  assert.ok(f.calls.filter((call) => call.path === '/v1/scene/create/').every((call) => call.body.print_setting === 'DEFAULT'));
});

test('repacking an uploaded custom model never reapplies a matching catalogue SKU cage flag', async t => {
  const f = fixture(t);
  const url = 'https://drive.google.com/file/d/file-A/view';
  Object.assign(f.project.manifest.sourceQueueItems[0], { sourceType: 'custom', customFileUrl: url, customFileName: 'A.stl' });
  Object.assign(f.project.manifest.preformBuilds[0].jobs[0], { sourceType: 'custom', sku: 'A', customFileUrl: url, requiresCage: false });
  const result = await f.act('repack', { settings: { ...f.settings, cageFlags: { A: true } } });
  const [job] = result.manifest.preformBuilds[0].jobs;
  assert.equal(job.sourceType, 'custom'); assert.equal(job.sku, '');
  assert.equal(job.requiresCage, false); assert.equal(job.customFileUrl, url);
  assert.equal(job.driveFileId, 'file-A');
  assert.equal(f.calls.some(call => call.path === '/v1/scene/model/cage/'), false);
});

test('rebuilding only obsolete No-own-file warnings cleans the saved manifest without packing or changing its FORM', async t => {
  const f = fixture(t), formPath = f.project.manifest.preformFormFilePath, bytes = fs.readFileSync(formPath);
  f.project.manifest.missingFiles = [{ sourceType: 'catalog', sku: 'HIDDEN', quantity: 3 }];
  const result = await f.act('rebuild', { settings: { ...f.settings, partFileRequirements: { HIDDEN: false } } });
  assert.deepEqual(clone(result.manifest.missingFiles), []); assert.equal(result.addedCount, 0);
  assert.equal(result.createdBuildCount, 0); assert.equal(result.repackedBuildCount, 0); assert.equal(result.layoutRepacked, false);
  assert.equal(result.manifest.preformFormFilePath, formPath); assert.deepEqual(fs.readFileSync(formPath), bytes);
  assert.equal(f.calls.length, 0); assert.equal(result.project.revision, 2);
});

test('repacking retains historical packed geometry after its catalogue own-file requirement becomes No', async t => {
  const f = fixture(t);
  f.project.manifest.sourceQueueItems[0].requiresModelFile = false;
  f.project.manifest.preformBuilds[0].jobs[0].requiresModelFile = false;
  const result = await f.act('repack', { settings: { ...f.settings, partFileRequirements: { A: false } } });
  assert.equal(result.manifest.preformBuilds.reduce((sum, build) => sum + build.importedCount, 0), 1);
  assert.equal(result.manifest.preformBuilds[0].jobs[0].sku, 'A');
  assert.deepEqual(clone(f.service.getPendingPreformProjectParts(result.manifest, { partFileRequirements: { A: false } })), []);
});

test('an overstock attempt that fits nothing leaves the saved project unchanged', async (t) => {
  const f = fixture(t, { capacity: 1 });
  await assert.rejects(f.act('overstock', { parts: [{ sku: 'B', quantity: 1 }] }), /None of the suggested parts fit/);
  assert.equal(f.project.revision, 1);
  assert.equal(f.scenes.size, 0);
});

test('new overstock still requires a current saved orientation before the project is opened', async (t) => {
  const f = fixture(t);
  await assert.rejects(f.act('overstock', { parts: [{ sku: 'B', quantity: 1 }], settings: { partOrientations: {} } }), { code: 'PRINT_ORIENTATION_REQUIRED' });
  assert.equal(f.calls.length, 0);
  assert.equal(f.project.revision, 1);
});

test('removing overstock never removes queued parts with the same SKU', async (t) => {
  const f = fixture(t);
  await f.act('overstock', { parts: [{ sku: 'A', quantity: 2 }] });
  const result = await f.act('remove_overstock', { parts: [{ sku: 'A' }] });
  assert.equal(result.manifest.preformBuilds[0].importedCount, 1);
  assert.equal(result.manifest.preformBuilds[0].parts[0].purpose, 'queued');
  assert.equal(result.manifest.preformBuilds[0].previews.overstock, undefined);
});

test('incoming queued work fills the selected build and its overflow is saved in additional builds', async (t) => {
  const f = fixture(t);
  const incoming = card(2, 'B', 5); f.insertCard(incoming);
  const result = await f.act('fill_queue', { queueItems: [incoming] });
  assert.equal(result.addedCount, 2);
  assert.equal(result.createdBuildCount, 1);
  assert.deepEqual(clone(result.manifest.preformBuilds.map((build) => build.importedCount)), [3, 3]);
  const all = result.manifest.preformBuilds.flatMap((build) => build.jobs);
  assert.equal(all.filter((job) => job.sku === 'B').length, 5);
  assert.equal(new Set(all.map((job) => job.instanceName)).size, 6);
  assert.equal(Object.keys(f.store.getPrintBuildReservations({ shop: 'shop-a' })).length, 2);
  await f.act('release');
  assert.equal(f.db.prepare('SELECT stageKey FROM print_queue_items WHERE id = 1').get().stageKey, 'in_build');
  assert.equal(f.db.prepare('SELECT stageKey FROM print_queue_items WHERE id = 2').get().stageKey, 'needs_printed');
  assert.deepEqual(Object.keys(f.store.getPrintBuildReservations({ shop: 'shop-a' })), ['2']);
  const exported = JSON.parse(fs.readFileSync(f.project.manifest.exportFilePath, 'utf8'));
  assert.equal(exported.length, 1);
  assert.equal(exported[0].length, 3);
});

test('queue top-up consumes awaiting demand once and preserves priority flags on overflow builds', async t => {
  const f = fixture(t);
  const incoming = card(2, 'B', 5); f.insertCard(incoming);
  const settings = { ...f.settings, planning: { version: 1, batchSize: 4, awaiting: [{
    sku: 'B', quantity: 1, orderKey: 'a'.repeat(64), waitingSince: '2026-12-10T10:00:00Z',
  }] } };
  const result = await f.act('fill_queue', { queueItems: [incoming], settings });
  const added = result.manifest.preformBuilds.flatMap(build => build.jobs).filter(job => job.sku === 'B');
  assert.equal(added.length, 5);
  assert.equal(added.filter(job => job.planning.awaiting).length, 1,
    'surplus overflow copies must not be re-marked awaiting after the demanded copy fits the original build');
  assert.ok(added.every(job => JSON.stringify(job.queueItemIds) === '[2]'));
  assert.equal(result.manifest.preformBuilds[0].jobs.filter(job => job.planning?.awaiting).length, 1);
  assert.equal(result.manifest.preformBuilds[1].planning.awaitingCount, 0);
  assert.deepEqual(Object.keys(f.store.getPrintBuildReservations({ shop: 'shop-a' })), ['1', '2']);
  assert.ok(f.db.prepare('SELECT stageKey FROM print_queue_items').all().every(row => row.stageKey === 'needs_printed'));
  assert.equal(f.scenes.size, 0);
});

test('queue top-up does not allocate an awaiting order token already present in its saved target', async t => {
  const f = fixture(t, { builds: [['B']], queueItems: [card(1, 'B')] });
  const incoming = card(2, 'B', 2); f.insertCard(incoming);
  const orderKey = 'b'.repeat(64), waitingSince = '2026-12-10T10:00:00Z';
  const existing = clone(f.project);
  existing.manifest.preformBuilds[0].jobs[0].planning = {
    awaiting: true, awaitingOrderKeys: [orderKey], waitingSince, blockedOrderCount: 1,
  };
  const result = await f.act('fill_queue', { project: existing, queueItems: [incoming],
    settings: { ...f.settings, planning: { version: 1, batchSize: 4, awaiting: [{ sku: 'B', quantity: 1, orderKey, waitingSince }] } } });
  const jobs = result.manifest.preformBuilds.flatMap(build => build.jobs);
  assert.equal(jobs.length, 3);
  const added = jobs.filter(job => JSON.stringify(job.queueItemIds) === '[2]');
  assert.equal(added.length, 2);
  assert.ok(added.every(job => job.planning.awaiting === false),
    'an existing tagged part already covers this order token; incoming copies remain ordinary work');
  assert.equal(jobs.filter(job => job.planning?.awaiting).length, 1);
  assert.equal(f.scenes.size, 0);
});

test('missing-file rebuild does not repeat awaiting order tokens covered by retained released scenes', async t => {
  const parents = [card(1, 'B', 3), { ...card(2, 'A'), childItems: [{ sku: 'B', quantity: 2 }] }];
  const f = fixture(t, { builds: [['B', 'B', 'B'], ['A']], queueItems: parents });
  const orderKey = 'c'.repeat(64), waitingSince = '2026-12-10T10:00:00Z';
  const tagged = clone(f.project);
  tagged.manifest.preformBuilds[0].jobs[0].planning = {
    awaiting: true, awaitingOrderKeys: [orderKey], waitingSince, blockedOrderCount: 1,
  };
  await f.act('release', { project: tagged });
  const pending = clone(f.project);
  pending.manifest.missingFiles = [{ sourceType: 'catalog', sku: 'B', quantity: 2, queueItemIds: [2], reason: 'Previously missing source file' }];
  const result = await f.act('rebuild', { project: pending,
    settings: { ...f.settings, planning: { version: 1, batchSize: 4, awaiting: [{ sku: 'B', quantity: 1, orderKey, waitingSince }] } } });
  const jobs = result.manifest.preformBuilds.flatMap(build => build.jobs);
  assert.equal(jobs.length, 6);
  const recovered = jobs.filter(job => job.sku === 'B' && JSON.stringify(job.queueItemIds) === '[2]');
  assert.equal(recovered.length, 2);
  assert.ok(recovered.every(job => job.planning.awaiting === false));
  assert.equal(jobs.filter(job => job.planning?.awaiting).length, 1);
  assert.ok(result.manifest.preformBuilds[0].releasedAt);
  assert.deepEqual(f.db.prepare('SELECT stageKey FROM print_queue_items ORDER BY id').all().map(row => row.stageKey), ['in_build', 'needs_printed']);
  assert.equal(f.scenes.size, 0);
});

test('legacy repacks recover all possible parent families without guessing shared-child ownership', async t => {
  const parents = [{ ...card(1, 'A'), createdAt: '2026-12-12T10:00:00Z', childItems: [{ sku: 'SMALL', quantity: 1 }] },
    { ...card(2, 'B'), createdAt: '2026-12-11T10:00:00Z', childItems: [{ sku: 'SMALL', quantity: 1 }] }];
  const f = fixture(t, { capacity: 3, builds: [['A', 'SMALL'], ['B', 'SMALL']], queueItems: parents });
  const legacy = clone(f.project);
  legacy.manifest.preformBuilds.forEach(build => build.jobs.forEach(job => {
    delete job.planning;
    if (job.sku === 'SMALL') job.queueItemIds = [1, 2];
  }));
  const result = await f.act('repack', { project: legacy, sceneKey: '' });
  const jobs = result.manifest.preformBuilds.flatMap(build => build.jobs);
  assert.equal(jobs.length, 4);
  assert.equal(new Set(jobs.map(job => job.instanceName)).size, 4);
  for (const child of jobs.filter(job => job.sku === 'SMALL')) {
    assert.deepEqual(clone(child.queueItemIds), [1, 2]);
    assert.deepEqual(clone(child.planning.familyKeys), ['A', 'B']);
    assert.equal(child.planning.queuedAt, parents[1].createdAt);
  }
  assert.deepEqual(clone(result.manifest.sourceQueueItems), parents);
  assert.deepEqual(Object.keys(f.store.getPrintBuildReservations({ shop: 'shop-a' })), ['1', '2']);
  assert.ok(f.db.prepare('SELECT stageKey FROM print_queue_items').all().every(row => row.stageKey === 'needs_printed'));
  assert.equal(f.scenes.size, 0);
});

test('missing-file recovery subtracts existing shared-child contributions from their own source cards', async t => {
  const parents = [{ ...card(1, 'A'), childItems: [{ sku: 'SMALL', quantity: 2 }] },
    { ...card(2, 'B'), childItems: [{ sku: 'SMALL', quantity: 3 }] }];
  const f = fixture(t, { capacity: 3, builds: [['A', 'SMALL', 'SMALL'], ['B']], queueItems: parents });
  const saved = clone(f.project);
  saved.manifest.missingFiles = [{ sourceType: 'catalog', sku: 'SMALL', quantity: 3,
    queueItemIds: [2], reason: 'Previously missing source file' }];
  const result = await f.act('rebuild', { project: saved });
  const children = result.manifest.preformBuilds.flatMap(build => build.jobs).filter(job => job.sku === 'SMALL');
  assert.equal(children.length, 5);
  assert.equal(children.filter(job => JSON.stringify(job.queueItemIds) === '[1]').length, 2,
    'the first parent already owns exactly its two existing child copies');
  assert.equal(children.filter(job => JSON.stringify(job.queueItemIds) === '[2]').length, 3,
    'all three recovered copies belong to the parent whose components were missing');
  assert.equal(result.manifest.missingFiles.length, 0);
  assert.deepEqual(Object.keys(f.store.getPrintBuildReservations({ shop: 'shop-a' })), ['1', '2']);
  assert.ok(f.db.prepare('SELECT stageKey FROM print_queue_items').all().every(row => row.stageKey === 'needs_printed'));
  assert.equal(f.scenes.size, 0);
});

test('partial child recovery resumes the parent unit bundle instead of restarting its component index', async t => {
  const parent = { ...card(1, 'A', 2), childItems: [{ sku: 'SMALL', quantity: 4 }] };
  const f = fixture(t, { builds: [['A', 'A', 'SMALL', 'SMALL']], queueItems: [parent] });
  const saved = clone(f.project);
  saved.manifest.missingFiles = [{ sourceType: 'catalog', sku: 'SMALL', quantity: 2,
    queueItemIds: [1], reason: 'Two components were previously missing' }];
  const result = await f.act('rebuild', { project: saved });
  const children = result.manifest.preformBuilds.flatMap(build => build.jobs).filter(job => job.sku === 'SMALL');
  assert.equal(children.length, 4);
  const recovered = children.filter(job => job.planning?.bundleKey);
  assert.equal(recovered.length, 2);
  assert.deepEqual(clone(recovered.map(job => job.planning.bundleKey)), ['1:1', '1:1'],
    'the first parent unit already has its two components; recovered copies belong to the second unit');
  assert.equal(result.manifest.modelInstanceCount, 6);
  assert.equal(f.scenes.size, 0);
});

test('released builds cannot be changed and later releases are combined in one export', async (t) => {
  const f = fixture(t, { builds: [['A', 'A', 'A'], ['B']], queueItems: [card(1, 'A', 3), card(2, 'B')] });
  await f.act('release');
  await assert.rejects(f.act('overstock', { parts: [{ sku: 'B', quantity: 1 }] }), /released build cannot be changed/);
  const secondKey = f.project.manifest.preformBuilds[1].buildId;
  await f.act('overstock', { sceneKey: secondKey, parts: [{ sku: 'SMALL', quantity: 2 }] });
  await f.act('release', { sceneKey: secondKey });
  assert.equal(JSON.parse(fs.readFileSync(f.project.manifest.exportFilePath, 'utf8')).length, 2);
  assert.equal(f.store.listPreformProjects({ shop: 'shop-a' })[0].builds.every((build) => build.state === 'released'), true);
  assert.deepEqual(f.store.getPrintBuildReservations({ shop: 'shop-a' }), {});
  const repacked = await f.act('repack');
  assert.equal(repacked.repackedBuildCount, 2);
  assert.ok(repacked.manifest.preformBuilds.every((build) => !build.releasedAt));
  assert.equal(repacked.manifest.exportFilePath, undefined);
  assert.deepEqual(f.store.getPrintBuildReservations({ shop: 'shop-a' }), {});
});

test('repacking combines saved scenes in full packing passes without duplicating jobs or changing reservations', async (t) => {
  const source = { ...card(1, 'A', 2), childItems: [{ sku: 'B', quantity: 2 }] };
  const f = fixture(t, { capacity: 2, builds: [['A', 'B'], ['A', 'B']], queueItems: [source] });
  const original = fs.readFileSync(f.form, 'utf8');
  const reservations = f.store.getPrintBuildReservations({ shop: 'shop-a' });
  const legacy = clone(f.project);
  legacy.manifest.preformBuilds.forEach((build) => build.jobs.forEach((job) => { job.lockMode = 'LOCKED_ROTATION_FREE_TRANSLATION'; }));
  const result = await f.act('repack', { sceneKey: '', project: legacy });
  assert.equal(result.repackedBuildCount, 2);
  assert.deepEqual(clone(result.manifest.preformBuilds.map((build) => build.parts.map((part) => [part.sku, part.quantity]))), [
    [['A', 1], ['B', 1]], [['A', 1], ['B', 1]],
  ]);
  const jobs = result.manifest.preformBuilds.flatMap((build) => build.jobs);
  assert.equal(jobs.length, 4);
  assert.equal(new Set(jobs.map((job) => job.instanceName)).size, 4);
  assert.deepEqual(clone(result.manifest.sourceQueueItems), [source]);
  assert.deepEqual(f.store.getPrintBuildReservations({ shop: 'shop-a' }), reservations);
  assert.equal(f.db.prepare('SELECT stageKey FROM print_queue_items').get().stageKey, 'needs_printed');
  assert.equal(f.project.revision, 2);
  assert.notEqual(result.manifest.preformFormFilePath, f.form);
  assert.equal(fs.readFileSync(f.form, 'utf8'), original);
  assert.equal(JSON.parse(fs.readFileSync(result.manifest.preformFormFilePath, 'utf8')).flat().length, 4);
  assert.equal(result.manifest.preformPacking.grouping, 'soft-four-build-family-windows');
  assert.equal(result.manifest.preformPacking.batchSize, 4);
  assert.equal(result.manifest.preformPacking.zRotationUnlocked, true);
  assert.ok(result.manifest.preformBuilds.flatMap((build) => build.jobs).every((job) => job.lockMode === 'LOCKED_XY_ROTATION_FREE_TRANSLATION'));
  assert.ok(f.calls.filter((call) => call.path === '/v1/scene/model/update/').every((call) => call.body.lock === 'LOCKED_XY_ROTATION_FREE_TRANSLATION'));
  assert.equal(f.scenes.size, 0);
});

test('repacking keeps previously added overstock and its quantities', async (t) => {
  const f = fixture(t);
  await f.act('overstock', { parts: [{ sku: 'B', quantity: 2 }] });
  const result = await f.act('repack');
  assert.equal(result.manifest.modelInstanceCount, 3);
  assert.deepEqual(clone(result.manifest.parts).map((part) => [part.sku, part.purpose, part.quantity]), [
    ['A', 'queued', 1], ['B', 'overstock', 2],
  ]);
  assert.equal(f.db.prepare('SELECT COUNT(*) AS count FROM print_queue_items').get().count, 2);
  assert.equal(f.db.prepare("SELECT quantity FROM print_queue_items WHERE sku = 'B'").get().quantity, 2);
});

test('repacking includes released scenes, resets layout approvals and keeps production stages unchanged', async (t) => {
  const f = fixture(t, { builds: [['A', 'A', 'A'], ['B']], queueItems: [card(1, 'A', 3), card(2, 'B')] });
  await f.act('release');
  const releasedKey = f.project.manifest.preformBuilds[0].buildId;
  const exportFile = f.project.manifest.exportFilePath;
  const exportBytes = fs.readFileSync(exportFile, 'utf8');
  const result = await f.act('repack', { sceneKey: '' });
  assert.equal(result.repackedBuildCount, 2);
  assert.ok(result.manifest.preformBuilds.every((build) => !build.releasedAt && build.buildId !== releasedKey));
  assert.equal(result.manifest.exportFilePath, undefined);
  assert.equal(fs.readFileSync(exportFile, 'utf8'), exportBytes);
  assert.equal(JSON.parse(fs.readFileSync(result.manifest.preformFormFilePath, 'utf8')).length, 2);
  assert.deepEqual(f.db.prepare('SELECT stageKey FROM print_queue_items ORDER BY id').all().map((row) => row.stageKey), ['in_build', 'needs_printed']);
  assert.deepEqual(Object.keys(f.store.getPrintBuildReservations({ shop: 'shop-a' })), ['2']);
  assert.deepEqual(f.project.manifest.releasedQueueItemIds, [1]);
  const a = api(f);
  assert.equal((await a.call('GET', '/api/preform-projects/:id/export')).status, 409);
  assert.equal((await a.call('GET', '/api/preform-projects/:id/review')).data.file, result.manifest.preformFormFilePath);
  // This second save previously forgot the card's earlier release and rejected
  // it for being in production rather than Needs Printed.
  await f.act('repack');
  await f.act('release');
  const nextKey = f.project.manifest.preformBuilds[1].buildId;
  await f.act('overstock', { sceneKey: nextKey, parts: [{ sku: 'SMALL', quantity: 2 }] });
  await f.act('release', { sceneKey: nextKey });
  assert.deepEqual(f.db.prepare('SELECT stageKey FROM print_queue_items ORDER BY id').all().map((row) => row.stageKey), ['in_build', 'in_build', 'in_build']);
  assert.deepEqual(f.store.getPrintBuildReservations({ shop: 'shop-a' }), {});
  assert.equal(f.scenes.size, 0);
});

test('a fully released project can be repacked and reviewed again without reopening completed print jobs', async (t) => {
  const f = fixture(t, { builds: [['A', 'A', 'A']], queueItems: [card(1, 'A', 3)] });
  await f.act('release');
  f.db.prepare("UPDATE print_queue_items SET stageKey = 'complete', completedAt = 'original-completion' WHERE id = 1").run();
  // Projects saved before release history was introduced must work too.
  const legacy = clone(f.project);
  delete legacy.manifest.releasedQueueItemIds;
  f.db.prepare('UPDATE preform_projects SET manifestJson = ? WHERE shop = ? AND id = ?')
    .run(JSON.stringify(legacy.manifest), 'shop-a', legacy.id);
  const repacked = await f.act('repack', { project: legacy });
  assert.equal(repacked.repackedBuildCount, 1);
  assert.equal(f.store.listPreformProjects({ shop: 'shop-a' })[0].builds[0].state, 'ready');
  assert.equal(serializePreformProject(f.project).exportUrl, null);
  await f.act('release');
  assert.deepEqual(f.db.prepare('SELECT stageKey, completedAt FROM print_queue_items').get(), { stageKey: 'complete', completedAt: 'original-completion' });
  assert.deepEqual(f.store.getPrintBuildReservations({ shop: 'shop-a' }), {});
  assert.deepEqual(f.project.manifest.releasedQueueItemIds, [1]);
});

test('failed repacking leaves the saved file, revision and reservations intact', async (t) => {
  const f = fixture(t, { failPack: true });
  const original = fs.readFileSync(f.form, 'utf8');
  const reservations = f.store.getPrintBuildReservations({ shop: 'shop-a' });
  await assert.rejects(f.act('repack'), /Synthetic packing failure/);
  assert.equal(f.store.getPreformProject({ shop: 'shop-a', id: f.project.id }).revision, 1);
  assert.equal(fs.readFileSync(f.form, 'utf8'), original);
  assert.deepEqual(f.store.getPrintBuildReservations({ shop: 'shop-a' }), reservations);
  assert.equal(f.scenes.size, 0);
});

test('stale revisions and changed source quantities cannot overwrite a newer saved build', (t) => {
  const f = fixture(t);
  f.store.savePreformProjectRecord({ shop: 'shop-a', id: f.project.id, expectedRevision: 1, manifest: f.manifest });
  assert.throws(() => f.store.savePreformProjectRecord({ shop: 'shop-a', id: f.project.id, expectedRevision: 1, manifest: f.manifest }), /another session/);
  f.db.prepare('UPDATE print_queue_items SET quantity = 5 WHERE id = 1').run();
  assert.throws(() => f.store.savePreformProjectRecord({ shop: 'shop-a', id: f.project.id, expectedRevision: 2, manifest: f.manifest }), /quantities changed/);
});

test('legacy warnings without source details never falsely complete queue cards', () => {
  const manifest = { missingFiles: [{}], preformBuilds: [{ releasedAt: 'now', parts: [{ queueItemIds: [1] }] }] };
  assert.deepEqual(getReleasedQueueItemIds(manifest), []);
});

test('missing parts only keep their own source cards pending, including legacy warnings', () => {
  const manifest = { sourceQueueItems: [{ ...card(1), childItems: [{ sku: 'MISSING', quantity: 1 }] }, card(2, 'B')],
    missingFiles: [{ sku: 'MISSING', quantity: 1, queueItemIds: [1] }],
    preformBuilds: [{ releasedAt: 'now', parts: [{ sku: 'A', queueItemIds: [1] }, { sku: 'B', queueItemIds: [2] }] }] };
  assert.deepEqual(getReleasedQueueItemIds(manifest), [2]);
  delete manifest.missingFiles[0].queueItemIds;
  assert.deepEqual(getReleasedQueueItemIds(manifest), [2]);
  manifest.missingFiles[0] = { sku: 'MISSING', purpose: 'overstock', queueItemIds: [] };
  assert.deepEqual(getReleasedQueueItemIds(manifest), [1, 2]);
  manifest.missingFiles = [];
  manifest.skippedCustomItems = [{ title: 'Missing custom file', queueItemIds: [1] }];
  assert.deepEqual(getReleasedQueueItemIds(manifest), [2]);
});

test('new queued jobs with missing components do not block available work or complete unfinished source cards', async (t) => {
  const f = fixture(t);
  const incoming = { ...card(2, 'B'), childItems: [{ sku: 'MISSING', quantity: 2 }] }; f.insertCard(incoming);
  await assert.rejects(f.act('fill_queue', { queueItems: [incoming] }), { code: 'PREFORM_FILES_CONFIRMATION_REQUIRED' });
  assert.equal(f.calls.length, 0);
  const check = await f.service.getPreformBuildPreflight({ items: [incoming], settings: f.settings });
  const filled = await f.act('fill_queue', { queueItems: [incoming], settings: { ...f.settings,
    filePreflight: { fingerprint: check.fingerprint, entries: check.entries, allowedMissingKeys: check.missingFiles.map(part => part.key) } } });
  assert.equal(filled.addedCount, 1);
  assert.equal(filled.unavailableParts[0].sku, 'MISSING');
  assert.deepEqual(clone(filled.unavailableParts[0].queueItemIds), [2]);
  await f.act('overstock', { parts: [{ sku: 'SMALL', quantity: 1 }] });
  await f.act('release');
  assert.deepEqual(f.db.prepare('SELECT stageKey FROM print_queue_items ORDER BY id').all().map((row) => row.stageKey), ['in_build', 'needs_printed', 'in_build']);
  assert.deepEqual(Object.keys(f.store.getPrintBuildReservations({ shop: 'shop-a' })), ['2']);
});

test('ready builds can be released and downloaded while unrelated missing files remain listed', async (t) => {
  const f = fixture(t, { builds: [['A', 'A', 'A'], ['B']], queueItems: [card(1, 'A', 3), card(2, 'B')] });
  const manifest = clone(f.manifest);
  manifest.missingFiles = [{ sku: 'MISSING', quantity: 1, queueItemIds: [2] }];
  const project = f.store.savePreformProjectRecord({ shop: 'shop-a', id: f.project.id, expectedRevision: 1, manifest });
  const result = await f.act('release', { project });
  assert.deepEqual(clone(result.manifest.missingFiles), manifest.missingFiles);
  assert.equal(serializePreformProject(f.project).hasIssues, true);
  assert.ok(serializePreformProject(f.project).exportUrl);
  assert.deepEqual(f.db.prepare('SELECT stageKey FROM print_queue_items ORDER BY id').all().map((row) => row.stageKey), ['in_build', 'needs_printed']);
  assert.deepEqual(Object.keys(f.store.getPrintBuildReservations({ shop: 'shop-a' })), ['2']);
  const response = await api(f).call('GET', '/api/preform-projects/:id/export');
  assert.equal(response.status, 200);
  assert.equal(JSON.parse(fs.readFileSync(response.data.file, 'utf8')).flat().length, 3);
});

test('retrying missing files after a release adds only the missing pieces and retains released parts and stock', async (t) => {
  const source = { ...card(1), childItems: [{ sku: 'B', quantity: 3 }] };
  const f = fixture(t, { queueItems: [source] });
  const manifest = clone(f.manifest);
  manifest.missingFiles = [{ sourceType: 'catalog', sku: 'B', quantity: 3, queueItemIds: [1], reason: 'Missing file' }];
  const project = f.store.savePreformProjectRecord({ shop: 'shop-a', id: f.project.id, expectedRevision: 1, manifest });
  await f.act('overstock', { project, parts: [{ sku: 'SMALL', quantity: 2 }] });
  await f.act('release');
  const readyFile = f.project.manifest.exportFilePath;
  const readyBytes = fs.readFileSync(readyFile, 'utf8');
  assert.equal(f.db.prepare('SELECT stageKey FROM print_queue_items').get().stageKey, 'needs_printed');
  assert.equal(f.store.listPreformProjects({ shop: 'shop-a' })[0].hasIssues, true);
  const rebuilt = await f.act('rebuild');
  assert.equal(rebuilt.manifest.missingFiles.length, 0);
  assert.equal(rebuilt.manifest.modelInstanceCount, 6);
  assert.ok(rebuilt.manifest.preformBuilds[0].releasedAt);
  assert.equal(rebuilt.manifest.preformBuilds[1].releasedAt, undefined);
  assert.equal(rebuilt.manifest.preformBuilds[1].jobs.length, 3);
  assert.ok(rebuilt.manifest.preformBuilds[1].jobs.every((job) => job.sku === 'B'));
  assert.equal(rebuilt.manifest.exportFilePath, readyFile);
  assert.equal(fs.readFileSync(readyFile, 'utf8'), readyBytes);
  const jobs = rebuilt.manifest.preformBuilds.flatMap((build) => build.jobs);
  assert.equal(jobs.filter((job) => job.sku === 'A').length, 1);
  assert.equal(jobs.filter((job) => job.purpose === 'overstock').length, 2);
  await f.act('release', { sceneKey: rebuilt.manifest.preformBuilds[1].buildId });
  assert.equal(f.db.prepare('SELECT stageKey FROM print_queue_items').get().stageKey, 'in_build');
  assert.deepEqual(f.store.getPrintBuildReservations({ shop: 'shop-a' }), {});
  assert.equal(f.scenes.size, 0);
});

test('missing selected overstock rejects the whole addition without changing the build or its revision', async (t) => {
  const f = fixture(t);
  const bytes = fs.readFileSync(f.form);
  const reservations = f.store.getPrintBuildReservations({ shop: 'shop-a' });
  for (const parts of [[{ sku: 'MISSING', quantity: 4 }], [{ sku: 'B', quantity: 2 }, { sku: 'MISSING', quantity: 4 }]]) {
    await assert.rejects(f.act('overstock', { parts }), (err) => {
      assert.equal(err.status, 409);
      assert.equal(err.code, 'PREFORM_FILES_CONFIRMATION_REQUIRED');
      assert.equal(err.preflight.missingFiles[0].sku, 'MISSING');
      return true;
    });
    assert.equal(f.project.revision, 1);
    assert.deepEqual(fs.readFileSync(f.form), bytes);
    assert.deepEqual(f.store.getPrintBuildReservations({ shop: 'shop-a' }), reservations);
    assert.equal(f.calls.length, 0, 'no PreForm scene is opened for invalid overstock');
  }
  const added = await f.act('overstock', { parts: [{ sku: 'B', quantity: 2 }] });
  assert.equal(added.addedCount, 2, 'correcting the selection can be retried at the original revision');
});

test('a missing-file project can be topped up and rebuilt without losing saved overstock', async (t) => {
  const f = fixture(t);
  const broken = clone(f.manifest);
  broken.missingFiles = [{ sku: 'A', reason: 'Missing file' }];
  const project = f.store.savePreformProjectRecord({ shop: 'shop-a', id: f.project.id, expectedRevision: 1, manifest: broken });
  const topped = await f.act('overstock', { project, parts: [{ sku: 'B', quantity: 1 }] });
  const stock = topped.manifest.preformBuilds.flatMap((build) => build.jobs).find((job) => job.purpose === 'overstock');
  assert.deepEqual(clone(topped.manifest.missingFiles), broken.missingFiles);
  await assert.rejects(f.act('release'), /90% height and 20%/);
  const result = await f.act('rebuild', { settings: { partOrientations: { A: f.settings.partOrientations.A } } });
  assert.equal(result.manifest.missingFiles.length, 0);
  assert.equal(result.manifest.modelInstanceCount, 2);
  const retained = result.manifest.preformBuilds.flatMap((build) => build.jobs).filter((job) => job.purpose === 'overstock');
  assert.equal(retained.length, 1);
  assert.equal(retained[0].sku, 'B');
  assert.equal(retained[0].localPath, stock.localPath);
  assert.deepEqual(clone(retained[0].orientation), clone(stock.orientation));
  assert.equal(f.db.prepare('SELECT COUNT(*) AS count FROM print_queue_items').get().count, 2);
  assert.equal(f.db.prepare("SELECT quantity FROM print_queue_items WHERE sku = 'B'").get().quantity, 1);
  assert.ok(fs.existsSync(result.manifest.preformFormFilePath));
  assert.equal(f.store.getPreformProjectForArtifact({ shop: 'shop-a', buildId: result.manifest.buildId }).id, f.project.id);
  assert.equal(f.db.prepare('SELECT stageKey FROM print_queue_items').get().stageKey, 'needs_printed');
});

test('pending missing files allow adding, removing and filling stock without clearing issues or moving queue cards', async (t) => {
  const source = { ...card(1), childItems: [{ sku: 'MISSING-SHIM', quantity: 2 }] };
  const f = fixture(t, { queueItems: [source] });
  const manifest = clone(f.manifest);
  manifest.missingFiles = [{ sku: 'MISSING-SHIM', quantity: 2, reason: 'File missing' }];
  const project = f.store.savePreformProjectRecord({ shop: 'shop-a', id: f.project.id, expectedRevision: 1, manifest });
  await assert.rejects(f.act('overstock', { project, parts: [{ sku: 'B', quantity: 1 }], settings: { partOrientations: {} } }), { code: 'PRINT_ORIENTATION_REQUIRED' });
  const result = await f.act('overstock', { parts: [{ sku: 'B', quantity: 5 }] });
  assert.equal(result.addedCount, 2);
  assert.equal(result.notFitCount, 3);
  assert.deepEqual(clone(result.manifest.missingFiles), manifest.missingFiles);
  assert.equal(f.store.getPrintBuildReservations({ shop: 'shop-a' })[1].projectId, project.id);
  assert.equal(f.db.prepare('SELECT stageKey FROM print_queue_items').get().stageKey, 'needs_printed');
  const removed = await f.act('remove_overstock', { parts: [{ sku: 'B' }] });
  assert.equal(removed.manifest.modelInstanceCount, 1);
  const incoming = card(2, 'B'); f.insertCard(incoming);
  const filled = await f.act('fill_queue', { queueItems: [incoming] });
  assert.equal(filled.addedCount, 1);
  assert.deepEqual(clone(filled.manifest.missingFiles), manifest.missingFiles);
  assert.deepEqual(Object.keys(f.store.getPrintBuildReservations({ shop: 'shop-a' })), ['1', '2']);
  assert.ok(f.db.prepare('SELECT stageKey FROM print_queue_items').all().every((row) => row.stageKey === 'needs_printed'));
  assert.equal(f.scenes.size, 0);
});

test('missing unprepared files do not block repacking saved models, and their flags and reservations remain intact', async (t) => {
  const source = { ...card(1), childItems: [{ sku: 'MISSING-SHIM', quantity: 2 }] };
  const f = fixture(t, { queueItems: [source] });
  const manifest = clone(f.manifest);
  manifest.missingFiles = [{ sku: 'MISSING-SHIM', quantity: 2, reason: 'No matching STL/3MF file found in Google Drive.' }];
  const project = f.store.savePreformProjectRecord({ shop: 'shop-a', id: f.project.id, expectedRevision: 1, manifest });
  const reservations = f.store.getPrintBuildReservations({ shop: 'shop-a' });
  const result = await f.act('repack', { project });
  assert.equal(result.repackedBuildCount, 1);
  assert.equal(result.manifest.modelInstanceCount, 1);
  assert.deepEqual(clone(result.manifest.missingFiles), manifest.missingFiles);
  assert.deepEqual(clone(result.manifest.sourceQueueItems), [source]);
  assert.deepEqual(f.store.getPrintBuildReservations({ shop: 'shop-a' }), reservations);
  assert.equal(f.db.prepare('SELECT stageKey FROM print_queue_items').get().stageKey, 'needs_printed');
  assert.ok(fs.existsSync(result.manifest.preformFormFilePath));
  assert.equal(serializePreformProject(f.project).hasIssues, true);
  await assert.rejects(f.act('release'), /90% height and 20%/);
  assert.equal(f.scenes.size, 0);
});

test('saved build top-ups ignore rework cards and never reserve them alongside normal cards', async (t) => {
  const f = fixture(t);
  const normal = card(2, 'B', 1);
  const rework = { ...card(3, 'B', 9), isRework: true };
  f.insertCard(normal); f.insertCard(rework);
  const result = await f.act('fill_queue', { queueItems: [normal, rework] });
  assert.equal(result.addedCount, 1);
  assert.deepEqual(clone(result.manifest.sourceQueueItems).map((item) => item.id), [1, 2]);
  assert.equal(f.store.getPrintBuildReservation({ shop: 'shop-a', id: 3 }), null);
});

function api(f) {
  const state = { auth: { shop: 'shop-a', userId: 'operator' }, updates: 0, update: async () => ({ manifest: f.manifest }), flagged: [],
    recoveryCalls: 0, orientations: {}, settings: {},
    recover: async () => ({ entries: [{ sku: 'B', status: 'ready' }], readyCount: 1, orientationRequiredCount: 0, needsRegeneration: true, canRegenerate: true }),
  };
  const store = {
    ...f.store, getPrintQueueSettings: () => ({ ...state.settings }), getPrintPartOrientationsForSkus: () => state.orientations, getActivePrintQueueItems: () => [],
    flagPrintOrientationRequests: ({ requirements, projectId, projectRevision }) => {
      state.flagged = requirements; state.flaggedProjectId = projectId;
      state.flaggedProjectRevision = projectRevision; return requirements;
    },
  };
  const router = createPreformProjectRouter({
    store, resolveAuth: () => state.auth,
    fetchSheet: async () => ({ skuMap: new Map() }), buildCatalog: () => [{ sku: 'B', title: 'Adapter B', typeRaw: 'SLS' }],
    service: {
      getPreformBuildPreflight: async ({ scope }) => require('../preformFilePreflight').createPreformFileCheck({ scope, entries: [] }),
      getPrintQueueOrientationKeys: () => [],
      getPendingPreformProjectParts: require('../preformBuildService').getPendingPreformProjectParts,
      getPreformProjectRecoveryStatus: async (args) => { state.recoveryCalls += 1; return state.recover(args); },
      updateSavedPreformProject: async (args) => { state.updates += 1; return state.update(args); },
    },
  });
  const call = async (method, endpoint, options = {}) => {
    const layer = router.stack.find((entry) => entry.route?.path === endpoint && entry.route.methods[method.toLowerCase()]);
    let data, status = 200;
    const res = { status: (code) => { status = code; return res; }, json: (value) => { data = clone(value); }, setHeader() {}, sendFile: (file) => { data = { file }; }, download: (file, filename) => { data = { file, filename }; } };
    const req = { params: { id: f.project.id, ...options.params }, query: options.query || {}, body: { revision: 1, sceneKey: f.manifest.preformBuilds[0].buildId, ...options.body } };
    await layer.route.stack[0].handle(req, res);
    return { status, data };
  };
  return { call, state };
}

test('recovery notifications require authentication and never check another shop’s project', async (t) => {
  const f = fixture(t); const a = api(f);
  a.state.auth = { shop: 'other-shop' };
  assert.equal((await a.call('GET', '/api/preform-projects/:id/recovery')).status, 404);
  a.state.auth = null;
  assert.equal((await a.call('GET', '/api/preform-projects/:id/recovery')).data, undefined);
  assert.equal(a.state.recoveryCalls, 0);
});

test('recovery checks are cached briefly, refresh on orientation or revision changes, and never alter saved builds', async (t) => {
  const f = fixture(t); const a = api(f);
  const original = fs.readFileSync(f.form, 'utf8');
  const reservations = f.store.getPrintBuildReservations({ shop: 'shop-a' });
  const check = (query = {}) => a.call('GET', '/api/preform-projects/:id/recovery', { query });
  const first = await check();
  assert.equal(first.data.recovery.needsRegeneration, true);
  assert.equal(first.data.revision, 1);
  await check();
  assert.equal(a.state.recoveryCalls, 1);
  a.state.orientations = { B: { orientation: { x: 0, y: 0, z: 0 }, driveFileId: 'file-B', updatedAt: 'now' } };
  await check();
  assert.equal(a.state.recoveryCalls, 2);
  await check({ refresh: '1' });
  assert.equal(a.state.recoveryCalls, 3);
  f.store.savePreformProjectRecord({ shop: 'shop-a', id: f.project.id, manifest: f.manifest, expectedRevision: 1 });
  assert.equal((await check()).data.revision, 2);
  assert.equal(a.state.recoveryCalls, 4);
  assert.equal(a.state.updates, 0);
  assert.equal(fs.readFileSync(f.form, 'utf8'), original);
  assert.deepEqual(f.store.getPrintBuildReservations({ shop: 'shop-a' }), reservations);
  assert.equal(f.db.prepare('SELECT stageKey FROM print_queue_items').get().stageKey, 'needs_printed');
});

test('concurrent recovery checks share one lookup and a failed check can be retried', async (t) => {
  const f = fixture(t); const a = api(f);
  let finish;
  a.state.recover = () => new Promise((resolve) => { finish = resolve; });
  const first = a.call('GET', '/api/preform-projects/:id/recovery');
  const second = a.call('GET', '/api/preform-projects/:id/recovery');
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(a.state.recoveryCalls, 1);
  finish({ readyCount: 1, entries: [] });
  assert.equal((await first).status, 200);
  assert.equal((await second).status, 200);
  a.state.recover = async () => { throw new Error('Drive unavailable'); };
  assert.equal((await a.call('GET', '/api/preform-projects/:id/recovery', { query: { refresh: '1' } })).status, 500);
  a.state.recover = async () => ({ readyCount: 0, entries: [] });
  assert.equal((await a.call('GET', '/api/preform-projects/:id/recovery')).status, 200);
  assert.equal(a.state.recoveryCalls, 3);
});

test('project APIs isolate shops, require authentication and block print-ready exports of held builds', async (t) => {
  const f = fixture(t); const a = api(f);
  assert.equal((await a.call('GET', '/api/preform-projects/:id/export')).status, 409);
  a.state.auth = { shop: 'other-shop' };
  assert.equal((await a.call('GET', '/api/preform-projects/:id')).status, 404);
  assert.equal((await a.call('GET', '/api/preform-projects/:id/review')).status, 404);
  a.state.auth = null;
  assert.equal((await a.call('GET', '/api/preform-projects/:id')).data, undefined);
  assert.equal((await a.call('GET', '/api/preform-projects/:id/review')).data, undefined);
});

test('review downloads serve all saved scenes immediately without releasing or repacking held builds', async (t) => {
  const f = fixture(t, { builds: [['A'], ['B']], queueItems: [card(1), card(2, 'B')] });
  const a = api(f);
  const reservations = f.store.getPrintBuildReservations({ shop: 'shop-a' });
  const result = await a.call('GET', '/api/preform-projects/:id/review');
  assert.equal(result.status, 200);
  assert.equal(result.data.file, f.form);
  assert.equal(result.data.filename, preformDownloadName({ ...f.project.manifest, createdAt: f.project.createdAt }));
  assert.match(result.data.filename, /^\d{2}-\d{2} 1 of 2 - /);
  assert.equal(JSON.parse(fs.readFileSync(result.data.file, 'utf8')).length, 2);
  assert.match(serializePreformProject(f.project).reviewDownloadUrl, /\/review$/);
  assert.equal(f.store.getPreformProject({ shop: 'shop-a', id: f.project.id }).revision, 1);
  assert.deepEqual(f.store.getPrintBuildReservations({ shop: 'shop-a' }), reservations);
  assert.ok(f.db.prepare('SELECT stageKey FROM print_queue_items').all().every((row) => row.stageKey === 'needs_printed'));
  assert.equal(f.calls.length, 0, 'download uses the saved file without contacting PreForm');
});

test('project and build labels have stable London date prefixes and exact positions while keys remain unchanged', t => {
  const f = fixture(t, { builds: [['A'], ['B'], ['A']], queueItems: [card(1), card(2, 'B'), card(3)] });
  const manifest = { ...clone(f.manifest), createdAt: '2026-07-01T23:30:00Z' };
  const saved = f.store.savePreformProjectRecord({ shop: 'shop-a', id: f.project.id, expectedRevision: 1, manifest });
  const serialized = serializePreformProject(saved);
  assert.equal(serialized.displayName, `02/07 1 of 3 - ${saved.id}`);
  assert.deepEqual(serialized.builds.map(build => build.displayName), manifest.preformBuilds.map((build, index) =>
    `02/07 ${index + 1} of 3 - ${build.buildId}`));
  assert.deepEqual(serialized.builds.map(build => build.key), manifest.preformBuilds.map(build => build.buildId));
  f.db.prepare('UPDATE preform_projects SET summaryJson = ? WHERE id = ?').run(JSON.stringify({ builds: [] }), saved.id);
  const listed = f.store.listPreformProjects({ shop: 'shop-a' })[0];
  assert.equal(listed.displayName, serialized.displayName);
  assert.deepEqual(listed.builds.map(build => build.displayName), serialized.builds.map(build => build.displayName));
  assert.equal(f.calls.length, 0, 'display labels do not reopen or repack saved geometry');
});

test('dated review download names retain warning and redundant markers for incomplete or returned builds', async t => {
  const f = fixture(t);
  const manifest = { ...clone(f.manifest), createdAt: '2026-12-14T12:00:00Z', missingFiles: [{ sku: 'MISSING' }] };
  f.store.savePreformProjectRecord({ shop: 'shop-a', id: f.project.id, expectedRevision: 1, manifest });
  const a = api(f);
  const warning = await a.call('GET', '/api/preform-projects/:id/review');
  assert.match(warning.data.filename, /^14-12 1 of 1 - .*?-review-WARNING-REVIEW-ONLY\.form$/);
  const current = f.store.getPreformProject({ shop: 'shop-a', id: f.project.id });
  f.store.returnPreformProjectToQueue({ shop: 'shop-a', id: current.id, expectedRevision: current.revision, userId: 'Operator' });
  const returned = await a.call('GET', '/api/preform-projects/:id/review');
  assert.match(returned.data.filename, /^14-12 1 of 1 - .*?-review-REDUNDANT-DO-NOT-PRINT\.form$/);
});

test('review downloads reject missing files and files outside the saved project', async (t) => {
  const f = fixture(t); const a = api(f);
  fs.rmSync(f.form);
  assert.equal((await a.call('GET', '/api/preform-projects/:id/review')).status, 404);
  const manifest = clone(f.manifest);
  manifest.preformFormFilePath = __filename;
  f.store.savePreformProjectRecord({ shop: 'shop-a', id: f.project.id, expectedRevision: 1, manifest });
  assert.equal((await a.call('GET', '/api/preform-projects/:id/review')).status, 404);
});

test('top-up APIs reject stale revisions and non-SLS suggestions before packing', async (t) => {
  const f = fixture(t); const a = api(f);
  assert.equal((await a.call('POST', '/api/preform-projects/:id/actions', { body: { revision: 0, operation: 'overstock' } })).status, 409);
  assert.equal((await a.call('POST', '/api/preform-projects/:id/actions', { body: { operation: 'overstock', parts: [{ sku: 'FDM', quantity: 1 }] } })).status, 400);
  assert.equal((await a.call('POST', '/api/preform-projects/:id/actions', { body: { operation: 'overstock', parts: [{ sku: 'B', quantity: 0 }] } })).status, 400);
  assert.equal(a.state.updates, 0);
});

test('the overstock API accepts fill mode without a quantity and passes only a seed to the service', async (t) => {
  const f = fixture(t); const a = api(f);
  a.state.update = async ({ parts }) => {
    assert.equal(parts.length, 1);
    assert.equal(parts[0].sku, 'B');
    assert.equal(parts[0].fillRemaining, true);
    assert.equal(parts[0].quantity, 1);
    return { manifest: f.manifest, addedCount: 7, acceptedParts: [{ sku: 'B', quantity: 7 }] };
  };
  const result = await a.call('POST', '/api/preform-projects/:id/actions', { body: { operation: 'overstock', parts: [{ sku: 'B', fillRemaining: true }] } });
  assert.equal(result.status, 200);
  assert.equal(result.data.addedCount, 7);
});

test('the overstock API requires one valid filler and continues validating fixed quantities', async (t) => {
  const f = fixture(t); const a = api(f);
  for (const parts of [
    [{ sku: 'B', fillRemaining: true }, { sku: 'B', fillRemaining: true }],
    [{ sku: 'B', fillRemaining: 'true' }],
    [{ sku: 'FDM', fillRemaining: true }],
    [{ sku: 'B', fillRemaining: true }, { sku: 'B', quantity: 0 }],
  ]) {
    assert.equal((await a.call('POST', '/api/preform-projects/:id/actions', { body: { operation: 'overstock', parts } })).status, 400);
  }
  assert.equal(a.state.updates, 0);
});

test('the queue can request a repack without selecting a scene and stale requests are rejected', async (t) => {
  const f = fixture(t); const a = api(f);
  const stale = await a.call('POST', '/api/preform-projects/:id/actions', { body: { operation: 'repack', revision: 0, sceneKey: '' } });
  assert.equal(stale.status, 409);
  assert.equal(a.state.updates, 0);
  a.state.update = async ({ operation, sceneKey }) => {
    assert.equal(operation, 'repack'); assert.equal(sceneKey, '');
    return { manifest: f.manifest, repackedBuildCount: 1 };
  };
  const result = await a.call('POST', '/api/preform-projects/:id/actions', { body: { operation: 'repack', sceneKey: '' } });
  assert.equal(result.status, 200);
  assert.equal(result.data.repackedBuildCount, 1);
  assert.equal(result.data.project.revision, 2);
  assert.equal(a.state.updates, 1);
});

test('missing top-up orientations are flagged urgent and leave the project revision unchanged', async (t) => {
  const f = fixture(t); const a = api(f);
  a.state.update = async () => { const error = new Error('Orient B first'); error.code = 'PRINT_ORIENTATION_REQUIRED'; error.orientationRequired = [{ sku: 'B' }]; throw error; };
  const result = await a.call('POST', '/api/preform-projects/:id/actions', { body: { operation: 'overstock', parts: [{ sku: 'B', quantity: 1 }] } });
  assert.equal(result.status, 409);
  assert.equal(result.data.code, 'PRINT_ORIENTATION_REQUIRED');
  assert.equal(a.state.flagged[0].sku, 'B');
  assert.equal(a.state.flaggedProjectId, f.project.id);
  assert.equal(a.state.flaggedProjectRevision, 1);
  assert.equal(f.store.getPreformProject({ shop: 'shop-a', id: f.project.id }).revision, 1);
});

test('queued-file orientation failures do not retain a project-only flag after the queued work disappears', async (t) => {
  const f = fixture(t); const a = api(f);
  a.state.update = async () => {
    const error = new Error('Orient queued A first');
    error.code = 'PRINT_ORIENTATION_REQUIRED'; error.orientationRequired = [{ sku: 'A' }]; throw error;
  };
  const result = await a.call('POST', '/api/preform-projects/:id/actions', { body: { operation: 'rebuild' } });
  assert.equal(result.status, 409);
  assert.equal(a.state.flagged[0].sku, 'A');
  assert.equal(a.state.flaggedProjectId, null);
});

test('a second operator cannot overwrite an in-flight top-up', async (t) => {
  const f = fixture(t); const a = api(f);
  let finish;
  a.state.update = () => new Promise((resolve) => { finish = resolve; });
  const first = a.call('POST', '/api/preform-projects/:id/actions', { body: { operation: 'release' } });
  await Promise.resolve();
  const second = await a.call('POST', '/api/preform-projects/:id/actions', { body: { operation: 'release' } });
  assert.equal(second.status, 409);
  assert.match(second.data.error, /already being updated/);
  finish({ manifest: f.manifest });
  assert.equal((await first).status, 200);
  assert.equal(a.state.updates, 1);
});

test('the store also refuses premature release so stage updates and reservations remain atomic', (t) => {
  const f = fixture(t);
  const manifest = clone(f.manifest);
  manifest.preformBuilds[0].releasedAt = 'now';
  assert.throws(() => f.store.savePreformProjectRecord({ shop: 'shop-a', id: f.project.id, expectedRevision: 1, manifest }), /Only complete builds/);
  assert.equal(f.store.getPreformProject({ shop: 'shop-a', id: f.project.id }).revision, 1);
  assert.equal(f.db.prepare('SELECT stageKey FROM print_queue_items').get().stageKey, 'needs_printed');
  assert.equal(Object.keys(f.store.getPrintBuildReservations({ shop: 'shop-a' })).length, 1);
});

test('later edits to a saved project cannot consume a released card queued for reprinting', async (t) => {
  const f = fixture(t, { builds: [['A', 'A', 'A'], ['B']], queueItems: [card(1, 'A', 3), card(2, 'B')] });
  await f.act('release');
  f.db.prepare("UPDATE print_queue_items SET stageKey = 'needs_printed' WHERE id = 1").run();
  const reprint = clone(f.project.manifest);
  reprint.buildId = 'sls-build-reprint';
  reprint.sourceQueueItems = [card(1, 'A', 3)];
  reprint.preformBuilds = [reprint.preformBuilds[0]];
  delete reprint.preformBuilds[0].releasedAt;
  f.store.savePreformProjectRecord({ shop: 'shop-a', id: reprint.buildId, manifest: reprint });
  const key = f.project.manifest.preformBuilds[1].buildId;
  await f.act('overstock', { sceneKey: key, parts: [{ sku: 'SMALL', quantity: 2 }] });
  await f.act('release', { sceneKey: key });
  assert.equal(f.db.prepare('SELECT stageKey FROM print_queue_items WHERE id = 1').get().stageKey, 'needs_printed');
  assert.equal(f.store.getPrintBuildReservations({ shop: 'shop-a' })[1].projectId, 'sls-build-reprint');
  await f.act('repack');
  await f.act('release');
  assert.equal(f.db.prepare('SELECT stageKey FROM print_queue_items WHERE id = 1').get().stageKey, 'needs_printed');
  assert.equal(f.store.getPrintBuildReservations({ shop: 'shop-a' })[1].projectId, 'sls-build-reprint');
});
