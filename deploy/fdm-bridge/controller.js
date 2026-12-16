'use strict';
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const fail = (message, code = 'FDM_CONTROLLER_UNAVAILABLE') => Object.assign(new Error(message), { code });
const uid = typeof process.getuid === 'function' ? process.getuid() : null;
const safeText = (value, label, limit = 240) => {
  const result = String(value || '').trim();
  if (!result || result.length > limit || /[\x00-\x1f\x7f]/.test(result)) throw fail(`A valid ${label} is required.`, 'FDM_CONTROLLER_INVALID');
  return result;
};
const printerKey = value => safeText(value, 'physical printer identity').toUpperCase();
const validTime = value => typeof value === 'string' && Number.isFinite(Date.parse(value));
const leasePattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

function privateStat(stat, directory = false) {
  return !stat.isSymbolicLink() && (directory ? stat.isDirectory() : stat.isFile() && stat.nlink === 1)
    && (stat.mode & 0o777) === (directory ? 0o700 : 0o600) && (uid === null || stat.uid === uid);
}
function assertPath(file) {
  let current = path.resolve(file);
  while (current !== path.dirname(current)) {
    try { if (fs.lstatSync(current).isSymbolicLink()) throw fail('Printer controller paths must not use symbolic links.'); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
    current = path.dirname(current);
  }
}

function createPrinterController({ directory, now = () => new Date(), maxStatusAgeMs = 10000 } = {}) {
  if (typeof directory !== 'string' || !path.isAbsolute(directory) || !Number.isInteger(maxStatusAgeMs)
    || maxStatusAgeMs < 1 || maxStatusAgeMs > 60000 || typeof now !== 'function') {
    throw fail('Configure an absolute, private shared printer controller directory.', 'FDM_CONTROLLER_INVALID');
  }
  const root = path.resolve(directory);
  assertPath(root);
  fs.mkdirSync(root, { recursive: true, mode: 0o700 });
  function assertRoot() {
    assertPath(root);
    if (!privateStat(fs.lstatSync(root), true)) throw fail('The shared printer controller directory must be private (chmod 700).');
  }
  assertRoot();
  const time = () => {
    const value = new Date(now());
    if (!Number.isFinite(value.getTime())) throw fail('The printer controller clock is unavailable.');
    return value;
  };
  function paths(printerId) {
    const id = printerKey(printerId), hash = crypto.createHash('sha256').update(id).digest('hex');
    return { id, file: path.join(root, `${hash}.json`), lock: path.join(root, `${hash}.lock`) };
  }
  function syncDirectory() {
    const descriptor = fs.openSync(root, 'r');
    try { fs.fsyncSync(descriptor); } finally { fs.closeSync(descriptor); }
  }
  function identity(input, withLease = false) {
    const result = { printerId: printerKey(input?.printerId), appId: safeText(input?.appId, 'app identity', 500),
      commandId: safeText(input?.commandId, 'command identity'), runId: safeText(input?.runId, 'run identity') };
    if (withLease) {
      if (!leasePattern.test(input?.leaseId || '')) throw fail('Use the acquired printer controller lease.', 'FDM_CONTROLLER_INVALID');
      result.leaseId = input.leaseId;
    }
    return result;
  }
  function validRecord(record, printerId) {
    try {
      const value = identity(record, true);
      return record?.version === 1 && value.printerId === printerId && record.printerId === printerId
        && safeText(record.label, 'controller label') === record.label
        && ['preparing', 'upload_intent', 'uploaded', 'start_intent'].includes(record.phase) && validTime(record.acquiredAt) && validTime(record.updatedAt)
        && (record.phase === 'start_intent' ? validTime(record.startIntentAt) : record.startIntentAt === null)
        && (!['upload_intent', 'uploaded'].includes(record.phase) || validTime(record.uploadIntentAt))
        && (record.phase !== 'uploaded' || validTime(record.uploadedAt));
    } catch (_) { return false; }
  }
  function read(target) {
    let descriptor;
    try {
      descriptor = fs.openSync(target.file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
      const stat = fs.fstatSync(descriptor);
      if (!privateStat(stat) || stat.size < 1 || stat.size > 65536) throw fail('The saved printer controller ownership is invalid. Check the local state before continuing.');
      let value;
      try { value = JSON.parse(fs.readFileSync(descriptor, 'utf8')); }
      catch (_) { throw fail('The saved printer controller ownership is invalid. Check the local state before continuing.'); }
      if (!validRecord(value, target.id)) throw fail('The saved printer controller ownership is invalid. Check the local state before continuing.');
      return value;
    } catch (error) {
      if (descriptor === undefined && error.code === 'ENOENT') return null;
      if (/^FDM_CONTROLLER_/.test(error.code || '')) throw error;
      throw fail('The saved printer controller ownership could not be read. Check the local state before continuing.');
    } finally { if (descriptor !== undefined) fs.closeSync(descriptor); }
  }
  function write(target, value) {
    const temporary = path.join(root, `.${crypto.randomUUID()}.tmp`);
    let descriptor;
    try {
      descriptor = fs.openSync(temporary, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL
        | (fs.constants.O_NOFOLLOW || 0), 0o600);
      fs.writeFileSync(descriptor, JSON.stringify(value)); fs.fsyncSync(descriptor);
      fs.closeSync(descriptor); descriptor = undefined;
      fs.renameSync(temporary, target.file); syncDirectory();
    } finally {
      if (descriptor !== undefined) fs.closeSync(descriptor);
      try { fs.unlinkSync(temporary); } catch (error) { if (error.code !== 'ENOENT') throw error; }
    }
  }
  function locked(printerId, operation) {
    assertRoot();
    const target = paths(printerId);
    try { fs.mkdirSync(target.lock, { mode: 0o700 }); }
    catch (_) { throw fail('Another printer controller operation is unresolved. Check the local state before continuing.', 'FDM_CONTROLLER_BUSY'); }
    const lockStat = fs.lstatSync(target.lock);
    if (!privateStat(lockStat, true)) throw fail('The printer controller lock is invalid. Check the local state before continuing.');
    try { return operation(target); }
    finally {
      const current = fs.lstatSync(target.lock);
      if (!privateStat(current, true) || current.ino !== lockStat.ino || current.dev !== lockStat.dev) {
        throw fail('The printer controller lock changed. Check the local state before continuing.');
      }
      fs.rmdirSync(target.lock); syncDirectory();
    }
  }
  function same(record, expected) {
    return record && ['printerId', 'appId', 'commandId', 'runId', 'leaseId'].every(key => record[key] === expected[key]);
  }
  function status(record, appId) {
    return { controllerOwner: record?.label || null, controllerAvailable: !record || record.appId === appId };
  }
  function requireOwner(record, expected) {
    if (!same(record, expected)) throw fail('This print request does not own the physical printer controller.', 'FDM_CONTROLLER_NOT_OWNER');
  }
  function remove(target) { fs.unlinkSync(target.file); syncDirectory(); }

  return {
    get({ printerId, appId }) {
      const app = safeText(appId, 'app identity', 500);
      return locked(printerId, target => status(read(target), app));
    },
    getOwnership({ printerId }) { return locked(printerId, target => read(target)); },
    acquire(input) {
      const expected = identity(input), label = safeText(input?.label, 'controller label');
      return locked(expected.printerId, target => {
        const record = read(target);
        if (record) {
          if (record.appId !== expected.appId || record.commandId !== expected.commandId || record.runId !== expected.runId) {
            throw fail(`This printer is controlled by ${record.label}. Clear its existing run before starting another.`, 'FDM_CONTROLLER_OWNED');
          }
          if (record.phase !== 'preparing') throw fail('This file or print was already handed to the printer. It will not be sent again.', 'FDM_CONTROLLER_START_RECORDED');
          return { ...record, acquired: true, replayed: true, ...status(record, expected.appId) };
        }
        const at = time().toISOString();
        const ownership = { version: 1, ...expected, label, leaseId: crypto.randomUUID(), phase: 'preparing',
          acquiredAt: at, updatedAt: at, startIntentAt: null };
        write(target, ownership);
        return { ...ownership, acquired: true, replayed: false, ...status(ownership, expected.appId) };
      });
    },
    markStartIntent(input) {
      const expected = identity(input, true);
      return locked(expected.printerId, target => {
        const record = read(target); requireOwner(record, expected);
        if (!['preparing', 'uploaded'].includes(record.phase)) throw fail('A print start is already recorded for this request. It will not be sent again.', 'FDM_CONTROLLER_START_RECORDED');
        const at = time().toISOString();
        const ownership = { ...record, phase: 'start_intent', startIntentAt: at, updatedAt: at };
        write(target, ownership);
        return { ...ownership, ...status(ownership, expected.appId) };
      });
    },
    markUploadIntent(input) {
      const expected = identity(input, true);
      return locked(expected.printerId, target => {
        const record = read(target); requireOwner(record, expected);
        if (record.phase !== 'preparing') throw fail('This file or print was already handed to the printer. It will not be sent again.', 'FDM_CONTROLLER_START_RECORDED');
        const at = time().toISOString();
        const ownership = { ...record, phase: 'upload_intent', uploadIntentAt: at, updatedAt: at };
        write(target, ownership); return { ...ownership, ...status(ownership, expected.appId) };
      });
    },
    markUploaded(input) {
      const expected = identity(input, true);
      return locked(expected.printerId, target => {
        const record = read(target); requireOwner(record, expected);
        if (record.phase === 'uploaded') return { ...record, ...status(record, expected.appId) };
        if (record.phase !== 'upload_intent') throw fail('Record file-transfer intent before handing the file to the printer.', 'FDM_CONTROLLER_INVALID');
        const at = time().toISOString();
        const ownership = { ...record, phase: 'uploaded', uploadedAt: at, updatedAt: at };
        write(target, ownership); return { ...ownership, ...status(ownership, expected.appId) };
      });
    },
    releaseBeforeStart(input) {
      const expected = identity(input, true);
      return locked(expected.printerId, target => {
        const record = read(target);
        if (!record) return { released: false, ...status(null, expected.appId) };
        requireOwner(record, expected);
        if (record.phase !== 'preparing') throw fail('A recorded print start cannot be released as a preparation failure.', 'FDM_CONTROLLER_START_RECORDED');
        remove(target); return { released: true, ...status(null, expected.appId) };
      });
    },
    async reconcile(input) {
      const expected = identity(input, true);
      return locked(expected.printerId, target => {
        const record = read(target);
        if (!record) return { released: false, ...status(null, expected.appId) };
        requireOwner(record, expected);
        const run = input.cloudRun, physical = input.physicalStatus;
        const age = time().getTime() - Date.parse(physical?.observedAt);
        const cleared = run?.id === record.runId && run.state === 'cleared' && validTime(run.clearedAt);
        const idle = ['idle', 'finished', 'failed'].includes(physical?.state) && Number.isFinite(age) && age >= 0 && age <= maxStatusAgeMs;
        if (!cleared || !idle) return { released: false, ...status(record, expected.appId) };
        remove(target); return { released: true, ...status(null, expected.appId) };
      });
    },
  };
}

module.exports = { createPrinterController };
