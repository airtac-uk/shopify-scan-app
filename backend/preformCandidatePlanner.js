const { CAGE_POLICY } = require('./preformCagePolicy');
const { isCustomPreformFile, getCustomPreformFileKey } = require('./preformFilePreflight');

const CANDIDATE_POLICY = Object.freeze({
  version: 2,
  batchSize: 4,
  targetMassKg: 1.2,
  targetMassDensity: 0.3,
  offerMassFactor: 2,
  envelopeOfferFactor: 4,
  maxOrdinaryUnits: 350,
  maxModelInstances: 1200,
  maxUnknownPerSource: 8,
  maxUnknownModels: 16,
  maximumExpansion: 1.5,
  maxFamilyDeferrals: 8,
  maxAnchorFamilies: 4,
  cageOverheadMassKg: 0.015,
  cageOverheadMl: 40,
  minimumFullHeightRatio: 0.9,
  minimumMassDensity: 0.2,
});

const positive = value => typeof value === 'number' && Number.isFinite(value) && value > 0;
const normalizeSku = value => String(value || '').trim().toUpperCase();
const unique = values => [...new Set(values.filter(value => typeof value === 'string' && value.trim()).map(value => value.trim()))];
const timestamp = value => {
  const parsed = typeof value === 'string' && value ? Date.parse(value) : NaN;
  return Number.isFinite(parsed) ? parsed : Infinity;
};
const jobName = job => typeof job?.instanceName === 'string' && job.instanceName ? job.instanceName : null;
const purpose = job => job?.purpose === 'overstock' ? 'overstock' : 'queued';
const sourceKey = job => String(job?.planningEstimate?.key || job?.planningEstimate?.sourceKey
  || job?.driveFileId || job?.localPath || job?.customFileUrl || job?.sku || jobName(job) || '');
function getPreformCageCohortKey(job = {}) {
  if (job.nativeFormCage) return JSON.stringify(['supplied', job.instanceName]);
  const custom = isCustomPreformFile(job);
  const identity = custom ? getCustomPreformFileKey(job) : normalizeSku(job.sku) || sourceKey(job);
  const file = job.file || job.driveFile || {};
  const fileId = custom && identity.startsWith('DRIVEFILE:') ? identity : job.driveFileId || file.id;
  const geometry = fileId ? ['drive', fileId, job.driveModifiedTime || file.modifiedTime || '', job.driveFileSize || file.size || '']
    : ['local', job.localPath || job.planningEstimate?.key || job.planningEstimate?.sourceKey || ''];
  return JSON.stringify([custom ? 'custom' : 'catalog', purpose(job),
    identity, geometry,
    job.orientationSource || '', job.orientation ? [job.orientation.x, job.orientation.y, job.orientation.z] : null]);
}
const cageKey = getPreformCageCohortKey;
const families = job => unique([job?.planning?.familyKey, ...(Array.isArray(job?.planning?.familyKeys) ? job.planning.familyKeys : []),
  job?.rootSku, job?.parentSku]);
const clamp = (value, minimum, maximum) => Math.min(maximum, Math.max(minimum, value));
const median = values => {
  const ordered = [...values].sort((a, b) => a - b);
  const middle = Math.floor(ordered.length / 2);
  return ordered.length % 2 ? ordered[middle] : (ordered[middle - 1] + ordered[middle]) / 2;
};
const round = value => Number(value.toFixed(6));

function plannerError(message, code = 'PREFORM_CANDIDATE_ACCOUNTING_INVALID') {
  return Object.assign(new Error(message), { code, status: code === 'PREFORM_CANDIDATE_POLICY_INVALID' ? 400 : 502 });
}

// Assign demand once, before packing. Surplus copies must not become urgent
// again after the initially demanded copies have been fitted into a build.
function assignPlanningPriorities(jobs, awaitingRows = []) {
  const result = jobs.map(job => ({ ...job, planning: { ...job.planning,
    awaiting: false, waitingSince: null, blockedOrderCount: 0, awaitingOrderKeys: [] } }));
  const demands = new Map();
  for (const [index, row] of (Array.isArray(awaitingRows) ? awaitingRows : []).entries()) {
    const sku = normalizeSku(row?.sku || row?.partSku);
    const quantity = Math.floor(Number(row?.quantity));
    if (!sku || !Number.isSafeInteger(quantity) || quantity < 1) continue;
    const orderKey = String(row.orderKey || row.orderId || `unassigned-${index}`);
    const key = JSON.stringify([sku, orderKey]);
    const waitingSince = row.waitingSince || row.createdAt || null;
    const previous = demands.get(key);
    if (!previous) demands.set(key, { sku, orderKey, quantity, waitingSince });
    else {
      // The sheet/order store has one open row per order/SKU. Defensive
      // deduplication avoids multiplying a repeated planning snapshot.
      previous.quantity = Math.max(previous.quantity, quantity);
      if (timestamp(waitingSince) < timestamp(previous.waitingSince)) previous.waitingSince = waitingSince;
    }
  }
  const bySku = new Map();
  result.forEach((job, index) => {
    const sku = normalizeSku(job.sku);
    if (!sku) return; // Unassociated custom uploads cannot inherit SKU demand.
    if (!bySku.has(sku)) bySku.set(sku, []);
    bySku.get(sku).push({ job, index });
  });
  const rowsBySku = new Map();
  for (const row of demands.values()) {
    if (!rowsBySku.has(row.sku)) rowsBySku.set(row.sku, []);
    rowsBySku.get(row.sku).push(row);
  }
  for (const [sku, rows] of rowsBySku) {
    const copies = bySku.get(sku) || [];
    copies.sort((a, b) => Number(purpose(a.job) === 'overstock') - Number(purpose(b.job) === 'overstock')
      || timestamp(a.job.planning.queuedAt || a.job.createdAt) - timestamp(b.job.planning.queuedAt || b.job.createdAt)
      || a.index - b.index);
    rows.sort((a, b) => timestamp(a.waitingSince) - timestamp(b.waitingSince) || a.orderKey.localeCompare(b.orderKey));
    let cursor = 0;
    for (const row of rows) {
      for (let count = 0; count < row.quantity && cursor < copies.length; count++, cursor++) {
        Object.assign(copies[cursor].job.planning, { awaiting: true, waitingSince: row.waitingSince,
          blockedOrderCount: rows.length, awaitingOrderKeys: [row.orderKey] });
      }
    }
  }
  return result;
}

function createPreformCandidatePlanner({ jobs = [], packingConfig = {}, options = {}, awaitingRows } = {}) {
  const policy = { ...CANDIDATE_POLICY, ...options };
  if (positive(packingConfig.targetMassKg) && options.targetMassKg == null) policy.targetMassKg = packingConfig.targetMassKg;
  for (const key of ['batchSize', 'maxOrdinaryUnits', 'maxModelInstances', 'maxUnknownPerSource', 'maxUnknownModels',
    'maxFamilyDeferrals', 'maxAnchorFamilies']) {
    if (!Number.isSafeInteger(policy[key]) || policy[key] < 1) throw plannerError(`Candidate planner ${key} must be a positive integer.`, 'PREFORM_CANDIDATE_POLICY_INVALID');
  }
  for (const key of ['targetMassKg', 'targetMassDensity', 'offerMassFactor', 'envelopeOfferFactor', 'maximumExpansion',
    'cageOverheadMassKg', 'cageOverheadMl', 'minimumFullHeightRatio', 'minimumMassDensity']) {
    if (!positive(policy[key])) throw plannerError(`Candidate planner ${key} must be positive and finite.`, 'PREFORM_CANDIDATE_POLICY_INVALID');
  }
  if (policy.maximumExpansion < 1 || policy.maximumExpansion > 2 || policy.targetMassDensity > 1
    || policy.minimumFullHeightRatio > 1 || policy.minimumMassDensity > 1) {
    throw plannerError('Candidate planner limits are invalid.', 'PREFORM_CANDIDATE_POLICY_INVALID');
  }
  if (!Array.isArray(jobs)) throw plannerError('Candidate planner jobs must be an array.', 'PREFORM_CANDIDATE_POLICY_INVALID');
  const sources = awaitingRows == null ? jobs : assignPlanningPriorities(jobs, awaitingRows);
  const pending = new Map(), entries = new Map();
  sources.forEach((job, index) => {
    const name = jobName(job);
    if (!name || entries.has(name) || (job.quantity != null && job.quantity !== 1)) {
      throw plannerError('Candidate jobs need unique instance names and one physical model per job.', 'PREFORM_CANDIDATE_POLICY_INVALID');
    }
    const entry = { job, index, deferredBuilds: 0, overflowCount: 0 };
    entries.set(name, entry); pending.set(name, entry);
  });
  const walls = positive(packingConfig.wallSpacingMm) ? packingConfig.wallSpacingMm : 5;
  const dimensions = packingConfig.buildDimensions || packingConfig.dimensionsMm;
  const geometricUsable = dimensions && ['x', 'y', 'z'].every(axis => positive(dimensions[axis]) && dimensions[axis] > 2 * walls)
    ? (dimensions.x - 2 * walls) * (dimensions.y - 2 * walls) * (dimensions.z - 2 * walls) / 1000 : null;
  const usableVolumeMl = positive(packingConfig.usableVolumeMl) ? packingConfig.usableVolumeMl
    : geometricUsable || (positive(packingConfig.buildVolumeMl) ? packingConfig.buildVolumeMl : 8167.5) * 0.85;
  let targetMassKg = policy.targetMassKg;
  let envelopeBudgetMl = usableVolumeMl * policy.envelopeOfferFactor;
  let offerMassFactor = policy.offerMassFactor;
  const massSamples = [], envelopeSamples = [], windows = new Map(), history = [], offers = new Map();
  let completedBuilds = 0;

  function estimate(job) {
    const value = job.planningEstimate || job.estimate || {};
    const known = positive(value.massKg) && positive(value.envelopeMl) && value.confidence !== 'unknown';
    return { massKg: positive(value.massKg) ? value.massKg : targetMassKg / policy.maxUnknownPerSource,
      envelopeMl: positive(value.envelopeMl) ? value.envelopeMl : usableVolumeMl / policy.maxUnknownPerSource,
      unknown: !known,
      cageOverheadMassKg: positive(value.cageOverheadMassKg) ? value.cageOverheadMassKg : policy.cageOverheadMassKg,
      cageOverheadMl: positive(value.cageOverheadMl) ? value.cageOverheadMl : policy.cageOverheadMl };
  }
  function totalEstimate(selected) {
    const cohorts = new Map();
    let massKg = 0, envelopeMl = 0, ordinaryUnits = 0, unknownModels = 0, usefulMassKg = 0;
    for (const job of selected) {
      const value = estimate(job);
      usefulMassKg += value.massKg; massKg += value.massKg; envelopeMl += value.envelopeMl;
      if (value.unknown) unknownModels++;
      if (job.requiresCage) {
        const key = cageKey(job), count = cohorts.get(key) || 0;
        if (count % CAGE_POLICY.maximumPartsPerCage === 0) {
          massKg += value.cageOverheadMassKg; envelopeMl += value.cageOverheadMl;
        }
        cohorts.set(key, count + 1);
      } else ordinaryUnits++;
    }
    const cageUnits = [...cohorts.values()].reduce((sum, count) => sum + Math.ceil(count / CAGE_POLICY.maximumPartsPerCage), 0);
    return { massKg, usefulMassKg, envelopeMl, ordinaryUnits, cageUnits,
      packingUnits: ordinaryUnits + cageUnits, unknownModels, models: selected.length };
  }
  function signature(selected) { return JSON.stringify(selected.map(jobName).sort()); }
  function compareTime(a, b) {
    const first = timestamp(a), second = timestamp(b);
    return first === second ? 0 : first - second;
  }

  function next({ buildIndex = completedBuilds, expansion = 1 } = {}) {
    if (!Number.isSafeInteger(buildIndex) || buildIndex < 0 || !positive(expansion)
      || expansion < 1 || expansion > policy.maximumExpansion) {
      throw plannerError('Candidate build index or expansion is invalid.', 'PREFORM_CANDIDATE_POLICY_INVALID');
    }
    const batchIndex = Math.floor(buildIndex / policy.batchSize);
    const activeFamilies = new Set(windows.get(batchIndex) || []);
    const bundleRanks = new Map();
    for (const entry of pending.values()) {
      if (entry.job.requiresCage) continue;
      const key = entry.job.planning?.bundleKey;
      if (key) bundleRanks.set(key, Math.min(bundleRanks.get(key) ?? Infinity, entry.index));
    }
    // Cage contents are pooled across the project. Their parent adapter's
    // bundle/four-printer window must not split that pool into little cages.
    const familyMatch = entry => entry.job.requiresCage || families(entry.job).some(key => activeFamilies.has(key));
    const category = entry => entry.job.sourceType === 'custom' && purpose(entry.job) !== 'overstock' ? 0
      : entry.job.planning?.awaiting === true ? 1
        : purpose(entry.job) === 'overstock' ? 3 : 2;
    function compare(a, b) {
      const aCategory = category(a), bCategory = category(b);
      if (aCategory !== bCategory) return aCategory - bCategory;
      if (aCategory === 1) {
        const waiting = compareTime(a.job.planning.waitingSince, b.job.planning.waitingSince);
        if (waiting) return waiting;
        const blocked = (Number(b.job.planning.blockedOrderCount) || 0) - (Number(a.job.planning.blockedOrderCount) || 0);
        if (blocked) return blocked;
      }
      // Uploaded jobs are prototypes. Offer them before waiting orders and stock,
      // oldest first, even when another family anchors this printer batch.
      if (aCategory === 0) {
        const queued = compareTime(a.job.planning?.queuedAt || a.job.createdAt, b.job.planning?.queuedAt || b.job.createdAt);
        if (queued) return queued;
      }
      const aForced = a.deferredBuilds >= policy.maxFamilyDeferrals;
      const bForced = b.deferredBuilds >= policy.maxFamilyDeferrals;
      if (aForced !== bForced) return Number(bForced) - Number(aForced);
      if (!aForced && !bForced && familyMatch(a) !== familyMatch(b)) return Number(familyMatch(b)) - Number(familyMatch(a));
      const queued = compareTime(a.job.planning?.queuedAt || a.job.createdAt, b.job.planning?.queuedAt || b.job.createdAt);
      if (queued) return queued;
      // When equally urgent work arrived together, offer the complete cage
      // cohort first so repeated body batches do not postpone it to the end.
      const cage = Number(Boolean(b.job.requiresCage)) - Number(Boolean(a.job.requiresCage));
      if (cage) return cage;
      const aRank = a.job.requiresCage ? a.index : bundleRanks.get(a.job.planning?.bundleKey) ?? a.index;
      const bRank = b.job.requiresCage ? b.index : bundleRanks.get(b.job.planning?.bundleKey) ?? b.index;
      return aRank - bRank || b.overflowCount - a.overflowCount || a.index - b.index;
    }
    let ordered = [...pending.values()].sort(compare);
    const anchor = ordered.find(entry => !entry.job.requiresCage);
    if (!activeFamilies.size && anchor) {
      // An anchor is a preference for this printer batch, not an allocation or
      // a spatial arrangement. Urgent jobs still sort ahead of family affinity.
      for (const key of families(anchor.job).slice(0, policy.maxAnchorFamilies)) activeFamilies.add(key);
      ordered = ordered.sort(compare);
    }
    const budget = { targetMassKg, offeredMassKg: targetMassKg * offerMassFactor * expansion,
      envelopeMl: envelopeBudgetMl * expansion, packingUnits: Math.floor(policy.maxOrdinaryUnits * expansion),
      modelInstances: policy.maxModelInstances, unknownPerSource: policy.maxUnknownPerSource,
      unknownModels: policy.maxUnknownModels };
    const selected = [], cohorts = new Map(), groups = [];
    for (const entry of ordered) {
      if (!entry.job.requiresCage) { groups.push([entry]); continue; }
      const key = cageKey(entry.job);
      if (!cohorts.has(key)) { const group = []; cohorts.set(key, group); groups.push(group); }
      cohorts.get(key).push(entry);
    }
    const emptyState = () => ({ costs: totalEstimate([]), unknownCounts: new Map(), cohortCounts: new Map(), isolatedOversize: false });
    const cloneState = state => ({ costs: { ...state.costs }, unknownCounts: new Map(state.unknownCounts),
      cohortCounts: new Map(state.cohortCounts), isolatedOversize: state.isolatedOversize });
    function admit(entry, state) {
      const { costs, unknownCounts, cohortCounts } = state;
      if (state.isolatedOversize || costs.models >= budget.modelInstances) return false;
      const job = entry.job, value = estimate(job), source = sourceKey(job), key = cageKey(job);
      const cohortCount = job.requiresCage ? cohortCounts.get(key) || 0 : 0;
      const newCage = Boolean(job.requiresCage && cohortCount % CAGE_POLICY.maximumPartsPerCage === 0);
      const massIncrement = value.massKg + (newCage ? value.cageOverheadMassKg : 0);
      const envelopeIncrement = value.envelopeMl + (newCage ? value.cageOverheadMl : 0);
      const unitsIncrement = job.requiresCage ? Number(newCage) : 1;
      if (value.unknown && ((unknownCounts.get(source) || 0) >= budget.unknownPerSource
        || costs.unknownModels >= budget.unknownModels)) return false;
      if (costs.packingUnits + unitsIncrement > budget.packingUnits) return false;
      const softExceeded = costs.massKg + massIncrement > budget.offeredMassKg + 1e-9
        || costs.envelopeMl + envelopeIncrement > budget.envelopeMl + 1e-6;
      if (softExceeded && costs.models) return false;
      // An oversized first candidate gets its native fit test alone. Estimates
      // never reject a long, Z-rotatable part or discard a queued model.
      state.isolatedOversize = softExceeded;
      costs.massKg += massIncrement; costs.usefulMassKg += value.massKg;
      costs.envelopeMl += envelopeIncrement; costs.packingUnits += unitsIncrement;
      costs.ordinaryUnits += Number(!job.requiresCage); costs.cageUnits += Number(newCage);
      costs.unknownModels += Number(value.unknown); costs.models++;
      if (value.unknown) unknownCounts.set(source, (unknownCounts.get(source) || 0) + 1);
      if (job.requiresCage) cohortCounts.set(key, cohortCount + 1);
      return true;
    }
    let state = emptyState();
    for (const group of groups) {
      if (state.costs.models === budget.modelInstances || state.isolatedOversize) break;
      let batch = group;
      if (group[0].job.requiresCage) {
        // Only split a cohort when it exceeds an empty candidate's bounded
        // budget. Balance those batches so a hard cap does not leave a tiny tail.
        const capacity = emptyState();
        let count = 0;
        for (const entry of group) { if (!admit(entry, capacity)) break; count++; }
        if (!count) continue;
        if (count < group.length) batch = group.slice(0, Math.ceil(group.length / Math.ceil(group.length / count)));
      }
      const trial = cloneState(state);
      if (!batch.every(entry => admit(entry, trial))) continue;
      state = trial;
      selected.push(...batch.map(entry => entry.job));
    }
    const { costs, isolatedOversize } = state;
    const offer = { jobs: selected, deferredCount: pending.size - selected.length, budget, batchIndex,
      buildIndex, expansion, isolatedOversize, estimated: Object.fromEntries(Object.entries(costs).map(([key, value]) => [key, round(value)])),
      familyKeys: [...activeFamilies] };
    offers.set(signature(selected), { ...offer, jobs: null });
    return offer;
  }

  function recordResult({ offered, buildJobs = [], overflowJobs = [], buildMetrics = {} } = {}) {
    const selected = Array.isArray(offered) ? offered : offered?.jobs;
    if (!Array.isArray(selected) || !selected.length || !Array.isArray(buildJobs) || !Array.isArray(overflowJobs)) {
      throw plannerError('A candidate result needs its complete offered, fitted and overflow model lists.');
    }
    const offeredNames = selected.map(jobName), fittedNames = buildJobs.map(jobName), overflowNames = overflowJobs.map(jobName);
    const reported = [...fittedNames, ...overflowNames];
    if (offeredNames.some(name => !name || !pending.has(name)) || new Set(offeredNames).size !== offeredNames.length
      || reported.some(name => !name || !offeredNames.includes(name)) || reported.length !== offeredNames.length
      || new Set(reported).size !== reported.length) {
      throw plannerError('Native packing did not account for every offered model exactly once.');
    }
    const offer = offers.get(signature(selected));
    if (!offer) throw plannerError('The recorded candidate list was not selected by this planner.');
    if (!buildJobs.length) throw plannerError('No offered parts fitted the build. Check the first part and its saved orientation.', 'PREFORM_CANDIDATE_NO_PROGRESS');
    const fittedSet = new Set(fittedNames), overflowSet = new Set(overflowNames);
    const fitted = fittedNames.map(name => pending.get(name).job), fitEstimate = totalEstimate(fitted);
    const offeredEstimate = totalEstimate(selected);
    for (const [name, entry] of pending) {
      if (fittedSet.has(name)) pending.delete(name);
      else { entry.deferredBuilds++; if (overflowSet.has(name)) entry.overflowCount++; }
    }
    const anchors = new Set(windows.get(offer.batchIndex) || []);
    for (const job of fitted.filter(job => !job.requiresCage)) for (const key of families(job)) {
      if (anchors.size < policy.maxAnchorFamilies) anchors.add(key);
    }
    windows.set(offer.batchIndex, anchors);
    const validation = buildMetrics.packingValidation;
    const density = Number(buildMetrics.massPackingDensity);
    const qualified = validation?.valid === true && Number(buildMetrics.heightRatio) >= policy.minimumFullHeightRatio
      && Number.isFinite(density) && density >= policy.minimumMassDensity && density <= 1
      && !fitEstimate.unknownModels;
    if (qualified) {
      const powderKg = Number(buildMetrics.totalPowderKg ?? buildMetrics.total_powder_kg);
      const sinteredKg = Number(buildMetrics.totalSinteredPowderKg ?? buildMetrics.sinteredMassKg ?? buildMetrics.total_sintered_powder_kg);
      const frameMass = positive(sinteredKg) ? Math.max(0, sinteredKg - fitEstimate.usefulMassKg) : 0;
      const normalized = positive(powderKg) ? powderKg * policy.targetMassDensity - frameMass
        : fitEstimate.usefulMassKg * policy.targetMassDensity / density;
      if (positive(normalized)) {
        massSamples.push(normalized); if (massSamples.length > 8) massSamples.shift();
        targetMassKg = clamp(median(massSamples), targetMassKg * 0.75, targetMassKg * 1.25);
      }
      envelopeSamples.push(fitEstimate.envelopeMl); if (envelopeSamples.length > 8) envelopeSamples.shift();
      envelopeBudgetMl = clamp(Math.max(usableVolumeMl * 1.5, 2 * median(envelopeSamples)),
        envelopeBudgetMl * 0.75, envelopeBudgetMl * 1.25);
    }
    if (validation?.valid === true && offeredEstimate.usefulMassKg > 0) {
      const fraction = fitEstimate.usefulMassKg / offeredEstimate.usefulMassKg;
      if (overflowJobs.length && fraction < 0.35) offerMassFactor = Math.max(1.25, offerMassFactor * 0.85);
      else if (!overflowJobs.length && !qualified && pending.size) offerMassFactor = Math.min(2.5, offerMassFactor * 1.1);
    }
    const event = { buildIndex: offer.buildIndex, batchIndex: offer.batchIndex, offered: selected.length,
      fitted: fitted.length, overflow: overflowNames.length, deferred: pending.size - overflowNames.length,
      remaining: pending.size, isolatedOversize: offer.isolatedOversize, expansion: offer.expansion,
      offeredMassKg: round(offeredEstimate.massKg), fittedUsefulMassKg: round(fitEstimate.usefulMassKg),
      targetMassKg: round(targetMassKg), offerMassFactor: round(offerMassFactor), qualifiedLearning: qualified,
      familyKeys: [...anchors] };
    history.push(event); completedBuilds++;
    offers.clear();
    return event;
  }

  return {
    next, selectCandidates: next, recordResult, acceptResult: recordResult,
    get remainingJobs() { return [...pending.values()].map(entry => entry.job); },
    get remainingCount() { return pending.size; },
    getRemainingJobs() { return [...pending.values()].map(entry => entry.job); },
    get policy() { return { ...policy }; },
    summary() {
      return { version: policy.version, batchSize: policy.batchSize, requestedModels: sources.length,
        cageGrouping: 'project-sku-cohorts',
        fittedModels: sources.length - pending.size, remainingModels: pending.size, buildCount: history.length,
        targetMassKg: round(targetMassKg), offerMassFactor: round(offerMassFactor),
        maximumOfferedModels: Math.max(0, ...history.map(event => event.offered)),
        history: history.map(event => ({ ...event, familyKeys: [...event.familyKeys] })) };
    },
  };
}

module.exports = { CANDIDATE_POLICY, assignPlanningPriorities, createPreformCandidatePlanner, getPreformCageCohortKey };
