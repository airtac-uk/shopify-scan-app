'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const { createRequire } = require('node:module');
const path = require('node:path');
const { Readable } = require('node:stream');
const test = require('node:test');
const vm = require('node:vm');
const { Response } = require('node-fetch');
const { createPreformExecutionService } = require('../preformExecutionService');

const source = require.resolve('../preformBuildService');
const localRequire = createRequire(source);
const triangle = Buffer.from('solid A\nfacet normal 0 0 1\nouter loop\nvertex 1 0 0\nvertex 0 1 0\nvertex 0 0 0\nendloop\nendfacet\nendsolid A');

function fixture(mode = 'local') {
  const metadata = { id: 'A-file', name: 'A.stl', modifiedTime: 'v1', size: String(triangle.length) };
  const drive = { file: metadata, bytes: triangle, status: 200, lookups: 0, media: [] };
  const timers = new Set();
  const fetch = async (url, options) => {
    const target = new URL(url);
    assert.equal(target.hostname, 'www.googleapis.com');
    if (target.searchParams.get('alt') !== 'media') {
      drive.lookups++;
      return new Response(JSON.stringify({ files: drive.file ? [drive.file] : [] }));
    }
    const response = new Response(Readable.from(drive.bytes), { size: options.size, status: drive.status });
    drive.media.push(response);
    return response;
  };
  fetch.Response = Response;
  const context = vm.createContext({
    __dirname: path.dirname(source), Buffer, URL, module: { exports: {} },
    process: { env: { GOOGLE_API_KEY: 'fixture-key' } },
    require(name) {
      if (name === 'node-fetch') return fetch;
      if (name === 'node:timers') return {
        setTimeout(callback, ms) {
          const timer = { callback, ms, unref() {} };
          timers.add(timer);
          return timer;
        },
        clearTimeout(timer) { timers.delete(timer); },
      };
      return localRequire(name);
    },
  });
  vm.runInContext(fs.readFileSync(source, 'utf8'), context);
  const service = createPreformExecutionService({ localService: context.module.exports, env: { PREFORM_EXECUTION_MODE: mode } });
  const open = (options = {}) => service.openDriveModelFileStreamForSku('A', {}, { preview: true, shop: 'shop-1', ...options });
  return { service, open, drive, timers };
}

for (const mode of ['local', 'remote']) {
  test(`${mode} previews share media, recheck Drive once per request and allow fresh orientation on every read`, async () => {
    const { service, open, drive, timers } = fixture(mode);
    const [a, b] = await Promise.all([open(), open()]);
    assert.equal(drive.lookups, 2);
    assert.equal(drive.media.length, 1);
    assert.notEqual(a.response.body, b.response.body);
    assert.equal(a.response.headers.get('content-length'), String(triangle.length));
    const rotated = service.transformStlBufferOrientation(await a.response.buffer(), { x: Math.PI / 2, y: 0, z: 0 });
    assert.notDeepEqual(rotated, triangle);
    assert.deepEqual(await b.response.buffer(), triangle);
    assert.deepEqual(await (await open()).response.buffer(), triangle);
    assert.equal(drive.media.length, 1);
    assert.equal(timers.size, 1);
    const [expiry] = timers;
    assert.equal(expiry.ms, 300000);
    expiry.callback();
    await open();
    assert.equal(drive.media.length, 2);
    drive.file = null;
    assert.equal(await open(), null);
    assert.equal(drive.lookups, 5);
    assert.equal(drive.media.length, 2);
  });
}

test('raw preview bytes are scoped by shop, file id, modification time and size', async () => {
  const { open, drive } = fixture();
  await open();
  await open({ shop: 'shop-2' });
  drive.file.id = 'another-file';
  await open();
  drive.file.modifiedTime = 'v2';
  await open();
  drive.bytes = Buffer.concat([triangle, Buffer.from('\n')]);
  drive.file.size = String(drive.bytes.length);
  assert.deepEqual(await (await open()).response.buffer(), drive.bytes);
  assert.equal(drive.media.length, 5);
});

test('regular downloads and oversized, unscoped, unversioned or non-STL previews pass through as streams', async () => {
  const { open, drive, timers } = fixture();
  const direct = async options => {
    const { response } = await open(options);
    assert.equal(response, drive.media.at(-1));
    assert.equal(response.bodyUsed, false);
    response.body.destroy();
  };
  await direct({ preview: false });
  await direct({ shop: '' });
  await direct({ shop: undefined });
  for (const changes of [{ name: 'A.3mf' }, { name: 'A.stl', size: '10485761' }, { size: '' }, { size: '20', modifiedTime: '' }]) {
    Object.assign(drive.file, changes);
    await direct();
  }
  assert.equal(timers.size, 0);
});

test('failed or incomplete Drive media does not poison subsequent previews', async () => {
  const { open, drive, timers } = fixture();
  drive.status = 403;
  await assert.rejects(open(), /STL preview/);
  drive.status = 200;
  drive.bytes = triangle.subarray(0, 10);
  await assert.rejects(open(), /STL preview/);
  drive.bytes = Buffer.concat([triangle, triangle]);
  await assert.rejects(open(), /STL preview/);
  assert.equal(timers.size, 0);
  drive.bytes = triangle;
  assert.deepEqual(await (await open()).response.buffer(), triangle);
  assert.equal(drive.media.length, 4);
});

test('least-recently-used previews are evicted at both the byte and entry limits', async () => {
  for (const [capacity, bytes] of [[32, triangle], [3, Buffer.alloc(9 * 1024 * 1024)]]) {
    const { open, drive, timers } = fixture();
    drive.bytes = bytes;
    drive.file.size = String(bytes.length);
    const preview = async id => {
      drive.file.id = String(id);
      (await open()).response.body.destroy();
    };
    for (let index = 0; index < capacity; index++) await preview(index);
    await preview(0);
    await preview(capacity);
    await preview(0);
    assert.equal(drive.media.length, capacity + 1);
    await preview(1);
    assert.equal(drive.media.length, capacity + 2);
    assert.equal(timers.size, capacity);
  }
});
