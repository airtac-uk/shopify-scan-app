const { AsyncLocalStorage } = require('node:async_hooks');

const context = new AsyncLocalStorage();
const labels = {
  queued: 'Waiting to start',
  starting: 'Starting build preparation',
  reconnecting: 'Reconnecting to the build worker',
  checking_files: 'Checking model files and orientations',
  downloading: 'Downloading model files',
  measuring: 'Measuring unique model files',
  estimating_fill: 'Estimating overstock capacity with native fill',
  filling: 'Filling the chamber with overstock copies',
  importing: 'Adding models to the build',
  caging: 'Creating small-part cages',
  packing: 'Packing parts into the build',
  validating: 'Checking cage collisions and clearance',
  saving: 'Saving build files',
};
const units = new Set(['files', 'models', 'cages', 'builds']);

// Only fixed stage labels and numeric counters may cross the worker boundary.
// Model paths, worker responses and arbitrary error messages are never progress.
function normalizePreformProgress(value) {
  if (!value || !Object.hasOwn(labels, value.stage)) return null;
  const result = { stage: value.stage, label: labels[value.stage], message: labels[value.stage] };
  const completed = Number(value.completed), total = Number(value.total);
  if (Number.isSafeInteger(completed) && completed >= 0 && Number.isSafeInteger(total)
    && total > 0 && completed <= total) {
    result.completed = completed;
    result.total = total;
    if (units.has(value.unit)) result.unit = value.unit;
  }
  const timestamp = new Date(value.updatedAt || Date.now());
  result.updatedAt = Number.isFinite(timestamp.getTime()) ? timestamp.toISOString() : new Date().toISOString();
  return result;
}

function notifyPreformProgress(onProgress, value) {
  const progress = normalizePreformProgress(value);
  if (!progress || typeof onProgress !== 'function') return;
  try {
    const pending = onProgress(progress);
    // Reporting cannot turn a successful packing operation into a failed one.
    if (pending && typeof pending.catch === 'function') pending.catch(() => {});
  } catch (_) { /* The next status poll can recover a missed progress update. */ }
}

function reportPreformProgress(value) {
  notifyPreformProgress(context.getStore(), value);
}

function withPreformProgress(onProgress, run) {
  if (typeof onProgress !== 'function') return run();
  return context.run(onProgress, run);
}

module.exports = { normalizePreformProgress, notifyPreformProgress, reportPreformProgress, withPreformProgress };
