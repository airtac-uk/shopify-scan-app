const express = require('express');
const path = require('path');
const crypto = require('crypto');
const { projectError } = require('./preformProjects');

const MAX_FILE_BYTES = 100 * 1024 * 1024;
const EXTENSIONS = ['stl', '3mf', 'form', 'step', 'stp'];
const validId = (id) => /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(String(id || ''));

function createPrintUploadRouter({ store, resolveAuth, service }) {
  const router = express.Router();
  const active = new Set();
  function fail(res, err) { return res.status(err.status || 500).json({ success: false, error: err.message || 'File upload failed.' }); }
  function authenticate(req, res, next) {
    const auth = resolveAuth(req, res, { requireUser: true });
    if (!auth) return;
    req.printUploadAuth = auth;
    next();
  }
  async function folders(shop) { return service.getPrintUploadFolders(store.getPrintQueueSettings({ shop })); }
  router.get('/api/print-queue/uploads/config', authenticate, async (req, res) => {
    try { return res.json({ success: true, folders: await folders(req.printUploadAuth.shop), maxFileBytes: MAX_FILE_BYTES, extensions: EXTENSIONS }); }
    catch (err) { return fail(res, err); }
  });
  router.post('/api/print-queue/uploads', authenticate, async (req, res) => {
    try {
      const { shop } = req.printUploadAuth;
      const body = req.body || {};
      const fileName = String(body.fileName || '').trim();
      const title = String(body.title || '').trim();
      const notes = String(body.notes || '').trim();
      const size = Number(body.size);
      const quantity = Number(body.quantity);
      const extension = path.extname(fileName).slice(1).toLowerCase();
      if (!validId(body.id) || !fileName || fileName.length > 255 || /[\\/\x00-\x1f\x7f]/.test(fileName) || !EXTENSIONS.includes(extension)) {
        throw projectError('Choose an STL, 3MF, FORM, STEP or STP file with a valid filename.', 400);
      }
      if (!Number.isInteger(size) || size < 1 || size > MAX_FILE_BYTES) throw projectError('Files must be non-empty and no larger than 100 MB.', 400);
      if (!title || title.length > 200 || notes.length > 4000 || !Number.isInteger(quantity) || quantity < 1 || quantity > 1000) {
        throw projectError('Enter a job name, a whole-number quantity from 1 to 1000, and instructions up to 4000 characters.', 400);
      }
      const available = await folders(shop);
      const folder = available.find((entry) => entry.id === body.folderId) || (!body.folderId && available.length === 1 ? available[0] : null);
      if (!folder?.writable) throw projectError('Choose a writable upload folder in Google Drive.', 422);
      const upload = store.beginPrintQueueUpload({ shop, id: body.id, metadata: {
        fileName, title, notes, size, quantity, folderId: folder.id, queueKey: body.queueKey === 'fdm' ? 'fdm' : 'sls',
      } });
      return res.json({ success: true, uploadId: upload.id, contentUrl: `/api/print-queue/uploads/${upload.id}/content`, complete: Boolean(upload.queueItemId),
        createdItems: upload.queueItemId ? [store.getPrintQueueItem({ shop, id: upload.queueItemId })].filter(Boolean) : [],
      });
    } catch (err) { return fail(res, err); }
  });
  router.put('/api/print-queue/uploads/:id/content', authenticate, express.raw({ type: 'application/octet-stream', limit: MAX_FILE_BYTES }), async (req, res) => {
    let lock;
    try {
      const { shop, userId } = req.printUploadAuth;
      const id = String(req.params.id || '');
      if (!validId(id)) throw projectError('Upload not found.', 404);
      const upload = store.getPrintQueueUpload({ shop, id });
      if (!upload) throw projectError('Upload not found.', 404);
      const lockKey = JSON.stringify([shop, id]);
      if (active.has(lockKey)) throw projectError('This file is already uploading. Wait for it to finish.', 409);
      lock = lockKey; active.add(lock);
      if (!upload.queueItemId) {
        if (!Buffer.isBuffer(req.body) || req.body.length !== upload.metadata.size) throw projectError('The complete file was not received. Please retry.', 400);
        if (upload.file?.md5Checksum && upload.file.md5Checksum !== crypto.createHash('md5').update(req.body).digest('hex')) {
          throw projectError('This upload reference belongs to different file contents. Select the file again.', 409);
        }
        if (!upload.file) {
          const allowed = await folders(shop);
          if (!allowed.some((folder) => folder.id === upload.metadata.folderId && folder.writable)) throw projectError('The selected upload folder is no longer available.', 422);
          const file = await service.uploadPrintModelToDrive({ fileName: upload.metadata.fileName, buffer: req.body, folderId: upload.metadata.folderId, uploadId: id, shop });
          store.savePrintQueueUploadFile({ shop, id, file });
        }
      }
      const queueItemId = store.completePrintQueueUpload({ shop, id, createItem: ({ metadata, file }) => {
        const [item] = store.addPrintQueueItems({ shop, createdBy: userId, items: [{
          queueKey: metadata.queueKey, sourceType: 'custom', typeRaw: 'CUSTOM', title: metadata.title,
          quantity: metadata.quantity, notes: metadata.notes, customFileName: metadata.fileName,
          customFileUrl: file.webViewLink || `https://drive.google.com/file/d/${encodeURIComponent(file.id)}/view`, stageKey: 'needs_printed',
        }] });
        if (metadata.queueKey === 'sls' && !['.form', '.step', '.stp'].includes(path.extname(metadata.fileName).toLowerCase())) {
          const sku = `DRIVEFILE:${Buffer.from(file.id).toString('hex').toUpperCase()}`;
          store.flagPrintOrientationRequests({ shop, requestedBy: userId, requirements: [{ sku, status: 'missing', driveFile: file }] });
        }
        return item;
      } });
      return res.json({ success: true, createdItems: [store.getPrintQueueItem({ shop, id: queueItemId })].filter(Boolean), createdCount: 1 });
    } catch (err) { return fail(res, err); }
    finally { if (lock) active.delete(lock); }
  });
  router.use((err, req, res, next) => {
    if (err.type === 'entity.too.large') return fail(res, projectError('Files must be no larger than 100 MB.', 413));
    return next(err);
  });
  return router;
}

module.exports = { createPrintUploadRouter, MAX_FILE_BYTES };
