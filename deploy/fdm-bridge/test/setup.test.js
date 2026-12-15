'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { privateAddress, parseSsdpPacket, discoverPrinters, fetchPrinterCertificate,
  savedAccessCode, loadConfig, saveConfig, runSetup } = require('../setup');

function fixture(t) {
  const directory = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'fdm-pairing-test-'));
  fs.chmodSync(directory, 0o700);
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  return { directory, file: path.join(directory, 'config.json') };
}
const packet = code => Buffer.from(`HTTP/1.1 200 OK\r\nUSN: uuid:TESTSERIAL123::urn:bambulab-com:device:3dprinter:1\r\nDev-Name.bambu.com: Test Printer\r\nDev-Model.bambu.com: ${code}\r\nLocation: 203.0.113.9\r\n\r\n`);

test('discovery recognizes supported models using the packet source LAN IP rather than advertised redirects', () => {
  for (const [code, model] of [['O1S', 'H2S'], ['O1D', 'H2D'], ['BL-P001', 'X1C']]) {
    const found = parseSsdpPacket(packet(code), { address: '192.168.1.95' });
    assert.equal(found.host, '192.168.1.95'); assert.equal(found.model, model); assert.equal(found.serial, 'TESTSERIAL123');
  }
  assert.equal(parseSsdpPacket(packet('O1S'), { address: '203.0.113.9' }), null);
  const realHeaders = Buffer.from('NOTIFY * HTTP/1.1\r\nUSN: TESTSERIAL123\r\nDevModel.bambu.com: O1S\r\nDevName.bambu.com: PHOEBE\r\nDevConnect.bambu.com: lan\r\n\r\n');
  const actual = parseSsdpPacket(realHeaders, { address: '192.168.1.95' });
  assert.equal(actual.model, 'H2S'); assert.equal(actual.name, 'PHOEBE'); assert.equal(actual.connectionMode, 'lan');
  assert.equal(parseSsdpPacket(Buffer.alloc(16385), { address: '192.168.1.95' }), null);
  assert.equal(privateAddress('printer.example.com'), false); assert.equal(privateAddress('127.0.0.1'), false);
  assert.equal(privateAddress('172.31.2.1'), true); assert.equal(privateAddress('172.32.2.1'), false);
});

test('SSDP scans only standard discovery ports and closes every socket without control or authentication traffic', async () => {
  const sockets = [], sent = [];
  class Socket extends EventEmitter {
    bind(port, _address, done) { this.port = port; queueMicrotask(done); }
    addMembership(group) { assert.equal(group, '239.255.255.250'); }
    send(bytes, port, group, done) {
      sent.push({ text: bytes.toString(), port, group });
      this.emit('message', packet('O1S'), { address: '192.168.1.95' }); done();
    }
    close() { this.closed = true; }
  }
  const printers = await discoverPrinters({ durationMs: 1, socketFactory: () => { const socket = new Socket(); sockets.push(socket); return socket; } });
  assert.deepEqual(sockets.map(socket => socket.port), [1990, 2021, 0]);
  assert.deepEqual(sent.map(message => message.port), [1990, 2021]);
  assert.ok(sent.every(message => message.text.startsWith('M-SEARCH * HTTP/1.1') && message.group === '239.255.255.250'));
  assert.ok(sockets.every(socket => socket.closed)); assert.equal(printers.length, 1);
});

test('certificate enrollment performs only a public handshake and rejects a mismatched printer identity', async () => {
  let options, destroyed = false;
  const socket = new EventEmitter(); socket.destroy = () => { destroyed = true; };
  socket.setTimeout = () => {}; socket.getPeerCertificate = () => ({ raw: Buffer.from('public'), subject: { CN: 'OTHERPRINTER' } });
  await assert.rejects(fetchPrinterCertificate({ host: '192.168.1.2', serial: 'TESTSERIAL123',
    connect: (input, ready) => { options = input; queueMicrotask(ready); return socket; } }), /does not match/);
  assert.equal(options.port, 8883); assert.equal(options.servername, 'TESTSERIAL123');
  assert.equal(options.rejectUnauthorized, false, 'temporary public certificate inspection only');
  assert.equal(Object.hasOwn(options, 'password'), false); assert.equal(destroyed, true);
  await assert.rejects(fetchPrinterCertificate({ host: '203.0.113.1', serial: 'TESTSERIAL123' }), /LAN IPv4/);
});

test('saved access-code import matches one exact serial and never searches unrelated cloud credentials', t => {
  const f = fixture(t), studio = path.join(f.directory, 'studio.json');
  fs.writeFileSync(studio, JSON.stringify({ access_code: { TESTSERIAL123: 'ABC12345', OTHERPRINTER: 'DEF67890' },
    user_access_code: { USERPRINTER: 'XYZ12345' }, cloud: { TESTSERIAL123: 'CLOUDSECRET' } }));
  assert.equal(savedAccessCode('TESTSERIAL123', { configPath: studio }), 'ABC12345');
  assert.equal(savedAccessCode('USERPRINTER', { configPath: studio }), 'XYZ12345');
  assert.equal(savedAccessCode('testserial123', { configPath: studio }), null);
  assert.equal(savedAccessCode('MISSINGPRINTER', { configPath: studio }), null);
});

test('pairing files require explicit certificate trust and private regular paths', t => {
  const f = fixture(t), directory = path.join(f.directory, 'private'), file = path.join(directory, 'config.json');
  assert.throws(() => saveConfig(file, { secret: 'test' }), /operator must confirm/);
  assert.equal(fs.existsSync(file), false);
  saveConfig(file, { secret: 'test' }, { trustConfirmed: true });
  assert.equal(fs.statSync(directory).mode & 0o777, 0o700); assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  assert.deepEqual(loadConfig(file), { secret: 'test' });
  fs.chmodSync(file, 0o644); assert.throws(() => loadConfig(file), /private/);
  const linked = path.join(f.directory, 'linked.json'); fs.symlinkSync(file, linked);
  assert.throws(() => saveConfig(linked, {}, { trustConfirmed: true }), /symbolic links/);
});

function wizard(f, { model = 'H2D', answers: override, existing } = {}) {
  if (existing) saveConfig(f.file, existing, { trustConfirmed: true });
  const answers = override || ['', '', 'no', '192.168.1.2', 'TESTSERIAL123', 'yes', 'TRUST TESTSERIAL123', 'yes', '0', '2', '1'];
  const output = [], calls = []; let secrets = 0, certificates = 0;
  return { output, calls, get secrets() { return secrets; }, get certificates() { return certificates; },
    options: { configPath: f.file, question: async prompt => { calls.push(prompt); assert.ok(answers.length, `Missing answer for ${prompt}`); return answers.shift(); },
      secret: async () => { secrets++; return `fdmb_${'a'.repeat(43)}`; }, output: message => output.push(message),
      accessCode: serial => { assert.equal(serial, 'TESTSERIAL123'); return 'ABC12345'; },
      certificate: async input => { certificates++; assert.deepEqual(input, { host: '192.168.1.2', serial: 'TESTSERIAL123' });
        return { certificatePem: 'PUBLIC TEST CERTIFICATE', certificateSha256: 'a'.repeat(64) }; },
      discover: async () => { throw new Error('Unexpected network discovery'); },
      client: supplied => { assert.equal(supplied.token, `fdmb_${'a'.repeat(43)}`);
        return { request: async endpoint => { assert.equal(endpoint, '/api/fdm/bridge/config');
          return { bridgeId: 'bridge-1', printers: [{ id: 'printer-1', name: 'Test printer', model }] }; } }; } } };
}

test('interactive pairing saves hidden exact-serial credentials with all printing and native slicing disabled', async t => {
  const f = fixture(t), w = wizard(f);
  const result = await runSetup(w.options); assert.equal(result.printingEnabled, false);
  const config = loadConfig(f.file);
  assert.equal(config.appUrl, 'https://shopify-scan-app.onrender.com'); assert.equal(config.bridgeId, 'bridge-1');
  assert.equal(config.printingEnabled, false); assert.equal(config.slicer.nativeSlicingEnabled, false);
  assert.deepEqual(config.printers[0].filamentSlots, [{ amsId: 0, slotId: 2 }]);
  assert.deepEqual(config.printers[0].extruderMapping, [1]);
  assert.equal(config.printers[0].accessCode, 'ABC12345'); assert.equal(w.secrets, 1);
  assert.doesNotMatch(w.output.join('\n'), /fdmb_|ABC12345/);
  assert.equal(fs.statSync(f.file).mode & 0o777, 0o600);
});

test('Developer Mode may stay disabled for status-only pairing while certificate trust is always required', async t => {
  const f = fixture(t), w = wizard(f, { answers: ['', '', 'no', '192.168.1.2', 'TESTSERIAL123', 'no', 'TRUST TESTSERIAL123', 'yes', '0', '2', '1'] });
  await runSetup(w.options);
  assert.equal(loadConfig(f.file).printers[0].developerModeConfirmed, false);
  assert.equal(loadConfig(f.file).printingEnabled, false);
  const declined = fixture(t), reject = wizard(declined, { answers: ['', '', 'no', '192.168.1.2', 'TESTSERIAL123', 'no', 'no'] });
  await assert.rejects(runSetup(reject.options), /trust was not confirmed/);
  assert.equal(fs.existsSync(declined.file), false);
});

test('blank filament or H2D extruder choices cannot silently default to physical zero', async t => {
  for (const [ams, slot, extruder] of [['', '0', '0'], ['0', '', '0'], ['0', '0', '']]) {
    const f = fixture(t), w = wizard(f, { answers: ['', '', 'no', '192.168.1.2', 'TESTSERIAL123', 'yes', 'TRUST TESTSERIAL123', 'yes', ams, slot, extruder] });
    await assert.rejects(runSetup(w.options), /explicit valid AMS|physical extruder explicitly/);
    assert.equal(fs.existsSync(f.file), false);
  }
});
