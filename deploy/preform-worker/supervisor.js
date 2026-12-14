const { spawn } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function supervise({
  env = process.env,
  preformCommand = ['/opt/PreFormServer/PreFormServer'],
  workerCommand = [process.execPath, path.resolve(__dirname, '../../backend/preformWorkerServer.js')],
  startupTimeoutMs = Number(env.PREFORM_STARTUP_TIMEOUT_MS || 180000),
  shutdownTimeoutMs = 10000,
} = {}) {
  const port = Number(env.PREFORM_SERVER_PORT || 3010);
  if (!Number.isInteger(port) || port < 1 || port > 65535 || port === Number(env.PORT || 10000)) {
    throw new Error('PREFORM_SERVER_PORT must be a valid port distinct from the worker PORT.');
  }
  const sceneCacheSize = Number(env.PREFORM_SCENE_CACHE_SIZE || 10000);
  if (!Number.isInteger(sceneCacheSize) || sceneCacheSize < 1 || sceneCacheSize > 10000) {
    throw new Error('PREFORM_SCENE_CACHE_SIZE must be between 1 and 10000.');
  }
  if (!Number.isFinite(startupTimeoutMs) || startupTimeoutMs < 1000) {
    throw new Error('PREFORM_STARTUP_TIMEOUT_MS must be at least 1000.');
  }
  const dataDir = env.PREFORM_WORKER_DATA_DIR || '/var/data/preform-worker';
  fs.mkdirSync(dataDir, { recursive: true });
  const childEnv = {
    ...env,
    PREFORM_EXECUTION_MODE: 'local',
    PREFORM_SERVER_URL: `http://127.0.0.1:${port}`,
    PREFORM_ENV_DATA_DIRECTORY: env.PREFORM_ENV_DATA_DIRECTORY || path.join(dataDir, 'preform-state'),
  };
  const children = new Map();
  let stopping = false;
  let exitCode = 1;
  let shutdown;
  let resolveDone;
  const done = new Promise((resolve) => { resolveDone = resolve; });

  function signal(child, name) {
    if (!child.pid) return;
    try { process.kill(-child.pid, name); }
    catch (error) { if (error.code !== 'ESRCH') console.error(`[PreForm worker] Could not send ${name}: ${error.message}`); }
  }

  function stop(code) {
    if (stopping) return;
    stopping = true;
    exitCode = code;
    children.forEach((child) => signal(child, 'SIGTERM'));
    shutdown = setTimeout(() => {
      children.forEach((child) => signal(child, 'SIGKILL'));
    }, shutdownTimeoutMs);
    if (!children.size) finish(code);
  }

  function finish(code) {
    clearTimeout(shutdown);
    process.removeListener('SIGTERM', onTerminate);
    process.removeListener('SIGINT', onTerminate);
    resolveDone(code);
  }

  function start(label, command) {
    const child = spawn(command[0], command.slice(1), { env: childEnv, stdio: 'inherit', detached: true });
    children.set(label, child);
    child.on('error', (error) => {
      console.error(`[PreForm worker] ${label} could not start: ${error.message}`);
      stop(1);
    });
    child.on('close', (code, signalName) => {
      children.delete(label);
      if (!stopping) {
        console.error(`[PreForm worker] ${label} stopped (${signalName || code}); stopping the container.`);
        stop(1);
      }
      if (stopping && !children.size) finish(exitCode);
    });
    return child;
  }

  function onTerminate() { stop(0); }
  process.once('SIGTERM', onTerminate);
  process.once('SIGINT', onTerminate);

  start('PreFormServer', [...preformCommand, '--port', String(port), '--scene-cache-size', String(sceneCacheSize)]);
  const deadline = Date.now() + startupTimeoutMs;
  let ready = false;
  while (!stopping && Date.now() < deadline) {
    try {
      const response = await fetch(`${childEnv.PREFORM_SERVER_URL}/v1/`, { signal: AbortSignal.timeout(2000) });
      ready = response.ok;
      await response.body?.cancel();
      if (ready) break;
    } catch (_) { /* The server is still starting. */ }
    await pause(250);
  }
  if (!stopping && ready) start('Build worker', workerCommand);
  else if (!stopping) {
    console.error('[PreForm worker] PreFormServer did not become ready before the startup timeout.');
    stop(1);
  }
  return done;
}

if (require.main === module) {
  supervise().then((code) => { process.exitCode = code; }).catch((error) => {
    console.error(`[PreForm worker] ${error.message}`);
    process.exitCode = 1;
  });
}

module.exports = { supervise };
