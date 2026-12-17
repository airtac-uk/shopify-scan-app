'use strict';
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { pipeline } = require('node:stream/promises');
const { Readable, Transform } = require('node:stream');
const { BambuLanPrinter, buildStartCommand, printerFileName } = require('./bambuLan');
const { prepareFdmFile, inspectFdmArchive, getFdmFilamentDefinitions, isFdmFilamentUsageCompatible } = require('../../backend/fdmSlicer');
const { resolveConnections } = require('./connections');
const { createPrinterController } = require('./controller');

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
      runId: command.runId, printerId: command.printerId, dispatchMode: command.recipe?.dispatchMode || command.dispatchMode || null,
      phase, ...extra, updatedAt: new Date().toISOString() };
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
  if (base.protocol !== 'https:' && !(base.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(base.hostname))) {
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
  constructor({ config, journal, cloud, drivers, prepare = prepareFdmFile, inspect = inspectFdmArchive, log = console.log,
    controller = null, appId = 'production', appName = 'Production', preparation = null,
    now = Date.now, wait = ms => new Promise(resolve => setTimeout(resolve, ms)) }) {
    Object.assign(this, { config, journal, cloud, drivers, prepare, inspect, log, controller, appId, appName });
    this.now = now; this.wait = wait;
    const timeout = Number(config.startConfirmationTimeoutMs);
    this.startConfirmationTimeoutMs = Number.isSafeInteger(timeout) && timeout >= 10000 && timeout <= 600000 ? timeout : 180000;
    this.workerId = journal.value.workerId; this.busy = false;
    this.inFlight = new Map();
    this.preparation = preparation || { tail: Promise.resolve() };
  }
  endpoint(command, suffix = '') { return `/api/fdm/bridge/commands/${encodeURIComponent(command.id)}${suffix}`; }
  async result(command, status, error, extra = {}) {
    return this.cloud.request(this.endpoint(command, '/result'), { workerId: this.workerId, status,
      jobKey: command.runId, error, ...extra });
  }
  startConfirmationWindow() {
    const started = this.now();
    return { confirmationStartedAt: new Date(started).toISOString(),
      confirmationDeadlineAt: new Date(started + this.startConfirmationTimeoutMs).toISOString() };
  }
  async waitForPrintStart(command, saved) {
    const driver = this.drivers.get(command.printerId);
    const deadline = Date.parse(saved?.confirmationDeadlineAt);
    let message = 'The printer has not confirmed this job within the waiting period. Check the printer before continuing; Start will not be sent again.';
    // The window is fixed by the durable start intent. Reconnects, duplicate
    // acknowledgements and status polls must never give it another full window.
    if (driver && Number.isFinite(deadline)) {
      while (this.now() <= deadline) {
        try {
          const after = await this.report(command.printerId, driver, Math.min(10000, Math.max(1, deadline - this.now())));
          const active = ['printing', 'paused', 'finished', 'failed'].includes(after.state);
          if (after.jobKey === command.runId && active) {
            this.journal.record(command, 'observed', { error: null });
            if (this.lastError?.printerId === command.printerId) this.lastError = null;
            return { confirmed: true, state: after.state };
          }
          const key = after.jobKey;
          const pendingIdentity = !key || key === command.clearanceJobKey
            || /(?:^|[\\/])Metadata[\\/]plate_\d+\.gcode$/i.test(key);
          if (active && !pendingIdentity) {
            message = 'The printer reported a different job. Check the printer before continuing; Start will not be sent again.';
            break;
          }
        } catch (_) {
          // A missed status frame or app reconnect during printer preparation
          // is not a failed start. Keep observing without publishing Start.
        }
        const remaining = deadline - this.now();
        if (remaining <= 0) break;
        await this.wait(Math.min(2000, remaining));
      }
    }
    this.journal.record(command, 'unknown', { error: message });
    try { await this.result(command, 'unknown', message); } catch (_) { /* Later status can still confirm this exact job. */ }
    this.lastError = { printerId: command.printerId, message };
    this.log(`${command.printerId}: ${message}`);
    return { confirmed: false };
  }
  async startAndConfirm(command, driver, payload, window) {
    try { await driver.start(payload); }
    catch (_) { /* MQTT delivery can be ambiguous. Observe; never resend. */ }
    this.journal.record(command, 'sent', window);
    try { await this.result(command, 'sent', undefined, { confirmationTimeoutMs: this.startConfirmationTimeoutMs }); }
    catch (_) { /* Durable intent and telemetry survive a missed app acknowledgement. */ }
    return this.waitForPrintStart(command, window);
  }
  async recover() {
    await this.cloud.request('/api/fdm/bridge/restart', { workerId: this.workerId });
    const result = await this.cloud.request(`/api/fdm/bridge/commands?workerId=${encodeURIComponent(this.workerId)}`);
    for (const command of result.commands) {
      if (['running', 'paused'].includes(command.run?.state)) continue;
      const saved = this.journal.value.commands[command.id], phase = saved?.phase;
      const driver = this.drivers.get(command.printerId);
      const confirmation = saved?.confirmationDeadlineAt ? saved : command.run;
      const deadline = Date.parse(confirmation?.confirmationDeadlineAt);
      if (driver && ['start_intent', 'sent'].includes(phase) && Number.isFinite(deadline)
        && deadline > this.now() && deadline - this.now() <= 600000 && !this.inFlight.has(command.printerId)) {
        const task = this.waitForPrintStart(command, confirmation)
          .catch(() => this.log('Printer confirmation is pending. Check its status before continuing.'))
          .finally(() => this.inFlight.delete(command.printerId));
        this.inFlight.set(command.printerId, task);
        continue;
      }
      const owner = this.controller && driver ? this.controller.getOwnership({ printerId: driver.config.serial }) : null;
      const ownUpload = owner?.appId === this.appId && owner.commandId === command.id && owner.runId === command.runId;
      if (command.recipe?.dispatchMode === 'printer_screen' && (phase === 'uploaded' || command.run?.state === 'awaiting_start'
        || ownUpload && owner.phase === 'uploaded')) {
        const fileName = saved?.fileName || command.fileName || command.run?.uploadedFileName || printerFileName(command);
        if (this.controller && driver && !owner) {
          const lease = this.controller.acquire({ printerId: driver.config.serial, appId: this.appId, label: this.appName,
            commandId: command.id, runId: command.runId });
          this.controller.markUploadIntent(lease); this.controller.markUploaded(lease);
        }
        this.journal.record(command, 'uploaded', { fileName });
        await this.result(command, 'uploaded', undefined, { fileName });
        continue;
      }
      if (command.recipe?.dispatchMode === 'printer_screen' && (phase === 'upload_intent' || ownUpload && owner.phase === 'upload_intent')) {
        this.journal.record(command, 'unknown');
        await this.result(command, 'unknown', 'File transfer was interrupted. Check the reserved file on the printer; it will not be sent again.');
        continue;
      }
      const state = phase === 'preparing' ? 'failed' : 'unknown';
      this.journal.record(command, state);
      if (state === 'failed' && this.controller && driver) {
        const lease = this.controller.getOwnership({ printerId: driver.config.serial });
        if (lease?.appId === this.appId && lease.commandId === command.id && lease.runId === command.runId && lease.phase === 'preparing') {
          this.controller.releaseBeforeStart(lease);
        }
      }
      await this.result(command, state, state === 'failed'
        ? 'The bridge stopped during preparation, before any print start was attempted. Confirm the bed again.'
        : 'The local bridge restarted during this print request. Check the printer before continuing.');
    }
  }
  async report(printerId, driver, timeoutMs) {
    const status = await driver.freshStatus(timeoutMs);
    const uploaded = Object.values(this.journal.value.commands).filter(entry => entry.printerId === printerId
      && entry.dispatchMode === 'printer_screen' && entry.phase === 'uploaded').sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)))[0];
    if (uploaded) {
      try {
        const { command } = await this.cloud.request(`/api/fdm/bridge/commands/${encodeURIComponent(uploaded.commandId)}?workerId=${encodeURIComponent(this.workerId)}`);
        if (command?.id === uploaded.commandId && command.printerId === printerId && command.run?.id === uploaded.runId
          && command.recipe?.dispatchMode === 'printer_screen'
          && ['claimed', 'unknown'].includes(command.run.state)) {
          await this.result(command, 'uploaded', undefined, { fileName: uploaded.fileName });
        }
      } catch (_) { /* A verified local receipt is retried without transferring or starting the file again. */ }
    }
    if (this.controller) {
      const owner = this.controller.getOwnership({ printerId: driver.config.serial });
      if (owner?.appId === this.appId) {
        try {
          const { command } = await this.cloud.request(`/api/fdm/bridge/commands/${encodeURIComponent(owner.commandId)}?workerId=${encodeURIComponent(this.workerId)}`);
          if (command?.id === owner.commandId && command.printerId === printerId && command.run?.id === owner.runId) {
            const reconciliation = await this.controller.reconcile({ ...owner, cloudRun: command.run, physicalStatus: status });
            if (reconciliation.released) this.journal.record(command, 'cleared');
          }
        } catch (_) { /* Unknown or unreachable ownership never releases a printer. */ }
      }
    }
    const control = this.controller?.get({ printerId: driver.config.serial, appId: this.appId }) || {};
    await this.cloud.request(`/api/fdm/bridge/printers/${encodeURIComponent(printerId)}/status`, {
      status: { ...status, ...control,
        ...(typeof driver.client?.connected === 'boolean' ? { lanConnected: driver.client.connected } : {}),
        developerModeConfirmed: driver.config.developerModeConfirmed === true,
        printingEnabled: this.config.printingEnabled === true,
        uploadEnabled: this.config.uploadEnabled === true && control.controllerAvailable !== false,
        dispatchEnabled: this.config.printingEnabled === true
        && driver.config.developerModeConfirmed === true && control.controllerAvailable !== false },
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
    const operation = this.preparation.tail.catch(() => {}).then(async () => {
      const result = await this.prepare({ inputPath, recipe, printer, slicerConfig,
        outputPath: path.join(cacheDir, `${cacheKey}.gcode.3mf`) });
      const immutable = path.join(directory, 'prepared.gcode.3mf');
      fs.copyFileSync(result.filePath, immutable, fs.constants.COPYFILE_EXCL);
      const actual = crypto.createHash('sha256');
      for await (const chunk of fs.createReadStream(immutable)) actual.update(chunk);
      if (actual.digest('hex') !== result.sha256) throw new Error('The prepared plate changed before dispatch.');
      return { ...result, filePath: immutable };
    });
    this.preparation.tail = operation.then(() => {}, () => {});
    return operation;
  }
  async execute(command) {
    if (command.startUploaded === true || command.recipe?.startUploaded === true) {
      const saved = this.journal.value.commands[command.id];
      if (saved?.phase !== 'uploaded') {
        await this.result(command, 'unknown', 'This uploaded file has no unused local handoff receipt. Check the printer; no start was sent.');
        return;
      }
      await this.startUploaded(command, saved); return;
    }
    if (this.journal.value.commands[command.id]) {
      const saved = this.journal.value.commands[command.id];
      if (command.recipe?.dispatchMode === 'printer_screen' && saved.phase === 'uploaded') {
        await this.result(command, 'uploaded', undefined, { fileName: saved.fileName }); return;
      }
      await this.result(command, 'unknown', 'This command already exists in the local journal. It will not be sent again.'); return;
    }
    const printerScreen = command.recipe?.dispatchMode === 'printer_screen';
    const driver = this.drivers.get(command.printerId);
    this.journal.record(command, 'preparing');
    let issued = false, lease = null, uploadIntent = false, uploaded = false, remoteName = null;
    try {
      if (!driver || (printerScreen ? this.config.uploadEnabled !== true
        : this.config.printingEnabled !== true || driver.config.developerModeConfirmed !== true)) throw new Error('Enable and pair this local printer before starting work.');
      if (this.controller) {
        const previous = this.controller.getOwnership({ printerId: driver.config.serial });
        if (previous?.appId === this.appId && (previous.commandId !== command.id || previous.runId !== command.runId)) {
          // Clear & Next can commit between tick's status report and command
          // claim. Reconcile this app's prior lease against its exact cleared
          // cloud run and fresh stopped telemetry before acquiring the next.
          await this.report(command.printerId, driver);
        }
        lease = this.controller.acquire({ printerId: driver.config.serial, appId: this.appId, label: this.appName,
          commandId: command.id, runId: command.runId });
        if (!lease.acquired) throw Object.assign(new Error('This printer is reserved by another request. Check its controller owner and confirm the bed again.'), { code: 'FDM_CONTROLLER_BUSY' });
      }
      const owned = (await this.cloud.request(`${this.endpoint(command)}?workerId=${encodeURIComponent(this.workerId)}`)).command;
      if (owned.canStart === false) throw Object.assign(new Error(owned.blockReason || 'The queued print is no longer eligible.'), { code: 'FDM_START_BLOCKED' });
      if ((owned.recipe?.dispatchMode === 'printer_screen') !== printerScreen) throw Object.assign(new Error('The reviewed file dispatch mode changed.'), { code: 'FDM_START_BLOCKED' });
      const initial = await this.report(command.printerId, driver);
      if (printerScreen) driver.assertUploadReady(initial, owned); else driver.assertReady(initial, owned);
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
      remoteName = printerScreen ? printerFileName(command) : `airtac-${command.runId}.gcode.3mf`;
      if (printerScreen) {
        if (prepared.sourceSha256 !== command.recipe.sourceSha256?.toLowerCase()
          || prepared.filamentCount !== command.recipe.filamentDefinitions?.length) {
          throw Object.assign(new Error('The prepared file does not match the inspected source and filament count.'), { code: 'FDM_SOURCE_CHANGED' });
        }
        const latest = await this.report(command.printerId, driver);
        const validation = await this.cloud.request(this.endpoint(command, '/validate'), { workerId: this.workerId });
        driver.assertUploadReady(latest, validation.command);
        if (this.config.uploadEnabled !== true) throw Object.assign(new Error('File uploads were disabled during preparation.'), { code: 'FDM_UPLOAD_BLOCKED' });
        if (lease) this.controller.markUploadIntent(lease);
        this.journal.record(command, 'upload_intent', { fileName: remoteName, sha256: prepared.sha256, profileFingerprint: prepared.profileFingerprint,
          sourceSha256: prepared.sourceSha256, platePath: prepared.platePath, filamentCount: prepared.filamentCount });
        uploadIntent = true;
        await driver.upload(prepared.filePath, remoteName);
        uploaded = true;
        if (lease) this.controller.markUploaded(lease);
        this.journal.record(command, 'uploaded', { fileName: remoteName });
        await this.result(command, 'uploaded', undefined, { fileName: remoteName });
        await this.report(command.printerId, driver);
        return;
      }
      const payload = buildStartCommand({ printer: driver.config, recipe: command.recipe, runId: command.runId,
        platePath: prepared.platePath, remoteName, filamentCount: prepared.filamentCount,
        allFilamentsBlackPla: prepared.allFilamentsBlackPla,
        allFilamentsSingleColourPla: prepared.allFilamentsSingleColourPla, sourceSha256: prepared.sourceSha256 });
      // Preparation can take minutes. Recheck the explicitly mapped feed before
      // uploading as well as immediately before the single LAN start attempt.
      driver.assertReady(await this.report(command.printerId, driver), owned);
      await driver.upload(prepared.filePath, remoteName);
      const latest = await this.report(command.printerId, driver);
      const validation = await this.cloud.request(this.endpoint(command, '/validate'), { workerId: this.workerId });
      driver.assertReady(latest, validation.command);
      if (this.config.printingEnabled !== true || driver.config.developerModeConfirmed !== true) throw new Error('Local printing was disabled during preparation.');
      if (lease) this.controller.markStartIntent(lease);
      const confirmation = this.startConfirmationWindow();
      this.journal.record(command, 'start_intent', { sha256: prepared.sha256, profileFingerprint: prepared.profileFingerprint, ...confirmation });
      issued = true; // Any failure from here is ambiguous; NEVER retry the LAN send.
      await this.startAndConfirm(command, driver, payload, confirmation);
    } catch (error) {
      if (printerScreen && uploadIntent) {
        const phase = uploaded ? 'uploaded' : 'unknown';
        const message = uploaded ? 'File uploaded. Choose its filaments and press Start on the printer touchscreen. The app acknowledgement is pending.'
          : 'File transfer could not be confirmed. Check the reserved file on the printer; it will not be sent again.';
        this.journal.record(command, phase, { fileName: remoteName, error: message });
        try { await this.result(command, phase, message, uploaded ? { fileName: remoteName } : {}); } catch (_) { /* Durable handoff retains ownership and is reconciled later. */ }
        this.log(`${command.printerId}: ${message}`); this.lastError = { printerId: command.printerId, message: error.message };
        return;
      }
      if (!issued && lease?.acquired) {
        try { this.controller.releaseBeforeStart(lease); } catch (_) { /* A recorded start keeps its ownership until reconciled. */ }
      }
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
  async startUploaded(command, saved) {
    const driver = this.drivers.get(command.printerId);
    let issued = false;
    try {
      if (!driver || this.config.printingEnabled !== true || driver.config.developerModeConfirmed !== true) {
        throw Object.assign(new Error('Enable the paired local printer before starting its uploaded file.'), { code: 'FDM_START_BLOCKED' });
      }
      if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,99}$/.test(command.runId)
        || saved.runId !== command.runId || saved.printerId !== command.printerId
        || !command.fileName || command.fileName !== saved.fileName || !/^[a-f0-9]{64}$/i.test(saved.sha256 || '')) {
        throw Object.assign(new Error('The uploaded file receipt does not match this print request.'), { code: 'FDM_SOURCE_CHANGED' });
      }
      const owner = this.controller?.getOwnership({ printerId: driver.config.serial });
      if (!owner || owner.appId !== this.appId || owner.commandId !== command.id || owner.runId !== command.runId || owner.phase !== 'uploaded') {
        throw Object.assign(new Error('This request no longer owns the uploaded file on this printer.'), { code: 'FDM_CONTROLLER_NOT_OWNER' });
      }
      const owned = (await this.cloud.request(`${this.endpoint(command)}?workerId=${encodeURIComponent(this.workerId)}`)).command;
      if (owned.canStart === false || !(owned.startUploaded === true || owned.recipe?.startUploaded === true)
        || owned.fileName !== command.fileName || owned.recipe?.dispatchMode !== 'lan_start') {
        throw Object.assign(new Error(owned.blockReason || 'The uploaded-file start request changed.'), { code: 'FDM_START_BLOCKED' });
      }
      driver.assertReady(await this.report(command.printerId, driver), owned);
      const directory = path.join(this.config.stateDir, command.runId);
      const sourcePath = path.join(directory, 'source.3mf'), preparedPath = path.join(directory, 'prepared.gcode.3mf');
      const hash = async file => {
        const stat = fs.lstatSync(file);
        if (!stat.isFile() || stat.isSymbolicLink()) throw Object.assign(new Error('A saved print file changed.'), { code: 'FDM_SOURCE_CHANGED' });
        const value = crypto.createHash('sha256');
        for await (const chunk of fs.createReadStream(file)) value.update(chunk);
        return value.digest('hex');
      };
      const sourceSha256 = await hash(sourcePath);
      if (sourceSha256 !== owned.recipe.sourceSha256?.toLowerCase() || await hash(preparedPath) !== saved.sha256.toLowerCase()) {
        throw Object.assign(new Error('The saved source or prepared file changed after upload.'), { code: 'FDM_SOURCE_CHANGED' });
      }
      const inspectionOptions = { plateIndex: owned.recipe.plateIndex,
        pythonExecutable: this.config.slicer?.pythonExecutable || 'python3' };
      const [source, prepared] = await Promise.all([this.inspect(sourcePath, inspectionOptions), this.inspect(preparedPath, inspectionOptions)]);
      const definitions = getFdmFilamentDefinitions(source), declared = owned.recipe.filamentDefinitions;
      if (!Array.isArray(declared) || definitions.length !== declared.length || definitions.some((actual, index) => {
        const expected = declared[index];
        return !expected || actual.filamentIndex !== expected.filamentIndex || actual.material !== expected.material
          || !isFdmFilamentUsageCompatible(expected.used, actual.used) || (actual.colourHex || null) !== (expected.colourHex || null)
          || (actual.extruder ?? null) !== (expected.extruder ?? null);
      })) throw Object.assign(new Error('The uploaded source filament definitions changed.'), { code: 'FDM_SOURCE_CHANGED' });
      const preparedDefinitions = getFdmFilamentDefinitions(prepared);
      if (!prepared.hasGcode || preparedDefinitions.length !== definitions.length || preparedDefinitions.some(entry => entry.material !== 'PLA')) {
        throw Object.assign(new Error('The saved uploaded file is not the expected sliced PLA plate.'), { code: 'FDM_SOURCE_CHANGED' });
      }
      await driver.verifyUploadedFile(preparedPath, command.fileName);
      const payload = buildStartCommand({ printer: driver.config, recipe: owned.recipe, runId: command.runId,
        platePath: prepared.platePath, remoteName: command.fileName, filamentCount: preparedDefinitions.length, sourceSha256 });
      const latest = await this.report(command.printerId, driver);
      const validation = await this.cloud.request(this.endpoint(command, '/validate'), { workerId: this.workerId });
      driver.assertReady(latest, validation.command);
      if (this.config.printingEnabled !== true || driver.config.developerModeConfirmed !== true) {
        throw Object.assign(new Error('Local printing was disabled before the uploaded-file start.'), { code: 'FDM_START_BLOCKED' });
      }
      this.controller.markStartIntent(owner);
      const confirmation = this.startConfirmationWindow();
      this.journal.record(command, 'start_intent', { fileName: command.fileName, ...confirmation });
      issued = true;
      await this.startAndConfirm(command, driver, payload, confirmation);
    } catch (error) {
      const state = issued ? 'unknown' : 'failed';
      const message = issued ? 'Print start could not be confirmed. Check the printer; this command will not be resent.'
        : /^FDM_[A-Z_]+$/.test(error.code || '') ? String(error.message).slice(0, 500)
          : 'The saved uploaded file could not be verified. No start was sent.';
      this.journal.record(command, state, { error: message });
      try { await this.result(command, state, message); } catch (_) {}
      this.log(`${command.printerId}: ${message}`); this.lastError = { printerId: command.printerId, message: error.message };
    }
  }
  async tick() {
    if (this.busy) return;
    this.busy = true;
    try {
      await Promise.allSettled([...this.drivers].map(([id, driver]) => this.report(id, driver)));
      if (this.config.printingEnabled !== true && this.config.uploadEnabled !== true) return;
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
function restoreControllerOwnership(contexts, drivers, controller) {
  const latest = new Map();
  for (const context of contexts) {
    for (const command of Object.values(context.bridge.journal.value.commands)) {
      if (!['upload_intent', 'uploaded', 'start_intent', 'sent', 'observed', 'unknown', 'cleared'].includes(command.phase)) continue;
      const driver = drivers.get(command.printerId);
      if (!driver) throw new Error('An unresolved printer journal refers to an unpaired printer. Check its state before changing pairing.');
      const current = latest.get(driver.config.serial);
      if (!current || String(command.updatedAt) > String(current.command.updatedAt)) {
        latest.set(driver.config.serial, { context, command });
      }
    }
  }
  for (const [serial, { context, command }] of latest) {
    if (controller.getOwnership({ printerId: serial })) continue;
    if (command.phase === 'cleared') continue;
    const lease = controller.acquire({ printerId: serial, appId: context.connection.id, label: context.connection.name,
      commandId: command.commandId, runId: command.runId });
    if (command.dispatchMode === 'printer_screen') {
      controller.markUploadIntent(lease);
      if (['uploaded', 'observed'].includes(command.phase)) controller.markUploaded(lease);
    } else controller.markStartIntent(lease);
  }
}
async function createSharedRuntime({ config, createDriver = value => new BambuLanPrinter(value),
  createCloud = cloudClient, createJournal = directory => new Journal(directory),
  controller = null,
  log = console.log } = {}) {
  const connections = resolveConnections(config), drivers = new Map(), serials = new Set(), preparation = { tail: Promise.resolve() };
  controller ||= createPrinterController({ directory: path.join(config.stateDir, 'controller') });
  try {
    for (const printer of config.printers || []) {
      if (!printer.id || !printer.serial || drivers.has(printer.id) || serials.has(printer.serial.toUpperCase())) {
        throw new Error('Every paired physical printer needs one distinct ID and serial.');
      }
      const driver = createDriver(printer); drivers.set(printer.id, driver); serials.add(printer.serial.toUpperCase());
      await driver.connect();
    }
    const contexts = connections.map(connection => {
      const bridge = new FdmBridge({ config: { ...config, ...connection }, journal: createJournal(connection.stateDir),
        cloud: createCloud(connection), drivers: new Map(), controller, preparation,
        appId: connection.id, appName: connection.name, log });
      return { connection, bridge, initialized: false, busy: false };
    });
    restoreControllerOwnership(contexts, drivers, controller);
    async function pulse(context) {
      if (context.busy) return;
      context.busy = true;
      try {
        if (!context.initialized) {
          const remote = await context.bridge.cloud.request('/api/fdm/bridge/config');
          if (remote.bridgeId !== context.connection.bridgeId || !Array.isArray(remote.printers)) throw new Error('Bridge identity mismatch');
          context.bridge.drivers = new Map([...drivers].filter(([id, driver]) => remote.printers.some(printer => printer.id === id && printer.model === driver.config.model)));
          await context.bridge.recover();
          context.initialized = true;
          log(`${context.connection.name}: FDM bridge connected. Automatic starts ${config.printingEnabled === true ? 'enabled for explicit requests' : 'disabled'}; file uploads ${config.uploadEnabled === true ? 'enabled for operator requests' : 'disabled'}.`);
        }
        await context.bridge.tick();
      } catch (_) { log(`${context.connection.name}: FDM app connection unavailable; no new print was started.`); }
      finally { context.busy = false; }
    }
    return { drivers, contexts, controller, pulse,
      close() { for (const driver of drivers.values()) driver.close(); } };
  } catch (error) { for (const driver of drivers.values()) driver.close(); throw error; }
}
async function main(configFile) {
  const config = privateJson(path.resolve(configFile));
  if (!path.isAbsolute(config.stateDir || '')) throw new Error('Configure an absolute, private bridge state directory.');
  // Acquire exclusivity before even reading or rewriting the durable journal.
  const releaseLock = acquireBridgeLock(config.stateDir);
  let runtime, interval;
  const cleanup = () => { if (interval) clearInterval(interval); runtime?.close(); releaseLock(); };
  process.once('exit', cleanup);
  process.once('SIGINT', () => process.exit(0)); process.once('SIGTERM', () => process.exit(0));
  try {
    runtime = await createSharedRuntime({ config });
    for (const context of runtime.contexts) void runtime.pulse(context);
    interval = setInterval(() => { for (const context of runtime.contexts) void runtime.pulse(context); }, 5000);
  } catch (error) { cleanup(); throw error; }
}
if (require.main === module) main(process.argv[2] || '').catch(error => { console.error(error.message); process.exitCode = 1; });
module.exports = { Journal, FdmBridge, cloudClient, privateJson, atomicJson, acquireBridgeLock, createSharedRuntime, restoreControllerOwnership };
