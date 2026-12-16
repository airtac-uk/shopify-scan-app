'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { resolveConnections } = require('../connections');

const primaryToken = `fdmb_${'a'.repeat(43)}`, developmentToken = `fdmb_${'b'.repeat(43)}`;
function fixture(t) {
  const directory = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'fdm-connections-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  return { directory, config: { appUrl: 'https://scan.example/', token: primaryToken, bridgeId: 'workshop-mac',
    stateDir: path.join(directory, 'state'), printingEnabled: false, printers: [{ id: 'phoebe', model: 'H2S' }] } };
}
const development = extra => ({ id: 'development', name: 'Development', appUrl: 'http://127.0.0.1:3000/',
  token: developmentToken, bridgeId: 'workshop-mac', ...extra });

test('existing single-app configurations retain the primary journal path and all private identity fields', t => {
  const f = fixture(t), before = structuredClone(f.config);
  const entries = resolveConnections(f.config);
  assert.deepEqual(entries, [{ id: 'production', name: 'Production', appUrl: 'https://scan.example', token: primaryToken,
    bridgeId: 'workshop-mac', stateDir: f.config.stateDir, primary: true }]);
  assert.deepEqual(f.config, before); assert.deepEqual(fs.readdirSync(f.directory), []);
  assert.equal(entries[0].printingEnabled, undefined); assert.equal(entries[0].printers, undefined);
});

test('a secondary app has an independent derived journal without changing the existing production journal or shared printers', t => {
  const f = fixture(t); fs.mkdirSync(f.config.stateDir, { mode: 0o700 });
  const journal = path.join(f.config.stateDir, 'journal.json'); fs.writeFileSync(journal, 'existing production journal', { mode: 0o600 });
  f.config.connections = [development()]; const before = structuredClone(f.config);
  const entries = resolveConnections(f.config);
  assert.deepEqual(entries.map(({ id, name, appUrl, stateDir, primary }) => ({ id, name, appUrl, stateDir, primary })), [
    { id: 'production', name: 'Production', appUrl: 'https://scan.example', stateDir: f.config.stateDir, primary: true },
    { id: 'development', name: 'Development', appUrl: 'http://127.0.0.1:3000', stateDir: path.join(f.config.stateDir, 'apps', 'development'), primary: false },
  ]);
  assert.equal(entries[1].token, developmentToken); assert.equal(entries[1].bridgeId, 'workshop-mac');
  assert.equal(fs.readFileSync(journal, 'utf8'), 'existing production journal');
  assert.deepEqual(fs.readdirSync(f.config.stateDir), ['journal.json']); assert.deepEqual(f.config, before);
});

test('only HTTPS or explicit loopback HTTP app origins are accepted, without embedded credentials or endpoint paths', t => {
  const f = fixture(t);
  for (const appUrl of ['http://127.0.0.1:3000', 'http://localhost:3000', 'http://[::1]:3000', 'https://testing.example']) {
    const entries = resolveConnections({ ...f.config, connections: [development({ appUrl })] });
    assert.equal(entries[1].appUrl, new URL(appUrl).origin);
  }
  for (const appUrl of ['http://scan.example', 'http://192.168.1.2:3000', 'file:///tmp/app', 'ftp://scan.example',
    'https://name:private-password@scan.example', 'https://scan.example/print', 'https://scan.example/?token=private-secret',
    'https://scan.example/#private-secret', 'https://scan.example/\n', 'invalid-private-secret']) {
    assert.throws(() => resolveConnections({ ...f.config, connections: [development({ appUrl })] }), error => {
      assert.doesNotMatch(error.message, /private-password|private-secret/); return true;
    });
  }
});

test('normalized origins and local loopback aliases cannot create duplicate connections to the same app', t => {
  const f = fixture(t);
  assert.throws(() => resolveConnections({ ...f.config, connections: [development({ appUrl: 'https://SCAN.example:443/' })] }), /different app origin/);
  for (const appUrl of ['http://localhost:3000', 'http://[::1]:3000']) {
    assert.throws(() => resolveConnections({ ...f.config, connections: [development(), development({ id: 'other', name: 'Other',
      appUrl, token: `fdmb_${'c'.repeat(43)}` })] }), /different app origin/);
  }
});

test('safe unique IDs keep every secondary journal in a distinct child directory and reject path overrides', t => {
  const f = fixture(t);
  const valid = resolveConnections({ ...f.config, connections: [development(), development({ id: 'staging-2', name: 'Staging',
    appUrl: 'https://staging.example', token: `fdmb_${'c'.repeat(43)}` })] });
  assert.deepEqual(valid.map(entry => entry.stateDir), [f.config.stateDir, path.join(f.config.stateDir, 'apps', 'development'),
    path.join(f.config.stateDir, 'apps', 'staging-2')]);
  assert.equal(new Set(valid.map(entry => entry.stateDir)).size, 3);
  for (const id of ['production', '../production', 'apps/production', '..', '.', 'Production', '', 'x'.repeat(49), 'dev\nprivate']) {
    assert.throws(() => resolveConnections({ ...f.config, connections: [development({ id })] }));
  }
  for (const field of ['stateDir', 'primary', 'printingEnabled', 'printers', 'slicer', 'apps']) {
    assert.throws(() => resolveConnections({ ...f.config, connections: [development({ [field]: f.config.stateDir })] }), /accept only/);
  }
  assert.throws(() => resolveConnections({ ...f.config, connections: [development(), development({ appUrl: 'https://other.example', token: `fdmb_${'c'.repeat(43)}` })] }), /unique/);
  assert.throws(() => resolveConnections({ ...f.config, connections: [development({ name: 'production' })] }), /unique/);
});

test('each endpoint needs its own bounded scoped token and bridge identity, with safe errors for malformed inputs', t => {
  const f = fixture(t);
  assert.throws(() => resolveConnections({ ...f.config, connections: [development({ token: primaryToken })] }), /own scoped bridge token/);
  for (const token of ['', 'private-token', `${developmentToken}extra`, 'Bearer private-token']) {
    assert.throws(() => resolveConnections({ ...f.config, connections: [development({ token })] }), error => {
      assert.doesNotMatch(error.message, /private-token|fdmb_/); return true;
    });
  }
  for (const bridgeId of ['', 'contains spaces', '../private-secret', 'x'.repeat(201)]) {
    assert.throws(() => resolveConnections({ ...f.config, connections: [development({ bridgeId })] }), error => {
      assert.doesNotMatch(error.message, /private-secret/); return true;
    });
  }
  assert.equal(resolveConnections({ ...f.config, bridgeId: 'b'.repeat(200) })[0].bridgeId.length, 200);
});

test('connection list and labels are bounded and invalid configuration never writes state or leaks credentials', t => {
  const f = fixture(t);
  for (const config of [null, [], 'private-secret']) assert.throws(() => resolveConnections(config), /JSON object/);
  for (const connections of [null, {}, 'private-secret', Array.from({ length: 9 }, () => development())]) {
    assert.throws(() => resolveConnections({ ...f.config, connections }), /at most eight/);
  }
  for (const name of ['', ' ', 'x'.repeat(81), 'dev\nprivate-secret']) {
    assert.throws(() => resolveConnections({ ...f.config, connections: [development({ name })] }), error => {
      assert.doesNotMatch(error.message, /private-secret/); return true;
    });
  }
  for (const stateDir of ['', 'relative/private-secret', '/', `/private/tmp/invalid\0private-secret`]) {
    assert.throws(() => resolveConnections({ ...f.config, stateDir }), error => {
      assert.doesNotMatch(error.message, /private-secret/); return true;
    });
  }
  assert.deepEqual(fs.readdirSync(f.directory), []);
});

test('existing symlink state paths cannot alias another app journal or escape the private state root', t => {
  const f = fixture(t), outside = path.join(f.directory, 'outside'); fs.mkdirSync(outside, { mode: 0o700 });
  fs.mkdirSync(f.config.stateDir, { mode: 0o700 });
  fs.symlinkSync(outside, path.join(f.config.stateDir, 'apps'));
  assert.throws(() => resolveConnections({ ...f.config, connections: [development()] }), /symlink/);
  fs.unlinkSync(path.join(f.config.stateDir, 'apps')); fs.mkdirSync(path.join(f.config.stateDir, 'apps'), { mode: 0o700 });
  fs.symlinkSync(f.config.stateDir, path.join(f.config.stateDir, 'apps', 'development'));
  assert.throws(() => resolveConnections({ ...f.config, connections: [development()] }), /symlink/);
  const primaryAlias = path.join(f.directory, 'linked'); fs.symlinkSync(f.config.stateDir, primaryAlias);
  assert.throws(() => resolveConnections({ ...f.config, stateDir: path.join(primaryAlias, 'nested') }), /symlink/);
  assert.deepEqual(fs.readdirSync(outside), []);
});

test('an existing non-directory state ancestor is rejected without creating files', t => {
  const f = fixture(t); fs.writeFileSync(f.config.stateDir, 'unchanged private content', { mode: 0o600 });
  assert.throws(() => resolveConnections(f.config), /files or symlink/);
  assert.equal(fs.readFileSync(f.config.stateDir, 'utf8'), 'unchanged private content');
});
