const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { execFileSync } = require('node:child_process');
const { buildSlicerArgs, resolveSlicerProfiles, inspectFdmArchive, getFdmFilamentDefinitions, prepareFdmFile,
  isFdmFilamentUsageCompatible, FDM_FILAMENT_USAGE_VERSION } = require('../fdmSlicer');

const ZIP = String.raw`
import sys,json,zipfile,stat
c=json.load(sys.stdin)
with zipfile.ZipFile(c['file'],'w',compression=zipfile.ZIP_DEFLATED if c.get('compress') else zipfile.ZIP_STORED) as z:
 for e in c['entries']:
  if e.get('symlink'):
   info=zipfile.ZipInfo(e['name']);info.create_system=3;info.external_attr=(stat.S_IFLNK|0o777)<<16;z.writestr(info,e['text'])
  else:z.writestr(e['name'],e['text'])
`;
const PATCH_ZIP = String.raw`
import sys,json,zipfile
c=json.load(sys.stdin)
with zipfile.ZipFile(c['input']) as z: entries={n:z.read(n) for n in z.namelist()}
for k,v in c['changes'].items():
 if v is None:entries.pop(k,None)
 else:entries[k]=v.encode()
with zipfile.ZipFile(c['output'],'w',compression=zipfile.ZIP_STORED) as z:
 for n,v in entries.items():z.writestr(n,v)
`;
function python(code, data) {
  return execFileSync('python3', ['-I', '-c', code], { input: JSON.stringify(data), encoding: 'utf8', shell: false });
}
function model({ transform = '1 0 0 0 1 0 0 0 1 12 22 0', copies = 1, objectId = 1, transforms } = {}) {
  return `<?xml version="1.0"?><model xmlns="http://schemas.microsoft.com/3dmanufacturing/core/2015/02" unit="millimeter">
  <resources><object id="${objectId}" type="model"><mesh><vertices>
  <vertex x="0" y="0" z="0"/><vertex x="2" y="0" z="0"/><vertex x="0" y="2" z="0"/><vertex x="0" y="0" z="2"/>
  </vertices><triangles><triangle v1="0" v2="2" v3="1"/><triangle v1="0" v2="1" v3="3"/>
  <triangle v1="1" v2="2" v3="3"/><triangle v1="2" v2="0" v3="3"/></triangles></mesh></object></resources>
  <build>${(transforms || Array(copies).fill(transform)).map(value => `<item objectid="${objectId}" transform="${value}"/>`).join('')}</build></model>`;
}
function modelConfig({ plateIndex = 1, copies = 1, objectId = 1 } = {}) {
  return `<config><plate><metadata key="plater_id" value="${plateIndex}"/>${Array.from({ length: copies }, (_, index) =>
    `<model_instance><metadata key="object_id" value="${objectId}"/><metadata key="instance_id" value="${index}"/></model_instance>`).join('')}</plate></config>`;
}
function projectSettings({ modelName = 'Bambu Lab H2S', nozzles = ['0.4'], materials = ['PLA'] } = {}) {
  return JSON.stringify({ printer_model: modelName, printer_settings_id: `${modelName} 0.4 nozzle`,
    nozzle_diameter: nozzles, filament_type: materials });
}
function sliceInfo({ plateIndex = 1, modelName = 'H2S', nozzles = '0.4', materials = ['PLA'], extruders = [1] } = {}) {
  return `<config><plate><metadata key="index" value="${plateIndex}"/><metadata key="printer_model_id" value="${modelName}"/>
    <metadata key="nozzle_diameters" value="${nozzles}"/><metadata key="filament_maps" value="${extruders.join(',')}"/>${materials.map((type, i) => `<filament id="${i + 1}" type="${type}"/>`).join('')}</plate></config>`;
}
function explicitUsageProject(extra = {}) {
  return JSON.stringify({ ...JSON.parse(projectSettings({ materials: ['PLA', 'PLA', 'PLA', 'PLA'] })),
    filament_colour: ['#000000', '#F4EE2A', '#FF9016', '#A03CF7'], wall_filament: '0', sparse_infill_filament: '0',
    solid_infill_filament: '0', support_filament: '0', support_interface_filament: '0', ...extra });
}
function explicitUsageSettings({ extruder = '1', copies = 1 } = {}) {
  return modelConfig({ copies }).replace('<config>', `<config><object id="1"><metadata key="extruder" value="${extruder}"/></object>`);
}
function fixture(t, options = {}) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'fdm-slicer-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const profileRoot = path.join(directory, 'trusted-profiles');
  fs.mkdirSync(profileRoot);
  const writeProfile = (name, data) => {
    const file = path.join(profileRoot, `${name}.json`); fs.writeFileSync(file, JSON.stringify(data)); return file;
  };
  writeProfile('base-machine', { type: 'machine', name: 'base-machine', machine_max_speed_x: ['500'], nozzle_diameter: ['0.4'] });
  writeProfile('start-code', { type: 'machine', name: 'start-code', machine_start_gcode: 'G28 ; explicit trusted template' });
  const machine = writeProfile('machine', { type: 'machine', name: 'Bambu Lab H2S 0.4 nozzle', printer_model: 'Bambu Lab H2S',
    inherits: 'base-machine', include: ['start-code'], ...options.machine });
  writeProfile('base-process', { type: 'process', name: 'base-process', layer_height: '0.2', wall_loops: '2' });
  writeProfile('process', { type: 'process', name: 'explicit-process', inherits: 'base-process', wall_loops: '3',
    compatible_printers: ['Bambu Lab H2S 0.4 nozzle'], ...options.process });
  writeProfile('base-filament', { type: 'filament', name: 'base-filament', filament_type: ['PLA'], nozzle_temperature: ['220'] });
  writeProfile('filament', { type: 'filament', name: 'explicit-filament', inherits: 'base-filament',
    compatible_printers: ['Bambu Lab H2S 0.4 nozzle'], ...options.filament });
  const inputPath = path.join(directory, 'oriented.3mf'), outputPath = path.join(directory, 'ready.gcode.3mf');
  const recipe = { model: 'H2S', nozzleDiameter: .4, material: 'PLA', plateIndex: 1, quantityPerPlate: 1,
    profiles: { machine: 'machine.json', process: 'explicit-process', filaments: ['explicit-filament'] } };
  const printer = { model: 'H2S', nozzleDiameter: .4, material: 'PLA' };
  const executable = path.join(directory, 'trusted-bambu-cli'); fs.writeFileSync(executable, 'Synthetic test executable identity');
  const slicerConfig = { executable, profileRoot, cliVersion: 'verified-test-version', cliSupportsDataDir: true, timeoutMs: 1234 };
  const entries = [{ name: '3D/3dmodel.model', text: model() }, { name: 'Metadata/model_settings.config', text: modelConfig() },
    { name: 'Metadata/project_settings.config', text: projectSettings() }];
  const writeInput = (changes = {}, extra = []) => {
    python(ZIP, { file: inputPath, entries: entries.map(entry => ({ ...entry, text: changes[entry.name] ?? entry.text })).concat(extra) });
  };
  writeInput();
  const calls = [];
  const run = async (command, args, options) => {
    calls.push({ command, args, options, profiles: Object.fromEntries([
      ...args[args.indexOf('--load-settings') + 1].split(';'),
      ...args[args.indexOf('--load-filaments') + 1].split(';'),
    ].map(file => [path.basename(file), JSON.parse(fs.readFileSync(file, 'utf8'))])) });
    const out = args[args.indexOf('--export-3mf') + 1];
    python(PATCH_ZIP, { input: args.at(-1), output: out, changes: {
      'Metadata/plate_1.gcode': '; printer_model = Bambu Lab H2S\n; nozzle_diameter = 0.4\n; filament_type = PLA\nG28\nG1 X12 Y22 Z0.2\n',
      'Metadata/slice_info.config': sliceInfo(),
    } });
    return { code: 0, stdout: '', stderr: '' };
  };
  const prepare = extra => prepareFdmFile({ inputPath, outputPath, recipe, printer, slicerConfig, run, ...extra });
  return { directory, profileRoot, machine, inputPath, outputPath, recipe, printer, slicerConfig, calls, writeProfile, writeInput, run, prepare };
}
async function routedRecipe(f, mode = 'multi_colour') {
  const inspection = await inspectFdmArchive(f.inputPath);
  const definitions = getFdmFilamentDefinitions(inspection);
  const routing = definitions.map((definition, index) => ({ filamentIndex: definition.filamentIndex,
    amsId: 0, slotId: index, material: 'PLA', colourHex: index ? '#FF0000' : '#000000' }));
  return { ...f.recipe, mode, sourceSha256: crypto.createHash('sha256').update(fs.readFileSync(f.inputPath)).digest('hex'),
    filamentDefinitions: definitions, filamentRouting: routing,
    filamentSlots: mode === 'single_colour' ? [{ amsId: 0, slotId: 0 }] : routing.map(({ amsId, slotId }) => ({ amsId, slotId })),
    ...(mode === 'single_colour' ? { singleColourPlateConfirmed: true, colour: 'Black', colourHex: '#000000' } : {}),
    profiles: { ...f.recipe.profiles, filaments: definitions.map(() => 'explicit-filament') } };
}

test('fixed slicer argv preserves prepared poses and plate selection without interpreting path text as shell', () => {
  const args = buildSlicerArgs({ inputPath: '/tmp/part $(touch nope).3mf', outputPath: '/tmp/ready.gcode.3mf',
    machineProfilePath: '/tmp/machine.json', processProfilePath: '/tmp/process.json', filamentProfilePaths: ['/tmp/filament.json'], plateIndex: 2 });
  assert.deepEqual(args, ['--orient', '0', '--arrange', '0', '--load-settings', '/tmp/machine.json;/tmp/process.json',
    '--load-filaments', '/tmp/filament.json', '--slice', '2', '--export-3mf', '/tmp/ready.gcode.3mf', '/tmp/part $(touch nope).3mf']);
  assert.throws(() => buildSlicerArgs({ plateIndex: 0 }), /one prepared plate/);
});

test('bundled leaf profiles resolve complete inherited and included machine, process and filament settings', t => {
  const f = fixture(t), profiles = resolveSlicerProfiles({ profileRoot: f.profileRoot, ...f.recipe.profiles });
  assert.equal(profiles.machine.machine_max_speed_x[0], '500');
  assert.match(profiles.machine.machine_start_gcode, /G28/);
  assert.equal(profiles.process.layer_height, '0.2');
  assert.equal(profiles.process.wall_loops, '3');
  assert.equal(profiles.filaments[0].nozzle_temperature[0], '220');
  assert.ok([profiles.machine, profiles.process, ...profiles.filaments].every(profile => !('inherits' in profile) && !('include' in profile)));
});

test('newer bundled typeless templates resolve only as includes within their trusted profile category', t => {
  const f = fixture(t); fs.mkdirSync(path.join(f.profileRoot, 'machine')); fs.mkdirSync(path.join(f.profileRoot, 'filament'));
  f.writeProfile('machine/start-template', { name: 'machine-start-template', machine_start_gcode: 'G28 ; newer trusted template' });
  f.writeProfile('filament/wrong-template', { name: 'wrong-template', machine_start_gcode: 'wrong category' });
  f.writeProfile('machine', { type: 'machine', name: 'machine', inherits: 'base-machine', include: ['machine-start-template'] });
  const resolved = resolveSlicerProfiles({ profileRoot: f.profileRoot, ...f.recipe.profiles });
  assert.match(resolved.machine.machine_start_gcode, /newer trusted template/);
  assert.throws(() => resolveSlicerProfiles({ profileRoot: f.profileRoot, ...f.recipe.profiles, machine: 'machine-start-template' }), error => error.code === 'FDM_PROFILE_INVALID');
  f.writeProfile('machine', { type: 'machine', name: 'machine', inherits: 'base-machine', include: ['wrong-template'] });
  assert.throws(() => resolveSlicerProfiles({ profileRoot: f.profileRoot, ...f.recipe.profiles }), error => error.code === 'FDM_PROFILE_REQUIRED');
});

test('profile resolution rejects path traversal, escaped symlinks, missing parents, ambiguous names and cycles', t => {
  const f = fixture(t), outside = path.join(f.directory, 'outside.json');
  fs.writeFileSync(outside, JSON.stringify({ type: 'machine', name: 'outside' }));
  const resolve = machine => resolveSlicerProfiles({ profileRoot: f.profileRoot, ...f.recipe.profiles, machine });
  assert.throws(() => resolve('../outside.json'), error => error.code === 'FDM_PROFILE_PATH_INVALID');
  fs.symlinkSync(outside, path.join(f.profileRoot, 'escape.json'));
  assert.throws(() => resolve('escape.json'), error => error.code === 'FDM_PROFILE_PATH_INVALID');
  f.writeProfile('broken', { type: 'machine', name: 'broken', inherits: 'missing-parent' });
  assert.throws(() => resolve('broken'), error => error.code === 'FDM_PROFILE_REQUIRED');
  f.writeProfile('cycle-a', { type: 'machine', name: 'cycle-a', inherits: 'cycle-b' });
  f.writeProfile('cycle-b', { type: 'machine', name: 'cycle-b', include: ['cycle-a'] });
  assert.throws(() => resolve('cycle-a'), error => error.code === 'FDM_PROFILE_INVALID');
  f.writeProfile('duplicate', { type: 'machine', name: 'Bambu Lab H2S 0.4 nozzle' });
  assert.throws(() => resolve('Bambu Lab H2S 0.4 nozzle'), error => error.code === 'FDM_PROFILE_REQUIRED');
});

test('offline slicing receives full explicit profiles and validates an unchanged selected-plate pose', async t => {
  const f = fixture(t), before = fs.readFileSync(f.inputPath);
  const result = await f.prepare();
  assert.equal(result.filePath, f.outputPath); assert.equal(result.platePath, 'Metadata/plate_1.gcode');
  assert.equal(result.quantityPerPlate, 1); assert.match(result.sha256, /^[a-f0-9]{64}$/); assert.match(result.profileFingerprint, /^[a-f0-9]{64}$/);
  assert.deepEqual(fs.readFileSync(f.inputPath), before);
  assert.equal(f.calls.length, 1); assert.equal(f.calls[0].options.shell, false); assert.equal(f.calls[0].options.timeoutMs, 1234);
  assert.equal(f.calls[0].profiles['machine.json'].machine_max_speed_x[0], '500');
  assert.equal(f.calls[0].profiles['process.json'].wall_loops, '4');
  assert.equal(f.calls[0].profiles['process.json'].enable_support, '1');
  assert.equal(f.calls[0].profiles['process.json'].support_on_build_plate_only, '1');
  assert.equal(f.calls[0].profiles['process.json'].support_critical_regions_only, '1');
  assert.equal(f.calls[0].profiles['process.json'].support_threshold_angle, '45');
  assert.equal(f.calls[0].profiles['filament-1.json'].filament_colour[0], '#000000');
  assert.equal(f.calls[0].profiles['filament-1.json'].overhang_fan_speed[0], '100');
  const dataDir = f.calls[0].args[f.calls[0].args.indexOf('--datadir') + 1];
  assert.equal(path.dirname(dataDir), f.calls[0].options.cwd);
  assert.equal(f.calls[0].options.env.TMPDIR, path.join(f.calls[0].options.cwd, 'tmp') + path.sep);
  assert.deepEqual(fs.readdirSync(f.directory).filter(name => name.startsWith('.fdm-slice-')), []);
});

test('oriented-unit recipes arrange the exact copy count before slicing and cache the verified layout', async t => {
  const f = fixture(t, { machine: { printable_area: ['0x0', '30x0', '30x30', '0x30'], printable_height: '250' } });
  const source = fs.readFileSync(f.inputPath);
  const recipe = { ...f.recipe, layoutMode: 'repeat_oriented', quantityPerPlate: 4 };
  const result = await f.prepare({ recipe });
  const inspection = await inspectFdmArchive(result.filePath);
  assert.equal(inspection.instanceCount, 4);
  assert.equal(result.quantityPerPlate, 4);
  assert.equal(result.sourceSha256, crypto.createHash('sha256').update(source).digest('hex'));
  assert.deepEqual(fs.readFileSync(f.inputPath), source);
  assert.equal(f.calls[0].args[f.calls[0].args.indexOf('--arrange') + 1], '0');
  assert.equal(f.calls[0].args[f.calls[0].args.indexOf('--orient') + 1], '0');
  assert.notEqual(f.calls[0].args.at(-1), f.inputPath);
  assert.deepEqual(await f.prepare({ recipe }), result);
  assert.equal(f.calls.length, 1);
  const changed = await f.prepare({ recipe: { ...recipe, quantityPerPlate: 5 } });
  assert.notEqual(changed.profileFingerprint, result.profileFingerprint);
  assert.equal((await inspectFdmArchive(changed.filePath)).instanceCount, 5);
  assert.equal(f.calls.length, 2);
});

test('automatic copy layout rejects excessive quantity before invoking Bambu Studio', async t => {
  const f = fixture(t, { machine: { printable_area: ['0x0', '5x0', '5x5', '0x5'], printable_height: '250' } });
  await assert.rejects(f.prepare({ recipe: { ...f.recipe, layoutMode: 'repeat_oriented', quantityPerPlate: 4 } }),
    error => error.code === 'FDM_LAYOUT_DOES_NOT_FIT');
  assert.equal(f.calls.length, 0);
  assert.equal(fs.existsSync(f.outputPath), false);
  assert.deepEqual(fs.readdirSync(f.directory).filter(name => name.startsWith('.fdm-slice-')), []);
});

test('automatic copies reject sliced, ambiguous multi-unit and multicolour source files', async t => {
  const f = fixture(t), recipe = { ...f.recipe, layoutMode: 'repeat_oriented', quantityPerPlate: 4 };
  f.writeInput({ '3D/3dmodel.model': model({ copies: 2 }), 'Metadata/model_settings.config': modelConfig({ copies: 2 }) });
  await assert.rejects(f.prepare({ recipe }), error => error.code === 'FDM_LAYOUT_SOURCE_INVALID');
  f.writeInput({ 'Metadata/project_settings.config': projectSettings({ materials: ['PLA', 'PLA'] }) });
  await assert.rejects(f.prepare({ recipe }), error => error.code === 'FDM_LAYOUT_FILAMENT_UNSUPPORTED');
  f.writeInput({}, [{ name: 'Metadata/plate_1.gcode', text: 'G28\n' }]);
  await assert.rejects(f.prepare({ recipe }), error => error.code === 'FDM_LAYOUT_SOURCE_INVALID');
  assert.equal(f.calls.length, 0);
});

test('a slicer that drops requested copies cannot publish an automatic-copy plate', async t => {
  const f = fixture(t, { machine: { printable_area: ['0x0', '30x0', '30x30', '0x30'], printable_height: '250' } });
  const run = async (...args) => {
    const result = await f.run(...args), argv = args[1], output = argv[argv.indexOf('--export-3mf') + 1];
    python(PATCH_ZIP, { input: output, output, changes: {
      '3D/3dmodel.model': model(), 'Metadata/model_settings.config': modelConfig(),
    } });
    return result;
  };
  await assert.rejects(f.prepare({ recipe: { ...f.recipe, layoutMode: 'repeat_oriented', quantityPerPlate: 4 }, run }),
    error => error.code === 'FDM_PREPARED_POSE_CHANGED');
  assert.equal(fs.existsSync(f.outputPath), false);
});

test('slice cache keys include input, resolved profiles, executable identity and CLI version', async t => {
  const f = fixture(t), first = await f.prepare();
  assert.deepEqual(await f.prepare(), first); assert.equal(f.calls.length, 1);
  f.writeProfile('base-process', { type: 'process', name: 'base-process', layer_height: '0.16', wall_loops: '2', outer_wall_speed: '50' });
  const profileChanged = await f.prepare(); assert.notEqual(profileChanged.profileFingerprint, first.profileFingerprint); assert.equal(f.calls.length, 2);
  const versionChanged = await f.prepare({ slicerConfig: { ...f.slicerConfig, cliVersion: 'new-verified-version' } });
  assert.notEqual(versionChanged.profileFingerprint, profileChanged.profileFingerprint); assert.equal(f.calls.length, 3);
  fs.writeFileSync(f.slicerConfig.executable, 'Changed executable identity');
  await f.prepare(); assert.equal(f.calls.length, 4);
  f.writeInput({ '3D/3dmodel.model': model({ transform: '1 0 0 0 1 0 0 0 1 15 25 0' }) });
  await f.prepare(); assert.equal(f.calls.length, 5);
});

test('already sliced files are verified and copied without running or requiring a slicer installation', async t => {
  const f = fixture(t); await f.prepare();
  const final = path.join(f.directory, 'second.gcode.3mf');
  const result = await prepareFdmFile({ inputPath: f.outputPath, outputPath: final,
    recipe: f.recipe, printer: f.printer, slicerConfig: {}, run: () => assert.fail('Already sliced files must not be resliced') });
  assert.equal(result.filePath, final); assert.deepEqual(fs.readFileSync(final), fs.readFileSync(f.outputPath));
  assert.equal(result.quantityPerPlate, 1);
});

test('recipe/printer model, material and nozzle compatibility must be explicit', async t => {
  const f = fixture(t);
  for (const printer of [{ ...f.printer, model: 'X1C' }, { ...f.printer, nozzleDiameter: .6 },
    { ...f.printer, material: 'PETG' }, { model: 'H2S' }]) {
    await assert.rejects(f.prepare({ printer }), error => error.code === 'FDM_PROFILE_MISMATCH');
  }
  assert.equal(f.calls.length, 0);
});

test('every inspected source hash stays bound even for a legacy recipe without a routing mode', async t => {
  const f = fixture(t);
  await assert.rejects(f.prepare({ recipe: { ...f.recipe, sourceSha256: '0'.repeat(64) } }),
    error => error.code === 'FDM_SOURCE_CHANGED');
  assert.equal(f.calls.length, 0);
});

test('incompatible inherited machine, process and material profiles stop before slicing', async t => {
  const f = fixture(t);
  f.writeProfile('machine', { type: 'machine', name: 'Bambu Lab H2S 0.6 nozzle', printer_model: 'Bambu Lab H2S', nozzle_diameter: ['0.6'] });
  await assert.rejects(f.prepare(), error => error.code === 'FDM_PROFILE_MISMATCH');
  f.writeProfile('machine', { type: 'machine', name: 'Bambu Lab H2S 0.4 nozzle', printer_model: 'Bambu Lab H2S', nozzle_diameter: ['nonsense'] });
  await assert.rejects(f.prepare(), error => error.code === 'FDM_PROFILE_MISMATCH');
  f.writeProfile('machine', { type: 'machine', name: 'Bambu Lab H2S 0.4 nozzle', printer_model: 'Bambu Lab H2S', nozzle_diameter: ['0.4'] });
  f.writeProfile('process', { type: 'process', name: 'explicit-process', compatible_printers: ['Bambu Lab X1 Carbon 0.4 nozzle'] });
  await assert.rejects(f.prepare(), error => error.code === 'FDM_PROFILE_MISMATCH');
  f.writeProfile('process', { type: 'process', name: 'explicit-process' });
  f.writeProfile('filament', { type: 'filament', name: 'explicit-filament', filament_type: ['PETG'] });
  await assert.rejects(f.prepare(), error => error.code === 'FDM_PROFILE_MISMATCH');
  assert.equal(f.calls.length, 0);
});

test('H2D prepared files require explicit complete extruder and AMS/external-spool mappings', async t => {
  const f = fixture(t);
  f.writeInput({ 'Metadata/project_settings.config': projectSettings({ modelName: 'Bambu Lab H2D', nozzles: ['0.4', '0.4'] }) },
    [{ name: 'Metadata/plate_1.gcode', text: 'G28\nG1 X12 Y22 Z0.2\n' },
      { name: 'Metadata/slice_info.config', text: sliceInfo({ modelName: 'H2D', nozzles: '0.4,0.4', extruders: [2] }) }]);
  const recipe = { ...f.recipe, model: 'H2D', nozzleDiameters: [.4, .4] };
  const printer = { ...f.printer, model: 'H2D', nozzleDiameters: [.4, .4] };
  await assert.rejects(f.prepare({ recipe, printer }), error => error.code === 'FDM_MAPPING_REQUIRED');
  await assert.rejects(f.prepare({ recipe: { ...recipe, filamentMapping: [{ filamentIndex: 1, extruder: 2, amsSlot: -1 }] }, printer }), error => error.code === 'FDM_MAPPING_REQUIRED');
  const prepared = await f.prepare({ recipe: { ...recipe, filamentMapping: [{ filamentIndex: 1, extruder: 1, amsSlot: -1, nozzleDiameter: .4 }] }, printer });
  assert.equal(prepared.platePath, 'Metadata/plate_1.gcode'); assert.equal(f.calls.length, 0);
});

test('sliced-file metadata and G-code headers cannot silently disagree about the target printer or nozzle', async t => {
  const f = fixture(t); await f.prepare();
  const corrupted = path.join(f.directory, 'wrong.gcode.3mf');
  python(PATCH_ZIP, { input: f.outputPath, output: corrupted, changes: {
    'Metadata/plate_1.gcode': '; printer_model = Bambu Lab X1 Carbon\n; nozzle_diameter = 0.4\nG28\n',
  } });
  await assert.rejects(f.prepare({ inputPath: corrupted }), error => error.code === 'FDM_PROFILE_MISMATCH');
  python(PATCH_ZIP, { input: f.outputPath, output: corrupted, changes: {
    'Metadata/plate_1.gcode': '; printer_model = Bambu Lab H2S\n; nozzle_diameter = 0.6\nG28\n',
  } });
  await assert.rejects(f.prepare({ inputPath: corrupted }), error => error.code === 'FDM_PROFILE_MISMATCH');
});

for (const [label, changes] of [
  ['rotates a model', { '3D/3dmodel.model': model({ transform: '0 1 0 -1 0 0 0 0 1 12 22 0' }) }],
  ['rotates a model by half a degree', { '3D/3dmodel.model': model({ transform: '0.999961923 0.008726535 0 -0.008726535 0.999961923 0 0 0 1 12 22 0' }) }],
  ['scales a model even within coordinate tolerance', { '3D/3dmodel.model': model({ transform: '1.000001 0 0 0 1 0 0 0 1 12 22 0' }) }],
  ['changes mesh topology', { '3D/3dmodel.model': model().replace('v1="0" v2="2" v3="1"', 'v1="0" v2="1" v3="2"') }],
  ['moves a model', { '3D/3dmodel.model': model({ transform: '1 0 0 0 1 0 0 0 1 15 22 0' }) }],
  ['arrays extra copies', { '3D/3dmodel.model': model({ copies: 2 }), 'Metadata/model_settings.config': modelConfig({ copies: 2 }) }],
]) test(`output is rejected if the slicer ${label}`, async t => {
  const f = fixture(t);
  await assert.rejects(f.prepare({ run: async (command, args, options) => {
    await f.run(command, args, options);
    const output = args[args.indexOf('--export-3mf') + 1];
    python(PATCH_ZIP, { input: output, output: `${output}.changed`, changes }); fs.renameSync(`${output}.changed`, output);
    return { code: 0 };
  } }), error => error.code === 'FDM_PREPARED_POSE_CHANGED');
  assert.equal(fs.existsSync(f.outputPath), false);
  assert.deepEqual(fs.readdirSync(f.directory).filter(name => name.startsWith('.fdm-slice-')), []);
});

test('harmless object ID renumbering preserves geometry and passes the selected-plate audit', async t => {
  const f = fixture(t);
  const result = await f.prepare({ run: async (command, args, options) => {
    await f.run(command, args, options);
    const output = args[args.indexOf('--export-3mf') + 1];
    python(PATCH_ZIP, { input: output, output: `${output}.changed`, changes: {
      '3D/3dmodel.model': model({ objectId: 9 }), 'Metadata/model_settings.config': modelConfig({ objectId: 9 }),
    } }); fs.renameSync(`${output}.changed`, output); return { code: 0 };
  } });
  assert.equal(result.quantityPerPlate, 1);
});

test('sub-micron serialization across a rounding boundary passes the bounded coordinate audit and cache check', async t => {
  const f = fixture(t);
  f.writeInput({ '3D/3dmodel.model': model({ transform: '1 0 0 0 1 0 0 0 1 12.000004999 22 0' }) });
  const run = async (command, args, options) => {
    await f.run(command, args, options); const output = args[args.indexOf('--export-3mf') + 1];
    python(PATCH_ZIP, { input: output, output: `${output}.changed`, changes: {
      '3D/3dmodel.model': model({ transform: '1 0 0 0 1 0 0 0 1 12.000005001 22 0' }),
    } }); fs.renameSync(`${output}.changed`, output); return { code: 0 };
  };
  const result = await f.prepare({ run });
  assert.notEqual((await inspectFdmArchive(f.inputPath)).poseFingerprint, (await inspectFdmArchive(f.outputPath)).poseFingerprint);
  assert.deepEqual(await f.prepare({ run }), result); assert.equal(f.calls.length, 1);
});

test('missing or empty selected G-code never becomes a dispatchable output', async t => {
  const f = fixture(t);
  await assert.rejects(f.prepare({ run: async (command, args) => {
    fs.copyFileSync(f.inputPath, args[args.indexOf('--export-3mf') + 1]); return { code: 0 };
  } }), error => error.code === 'FDM_SLICER_FAILED');
  f.writeInput({}, [{ name: 'Metadata/plate_1.gcode', text: '' }]);
  await assert.rejects(f.prepare(), error => error.code === 'FDM_ARCHIVE_INVALID');
});

test('slicer failures preserve the input and any previous valid cache output', async t => {
  const f = fixture(t); await f.prepare(); const before = fs.readFileSync(f.outputPath), original = fs.readFileSync(f.inputPath);
  await assert.rejects(f.prepare({ slicerConfig: { ...f.slicerConfig, cliVersion: 'changed-version' },
    run: async () => ({ code: 1, stderr: 'Synthetic slicer error' }) }), error => error.code === 'FDM_SLICER_FAILED');
  assert.deepEqual(fs.readFileSync(f.inputPath), original); assert.deepEqual(fs.readFileSync(f.outputPath), before);
});

for (const [label, entry] of [
  ['parent traversal', { name: '../outside', text: 'bad' }],
  ['absolute archive path', { name: '/tmp/outside', text: 'bad' }],
  ['symbolic link', { name: 'linked', text: '/etc/passwd', symlink: true }],
  ['duplicate path', { name: '3D/3dmodel.model', text: model() }],
  ['XML entities', { name: 'Metadata/evil.xml.rels', text: '<!DOCTYPE x [<!ENTITY a "bad">]><Relationships />' }],
  ['external relationships', { name: '_rels/.rels', text: '<Relationships><Relationship Target="https://example.com/model" TargetMode="External"/></Relationships>' }],
]) test(`3MF inspection rejects ${label}`, async t => {
  const f = fixture(t); f.writeInput({}, [entry]);
  await assert.rejects(inspectFdmArchive(f.inputPath), error => error.code === 'FDM_ARCHIVE_INVALID');
});

test('ZIP entry, decompression, metadata and geometry limits are enforced before preparation', async t => {
  const f = fixture(t);
  await assert.rejects(inspectFdmArchive(f.inputPath, { limits: { maxEntries: 1 } }), error => error.code === 'FDM_ARCHIVE_INVALID');
  await assert.rejects(inspectFdmArchive(f.inputPath, { limits: { maxUncompressedBytes: 100 } }), error => error.code === 'FDM_ARCHIVE_INVALID');
  await assert.rejects(inspectFdmArchive(f.inputPath, { limits: { maxXmlBytes: 100 } }), error => error.code === 'FDM_ARCHIVE_INVALID');
  await assert.rejects(inspectFdmArchive(f.inputPath, { limits: { maxVertices: 1 } }), error => error.code === 'FDM_ARCHIVE_INVALID');
  await assert.rejects(inspectFdmArchive(f.inputPath, { limits: { maxEntries: 500000 } }), /within the supported bounds/);
});

test('plate selection and optional G-code checksums must match the prepared artifact', async t => {
  const f = fixture(t);
  await assert.rejects(f.prepare({ recipe: { ...f.recipe, plateIndex: 2 } }), error => error.code === 'FDM_ARCHIVE_INVALID');
  f.writeInput({}, [{ name: 'Metadata/plate_1.gcode', text: 'G28\n' },
    { name: 'Metadata/plate_1.gcode.md5', text: '00000000000000000000000000000000' }]);
  await assert.rejects(f.prepare(), error => error.code === 'FDM_ARCHIVE_INVALID');
});

test('dispatch recipe aliases support PLA Basic while preserving explicit trusted profile selection', async t => {
  const f = fixture(t);
  const result = await f.prepare({ recipe: { compatibleModels: ['H2S', 'X1C'], nozzleMm: .4, material: 'PLA Basic',
    processProfile: 'explicit-process', filamentProfile: 'explicit-filament', plateIndex: 1, quantityPerPlate: 5 },
  printer: { model: 'H2S', nozzleMm: .4, material: 'PLA' }, slicerConfig: { ...f.slicerConfig, machineProfile: 'machine.json' } });
  assert.equal(result.quantityPerPlate, 5); assert.equal(f.calls.length, 1);
});

test('workshop aliases choose model-specific trusted presets without requiring operator profile names', async t => {
  const f = fixture(t);
  f.writeProfile('workshop-process', { type: 'process', name: '0.20mm Standard @BBL H2S', inherits: 'base-process' });
  f.writeProfile('workshop-filament', { type: 'filament', name: 'Bambu PLA Basic @BBL H2S', inherits: 'base-filament' });
  const recipe = { compatibleModels: ['H2S'], nozzleMm: .4, material: 'PLA Basic', plateIndex: 1, quantityPerPlate: 1,
    processProfile: '@workshop-default', filamentProfile: '@workshop-default' };
  await f.prepare({ recipe });
  assert.equal(f.calls[0].profiles['machine.json'].name, 'Bambu Lab H2S 0.4 nozzle');
  assert.equal(f.calls[0].profiles['process.json'].name, '0.20mm Standard @BBL H2S');
  assert.equal(f.calls[0].profiles['filament-1.json'].name, 'Bambu PLA Basic @BBL H2S');
  await assert.rejects(f.prepare({ recipe: { ...recipe, nozzleMm: .6 }, printer: { ...f.printer, nozzleDiameter: .6 } }), error => error.code === 'FDM_PROFILE_MISMATCH');
});

test('one workshop PLA alias supplies a complete profile for every declared source filament ID', async t => {
  const f = fixture(t);
  f.writeProfile('workshop-process', { type: 'process', name: '0.20mm Standard @BBL H2S', inherits: 'base-process' });
  f.writeProfile('workshop-filament', { type: 'filament', name: 'Bambu PLA Basic @BBL H2S', inherits: 'base-filament' });
  f.writeInput({ 'Metadata/project_settings.config': projectSettings({ materials: ['PLA', 'PLA', 'PLA', 'PLA'] }) });
  const recipe = { compatibleModels: ['H2S'], nozzleMm: .4, material: 'PLA Basic', plateIndex: 1, quantityPerPlate: 1,
    processProfile: '@workshop-default', filamentProfile: '@workshop-default' };
  await f.prepare({ recipe });
  const supplied = Object.entries(f.calls[0].profiles).filter(([name]) => /^filament-/.test(name));
  assert.equal(supplied.length, 4);
  assert.ok(supplied.every(([, profile]) => profile.name === 'Bambu PLA Basic @BBL H2S' && profile.filament_colour[0] === '#000000'));
  await f.prepare({ recipe: { ...f.recipe, processOverrides: { wall_loops: 5 } } });
  assert.equal(Object.keys(f.calls[1].profiles).filter(name => /^filament-/.test(name)).length, 1, 'explicit profiles must not be duplicated');
  f.writeInput({ 'Metadata/project_settings.config': '{}' });
  await assert.rejects(f.prepare({ recipe }), error => error.code === 'FDM_MAPPING_REQUIRED');
});

test('process and cooling overrides are bounded, whitelisted and invalidate the slice cache', async t => {
  const f = fixture(t), first = await f.prepare();
  const second = await f.prepare({ recipe: { ...f.recipe, processOverrides: { wall_loops: 6 },
    filamentOverrides: { overhang_fan_speed: 95, filament_colour: '#ff0000' } } });
  assert.notEqual(second.profileFingerprint, first.profileFingerprint);
  assert.equal(f.calls.at(-1).profiles['process.json'].wall_loops, '6');
  assert.deepEqual(f.calls.at(-1).profiles['filament-1.json'].filament_colour, ['#FF0000']);
  for (const bad of [{ processOverrides: { post_process: 'touch /tmp/unwanted' } },
    { processOverrides: { wall_loops: 0 } }, { processOverrides: [] },
    { processOverrides: { support_threshold_angle: 91 } }, { processOverrides: { support_threshold_angle: 44.5 } },
    { processOverrides: { support_critical_regions_only: 'yes' } },
    { processOverrides: { enable_support: 'yes' } }, { filamentOverrides: { overhang_fan_speed: 101 } },
    { filamentOverrides: { fan_min_speed: 100, fan_max_speed: 60 } }]) {
    await assert.rejects(f.prepare({ recipe: { ...f.recipe, ...bad } }), error => error.code === 'FDM_PROFILE_INVALID');
  }
  assert.equal(f.calls.length, 2);
});

test('operator-selected colours are applied to trusted profiles and invalidate prepared caches', async t => {
  const f = fixture(t), first = await f.prepare();
  const selected = { ...f.recipe, colour: 'Purple', colourHex: '#8040c0' };
  const purple = await f.prepare({ recipe: selected });
  assert.deepEqual(f.calls.at(-1).profiles['filament-1.json'].filament_colour, ['#8040C0']);
  assert.notEqual(purple.profileFingerprint, first.profileFingerprint);
  assert.deepEqual(await f.prepare({ recipe: selected }), purple); assert.equal(f.calls.length, 2);
  await f.prepare({ recipe: { ...selected, colour: 'Red', colourHex: '#FF0000' } });
  assert.equal(f.calls.length, 3);
  assert.deepEqual(f.calls.at(-1).profiles['filament-1.json'].filament_colour, ['#FF0000']);
  await assert.rejects(f.prepare({ recipe: { ...selected, filamentOverrides: { filament_colour: '#000000' } } }),
    error => error.code === 'FDM_PROFILE_INVALID');
  for (const selection of [{ colour: 'Purple' }, { colourHex: 'purple' }, { colourHex: '#123456FF' }]) {
    await assert.rejects(f.prepare({ recipe: { ...f.recipe, ...selection } }), error => error.code === 'FDM_COLOUR_REQUIRED');
  }
  assert.equal(f.calls.length, 3, 'unverified or conflicting colour choices never launch a slicer');
});

test('already sliced single-colour files retain their bytes when deliberately printed using another loaded colour', async t => {
  const f = fixture(t), project = JSON.parse(projectSettings()); project.filament_colour = ['#000000'];
  f.writeInput({ 'Metadata/project_settings.config': JSON.stringify(project) }, [
    { name: 'Metadata/slice_info.config', text: sliceInfo() },
    { name: 'Metadata/plate_1.gcode', text: '; printer_model = Bambu Lab H2S\n; nozzle_diameter = 0.4\n; filament_type = PLA\nG28\n' },
  ]);
  const before = fs.readFileSync(f.inputPath);
  const result = await f.prepare({ recipe: { ...f.recipe, colour: 'Purple', colourHex: '#8040C0' }, slicerConfig: {},
    run: () => assert.fail('An already sliced file must not be resliced just to change display colour') });
  assert.deepEqual(fs.readFileSync(result.filePath), before);
  assert.deepEqual(result.filamentColours, ['#000000']); assert.equal(result.allFilamentsSingleColourPla, true);
  assert.equal(f.calls.length, 0);
});

test('filament inspection retains all declared IDs, proven used IDs and explicit file extruders', async t => {
  const f = fixture(t), project = JSON.parse(projectSettings({ materials: ['PLA', 'PLA'] }));
  project.filament_colour = ['#161616', '#FF0000'];
  f.writeInput({ 'Metadata/project_settings.config': JSON.stringify(project) }, [
    { name: 'Metadata/slice_info.config', text: sliceInfo({ materials: ['PLA'], extruders: [1, 2] }) },
    { name: 'Metadata/plate_1.gcode', text: '; printer_model = Bambu Lab H2S\n; nozzle_diameter = 0.4\n; filament_type = PLA;PLA\nG28\n' },
  ]);
  assert.deepEqual(getFdmFilamentDefinitions(await inspectFdmArchive(f.inputPath)), [
    { filamentIndex: 1, material: 'PLA', colourHex: '#000000', used: true, extruder: 0 },
    { filamentIndex: 2, material: 'PLA', colourHex: '#FF0000', used: false, extruder: 1 },
  ]);
  f.writeInput({ 'Metadata/project_settings.config': JSON.stringify(project) });
  assert.ok(getFdmFilamentDefinitions(await inspectFdmArchive(f.inputPath)).every(entry => entry.used === null && entry.extruder === undefined));
});

test('an explicit ordinary unsliced plate proves its used object filament while retaining unused palette IDs', async t => {
  const f = fixture(t);
  f.writeInput({ '3D/3dmodel.model': model({ copies: 2 }),
    'Metadata/model_settings.config': explicitUsageSettings({ copies: 2 }).replace('<plate>', '<plate><metadata key="filament_map_mode" value="Auto For Flush"/><metadata key="filament_maps" value="1 1 1 1"/><metadata key="filament_volume_maps" value="0 0 0 0"/>'),
    'Metadata/project_settings.config': explicitUsageProject() }, [
    { name: 'Metadata/filament_sequence.json', text: JSON.stringify({ plate_1: { sequence: [], nozzle_sequence: [], optimal_assignment: [] } }) },
  ]);
  const inspected = await inspectFdmArchive(f.inputPath);
  assert.equal(inspected.hasGcode, false); assert.equal(inspected.instanceCount, 2);
  assert.deepEqual(inspected.unslicedUsedFilamentIndices, [1]);
  assert.deepEqual(getFdmFilamentDefinitions(inspected).map(entry => [entry.filamentIndex, entry.used]), [[1, true], [2, false], [3, false], [4, false]]);
  assert.equal(FDM_FILAMENT_USAGE_VERSION, 2); assert.equal(f.calls.length, 0);
});

test('native inference follows only the explicitly selected plate and validates inherited normal/support-blocker part identities', async t => {
  const f = fixture(t), part = model().match(/<resources>([\s\S]*?)<\/resources>/)[1];
  const blocker = model({ objectId: 2 }).match(/<resources>([\s\S]*?)<\/resources>/)[1].replace('type="model"', 'type="other"');
  const assembly = `<model xmlns="http://schemas.microsoft.com/3dmanufacturing/core/2015/02" unit="millimeter"><resources>
    <object id="3" type="model"><components><component objectid="1" path="Objects/unit.model"/><component objectid="2" path="Objects/unit.model"/></components></object>
    <object id="4" type="model"><components><component objectid="1" path="Objects/unit.model"/><component objectid="2" path="Objects/unit.model"/></components></object>
    </resources><build><item objectid="3"/><item objectid="4"/></build></model>`;
  const object = (id, extruder) => `<object id="${id}"><metadata key="extruder" value="${extruder}"/><part id="1" subtype="normal_part"/><part id="2" subtype="support_blocker"/></object>`;
  const plate = (index, id) => `<plate><metadata key="plater_id" value="${index}"/><model_instance><metadata key="object_id" value="${id}"/><metadata key="instance_id" value="0"/></model_instance></plate>`;
  const settings = `<config>${object(3, 1)}${object(4, 3)}${plate(1, 3)}${plate(2, 4)}</config>`;
  f.writeInput({ '3D/3dmodel.model': assembly, 'Metadata/model_settings.config': settings,
    'Metadata/project_settings.config': explicitUsageProject() }, [{ name: '3D/Objects/unit.model',
    text: `<model xmlns="http://schemas.microsoft.com/3dmanufacturing/core/2015/02" unit="millimeter"><resources>${part}${blocker}</resources></model>` }]);
  assert.deepEqual((await inspectFdmArchive(f.inputPath)).unslicedUsedFilamentIndices, [1]);
  assert.deepEqual((await inspectFdmArchive(f.inputPath, { plateIndex: 2 })).unslicedUsedFilamentIndices, [3]);
  f.writeInput({ '3D/3dmodel.model': assembly, 'Metadata/model_settings.config': settings.replace('subtype="support_blocker"', 'subtype="unknown_modifier"'),
    'Metadata/project_settings.config': explicitUsageProject() }, [{ name: '3D/Objects/unit.model',
    text: `<model xmlns="http://schemas.microsoft.com/3dmanufacturing/core/2015/02" unit="millimeter"><resources>${part}${blocker}</resources></model>` }]);
  assert.equal((await inspectFdmArchive(f.inputPath)).unslicedUsedFilamentIndices, null);
});

test('painting, unresolved defaults or overrides, supports and custom layer changes keep unsliced usage unknown', async t => {
  const f = fixture(t), settings = explicitUsageSettings(), project = explicitUsageProject();
  const cases = [
    { settings: modelConfig() }, { settings: explicitUsageSettings({ extruder: '0' }) },
    { settings: explicitUsageSettings({ extruder: '5' }) },
    { settings: settings.replace('</object>', '<metadata key="extruder" value="2"/></object>') },
    { settings: settings.replace('</object>', '<part id="1" subtype="normal_part"><metadata key="extruder" value="0"/></part></object>') },
    { settings: settings.replace('<metadata key="instance_id"', '<metadata key="extruder" value="2"/><metadata key="instance_id"') },
    { settings: settings.replace('<plate>', '<plate><metadata key="filament_maps" value="1 2 1 1"/>') },
    { settings: settings.replace('<plate>', '<plate><metadata key="filament_maps" value="1 2 1 2"/>'),
      project: explicitUsageProject({ printer_model: 'Bambu Lab H2D', printer_settings_id: 'Bambu Lab H2D 0.4 nozzle' }) },
    { settings: settings.replace('<plate>', '<plate><metadata key="filament_maps" value="1"/>') },
    { settings: settings.replace('<plate>', '<plate><metadata key="filament_volume_maps" value="0 1 0 0"/>') },
    { settings: settings.replace('</object>', '<metadata key="support_filament" value="2"/></object>') },
    { model: model().replace('<triangle ', '<triangle paint_color="1" ') },
    { model: model().replace('<object ', '<object pid="1" pindex="0" ') },
    { project: explicitUsageProject({ support_filament: '2', enable_support: '0' }) },
    { project: explicitUsageProject({ support_interface_filament: '2' }) },
    { project: explicitUsageProject({ wall_filament: '2' }) },
    { project: projectSettings({ materials: ['PLA', 'PLA'] }) },
    { project: explicitUsageProject({ colorprint_heights: [1.2] }) },
    { project: explicitUsageProject({ template_custom_gcode: 'T1' }) },
    { extra: [{ name: 'Metadata/custom_gcode_per_layer.xml', text: '<custom_gcodes><code value="T1"/></custom_gcodes>' }] },
    { extra: [{ name: 'Metadata/filament_sequence.json', text: JSON.stringify({ plate_1: { sequence: [1, 2] } }) }] },
  ];
  for (const value of cases) {
    f.writeInput({ '3D/3dmodel.model': value.model || model(), 'Metadata/model_settings.config': value.settings || settings,
      'Metadata/project_settings.config': value.project || project }, value.extra || []);
    const inspected = await inspectFdmArchive(f.inputPath);
    assert.equal(inspected.unslicedUsedFilamentIndices, null, JSON.stringify(value));
    assert.ok(getFdmFilamentDefinitions(inspected).every(entry => entry.used === null));
  }
});

test('selected sliced metadata remains authoritative and stale unsliced slice metadata cannot invent used filaments', async t => {
  const f = fixture(t), base = { 'Metadata/model_settings.config': explicitUsageSettings(),
    'Metadata/project_settings.config': explicitUsageProject() };
  const sliced = { name: 'Metadata/slice_info.config', text: sliceInfo().replace('filament id="1"', 'filament id="3"') };
  f.writeInput(base, [sliced]);
  assert.deepEqual(getFdmFilamentDefinitions(await inspectFdmArchive(f.inputPath)).map(entry => entry.used), [true, false, false, false]);
  f.writeInput({ ...base, 'Metadata/model_settings.config': modelConfig() }, [sliced]);
  assert.ok(getFdmFilamentDefinitions(await inspectFdmArchive(f.inputPath)).every(entry => entry.used === null));
  f.writeInput(base, [sliced, { name: 'Metadata/plate_1.gcode', text: '; printer_model = Bambu Lab H2S\n; filament_type = PLA;PLA;PLA;PLA\nG28\n' }]);
  assert.deepEqual(getFdmFilamentDefinitions(await inspectFdmArchive(f.inputPath)).map(entry => entry.used), [false, false, true, false]);
});

test('explicit routing is bound to the inspected file digest and definitions before copying or slicing', async t => {
  const f = fixture(t), recipe = await routedRecipe(f);
  for (const changed of [
    { sourceSha256: '0'.repeat(64) },
    { filamentDefinitions: [{ ...recipe.filamentDefinitions[0], used: true }] },
    { filamentRouting: [] }, { filamentSlots: [] },
  ]) await assert.rejects(f.prepare({ recipe: { ...recipe, ...changed } }), error => ['FDM_SOURCE_CHANGED', 'FDM_MAPPING_REQUIRED'].includes(error.code));
  const single = await routedRecipe(f, 'single_colour');
  await assert.rejects(f.prepare({ recipe: { ...single, singleColourPlateConfirmed: false } }), error => error.code === 'FDM_MAPPING_REQUIRED');
  assert.equal(f.calls.length, 0); assert.equal(fs.existsSync(f.outputPath), false);
});

test('prepared multicolour files preserve bytes and every explicit route including unused declared IDs', async t => {
  const f = fixture(t), project = JSON.parse(projectSettings({ materials: ['PLA', 'PLA'] }));
  project.filament_colour = ['#000000', '#FF0000'];
  f.writeInput({ 'Metadata/project_settings.config': JSON.stringify(project) }, [
    { name: 'Metadata/slice_info.config', text: sliceInfo() },
    { name: 'Metadata/plate_1.gcode', text: '; printer_model = Bambu Lab H2S\n; nozzle_diameter = 0.4\n; filament_type = PLA;PLA\nG28\n' },
  ]);
  const recipe = await routedRecipe(f), result = await f.prepare({ recipe, slicerConfig: {}, run: () => assert.fail('Do not reslice prepared multicolour bytes') });
  assert.deepEqual(fs.readFileSync(result.filePath), fs.readFileSync(f.inputPath));
  assert.equal(result.sourceSha256, recipe.sourceSha256); assert.equal(result.filamentCount, 2);
  assert.deepEqual(result.filamentDefinitions.map(entry => entry.used), [true, false]);
});

test('touchscreen handoff preserves sliced file filaments without requiring loaded material or stored AMS routing', async t => {
  const f = fixture(t), project = JSON.parse(projectSettings({ materials: ['PLA', 'PLA'] }));
  project.filament_colour = ['#000000', '#FF0000'];
  f.writeInput({ 'Metadata/project_settings.config': JSON.stringify(project) }, [
    { name: 'Metadata/slice_info.config', text: sliceInfo() },
    { name: 'Metadata/plate_1.gcode', text: '; printer_model = Bambu Lab H2S\n; nozzle_diameter = 0.4\n; filament_type = PLA;PLA\nG28\n' },
  ]);
  const inspected = await routedRecipe(f), recipe = { ...inspected, dispatchMode: 'printer_screen',
    filamentSlots: [{ amsId: 0, slotId: 3 }] };
  delete recipe.mode; delete recipe.filamentRouting;
  const before = fs.readFileSync(f.inputPath);
  const result = await f.prepare({ recipe, printer: { ...f.printer, material: 'PETG' }, slicerConfig: {},
    run: () => assert.fail('Prepared file must not be resliced for touchscreen filament choice') });
  assert.deepEqual(fs.readFileSync(result.filePath), before);
  assert.deepEqual(result.filamentColours, ['#000000', '#FF0000']);
  await assert.rejects(f.prepare({ recipe: { ...recipe, sourceSha256: 'a'.repeat(64) } }), error => error.code === 'FDM_SOURCE_CHANGED');
});

test('automatic reported routing permits one used filament with unused IDs without inventing an operator confirmation', async t => {
  const f = fixture(t), project = JSON.parse(projectSettings({ materials: ['PLA', 'PLA'] }));
  project.filament_colour = ['#000000', '#FF0000'];
  f.writeInput({ 'Metadata/project_settings.config': JSON.stringify(project) }, [
    { name: 'Metadata/slice_info.config', text: sliceInfo() },
    { name: 'Metadata/plate_1.gcode', text: '; printer_model = Bambu Lab H2S\n; nozzle_diameter = 0.4\n; filament_type = PLA;PLA\nG28\n' },
  ]);
  const recipe = { ...await routedRecipe(f, 'single_colour'), routingSource: 'reported', dispatchMode: 'lan_start' };
  delete recipe.singleColourPlateConfirmed;
  assert.deepEqual(recipe.filamentDefinitions.map(entry => entry.used), [true, false]);
  const result = await f.prepare({ recipe, slicerConfig: {}, run: () => assert.fail('Never reslice a prepared automatic-start job') });
  assert.deepEqual(fs.readFileSync(result.filePath), fs.readFileSync(f.inputPath));
  assert.deepEqual(result.filamentColours, ['#000000', '#FF0000']);
});

test('unknown native filament usage cannot be automatically flattened to one reported feed', async t => {
  const f = fixture(t), recipe = { ...await routedRecipe(f, 'single_colour'), routingSource: 'reported', dispatchMode: 'lan_start' };
  delete recipe.singleColourPlateConfirmed;
  assert.equal(recipe.filamentDefinitions[0].used, null);
  await assert.rejects(f.prepare({ recipe }), error => error.code === 'FDM_MAPPING_REQUIRED');
  assert.equal(f.calls.length, 0);
});

test('legacy unknown usage may refine without changing explicit routes, while old single-feed approval stays conservative', async t => {
  const f = fixture(t);
  f.writeInput({ 'Metadata/model_settings.config': explicitUsageSettings(), 'Metadata/project_settings.config': explicitUsageProject() });
  const fresh = await routedRecipe(f), legacy = { ...fresh, routingSource: 'operator', dispatchMode: 'lan_start',
    filamentDefinitions: fresh.filamentDefinitions.map(entry => ({ ...entry, used: null })) };
  const before = JSON.parse(JSON.stringify(legacy));
  const result = await f.prepare({ recipe: legacy });
  assert.deepEqual(result.usedFilamentIndices, [1]); assert.deepEqual(legacy, before);
  const unchangedLegacy = await f.prepare({ recipe: { ...fresh, mode: undefined }, outputPath: path.join(f.directory, 'legacy-mode.gcode.3mf') });
  assert.deepEqual(unchangedLegacy.usedFilamentIndices, [1], 'matching verified usage remains compatible without a mode');
  for (const [expected, actual, compatible] of [[null, true, true], [null, false, true], [true, null, false],
    [false, null, false], [true, false, false], [false, true, false]]) {
    assert.equal(isFdmFilamentUsageCompatible(expected, actual), compatible);
  }
  const unapproved = { ...await routedRecipe(f, 'single_colour'), routingSource: 'reported', dispatchMode: 'lan_start' };
  delete unapproved.singleColourPlateConfirmed;
  const legacySingle = { ...unapproved, filamentDefinitions: unapproved.filamentDefinitions.map(entry => ({ ...entry, used: null })) };
  await assert.rejects(f.prepare({ recipe: legacySingle, outputPath: path.join(f.directory, 'unapproved.gcode.3mf') }), { code: 'FDM_MAPPING_REQUIRED' });
  assert.equal((await f.prepare({ recipe: unapproved, outputPath: path.join(f.directory, 'fresh.gcode.3mf') })).usedFilamentIndices.length, 1);
  await assert.rejects(f.prepare({ recipe: { ...fresh, filamentDefinitions: fresh.filamentDefinitions.map(entry => ({ ...entry, used: !entry.used })) },
    outputPath: path.join(f.directory, 'changed.gcode.3mf') }), { code: 'FDM_SOURCE_CHANGED' });
});

test('native slicing cannot introduce another used filament or lose reviewed usage proof, including legacy recipes without a mode', async t => {
  for (const mode of ['multi_colour', undefined]) {
    for (const evidence of ['different-feed', 'unknown']) {
      const f = fixture(t);
      f.writeInput({ 'Metadata/model_settings.config': explicitUsageSettings(), 'Metadata/project_settings.config': explicitUsageProject() });
      const recipe = { ...await routedRecipe(f), mode };
      const run = async (command, args, options) => {
        await f.run(command, args, options); const output = args[args.indexOf('--export-3mf') + 1];
        python(PATCH_ZIP, { input: output, output: `${output}.changed`, changes: {
          'Metadata/slice_info.config': evidence === 'unknown' ? null : sliceInfo().replace('filament id="1"', 'filament id="2"'),
        } }); fs.renameSync(`${output}.changed`, output); return { code: 0 };
      };
      await assert.rejects(f.prepare({ recipe, run }), { code: 'FDM_MAPPING_CHANGED' });
      assert.equal(fs.existsSync(f.outputPath), false, 'unverified feed use must never become a prepared print file');
    }
  }
});

test('operator feed routing keeps native file palette and painted assignments rather than rewriting them to loaded spool colours', async t => {
  const f = fixture(t), project = JSON.parse(projectSettings({ materials: ['PLA', 'PLA'] }));
  project.filament_colour = ['#000000', '#FF0000'];
  const settings = modelConfig().replace('<config>', '<config><object id="1"><metadata key="extruder" value="2"/></object>');
  f.writeInput({ 'Metadata/project_settings.config': JSON.stringify(project), 'Metadata/model_settings.config': settings });
  const inspected = await routedRecipe(f), recipe = { ...inspected, routingSource: 'operator', dispatchMode: 'lan_start',
    filamentRouting: inspected.filamentRouting.map(route => ({ ...route, colourHex: '#00FF00' })) };
  const result = await f.prepare({ recipe, run: async (command, args, options) => {
    await f.run(command, args, options);
    const output = args[args.indexOf('--export-3mf') + 1];
    const colours = args[args.indexOf('--load-filaments') + 1].split(';').map(file => JSON.parse(fs.readFileSync(file)).filament_colour[0]);
    assert.deepEqual(colours, ['#000000', '#FF0000']);
    python(PATCH_ZIP, { input: output, output: `${output}.patched`, changes: {
      'Metadata/project_settings.config': JSON.stringify({ ...project, filament_colour: colours }),
      'Metadata/slice_info.config': sliceInfo({ materials: ['PLA', 'PLA'], extruders: [1, 1] }),
    } }); fs.renameSync(`${output}.patched`, output); return { code: 0 };
  } });
  assert.deepEqual(result.filamentColours, ['#000000', '#FF0000']);
});

test('touchscreen H2D handoff preserves proven file extruders without requiring AMS slot mappings', async t => {
  const f = fixture(t);
  f.writeInput({ 'Metadata/project_settings.config': projectSettings({ modelName: 'Bambu Lab H2D', nozzles: ['0.4', '0.4'] }) }, [
    { name: 'Metadata/plate_1.gcode', text: 'G28\nG1 X12 Y22 Z0.2\n' },
    { name: 'Metadata/slice_info.config', text: sliceInfo({ modelName: 'H2D', nozzles: '0.4,0.4', extruders: [2] }) },
  ]);
  const inspection = await inspectFdmArchive(f.inputPath);
  const recipe = { ...f.recipe, dispatchMode: 'printer_screen', model: 'H2D', nozzleDiameters: [.4, .4],
    sourceSha256: crypto.createHash('sha256').update(fs.readFileSync(f.inputPath)).digest('hex'),
    filamentDefinitions: getFdmFilamentDefinitions(inspection) };
  const printer = { model: 'H2D', nozzleDiameters: [.4, .4] };
  const result = await f.prepare({ recipe, printer, slicerConfig: {}, run: () => assert.fail('Do not reslice a prepared H2D plate') });
  assert.equal(result.filamentDefinitions[0].extruder, 1);
  await assert.rejects(f.prepare({ recipe: { ...recipe, extruderMapping: [0] }, printer }), error => error.code === 'FDM_MAPPING_REQUIRED');
});

test('native multicolour profiles preserve each reviewed filament and reject changed saved part assignments', async t => {
  const f = fixture(t), project = JSON.parse(projectSettings({ materials: ['PLA', 'PLA'] }));
  project.filament_colour = ['#000000', '#FF0000'];
  const settings = modelConfig().replace('<config>', '<config><object id="1"><metadata key="extruder" value="2"/></object>');
  f.writeInput({ 'Metadata/project_settings.config': JSON.stringify(project), 'Metadata/model_settings.config': settings });
  const recipe = await routedRecipe(f);
  const native = async (command, args, options, changeAssignment = false) => {
    await f.run(command, args, options);
    const output = args[args.indexOf('--export-3mf') + 1];
    const colours = args[args.indexOf('--load-filaments') + 1].split(';').map(file => JSON.parse(fs.readFileSync(file)).filament_colour[0]);
    python(PATCH_ZIP, { input: output, output: `${output}.patched`, changes: {
      'Metadata/project_settings.config': JSON.stringify({ ...project, filament_colour: colours }),
      'Metadata/slice_info.config': sliceInfo({ materials: ['PLA', 'PLA'], extruders: [1, 1] }),
      ...(changeAssignment ? { 'Metadata/model_settings.config': settings.replace('value="2"', 'value="1"') } : {}),
    } }); fs.renameSync(`${output}.patched`, output); return { code: 0 };
  };
  const first = await f.prepare({ recipe, run: native });
  const firstBytes = fs.readFileSync(first.filePath);
  assert.deepEqual(f.calls[0].profiles['filament-1.json'].filament_colour, ['#000000']);
  assert.deepEqual(f.calls[0].profiles['filament-2.json'].filament_colour, ['#FF0000']);
  assert.deepEqual(first.filamentColours, ['#000000', '#FF0000']);
  assert.deepEqual(await f.prepare({ recipe, run: native }), first); assert.equal(f.calls.length, 1);
  const oneTrustedProfile = { ...recipe, profiles: { ...recipe.profiles, filaments: ['explicit-filament'] } };
  assert.deepEqual(await f.prepare({ recipe: oneTrustedProfile, run: native }), first,
    'one trusted PLA profile expands to every inspected ID while preserving individual route colours');
  await assert.rejects(f.prepare({ recipe: { ...recipe, filamentOverrides: { filament_colour: '#000000' } }, run: native }), error => error.code === 'FDM_PROFILE_INVALID');
  await assert.rejects(f.prepare({ recipe, slicerConfig: { ...f.slicerConfig, cliVersion: 'uncached-mapping-test' },
    run: (command, args, options) => native(command, args, options, true) }), error => error.code === 'FDM_MAPPING_CHANGED');
  assert.deepEqual(fs.readFileSync(f.outputPath), firstBytes);
});

test('already sliced metadata-only archives require no mesh or installed slicer', async t => {
  const f = fixture(t), input = path.join(f.directory, 'metadata-only.gcode.3mf');
  python(ZIP, { file: input, entries: [{ name: 'Metadata/slice_info.config', text: sliceInfo() },
    { name: 'Metadata/plate_1.gcode', text: '; printer_model = Bambu Lab H2S\n; nozzle_diameter = 0.4\n; filament_type = PLA\nG28\n' }] });
  const result = await f.prepare({ inputPath: input, slicerConfig: {}, run: () => assert.fail('Must not invoke slicer') });
  assert.equal(result.platePath, 'Metadata/plate_1.gcode'); assert.equal(f.calls.length, 0);
});

test('H2D dispatch aliases must match the actual sliced extruder map and participate in cache identity', async t => {
  const f = fixture(t);
  f.writeInput({ 'Metadata/project_settings.config': projectSettings({ modelName: 'Bambu Lab H2D', nozzles: ['0.4', '0.4'] }) },
    [{ name: 'Metadata/plate_1.gcode', text: 'G28\n' },
      { name: 'Metadata/slice_info.config', text: sliceInfo({ modelName: 'H2D', nozzles: '0.4,0.4', extruders: [2] }) }]);
  const recipe = { compatibleModels: ['H2D'], nozzleMm: .4, material: 'PLA', plateIndex: 1, quantityPerPlate: 1,
    extruderMapping: [1], filamentSlots: [{ amsId: 0, slotId: 0 }] };
  const printer = { model: 'H2D', nozzleMm: .4, material: 'PLA' };
  const first = await f.prepare({ recipe, printer });
  const second = await f.prepare({ recipe: { ...recipe, filamentSlots: [{ amsId: 0, slotId: 1 }] }, printer });
  assert.notEqual(second.profileFingerprint, first.profileFingerprint);
  for (const bad of [{ extruderMapping: [0] }, { extruderMapping: [2] }, { filamentSlots: [] }]) {
    await assert.rejects(f.prepare({ recipe: { ...recipe, ...bad }, printer }), error => error.code === 'FDM_MAPPING_REQUIRED');
  }
});

test('the pose audit selects only the requested plate, including the right instance of a repeated object', async t => {
  const f = fixture(t);
  const transforms = ['1 0 0 0 1 0 0 0 1 12 22 0', '1 0 0 0 1 0 0 0 1 42 22 0'];
  const plates = modelConfig().replace('</config>', modelConfig({ plateIndex: 2 }).replace('<config>', '').replace('value="0"', 'value="1"'));
  f.writeInput({ '3D/3dmodel.model': model({ transforms }), 'Metadata/model_settings.config': plates });
  const before = await inspectFdmArchive(f.inputPath, { plateIndex: 1 });
  const other = await inspectFdmArchive(f.inputPath, { plateIndex: 2 });
  assert.equal(before.instanceCount, 1); assert.equal(other.instanceCount, 1); assert.notEqual(before.poseFingerprint, other.poseFingerprint);
  await f.prepare({ run: async (command, args, options) => {
    await f.run(command, args, options); const output = args[args.indexOf('--export-3mf') + 1];
    python(PATCH_ZIP, { input: output, output: `${output}.changed`, changes: {
      '3D/3dmodel.model': model({ transforms: [transforms[0], '0 1 0 -1 0 0 0 0 1 42 22 0'] }),
    } }); fs.renameSync(`${output}.changed`, output); return { code: 0 };
  } });
  assert.equal(f.calls.length, 1);
});

test('nested component transforms are included in the pose audit and expanded-geometry budget', async t => {
  const f = fixture(t);
  const assembly = model().replace('</resources>', '<object id="2" type="model"><components><component objectid="1" transform="1 0 0 0 1 0 0 0 1 1 0 0"/></components></object></resources>')
    .replace('<item objectid="1"', '<item objectid="2"');
  f.writeInput({ '3D/3dmodel.model': assembly, 'Metadata/model_settings.config': modelConfig({ objectId: 2 }) });
  const inspected = await inspectFdmArchive(f.inputPath);
  assert.deepEqual(inspected.instanceBounds, [[[13, 22, 0], [15, 24, 2]]]);
  await assert.rejects(inspectFdmArchive(f.inputPath, { limits: { maxExpandedVertices: 3 } }), error => error.code === 'FDM_ARCHIVE_INVALID');
  await assert.rejects(f.prepare({ run: async (command, args, options) => {
    await f.run(command, args, options); const output = args[args.indexOf('--export-3mf') + 1];
    python(PATCH_ZIP, { input: output, output: `${output}.changed`, changes: {
      '3D/3dmodel.model': assembly.replace('1 0 0 0 1 0 0 0 1 1 0 0', '1 0 0 0 1 0 0 0 1 2 0 0'),
    } }); fs.renameSync(`${output}.changed`, output); return { code: 0 };
  } }), error => error.code === 'FDM_PREPARED_POSE_CHANGED');
});

test('configured 25% extra spacing is validated conservatively without moving or rotating prepared objects', async t => {
  const f = fixture(t);
  const writeTwo = gap => f.writeInput({ '3D/3dmodel.model': model({ transforms: [
    '1 0 0 0 1 0 0 0 1 12 22 0', `1 0 0 0 1 0 0 0 1 ${14 + gap} 22 0`,
  ] }), 'Metadata/model_settings.config': modelConfig({ copies: 2 }) });
  writeTwo(1.24);
  await assert.rejects(f.prepare(), error => error.code === 'FDM_PART_SPACING_REQUIRED' && /1.25 mm/.test(error.message));
  assert.equal(f.calls.length, 0);
  writeTwo(1.25); const result = await f.prepare();
  assert.equal(result.quantityPerPlate, 1); assert.equal(f.calls.length, 1);
  await assert.rejects(f.prepare({ slicerConfig: { ...f.slicerConfig, normalPartSpacingMm: 2 } }), error => error.code === 'FDM_PART_SPACING_REQUIRED');
});

test('a slicer crash is a preparation failure and leaves prior output intact', async t => {
  const f = fixture(t); await f.prepare(); const previous = fs.readFileSync(f.outputPath);
  await assert.rejects(f.prepare({ slicerConfig: { ...f.slicerConfig, cliVersion: 'uncached' },
    run: async () => ({ code: null, signal: 'SIGSEGV' }) }), error => error.code === 'FDM_SLICER_FAILED');
  assert.deepEqual(fs.readFileSync(f.outputPath), previous);
});

test('unsliced files never launch an unverified CLI without isolated data-directory support', async t => {
  const f = fixture(t);
  for (const capability of [undefined, false, 'true']) {
    await assert.rejects(f.prepare({ slicerConfig: { ...f.slicerConfig, cliSupportsDataDir: capability } }), error => error.code === 'FDM_SLICER_ISOLATION_REQUIRED');
  }
  assert.equal(f.calls.length, 0);
});

test('prepared and cached results retain all declared filament IDs while reporting only verified used IDs', async t => {
  const f = fixture(t), project = JSON.parse(projectSettings({ materials: ['PLA', 'PLA', 'PLA', 'PLA'] }));
  project.filament_colour = ['#000000', '#000000', '#000000', '#000000'];
  f.writeInput({ 'Metadata/project_settings.config': JSON.stringify(project) });
  const run = async (command, args, options) => {
    await f.run(command, args, options); const output = args[args.indexOf('--export-3mf') + 1];
    python(PATCH_ZIP, { input: output, output: `${output}.changed`, changes: {
      'Metadata/slice_info.config': sliceInfo().replace('filament id="1"', 'filament id="3"'),
    } }); fs.renameSync(`${output}.changed`, output); return { code: 0 };
  };
  const first = await f.prepare({ run });
  assert.equal(first.filamentCount, 4); assert.deepEqual(first.usedFilamentIndices, [3]); assert.equal(first.allFilamentsBlackPla, true);
  assert.deepEqual(first.filamentColours, ['#000000', '#000000', '#000000', '#000000']);
  assert.equal(first.allFilamentsSingleColourPla, true);
  assert.deepEqual(await f.prepare({ run }), first);
  const copied = await f.prepare({ inputPath: f.outputPath, outputPath: path.join(f.directory, 'copied.gcode.3mf'), slicerConfig: {} });
  assert.equal(copied.filamentCount, 4); assert.deepEqual(copied.usedFilamentIndices, [3]); assert.equal(copied.allFilamentsBlackPla, true);
});

test('mixed and unknown prepared colours never prove a single-feed mapping', async t => {
  const f = fixture(t), project = JSON.parse(projectSettings({ materials: ['PLA', 'PLA'] }));
  for (const colours of [['#8040C0', '#FF0000'], ['#8040C0', 'unknown'], ['#8040C0']]) {
    project.filament_colour = colours;
    f.writeInput({ 'Metadata/project_settings.config': JSON.stringify(project) }, [
      { name: 'Metadata/slice_info.config', text: sliceInfo({ materials: ['PLA', 'PLA'] }) },
      { name: 'Metadata/plate_1.gcode', text: '; printer_model = Bambu Lab H2S\n; nozzle_diameter = 0.4\n; filament_type = PLA;PLA\nG28\n' },
    ]);
    const result = await f.prepare({ slicerConfig: {}, run: () => assert.fail('Must not reslice prepared metadata') });
    assert.equal(result.allFilamentsSingleColourPla, false); assert.equal(result.allFilamentsBlackPla, false);
  }
});
