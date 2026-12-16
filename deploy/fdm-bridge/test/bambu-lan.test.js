'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { BambuLanPrinter, buildStartCommand, normalizeStatus, selectedTrays, isBlackPlaTray, colourHex, expectedColour,
  printerFileName, uploadedJobKey, tlsOptions } = require('../bambuLan');

const rawCertificate = Buffer.from('public test certificate');
const config = extra => ({ model: 'H2S', host: '192.168.1.2', serial: 'TESTSERIAL123', accessCode: 'test-code',
  certificatePem: 'public-test-certificate', certificateSha256: crypto.createHash('sha256').update(rawCertificate).digest('hex'),
  filamentSlots: [{ amsId: 0, slotId: 0 }], developerModeConfirmed: true, ...extra });
const black = extra => ({ id: '0', tray_type: 'PLA', tray_color: '000000FF', ...extra });
const report = extra => ({ gcode_state: 'IDLE', nozzle_diameter: '.4',
  ams: { ams: [{ id: '0', tray: [black()] }] }, ...extra });
function connection(extra = {}) {
  const client = new EventEmitter(), calls = [];
  client.connected = true;
  client.subscribe = (topic, options, done) => { calls.push({ topic, options, subscribe: true }); done(); };
  client.publish = (topic, bytes, options, done) => { calls.push({ topic, message: JSON.parse(bytes), options }); done?.(); };
  client.end = () => { client.connected = false; client.emit('close'); };
  const driver = new BambuLanPrinter(config(extra), { mqtt: { connect: options => { calls.push({ connect: options }); return client; } } });
  const send = delta => client.emit('message', `device/${driver.config.serial}/report`, Buffer.from(JSON.stringify({ print: delta })));
  return { driver, client, calls, send };
}
function proveFeeds(driver, slots = driver.config.filamentSlots) {
  const now = Date.now();
  for (const slot of slots) driver.feedEvidenceAt.set(`${slot.amsId}:${slot.slotId}`, { materialAt: now, colourAt: now });
}
function multicolourRecipe() {
  return { mode: 'multi_colour', sourceSha256: 'a'.repeat(64), nozzleMm: .4,
    filamentDefinitions: [
      { filamentIndex: 1, material: 'PLA', colourHex: '#000000', used: true },
      { filamentIndex: 2, material: 'PLA', colourHex: '#FF0000', used: true },
    ], filamentSlots: [{ amsId: 0, slotId: 0 }, { amsId: 0, slotId: 1 }],
    filamentRouting: [
      { filamentIndex: 1, amsId: 0, slotId: 0, material: 'PLA', colourHex: '#000000' },
      { filamentIndex: 2, amsId: 0, slotId: 1, material: 'PLA', colourHex: '#FF0000' },
    ] };
}

test('TLS requires the pinned public certificate and exact printer identity without disabling verification', () => {
  assert.throws(() => tlsOptions(config({ certificatePem: '' })), /Pair and pin/);
  const options = tlsOptions(config());
  assert.equal(options.rejectUnauthorized, true); assert.equal(options.allowPartialTrustChain, true);
  assert.equal(options.servername, 'TESTSERIAL123'); assert.equal(options.minVersion, 'TLSv1.2');
  assert.equal(options.checkServerIdentity('192.168.1.2', { raw: rawCertificate, subject: { CN: 'TESTSERIAL123' } }), undefined);
  assert.ok(options.checkServerIdentity('', { raw: rawCertificate, subject: { CN: 'OTHERPRINTER' } }) instanceof Error);
  assert.ok(options.checkServerIdentity('', { raw: Buffer.from('changed'), subject: { CN: 'TESTSERIAL123' } }) instanceof Error);
});

test('multiple declared filament IDs need full mappings or an explicit single-black-feed policy', () => {
  const runId = '11111111-1111-4111-8111-111111111111';
  const input = { printer: config(), recipe: {}, runId, remoteName: `airtac-${runId}.gcode.3mf`,
    platePath: 'Metadata/plate_1.gcode', filamentCount: 4 };
  assert.throws(() => buildStartCommand(input), /Map every filament/);
  const print = buildStartCommand({ ...input, printer: config({ singleBlackFeedForAllFilaments: true }) }).print;
  assert.deepEqual(print.ams_mapping, [0, 0, 0, 0]);
  assert.equal(print.ams_mapping2.length, 4);
  assert.throws(() => buildStartCommand({ ...input, printer: config({ model: 'H2D', singleBlackFeedForAllFilaments: true }) }), /Map every filament/);
  const ownFile = `ftp:///airtac-${runId}.gcode.3mf`;
  assert.equal(normalizeStatus(report({ subtask_name: ownFile }), new Date().toISOString(), config()).jobKey, runId);
  assert.equal(normalizeStatus(report({ subtask_name: 'ordinary-usb-print' }), new Date().toISOString(), config()).jobKey, 'ordinary-usb-print');
});

test('readable uploaded filenames retain a full unique run UUID and match any printer filename field', () => {
  const runId = '11111111-1111-4111-8111-111111111111';
  const fileName = printerFileName({ runId, recipe: { sku: 'SIDEWINDER-GLK / prototype' } });
  assert.equal(fileName, `airtac-SIDEWINDER-GLK-prototype--${runId}.gcode.3mf`);
  assert.equal(uploadedJobKey(`/sdcard/${fileName}`), runId);
  assert.equal(uploadedJobKey(fileName.replace('.gcode.3mf', '')), runId);
  for (const field of ['gcode_file', 'task_name', 'subtask_name']) {
    const status = normalizeStatus(report({ subtask_name: 'Generic project title', task_name: 'Other title', [field]: fileName }), 'now', config());
    assert.equal(status.jobKey, runId);
  }
  assert.equal(uploadedJobKey('Generic project title'), null);
  assert.equal(uploadedJobKey(`other-${runId}.gcode.3mf`), null);
  assert.throws(() => printerFileName({ runId: 'short-id', recipe: { sku: 'PART' } }), { code: 'FDM_SOURCE_CHANGED' });
});

test('fresh generic or conflicting job identifiers cannot reuse an older cached uploaded UUID', async t => {
  let now = 100000; t.mock.method(Date, 'now', () => now);
  const f = connection(); await f.driver.connect();
  const runId = '11111111-1111-4111-8111-111111111111', fileName = `airtac-PART--${runId}.gcode.3mf`;
  f.send(report({ gcode_file: fileName, subtask_name: 'Project title' }));
  now++;
  const foreign = f.driver.freshStatus(100);
  f.send({ gcode_state: 'RUNNING', task_name: 'Unrelated USB file', subtask_name: 'Another project' });
  assert.notEqual((await foreign).jobKey, runId, 'new generic identity cannot inherit an older known filename');
  const matching = f.driver.freshStatus(100);
  f.send({ gcode_state: 'RUNNING', gcode_file: `/sdcard/${fileName}`, subtask_name: 'Generic title' });
  assert.equal((await matching).jobKey, runId);
  const conflicting = f.driver.freshStatus(100);
  f.send({ gcode_state: 'RUNNING', gcode_file: fileName,
    task_name: 'airtac-OTHER--22222222-2222-4222-8222-222222222222.gcode.3mf' });
  assert.equal((await conflicting).jobKey, null, 'two current run identities require operator checking');
  now += 30001;
  const stale = f.driver.freshStatus(100); f.send({ gcode_state: 'RUNNING' });
  assert.equal((await stale).jobKey, null);
});

test('real X1C status identifies a LAN-started run UUID instead of the generic extracted plate path', async () => {
  const runId = '7633bbb6-61d1-4370-9345-9d011b4f6dd6';
  const raw = report({ command: 'push_status', gcode_state: 'RUNNING', subtask_name: runId,
    gcode_file: '/data/Metadata/plate_1.gcode', task_id: '1638', subtask_id: '0', print_error: 0 });
  assert.equal(normalizeStatus(raw, new Date().toISOString(), config()).jobKey, runId);
  const f = connection(); await f.driver.connect();
  const status = f.driver.freshStatus(100); f.send(raw);
  assert.equal((await status).jobKey, runId);
  const different = f.driver.freshStatus(100);
  f.send({ gcode_state: 'RUNNING', subtask_name: 'Another USB print', task_name: 'Another job' });
  assert.notEqual((await different).jobKey, runId, 'a new generic job name still invalidates cached UUID evidence');
  const conflict = f.driver.freshStatus(100);
  f.send({ ...raw, task_name: '22222222-2222-4222-8222-222222222222' });
  assert.equal((await conflict).jobKey, null, 'conflicting exact UUIDs never establish an identity');
});

test('touchscreen file handoff checks model, nozzle, source and bed while leaving filament choice to the operator', () => {
  const f = connection(), command = { clearanceJobKey: 'prior-job', printer: { model: 'H2S' },
    recipe: { dispatchMode: 'printer_screen', nozzleMm: .4, sourceSha256: 'a'.repeat(64),
      filamentDefinitions: [{ filamentIndex: 1, material: 'PLA', colourHex: '#FF0000', used: true }],
      filamentSlots: [{ amsId: 0, slotId: 3 }] } };
  const status = { state: 'idle', jobKey: 'prior-job', observedAt: new Date().toISOString(), nozzleMm: .4, material: 'PETG' };
  assert.doesNotThrow(() => f.driver.assertUploadReady(status, command), 'no loaded feed colour or routing is required for file-only handoff');
  for (const changed of [{ state: 'printing' }, { jobKey: 'another-job' }, { nozzleMm: .6 }, { observedAt: 'invalid' }]) {
    assert.throws(() => f.driver.assertUploadReady({ ...status, ...changed }, command), { code: 'FDM_UPLOAD_BLOCKED' });
  }
  assert.throws(() => f.driver.assertUploadReady(status, { ...command, recipe: { ...command.recipe, sourceSha256: null } }), { code: 'FDM_SOURCE_CHANGED' });
});

test('only explicitly selected AMS or external spool slots establish known black PLA', () => {
  for (const colour of ['000000', '000000FF', '161616', '161616ff', '#161616FF']) assert.equal(isBlackPlaTray(black({ tray_color: colour })), true);
  for (const colour of ['0A2989FF', 'FFFFFF', '', undefined]) assert.equal(isBlackPlaTray(black({ tray_color: colour })), false);
  assert.equal(isBlackPlaTray(black({ tray_type: 'PETG' })), false);
  assert.equal(isBlackPlaTray(undefined), false);
  const value = report({ vir_slot: [{ id: '254', tray_type: 'PLA', tray_color: '161616FF' }, { id: '255' }] });
  assert.equal(selectedTrays(value, [{ amsId: 254, slotId: 0 }])[0].id, '254');
  assert.equal(normalizeStatus(value, 'now', config({ filamentSlots: [{ amsId: 254, slotId: 0 }] })).material, 'PLA');
  assert.equal(normalizeStatus(value, 'now', config({ filamentSlots: [{ amsId: 255, slotId: 0 }] })).material, undefined);
  assert.equal(normalizeStatus(value, 'now', config({ filamentSlots: [{ amsId: 0, slotId: 2 }] })).material, undefined);
});

test('selected feed telemetry reports the exact colour and never selects another feed by colour', () => {
  const value = report({ ams: { ams: [{ id: '0', tray: [black(), black({ id: '1', tray_color: 'FF0000FF' })] }] } });
  const red = normalizeStatus(value, 'now', config({ filamentSlots: [{ amsId: 0, slotId: 1 }] }));
  assert.equal(red.material, 'PLA'); assert.equal(red.colourHex, '#FF0000');
  assert.deepEqual(red.filamentFeeds, [
    { amsId: 0, slotId: 0, material: 'PLA', colourHex: '#000000', verified: false, observedAt: null },
    { amsId: 0, slotId: 1, material: 'PLA', colourHex: '#FF0000', verified: false, observedAt: null },
  ], 'pure conversion without proof timestamps never claims a feed is verified');
  const chosenBlack = normalizeStatus(value, 'now', config());
  assert.equal(chosenBlack.colourHex, '#000000'); assert.equal(chosenBlack.filamentFeeds.length, 2);
  const mixed = normalizeStatus(value, 'now', config({ filamentSlots: [{ amsId: 0, slotId: 0 }, { amsId: 0, slotId: 1 }] }));
  assert.equal(mixed.material, 'PLA'); assert.equal(mixed.colourHex, undefined);
  assert.equal(normalizeStatus(report({ ams: { ams: [{ id: '0', tray: [black({ tray_color: '00000000' })] }] } }), 'now', config()).colourHex, undefined);
  assert.equal(colourHex('#161616FF'), '#000000'); assert.equal(colourHex('#161617'), '#161617');
  assert.equal(expectedColour({}), '#000000');
  assert.throws(() => expectedColour({ colour: 'Purple' }), { code: 'FDM_COLOUR_REQUIRED' });
  assert.throws(() => expectedColour({ colour: 'Purple', colourHex: 'purple' }), { code: 'FDM_COLOUR_REQUIRED' });
});

test('explicit nonblack colour choices cannot reuse a black-only multi-ID mapping exception', () => {
  const input = { printer: config({ singleBlackFeedForAllFilaments: true }), recipe: { colour: 'Purple', colourHex: '#8040C0' },
    runId: 'run-colour', remoteName: 'airtac-run-colour.gcode.3mf', platePath: 'Metadata/plate_1.gcode', filamentCount: 3 };
  assert.throws(() => buildStartCommand(input), /Map every filament/);
  assert.deepEqual(buildStartCommand({ ...input, allFilamentsSingleColourPla: true }).print.ams_mapping, [0, 0, 0]);
  assert.throws(() => buildStartCommand({ ...input, printer: config({ model: 'H2D' }), allFilamentsSingleColourPla: true }), /Map every filament/);
});

test('true multicolour starts preserve every explicit file-to-feed mapping without single-feed exceptions', () => {
  const recipe = multicolourRecipe(), input = { printer: config({ singleBlackFeedForAllFilaments: true }), recipe,
    runId: 'multi-job', remoteName: 'airtac-multi-job.gcode.3mf', platePath: 'Metadata/plate_1.gcode', filamentCount: 2,
    sourceSha256: recipe.sourceSha256, allFilamentsBlackPla: true, allFilamentsSingleColourPla: true };
  assert.deepEqual(buildStartCommand(input).print.ams_mapping, [0, 1]);
  assert.deepEqual(buildStartCommand({ ...input, recipe: { ...recipe, filamentRouting: [...recipe.filamentRouting].reverse() } }).print.ams_mapping, [0, 1]);
  for (const changed of [
    { sourceSha256: 'b'.repeat(64) }, { filamentCount: 1 },
    { recipe: { ...recipe, filamentSlots: [{ amsId: 0, slotId: 0 }] } },
    { recipe: { ...recipe, filamentRouting: recipe.filamentRouting.slice(0, 1) } },
    { recipe: { ...recipe, filamentRouting: [recipe.filamentRouting[0], recipe.filamentRouting[0]] } },
  ]) assert.throws(() => buildStartCommand({ ...input, ...changed }), error => ['FDM_MAPPING_REQUIRED', 'FDM_SOURCE_CHANGED'].includes(error.code));
  assert.throws(() => buildStartCommand({ ...input, printer: config({ model: 'H2D' }) }), /every H2D extruder/);
  const h2d = buildStartCommand({ ...input, printer: config({ model: 'H2D' }), recipe: { ...recipe, extruderMapping: [0, 1] } });
  assert.deepEqual(h2d.print.nozzle_mapping, [0, 1]);
});

test('inspected whole-plate single-colour mode expands one chosen feed only after explicit confirmation', () => {
  const multi = multicolourRecipe(), recipe = { ...multi, mode: 'single_colour', singleColourPlateConfirmed: true,
    colour: 'Red', colourHex: '#FF0000', filamentSlots: [{ amsId: 0, slotId: 1 }] };
  const input = { printer: config(), recipe, sourceSha256: recipe.sourceSha256, filamentCount: 2,
    runId: 'single-job', remoteName: 'airtac-single-job.gcode.3mf', platePath: 'Metadata/plate_1.gcode' };
  assert.deepEqual(buildStartCommand(input).print.ams_mapping, [1, 1]);
  assert.throws(() => buildStartCommand({ ...input, recipe: { ...recipe, singleColourPlateConfirmed: false } }), { code: 'FDM_MAPPING_REQUIRED' });
});

test('reported single-used-filament routing needs no fabricated confirmation and permits the exact uploaded filename', () => {
  const recipe = { ...multicolourRecipe(), mode: 'single_colour', routingSource: 'reported', colourHex: '#000000',
    filamentDefinitions: multicolourRecipe().filamentDefinitions.map((entry, i) => ({ ...entry, used: i === 0 })),
    filamentSlots: [{ amsId: 0, slotId: 0 }] };
  const runId = '11111111-1111-4111-8111-111111111111';
  const remoteName = `airtac-PART--${runId}.gcode.3mf`;
  const input = { printer: config(), recipe, sourceSha256: recipe.sourceSha256, filamentCount: 2,
    runId, remoteName, platePath: 'Metadata/plate_1.gcode' };
  const payload = buildStartCommand(input).print;
  assert.deepEqual(payload.ams_mapping, [0, 0]); assert.equal(payload.url, `ftp:///${remoteName}`);
  assert.equal(recipe.singleColourPlateConfirmed, undefined);
  for (const used of [[true, true], [true, null]]) assert.throws(() => buildStartCommand({ ...input,
    recipe: { ...recipe, filamentDefinitions: recipe.filamentDefinitions.map((entry, i) => ({ ...entry, used: used[i] })) } }),
  { code: 'FDM_MAPPING_REQUIRED' });
  assert.throws(() => buildStartCommand({ ...input, remoteName: 'airtac-PART--22222222-2222-4222-8222-222222222222.gcode.3mf' }), /Invalid printer start metadata/);
});

test('H2D uses explicit physical nozzle telemetry rather than an unrelated scalar diameter', () => {
  const value = report({ nozzle_diameter: '.4', device: { nozzle: { info: [{ id: 0, diameter: .6 }, { id: 1, diameter: .4 }] } } });
  assert.equal(normalizeStatus(value, 'now', config({ model: 'H2D', extruderMapping: [0] })).nozzleMm, .6);
  assert.equal(normalizeStatus(value, 'now', config({ model: 'H2D', extruderMapping: [1] })).nozzleMm, .4);
  assert.equal(normalizeStatus(value, 'now', config({ model: 'H2D', extruderMapping: [0, 1] })).nozzleMm, undefined);
  assert.equal(normalizeStatus(value, 'now', config({ model: 'H2D' })).nozzleMm, undefined);
  assert.equal(normalizeStatus(report(), 'now', config()).nozzleMm, .4);
});

test('project-file commands keep boolean calibrations, explicit mappings and the correct physical plate', () => {
  const input = { printer: config(), recipe: { filamentSlots: [{ amsId: 0, slotId: 2 }], extruderMapping: [0] },
    runId: 'run-123', platePath: 'Metadata/plate_2.gcode', remoteName: 'airtac-run-123.gcode.3mf' };
  for (const model of ['X1C', 'H2S', 'H2D']) {
    const value = buildStartCommand({ ...input, printer: config({ model }) }).print;
    assert.equal(value.param, 'Metadata/plate_2.gcode'); assert.equal(value.subtask_name, 'run-123');
    assert.equal(value.url, 'ftp:///airtac-run-123.gcode.3mf');
    for (const flag of ['bed_leveling', 'flow_cali', 'vibration_cali', 'layer_inspect']) assert.equal(value[flag], true);
    assert.deepEqual(value.ams_mapping, [2]); assert.deepEqual(value.ams_mapping2, [{ ams_id: 0, slot_id: 2 }]);
    if (model === 'H2D') assert.deepEqual(value.nozzle_mapping, [0]);
    else assert.equal(Object.hasOwn(value, 'nozzle_mapping'), false);
  }
  const external = buildStartCommand({ ...input, recipe: { filamentSlots: [{ amsId: 255, slotId: 0 }] } }).print;
  assert.equal(external.use_ams, false); assert.deepEqual(external.ams_mapping, [-1]);
  for (const change of [{ runId: '../bad' }, { platePath: 'Metadata/plate_0.gcode' }, { remoteName: 'other.gcode.3mf' }]) {
    assert.throws(() => buildStartCommand({ ...input, ...change }), /Invalid printer start metadata/);
  }
  assert.throws(() => buildStartCommand({ ...input, printer: config({ model: 'H2D' }), recipe: { filamentSlots: [{ amsId: 0, slotId: 0 }] } }), /every H2D extruder/);
});

test('fresh status requires a new bed-state report even when cached status has the same millisecond timestamp', async t => {
  t.mock.method(Date, 'now', () => 100000);
  const f = connection(); await f.driver.connect(); f.send(report());
  const pending = f.driver.freshStatus(15);
  f.send({ ams: report().ams });
  await assert.rejects(pending, /Fresh printer status/);
  const next = f.driver.freshStatus(100);
  f.send(report({ subtask_name: 'prior-job', mc_percent: 50, mc_remaining_time: 2 }));
  const status = await next;
  assert.equal(status.state, 'idle'); assert.equal(status.jobKey, 'prior-job'); assert.equal(status.material, 'PLA');
  assert.equal(status.nozzleMm, .4); assert.equal(status.remainingSeconds, 120);
});

test('capability telemetry ages independently and connection loss discards cached material and nozzle', async t => {
  let now = 100000; t.mock.method(Date, 'now', () => now);
  const f = connection(); await f.driver.connect(); f.send(report()); now += 30001;
  const pending = f.driver.freshStatus(100); f.send({ gcode_state: 'IDLE' });
  const stale = await pending; assert.equal(stale.nozzleMm, undefined); assert.equal(stale.material, undefined);
  assert.equal(stale.colourHex, undefined);
  assert.deepEqual(stale.filamentFeeds, [{ amsId: 0, slotId: 0, material: null, colourHex: null, verified: false, observedAt: null }]);
  f.client.emit('close'); assert.deepEqual(f.driver.report, {});
  f.client.emit('connect'); now++;
  const reconnected = f.driver.freshStatus(100); f.send({ gcode_state: 'IDLE' });
  const empty = await reconnected; assert.equal(empty.nozzleMm, undefined); assert.equal(empty.material, undefined);
  const wrong = f.driver.freshStatus(10);
  f.client.emit('message', 'device/OTHERPRINTER/report', Buffer.from(JSON.stringify({ print: report() })));
  await assert.rejects(wrong, /Fresh printer status/);
});

test('unrelated AMS or temperature updates cannot refresh a cached selected feed colour', async t => {
  let now = 100000; t.mock.method(Date, 'now', () => now);
  const f = connection(); await f.driver.connect(); f.send(report()); now += 30001;
  const pending = f.driver.freshStatus(100);
  f.send(report({ ams: { ams: [{ id: '0', tray: [black({ id: '1', tray_color: 'FF0000FF' })] }] } }));
  const unrelated = await pending;
  assert.equal(unrelated.material, undefined); assert.equal(unrelated.colourHex, undefined);
  const temperature = f.driver.freshStatus(100);
  f.send(report({ ams: { ams: [{ id: '0', tray: [{ id: '0', tray_type: 'PLA', nozzle_temp_min: '190' }] }] } }));
  assert.equal((await temperature).colourHex, undefined, 'fresh material or temperature cannot prove the cached colour');
  const verified = f.driver.freshStatus(100);
  f.send(report({ ams: { ams: [{ id: '0', tray: [black({ tray_color: '161616FF' })] }] } }));
  const known = await verified;
  assert.equal(known.material, 'PLA'); assert.equal(known.colourHex, '#000000');
});

test('all observed AMS and external feeds are reported independently with explicit proof and unknown slots', async t => {
  let now = 100000; t.mock.method(Date, 'now', () => now);
  const f = connection(); await f.driver.connect();
  const inventory = report({ ams: { ams: [
    { id: '0', tray: [black(), black({ id: '1', tray_color: 'FF0000FF' }), { id: '2' }] },
    { id: '128', tray: [{ id: '0', tray_type: 'PETG', tray_color: 'FFFFFFff' }] },
  ] }, vir_slot: [{ id: '254', tray_type: 'PLA', tray_color: '057748FF' }] });
  const pending = f.driver.freshStatus(100); f.send(inventory);
  const status = await pending;
  assert.equal(status.material, 'PLA'); assert.equal(status.colourHex, '#000000');
  assert.deepEqual(status.filamentFeeds, [
    { amsId: 0, slotId: 0, material: 'PLA', colourHex: '#000000', verified: true, observedAt: new Date(now).toISOString() },
    { amsId: 0, slotId: 1, material: 'PLA', colourHex: '#FF0000', verified: true, observedAt: new Date(now).toISOString() },
    { amsId: 0, slotId: 2, material: null, colourHex: null, verified: false, observedAt: null },
    { amsId: 128, slotId: 0, material: 'PETG', colourHex: '#FFFFFF', verified: true, observedAt: new Date(now).toISOString() },
    { amsId: 254, slotId: 0, material: 'PLA', colourHex: '#057748', verified: true, observedAt: new Date(now).toISOString() },
  ]);
  now += 30001;
  const alternateOnly = f.driver.freshStatus(100);
  f.send({ gcode_state: 'IDLE', nozzle_diameter: '.4', ams: { ams: [{ id: '0', tray: [black({ id: '1', tray_color: 'FF0000FF' })] }] } });
  const mixedAge = await alternateOnly;
  assert.equal(mixedAge.material, undefined, 'the configured default is not silently replaced by another feed');
  assert.equal(mixedAge.filamentFeeds.find(feed => feed.amsId === 0 && feed.slotId === 0).verified, false);
  assert.equal(mixedAge.filamentFeeds.find(feed => feed.amsId === 0 && feed.slotId === 1).verified, true,
    'a fresh alternate stays visible even when the default feed is stale');
  assert.equal(mixedAge.filamentFeeds.length, 5, 'partial updates preserve other known IDs without refreshing their proof');
});

test('an explicit alternate PLA feed is verified by recipe without changing the configured default or guessed routing', async t => {
  t.mock.method(Date, 'now', () => 100000);
  const f = connection(); await f.driver.connect();
  const pending = f.driver.freshStatus(100);
  f.send(report({ ams: { ams: [{ id: '0', tray: [black(), black({ id: '1', tray_color: 'FF0000FF' })] }] } }));
  const status = await pending;
  assert.equal(status.material, 'PLA'); assert.equal(status.colourHex, '#000000');
  const slots = Array.from({ length: 4 }, () => ({ amsId: 0, slotId: 1 }));
  const recipe = { nozzleMm: .4, colour: 'Red', colourHex: '#FF0000', filamentSlots: slots };
  assert.doesNotThrow(() => f.driver.assertReady(status, { clearanceJobKey: null, recipe }));
  const payload = buildStartCommand({ printer: f.driver.config, recipe, filamentCount: 4, runId: 'explicit-alternate',
    remoteName: 'airtac-explicit-alternate.gcode.3mf', platePath: 'Metadata/plate_1.gcode' });
  assert.deepEqual(payload.print.ams_mapping, [1, 1, 1, 1]);
  assert.deepEqual(f.driver.config.filamentSlots, [{ amsId: 0, slotId: 0 }]);
  assert.equal(f.calls.some(call => call.message?.print?.command === 'project_file'), false);
});

test('final local validation checks the clearance job, selected black PLA and each H2D nozzle', () => {
  const f = connection({ model: 'H2D', extruderMapping: [1] });
  f.driver.report = report({ device: { nozzle: { info: [{ id: 1, diameter: .4 }] } } });
  proveFeeds(f.driver);
  const status = { state: 'idle', jobKey: 'cleared-job', observedAt: new Date().toISOString(), nozzleMm: .4, material: 'PLA' };
  const command = { clearanceJobKey: 'cleared-job', run: { clearanceJobKey: 'wrong-nested-value' },
    recipe: { nozzleMm: .4, filamentSlots: [{ amsId: 0, slotId: 0 }], extruderMapping: [1] } };
  assert.doesNotThrow(() => f.driver.assertReady(status, command));
  assert.throws(() => f.driver.assertReady({ ...status, jobKey: 'foreign' }, command), /Another print/);
  assert.throws(() => f.driver.assertReady({ ...status, state: 'printing' }, command), /bed status/);
  f.driver.report.device.nozzle.info[0].diameter = .6;
  assert.throws(() => f.driver.assertReady(status, command), /every selected H2D extruder/);
  f.driver.report.device.nozzle.info[0].diameter = .4;
  f.driver.report.ams.ams[0].tray[0].tray_color = '0A2989FF';
  assert.throws(() => f.driver.assertReady(status, command), /requested filament slots/);
});

test('local validation verifies the selected colour in every explicitly mapped feed and preserves black aliases', () => {
  const f = connection();
  const status = { state: 'idle', jobKey: null, observedAt: new Date().toISOString(), nozzleMm: .4, material: 'PLA' };
  const command = { clearanceJobKey: null, recipe: { nozzleMm: .4, colour: 'Red', colourHex: '#FF0000' } };
  f.driver.report = report({ ams: { ams: [{ id: '0', tray: [black(), black({ id: '1', tray_color: 'FF0000FF' })] }] } });
  proveFeeds(f.driver, [{ amsId: 0, slotId: 0 }, { amsId: 0, slotId: 1 }]);
  assert.throws(() => f.driver.assertReady(status, command), { code: 'FDM_COLOUR_MISMATCH' });
  command.recipe.filamentSlots = [{ amsId: 0, slotId: 1 }];
  assert.doesNotThrow(() => f.driver.assertReady(status, command));
  command.recipe.filamentSlots.push({ amsId: 0, slotId: 0 });
  assert.throws(() => f.driver.assertReady(status, command), { code: 'FDM_COLOUR_MISMATCH' });
  command.recipe.filamentSlots = [{ amsId: 0, slotId: 2 }];
  assert.throws(() => f.driver.assertReady(status, command), { code: 'FDM_COLOUR_UNVERIFIED' });
  delete command.recipe.filamentSlots; delete command.recipe.colour; delete command.recipe.colourHex;
  f.driver.report.ams.ams[0].tray[0].tray_color = '161616FF';
  assert.doesNotThrow(() => f.driver.assertReady(status, command), 'legacy black accepts the verified Bambu RFID black');
});

test('multicolour local checks verify each routed colour independently rather than one global colour', () => {
  const f = connection(), recipe = multicolourRecipe();
  f.driver.report = report({ ams: { ams: [{ id: '0', tray: [black(), black({ id: '1', tray_color: 'FF0000FF' })] }] } });
  proveFeeds(f.driver, recipe.filamentSlots);
  const status = { state: 'idle', jobKey: null, observedAt: new Date().toISOString(), nozzleMm: .4, material: 'PLA' };
  assert.doesNotThrow(() => f.driver.assertReady(status, { clearanceJobKey: null, recipe }));
  f.driver.report.ams.ams[0].tray[1].tray_color = '00FF00FF';
  assert.throws(() => f.driver.assertReady(status, { clearanceJobKey: null, recipe }),
    error => error.code === 'FDM_COLOUR_MISMATCH' && /file filament 2/.test(error.message));
});

test('recipe-selected feeds need their own fresh material and colour evidence even when the configured feed is current', async t => {
  let now = 100000; t.mock.method(Date, 'now', () => now);
  const f = connection(); await f.driver.connect();
  f.send(report({ ams: { ams: [{ id: '0', tray: [black(), black({ id: '1' })] }] } }));
  now += 30001;
  const pending = f.driver.freshStatus(100); f.send(report());
  const status = await pending;
  assert.equal(status.material, 'PLA'); assert.equal(status.colourHex, '#000000');
  const command = { clearanceJobKey: null, recipe: { nozzleMm: .4, filamentSlots: [{ amsId: 0, slotId: 1 }] } };
  assert.throws(() => f.driver.assertReady(status, command), { code: 'FDM_COLOUR_UNVERIFIED' });
  for (const evidence of [{ materialAt: now, colourAt: now - 30001 }, { materialAt: now - 30001, colourAt: now },
    { materialAt: now, colourAt: now + 1 }, { materialAt: now + 1, colourAt: now }]) {
    f.driver.feedEvidenceAt.set('0:1', evidence);
    assert.throws(() => f.driver.assertReady(status, command), { code: 'FDM_COLOUR_UNVERIFIED' });
  }
  f.send({ ams: { ams: [{ id: '0', tray: [black({ id: '1' })] }] } });
  assert.doesNotThrow(() => f.driver.assertReady(status, command), 'fresh evidence for the actual recipe feed permits verification');
});

test('a print start is one QoS-zero publish with no offline queue or automatic retry', async () => {
  const f = connection(); await f.driver.connect();
  assert.equal(f.calls[0].connect.queueQoSZero, false); assert.equal(f.calls[0].connect.username, 'bblp');
  let attempts = 0;
  f.client.publish = (_topic, _body, options, callback) => { attempts++; assert.deepEqual(options, { qos: 0, retain: false }); callback(new Error('uncertain')); };
  await assert.rejects(f.driver.start({ print: { command: 'project_file' } }), /not confirmed/); assert.equal(attempts, 1);
  f.driver.config.developerModeConfirmed = false;
  await assert.rejects(f.driver.start({ print: {} }), /Developer Mode/); assert.equal(attempts, 1);
});

test('FTPS checks the uploaded file size and always closes the pinned connection', async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'fdm-lan-test-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const file = path.join(directory, 'prepared.gcode.3mf'); fs.writeFileSync(file, 'prepared bytes');
  const calls = []; let size = fs.statSync(file).size;
  class Client {
    async access(options) { calls.push(options); }
    async uploadFrom(source, remote) { assert.equal(source, file); assert.equal(remote, 'airtac-run.gcode.3mf'); }
    async size() { return size; }
    close() { calls.push('closed'); }
  }
  const driver = new BambuLanPrinter(config(), { ftp: { Client } });
  await driver.upload(file, 'airtac-run.gcode.3mf');
  assert.equal(calls[0].port, 990); assert.equal(calls[0].secure, 'implicit');
  assert.equal(calls[0].secureOptions.rejectUnauthorized, true); assert.equal(calls[1], 'closed');
  size--;
  await assert.rejects(driver.upload(file, 'airtac-run.gcode.3mf'), /not uploaded/); assert.equal(calls.at(-1), 'closed');
  await assert.rejects(driver.upload(file, '../escape'), /Invalid upload filename/);
});

test('starting an uploaded file verifies exact remote bytes rather than trusting its name and size', async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'fdm-verify-upload-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const file = path.join(directory, 'prepared.gcode.3mf'); fs.writeFileSync(file, 'verified bytes');
  const calls = []; let remote = Buffer.from('verified bytes');
  class Client {
    async access(options) { calls.push(options); }
    async size(name) { assert.equal(name, 'airtac-run.gcode.3mf'); return remote.length; }
    async downloadTo(stream, name) { calls.push('readback'); stream.end(remote); await new Promise((resolve, reject) => { stream.once('finish', resolve); stream.once('error', reject); }); }
    close() { calls.push('closed'); }
  }
  const driver = new BambuLanPrinter(config(), { ftp: { Client } });
  assert.equal(await driver.verifyUploadedFile(file, 'airtac-run.gcode.3mf'), true);
  assert.equal(calls[0].secureOptions.rejectUnauthorized, true); assert.equal(calls.at(-1), 'closed');
  remote = Buffer.from('corrupt! bytes');
  await assert.rejects(driver.verifyUploadedFile(file, 'airtac-run.gcode.3mf'), { code: 'FDM_SOURCE_CHANGED' });
  assert.equal(calls.at(-1), 'closed');
  remote = Buffer.from('short');
  await assert.rejects(driver.verifyUploadedFile(file, 'airtac-run.gcode.3mf'), { code: 'FDM_SOURCE_CHANGED' });
  assert.equal(calls.at(-1), 'closed');
});
