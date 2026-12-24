'use strict';

const { preformBuildName } = require('./preformBuildNames');

const text = value => typeof value === 'string' ? value.trim() : '';
const positive = value => Number.isSafeInteger(value) && value > 0;
const layer = value => Number.isSafeInteger(value) && value >= 0;
const withLayerProgress = new Set(['PRINTING', 'PAUSED', 'PAUSING', 'POSTCOAT', 'ABORTED', 'ERROR']);

function indexFuseBuilds(projects) {
  const builds = [];
  for (const project of projects) {
    const manifest = project.manifest;
    if (!manifest || manifest.returnedToQueueAt || project.status === 'returned') continue;
    const projectId = text(project.id || manifest.buildId);
    const createdAt = manifest.createdAt || project.createdAt;
    const scenes = manifest.preformBuilds || [];
    scenes.forEach((scene, i) => {
      const buildId = text(scene.buildId);
      if (!projectId || !buildId) return;
      const displayName = preformBuildName({ id: buildId, createdAt, index: i + 1, total: scenes.length });
      const ambiguous = new Set();
      const jobs = (scene.jobs || []).map(job => {
        const ids = job.queueItemIds || [];
        if (ids.length > 1) ids.forEach(id => ambiguous.add(Number(id)));
        if (ids.length || job.purpose !== 'overstock' || !job.sku) return job;
        const stock = (manifest.overstockQueueItems || []).filter(item => item.sku === job.sku);
        return stock.length === 1 ? { ...job, queueItemIds: [stock[0].id] } : job;
      });
      builds.push({
        projectId, revision: project.revision, buildId, displayName,
        buildNumber: displayName.split(' - ')[0].replace(' ', ' · '),
        createdAt: project.createdAt || createdAt, checkedAt: scene.packingValidation?.checkedAt,
        layerCount: positive(scene.layerCount) ? scene.layerCount : null,
        jobs, ambiguousQueueItemIds: [...ambiguous].filter(positive),
      });
    });
  }
  return builds;
}

// Dashboard may preserve the PreForm instance name in either field. Require a
// one-to-one match of the entire scene, never a SKU, filename or list position.
function partsByInstance(build, parts) {
  if (parts.length !== build.jobs.length) return null;
  const names = new Map();
  for (const job of build.jobs) {
    const name = text(job.instanceName);
    if (!name) return null;
    names.set(name, (names.get(name) || 0) + 1);
  }
  const matched = new Map();
  const guids = new Set();
  for (const part of parts) {
    if (part.guid && guids.has(part.guid)) return null;
    if (part.guid) guids.add(part.guid);
    const possible = new Set([text(part.name), text(part.displayName)].filter(name => names.has(name)));
    if (possible.size !== 1) return null;
    const [name] = possible;
    if (!names.get(name)) return null;
    names.set(name, names.get(name) - 1);
    // Duplicate instance names cannot identify which copy reached its last layer.
    matched.set(name, matched.has(name) ? null : part);
  }
  for (const job of build.jobs) {
    const part = matched.get(text(job.instanceName));
    if (job.rawMeshHash && part?.rawMeshHash && job.rawMeshHash !== part.rawMeshHash) return null;
  }
  return matched;
}

function compatible(run, build) {
  if (build.layerCount && run.layerCount && build.layerCount !== run.layerCount) return false;
  // Approval updates the project timestamp without changing the packed layout.
  const earliest = Math.max(Date.parse(build.createdAt) || 0, Date.parse(build.checkedAt) || 0);
  return ![run.createdAt, run.startedAt, run.finishedAt].some(value => Date.parse(value) < earliest);
}

function corroborated(run, build) {
  return build.layerCount && build.layerCount === run.layerCount && Date.parse(build.createdAt)
    && (Date.parse(run.startedAt) || Date.parse(run.createdAt));
}

function matchFuseRun(run, builds) {
  const tokens = text(run.name).split(/[^\w.-]+/).map(token => token.replace(/\.form$/i, ''));
  const ids = tokens.filter(token => /sls-build-/i.test(token)
    || builds.some(b => token === b.buildId || token === b.projectId || token.startsWith(b.projectId + '-')));
  // A repacked scene has a new, longer ID. An old ID must never resolve via
  // its common project prefix, even when the job names happen to be identical.
  const candidates = builds.filter(b => ids.every(id => id === b.buildId || id === b.projectId
    || id === b.projectId + '-review' || id === b.projectId + '-export' || id === b.projectId + '-ready'));
  const parts = run.parts || [];
  const scenes = candidates.filter(b => ids.includes(b.buildId));
  if (scenes.length) {
    const [build] = scenes;
    return scenes.length === 1 && compatible(run, build)
      && (!parts.length || partsByInstance(build, parts)) ? build : null;
  }
  // The project title can say "1 of N" even when the operator prints a later
  // scene. Only the actual model instances disambiguate these submissions.
  if (!parts.length) return null;
  let match = null;
  for (const build of candidates) {
    const mapped = partsByInstance(build, parts);
    if (!mapped || [...mapped.values()].includes(null)) continue;
    if (match) return null;
    match = build;
  }
  // Reprints often reuse the same model names. A timestamp or layer count
  // must not break a tie between two otherwise identical sets of parts.
  if (!match || !compatible(run, match)) return null;
  if (!ids.length && !corroborated(run, match)) return null;
  return match;
}

function coverage(run, part, layerCount) {
  if (!run || part === null) return 'unknown';
  const { startLayer, endLayer } = part || {};
  if ((layer(startLayer) && layer(endLayer) && startLayer > endLayer)
    || (layerCount && [run.layer, startLayer, endLayer].some(value => value > layerCount))) return 'unknown';
  if (run.status === 'FINISHED') {
    // A terminal run can omit the current layer entirely. A reported layer
    // below the expected last layer is contradictory, even on a finished run.
    if (layer(run.layer) && (run.layer < layerCount - 1 || run.layer < endLayer)) return 'unknown';
    return 'fullyPrinted';
  }
  if (!withLayerProgress.has(run.status) || ![run.layer, startLayer, endLayer].every(layer)) return 'unknown';
  // currently_printing_layer may still be unfinished, particularly on a failure.
  if (run.layer > endLayer) return 'fullyPrinted';
  return run.layer < startLayer ? 'notStarted' : 'partial';
}

function getFuseAllocations(build, run = null) {
  const cards = new Map();
  const parts = run?.parts?.length ? partsByInstance(build, run.parts) : new Map();
  // A scene ID can survive a top-up. Without a parts list, only infer full
  // coverage if the saved layer count and timing also support that layout.
  const matched = run && parts && compatible(run, build)
    && (parts.size || corroborated(run, build)) ? run : null;
  for (const job of build.jobs) {
    if (job.queueItemIds?.length !== 1) continue;
    const queueItemId = Number(job.queueItemIds[0]);
    if (!positive(queueItemId)) continue;
    if (!cards.has(queueItemId)) {
      cards.set(queueItemId, { queueItemId, quantity: 0, fullyPrinted: 0, partial: 0, notStarted: 0, unknown: 0 });
    }
    const card = cards.get(queueItemId);
    const state = coverage(matched, parts?.get(text(job.instanceName)), matched?.layerCount || build.layerCount);
    card.quantity++;
    card[state]++;
  }
  return [...cards.values()];
}

module.exports = { indexFuseBuilds, matchFuseRun, getFuseAllocations };
