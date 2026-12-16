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
  // The caller obtains this capacity from native fill. Try that budget once
  // instead of rebuilding progressively larger guesses (128, 256, 512, ...).
  // A complete cage may still need more space than the native loose parts;
  // reduce only when the trial cannot retain saved work and any filler.
  let fillCount = fillJobs.length;
  let filled = [];
  while (fillCount > 0) {
    const result = await attempt(required, fillJobs.slice(0, fillCount));
    if (result?.added.length) {
      filled = result.added;
      break;
    }
    fillCount = Math.floor(fillCount / 2);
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
