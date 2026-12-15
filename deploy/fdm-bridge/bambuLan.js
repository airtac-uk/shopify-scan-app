'use strict';
const crypto = require('node:crypto');
const { EventEmitter } = require('node:events');

const idleStates = new Set(['idle', 'finished', 'failed']);
function merge(previous, value) {
  const result = { ...previous };
  for (const [key, item] of Object.entries(value || {})) result[key] = item && typeof item === 'object' && !Array.isArray(item)
    ? merge(previous?.[key] || {}, item) : item;
  return result;
}
function tlsOptions(printer) {
  if (!printer.certificatePem || !/^[a-f0-9]{64}$/i.test(printer.certificateSha256 || '')) throw new Error('Pair and pin this printer certificate locally first.');
  return { ca: printer.certificatePem, rejectUnauthorized: true, minVersion: 'TLSv1.2',
    allowPartialTrustChain: true, servername: printer.serial,
    checkServerIdentity(_host, cert) {
      const digest = crypto.createHash('sha256').update(cert.raw).digest('hex');
      if (digest !== printer.certificateSha256.toLowerCase() || cert.subject?.CN !== printer.serial) return new Error('The paired printer certificate or identity changed.');
    } };
}
function selectedTrays(report, slots) {
  return (slots || []).map(slot => {
    if (slot.amsId >= 254) {
      const external = report.vir_slot || report.ams?.vt_tray;
      const trays = Array.isArray(external) ? external : external ? [external] : [];
      return trays.find(tray => Number(tray.id) === slot.amsId);
    }
    const ams = report.ams?.ams?.find(unit => Number(unit.id) === slot.amsId);
    return ams?.tray?.find(tray => Number(tray.id) === slot.slotId);
  });
}
function isBlackPlaTray(tray) {
  // Bambu PLA Basic Black RFID reports #161616; untagged black commonly reports #000000.
  return /^PLA$/i.test(tray?.tray_type || '') && /^#?(?:000000|161616)(?:ff)?$/i.test(tray?.tray_color || '');
}
function normalizeStatus(report, observedAt, config) {
  const state = { IDLE: 'idle', FINISH: 'finished', FAILED: 'failed', RUNNING: 'printing', PREPARE: 'printing',
    PAUSE: 'paused', SLICING: 'printing' }[report.gcode_state] || 'offline';
  const rawJobKey = report.subtask_name || report.task_name || report.gcode_file || null;
  const ownFilename = /^(?:ftp:\/\/\/)?airtac-([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.gcode\.3mf$/i.exec(rawJobKey || '');
  const jobKey = ownFilename ? ownFilename[1] : rawJobKey;
  const status = { state, jobKey, observedAt, progress: Number(report.mc_percent) || 0,
    remainingSeconds: Math.max(0, Number(report.mc_remaining_time) || 0) * 60 };
  const observedNozzles = report.device?.nozzle?.info || [];
  const selectedNozzles = Array.isArray(config.extruderMapping)
    ? config.extruderMapping.map(id => observedNozzles.find(nozzle => Number(nozzle.id) === id)) : [];
  const selectedDiameter = selectedNozzles.length && selectedNozzles.every(nozzle => Number(nozzle?.diameter) === Number(selectedNozzles[0]?.diameter))
    ? selectedNozzles[0]?.diameter : undefined;
  const diameter = Number(config.model === 'H2D' ? selectedDiameter : report.nozzle_diameter);
  if (diameter > 0) status.nozzleMm = diameter;
  const trays = selectedTrays(report, config.filamentSlots);
  if (trays.length && trays.every(isBlackPlaTray)) status.material = 'PLA';
  return status;
}
function buildStartCommand({ printer, recipe, runId, platePath, remoteName, filamentCount, allFilamentsBlackPla = false }) {
  if (!['H2S', 'H2D', 'X1C'].includes(printer.model) || !/^[A-Za-z0-9._-]+$/.test(runId)
    || !/^Metadata\/plate_[1-9][0-9]*\.gcode$/.test(platePath) || remoteName !== `airtac-${runId}.gcode.3mf`) {
    throw new Error('Invalid printer start metadata.');
  }
  let slots = recipe.filamentSlots || printer.filamentSlots;
  if (!Array.isArray(slots) || !slots.length || slots.length > 16) throw new Error('Choose the loaded black PLA filament slot for this printer.');
  const count = filamentCount ?? slots.length;
  if (!Number.isInteger(count) || count < 1 || count > 16) throw new Error('Verify the prepared file filament count.');
  if (printer.model !== 'H2D' && slots.length === 1 && count > 1
    && (allFilamentsBlackPla === true || printer.singleBlackFeedForAllFilaments === true)) {
    slots = Array.from({ length: count }, () => ({ ...slots[0] }));
  }
  if (slots.length !== count) throw new Error('Map every filament declared in the prepared plate to a verified feed.');
  if (slots.some(slot => !Number.isInteger(slot.amsId) || !Number.isInteger(slot.slotId) || slot.amsId < 0
    || slot.amsId > 255 || slot.slotId < 0 || slot.slotId > 3 || (slot.amsId >= 128 && slot.slotId !== 0))) {
    throw new Error('Invalid filament slot mapping.');
  }
  if (printer.model === 'H2D' && (!Array.isArray(recipe.extruderMapping) || recipe.extruderMapping.length !== slots.length
    || recipe.extruderMapping.some(id => ![0, 1].includes(id)))) throw new Error('Configure every H2D extruder explicitly.');
  return { print: { sequence_id: String(Date.now()), command: 'project_file', param: platePath,
    url: `ftp:///${remoteName}`, subtask_name: runId,
    project_id: '0', profile_id: '0', task_id: '0', subtask_id: '0', bed_type: 'auto', timelapse: false,
    bed_leveling: true, flow_cali: true, vibration_cali: true, layer_inspect: true,
    use_ams: slots.some(slot => slot.amsId < 254),
    ams_mapping: slots.map(slot => slot.amsId >= 254 ? -1 : slot.amsId >= 128 ? slot.amsId : slot.amsId * 4 + slot.slotId),
    ams_mapping2: slots.map(slot => ({ ams_id: slot.amsId, slot_id: slot.slotId })),
    ...(printer.model === 'H2D' && recipe.extruderMapping ? { nozzle_mapping: [...recipe.extruderMapping] } : {}) } };
}
class BambuLanPrinter extends EventEmitter {
  constructor(config, { mqtt, ftp } = {}) {
    super(); this.config = config; this.mqtt = mqtt; this.ftp = ftp; this.report = {}; this.lastStateAt = 0;
    this.nozzleAt = 0; this.filamentAt = 0; this.stateSequence = 0;
  }
  async connect() {
    const mqtt = this.mqtt || require('mqtt');
    const config = this.config;
    if (!config.host || !/^[A-Za-z0-9]+$/.test(config.serial || '') || !config.accessCode) throw new Error('Local printer credentials are incomplete.');
    this.client = mqtt.connect({ protocol: 'mqtts', host: config.host, port: 8883,
      ...tlsOptions(config), username: 'bblp', password: config.accessCode,
      reconnectPeriod: 5000, connectTimeout: 10000, clean: true, queueQoSZero: false });
    this.client.on('error', () => this.emit('offline'));
    this.client.on('close', () => { this.lastStateAt = 0; this.nozzleAt = 0; this.filamentAt = 0; this.report = {}; this.emit('offline'); });
    this.client.on('connect', () => { this.report = {}; this.lastStateAt = 0; this.nozzleAt = 0; this.filamentAt = 0; this.client.subscribe(`device/${config.serial}/report`, { qos: 0 }, error => {
      if (!error) this.requestStatus();
    }); });
    this.client.on('message', (topic, bytes) => {
      if (topic !== `device/${config.serial}/report`) return;
      if (bytes.length > 1024 * 1024) return;
      let message;
      try { message = JSON.parse(bytes); } catch (_) { return; }
      if (!message.print) return;
      this.report = merge(this.report, message.print);
      if (Object.hasOwn(message.print, 'gcode_state')) { this.lastStateAt = Date.now(); this.stateSequence++; }
      if (Object.hasOwn(message.print, 'nozzle_diameter') || message.print.device?.nozzle?.info) this.nozzleAt = Date.now();
      if (message.print.vir_slot || message.print.ams?.vt_tray || message.print.ams?.ams) this.filamentAt = Date.now();
      this.emit('report', message.print);
    });
  }
  requestStatus() {
    if (!this.client?.connected) return;
    this.client.publish(`device/${this.config.serial}/request`, JSON.stringify({ pushing: { sequence_id: '0', command: 'pushall' } }), { qos: 0, retain: false });
  }
  async freshStatus(timeoutMs = 10000) {
    if (!this.client?.connected) throw new Error('Printer is not connected.');
    const since = this.stateSequence;
    const wait = new Promise((resolve, reject) => {
      const done = () => {
        if (this.stateSequence <= since) return;
        clearTimeout(timer); this.off('report', done);
        const status = normalizeStatus(this.report, new Date(this.lastStateAt).toISOString(), this.config);
        if (Date.now() - this.nozzleAt > 30000) delete status.nozzleMm;
        if (Date.now() - this.filamentAt > 30000) delete status.material;
        resolve(status);
      };
      const timer = setTimeout(() => { this.off('report', done); reject(new Error('Fresh printer status was not received.')); }, timeoutMs);
      this.on('report', done);
    });
    this.requestStatus(); return wait;
  }
  async upload(filePath, remoteName) {
    if (!/^airtac-[A-Za-z0-9._-]+\.gcode\.3mf$/.test(remoteName)) throw new Error('Invalid upload filename.');
    const ftp = this.ftp || require('basic-ftp'), client = new ftp.Client(30000);
    try {
      await client.access({ host: this.config.host, port: 990, user: 'bblp', password: this.config.accessCode,
        secure: 'implicit', secureOptions: tlsOptions(this.config) });
      await client.uploadFrom(filePath, remoteName);
      const size = await client.size(remoteName);
      if (size !== require('node:fs').statSync(filePath).size) throw new Error('The complete print file was not uploaded.');
    } finally { client.close(); }
  }
  assertReady(status, command) {
    if (!idleStates.has(status.state) || Date.now() - Date.parse(status.observedAt) > 10000) throw new Error('Printer bed status changed during preparation.');
    if ((status.jobKey || null) !== (command.clearanceJobKey || null)) throw new Error('Another print has used this printer since bed clearance.');
    if (status.material !== 'PLA' || status.nozzleMm !== Number(command.recipe.nozzleMm)) throw new Error('Verify the loaded black PLA and nozzle on the printer.');
    const slots = command.recipe.filamentSlots || this.config.filamentSlots;
    const trays = selectedTrays(this.report, slots);
    if (!trays.length || trays.some(tray => !isBlackPlaTray(tray))) {
      throw new Error('The requested filament slots do not report black PLA.');
    }
    if (this.config.model === 'H2D') {
      const nozzles = this.report.device?.nozzle?.info || [];
      if (!Array.isArray(command.recipe.extruderMapping) || command.recipe.extruderMapping.length !== slots.length
        || command.recipe.extruderMapping.some(id => ![0, 1].includes(id)
          || Number(nozzles.find(nozzle => Number(nozzle.id) === id)?.diameter) !== Number(command.recipe.nozzleMm))) {
        throw new Error('Fresh nozzle information must match every selected H2D extruder.');
      }
    }
  }
  async start(payload) {
    if (this.config.developerModeConfirmed !== true || !this.client?.connected) throw new Error('Confirm Developer Mode locally before printing.');
    // QoS zero, no offline queue and no retries: an uncertain send is reconciled.
    await new Promise((resolve, reject) => this.client.publish(`device/${this.config.serial}/request`, JSON.stringify(payload),
      { qos: 0, retain: false }, error => error ? reject(new Error('The print start was not confirmed.')) : resolve()));
  }
  close() { this.client?.end(true); }
}
module.exports = { BambuLanPrinter, buildStartCommand, normalizeStatus, selectedTrays, isBlackPlaTray, tlsOptions, merge };
