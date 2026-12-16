#!/usr/bin/env node
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const { spawnSync } = require('node:child_process');
const { performance } = require('node:perf_hooks');

const LABEL = 'me.airtac.fdm-bridge';
const xml = value => String(value).replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' }[char]));

function absolutePath(value, label) {
  if (typeof value !== 'string' || !path.isAbsolute(value) || /[\x00-\x1f\x7f]/.test(value)) {
    throw new Error(`${label} must be an explicit absolute path.`);
  }
  return path.resolve(value);
}

function noLinkedAncestor(directory) {
  let candidate = directory;
  while (true) {
    let stat;
    try { stat = fs.lstatSync(candidate); }
    catch (error) {
      if (error.code === 'ENOENT' && path.dirname(candidate) !== candidate) { candidate = path.dirname(candidate); continue; }
      throw new Error('A service directory is unavailable.');
    }
    if (!stat.isDirectory() || stat.isSymbolicLink() || fs.realpathSync(candidate) !== candidate) {
      throw new Error('Service directories must not use symlink paths.');
    }
    return;
  }
}

function privateDirectory(directory, uid, { allowMissing = false } = {}) {
  let stat;
  try { stat = fs.lstatSync(directory); }
  catch (error) { if (allowMissing && error.code === 'ENOENT') return false; throw new Error('A required private directory is unavailable.'); }
  if (!stat.isDirectory() || stat.isSymbolicLink() || (stat.mode & 0o777) !== 0o700 || stat.uid !== uid) {
    throw new Error('Configuration, state and log directories must be owned by this user with mode 0700.');
  }
  if (fs.realpathSync(directory) !== directory) throw new Error('Private service directories must not use symlink paths.');
  return true;
}

function createServicePlan({ configPath, homeDir = os.homedir(), uid = process.getuid?.(),
  nodePath = process.execPath, bridgePath = path.join(__dirname, 'bridge.js'), requireStatusOnly = false } = {}) {
  if (!Number.isInteger(uid) || uid < 0) throw new Error('A per-user macOS account is required.');
  configPath = absolutePath(configPath, 'Configuration path');
  homeDir = absolutePath(homeDir, 'Home directory');
  nodePath = absolutePath(nodePath, 'Node executable');
  bridgePath = absolutePath(bridgePath, 'Bridge script');
  const root = path.dirname(configPath);
  privateDirectory(root, uid);
  let stat, config;
  try { stat = fs.lstatSync(configPath); }
  catch (_) { throw new Error('The private bridge configuration file is unavailable.'); }
  if (!stat.isFile() || stat.isSymbolicLink() || (stat.mode & 0o777) !== 0o600 || stat.uid !== uid) {
    throw new Error('Bridge configuration must be an owned regular file with mode 0600.');
  }
  try { config = JSON.parse(fs.readFileSync(configPath, 'utf8')); }
  catch (_) { throw new Error('The private bridge configuration must contain valid JSON.'); }
  if (!config || typeof config !== 'object' || Array.isArray(config)) throw new Error('The bridge configuration must be a JSON object.');
  if (requireStatusOnly && config.printingEnabled !== false) {
    throw new Error('Set printingEnabled to false before installing the service. Installation starts status checks only.');
  }
  if (requireStatusOnly && config.uploadEnabled === true) {
    throw new Error('Set uploadEnabled to false before installing the service. Installation starts status checks only.');
  }
  const stateDir = absolutePath(config.stateDir, 'State directory');
  // Keep the service's mutable files in its private configuration root.
  if (!stateDir.startsWith(`${root}${path.sep}`)) throw new Error('The bridge state directory must be inside the private configuration directory.');
  noLinkedAncestor(stateDir);
  privateDirectory(stateDir, uid, { allowMissing: true });
  const logDirectory = path.join(root, 'logs');
  privateDirectory(logDirectory, uid, { allowMissing: true });
  for (const file of [nodePath, bridgePath]) {
    let fileStat;
    try { fileStat = fs.statSync(file); } catch (_) { throw new Error('The Node executable or bridge script is unavailable.'); }
    if (!fileStat.isFile()) throw new Error('The Node executable and bridge script must be regular files.');
  }
  const stdoutPath = path.join(logDirectory, 'bridge.stdout.log');
  const stderrPath = path.join(logDirectory, 'bridge.stderr.log');
  const plistPath = path.join(homeDir, 'Library', 'LaunchAgents', `${LABEL}.plist`);
  const argumentsXml = [nodePath, bridgePath, configPath].map(value => `    <string>${xml(value)}</string>`).join('\n');
  const plist = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>${LABEL}</string>
  <key>ProgramArguments</key><array>
${argumentsXml}
  </array>
  <key>WorkingDirectory</key><string>${xml(path.dirname(bridgePath))}</string>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>ThrottleInterval</key><integer>30</integer>
  <key>Umask</key><integer>63</integer>
  <key>StandardOutPath</key><string>${xml(stdoutPath)}</string>
  <key>StandardErrorPath</key><string>${xml(stderrPath)}</string>
</dict></plist>
`;
  return { label: LABEL, uid, root, stateDir, logDirectory, stdoutPath, stderrPath, plistPath, plist };
}

function createPrivateDirectory(directory, uid) {
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  privateDirectory(directory, uid);
}

function createPrivateLog(file, uid) {
  if (fs.existsSync(file)) {
    const stat = fs.lstatSync(file);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.uid !== uid || (stat.mode & 0o777) !== 0o600) {
      throw new Error('Existing bridge logs must be owned regular files with mode 0600.');
    }
  } else fs.closeSync(fs.openSync(file, 'wx', 0o600));
}

function installService(options = {}) {
  const { platform = process.platform, spawnSyncImpl = spawnSync,
    waitSyncImpl = milliseconds => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, milliseconds),
    nowMs = () => performance.now() } = options;
  if (platform !== 'darwin') throw new Error('The per-user bridge service is supported on macOS only.');
  const plan = createServicePlan({ ...options, requireStatusOnly: true });
  const launchDirectory = path.dirname(plan.plistPath);
  noLinkedAncestor(launchDirectory);
  fs.mkdirSync(launchDirectory, { recursive: true, mode: 0o700 });
  const directoryStat = fs.lstatSync(launchDirectory);
  if (!directoryStat.isDirectory() || directoryStat.isSymbolicLink() || directoryStat.uid !== plan.uid
    || (directoryStat.mode & 0o022) || fs.realpathSync(launchDirectory) !== launchDirectory) {
    throw new Error('The user LaunchAgents directory must be owned by this user and not writable by other users or a symlink.');
  }
  if (fs.existsSync(plan.plistPath)) {
    const stat = fs.lstatSync(plan.plistPath);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.uid !== plan.uid) throw new Error('The existing bridge LaunchAgent must be an owned regular file.');
  }
  createPrivateDirectory(plan.stateDir, plan.uid);
  createPrivateDirectory(plan.logDirectory, plan.uid);
  createPrivateLog(plan.stdoutPath, plan.uid);
  createPrivateLog(plan.stderrPath, plan.uid);
  const temporary = `${plan.plistPath}.${crypto.randomUUID()}.tmp`;
  try {
    const fd = fs.openSync(temporary, 'wx', 0o600);
    try { fs.writeFileSync(fd, plan.plist); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
    fs.renameSync(temporary, plan.plistPath);
  } finally { fs.rmSync(temporary, { force: true }); }
  const invoke = (args, timeout = 10000) => spawnSyncImpl('/bin/launchctl', args, {
    shell: false, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout,
  });
  const stopped = invoke(['bootout', `gui/${plan.uid}/${LABEL}`]);
  if (stopped.error || ![0, 3, 113].includes(stopped.status)) throw new Error('The previous bridge service could not be stopped. No replacement was started.');
  // launchd can acknowledge bootout before releasing the old job label.
  // Retry only loading, never stopping again; bound the whole bootstrap phase.
  const deadline = nowMs() + 2500, retryDelays = [250, 500];
  let started;
  for (let attempt = 0; attempt <= retryDelays.length; attempt++) {
    const remaining = Math.floor(deadline - nowMs());
    if (remaining <= 0) break;
    started = invoke(['bootstrap', `gui/${plan.uid}`, plan.plistPath], remaining);
    if (!started.error && started.status === 0) break;
    const delay = retryDelays[attempt];
    if (!delay || deadline - nowMs() <= delay) break;
    waitSyncImpl(delay);
  }
  if (!started || started.error || started.status !== 0) throw new Error('The status-only bridge service could not be started. Check the private service logs and LaunchAgent configuration.');
  return { label: LABEL, plistPath: plan.plistPath, logDirectory: plan.logDirectory, printingEnabled: false };
}

function parseArguments(args) {
  let mode, configPath;
  for (let index = 0; index < args.length; index += 1) {
    const argument = args[index];
    if (argument === '--config' && !configPath && args[index + 1] && !args[index + 1].startsWith('--')) configPath = args[++index];
    else if (['--printplist', '--install'].includes(argument) && !mode) mode = argument;
    else throw new Error('Use --config /absolute/private/path/config.json with exactly one of --printplist or --install.');
  }
  if (!mode || !configPath) throw new Error('Use --config /absolute/private/path/config.json with exactly one of --printplist or --install.');
  return { mode, configPath };
}

if (require.main === module) {
  try {
    const { mode, configPath } = parseArguments(process.argv.slice(2));
    if (mode === '--printplist') process.stdout.write(createServicePlan({ configPath }).plist);
    else {
      const result = installService({ configPath });
      process.stdout.write(`Installed ${result.label} in status-only mode. Printing and uploads remain disabled. Logs: ${result.logDirectory}\n`);
    }
  } catch (error) {
    // Only deliberate validation messages are emitted; never configuration contents or launchctl output.
    process.stderr.write(`${error.message}\n`);
    process.exitCode = 1;
  }
}

module.exports = { LABEL, createServicePlan, installService, parseArguments };
