// Every candidate starts from source jobs in a fresh, unpacked scene. Native
// packing may move the complete layout, but it may never displace saved work.
async function rebuildCagedTopUp({ originalJobs, additions, fillJobs = [], createCandidate, discardCandidate }) {
  let best = null;
  let accepted = [];
  const names = jobs => new Set(jobs.map(job => job.instanceName));
  async function attempt(required, proposed) {
    const candidate = await createCandidate([...required, ...proposed]);
    const fitted = names(candidate.jobs);
    if (required.some(job => !fitted.has(job.instanceName))) {
      await discardCandidate(candidate);
      return null;
    }
    const proposedNames = names(proposed);
    const added = candidate.jobs.filter(job => proposedNames.has(job.instanceName));
    if (!added.length) {
      await discardCandidate(candidate);
      return { added: [] };
    }
    if (best) await discardCandidate(best);
    best = candidate;
    return { added };
  }
  // If the native packer chooses incoming parts over saved ones, reduce the
  // incoming quantity and try a completely new scene. Never lose saved parts.
  for (let count = additions.length; count > 0;) {
    const result = await attempt(originalJobs, additions.slice(0, count));
    if (result?.added.length) { accepted = result.added; break; }
    count = Math.floor(count / 2);
  }
  const required = [...originalJobs, ...accepted];
  let fillCount = Math.min(128, fillJobs.length);
  let filled = [];
  while (fillCount > 0) {
    const result = await attempt(required, fillJobs.slice(0, fillCount));
    if (!result?.added.length) {
      if (fillCount <= filled.length + 1) break;
      fillCount = filled.length + Math.floor((fillCount - filled.length) / 2);
      continue;
    }
    filled = result.added;
    if (filled.length < fillCount || fillCount === fillJobs.length) break;
    fillCount = Math.min(fillJobs.length, fillCount * 2);
  }
  const acceptedNames = names(accepted);
  const addedNames = names([...accepted, ...filled]);
  // Later fill trials can regroup fixed additions into newly named cages.
  // Return their metadata from the final candidate, never an earlier layout.
  return { build: best, acceptedJobs: (best?.jobs || []).filter(job => addedNames.has(job.instanceName)),
    overflowJobs: additions.filter(job => !acceptedNames.has(job.instanceName)),
    fillCount: filled.length, fillLimitReached: fillJobs.length > 0 && filled.length === fillJobs.length };
}

module.exports = { rebuildCagedTopUp };
