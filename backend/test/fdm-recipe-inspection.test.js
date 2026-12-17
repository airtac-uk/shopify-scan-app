const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { execFileSync } = require('node:child_process');
const { Readable } = require('node:stream');
const test = require('node:test');
const { inspectFdmRecipeFile } = require('../fdmRecipeInspection');

const MODEL = `<model xmlns="http://schemas.microsoft.com/3dmanufacturing/core/2015/02" unit="millimeter">
 <resources><object id="1" type="model"><mesh><vertices>
 <vertex x="0" y="0" z="0"/><vertex x="2" y="0" z="0"/><vertex x="0" y="2" z="0"/><vertex x="0" y="0" z="2"/>
 </vertices><triangles><triangle v1="0" v2="2" v3="1"/><triangle v1="0" v2="1" v3="3"/>
 <triangle v1="1" v2="2" v3="3"/><triangle v1="2" v2="0" v3="3"/></triangles></mesh></object></resources>
 <build><item objectid="1" transform="1 0 0 0 1 0 0 0 1 12 22 0"/></build></model>`;
function fixture(t, { sliced = false, singleFilament = false } = {}) {
  const directory = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'fdm-inspection-test-'));
  fs.chmodSync(directory, 0o700); t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const file = path.join(directory, 'fixture.3mf');
  const entries = {
    '3D/3dmodel.model': MODEL,
    'Metadata/model_settings.config': '<config><plate><metadata key="plater_id" value="1"/><model_instance><metadata key="object_id" value="1"/><metadata key="instance_id" value="0"/></model_instance></plate></config>',
    'Metadata/project_settings.config': JSON.stringify({ printer_model: 'Bambu Lab X1 Carbon', nozzle_diameter: ['0.4'],
      filament_type: singleFilament ? ['PLA'] : ['PLA', 'PLA'], filament_colour: singleFilament ? ['#161616'] : ['#161616', '#FF0000'] }),
  };
  if (sliced) {
    entries['Metadata/plate_1.gcode'] = '; printer_model = Bambu Lab X1 Carbon\n; nozzle_diameter = 0.4\n; filament_type = PLA;PLA\nG28\n';
    entries['Metadata/slice_info.config'] = '<config><plate><metadata key="index" value="1"/><metadata key="filament_maps" value="1,2"/><filament id="1" type="PLA"/></plate></config>';
  }
  execFileSync('python3', ['-I', '-c', 'import sys,json,zipfile\nc=json.load(sys.stdin)\nwith zipfile.ZipFile(c["file"],"w") as z:\n for n,v in c["entries"].items():z.writestr(n,v)'],
    { input: JSON.stringify({ file, entries }), shell: false });
  const bytes = fs.readFileSync(file), recipe = { sourceFileName: 'fixture.3mf', plateIndex: 1 };
  const clean = () => assert.deepEqual(fs.readdirSync(directory), ['fixture.3mf']);
  return { directory, bytes, recipe, clean,
    inspect: extra => inspectFdmRecipeFile({ recipe, fileId: 'synthetic-drive-id', tempRoot: directory,
      openFile: async ({ fileId, signal }) => {
        assert.equal(fileId, 'synthetic-drive-id'); assert.equal(signal.aborted, false);
        const temporary = fs.readdirSync(directory).find(name => name.startsWith('fdm-filament-inspection-'));
        assert.ok(temporary); assert.equal(fs.statSync(path.join(directory, temporary)).mode & 0o777, 0o700);
        return { size: bytes.length, body: Readable.from([bytes]) };
      }, ...extra }) };
}

test('actual oriented 3MF inspection returns exact SHA and all declared filament colours without running a slicer', async t => {
  const f = fixture(t), result = await f.inspect();
  assert.equal(result.sourceSha256, crypto.createHash('sha256').update(f.bytes).digest('hex'));
  assert.equal(result.hasGcode, false);
  assert.equal(result.filamentUsageVersion, 2);
  assert.equal(result.filamentCount, 2);
  assert.deepEqual(result.filamentDefinitions, [
    { filamentIndex: 1, material: 'PLA', colourHex: '#000000', used: null },
    { filamentIndex: 2, material: 'PLA', colourHex: '#FF0000', used: null },
  ]);
  f.clean();
});

test('sliced 3MF inspection retains used IDs and file extruder evidence, and respects the selected plate', async t => {
  const f = fixture(t, { sliced: true }), result = await f.inspect();
  assert.equal(result.hasGcode, true, 'archive contents identify G-code even without a .gcode.3mf filename');
  assert.deepEqual(result.filamentDefinitions, [
    { filamentIndex: 1, material: 'PLA', colourHex: '#000000', used: true, extruder: 0 },
    { filamentIndex: 2, material: 'PLA', colourHex: '#FF0000', used: false, extruder: 1 },
  ]);
  await assert.rejects(f.inspect({ recipe: { ...f.recipe, plateIndex: 2 } })); f.clean();
});

test('arranged-copy source requirements are checked during inspection before operator dispatch', async t => {
  const single = fixture(t, { singleFilament: true });
  const result = await single.inspect({ recipe: { ...single.recipe, layoutMode: 'repeat_oriented' } });
  assert.equal(result.filamentCount, 1); single.clean();
  const sliced = fixture(t, { sliced: true });
  await assert.rejects(sliced.inspect({ recipe: { ...sliced.recipe, layoutMode: 'repeat_oriented' } }),
    { code: 'FDM_LAYOUT_SOURCE_INVALID', status: 422 });
  sliced.clean();
  const colours = fixture(t);
  await assert.rejects(colours.inspect({ recipe: { ...colours.recipe, layoutMode: 'repeat_oriented' } }),
    { code: 'FDM_LAYOUT_FILAMENT_UNSUPPORTED', status: 422 });
  colours.clean();
});

function lookupRecipe(f, values = {}) {
  return { ...f.recipe, sku: 'SIDEWINDER-GLK', compatibleModels: ['X1C'], quantityPerPlate: 1,
    nozzleMm: .4, material: 'PLA', layoutMode: 'repeat_oriented', ...values };
}
function preparedCandidate(id = 'ready-sliced-fixture') {
  return { id, name: 'SIDEWINDER-GLKx1.gcode.3mf', quantityPerPlate: 1,
    sourceFileUrl: `https://drive.google.com/file/d/${id}/view` };
}

test('Drive discovery prefers matching sliced bytes before opening the oriented fallback', async t => {
  const f = fixture(t, { singleFilament: true }), ready = fixture(t, { sliced: true }), opened = [];
  const result = await f.inspect({ recipe: lookupRecipe(f), findPreparedFiles: async request => {
    assert.equal(request.sku, 'SIDEWINDER-GLK'); assert.equal(request.model, 'X1C');
    assert.equal(request.quantityPerPlate, 1); assert.equal(request.signal.aborted, false);
    return [preparedCandidate()];
  }, openFile: async ({ fileId }) => { opened.push(fileId); return { size: ready.bytes.length, body: Readable.from([ready.bytes]) }; } });
  assert.deepEqual(opened, ['ready-sliced-fixture']);
  assert.equal(result.hasGcode, true);
  assert.equal(result.sourceSha256, crypto.createHash('sha256').update(ready.bytes).digest('hex'));
  assert.deepEqual(result.preparedFile, { sourceFileUrl: preparedCandidate().sourceFileUrl,
    sourceFileName: preparedCandidate().name, quantityPerPlate: 1, plateIndex: 1 });
  f.clean(); ready.clean();
});

test('an empty complete Drive search retains the oriented source for slicing', async t => {
  const f = fixture(t, { singleFilament: true });
  const result = await f.inspect({ recipe: lookupRecipe(f), findPreparedFiles: async () => [] });
  assert.equal(result.hasGcode, false); assert.equal(result.preparedFile, undefined);
  assert.equal(result.sourceSha256, crypto.createHash('sha256').update(f.bytes).digest('hex')); f.clean();
});

test('wrong printer contents and unsliced candidate contents cannot replace the oriented source', async t => {
  for (const wrongPrinter of [true, false]) {
    const f = fixture(t, { singleFilament: true }), candidate = fixture(t, { sliced: wrongPrinter }), opened = [];
    const result = await f.inspect({ recipe: lookupRecipe(f, wrongPrinter ? { compatibleModels: ['H2S'] } : {}),
      findPreparedFiles: async () => [preparedCandidate()], openFile: async ({ fileId }) => {
        opened.push(fileId); const bytes = fileId === 'ready-sliced-fixture' ? candidate.bytes : f.bytes;
        return { size: bytes.length, body: Readable.from([bytes]) };
      } });
    assert.deepEqual(opened, ['ready-sliced-fixture', 'synthetic-drive-id']);
    assert.equal(result.hasGcode, false); assert.equal(result.preparedFile, undefined); f.clean(); candidate.clean();
  }
});

test('failed or ambiguous Drive discovery cannot silently fall back to slicing', async t => {
  const f = fixture(t, { singleFilament: true }), ready = fixture(t, { sliced: true }); let opened = 0;
  await assert.rejects(f.inspect({ recipe: lookupRecipe(f), findPreparedFiles: async () => { throw Object.assign(new Error('Drive offline'), { code: 'FDM_DRIVE_SEARCH_UNAVAILABLE' }); },
    openFile: async () => { opened++; throw Error('Must not open'); } }), { code: 'FDM_DRIVE_SEARCH_UNAVAILABLE' });
  assert.equal(opened, 0);
  await assert.rejects(f.inspect({ recipe: lookupRecipe(f), findPreparedFiles: async () => [preparedCandidate(), preparedCandidate('other-sliced-fixture')],
    openFile: async () => ({ size: ready.bytes.length, body: Readable.from([ready.bytes]) }) }), { code: 'FDM_PREPARED_FILE_AMBIGUOUS' });
  f.clean(); ready.clean();
});

test('an explicitly configured sliced file bypasses discovery and stays bound to its bytes', async t => {
  const f = fixture(t, { sliced: true });
  const result = await f.inspect({ recipe: lookupRecipe(f, { sourceFileName: 'chosen.gcode.3mf', layoutMode: 'saved_plate' }),
    findPreparedFiles: async () => { throw Error('An explicitly selected sliced plate wins'); } });
  assert.equal(result.hasGcode, true); assert.equal(result.preparedFile, undefined); f.clean();
});

test('a stalled prepared-file search is bounded and never opens the fallback', async t => {
  const f = fixture(t, { singleFilament: true }); let opened = false;
  await assert.rejects(f.inspect({ recipe: lookupRecipe(f), timeoutMs: 10,
    findPreparedFiles: () => new Promise(() => {}), openFile: async () => { opened = true; throw Error('Must not open'); } }),
  { code: 'FDM_DRIVE_SEARCH_TIMEOUT' });
  assert.equal(opened, false); f.clean();
});

test('empty, truncated or unknown declared download sizes cannot produce a trusted inspection', async t => {
  const f = fixture(t);
  for (const size of [0, undefined, f.bytes.length + 1]) {
    const body = Readable.from([f.bytes]);
    await assert.rejects(f.inspect({ openFile: async () => ({ size, body }) }), { status: 422 });
    assert.equal(body.destroyed, true); f.clean();
  }
});

test('declared oversized files fail before reading and actual stream overruns are independently bounded', async t => {
  const f = fixture(t); let read = false;
  const body = new Readable({ read() { read = true; this.push(null); } });
  await assert.rejects(f.inspect({ openFile: async () => ({ size: 100 * 1024 * 1024 + 1, body }) }), /100 MB/);
  assert.equal(read, false); assert.equal(body.destroyed, true); f.clean();
  await assert.rejects(f.inspect({ openFile: async () => ({ size: 1, body: Readable.from([Buffer.alloc(100 * 1024 * 1024 + 1)]) }) }), /100 MB/);
  f.clean();
});

test('invalid archive bytes and provider failures always remove temporary downloads', async t => {
  const f = fixture(t), body = Buffer.from('not a 3MF archive');
  await assert.rejects(f.inspect({ openFile: async () => ({ size: body.length, body: Readable.from([body]) }) })); f.clean();
  await assert.rejects(f.inspect({ openFile: async () => { throw new Error('Synthetic provider failure'); } }), /Synthetic provider failure/); f.clean();
});

test('a hanging download stream is aborted within its internal deadline and its temporary file is removed', async t => {
  const f = fixture(t), body = new Readable({ read() {} });
  await assert.rejects(f.inspect({ timeoutMs: 10, openFile: async () => ({ size: 20, body }) }), /timed out/);
  assert.equal(body.destroyed, true); f.clean();
});

test('the deadline also bounds opening the Drive file and destroys any stream which arrives after timeout', async t => {
  const f = fixture(t); let release;
  const waiting = new Promise(resolve => { release = resolve; });
  await assert.rejects(f.inspect({ timeoutMs: 10, openFile: () => waiting }), /timed out/); f.clean();
  const body = Readable.from([f.bytes]); release({ size: f.bytes.length, body });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(body.destroyed, true); f.clean();
});

test('unsupported files and invalid internal deadlines do not open Drive or create inspection folders', async t => {
  const f = fixture(t); let opened = false;
  const openFile = async () => { opened = true; throw new Error('Must not open'); };
  await assert.rejects(f.inspect({ recipe: { sourceFileName: 'part.stl' }, openFile }), /3MF/);
  for (const timeoutMs of [0, -1, 120001, Infinity, '10']) await assert.rejects(f.inspect({ timeoutMs, openFile }), /bounded/);
  assert.equal(opened, false); f.clean();
});
