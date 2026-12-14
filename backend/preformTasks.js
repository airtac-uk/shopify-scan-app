const crypto = require('node:crypto');

const ACTIVE = new Set(['queued', 'running', 'recovering']);
const TERMINAL = new Set(['succeeded', 'failed', 'interrupted']);
const OPERATIONS = new Set(['prepare', 'release', 'rebuild', 'repack', 'overstock', 'fill_queue', 'remove_overstock']);
const forbiddenKey = /^(?:__proto__|constructor|prototype|credentials|authorization|password|private_?key|client_?email|access_?token|refresh_?token|worker_?token|env|environment)$/i;

function taskError(message, status = 409, code = 'PREFORM_TASK_CONFLICT') {
  return Object.assign(new Error(message), { status, code });
}

function jsonSnapshot(value, { input = false } = {}) {
  let encoded;
  try { encoded = JSON.stringify(value); }
  catch (_) { throw taskError('Build task data must contain only JSON-compatible values.', 400, 'PREFORM_TASK_INVALID'); }
  if (!encoded || Buffer.byteLength(encoded) > (input ? 1024 * 1024 : 16 * 1024 * 1024)) {
    throw taskError('Build task data is invalid or too large.', 400, 'PREFORM_TASK_INVALID');
  }
  const parsed = JSON.parse(encoded);
  if (input) {
    let properties = 0;
    const inspect = (entry, depth = 0) => {
      if (depth > 50 || ++properties > 100000) throw taskError('Build selections are too complex.', 400, 'PREFORM_TASK_INVALID');
      if (entry && typeof entry === 'object') {
        for (const [key, child] of Object.entries(entry)) {
          if (forbiddenKey.test(key) || /^(?:GOOGLE_|PREFORM_)/.test(key)) {
            throw taskError('Credentials and environment settings cannot be saved in a build task.', 400, 'PREFORM_TASK_INVALID');
          }
          inspect(child, depth + 1);
        }
      }
    };
    inspect(parsed);
  }
  return parsed;
}

function stableJson(value) {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`;
  if (value && typeof value === 'object') return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${stableJson(value[key])}`).join(',')}}`;
  return JSON.stringify(value);
}

function normalizeProgress(progress, updatedAt) {
  if (!progress || typeof progress !== 'object' || Array.isArray(progress)) {
    throw taskError('A valid build progress update is required.', 400, 'PREFORM_TASK_INVALID');
  }
  const stage = String(progress.stage || 'working').trim().slice(0, 80);
  const message = String(progress.message || progress.label || 'Preparing builds').trim().slice(0, 300);
  const result = { stage, message, label: message, updatedAt };
  for (const key of ['completed', 'total']) {
    if (Number.isSafeInteger(progress[key]) && progress[key] >= 0) result[key] = progress[key];
  }
  if (result.total != null && result.completed != null && result.completed > result.total) delete result.completed;
  if (progress.unit) result.unit = String(progress.unit).trim().slice(0, 40);
  return result;
}

function createPreformTaskStore(db, { createId = crypto.randomUUID, now = () => new Date(), recentMs = 24 * 60 * 60 * 1000 } = {}) {
  db.exec(`CREATE TABLE IF NOT EXISTS preform_tasks (
    id TEXT PRIMARY KEY, shop TEXT NOT NULL, userId TEXT, operation TEXT NOT NULL, projectId TEXT,
    inputJson TEXT NOT NULL, inputDigest TEXT NOT NULL, status TEXT NOT NULL,
    progressJson TEXT NOT NULL, resultJson TEXT, errorJson TEXT, runToken TEXT,
    createdAt TEXT NOT NULL, startedAt TEXT, updatedAt TEXT NOT NULL, completedAt TEXT
  );
  CREATE UNIQUE INDEX IF NOT EXISTS idx_preform_tasks_active_shop ON preform_tasks (shop)
    WHERE status IN ('queued', 'running', 'recovering');
  CREATE INDEX IF NOT EXISTS idx_preform_tasks_shop_updated ON preform_tasks (shop, updatedAt DESC);`);

  const time = () => new Date(now()).toISOString();
  const normalizedShop = value => String(value || '').trim();
  const record = (row, includeInput = false) => {
    if (!row) return null;
    const task = { id: row.id, operation: row.operation, projectId: row.projectId, status: row.status,
      createdAt: row.createdAt, startedAt: row.startedAt, updatedAt: row.updatedAt, completedAt: row.completedAt,
      progress: JSON.parse(row.progressJson),
      result: row.resultJson == null ? null : JSON.parse(row.resultJson),
      error: row.errorJson == null ? null : JSON.parse(row.errorJson) };
    if (includeInput) Object.assign(task, { shop: row.shop, userId: row.userId,
      input: JSON.parse(row.inputJson), runToken: row.runToken });
    return task;
  };
  const find = (shop, id) => db.prepare('SELECT * FROM preform_tasks WHERE shop = ? AND id = ?').get(normalizedShop(shop), id);
  const active = shop => db.prepare("SELECT * FROM preform_tasks WHERE shop = ? AND status IN ('queued', 'running', 'recovering')").get(normalizedShop(shop));
  const conflict = row => {
    const error = taskError('Another build operation is already running. Follow its progress before starting another.');
    error.task = record(row);
    return error;
  };
  const queuedProgress = updatedAt => normalizeProgress({ stage: 'queued', message: 'Waiting to start' }, updatedAt);

  return {
    startPreformTask({ shop, userId = null, operation, projectId = null, input = {}, runToken = null }) {
      const key = normalizedShop(shop);
      if (!key || !OPERATIONS.has(operation) || !input || typeof input !== 'object' || Array.isArray(input)) {
        throw taskError('A shop, build operation and valid selections are required.', 400, 'PREFORM_TASK_INVALID');
      }
      const snapshot = jsonSnapshot(input, { input: true });
      const target = projectId == null ? null : String(projectId);
      const digest = crypto.createHash('sha256').update(stableJson({ operation, projectId: target, input: snapshot })).digest('hex');
      return db.transaction(() => {
        const existing = active(key);
        if (existing) {
          if (existing.inputDigest !== digest) throw conflict(existing);
          return { task: record(existing), created: false };
        }
        const id = String(createId());
        const timestamp = time();
        db.prepare(`INSERT INTO preform_tasks (id, shop, userId, operation, projectId, inputJson, inputDigest,
          status, progressJson, runToken, createdAt, updatedAt) VALUES (?, ?, ?, ?, ?, ?, ?, 'queued', ?, ?, ?, ?)`)
          .run(id, key, userId == null ? null : String(userId), operation, target, JSON.stringify(snapshot), digest,
            JSON.stringify(queuedProgress(timestamp)), runToken == null ? null : String(runToken), timestamp, timestamp);
        return { task: record(find(key, id)), created: true };
      }).immediate();
    },

    getPreformTask({ shop, id, includeInput = false }) {
      return record(find(shop, id), includeInput);
    },

    getCurrentPreformTask({ shop, includeInput = false }) {
      const key = normalizedShop(shop);
      const current = active(key);
      if (current) return record(current, includeInput);
      const cutoff = new Date(new Date(now()).getTime() - recentMs).toISOString();
      return record(db.prepare(`SELECT * FROM preform_tasks WHERE shop = ? AND updatedAt >= ?
        ORDER BY updatedAt DESC, rowid DESC LIMIT 1`).get(key, cutoff), includeInput);
    },

    listActivePreformTasks({ shop, includeInput = true } = {}) {
      const key = normalizedShop(shop);
      return db.prepare(`SELECT * FROM preform_tasks WHERE status IN ('queued', 'running', 'recovering')
        ${key ? 'AND shop = ?' : ''} ORDER BY createdAt, rowid`).all(...(key ? [key] : []))
        .map(row => record(row, includeInput));
    },

    updatePreformTask({ shop, id, status, progress, result, error, runToken, expectedRunToken }) {
      return db.transaction(() => {
        const current = find(shop, id);
        if (!current) return null;
        // Late worker progress or failures must never undo a committed result.
        if (TERMINAL.has(current.status)) return record(current);
        if (expectedRunToken !== undefined && current.runToken !== expectedRunToken) throw conflict(current);
        const nextStatus = status || current.status;
        if (!ACTIVE.has(nextStatus) && !TERMINAL.has(nextStatus)) {
          throw taskError('Invalid build task status.', 400, 'PREFORM_TASK_INVALID');
        }
        if (current.status !== 'queued' && nextStatus === 'queued') {
          throw taskError('A running build cannot be queued again.');
        }
        const timestamp = time();
        const startedAt = current.startedAt || (['running', 'recovering'].includes(nextStatus) ? timestamp : null);
        const nextProgress = progress === undefined ? JSON.parse(current.progressJson) : normalizeProgress(progress, timestamp);
        const nextResult = result === undefined ? current.resultJson : result == null ? null : JSON.stringify(jsonSnapshot(result));
        const nextError = error === undefined ? current.errorJson : error == null ? null : JSON.stringify(jsonSnapshot(error));
        db.prepare(`UPDATE preform_tasks SET status = ?, progressJson = ?, resultJson = ?, errorJson = ?, runToken = ?,
          startedAt = ?, updatedAt = ?, completedAt = ? WHERE shop = ? AND id = ?`)
          .run(nextStatus, JSON.stringify(nextProgress), nextResult, nextError,
            runToken === undefined ? current.runToken : runToken == null ? null : String(runToken),
            startedAt, timestamp, TERMINAL.has(nextStatus) ? timestamp : null, normalizedShop(shop), id);
        return record(find(shop, id));
      }).immediate();
    },

    recoverInterruptedPreformTasks({ shop, id } = {}) {
      const key = normalizedShop(shop);
      return db.transaction(() => {
        const rows = db.prepare(`SELECT * FROM preform_tasks WHERE status IN ('queued', 'running', 'recovering')
          ${key ? 'AND shop = ?' : ''} ${id ? 'AND id = ?' : ''}`)
          .all(...(key ? [key] : []), ...(id ? [id] : []));
        const timestamp = time();
        for (const row of rows) db.prepare(`UPDATE preform_tasks SET status = 'interrupted', completedAt = ?, updatedAt = ?,
          progressJson = ?, errorJson = ? WHERE shop = ? AND id = ?`)
          .run(timestamp, timestamp, JSON.stringify(normalizeProgress({ stage: 'interrupted', message: 'Build interrupted by an app restart' }, timestamp)),
            JSON.stringify({ code: 'PREFORM_TASK_INTERRUPTED', message: 'The app restarted before this build finished. Check saved builds before retrying.' }), row.shop, row.id);
        return rows.map(row => record(find(row.shop, row.id)));
      }).immediate();
    },

    requeuePreformTask({ shop, id, userId = null, runToken = null }) {
      return db.transaction(() => {
        const current = find(shop, id);
        if (!current) return null;
        if (current.status !== 'interrupted') throw taskError('Only an interrupted build can be resumed.');
        const existing = active(shop);
        if (existing) throw conflict(existing);
        const timestamp = time();
        db.prepare(`UPDATE preform_tasks SET status = 'queued', progressJson = ?, resultJson = NULL, errorJson = NULL,
          runToken = ?, userId = COALESCE(?, userId), startedAt = NULL, updatedAt = ?, completedAt = NULL WHERE shop = ? AND id = ?`)
          .run(JSON.stringify(queuedProgress(timestamp)), runToken == null ? null : String(runToken),
            userId == null ? null : String(userId), timestamp, normalizedShop(shop), id);
        return record(find(shop, id));
      }).immediate();
    },
  };
}

module.exports = { createPreformTaskStore };
