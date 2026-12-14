const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { normalizeShop, normalizeJobId, payloadDigest } = require('./preformWorkerStorage');

function resolveRequestDirectory(env) {
  const configured = String(env.PREFORM_WORKER_REQUEST_DIR || '').trim();
  if (configured) return path.resolve(__dirname, configured);
  const sessionDb = String(env.SESSION_DB || '').trim() || './db/sessions.db';
  if (sessionDb !== ':memory:') {
    return path.join(path.dirname(path.resolve(__dirname, sessionDb)), 'preform-worker-requests');
  }
  return path.join(__dirname, 'tmp/preform-worker-requests');
}

// This journal belongs to the main app. It remembers accepted worker requests
// until the corresponding result has been committed to the app's project store.
// No model data, settings, payloads or credentials are written here.
function createPreformWorkerRequests({ env = process.env, createJobId = crypto.randomUUID,
  now = () => new Date() } = {}) {
  const directory = resolveRequestDirectory(env);
  const dbPath = path.join(directory, 'requests.sqlite');
  let db;
  function database() {
    if (db) return db;
    try {
      fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
      if (fs.lstatSync(directory).isSymbolicLink()) throw new Error('The request directory must not be a symlink.');
      fs.chmodSync(directory, 0o700);
      try { fs.closeSync(fs.openSync(dbPath, 'wx', 0o600)); }
      catch (error) { if (error.code !== 'EEXIST') throw error; }
      if (fs.lstatSync(dbPath).isSymbolicLink() || !fs.statSync(dbPath).isFile()) {
        throw new Error('The request database must be a regular file.');
      }
      fs.chmodSync(dbPath, 0o600);
      const Database = require('better-sqlite3');
      db = new Database(dbPath, { timeout: 10000 });
      db.pragma('synchronous = FULL');
      db.transaction(() => {
        db.exec(`CREATE TABLE IF NOT EXISTS worker_requests (
          request_key TEXT PRIMARY KEY,
          job_id TEXT NOT NULL,
          created_at TEXT NOT NULL,
          channel TEXT
        )`);
        if (!db.prepare('PRAGMA table_info(worker_requests)').all().some(column => column.name === 'channel')) {
          db.exec('ALTER TABLE worker_requests ADD COLUMN channel TEXT');
        }
        db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS worker_requests_prepare_channel
          ON worker_requests (channel) WHERE channel IS NOT NULL`);
      }).immediate();
      return db;
    } catch (cause) {
      try { db?.close(); } catch {}
      db = undefined;
      const error = new Error(`Cannot open the PreForm request journal at ${directory}. Set PREFORM_WORKER_REQUEST_DIR to a writable persistent directory.`);
      error.code = 'PREFORM_REQUEST_JOURNAL_UNAVAILABLE';
      error.cause = cause;
      throw error;
    }
  }
  function receipt(row, key) {
    return { key: row.request_key, jobId: row.job_id, createdAt: row.created_at,
      resumed: true, inputChanged: row.request_key !== key };
  }
  function getOrCreate({ shop, operation, payload }) {
    if (!['prepare', 'update', 'preview'].includes(operation)) throw new Error('Invalid PreForm worker operation.');
    // Normalize exactly as a JSON HTTP request would, including omitted
    // undefined properties and Date serialization, before deriving its key.
    const snapshot = JSON.parse(JSON.stringify({ shop: normalizeShop(shop), operation, payload }));
    const key = payloadDigest(snapshot);
    // Preparation reserves the queue as a whole. Recover its original request
    // before beginning another, even if operators changed the queue or settings
    // while the main app was disconnected from its worker.
    const channel = operation === 'prepare' ? payloadDigest({ shop: snapshot.shop, operation }) : null;
    const connection = database();
    return connection.transaction(() => {
      const existing = channel
        ? connection.prepare(`SELECT * FROM worker_requests WHERE channel = ? OR request_key = ?
            ORDER BY CASE WHEN channel = ? THEN 0 ELSE 1 END LIMIT 1`).get(channel, key, channel)
        : connection.prepare('SELECT * FROM worker_requests WHERE request_key = ?').get(key);
      if (existing) {
        // Upgrade a pending request from the original journal schema when its
        // exact inputs are next seen; that schema contained no shop metadata.
        if (channel && !existing.channel) {
          connection.prepare('UPDATE worker_requests SET channel = ? WHERE request_key = ?').run(channel, existing.request_key);
        }
        return receipt(existing, key);
      }
      const jobId = normalizeJobId(createJobId());
      const createdAt = new Date(now()).toISOString();
      connection.prepare('INSERT INTO worker_requests (request_key, job_id, created_at, channel) VALUES (?, ?, ?, ?)')
        .run(key, jobId, createdAt, channel);
      return { key, jobId, createdAt, resumed: false, inputChanged: false };
    }).immediate();
  }
  function acknowledge(value) {
    if (!value || !/^[0-9a-f]{64}$/.test(value.key || '')) return false;
    let jobId;
    try { jobId = normalizeJobId(value.jobId); } catch { return false; }
    // Comparing both fields in the same SQLite statement prevents an old
    // acknowledgment from deleting a newer request with identical inputs.
    return database().prepare('DELETE FROM worker_requests WHERE request_key = ? AND job_id = ?')
      .run(value.key, jobId).changes > 0;
  }
  function close() {
    if (db) { db.close(); db = undefined; }
  }
  return { directory, dbPath, getOrCreate, acknowledge, close };
}

module.exports = { createPreformWorkerRequests, resolveRequestDirectory };
