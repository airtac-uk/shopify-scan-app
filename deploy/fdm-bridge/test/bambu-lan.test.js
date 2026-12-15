'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { BambuLanPrinter, buildStartCommand, normalizeStatus, selectedTrays, isBlackPlaTray, tlsOptions } = require('../bambuLan');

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
  f.client.emit('close'); assert.deepEqual(f.driver.report, {});
  f.client.emit('connect'); now++;
  const reconnected = f.driver.freshStatus(100); f.send({ gcode_state: 'IDLE' });
  const empty = await reconnected; assert.equal(empty.nozzleMm, undefined); assert.equal(empty.material, undefined);
  const wrong = f.driver.freshStatus(10);
  f.client.emit('message', 'device/OTHERPRINTER/report', Buffer.from(JSON.stringify({ print: report() })));
  await assert.rejects(wrong, /Fresh printer status/);
});

test('final local validation checks the clearance job, selected black PLA and each H2D nozzle', () => {
  const f = connection({ model: 'H2D', extruderMapping: [1] });
  f.driver.report = report({ device: { nozzle: { info: [{ id: 1, diameter: .4 }] } } });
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
