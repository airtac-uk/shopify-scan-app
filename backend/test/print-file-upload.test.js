const test = require('node:test');
const assert = require('node:assert/strict');
const Database = require('better-sqlite3');
const { createPrintQueueUploadStore } = require('../printQueueUploads');
const { createPrintOrientationRequestStore } = require('../printOrientationRequests');
const { createPrintUploadRouter } = require('../printUploadRoutes');
const id = 'b7da9199-c179-4ae8-9971-bbd990d1f20b';
const metadata = { id, fileName: 'handstop.stl', size: 12, title: 'Handstop trial', quantity: 4, notes: 'Black; keep together', folderId: 'uploads', queueKey: 'sls' };
const driveFile = { id: 'DriveCase_File', name: metadata.fileName, size: '12', modifiedTime: 'version-1', webViewLink: 'https://drive.google.com/file/d/DriveCase_File/view' };
const clone = (value) => JSON.parse(JSON.stringify(value));

function fixture(t) {
  const db = new Database(':memory:'); t.after(() => db.close());
  db.exec('CREATE TABLE jobs (id INTEGER PRIMARY KEY AUTOINCREMENT, shop TEXT, item TEXT)');
  const uploads = createPrintQueueUploadStore(db);
  const orientations = createPrintOrientationRequestStore(db);
  const state = { uploads: 0, failUpload: false, failSave: false, writable: true, waiting: null };
  const store = { ...uploads, ...orientations,
    getPrintQueueSettings: () => ({}),
    addPrintQueueItems: ({ shop, items }) => items.map((item) => {
      const result = db.prepare('INSERT INTO jobs (shop,item) VALUES (?,?)').run(shop, JSON.stringify(item));
      if (state.failSave) throw new Error('Could not save queue item');
      return { ...item, id: Number(result.lastInsertRowid) };
    }),
    getPrintQueueItem: ({ shop, id: itemId }) => { const row = db.prepare('SELECT id,item FROM jobs WHERE shop = ? AND id = ?').get(shop, itemId); return row ? { ...JSON.parse(row.item), id: row.id } : null; },
  };
  const router = createPrintUploadRouter({ store,
    resolveAuth: (req, res, options) => {
      assert.equal(options.requireUser, true);
      if (!req.auth) { res.status(401).json({ success: false }); return null; }
      return req.auth;
    },
    service: {
      getPrintUploadFolders: async () => [{ id: 'uploads', name: 'Print Queue Uploads', writable: state.writable }],
      uploadPrintModelToDrive: async ({ buffer, fileName, folderId }) => {
        state.uploads += 1;
        assert.equal(buffer.length, 12); assert.match(fileName, /\.(stl|3mf|form|step|stp)$/i); assert.equal(folderId, 'uploads');
        if (state.waiting) await state.waiting;
        if (state.failUpload) { const error = new Error('Drive upload denied'); error.status = 422; throw error; }
        return { ...driveFile, name: fileName };
      },
    },
  });
  async function call(method, endpoint, { body = {}, auth = { shop: 'shop-a', userId: 'operator' }, params = { id } } = {}) {
    const layer = router.stack.find((entry) => entry.route?.path === endpoint && entry.route.methods[method.toLowerCase()]);
    let result, status = 200;
    const res = { status: (code) => { status = code; return res; }, json: (value) => { result = clone(value); } };
    const req = { body, params, auth, _body: true, headers: {}, method, query: {} };
    const run = async (index) => {
      if (index >= layer.route.stack.length) return;
      let next;
      await layer.route.stack[index].handle(req, res, () => { next = run(index + 1); return next; });
      if (next) await next;
    };
    await run(0);
    return { status, data: result };
  }
  const begin = (overrides = {}) => call('POST', '/api/print-queue/uploads', { body: { ...metadata, ...overrides } });
  const content = (options = {}) => call('PUT', '/api/print-queue/uploads/:id/content', { body: Buffer.alloc(12), ...options });
  return { db, store, state, call, begin, content };
}

test('file drops create a custom Needs Printed card with quantity and instructions and flag STL orientation', async (t) => {
  const f = fixture(t);
  assert.equal((await f.begin()).status, 200);
  const response = await f.content();
  assert.equal(response.status, 200);
  const item = response.data.createdItems[0];
  assert.equal(item.sourceType, 'custom'); assert.equal(item.stageKey, 'needs_printed');
  assert.equal(item.title, metadata.title); assert.equal(item.quantity, 4); assert.equal(item.notes, metadata.notes);
  assert.equal(item.customFileUrl, driveFile.webViewLink);
  const flags = f.store.listPrintOrientationRequests({ shop: 'shop-a' });
  assert.equal(flags.length, 1); assert.equal(flags[0].driveFile.id, driveFile.id);
  assert.match(flags[0].sku, /^DRIVEFILE:/);
});

test('retrying a successful upload never creates a duplicate file or queue item', async (t) => {
  const f = fixture(t); await f.begin(); const first = await f.content();
  const existing = (await f.begin()).data;
  assert.equal(existing.complete, true);
  assert.equal(existing.createdItems[0].id, first.data.createdItems[0].id);
  const retry = await f.content();
  assert.equal(retry.data.createdItems[0].id, first.data.createdItems[0].id);
  assert.equal(f.state.uploads, 1); assert.equal(f.db.prepare('SELECT COUNT(*) n FROM jobs').get().n, 1);
});

test('a failed Drive upload creates no queue card and keeps the job details for retry', async (t) => {
  const f = fixture(t); await f.begin(); f.state.failUpload = true;
  assert.equal((await f.content()).status, 422); assert.equal(f.db.prepare('SELECT COUNT(*) n FROM jobs').get().n, 0);
  assert.equal(f.store.getPrintQueueUpload({ shop: 'shop-a', id }).metadata.notes, metadata.notes);
  f.state.failUpload = false; assert.equal((await f.content()).status, 200);
});

test('queue save failure rolls back the job but reuses the already uploaded Drive file on retry', async (t) => {
  const f = fixture(t); await f.begin(); f.state.failSave = true;
  assert.equal((await f.content()).status, 500); assert.equal(f.db.prepare('SELECT COUNT(*) n FROM jobs').get().n, 0);
  f.state.failSave = false; assert.equal((await f.content()).status, 200); assert.equal(f.state.uploads, 1);
});

test('native FORM files and FDM uploads are queued without a separate orientation flag', async (t) => {
  for (const overrides of [{ fileName: 'native.form' }, { queueKey: 'fdm' }]) {
    const f = fixture(t); await f.begin(overrides); assert.equal((await f.content()).status, 200);
    assert.deepEqual(f.store.listPrintOrientationRequests({ shop: 'shop-a' }), []);
  }
});

test('upload APIs require an operator and isolate each shop’s pending files', async (t) => {
  const f = fixture(t);
  assert.equal((await f.call('GET', '/api/print-queue/uploads/config', { auth: null })).status, 401);
  assert.equal((await f.call('POST', '/api/print-queue/uploads', { body: metadata, auth: null })).status, 401);
  await f.begin();
  assert.equal((await f.content({ auth: { shop: 'other-shop', userId: 'operator' } })).status, 404);
  assert.equal(f.state.uploads, 0);
});

test('invalid metadata, disallowed folders, empty files and incomplete transfers never create Drive files', async (t) => {
  const f = fixture(t);
  for (const input of [{ fileName: '../file.stl' }, { fileName: 'script.exe' }, { size: 0 }, { size: 101 * 1024 * 1024 }, { quantity: 0 }, { quantity: 1.5 }, { quantity: 1001 }, { title: '' }, { notes: 'x'.repeat(4001) }, { folderId: 'unrelated-private-folder' }]) {
    assert.ok((await f.begin(input)).status >= 400);
  }
  await f.begin(); assert.equal((await f.content({ body: Buffer.alloc(2) })).status, 400);
  f.state.writable = false; assert.equal((await f.content()).status, 422);
  assert.equal(f.state.uploads, 0);
});

test('an upload reference cannot be reused for a different file', async (t) => {
  const f = fixture(t); await f.begin(); assert.equal((await f.begin({ fileName: 'another.stl' })).status, 409);
});

for (const fileName of ['assembly.step', 'bracket.stp', 'BRACKET.STEP', 'ASSEMBLY.STP']) {
  test(`${fileName} uploads to Drive and retains its filename, quantity and instructions`, async (t) => {
    const f = fixture(t);
    const result = await f.begin({ fileName }); assert.equal(result.status, 200);
    const uploaded = await f.content(); assert.equal(uploaded.status, 200);
    const item = uploaded.data.createdItems[0];
    assert.equal(item.customFileName, fileName); assert.equal(item.quantity, metadata.quantity);
    assert.equal(item.notes, metadata.notes); assert.equal(f.state.uploads, 1);
    assert.deepEqual(f.store.listPrintOrientationRequests({ shop: 'shop-a' }), []);
    await f.content(); assert.equal(f.state.uploads, 1);
  });
}

test('concurrent retries share no Drive mutation and create one queue item', async (t) => {
  const f = fixture(t); await f.begin(); let finish;
  f.state.waiting = new Promise((resolve) => { finish = resolve; });
  const first = f.content();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal((await f.content()).status, 409);
  finish(); assert.equal((await first).status, 200); assert.equal(f.state.uploads, 1);
});
