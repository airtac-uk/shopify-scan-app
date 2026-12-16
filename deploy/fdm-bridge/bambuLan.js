'use strict';
const crypto = require('node:crypto');
const { EventEmitter } = require('node:events');
const { Writable } = require('node:stream');

const idleStates = new Set(['idle', 'finished', 'failed']);
const runUuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
function uploadedJobKey(value) {
  const basename = String(value || '').split(/[\\/]/).at(-1);
  const match = /^airtac-(?:[A-Za-z0-9._-]{1,60}--)?([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})(?:\.gcode\.3mf)?$/i.exec(basename);
  return match ? match[1].toLowerCase() : null;
}
function printerFileName(command) {
  if (!runUuidPattern.test(command.runId || '')) throw Object.assign(new Error('A full unique run identity is required before sending this file.'), { code: 'FDM_SOURCE_CHANGED' });
  const recipe = command.recipe || {};
  const raw = recipe.sku || recipe.title || recipe.sourceFileName?.replace(/(?:\.gcode)?\.3mf$/i, '') || 'PRINT';
  const slug = String(raw).normalize('NFKD').replace(/[\u0300-\u036f]/g, '').replace(/[^A-Za-z0-9._-]+/g, '-')
    .replace(/^[._-]+|[._-]+$/g, '').slice(0, 60) || 'PRINT';
  return `airtac-${slug}--${command.runId.toLowerCase()}.gcode.3mf`;
}
function printerJobKey(report, evidence, now) {
  const fields = ['gcode_file', 'task_name', 'subtask_name'];
  // project_file starts report their subtask_name as the exact run UUID,
  // while gcode_file points to the generic extracted plate inside the archive.
  const identity = value => runUuidPattern.test(String(value || '')) ? String(value).toLowerCase() : uploadedJobKey(value);
  if (!evidence) return fields.map(field => identity(report[field])).find(Boolean)
    || report.subtask_name || report.task_name || report.gcode_file || null;
  const recent = fields.map(field => ({ value: report[field], proof: evidence.get(field) }))
    .filter(entry => freshEvidenceAt(entry.proof?.at, now));
  const newest = Math.max(0, ...recent.map(entry => entry.proof.frame));
  const current = recent.filter(entry => entry.proof.frame === newest);
  const own = [...new Set(current.map(entry => identity(entry.value)).filter(Boolean))];
  if (own.length > 1) return null;
  if (own.length === 1) return own[0];
  return current.map(entry => entry.value).find(Boolean) || null;
}
function merge(previous, value) {
  const result = { ...previous };
  for (const [key, item] of Object.entries(value || {})) {
    if (['ams', 'tray', 'vir_slot', 'vt_tray'].includes(key) && Array.isArray(item) && item.length
      && item.every(entry => entry && typeof entry === 'object' && entry.id != null)) {
      const entries = new Map((Array.isArray(previous?.[key]) ? previous[key] : []).map(entry => [String(entry.id), entry]));
      for (const entry of item) entries.set(String(entry.id), merge(entries.get(String(entry.id)) || {}, entry));
      result[key] = [...entries.values()];
    } else result[key] = item && typeof item === 'object' && !Array.isArray(item) ? merge(previous?.[key] || {}, item) : item;
  }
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
function colourHex(value) {
  const match = /^#?([0-9a-f]{6})(?:ff)?$/i.exec(String(value || '').trim());
  if (!match) return null;
  const colour = `#${match[1].toUpperCase()}`;
  return colour === '#161616' ? '#000000' : colour;
}
function expectedColour(recipe = {}) {
  const colour = recipe.colourHex == null ? null : colourHex(recipe.colourHex);
  if ((recipe.colourHex != null && (typeof recipe.colourHex !== 'string' || !/^#[0-9a-f]{6}$/i.test(recipe.colourHex)))
    || (!colour && recipe.colour && !/^black$/i.test(String(recipe.colour).trim()))) {
    throw Object.assign(new Error('Choose and verify a six-digit filament colour for this job.'), { code: 'FDM_COLOUR_REQUIRED' });
  }
  return colour || '#000000';
}
function explicitFilamentRouting(recipe) {
  if (recipe.mode == null) return null;
  if (!['single_colour', 'multi_colour'].includes(recipe.mode) || !/^[a-f0-9]{64}$/i.test(recipe.sourceSha256 || '')
    || !Array.isArray(recipe.filamentDefinitions) || !recipe.filamentDefinitions.length || recipe.filamentDefinitions.length > 16
    || recipe.filamentDefinitions.some((entry, index) => entry?.filamentIndex !== index + 1 || entry.material !== 'PLA')) {
    throw Object.assign(new Error('Inspect the source file and review every declared PLA filament before printing.'), { code: 'FDM_MAPPING_REQUIRED' });
  }
  if (recipe.mode === 'single_colour') {
    if (!singleColourApproved(recipe)) throw Object.assign(new Error('Confirm the whole plate should use one selected filament feed.'), { code: 'FDM_MAPPING_REQUIRED' });
    return null;
  }
  const routing = recipe.filamentRouting, count = recipe.filamentDefinitions.length;
  if (!Array.isArray(routing) || routing.length !== count || new Set(routing.map(entry => entry?.filamentIndex)).size !== count) {
    throw Object.assign(new Error('Map every declared file filament to its selected physical feed.'), { code: 'FDM_MAPPING_REQUIRED' });
  }
  const ordered = Array.from({ length: count }, (_, index) => routing.find(entry => entry?.filamentIndex === index + 1));
  if (ordered.some((route, index) => !route || route.material !== 'PLA' || !/^#[0-9a-f]{6}$/i.test(route.colourHex || '')
    || !Number.isInteger(route.amsId) || !Number.isInteger(route.slotId) || route.amsId < 0 || route.amsId > 255
    || route.slotId < 0 || route.slotId > 3 || route.amsId >= 128 && route.slotId !== 0
    || recipe.filamentSlots?.[index]?.amsId !== route.amsId || recipe.filamentSlots?.[index]?.slotId !== route.slotId)
    || recipe.filamentSlots?.length !== count) {
    throw Object.assign(new Error('Keep each file filament material, colour and feed mapping explicit.'), { code: 'FDM_MAPPING_REQUIRED' });
  }
  return ordered;
}
function singleColourApproved(recipe) {
  if (recipe.singleColourPlateConfirmed === true || recipe.routingSource === 'operator') return true;
  return recipe.routingSource === 'reported' && Array.isArray(recipe.filamentDefinitions)
    && recipe.filamentDefinitions.every(entry => typeof entry.used === 'boolean')
    && recipe.filamentDefinitions.filter(entry => entry.used).length === 1;
}
function reportedFeeds(report) {
  const feeds = new Map();
  const add = (amsId, slotId, tray) => {
    if (!Number.isInteger(amsId) || amsId < 0 || amsId > 255 || !Number.isInteger(slotId)
      || slotId < 0 || slotId > 3 || amsId >= 128 && slotId !== 0) return;
    feeds.set(`${amsId}:${slotId}`, { amsId, slotId, tray });
  };
  for (const unit of Array.isArray(report.ams?.ams) ? report.ams.ams : []) {
    for (const tray of Array.isArray(unit.tray) ? unit.tray : []) add(Number(unit.id), Number(tray.id), tray);
  }
  const external = report.vir_slot || report.ams?.vt_tray;
  for (const tray of Array.isArray(external) ? external : external ? [external] : []) {
    const amsId = Number(tray.id);
    if (amsId >= 254) add(amsId, 0, tray);
  }
  return [...feeds.values()].sort((a, b) => a.amsId - b.amsId || a.slotId - b.slotId);
}
function feedMaterial(value) {
  const material = String(value || '').trim().toUpperCase();
  return /^[A-Z0-9][A-Z0-9 ._-]{0,39}$/.test(material) ? material.replace(/^PLA[ _-]BASIC$/, 'PLA') : null;
}
function filamentFeedStatus(report, evidenceAt, now) {
  return reportedFeeds(report).map(({ amsId, slotId, tray }) => {
    const evidence = evidenceAt?.get(`${amsId}:${slotId}`);
    const freshMaterial = !evidenceAt || freshEvidenceAt(evidence?.materialAt, now);
    const freshColour = !evidenceAt || freshEvidenceAt(evidence?.colourAt, now);
    const material = freshMaterial ? feedMaterial(tray.tray_type) : null;
    const colour = freshColour ? colourHex(tray.tray_color) : null;
    const verified = Boolean(material && colour && freshFeedEvidence(evidence, now));
    return { amsId, slotId, material, colourHex: colour, verified,
      observedAt: verified ? new Date(Math.min(evidence.materialAt, evidence.colourAt)).toISOString() : null };
  });
}
function recordFeedEvidence(report, observedAt, evidence) {
  const record = (amsId, slotId, tray) => {
    const key = `${amsId}:${slotId}`, previous = evidence.get(key) || {};
    evidence.set(key, { ...previous,
      ...(Object.hasOwn(tray, 'tray_type') ? { materialAt: observedAt } : {}),
      ...(Object.hasOwn(tray, 'tray_color') ? { colourAt: observedAt } : {}) });
  };
  for (const { amsId, slotId, tray } of reportedFeeds(report)) record(amsId, slotId, tray);
}
function freshEvidenceAt(timestamp, now) {
  return Number.isFinite(timestamp) && timestamp > 0 && timestamp <= now && now - timestamp <= 30000;
}
function freshFeedEvidence(evidence, now) {
  return ['materialAt', 'colourAt'].every(field => freshEvidenceAt(evidence?.[field], now));
}
function normalizeStatus(report, observedAt, config, evidenceAt, now = Date.now(), jobEvidenceAt) {
  const state = { IDLE: 'idle', FINISH: 'finished', FAILED: 'failed', RUNNING: 'printing', PREPARE: 'printing',
    PAUSE: 'paused', SLICING: 'printing' }[report.gcode_state] || 'offline';
  const jobKey = printerJobKey(report, jobEvidenceAt, now);
  const status = { state, jobKey, observedAt, progress: Number(report.mc_percent) || 0,
    remainingSeconds: Math.max(0, Number(report.mc_remaining_time) || 0) * 60 };
  const observedNozzles = report.device?.nozzle?.info || [];
  const selectedNozzles = Array.isArray(config.extruderMapping)
    ? config.extruderMapping.map(id => observedNozzles.find(nozzle => Number(nozzle.id) === id)) : [];
  const selectedDiameter = selectedNozzles.length && selectedNozzles.every(nozzle => Number(nozzle?.diameter) === Number(selectedNozzles[0]?.diameter))
    ? selectedNozzles[0]?.diameter : undefined;
  const diameter = Number(config.model === 'H2D' ? selectedDiameter : report.nozzle_diameter);
  if (diameter > 0) status.nozzleMm = diameter;
  const feeds = filamentFeedStatus(report, evidenceAt, now);
  if (feeds.length) status.filamentFeeds = feeds;
  const selected = (config.filamentSlots || []).map(slot => feeds.find(feed => feed.amsId === slot.amsId && feed.slotId === slot.slotId));
  const selectedVerified = selected.length && selected.every(feed => feed && (!evidenceAt || feed.verified));
  if (selectedVerified && selected.every(feed => feed.material === 'PLA')) status.material = 'PLA';
  if (selectedVerified && selected[0].colourHex && selected.every(feed => feed.colourHex === selected[0].colourHex)) status.colourHex = selected[0].colourHex;
  return status;
}
function buildStartCommand({ printer, recipe, runId, platePath, remoteName, filamentCount, allFilamentsBlackPla = false,
  allFilamentsSingleColourPla = false, sourceSha256 }) {
  if (!['H2S', 'H2D', 'X1C'].includes(printer.model) || !/^[A-Za-z0-9._-]+$/.test(runId)
    || !/^Metadata\/plate_[1-9][0-9]*\.gcode$/.test(platePath) || !(remoteName === `airtac-${runId}.gcode.3mf`
      || /^[A-Za-z0-9._-]+\.gcode\.3mf$/.test(remoteName) && uploadedJobKey(remoteName) === String(runId).toLowerCase())) {
    throw new Error('Invalid printer start metadata.');
  }
  const routing = explicitFilamentRouting(recipe);
  const requiredColour = routing ? null : expectedColour(recipe);
  let slots = recipe.filamentSlots || printer.filamentSlots;
  if (!Array.isArray(slots) || !slots.length || slots.length > 16) throw new Error('Choose the loaded PLA filament slot for this printer.');
  const count = filamentCount ?? slots.length;
  if (!Number.isInteger(count) || count < 1 || count > 16) throw new Error('Verify the prepared file filament count.');
  if (recipe.mode && (count !== recipe.filamentDefinitions.length || sourceSha256 !== recipe.sourceSha256.toLowerCase())) {
    throw Object.assign(new Error('The prepared file does not match the reviewed source identity and filament count.'), { code: 'FDM_SOURCE_CHANGED' });
  }
  if (printer.model !== 'H2D' && slots.length === 1 && count > 1
    && recipe.mode !== 'multi_colour' && (recipe.mode === 'single_colour' && singleColourApproved(recipe)
      || recipe.mode == null && (allFilamentsSingleColourPla === true || allFilamentsBlackPla === true
        || requiredColour === '#000000' && printer.singleBlackFeedForAllFilaments === true))) {
    slots = Array.from({ length: count }, () => ({ ...slots[0] }));
  }
  if (slots.length !== count) throw new Error('Map every filament declared in the prepared plate to a verified feed.');
  if (slots.some(slot => !Number.isInteger(slot.amsId) || !Number.isInteger(slot.slotId) || slot.amsId < 0
    || slot.amsId > 255 || slot.slotId < 0 || slot.slotId > 3 || (slot.amsId >= 128 && slot.slotId !== 0))) {
    throw new Error('Invalid filament slot mapping.');
  }
  if (recipe.mode === 'single_colour' && slots.some(slot => slot.amsId !== slots[0].amsId || slot.slotId !== slots[0].slotId)) {
    throw Object.assign(new Error('A whole-plate single-colour job must use the one confirmed feed.'), { code: 'FDM_MAPPING_REQUIRED' });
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
    this.nozzleAt = 0; this.filamentAt = 0; this.feedEvidenceAt = new Map(); this.jobEvidenceAt = new Map();
    this.stateSequence = 0; this.reportSequence = 0;
  }
  async connect() {
    const mqtt = this.mqtt || require('mqtt');
    const config = this.config;
    if (!config.host || !/^[A-Za-z0-9]+$/.test(config.serial || '') || !config.accessCode) throw new Error('Local printer credentials are incomplete.');
    this.client = mqtt.connect({ protocol: 'mqtts', host: config.host, port: 8883,
      ...tlsOptions(config), username: 'bblp', password: config.accessCode,
      reconnectPeriod: 5000, connectTimeout: 10000, clean: true, queueQoSZero: false });
    this.client.on('error', () => this.emit('offline'));
    this.client.on('close', () => { this.lastStateAt = 0; this.nozzleAt = 0; this.filamentAt = 0; this.feedEvidenceAt.clear(); this.jobEvidenceAt.clear(); this.report = {}; this.emit('offline'); });
    this.client.on('connect', () => { this.report = {}; this.lastStateAt = 0; this.nozzleAt = 0; this.filamentAt = 0; this.feedEvidenceAt.clear(); this.jobEvidenceAt.clear(); this.client.subscribe(`device/${config.serial}/report`, { qos: 0 }, error => {
      if (!error) this.requestStatus();
    }); });
    this.client.on('message', (topic, bytes) => {
      if (topic !== `device/${config.serial}/report`) return;
      if (bytes.length > 1024 * 1024) return;
      let message;
      try { message = JSON.parse(bytes); } catch (_) { return; }
      if (!message.print) return;
      const frame = ++this.reportSequence;
      for (const field of ['gcode_file', 'task_name', 'subtask_name']) if (Object.hasOwn(message.print, field)) {
        this.jobEvidenceAt.set(field, { frame, at: Date.now() });
      }
      this.report = merge(this.report, message.print);
      if (Object.hasOwn(message.print, 'gcode_state')) { this.lastStateAt = Date.now(); this.stateSequence++; }
      if (Object.hasOwn(message.print, 'nozzle_diameter') || message.print.device?.nozzle?.info) this.nozzleAt = Date.now();
      if (message.print.vir_slot || message.print.ams?.vt_tray || message.print.ams?.ams) this.filamentAt = Date.now();
      recordFeedEvidence(message.print, Date.now(), this.feedEvidenceAt);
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
        const status = normalizeStatus(this.report, new Date(this.lastStateAt).toISOString(), this.config, this.feedEvidenceAt, Date.now(), this.jobEvidenceAt);
        if (Date.now() - this.nozzleAt > 30000) delete status.nozzleMm;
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
  async verifyUploadedFile(filePath, remoteName) {
    if (!/^airtac-[A-Za-z0-9._-]+\.gcode\.3mf$/.test(remoteName)) throw new Error('Invalid upload filename.');
    const fs = require('node:fs'), stat = fs.lstatSync(filePath);
    if (!stat.isFile() || stat.isSymbolicLink() || !stat.size) throw Object.assign(new Error('The saved prepared file is unavailable.'), { code: 'FDM_SOURCE_CHANGED' });
    const expected = crypto.createHash('sha256');
    for await (const chunk of fs.createReadStream(filePath)) expected.update(chunk);
    const ftp = this.ftp || require('basic-ftp'), client = new ftp.Client(30000);
    try {
      await client.access({ host: this.config.host, port: 990, user: 'bblp', password: this.config.accessCode,
        secure: 'implicit', secureOptions: tlsOptions(this.config) });
      if (await client.size(remoteName) !== stat.size) throw Object.assign(new Error('The uploaded printer file changed or is incomplete.'), { code: 'FDM_SOURCE_CHANGED' });
      const actual = crypto.createHash('sha256'); let bytes = 0;
      await client.downloadTo(new Writable({ write(chunk, _encoding, done) {
        bytes += chunk.length;
        if (bytes > stat.size) { done(new Error('The uploaded printer file grew during verification.')); return; }
        actual.update(chunk); done();
      } }), remoteName);
      if (bytes !== stat.size || actual.digest('hex') !== expected.digest('hex')) {
        throw Object.assign(new Error('The uploaded printer file does not match the prepared plate.'), { code: 'FDM_SOURCE_CHANGED' });
      }
      return true;
    } finally { client.close(); }
  }
  assertReady(status, command) {
    if (!idleStates.has(status.state) || Date.now() - Date.parse(status.observedAt) > 10000) throw new Error('Printer bed status changed during preparation.');
    if ((status.jobKey || null) !== (command.clearanceJobKey || null)) throw new Error('Another print has used this printer since bed clearance.');
    if (status.material !== 'PLA' || status.nozzleMm !== Number(command.recipe.nozzleMm)) throw new Error('Verify the loaded PLA and nozzle on the printer.');
    const routing = explicitFilamentRouting(command.recipe);
    const requiredColour = routing ? null : expectedColour(command.recipe);
    const slots = command.recipe.filamentSlots || this.config.filamentSlots;
    const now = Date.now();
    if (!Array.isArray(slots) || !slots.length || slots.some(slot =>
      !freshFeedEvidence(this.feedEvidenceAt?.get(`${slot.amsId}:${slot.slotId}`), now))) {
      throw Object.assign(new Error('Fresh material and colour information is required for every requested filament slot. Check the selected feed on the printer.'), { code: 'FDM_COLOUR_UNVERIFIED' });
    }
    const trays = selectedTrays(this.report, slots);
    if (!trays.length || trays.some(tray => !/^PLA$/i.test(tray?.tray_type || '') || !colourHex(tray?.tray_color))) {
      throw Object.assign(new Error('The requested filament slots do not report a verified PLA colour. Check the selected feed on the printer.'), { code: 'FDM_COLOUR_UNVERIFIED' });
    }
    const mismatch = trays.findIndex((tray, index) => colourHex(tray.tray_color) !== (routing ? colourHex(routing[index].colourHex) : requiredColour));
    if (mismatch !== -1) {
      const description = routing ? `file filament ${mismatch + 1} (${colourHex(routing[mismatch].colourHex)})`
        : `${command.recipe.colour || 'the selected colour'} (${requiredColour})`;
      throw Object.assign(new Error(`The requested filament slots do not match ${description}. Check the loaded PLA before printing.`), { code: 'FDM_COLOUR_MISMATCH' });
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
  assertUploadReady(status, command) {
    const age = Date.now() - Date.parse(status.observedAt);
    if (!idleStates.has(status.state) || !Number.isFinite(age) || age < 0 || age > 10000) {
      throw Object.assign(new Error('Check the printer is freshly idle before sending the next file.'), { code: 'FDM_UPLOAD_BLOCKED' });
    }
    if ((status.jobKey || null) !== (command.clearanceJobKey || null)) {
      throw Object.assign(new Error('Another print has used this printer since bed clearance.'), { code: 'FDM_UPLOAD_BLOCKED' });
    }
    const recipe = command.recipe || {}, models = recipe.compatibleModels || [recipe.model || command.printer?.model];
    if (!models.includes(this.config.model) || status.nozzleMm !== Number(recipe.nozzleMm)) {
      throw Object.assign(new Error('Verify this file matches the printer model and fitted nozzle.'), { code: 'FDM_UPLOAD_BLOCKED' });
    }
    if (!/^[a-f0-9]{64}$/i.test(recipe.sourceSha256 || '') || !Array.isArray(recipe.filamentDefinitions) || !recipe.filamentDefinitions.length) {
      throw Object.assign(new Error('Read this source file before sending it to the printer.'), { code: 'FDM_SOURCE_CHANGED' });
    }
    if (this.config.model === 'H2D') {
      const mapping = recipe.extruderMapping || recipe.filamentDefinitions.map(entry => entry.extruder);
      const nozzles = this.report.device?.nozzle?.info || [];
      if (mapping.length !== recipe.filamentDefinitions.length || mapping.some(id => ![0, 1].includes(id)
        || Number(nozzles.find(nozzle => Number(nozzle.id) === id)?.diameter) !== Number(recipe.nozzleMm))) {
        throw Object.assign(new Error('Verify the file’s saved H2D extruders and their fitted nozzles before sending it.'), { code: 'FDM_UPLOAD_BLOCKED' });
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
module.exports = { BambuLanPrinter, buildStartCommand, normalizeStatus, selectedTrays, isBlackPlaTray, colourHex, expectedColour,
  printerFileName, uploadedJobKey, tlsOptions, merge };
