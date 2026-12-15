'use strict';
// Pairing only: discovery, public-certificate inspection and scoped app reads.
// This program never claims a print command, uploads a file or starts a printer.
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const dgram = require('node:dgram');
const tls = require('node:tls');
const net = require('node:net');
const readline = require('node:readline/promises');
const { Writable } = require('node:stream');
const { cloudClient } = require('./bridge');

const defaultConfigPath = path.resolve(__dirname, '../../backend/tmp/fdm-bridge/config.json');
const knownModels = new Set(['H2S', 'H2D', 'X1C']);
function modelName(code) {
  return ({ O1S: 'H2S', O1D: 'H2D', 'BL-P001': 'X1C', '3DPrinter-X1-Carbon': 'X1C' })[code]
    || (knownModels.has(code) ? code : null);
}
function privateAddress(host) {
  if (net.isIP(host) !== 4) return false;
  const [a, b] = host.split('.').map(Number);
  return a === 10 || a === 192 && b === 168 || a === 172 && b >= 16 && b <= 31 || a === 169 && b === 254;
}
function parseSsdpPacket(bytes, remote) {
  if (bytes.length > 16384 || !privateAddress(remote.address)) return null;
  const headers = {};
  for (const line of bytes.toString('utf8').split(/\r?\n/).slice(1)) {
    const separator = line.indexOf(':');
    if (separator > 0) headers[line.slice(0, separator).toLowerCase().trim()] = line.slice(separator + 1).trim();
  }
  const serial = String(headers.usn || '').replace(/^uuid:/i, '').split('::')[0];
  if (!/^[A-Za-z0-9]{6,64}$/.test(serial)) return null;
  const code = headers['devmodel.bambu.com'] || headers['dev-model.bambu.com'] || headers['dev-model'] || '';
  return { host: remote.address, serial, model: modelName(code), modelCode: code,
    name: headers['devname.bambu.com'] || headers['dev-name.bambu.com'] || headers['dev-name'] || '',
    connectionMode: headers['devconnect.bambu.com'] || headers['dev-connect.bambu.com'] || '' };
}
async function discoverPrinters({ durationMs = 4000, socketFactory = options => dgram.createSocket(options) } = {}) {
  if (!Number.isInteger(durationMs) || durationMs < 1 || durationMs > 30000) throw new Error('Discovery duration must be between 1 and 30000 milliseconds.');
  const found = new Map(), sockets = [];
  try {
    for (const port of [1990, 2021, 0]) {
      const socket = socketFactory({ type: 'udp4', reuseAddr: true }); sockets.push(socket);
      socket.on('message', (bytes, remote) => {
        const printer = parseSsdpPacket(bytes, remote);
        if (printer) found.set(printer.serial, printer);
      });
      socket.on('error', () => {});
      await new Promise(resolve => {
        socket.once('error', resolve);
        socket.bind(port, '0.0.0.0', () => {
          socket.removeListener('error', resolve);
          if (port) { try { socket.addMembership('239.255.255.250'); } catch (_) {} }
          if (!port) {
            for (const target of [1990, 2021]) {
              const query = Buffer.from(`M-SEARCH * HTTP/1.1\r\nHOST: 239.255.255.250:${target}\r\nMAN: "ssdp:discover"\r\nMX: 1\r\nST: urn:bambulab-com:device:3dprinter:1\r\n\r\n`);
              socket.send(query, target, '239.255.255.250', () => {});
            }
          }
          resolve();
        });
      });
    }
    await new Promise(resolve => setTimeout(resolve, durationMs));
    return [...found.values()].sort((a, b) => a.name.localeCompare(b.name) || a.serial.localeCompare(b.serial));
  } finally { for (const socket of sockets) { try { socket.close(); } catch (_) {} } }
}
async function fetchPrinterCertificate({ host, serial, timeoutMs = 10000, connect = tls.connect }) {
  if (!privateAddress(host) || !/^[A-Za-z0-9]{6,64}$/.test(serial)) throw new Error('Enter the printer LAN IPv4 address and exact serial number.');
  return new Promise((resolve, reject) => {
    let socket;
    const finish = (error, value) => { socket?.destroy(); error ? reject(error) : resolve(value); };
    // This unauthenticated handshake retrieves PUBLIC certificate bytes only.
    // Trust is not stored until the operator confirms the displayed fingerprint.
    socket = connect({ host, port: 8883, servername: serial, rejectUnauthorized: false,
      minVersion: 'TLSv1.2' }, () => {
      try {
        const peer = socket.getPeerCertificate(true);
        if (!peer.raw?.length || peer.subject?.CN !== serial) throw new Error('The printer certificate identity does not match the selected serial number.');
        const certificate = new crypto.X509Certificate(peer.raw);
        finish(null, { certificatePem: certificate.toString(),
          certificateSha256: crypto.createHash('sha256').update(peer.raw).digest('hex'),
          serial, subject: certificate.subject, validTo: certificate.validTo });
      } catch (error) { finish(error); }
    });
    socket.setTimeout(timeoutMs, () => finish(new Error('The printer certificate could not be read. Check LAN mode and its IP address.')));
    socket.once('error', () => finish(new Error('The printer TLS service could not be reached. Check LAN mode and its IP address.')));
  });
}
function savedAccessCode(serial, { configPath = path.join(os.homedir(), 'Library/Application Support/BambuStudio/BambuStudio.conf') } = {}) {
  if (!/^[A-Za-z0-9]{6,64}$/.test(serial)) return null;
  try {
    const stat = fs.lstatSync(configPath);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 10 * 1024 * 1024) return null;
    const config = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    for (const section of ['access_code', 'user_access_code']) {
      const value = config[section]?.[serial];
      if (typeof value === 'string' && /^[A-Za-z0-9]{6,64}$/.test(value)) return value;
    }
  } catch (_) {}
  return null;
}
function assertNoSymlinks(file) {
  let current = path.resolve(file);
  while (current !== path.dirname(current)) {
    if (fs.existsSync(current) && fs.lstatSync(current).isSymbolicLink()) throw new Error('Use a configuration path without symbolic links.');
    current = path.dirname(current);
  }
}
function loadConfig(file) {
  assertNoSymlinks(file);
  if (!fs.existsSync(file)) return null;
  const stat = fs.lstatSync(file);
  if (!stat.isFile() || stat.mode & 0o077) throw new Error('The existing configuration must be private (chmod 600).');
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}
function saveConfig(file, config, { trustConfirmed = false } = {}) {
  if (trustConfirmed !== true) throw new Error('The operator must confirm the printer certificate before pairing.');
  assertNoSymlinks(file);
  const directory = path.dirname(path.resolve(file));
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  const stat = fs.lstatSync(directory);
  if (!stat.isDirectory() || stat.mode & 0o077) throw new Error('The bridge configuration directory must be private (chmod 700).');
  if (fs.existsSync(file) && !fs.lstatSync(file).isFile()) throw new Error('The configuration path must be a regular file.');
  const temporary = path.join(directory, `.pairing-${crypto.randomUUID()}.tmp`);
  let descriptor;
  try {
    descriptor = fs.openSync(temporary, 'wx', 0o600);
    fs.writeFileSync(descriptor, JSON.stringify(config, null, 2) + '\n'); fs.fsyncSync(descriptor);
    fs.closeSync(descriptor); descriptor = null;
    fs.renameSync(temporary, file);
    const dir = fs.openSync(directory, 'r'); try { fs.fsyncSync(dir); } finally { fs.closeSync(dir); }
  } finally { if (descriptor != null) fs.closeSync(descriptor); fs.rmSync(temporary, { force: true }); }
}
function consolePrompts() {
  if (!process.stdin.isTTY || !process.stdout.isTTY) throw new Error('Run pairing in an interactive terminal so access codes and tokens stay hidden.');
  const output = new Writable({ write(chunk, _encoding, callback) { if (!this.muted) process.stdout.write(chunk); callback(); } });
  output.isTTY = true; output.columns = process.stdout.columns;
  const rl = readline.createInterface({ input: process.stdin, output, terminal: true });
  return { question: prompt => rl.question(prompt),
    secret: async prompt => { process.stdout.write(prompt); output.muted = true;
      try { return await rl.question(''); } finally { output.muted = false; process.stdout.write('\n'); } },
    close: () => rl.close() };
}
async function runSetup({ configPath = defaultConfigPath, question, secret, output = console.log,
  discover = discoverPrinters, certificate = fetchPrinterCertificate, accessCode = savedAccessCode,
  client = cloudClient } = {}) {
  const existing = loadConfig(configPath) || {};
  const ask = async (label, fallback = '') => String(await question(`${label}${fallback ? ` [${fallback}]` : ''}: `)).trim() || fallback;
  output('Pair one printer for read-only status checks. Enable LAN Only Mode for local access; Developer Mode is only needed later for printing. Printing and native slicing remain disabled.');
  const appUrl = await ask('App origin', existing.appUrl || 'https://shopify-scan-app.onrender.com');
  const useToken = existing.token && /^y(?:es)?$/i.test(await ask('Keep the existing scoped bridge token?', 'yes'));
  const token = useToken ? existing.token : String(await secret('Scoped bridge token (hidden): ')).trim();
  const remote = await client({ appUrl, token }).request('/api/fdm/bridge/config');
  if (!remote.bridgeId || !Array.isArray(remote.printers)) throw new Error('The app did not provide a valid bridge configuration.');
  const available = remote.printers.filter(printer => knownModels.has(printer.model));
  if (!available.length) throw new Error('Register an H2S, H2D or X1C printer on this bridge in the app first.');
  available.forEach(printer => output(`App printer: ${printer.id} — ${printer.name || printer.id} (${printer.model})`));
  const id = await ask('App printer ID', available.length === 1 ? available[0].id : '');
  const registered = available.find(printer => printer.id === id);
  if (!registered) throw new Error('Choose a printer ID registered to this bridge.');
  let found = [];
  if (/^y(?:es)?$/i.test(await ask('Discover printers on this LAN?', 'yes'))) {
    found = await discover();
    found.forEach((printer, index) => output(`${index + 1}: ${printer.name || printer.model || 'Printer'} — ${printer.host} (${printer.model || printer.modelCode || 'unknown model'})`));
  }
  const previous = existing.printers?.find(printer => printer.id === id) || {};
  const choice = found.length ? await ask('Discovery number, or enter for manual pairing') : '';
  const selected = choice ? found[Number(choice) - 1] : null;
  if (choice && !selected) throw new Error('Choose a listed discovery number.');
  if (selected?.model && selected.model !== registered.model) throw new Error('The discovered model does not match the app printer.');
  const host = await ask('Printer LAN IPv4 address', selected?.host || previous.host || '');
  const serial = await ask('Exact printer serial number', selected?.serial || previous.serial || '');
  if (!privateAddress(host) || !/^[A-Za-z0-9]{6,64}$/.test(serial)) throw new Error('Enter a private LAN IPv4 address and exact serial number.');
  const developerModeConfirmed = /^y(?:es)?$/i.test(await ask('Have you enabled Developer Mode on this printer?', 'no'));
  if (!developerModeConfirmed) output('Developer Mode is unconfirmed. This pairing is for status checks only.');
  const pinned = await certificate({ host, serial });
  output(`Printer certificate identity: ${serial}`);
  output(`SHA-256 fingerprint: ${pinned.certificateSha256.toUpperCase().match(/.{2}/g).join(':')}`);
  output('Verify the printer IP/serial on its screen and verify this fingerprint through a trusted local connection before accepting first-time trust.');
  const trustPhrase = `TRUST ${serial}`;
  if (await ask(`Type ${trustPhrase} to trust this certificate`) !== trustPhrase) throw new Error('Certificate trust was not confirmed; no configuration was saved.');
  let code;
  const stored = accessCode(serial);
  if (stored && /^y(?:es)?$/i.test(await ask('Use the access code saved by Bambu Studio for this exact serial?', 'yes'))) code = stored;
  if (!code) code = String(await secret('Printer LAN access code (hidden): ')).trim();
  if (!/^[A-Za-z0-9]{6,64}$/.test(code)) throw new Error('Enter the printer LAN access code shown on its screen.');
  const oldSlot = previous.filamentSlots?.[0];
  output('Select the verified black PLA slot. AMS IDs and slot IDs are zero-based; external spool IDs are 254/255 with slot 0.');
  const amsInput = await ask('AMS ID', oldSlot ? String(oldSlot.amsId) : '');
  const slotInput = await ask('Slot ID', oldSlot ? String(oldSlot.slotId) : '');
  const amsId = amsInput ? Number(amsInput) : NaN, slotId = slotInput ? Number(slotInput) : NaN;
  if (!Number.isInteger(amsId) || amsId < 0 || amsId > 255 || !Number.isInteger(slotId) || slotId < 0 || slotId > 3
    || amsId >= 128 && slotId !== 0) throw new Error('Enter an explicit valid AMS and slot mapping.');
  const printer = { id, model: registered.model, host, serial, accessCode: code,
    certificatePem: pinned.certificatePem, certificateSha256: pinned.certificateSha256,
    filamentSlots: [{ amsId, slotId }], developerModeConfirmed,
    singleBlackFeedForAllFilaments: registered.model !== 'H2D',
    ...(previous.slicer ? { slicer: previous.slicer } : {}) };
  if (registered.model === 'H2D') {
    const extruderInput = await ask('H2D physical extruder (0 = right/main, 1 = left/deputy)', previous.extruderMapping ? String(previous.extruderMapping[0]) : '');
    const extruder = extruderInput ? Number(extruderInput) : NaN;
    if (![0, 1].includes(extruder)) throw new Error('Select the H2D physical extruder explicitly.');
    printer.extruderMapping = [extruder];
  }
  const config = { appUrl: new URL(appUrl).origin, token, bridgeId: remote.bridgeId,
    stateDir: existing.stateDir || path.join(path.dirname(path.resolve(configPath)), 'state'), printingEnabled: false,
    slicer: { ...existing.slicer, nativeSlicingEnabled: false },
    printers: [...(existing.printers || []).filter(item => item.id !== id), printer] };
  saveConfig(configPath, config, { trustConfirmed: true });
  output(`Private bridge configuration saved to ${configPath}. Access codes and bridge tokens stay in this local file.`);
  output('Printing remains disabled. Start the bridge for status checks after pairing; no print was started.');
  return { configPath, bridgeId: remote.bridgeId, printerId: id, printingEnabled: false };
}
async function main(args = process.argv.slice(2)) {
  if (args.includes('--help')) { console.log('node setup.js [--config PATH] | --discover\nPairs a local printer for status checks; never starts a print.'); return; }
  if (args.includes('--discover')) {
    for (const printer of await discoverPrinters()) console.log(`${printer.name || 'Printer'}: ${printer.host} (${printer.model || printer.modelCode})`);
    return;
  }
  const index = args.indexOf('--config');
  if (index >= 0 && !args[index + 1]) throw new Error('Provide a configuration file path.');
  const prompts = consolePrompts();
  try { await runSetup({ ...prompts, configPath: index >= 0 ? path.resolve(args[index + 1]) : defaultConfigPath }); }
  finally { prompts.close(); }
}
if (require.main === module) main().catch(error => { console.error(error.message); process.exitCode = 1; });
module.exports = { defaultConfigPath, privateAddress, parseSsdpPacket, discoverPrinters,
  fetchPrinterCertificate, savedAccessCode, loadConfig, saveConfig, runSetup, consolePrompts };
