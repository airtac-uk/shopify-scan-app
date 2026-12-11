const { projectError } = require('./preformProjects');

function createPrintQueueUploadStore(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS print_queue_uploads (
    shop TEXT NOT NULL, id TEXT NOT NULL, metadataJson TEXT NOT NULL,
    driveFileJson TEXT, queueItemId INTEGER, createdAt TEXT NOT NULL, updatedAt TEXT NOT NULL,
    PRIMARY KEY (shop, id)
  )`);
  const read = ({ shop, id }) => {
    const row = db.prepare('SELECT * FROM print_queue_uploads WHERE shop = ? AND id = ?').get(shop, id);
    return row ? { id: row.id, metadata: JSON.parse(row.metadataJson), file: row.driveFileJson ? JSON.parse(row.driveFileJson) : null, queueItemId: row.queueItemId } : null;
  };
  return {
    getPrintQueueUpload: read,
    beginPrintQueueUpload({ shop, id, metadata }) {
      return db.transaction(() => {
        const existing = read({ shop, id });
        if (existing) {
          if (['fileName', 'size', 'folderId', 'queueKey'].some((key) => existing.metadata[key] !== metadata[key])) {
            throw projectError('This upload reference belongs to a different file. Select the file again.', 409);
          }
          if (existing.queueItemId) return existing;
        }
        const now = new Date().toISOString();
        db.prepare(`INSERT INTO print_queue_uploads (shop,id,metadataJson,createdAt,updatedAt) VALUES (?,?,?,?,?)
          ON CONFLICT(shop,id) DO UPDATE SET metadataJson=excluded.metadataJson,updatedAt=excluded.updatedAt`)
          .run(shop, id, JSON.stringify(metadata), now, now);
        return read({ shop, id });
      })();
    },
    savePrintQueueUploadFile({ shop, id, file }) {
      db.prepare('UPDATE print_queue_uploads SET driveFileJson = ?, updatedAt = ? WHERE shop = ? AND id = ?')
        .run(JSON.stringify(file), new Date().toISOString(), shop, id);
      return read({ shop, id });
    },
    completePrintQueueUpload({ shop, id, createItem }) {
      return db.transaction(() => {
        const upload = read({ shop, id });
        if (!upload?.file) throw projectError('The file has not finished uploading to Google Drive.', 409);
        if (upload.queueItemId) return upload.queueItemId;
        const item = createItem(upload);
        if (!item?.id) throw projectError('Could not save the print job. Please retry.', 500);
        db.prepare('UPDATE print_queue_uploads SET queueItemId = ?, updatedAt = ? WHERE shop = ? AND id = ?')
          .run(item.id, new Date().toISOString(), shop, id);
        return item.id;
      })();
    },
  };
}

module.exports = { createPrintQueueUploadStore };
