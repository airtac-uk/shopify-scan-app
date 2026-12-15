'use strict';
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { pipeline } = require('node:stream/promises');
const { Readable, Transform } = require('node:stream');
const { BambuLanPrinter, buildStartCommand } = require('./bambuLan');
const { prepareFdmFile, inspectFdmArchive } = require('../../backend/fdmSlicer');

function privateJson(file) {
  const stat = fs.lstatSync(file);
  if (!stat.isFile() || stat.isSymbolicLink() || stat.mode & 0o077) throw new Error('Bridge configuration must be a private regular file (chmod 600).');
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}
function atomicJson(file, value) {
  const temporary = `${file}.${crypto.randomUUID()}.tmp`;
  const fd = fs.openSync(temporary, 'wx', 0o600);
  try { fs.writeFileSync(fd, JSON.stringify(value, null, 2)); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  fs.renameSync(temporary, file);
  const directory = fs.openSync(path.dirname(file), 'r');
  try { fs.fsyncSync(directory); } finally { fs.closeSync(directory); }
}
class Journal {
  constructor(directory) {
    fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
    const stat = fs.lstatSync(directory);
    if (!stat.isDirectory() || stat.isSymbolicLink() || stat.mode & 0o077) throw new Error('Bridge state directory must be private (chmod 700).');
    this.file = path.join(directory, 'journal.json');
    this.value = fs.existsSync(this.file) ? privateJson(this.file) : { workerId: crypto.randomUUID(), commands: {} };
    if (!this.value.workerId || !this.value.commands) throw new Error('The bridge journal is invalid. Do not replace it while prints are unresolved.');
    atomicJson(this.file, this.value); // Identity is durable BEFORE the first claim.
  }
  record(command, phase, extra = {}) {
    this.value.commands[command.id] = { ...this.value.commands[command.id], commandId: command.id,
      runId: command.runId, printerId: command.printerId, phase, ...extra, updatedAt: new Date().toISOString() };
    atomicJson(this.file, this.value);
  }
}
function acquireBridgeLock(directory) {
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  const stat = fs.lstatSync(directory);
  if (!stat.isDirectory() || stat.isSymbolicLink() || stat.mode & 0o077) throw new Error('Bridge state directory must be private (chmod 700).');
  const lock = path.join(directory, 'bridge.lock');
  let fd;
  try { fd = fs.openSync(lock, 'wx', 0o600); }
  catch (_) { throw new Error('A bridge lock already exists. Verify the old bridge has stopped before removing it.'); }
  try { fs.writeFileSync(fd, String(process.pid)); fs.fsyncSync(fd); }
  catch (error) { fs.rmSync(lock, { force: true }); throw error; }
  finally { fs.closeSync(fd); }
  let released = false;
  return () => {
    if (released) return;
    released = true;
    if (fs.existsSync(lock) && fs.readFileSync(lock, 'utf8') === String(process.pid)) fs.rmSync(lock, { force: true });
  };
}
function cloudClient(config, fetchImpl = fetch) {
  const base = new URL(config.appUrl);
  if (base.protocol !== 'https:' && !(base.protocol === 'http:' && ['127.0.0.1', 'localhost'].includes(base.hostname))) {
    throw new Error('Use HTTPS for the app, or localhost for local testing.');
  }
  if (base.username || base.password || base.search || base.hash || base.pathname !== '/') throw new Error('Configure only the app origin.');
  if (!/^fdmb_[A-Za-z0-9_-]{43}$/.test(config.token || '')) throw new Error('Pair a scoped FDM bridge token first.');
  function endpointUrl(endpoint) {
    const target = new URL(endpoint, base);
    if (target.origin !== base.origin || target.username || target.password || !target.pathname.startsWith('/api/fdm/bridge/')) {
      throw new Error('Bridge requests must stay within the configured app origin and scoped API.');
    }
    return target;
  }
  async function request(endpoint, body) {
    const response = await fetchImpl(endpointUrl(endpoint), { method: body === undefined ? 'GET' : 'POST',
      headers: { Authorization: `Bearer ${config.token}`, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
      body: body === undefined ? undefined : JSON.stringify(body), redirect: 'error', signal: AbortSignal.timeout(30000) });
    const result = await response.json();
    if (!response.ok || !result.success) throw new Error(result.error || 'The app could not complete this request.');
    return result;
  }
  async function download(endpoint, destination) {
    const response = await fetchImpl(endpointUrl(endpoint), { headers: { Authorization: `Bearer ${config.token}` },
      redirect: 'error', signal: AbortSignal.timeout(120000) });
    if (!response.ok || !response.body) throw new Error('The app could not provide the prepared model file.');
    const limit = 100 * 1024 * 1024; let bytes = 0;
    const bound = new Transform({ transform(chunk, _encoding, done) {
      bytes += chunk.length; done(bytes > limit ? new Error('The model is larger than 100 MB.') : null, chunk);
    } });
    try { await pipeline(Readable.fromWeb(response.body), bound, fs.createWriteStream(destination, { flags: 'wx', mode: 0o600 })); }
    catch (error) { fs.rmSync(destination, { force: true }); throw error; }
    if (!bytes) throw new Error('The model file is empty.');
  }
  return { request, download };
}
class FdmBridge {
  constructor({ config, journal, cloud, drivers, prepare = prepareFdmFile, inspect = inspectFdmArchive, log = console.log }) {
    Object.assign(this, { config, journal, cloud, drivers, prepare, inspect, log });
    this.workerId = journal.value.workerId; this.busy = false;
    this.inFlight = new Map();
    this.prepareTail = Promise.resolve();
  }
  endpoint(command, suffix = '') { return `/api/fdm/bridge/commands/${encodeURIComponent(command.id)}${suffix}`; }
  async result(command, status, error) {
    return this.cloud.request(this.endpoint(command, '/result'), { workerId: this.workerId, status,
      jobKey: command.runId, error });
  }
  async recover() {
    await this.cloud.request('/api/fdm/bridge/restart', { workerId: this.workerId });
    const result = await this.cloud.request(`/api/fdm/bridge/commands?workerId=${encodeURIComponent(this.workerId)}`);
    for (const command of result.commands) {
      if (['running', 'paused'].includes(command.run?.state)) continue;
      const phase = this.journal.value.commands[command.id]?.phase;
      const state = phase === 'preparing' ? 'failed' : 'unknown';
      this.journal.record(command, state);
      await this.result(command, state, state === 'failed'
        ? 'The bridge stopped during preparation, before any print start was attempted. Confirm the bed again.'
        : 'The local bridge restarted during this print request. Check the printer before continuing.');
    }
  }
  async report(printerId, driver) {
    const status = await driver.freshStatus();
    await this.cloud.request(`/api/fdm/bridge/printers/${encodeURIComponent(printerId)}/status`, {
      status: { ...status, dispatchEnabled: this.config.printingEnabled === true && driver.config.developerModeConfirmed === true },
    });
    return status;
  }
  async preparePlate({ inputPath, directory, recipe, printer, slicerConfig }) {
    const inputHash = crypto.createHash('sha256');
    for await (const chunk of fs.createReadStream(inputPath)) inputHash.update(chunk);
    const cacheKey = crypto.createHash('sha256').update(JSON.stringify({ source: inputHash.digest('hex'), recipe,
      model: printer.model, nozzleMm: printer.nozzleMm, slicerConfig })).digest('hex');
    const cacheDir = path.join(this.config.stateDir, 'prepared');
    fs.mkdirSync(cacheDir, { recursive: true, mode: 0o700 });
    // One native preparation at a time on this Mac. Each printer's clearance
    // is still claimed promptly and its bed is rechecked after preparation.
    const operation = this.prepareTail.catch(() => {}).then(async () => {
      const result = await this.prepare({ inputPath, recipe, printer, slicerConfig,
        outputPath: path.join(cacheDir, `${cacheKey}.gcode.3mf`) });
      const immutable = path.join(directory, 'prepared.gcode.3mf');
      fs.copyFileSync(result.filePath, immutable, fs.constants.COPYFILE_EXCL);
      const actual = crypto.createHash('sha256');
      for await (const chunk of fs.createReadStream(immutable)) actual.update(chunk);
      if (actual.digest('hex') !== result.sha256) throw new Error('The prepared plate changed before dispatch.');
      return { ...result, filePath: immutable };
    });
    this.prepareTail = operation.then(() => {}, () => {});
    return operation;
  }
  async execute(command) {
    if (this.journal.value.commands[command.id]) {
      await this.result(command, 'unknown', 'This command already exists in the local journal. It will not be sent again.'); return;
    }
    const driver = this.drivers.get(command.printerId);
    this.journal.record(command, 'preparing');
    let issued = false;
    try {
      if (!driver || this.config.printingEnabled !== true || driver.config.developerModeConfirmed !== true) throw new Error('Enable and pair this local printer before starting work.');
      const owned = (await this.cloud.request(`${this.endpoint(command)}?workerId=${encodeURIComponent(this.workerId)}`)).command;
      if (owned.canStart === false) throw Object.assign(new Error(owned.blockReason || 'The queued print is no longer eligible.'), { code: 'FDM_START_BLOCKED' });
      const initial = await this.report(command.printerId, driver);
      driver.assertReady(initial, owned);
      if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,99}$/.test(command.runId)) throw new Error('Invalid print run identity.');
      const directory = path.join(this.config.stateDir, command.runId);
      fs.mkdirSync(directory, { mode: 0o700 });
      if (!/\.3mf$/i.test(command.recipe.sourceFileName)) throw new Error('Save an oriented 3MF or sliced .gcode.3mf recipe in Bambu Studio first.');
      const inputPath = path.join(directory, 'source.3mf');
      await this.cloud.download(`${this.endpoint(command, '/file')}?workerId=${encodeURIComponent(this.workerId)}`, inputPath);
      if (this.config.slicer?.nativeSlicingEnabled !== true) {
        const source = await this.inspect(inputPath, { plateIndex: command.recipe.plateIndex,
          pythonExecutable: this.config.slicer?.pythonExecutable || 'python3' });
        if (!source.hasGcode) throw Object.assign(new Error('This recipe needs slicing. Configure a verified offline slicer before starting an unsliced 3MF.'), { code: 'FDM_NATIVE_DISABLED' });
      }
      const prepared = await this.preparePlate({ inputPath, directory,
        recipe: command.recipe, printer: { ...owned.printer, ...driver.config, ...initial },
        slicerConfig: { ...this.config.slicer, ...driver.config.slicer } });
      const remoteName = `airtac-${command.runId}.gcode.3mf`;
      const payload = buildStartCommand({ printer: driver.config, recipe: command.recipe, runId: command.runId,
        platePath: prepared.platePath, remoteName, filamentCount: prepared.filamentCount,
        allFilamentsBlackPla: prepared.allFilamentsBlackPla });
      await driver.upload(prepared.filePath, remoteName);
      const latest = await this.report(command.printerId, driver);
      const validation = await this.cloud.request(this.endpoint(command, '/validate'), { workerId: this.workerId });
      driver.assertReady(latest, validation.command);
      if (this.config.printingEnabled !== true || driver.config.developerModeConfirmed !== true) throw new Error('Local printing was disabled during preparation.');
      this.journal.record(command, 'start_intent', { sha256: prepared.sha256, profileFingerprint: prepared.profileFingerprint });
      issued = true; // Any failure from here is ambiguous; NEVER retry the LAN send.
      await driver.start(payload);
      this.journal.record(command, 'sent');
      await this.result(command, 'sent');
      const after = await this.report(command.printerId, driver);
      if (after.jobKey === command.runId && ['printing', 'paused', 'finished', 'failed'].includes(after.state)) {
        this.journal.record(command, 'observed');
      } else {
        this.journal.record(command, 'unknown');
        await this.result(command, 'unknown', 'The printer has not confirmed the requested job. Check it before continuing.');
      }
    } catch (error) {
      const state = issued ? 'unknown' : 'failed';
      // Drivers expose deliberate operator messages, never credentials or raw MQTT payloads.
      const message = issued ? 'Print start could not be confirmed. Check the printer; this command will not be resent.'
        : /^FDM_[A-Z_]+$/.test(error.code || '') ? String(error.message).slice(0, 500)
          : 'Preparation or printer checks failed before starting. Review the local bridge status and recipe.';
      this.journal.record(command, state, { error: message });
      try { await this.result(command, state, message); } catch (_) { /* Persisted journal is recovered without resending. */ }
      this.log(`${command.printerId}: ${message}`);
      this.lastError = { printerId: command.printerId, message: error.message };
    }
  }
  async tick() {
    if (this.busy) return;
    this.busy = true;
    try {
      await Promise.allSettled([...this.drivers].map(([id, driver]) => this.report(id, driver)));
      if (this.config.printingEnabled !== true) return;
      if (this.inFlight.size >= this.drivers.size) return;
      const { command } = await this.cloud.request('/api/fdm/bridge/commands/claim', { workerId: this.workerId });
      if (command) {
        if (this.inFlight.has(command.printerId)) {
          await this.result(command, 'failed', 'This printer already has a local preparation in progress. Confirm its bed again.');
          return;
        }
        const task = this.execute(command);
        this.inFlight.set(command.printerId, task);
        task.catch(() => this.log('Local preparation stopped. Check the journal before retrying.'))
          .finally(() => this.inFlight.delete(command.printerId));
      }
    } finally { this.busy = false; }
  }
}
async function main(configFile) {
  const config = privateJson(path.resolve(configFile));
  if (!path.isAbsolute(config.stateDir || '')) throw new Error('Configure an absolute, private bridge state directory.');
  // Acquire exclusivity before even reading or rewriting the durable journal.
  const releaseLock = acquireBridgeLock(config.stateDir);
  const drivers = new Map();
  const cleanup = () => { for (const driver of drivers.values()) driver.close(); releaseLock(); };
  process.once('exit', cleanup);
  process.once('SIGINT', () => process.exit(0)); process.once('SIGTERM', () => process.exit(0));
  try {
    const journal = new Journal(config.stateDir);
    const cloud = cloudClient(config), remote = await cloud.request('/api/fdm/bridge/config');
    if (remote.bridgeId !== config.bridgeId) throw new Error('This token belongs to another bridge.');
    for (const printer of config.printers || []) {
      const saved = remote.printers.find(item => item.id === printer.id && item.model === printer.model);
      if (!saved) throw new Error('Register the same printer ID and model in the app before connecting.');
      const driver = new BambuLanPrinter(printer); drivers.set(printer.id, driver); await driver.connect();
    }
    const bridge = new FdmBridge({ config, journal, cloud, drivers });
    await bridge.recover();
    const reporting = new Set();
    const monitor = setInterval(() => {
      for (const [id, driver] of drivers) {
        if (reporting.has(id)) continue;
        reporting.add(id);
        bridge.report(id, driver).catch(() => {}).finally(() => reporting.delete(id));
      }
    }, 15000);
    process.once('exit', () => clearInterval(monitor));
    console.log(`FDM bridge connected. Printing ${config.printingEnabled ? 'enabled for explicit Clear & Next requests' : 'disabled; status checks only'}.`);
    while (true) {
      try { await bridge.tick(); } catch (_) { console.log('FDM app connection unavailable; no new print was started.'); }
      await new Promise(resolve => setTimeout(resolve, 5000));
    }
  } catch (error) { cleanup(); throw error; }
}
if (require.main === module) main(process.argv[2] || '').catch(error => { console.error(error.message); process.exitCode = 1; });
module.exports = { Journal, FdmBridge, cloudClient, privateJson, atomicJson, acquireBridgeLock };
