const fs = require('node:fs');
const path = require('node:path');
const { pipeline } = require('node:stream/promises');
const { normalizePreformBuildDiagnostics } = require('./preformPackingDiagnostics');

const isRemotePreformManifest = (manifest) => manifest?.execution?.mode === 'remote';

function createPreformExecutionService({ localService = require('./preformBuildService'), workerClient, requestJournal,
  env = process.env } = {}) {
  const mode = () => {
    const value = String(env.PREFORM_EXECUTION_MODE || 'local').trim().toLowerCase();
    if (!['local', 'remote'].includes(value)) throw new Error('PREFORM_EXECUTION_MODE must be local or remote.');
    return value;
  };
  let client = workerClient;
  let journal = requestJournal;
  const requests = () => journal ||= require('./preformWorkerRequests').createPreformWorkerRequests({ env });
  const remote = () => {
    if (mode() !== 'remote') {
      const error = new Error('This build is stored on the remote PreForm worker. Enable remote mode to access it.');
      error.status = 409; throw error;
    }
    if (!client) client = require('./preformWorkerClient').createPreformWorkerClient({ env });
    return client;
  };
  const requireShop = (shop) => {
    if (!String(shop || '').trim()) throw new Error('A shop is required for remote PreForm work.');
    return shop;
  };
  function completePreformWorkerRequest(result) {
    if (!result?.workerRequest) return;
    // SQLite has already committed the project. A cleanup failure must not make
    // an operator repeat a successful stock operation.
    try { requests().acknowledge(result.workerRequest); }
    catch (_) { console.warn('PreForm request cleanup failed; the saved build remains available.'); }
  }
  async function runRemoteJob({ shop, operation, payload, onProgress }) {
    const worker = remote();
    const workerRequest = requests().getOrCreate({ shop: requireShop(shop), operation, payload });
    try {
      const result = await worker.runJob({ shop, operation, payload, jobId: workerRequest.jobId,
        ...(typeof onProgress === 'function' ? { onProgress } : {}),
        ...(workerRequest.resumed ? { resumeExisting: true } : {}) });
      return { ...result, workerRequest };
    } catch (error) {
      if (error.mayStillBeRunning === false) completePreformWorkerRequest({ workerRequest });
      throw error;
    }
  }
  function validateRemoteArtifact(shop, manifest, file) {
    if (!isRemotePreformManifest(manifest)) throw new Error('Remote build metadata is missing.');
    const root = String(manifest.buildDir || '').replace(/\/+$/, '');
    if (!root.startsWith('preform-worker://') || !String(file || '').startsWith(`${root}/`)) {
      const error = new Error('Saved build file not found.'); error.status = 404; throw error;
    }
    require('./preformWorkerClient').validateArtifactHandle({ shop, file });
  }
  return {
    ...localService,
    isRemotePreformManifest,
    completePreformWorkerRequest,
    async preparePreformBuildFromQueueItems(items, settings = {}, { shop, onProgress } = {}) {
      if (mode() === 'local') return localService.preparePreformBuildFromQueueItems(items, settings,
        ...(typeof onProgress === 'function' ? [{ onProgress }] : []));
      const result = await runRemoteJob({ shop, operation: 'prepare', payload: { items, settings }, onProgress });
      if (!isRemotePreformManifest(result?.manifest)) throw new Error('The PreForm worker returned invalid build metadata.');
      // Keep only a small metadata copy for the existing manifest download route.
      // Models, native FORM files and preview meshes remain on the worker.
      const buildId = String(result.manifest.buildId || '');
      if (!/^sls-build-[A-Za-z0-9._-]+$/.test(buildId)) throw new Error('The PreForm worker returned an invalid build id.');
      const root = path.resolve(env.PRINT_STL_DOWNLOAD_DIR || path.join(__dirname, 'tmp/preform-builds'));
      const directory = path.join(root, buildId);
      fs.mkdirSync(directory, { recursive: true });
      const manifestPath = path.join(directory, 'manifest.json');
      fs.writeFileSync(manifestPath, JSON.stringify(result.manifest, null, 2));
      return { ...result, manifestPath };
    },
    async updateSavedPreformProject(args) {
      if (!isRemotePreformManifest(args.project?.manifest)) {
        return localService.updateSavedPreformProject(args);
      }
      const { shop, onProgress, ...payload } = args;
      return runRemoteJob({ shop, operation: 'update', payload, onProgress });
    },
    async openDriveModelFileStreamForSku(sku, settings = {}, options = {}) {
      if (mode() !== 'remote' || !options.preview) return localService.openDriveModelFileStreamForSku(sku, settings, options);
      const file = await localService.getDriveModelFileForSku(sku, settings);
      if (!file) return null;
      if (!/\.form$/i.test(file.name || '')) {
        return localService.openDriveModelFileStreamForSku(sku, settings, { ...options, resolvedFile: file });
      }
      const shop = requireShop(options.shop);
      const result = await runRemoteJob({ shop, operation: 'preview', payload: { sku, settings } });
      if (!result?.previewFile || !result.file) throw new Error('The PreForm worker could not create a model preview.');
      const response = await remote().openArtifact({ shop, file: result.previewFile });
      const previewBuffer = await response.buffer();
      completePreformWorkerRequest(result);
      return { file: result.file, previewBuffer };
    },
    async sendPreformArtifact({ shop, manifest, file, filename, res }) {
      validateRemoteArtifact(shop, manifest, file);
      const response = await remote().openArtifact({ shop: requireShop(shop), file });
      res.setHeader('Content-Type', /\.stl$/i.test(filename || file) ? 'model/stl' : 'application/octet-stream');
      res.setHeader('Cache-Control', 'private, no-store');
      const size = response.headers.get('content-length');
      if (size) res.setHeader('Content-Length', size);
      if (filename) res.setHeader('Content-Disposition', `attachment; filename="${String(filename).replace(/[^A-Za-z0-9 ._-]/g, '_')}"`);
      await pipeline(response.body, res);
    },
    async sendPreformTaskDiagnostic({ shop, task, res }) {
      const diagnostic = task?.status === 'failed' && task.error?.code === 'PREFORM_PACKING_INVALID'
        ? normalizePreformBuildDiagnostics(task.error.buildDiagnostics, { allowLocal: true }) : undefined;
      const missing = () => Object.assign(new Error('Failed build review file not found.'), { status: 404 });
      if (!diagnostic) throw missing();
      const file = diagnostic.formFilePath;
      let source;
      if (file.startsWith('preform-worker://')) {
        require('./preformWorkerClient').validateArtifactHandle({ shop: requireShop(shop), file });
        source = (await remote().openArtifact({ shop, file })).body;
      } else {
        let target;
        try {
          const directory = fs.realpathSync(path.resolve(env.PRINT_STL_DOWNLOAD_DIR || path.join(__dirname, 'tmp/preform-builds')));
          target = fs.realpathSync(file);
          if (!target.startsWith(`${directory}${path.sep}`) || !fs.statSync(target).isFile()) throw missing();
        } catch (_) { throw missing(); }
        source = fs.createReadStream(target);
      }
      res.setHeader('Content-Type', 'application/octet-stream');
      res.setHeader('Cache-Control', 'private, no-store');
      res.setHeader('Content-Disposition', `attachment; filename="${diagnostic.filename}"`);
      res.setHeader('X-PreForm-Review-Status', 'invalid');
      res.setHeader('X-PreForm-Review-Warning', 'Failed layout: review only. Do not print this file.');
      await pipeline(source, res);
    },
  };
}

let defaultService;
function getService() { return defaultService ||= createPreformExecutionService(); }
module.exports = { createPreformExecutionService, isRemotePreformManifest,
  preparePreformBuildFromQueueItems: (...args) => getService().preparePreformBuildFromQueueItems(...args),
  updateSavedPreformProject: (...args) => getService().updateSavedPreformProject(...args),
  openDriveModelFileStreamForSku: (...args) => getService().openDriveModelFileStreamForSku(...args),
  sendPreformArtifact: (...args) => getService().sendPreformArtifact(...args),
  completePreformWorkerRequest: (...args) => getService().completePreformWorkerRequest(...args),
  sendPreformTaskDiagnostic: (...args) => getService().sendPreformTaskDiagnostic(...args),
};
