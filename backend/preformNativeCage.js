// A supplied cage is a single queue unit. Only scene-level operations work
// with its physical members. Never select a matching child out of a cage.
function sourceCage(scene, sceneCount, label) {
  if (!scene.groups?.some(group => group.type === 'CAGE')) return null;
  const [group] = scene.groups;
  const models = scene.models || [];
  const ids = new Set(group.model_ids || []);
  if (sceneCount !== 1 || scene.groups.length !== 1 || !group.id || !models.length
    || ids.size !== models.length || group.model_ids.length !== ids.size
    || new Set(models.map(model => model.id)).size !== ids.size
    || models.some(model => !model.id || !ids.has(model.id) || model.group_id !== group.id || model.visible === false)) {
    throw Object.assign(new Error(`The FORM file for ${label} must contain one complete visible cage with no other parts or scenes. No parts were added.`),
      { status: 422, code: 'PREFORM_CAGE_INVALID' });
  }
  return { group, models };
}

async function transferNativeCage({ request, opened, sceneId, job, lockMode }) {
  const { group, models } = opened.cage;
  const cageName = `${job.instanceName} cage`;
  const rename = (id, name) => request('/v1/scene/model/update/', {
    scene_id: opened.sceneId, model_ids: [id], name, lock: lockMode,
  });
  const members = [];
  for (const [index, model] of models.entries()) {
    const instanceName = `${job.instanceName} part ${index + 1}/${models.length}`;
    await rename(model.id, instanceName);
    members.push({ instanceName, rawMeshHash: model.raw_mesh_hash, position: model.position, scale: model.scale ?? 1 });
  }
  await rename(group.id, cageName);
  // Transfer the native root first, before any loose models. Moving individual
  // children would destroy the supplied arrangement and cage geometry.
  await request('/v1/scene/model/send-to-scene/', {
    scene_id: opened.sceneId, target_scene_id: sceneId, model_ids: [group.id],
  });
  return { ...job, modelId: group.id, cageModelId: group.id, cageName, cageSettings: { nativeForm: true },
    nativeCage: { members }, requiresCage: true, nativeFormCage: true, nativeForm: true,
    orientation: null, orientationSource: 'form', lockMode };
}

// PreForm may translate the whole group and rotate it about Z. Compare each
// child's offset from the first using the same rotation for the entire cage.
function rigidLayout(members, models) {
  const offsets = entries => entries.map(({ position: p }) => {
    const origin = entries[0].position;
    return { x: p?.x - origin?.x, y: p?.y - origin?.y, z: p?.z - origin?.z };
  });
  const before = offsets(members), after = offsets(models);
  const angle = p => Math.atan2(p.y, p.x);
  const radius = p => Math.hypot(p.x, p.y);
  const index = before.reduce((best, p, i) => radius(p) > radius(before[best]) ? i : best, 0);
  const turn = angle(after[index]) - angle(before[index]);
  const c = Math.cos(turn), s = Math.sin(turn);
  return before.every(({ x, y, z }, i) => Math.hypot(
    x * c - y * s - after[i].x, x * s + y * c - after[i].y, z - after[i].z) <= 0.01);
}

function physicalJobs(scene, jobs) {
  if (!jobs.some(job => job.nativeCage)) return jobs;
  const models = new Map(scene.models.map(model => [model.name, model]));
  const groups = new Map((scene.groups || []).map(group => [group.name, group]));
  return jobs.flatMap(job => {
    if (!job.nativeCage) return [job];
    const { members } = job.nativeCage;
    const group = groups.get(job.cageName);
    const ids = new Set(group?.model_ids || []);
    const actual = members.map(member => models.get(member.instanceName));
    if (!members.length || group?.type !== 'CAGE' || group.id !== job.cageModelId
      || ids.size !== members.length || group.model_ids.length !== members.length
      || new Set(actual).size !== members.length
      || actual.some((model, i) => !model || model.visible === false || model.group_id !== group.id
        || !ids.has(model.id) || model.lock !== job.lockMode || (model.scale ?? 1) !== members[i].scale
        || members[i].rawMeshHash && model.raw_mesh_hash !== members[i].rawMeshHash)
      || !rigidLayout(members, actual)) {
      throw Object.assign(new Error(`PreForm did not retain the complete layout of ${job.cageName}. No build was saved.`),
        { code: 'PREFORM_PACKING_INVALID', status: 502 });
    }
    const { nativeCage, ...source } = job;
    return actual.map(model => ({ ...source, instanceName: model.name, modelId: model.id }));
  });
}

module.exports = { sourceCage, transferNativeCage, physicalJobs };
