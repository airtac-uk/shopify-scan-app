'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { LABEL, createServicePlan, installService, parseArguments } = require('../install-service');

function fixture(t, overrides = {}) {
  const directory = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'fdm-launchagent-test-')));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const root = path.join(directory, 'private & local');
  const homeDir = path.join(directory, 'home');
  fs.mkdirSync(root, { mode: 0o700 });
  fs.mkdirSync(homeDir, { mode: 0o700 });
  const configPath = path.join(root, 'config.json');
  const config = { stateDir: path.join(root, 'state'), printingEnabled: false,
    token: 'SECRET-TOKEN-NEVER-IN-PLIST', printers: [{ accessCode: 'SECRET-PRINTER-CODE' }], ...overrides };
  fs.writeFileSync(configPath, JSON.stringify(config), { mode: 0o600 });
  const calls = [];
  const options = { configPath, homeDir, uid: process.getuid(), platform: 'darwin',
    waitSyncImpl: () => {},
    spawnSyncImpl: (file, args, options) => { calls.push({ file, args, options }); return { status: 0 }; } };
  return { directory, root, homeDir, configPath, config, calls, options };
}

test('read-only plist generation contains fixed identity and explicit paths without credentials or sleep changes', t => {
  const f = fixture(t);
  const before = fs.readdirSync(f.root);
  const plan = createServicePlan(f.options);
  assert.equal(plan.label, 'me.airtac.fdm-bridge');
  assert.equal(plan.plistPath, path.join(f.homeDir, 'Library/LaunchAgents/me.airtac.fdm-bridge.plist'));
  assert.match(plan.plist, new RegExp(`<string>${process.execPath}</string>`));
  assert.match(plan.plist, /deploy\/fdm-bridge\/bridge\.js<\/string>/);
  assert.match(plan.plist, /private &amp; local\/config\.json/);
  assert.match(plan.plist, /<key>RunAtLoad<\/key><true\/>/);
  assert.match(plan.plist, /<key>Umask<\/key><integer>63<\/integer>/);
  assert.doesNotMatch(plan.plist, /SECRET|accessCode|token|EnvironmentVariables|caffeinate/);
  assert.deepEqual(fs.readdirSync(f.root), before);
  assert.equal(fs.existsSync(path.join(f.homeDir, 'Library')), false);
  assert.equal(f.calls.length, 0);
});

test('explicit mocked installation creates private service files then invokes launchctl without a shell', t => {
  const f = fixture(t);
  const result = installService(f.options);
  assert.equal(result.printingEnabled, false);
  assert.equal(fs.statSync(result.plistPath).mode & 0o777, 0o600);
  for (const directory of [f.config.stateDir, result.logDirectory]) assert.equal(fs.statSync(directory).mode & 0o777, 0o700);
  for (const file of ['bridge.stdout.log', 'bridge.stderr.log']) assert.equal(fs.statSync(path.join(result.logDirectory, file)).mode & 0o777, 0o600);
  assert.deepEqual(f.calls.map(call => [call.file, call.args]), [
    ['/bin/launchctl', ['bootout', `gui/${process.getuid()}/${LABEL}`]],
    ['/bin/launchctl', ['bootstrap', `gui/${process.getuid()}`, result.plistPath]],
  ]);
  assert.ok(f.calls.every(call => call.options.shell === false));
  assert.equal(f.calls[0].options.timeout, 10000);
  assert.ok(f.calls[1].options.timeout > 0 && f.calls[1].options.timeout <= 2500);
  assert.doesNotMatch(JSON.stringify(f.calls), /SECRET/);
  assert.doesNotMatch(fs.readFileSync(result.plistPath, 'utf8'), /SECRET/);
  assert.deepEqual(JSON.parse(fs.readFileSync(f.configPath, 'utf8')), f.config);
});

test('installation requires explicit false before creating directories or calling launchctl', t => {
  for (const printingEnabled of [true, undefined, null, 'false', 0]) {
    const f = fixture(t, { printingEnabled });
    assert.throws(() => installService(f.options), /printingEnabled to false/);
    assert.deepEqual(fs.readdirSync(f.root), ['config.json']);
    assert.deepEqual(fs.readdirSync(f.homeDir), []);
    assert.equal(f.calls.length, 0);
  }
});

test('configuration, parent and state privacy failures are rejected without launching', t => {
  const f = fixture(t);
  fs.chmodSync(f.configPath, 0o644);
  assert.throws(() => installService(f.options), /0600/);
  fs.chmodSync(f.configPath, 0o600);
  fs.chmodSync(f.root, 0o755);
  assert.throws(() => installService(f.options), /0700/);
  fs.chmodSync(f.root, 0o700);
  fs.mkdirSync(f.config.stateDir, { mode: 0o755 });
  assert.throws(() => installService(f.options), /0700/);
  assert.equal(f.calls.length, 0);
});

test('status-only installation never enables file transfers', t => {
  const f = fixture(t, { uploadEnabled: true });
  assert.throws(() => installService(f.options), /uploadEnabled to false/);
  assert.deepEqual(f.calls, []);
  assert.deepEqual(fs.readdirSync(f.root), ['config.json']);
  assert.deepEqual(fs.readdirSync(f.homeDir), []);
});

test('configuration symlinks and state paths escaping the private root are rejected', t => {
  const f = fixture(t);
  const actual = path.join(f.root, 'actual.json');
  fs.renameSync(f.configPath, actual);
  fs.symlinkSync(actual, f.configPath);
  assert.throws(() => createServicePlan(f.options), /regular file/);
  fs.unlinkSync(f.configPath); fs.renameSync(actual, f.configPath);
  fs.writeFileSync(f.configPath, JSON.stringify({ ...f.config, stateDir: path.join(f.directory, 'outside') }));
  assert.throws(() => createServicePlan(f.options), /inside the private configuration/);
  assert.equal(f.calls.length, 0);
});

test('nested state and LaunchAgent symlinks cannot redirect writes outside the private paths', t => {
  const f = fixture(t);
  const outside = path.join(f.directory, 'outside');
  fs.mkdirSync(outside, { mode: 0o700 });
  fs.symlinkSync(outside, path.join(f.root, 'linked'));
  fs.writeFileSync(f.configPath, JSON.stringify({ ...f.config, stateDir: path.join(f.root, 'linked', 'state') }));
  assert.throws(() => installService(f.options), /symlink paths/);
  assert.deepEqual(fs.readdirSync(outside), []);
  fs.writeFileSync(f.configPath, JSON.stringify(f.config));
  fs.mkdirSync(path.join(f.homeDir, 'Library'));
  fs.symlinkSync(outside, path.join(f.homeDir, 'Library', 'LaunchAgents'));
  assert.throws(() => installService(f.options), /symlink paths/);
  assert.deepEqual(fs.readdirSync(outside), []);
  assert.equal(f.calls.length, 0);
});

test('insecure or symlinked existing logs are rejected without truncating them', t => {
  const f = fixture(t);
  fs.mkdirSync(path.join(f.root, 'logs'), { mode: 0o700 });
  const file = path.join(f.root, 'logs', 'bridge.stdout.log');
  fs.writeFileSync(file, 'keep log contents', { mode: 0o644 });
  assert.throws(() => installService(f.options), /logs.*0600/);
  assert.equal(fs.readFileSync(file, 'utf8'), 'keep log contents');
  assert.equal(f.calls.length, 0);
});

test('not-loaded bootout is accepted while other launchctl failures stop safely and do not expose output', t => {
  const f = fixture(t);
  let index = 0;
  f.options.spawnSyncImpl = () => ({ status: index++ === 0 ? 3 : 0 });
  assert.equal(installService(f.options).label, LABEL);
  f.options.spawnSyncImpl = () => ({ status: 5, stderr: 'SECRET transport details' });
  assert.throws(() => installService(f.options), { message: 'The previous bridge service could not be stopped. No replacement was started.' });
  index = 0;
  f.options.spawnSyncImpl = () => ({ status: index++ === 0 ? 0 : 5, stderr: 'SECRET transport details' });
  assert.throws(() => installService(f.options), { message: 'The status-only bridge service could not be started. Check the private service logs and LaunchAgent configuration.' });
});

test('invalid configuration errors never echo its contents and non-mac installation is blocked', t => {
  const f = fixture(t);
  fs.writeFileSync(f.configPath, '{"token":"SECRET invalid JSON');
  assert.throws(() => createServicePlan(f.options), { message: 'The private bridge configuration must contain valid JSON.' });
  assert.throws(() => installService({ ...f.options, platform: 'linux' }), /macOS only/);
  assert.equal(f.calls.length, 0);
});

test('the command line requires an explicit mode and configuration path with no ambiguous flags', () => {
  assert.deepEqual(parseArguments(['--config', '/private/config.json', '--printplist']), { configPath: '/private/config.json', mode: '--printplist' });
  assert.deepEqual(parseArguments(['--install', '--config', '/private/config.json']), { configPath: '/private/config.json', mode: '--install' });
  for (const args of [[], ['--config', '/private/config.json'], ['--install'], ['--install', '--printplist', '--config', '/private/config.json'], ['--install', '--config', '--printplist']]) {
    assert.throws(() => parseArguments(args), /exactly one/);
  }
});

test('asynchronous launchd label release retries bootstrap without another bootout', t => {
  const f = fixture(t), calls = [], waits = []; let elapsed = 0, attempts = 0;
  f.options.nowMs = () => elapsed;
  f.options.waitSyncImpl = milliseconds => { waits.push(milliseconds); elapsed += milliseconds; };
  f.options.spawnSyncImpl = (file, args, options) => {
    calls.push({ file, args, options });
    if (args[0] === 'bootout') return { status: 0 };
    attempts++;
    return { status: attempts < 3 ? 5 : 0, stderr: 'private launchd diagnostic' };
  };
  assert.equal(installService(f.options).label, LABEL);
  assert.deepEqual(calls.map(call => call.args[0]), ['bootout', 'bootstrap', 'bootstrap', 'bootstrap']);
  assert.deepEqual(waits, [250, 500]);
  assert.deepEqual(calls.slice(1).map(call => call.options.timeout), [2500, 2250, 1750]);
  assert.equal(elapsed, 750);
});

test('exhausted bootstrap retries fail clearly, redact output and never repeatedly stop the service', t => {
  const f = fixture(t), calls = [], waits = []; let elapsed = 0;
  f.options.nowMs = () => elapsed;
  f.options.waitSyncImpl = milliseconds => { waits.push(milliseconds); elapsed += milliseconds; };
  f.options.spawnSyncImpl = (_file, args) => {
    calls.push(args[0]); return { status: args[0] === 'bootout' ? 3 : 5, stderr: 'SECRET launchd diagnostic' };
  };
  assert.throws(() => installService(f.options), { message: 'The status-only bridge service could not be started. Check the private service logs and LaunchAgent configuration.' });
  assert.deepEqual(calls, ['bootout', 'bootstrap', 'bootstrap', 'bootstrap']);
  assert.deepEqual(waits, [250, 500]); assert.ok(elapsed < 3000);
});

test('a bootstrap timeout consumes the phase deadline and does not trigger more loading or stopping', t => {
  const f = fixture(t), calls = [], waits = []; let elapsed = 0;
  f.options.nowMs = () => elapsed;
  f.options.waitSyncImpl = milliseconds => { waits.push(milliseconds); elapsed += milliseconds; };
  f.options.spawnSyncImpl = (_file, args, options) => {
    calls.push(args[0]);
    if (args[0] === 'bootout') return { status: 0 };
    elapsed += options.timeout;
    return { status: null, error: new Error('SECRET timed-out command') };
  };
  assert.throws(() => installService(f.options), /status-only bridge service could not be started/);
  assert.deepEqual(calls, ['bootout', 'bootstrap']); assert.deepEqual(waits, []);
  assert.equal(elapsed, 2500);
});

test('a failed bootout never enters the bootstrap retry phase', t => {
  const f = fixture(t), calls = [], waits = [];
  f.options.waitSyncImpl = milliseconds => waits.push(milliseconds);
  f.options.spawnSyncImpl = (_file, args) => { calls.push(args[0]); return { status: 5 }; };
  assert.throws(() => installService(f.options), /No replacement was started/);
  assert.deepEqual(calls, ['bootout']); assert.deepEqual(waits, []);
});
