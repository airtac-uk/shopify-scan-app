'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { execFileSync } = require('node:child_process');
const { layoutOrientedFdmPlate } = require('../fdmPlateLayout');
const { inspectFdmArchive } = require('../fdmSlicer');

const python = (code, data) => execFileSync('python3', ['-I', '-c', code], { input: JSON.stringify(data), encoding: 'utf8' });
const WRITE = String.raw`
import json,sys,zipfile
c=json.load(sys.stdin)
with zipfile.ZipFile(c['path'],'w') as z:
 for name,data in c['entries'].items(): z.writestr(name,data)
`;
const READ = String.raw`
import json,sys,zipfile,xml.etree.ElementTree as E
c=json.load(sys.stdin)
with zipfile.ZipFile(c['path']) as z:
 entries={n:z.read(n).decode() for n in z.namelist()}
 root=E.fromstring(entries['3D/3dmodel.model']);local=lambda e:e.tag.split('}')[-1]
 items=[v.attrib for v in root.iter() if local(v)=='item']
 config=E.fromstring(entries['Metadata/model_settings.config'])
 instances=[{v.attrib.get('key'):v.attrib.get('value') for v in m} for m in config.iter() if local(m)=='model_instance']
 assemble=[v.attrib for v in config.iter() if local(v)=='assemble_item']
 print(json.dumps({'entries':entries,'items':items,'instances':instances,'assemble':assemble}))
`;
const sha = file => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
const MACHINE = { printable_area: ['0x0', '150x0', '150x120', '0x120'], printable_height: '200', bed_exclude_area: ['0x0', '30x0', '30x20', '0x20'] };

async function fixture(t, options = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fdm-layout-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const inputPath = path.join(dir, 'oriented.3mf'), outputPath = path.join(dir, 'copies.3mf');
  const item = '<item objectid="3" p:UUID="e59eaaca-df77-4658-b05f-f9aa551e9e44" transform="1 0 0 0 0 1 0 -1 0 40 60 8" printable="1"/>';
  const instance = '<model_instance><metadata key="object_id" value="3"/><metadata key="instance_id" value="0"/><metadata key="identify_id" value="90"/></model_instance>';
  const entries = {
    '3D/3dmodel.model': `<?xml version="1.0"?><model xmlns="http://schemas.microsoft.com/3dmanufacturing/core/2015/02" xmlns:p="http://schemas.microsoft.com/3dmanufacturing/production/2015/06" unit="millimeter"><resources><object id="3" type="model"><components><component p:path="/3D/Objects/unit.model" objectid="1"/><component p:path="/3D/Objects/unit.model" objectid="1" transform="1 0 0 0 1 0 0 0 1 12 0 0"/></components></object></resources><build>${item.repeat(options.copies || 1)}</build></model>`,
    '3D/Objects/unit.model': '<model xmlns="http://schemas.microsoft.com/3dmanufacturing/core/2015/02" unit="millimeter"><resources><object id="1" type="model"><mesh><vertices><vertex x="0" y="0" z="0"/><vertex x="10" y="0" z="0"/><vertex x="0" y="8" z="0"/><vertex x="0" y="0" z="6"/></vertices><triangles><triangle v1="0" v2="2" v3="1" paint_color="12"/><triangle v1="0" v2="1" v3="3"/><triangle v1="1" v2="2" v3="3"/><triangle v1="2" v2="0" v3="3"/></triangles></mesh></object></resources></model>',
    'Metadata/model_settings.config': `<config><object id="3"><metadata key="extruder" value="2"/><part id="1"><metadata key="extruder" value="2"/></part></object><plate><metadata key="plater_id" value="1"/>${instance}</plate>${options.multiPlate ? '<plate><metadata key="plater_id" value="2"/></plate>' : ''}<assemble><assemble_item object_id="3" instance_id="0" transform="1 0 0 0 1 0 0 0 1 1 2 3" offset="0 0 0"/></assemble></config>`,
    'Metadata/project_settings.config': JSON.stringify({ printer_model: 'Bambu Lab X1 Carbon', nozzle_diameter: ['0.4'], filament_type: ['PLA', 'PLA'], filament_colour: ['#000000', '#FF0000'] }),
    'Metadata/plate_1.png': 'unchanged thumbnail bytes',
    ...(options.gcode ? { 'Metadata/plate_1.gcode': 'G28' } : {}),
    ...options.entries,
  };
  python(WRITE, { path: inputPath, entries });
  const inspection = options.inspection || await inspectFdmArchive(inputPath);
  const run = extra => layoutOrientedFdmPlate({ inputPath, outputPath, quantity: 25, inspection, machineProfile: MACHINE, spacingMm: 1.25, ...extra });
  return { inputPath, outputPath, inspection, run, entries };
}

test('lays out 25 complete multipart units without changing orientation, Z, paint or source bytes', async t => {
  const f = await fixture(t), original = sha(f.inputPath);
  const result = await f.run();
  const output = JSON.parse(python(READ, { path: f.outputPath }));
  const inspected = await inspectFdmArchive(f.outputPath);
  assert.equal(result.instanceCount, 25);
  assert.equal(inspected.instanceCount, 25);
  assert.equal(output.items.length, 25);
  assert.equal(sha(f.inputPath), original);
  assert.deepEqual(output.instances.map(v => v.instance_id), Array.from({ length: 25 }, (_, i) => String(i)));
  assert.equal(new Set(output.instances.map(v => v.identify_id)).size, 25);
  assert.equal(new Set(output.items.map(v => v['{http://schemas.microsoft.com/3dmanufacturing/production/2015/06}UUID'])).size, 25);
  for (const [name, data] of Object.entries(f.entries)) {
    if (!['3D/3dmodel.model', 'Metadata/model_settings.config'].includes(name)) assert.equal(output.entries[name], data);
  }
  assert.equal(output.entries['3D/3dmodel.model'].split('<resources>')[1].split('</resources>')[0], f.entries['3D/3dmodel.model'].split('<resources>')[1].split('</resources>')[0]);
  for (const [index, item] of output.items.entries()) {
    const transform = item.transform.split(' ').map(Number);
    assert.deepEqual(transform.slice(0, 9), [1, 0, 0, 0, 0, 1, 0, -1, 0]);
    assert.equal(transform[11], 8);
    assert.equal(item.objectid, '3');
    assert.equal(inspected.instanceBounds[index][0][2], f.inspection.instanceBounds[0][0][2]);
    const assemble = output.assemble[index].transform.split(' ').map(Number);
    assert.equal(assemble[9], 1 + result.positions[index].dx);
    assert.equal(assemble[10], 2 + result.positions[index].dy);
    assert.equal(assemble[11], 3);
  }
  for (let i = 0; i < inspected.instanceBounds.length; i++) {
    const [low, high] = inspected.instanceBounds[i];
    assert.ok(low[0] >= 1.25 && low[1] >= 1.25 && high[0] <= 148.75 && high[1] <= 118.75);
    assert.ok(!(low[0] < 31.25 && low[1] < 21.25));
    for (const [otherLow, otherHigh] of inspected.instanceBounds.slice(i + 1)) {
      const dx = Math.max(0, low[0] - otherHigh[0], otherLow[0] - high[0]);
      const dy = Math.max(0, low[1] - otherHigh[1], otherLow[1] - high[1]);
      assert.ok(Math.hypot(dx, dy) >= 1.25 - .0001);
    }
  }
});

test('rejects an exact requested quantity that cannot fit rather than reducing it', async t => {
  const f = await fixture(t);
  await assert.rejects(f.run({ machineProfile: { ...MACHINE, printable_area: ['0x0', '25x0', '25x25', '0x25'], bed_exclude_area: [] } }), { code: 'FDM_LAYOUT_DOES_NOT_FIT' });
  assert.equal(fs.existsSync(f.outputPath), false);
});

test('reserves excluded bed regions and rejects nonrectangular beds and excessive height', async t => {
  const f = await fixture(t);
  await assert.rejects(f.run({ machineProfile: { ...MACHINE, bed_exclude_area: MACHINE.printable_area } }), { code: 'FDM_LAYOUT_DOES_NOT_FIT' });
  await assert.rejects(f.run({ machineProfile: { ...MACHINE, printable_area: ['0x0', '150x0', '100x120', '0x120'] } }), { code: 'FDM_LAYOUT_BED_UNSUPPORTED' });
  await assert.rejects(f.run({ machineProfile: { ...MACHINE, printable_height: '10' } }), { code: 'FDM_LAYOUT_DOES_NOT_FIT' });
});

test('rejects sliced files, multiple source instances, nonfinite bounds and wrong source plate', async t => {
  const f = await fixture(t);
  await assert.rejects(f.run({ inspection: { ...f.inspection, hasGcode: true } }), { code: 'FDM_LAYOUT_SOURCE_UNSUPPORTED' });
  await assert.rejects(f.run({ inspection: { ...f.inspection, instanceCount: 2 } }), { code: 'FDM_LAYOUT_SOURCE_UNSUPPORTED' });
  await assert.rejects(f.run({ inspection: { ...f.inspection, platePath: 'Metadata/plate_2.gcode' } }), { code: 'FDM_LAYOUT_SOURCE_UNSUPPORTED' });
  await assert.rejects(f.run({ inspection: { ...f.inspection, instanceBounds: [[[NaN, 0, 0], [2, 2, 2]]] } }), { code: 'FDM_LAYOUT_INVALID' });
  await assert.rejects(f.run({ quantity: 1001 }), { code: 'FDM_LAYOUT_INVALID' });
});

test('independently rejects hidden extra instances and multiple plates in source ZIP', async t => {
  const f = await fixture(t, { copies: 2, inspection: { hasGcode: false, instanceCount: 1, platePath: 'Metadata/plate_1.gcode', instanceBounds: [[[0, 0, 0], [10, 10, 10]]] } });
  await assert.rejects(f.run(), { code: 'FDM_LAYOUT_SOURCE_UNSUPPORTED' });
  assert.equal(fs.existsSync(f.outputPath), false);
  const other = await fixture(t, { multiPlate: true });
  await assert.rejects(other.run(), { code: 'FDM_LAYOUT_SOURCE_UNSUPPORTED' });
});

test('independently rejects G-code, external relationships, entities and ambiguous instance metadata', async t => {
  for (const options of [
    { gcode: true },
    { entries: { '_rels/.rels': '<Relationships><Relationship TargetMode="External" Target="https://example.com/file"/></Relationships>' } },
    { entries: { 'Metadata/model_settings.config': '<!DOCTYPE config [<!ENTITY x "boom">]><config>&x;</config>' } },
    { entries: { 'Metadata/slice_info.config': '<config><plate><metadata key="index" value="2"/></plate></config>' } },
    { entries: { 'Metadata/model_settings.config': '<config><plate><metadata key="plater_id" value="1"/><model_instance><metadata key="object_id" value="99"/><metadata key="instance_id" value="0"/></model_instance></plate></config>' } },
  ]) {
    const f = await fixture(t, { ...options, inspection: { hasGcode: false, instanceCount: 1, platePath: 'Metadata/plate_1.gcode', instanceBounds: [[[0, 0, 0], [10, 10, 10]]] } });
    await assert.rejects(f.run(), { code: 'FDM_LAYOUT_SOURCE_UNSUPPORTED' });
    assert.equal(fs.existsSync(f.outputPath), false);
  }
});

test('never overwrites an existing output or the source', async t => {
  const f = await fixture(t), original = sha(f.inputPath);
  await assert.rejects(f.run({ outputPath: f.inputPath }), { code: 'FDM_LAYOUT_INVALID' });
  fs.writeFileSync(f.outputPath, 'keep this');
  await assert.rejects(f.run(), { code: 'FDM_LAYOUT_INVALID' });
  assert.equal(fs.readFileSync(f.outputPath, 'utf8'), 'keep this');
  assert.equal(sha(f.inputPath), original);
});
