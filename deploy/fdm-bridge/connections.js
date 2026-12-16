'use strict';

const fs = require('node:fs');
const path = require('node:path');

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]']);
const CONNECTION_ID = /^[a-z][a-z0-9_-]{0,47}$/;
const BRIDGE_ID = /^[A-Za-z0-9][A-Za-z0-9._:@-]{0,199}$/;
const BRIDGE_TOKEN = /^fdmb_[A-Za-z0-9_-]{43}$/;
const SECONDARY_FIELDS = new Set(['id', 'name', 'appUrl', 'token', 'bridgeId']);

function object(value) { return value !== null && typeof value === 'object' && !Array.isArray(value); }

function appOrigin(value) {
  if (typeof value !== 'string' || !value.trim() || /[\x00-\x20\x7f]/.test(value)) {
    throw new Error('Configure a valid app origin for every connection.');
  }
  let url;
  try { url = new URL(value); } catch (_) { throw new Error('Configure a valid app origin for every connection.'); }
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && LOOPBACK_HOSTS.has(url.hostname))) {
    throw new Error('App connections require HTTPS, or HTTP on the local loopback address for testing.');
  }
  if (url.username || url.password || url.search || url.hash || url.pathname !== '/') {
    throw new Error('Configure only an app origin, without credentials, paths or query parameters.');
  }
  return { appUrl: url.origin, key: LOOPBACK_HOSTS.has(url.hostname)
    ? `${url.protocol}//loopback:${url.port || (url.protocol === 'https:' ? '443' : '80')}` : url.origin };
}

function stateRoot(value) {
  if (typeof value !== 'string' || !path.isAbsolute(value) || /[\x00-\x1f\x7f]/.test(value)) {
    throw new Error('Configure an absolute, private bridge state directory.');
  }
  const directory = path.resolve(value);
  if (directory === path.parse(directory).root) throw new Error('Use a private bridge state directory rather than the filesystem root.');
  return directory;
}

function noLinkedStatePath(directory) {
  // Check the nearest existing ancestor without creating or changing any
  // directory. Existing Journal/privateJson checks still enforce file modes.
  let candidate = directory;
  while (true) {
    let stat;
    try { stat = fs.lstatSync(candidate); }
    catch (error) {
      if (error.code === 'ENOENT' && path.dirname(candidate) !== candidate) { candidate = path.dirname(candidate); continue; }
      throw new Error('A bridge state directory is unavailable.');
    }
    let real;
    try { real = fs.realpathSync(candidate); } catch (_) { throw new Error('A bridge state directory is unavailable.'); }
    if (!stat.isDirectory() || stat.isSymbolicLink() || real !== candidate) {
      throw new Error('Bridge state directories must not use files or symlink paths.');
    }
    return;
  }
}

function resolveConnections(config) {
  if (!object(config)) throw new Error('The bridge configuration must be a JSON object.');
  const rootDirectory = stateRoot(config.stateDir);
  const secondary = config.connections === undefined ? [] : config.connections;
  if (!Array.isArray(secondary) || secondary.length > 8) throw new Error('Configure at most eight secondary app connections.');
  const ids = new Set(), names = new Set(), origins = new Set(), tokens = new Set(), directories = new Set();
  const entries = [{ id: 'production', name: 'Production', appUrl: config.appUrl, token: config.token,
    bridgeId: config.bridgeId, stateDir: rootDirectory, primary: true }];
  for (const connection of secondary) {
    if (!object(connection) || Object.keys(connection).some(field => !SECONDARY_FIELDS.has(field))) {
      throw new Error('Secondary connections accept only id, name, appUrl, token and bridgeId; printer and state settings are shared.');
    }
    if (typeof connection.id !== 'string' || !CONNECTION_ID.test(connection.id)) {
      throw new Error('App connection IDs must be lowercase letters, digits, underscores or dashes, starting with a letter.');
    }
    if (typeof connection.name !== 'string' || !connection.name.trim() || connection.name.trim().length > 80
      || /[\x00-\x1f\x7f]/.test(connection.name)) throw new Error('Every app connection needs a short display name.');
    entries.push({ ...connection, name: connection.name.trim(), stateDir: path.join(rootDirectory, 'apps', connection.id), primary: false });
  }
  return entries.map(entry => {
    const origin = appOrigin(entry.appUrl);
    if (typeof entry.bridgeId !== 'string' || !BRIDGE_ID.test(entry.bridgeId)) throw new Error('Pair a valid bridge ID for every app connection.');
    if (typeof entry.token !== 'string' || !BRIDGE_TOKEN.test(entry.token)) throw new Error('Pair a scoped FDM bridge token for every app connection.');
    if (ids.has(entry.id) || names.has(entry.name.toLowerCase())) throw new Error('App connection IDs and display names must be unique.');
    if (origins.has(origin.key)) throw new Error('Each app connection must use a different app origin.');
    if (tokens.has(entry.token)) throw new Error('Each app connection must have its own scoped bridge token.');
    if (directories.has(entry.stateDir)) throw new Error('App connections must use separate journal directories.');
    noLinkedStatePath(entry.stateDir);
    ids.add(entry.id); names.add(entry.name.toLowerCase()); origins.add(origin.key); tokens.add(entry.token); directories.add(entry.stateDir);
    return { id: entry.id, name: entry.name, appUrl: origin.appUrl, token: entry.token,
      bridgeId: entry.bridgeId, stateDir: entry.stateDir, primary: entry.primary };
  });
}

module.exports = { resolveConnections };
