const path = require('node:path');

const DUPLICABLE_MESH_EXTENSIONS = new Set(['.stl', '.obj', '.3mf']);
const REUSABLE_IMPORT_FIELDS = ['lockMode', 'nativeForm', 'orientationSource'];

function createPreformModelImporter({ importFresh, request, lockMode, getTemplateKey, maxTemplates = 128 }) {
  if (typeof importFresh !== 'function' || typeof request !== 'function' || typeof getTemplateKey !== 'function') {
    throw new TypeError('Native mesh importing needs an importer, request function and source-pose key.');
  }
  if (typeof lockMode !== 'string' || !lockMode.trim()) throw new TypeError('Native mesh importing needs an orientation lock.');
  if (!Number.isInteger(maxTemplates) || maxTemplates < 1 || maxTemplates > 1000) {
    throw new TypeError('Native mesh template limits must be between 1 and 1000.');
  }

  const cacheNamespace = Symbol('preform-mesh-templates');
  const invalid = message => Object.assign(new Error(message), { status: 502, code: 'PREFORM_MODEL_IMPORT_INVALID' });
  const validId = value => typeof value === 'string' && value.length > 0 && value.trim() === value;
  const label = job => job.instanceName || job.sku || job.title || 'Unnamed model';

  function getCache(templates, sceneId) {
    if (!templates || typeof templates.get !== 'function' || typeof templates.set !== 'function') {
      throw new TypeError('Native mesh templates must use the current import batch Map.');
    }
    let cache = templates.get(cacheNamespace);
    if (!cache || cache.sceneId !== sceneId) {
      cache = { sceneId, sources: new Map(), usedIds: new Set() };
      templates.set(cacheNamespace, cache);
    }
    return cache;
  }

  async function importModel(sceneId, job, templates = new Map()) {
    // FORM files retain their existing native importer. Other unsupported
    // formats also use the authoritative fresh path rather than guessing how
    // to reuse their geometry.
    if (!DUPLICABLE_MESH_EXTENSIONS.has(path.extname(job.localPath || '').toLowerCase())) {
      return importFresh(sceneId, job, templates);
    }
    const sourceKey = await getTemplateKey(job);
    if (typeof sourceKey !== 'string' || !sourceKey) throw invalid(`The source and saved pose for ${label(job)} could not be identified.`);
    const key = JSON.stringify([sceneId, sourceKey]);
    const cache = getCache(templates, sceneId);
    const template = cache.sources.get(key);
    if (!template) {
      const imported = await importFresh(sceneId, job, templates);
      if (!validId(imported?.modelId) || cache.usedIds.has(imported.modelId)) {
        throw invalid(`PreForm did not return a new model for ${label(job)}.`);
      }
      const importFields = {};
      for (const field of REUSABLE_IMPORT_FIELDS) {
        if (Object.hasOwn(imported, field)) importFields[field] = imported[field];
      }
      cache.usedIds.add(imported.modelId);
      cache.sources.set(key, { modelId: imported.modelId, importFields });
      while (cache.sources.size > maxTemplates) cache.sources.delete(cache.sources.keys().next().value);
      return imported;
    }

    // The caller owns the lifetime of this batch Map. Clear it after caging
    // or reopening a scene: a completed cage's child must never be a template
    // for subsequent parts. Native duplication chooses the initial placement;
    // final native packing remains responsible for every part position.
    const copies = await request('/v1/scene/model/duplicate/', {
      scene_id: sceneId, model_ids: [template.modelId], count: 1,
    });
    const entries = copies?.results;
    const ids = entries?.[0]?.new_model_ids;
    if (!Array.isArray(entries) || entries.length !== 1 || entries[0]?.source_model_id !== template.modelId
      || !Array.isArray(ids) || ids.length !== 1 || !validId(ids[0]) || cache.usedIds.has(ids[0])) {
      throw invalid(`PreForm did not return exactly one new copy of ${label(job)}.`);
    }
    const modelId = ids[0];
    cache.usedIds.add(modelId);
    await request('/v1/scene/model/update/', {
      scene_id: sceneId, model_ids: [modelId], name: label(job), lock: lockMode,
    });
    return { ...job, ...template.importFields, lockMode, modelId };
  }

  return { importModel };
}

module.exports = { createPreformModelImporter };
