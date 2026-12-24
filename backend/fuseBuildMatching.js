'use strict';

const { preformBuildName } = require('./preformBuildNames');

const text = value => typeof value === 'string' ? value.trim() : '';
const positive = value => Number.isSafeInteger(value) && value > 0;
const layer = value => Number.isSafeInteger(value) && value >= 0;
const underway = new Set(['PRINTING', 'PAUSED', 'PAUSING', 'POSTCOAT']);
const withLayerProgress = new Set([...underway, 'ABORTED', 'ERROR']);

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

function runIds(run, builds) {
  const tokens = text(run.name).split(/[^\w.-]+/).map(token => token.replace(/\.form$/i, ''));
  return tokens.filter(token => /sls-build-/i.test(token)
    || builds.some(b => token === b.buildId || token === b.projectId || token.startsWith(b.projectId + '-')));
}

function isProjectExport(id, projectId) {
  // Recognize the app's review download names and Dashboard's numbered
  // duplicates without stripping scene IDs, repack revisions or arbitrary text.
  return id.startsWith(projectId)
    && /^(?:-review|-export|-ready)?(?:-WARNING-REVIEW-ONLY(?:_\d+)?)?$/.test(id.slice(projectId.length));
}

// Dashboard may preserve the PreForm instance name in either field. A cage
// can have a separate frame record, which is never a copy of a queued model.
function partsByInstance(build, run) {
  // A matching scene ID alone cannot confirm the contents of a pre-caged FORM.
  if (!run.parts?.length) return build.jobs.some(job => job.nativeCage) ? null : new Map();
  const jobNames = new Set();
  const models = new Map();
  const cages = new Set();
  for (const job of build.jobs) {
    const name = text(job.instanceName);
    if (!name || jobNames.has(name)) return null;
    jobNames.add(name);
    const members = job.nativeCage ? job.nativeCage.members : [job];
    if (!Array.isArray(members) || !members.length) return null;
    for (const member of members) {
      const label = text(member?.instanceName);
      if (!label || models.has(label)) return null;
      models.set(label, { job, rawMeshHash: member.rawMeshHash });
    }
    if (text(job.cageName)) cages.add(text(job.cageName));
  }
  for (const name of cages) if (models.has(name)) return null;
  const matched = new Map();
  const guids = new Set();
  const seen = new Set();
  for (const part of run.parts) {
    if (!part || (part.guid && guids.has(part.guid))) return null;
    if (part.guid) guids.add(part.guid);
    const possible = new Set([text(part.name), text(part.displayName)].filter(name => models.has(name) || cages.has(name)));
    if (possible.size !== 1) return null;
    const [name] = possible;
    if (seen.has(name)) return null;
    seen.add(name);
    if (cages.has(name)) continue;
    const { job, rawMeshHash } = models.get(name);
    if (rawMeshHash && part.rawMeshHash && rawMeshHash !== part.rawMeshHash) return null;
    if (!matched.has(job)) matched.set(job, []);
    matched.get(job).push(part);
  }
  if (!matched.size) return null;
  // A native cage is one requested item. Its children must all be present
  // in the same run, even when the cage itself is an overstock item.
  for (const job of build.jobs) {
    if (job.nativeCage && matched.get(job)?.length !== job.nativeCage.members.length) return null;
  }
  if (matched.size !== build.jobs.length) {
    // Dashboard can omit filler from a project export. Never infer that an
    // absent copy is printing or finished. Require all non-stock instances.
    const ids = runIds(run, [build]);
    if (!ids.length || !ids.every(id => isProjectExport(id, build.projectId))) return null;
    if (run.status !== 'FINISHED' && (!underway.has(run.status)
      || !build.jobs.some(job => job.purpose !== 'overstock'))) return null;
    for (const job of build.jobs) {
      if (!matched.has(job) && (job.purpose !== 'overstock' || !text(job.sku) || job.sourceType === 'custom')) return null;
    }
  }
  return matched;
}

function hasTiming(run, build) {
  return Number.isFinite(Date.parse(build.createdAt))
    && [run.startedAt, run.createdAt].some(value => Number.isFinite(Date.parse(value)));
}

function compatible(run, build, parts) {
  const omittedStock = parts?.size && parts.size < build.jobs.length;
  if (omittedStock && (!hasTiming(run, build) || !positive(build.layerCount) || !positive(run.layerCount))) return false;
  if (Date.parse(run.finishedAt) < Date.parse(run.startedAt)) return false;
  if (build.layerCount && run.layerCount && build.layerCount !== run.layerCount) {
    // Removing filler can change a scene's final layer. Require direct
    // evidence of finishing that run before checking the individual models.
    if (!omittedStock || run.status !== 'FINISHED' || !layer(run.layer)
      || run.layer < run.layerCount - 1 || run.layer > run.layerCount) return false;
  }
  // Approval updates the project timestamp without changing the packed layout.
  const earliest = Math.max(Date.parse(build.createdAt) || 0, Date.parse(build.checkedAt) || 0);
  return ![run.createdAt, run.startedAt, run.finishedAt].some(value => Date.parse(value) < earliest);
}

function corroborated(run, build) {
  return build.layerCount && build.layerCount === run.layerCount && hasTiming(run, build);
}

function matchFuseRun(run, builds) {
  const ids = runIds(run, builds);
  // A repacked scene has a new, longer ID. An old ID must never resolve via
  // its common project prefix, even when the job names happen to be identical.
  const candidates = builds.filter(b => ids.every(id => id === b.buildId || isProjectExport(id, b.projectId)));
  const parts = run.parts || [];
  const scenes = candidates.filter(b => ids.includes(b.buildId));
  if (scenes.length) {
    const [build] = scenes;
    return scenes.length === 1 && compatible(run, build) && partsByInstance(build, run) ? build : null;
  }
  // The project title can say "1 of N" even when the operator prints a later
  // scene. Only the actual model instances disambiguate these submissions.
  if (!parts.length) return null;
  let match = null, instances;
  for (const build of candidates) {
    const mapped = partsByInstance(build, run);
    if (!mapped) continue;
    if (match) return null;
    match = build;
    instances = mapped;
  }
  // Reprints often reuse the same model names. A timestamp or layer count
  // must not break a tie between two otherwise identical sets of parts.
  if (!match || !compatible(run, match, instances)) return null;
  if (!ids.length && !corroborated(run, match)) return null;
  return match;
}

function coverage(run, part, savedLayerCount) {
  if (!run || part === null) return 'unknown';
  const layerCount = run.layerCount || savedLayerCount;
  const { startLayer, endLayer } = part || {};
  if (savedLayerCount && layerCount !== savedLayerCount && !layer(endLayer)) return 'unknown';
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

function jobCoverage(run, models, savedLayerCount) {
  if (!models) return coverage(run, models, savedLayerCount);
  if (models.length === 1) return coverage(run, models[0], savedLayerCount);
  const states = models.map(model => coverage(run, model, savedLayerCount));
  if (states.includes('unknown')) return 'unknown';
  return states.every(state => state === states[0]) ? states[0] : 'partial';
}

function getFuseAllocations(build, run = null) {
  const cards = new Map();
  const parts = run && partsByInstance(build, run);
  // A scene ID can survive a top-up. Without a parts list, only infer full
  // coverage if the saved layer count and timing also support that layout.
  const matched = run && parts && compatible(run, build, parts)
    && (parts.size || corroborated(run, build)) ? run : null;
  for (const job of build.jobs) {
    if (job.queueItemIds?.length !== 1) continue;
    const queueItemId = Number(job.queueItemIds[0]);
    if (!positive(queueItemId)) continue;
    if (!cards.has(queueItemId)) {
      cards.set(queueItemId, { queueItemId, quantity: 0, fullyPrinted: 0, partial: 0, notStarted: 0, unknown: 0 });
    }
    const card = cards.get(queueItemId);
    // An omitted model is unknown, distinct from a whole run lacking part data.
    const models = parts?.size ? parts.get(job) ?? null : undefined;
    if (matched && models === null) card.omitted = (card.omitted || 0) + 1;
    const state = jobCoverage(matched, models, build.layerCount);
    card.quantity++;
    card[state]++;
  }
  return [...cards.values()];
}

module.exports = { indexFuseBuilds, matchFuseRun, getFuseAllocations, underway };
