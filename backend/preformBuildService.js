const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { Readable } = require('node:stream');
const { setTimeout: scheduleExpiry, clearTimeout: cancelExpiry } = require('node:timers');
const fetch = require('node-fetch');
const { normalizeSku } = require('./pickListService');
const { isPreformQueueItemEligible, isManualCadQueueItem, getPreformChildBuildQuantity,
  isPreformPartFileRequired } = require('./printQueueService');
const { getBuildReadiness, projectError } = require('./preformProjects');
const { createPreformCaging, cleanCageJob } = require('./preformCaging');
const { sourceCage, transferNativeCage, physicalJobs } = require('./preformNativeCage');
const { rebuildCagedTopUp } = require('./preformCageTopUp');
const { CAGE_POLICY } = require('./preformCagePolicy');
const { reportPreformProgress, withPreformProgress } = require('./preformProgress');
const { createPreformNativeValidation } = require('./preformNativeValidation');
const { CAGE_FRAME_CLEARANCE_CHECK } = require('./preformPackingValidation');
const { createPreformModelImporter } = require('./preformModelImporter');
const { createPreformPartMetricsCache, readNativePartMetrics, estimatePlanningCost } = require('./preformPartMetrics');
const { createPreformCandidatePlanner, assignPlanningPriorities } = require('./preformCandidatePlanner');
const { filePartKey, createPreformFileCheck, normalizePreformFileCheck,
  isCustomPreformFile, getCustomPreformFileKey } = require('./preformFilePreflight');
const { preformBuildName } = require('./preformBuildNames');

const DRIVE_API_BASE = 'https://www.googleapis.com/drive/v3';
const DRIVE_TOKEN_URL = 'https://oauth2.googleapis.com/token';
const DRIVE_READ_SCOPE = 'https://www.googleapis.com/auth/drive.readonly';
const DRIVE_UPLOAD_SCOPE = `${DRIVE_READ_SCOPE} https://www.googleapis.com/auth/drive.file`;
const DEFAULT_DOWNLOAD_ROOT = path.resolve(__dirname, './tmp/preform-builds');
const PREFORM_BUILD_DIR_PREFIX = 'sls-build-';
const DEFAULT_PREFORM_BUILD_RETENTION_HOURS = 0;
const DEFAULT_PREFORM_BUILD_MAX_DIRS = 0;
const DRIVE_FOLDER_MIME_TYPE = 'application/vnd.google-apps.folder';
const DEFAULT_FUSE_BUILD_VOLUME_ML = 165 * 165 * 300 / 1000;
const PREFORM_MODEL_SPACING_MM = 4;
const PREFORM_WALL_SPACING_MM = 5;
const PREFORM_ROTATION_LOCK = 'LOCKED_XY_ROTATION_FREE_TRANSLATION';
const PREFORM_PACKING_POLICY = {
  algorithm: 'v3-pooled-cage-candidates',
  grouping: 'soft-four-build-family-windows',
  candidateMassFactor: 2,
  batchSize: 4,
  packingMode: 'PACK_HEIGHT',
  savedTiltLocked: true,
  zRotationUnlocked: true,
  caging: { sheetFlag: 'CAGE', ...CAGE_POLICY, savedTiltLocked: true, zRotationUnlocked: true,
    batching: 'project-sku-cohorts', crowdedScene: 'defer-whole-batch' },
};
const PREFORM_LOG_PREFIX = '[PreForm]';

const cachedDriveTokens = new Map();
const preorientedModelFiles = new Map();
const formPreviewRequests = new Map();
const stlPreviewCache = new Map();
const STL_PREVIEW_MAX_ENTRIES = 32;
const STL_PREVIEW_MAX_BYTES = 32 * 1024 * 1024;
const STL_PREVIEW_MAX_FILE_BYTES = 10 * 1024 * 1024;
const STL_PREVIEW_TTL_MS = 5 * 60 * 1000;
let stlPreviewBytes = 0;

function sanitizeFilePart(value, fallback = 'file') {
  const sanitized = String(value || '')
    .trim()
    .replace(/[^A-Za-z0-9._-]+/g, '_')
    .replace(/^_+|_+$/g, '');
  return sanitized || fallback;
}

function getPositiveEnvNumber(name, fallback) {
  const value = Number(process.env[name]);
  return Number.isFinite(value) && value > 0 ? value : fallback;
}

function getNonNegativeEnvNumber(name, fallback) {
  const value = Number(process.env[name]);
  return Number.isFinite(value) && value >= 0 ? value : fallback;
}

function isPreformLoggingEnabled() {
  return String(process.env.PREFORM_VERBOSE_LOGS || '1').trim() !== '0';
}

function formatPreformNumber(value, precision = 2) {
  const number = Number(value);
  if (!Number.isFinite(number)) return '-';
  return number.toFixed(precision);
}

function formatPreformDensity(value) {
  const number = Number(value);
  if (!Number.isFinite(number)) return '-';
  return `${Math.round(number * 1000) / 10}%`;
}

function preformLog(message, details = null) {
  if (!isPreformLoggingEnabled()) return;
  if (details && typeof details === 'object') {
    console.info(`${PREFORM_LOG_PREFIX} ${message}`, details);
    return;
  }
  console.info(`${PREFORM_LOG_PREFIX} ${message}`);
}

function isPreformFullResponseLoggingEnabled() {
  return String(process.env.PREFORM_LOG_FULL_RESPONSES || '1').trim() !== '0';
}

function logPreformFullResponse({ method, pathname, status, ok, requestBody = null, responseBody = null }) {
  if (!isPreformFullResponseLoggingEnabled()) return;

  console.info(`${PREFORM_LOG_PREFIX} Full ${method} response ${pathname} (${status}${ok ? ' OK' : ' ERROR'})`);
  if (requestBody !== null) {
    console.info(`${PREFORM_LOG_PREFIX} Request body for ${method} ${pathname}:`);
    console.dir(requestBody, { depth: null, maxArrayLength: null, colors: false });
  }
  console.info(`${PREFORM_LOG_PREFIX} Response body for ${method} ${pathname}:`);
  console.dir(responseBody, { depth: null, maxArrayLength: null, colors: false });
}

function removePreformBuildDir(dirPath) {
  try {
    fs.rmSync(dirPath, { recursive: true, force: true });
  } catch (err) {
    console.warn(`Failed to clean PreForm build directory ${dirPath}:`, err.message || err);
  }
}

function cleanupPreformBuildRoot(buildRoot) {
  const normalizedBuildRoot = path.resolve(buildRoot || DEFAULT_DOWNLOAD_ROOT);
  if (!fs.existsSync(normalizedBuildRoot)) return;

  const retentionHours = getNonNegativeEnvNumber(
    'PREFORM_BUILD_RETENTION_HOURS',
    DEFAULT_PREFORM_BUILD_RETENTION_HOURS
  );
  const maxBuildDirs = Math.floor(getNonNegativeEnvNumber(
    'PREFORM_BUILD_MAX_DIRS',
    DEFAULT_PREFORM_BUILD_MAX_DIRS
  ));
  if (retentionHours <= 0 && maxBuildDirs <= 0) {
    preformLog('Build artifact cleanup disabled; generated build download links will not expire automatically.', {
      buildRoot: normalizedBuildRoot,
    });
    return;
  }

  const cutoffMs = Date.now() - (retentionHours * 60 * 60 * 1000);
  const buildDirs = fs.readdirSync(normalizedBuildRoot, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && entry.name.startsWith(PREFORM_BUILD_DIR_PREFIX)
      && !fs.existsSync(path.join(normalizedBuildRoot, entry.name, '.open-project')))
    .map((entry) => {
      const dirPath = path.join(normalizedBuildRoot, entry.name);
      const stats = fs.statSync(dirPath);
      return {
        dirPath,
        mtimeMs: Number(stats.mtimeMs) || 0,
      };
    })
    .sort((left, right) => right.mtimeMs - left.mtimeMs);

  const retainedDirs = [];
  buildDirs.forEach((entry) => {
    if (retentionHours > 0 && entry.mtimeMs > 0 && entry.mtimeMs < cutoffMs) {
      preformLog('Removing expired build artifact directory.', { dirPath: entry.dirPath, retentionHours });
      removePreformBuildDir(entry.dirPath);
    } else {
      retainedDirs.push(entry);
    }
  });

  if (maxBuildDirs > 0) {
    retainedDirs.slice(maxBuildDirs).forEach((entry) => {
      preformLog('Removing old build artifact directory over max retained build count.', {
        dirPath: entry.dirPath,
        maxBuildDirs,
      });
      removePreformBuildDir(entry.dirPath);
    });
  }
}

function normalizePreformBuildId(value) {
  const buildId = String(value || '').trim();
  if (!buildId.startsWith(PREFORM_BUILD_DIR_PREFIX)) return '';
  return /^[A-Za-z0-9._-]+$/.test(buildId) ? buildId : '';
}

function resolvePreformBuildArtifact(buildId, artifact) {
  const normalizedBuildId = normalizePreformBuildId(buildId);
  if (!normalizedBuildId) return null;

  const normalizedArtifact = String(artifact || '').trim().toLowerCase();
  const buildRoot = path.resolve(process.env.PRINT_STL_DOWNLOAD_DIR || DEFAULT_DOWNLOAD_ROOT);
  const buildDir = path.resolve(buildRoot, normalizedBuildId);
  const safeBuildPrefix = `${buildRoot}${path.sep}`;
  if (buildDir !== buildRoot && !buildDir.startsWith(safeBuildPrefix)) return null;

  if (normalizedArtifact === 'manifest') {
    return {
      buildId: normalizedBuildId,
      artifact: 'manifest',
      filePath: path.join(buildDir, 'manifest.json'),
      filename: `${normalizedBuildId}-manifest.json`,
      contentType: 'application/json',
    };
  }

  if (normalizedArtifact === 'form' || normalizedArtifact === 'build') {
    const formDir = path.resolve(process.env.PREFORM_OUTPUT_DIR || buildDir);
    return {
      buildId: normalizedBuildId,
      artifact: 'form',
      filePath: path.join(formDir, `${normalizedBuildId}.form`),
      filename: `${normalizedBuildId}.form`,
      contentType: 'application/octet-stream',
    };
  }

  return null;
}

function getPreformBuildManifestPath(buildId) {
  const normalizedBuildId = normalizePreformBuildId(buildId);
  if (!normalizedBuildId) return '';

  const buildRoot = path.resolve(process.env.PRINT_STL_DOWNLOAD_DIR || DEFAULT_DOWNLOAD_ROOT);
  return path.join(buildRoot, normalizedBuildId, 'manifest.json');
}

function readPreformBuildManifest(buildId) {
  const manifestPath = getPreformBuildManifestPath(buildId);
  if (!manifestPath || !fs.existsSync(manifestPath)) return null;

  try {
    return JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  } catch (err) {
    console.warn(`Failed to read PreForm build manifest ${manifestPath}:`, err.message || err);
    return null;
  }
}

function escapeDriveQueryValue(value) {
  return String(value || '').replace(/\\/g, '\\\\').replace(/'/g, "\\'");
}

function base64Url(value) {
  return Buffer.from(value)
    .toString('base64')
    .replace(/=/g, '')
    .replace(/\+/g, '-')
    .replace(/\//g, '_');
}

function parseJsonishEnv(value) {
  const raw = String(value || '').trim();
  if (!raw) return null;

  try {
    return JSON.parse(raw);
  } catch (err) {
    try {
      return JSON.parse(Buffer.from(raw, 'base64').toString('utf8'));
    } catch (base64Err) {
      return null;
    }
  }
}

function getServiceAccountCredentials() {
  const inlineJson = parseJsonishEnv(process.env.GOOGLE_DRIVE_SERVICE_ACCOUNT_JSON)
    || parseJsonishEnv(process.env.GOOGLE_SERVICE_ACCOUNT_JSON);
  if (inlineJson?.client_email && inlineJson?.private_key) {
    return inlineJson;
  }

  const credentialsPath = String(process.env.GOOGLE_APPLICATION_CREDENTIALS || '').trim();
  if (credentialsPath) {
    try {
      const parsed = JSON.parse(fs.readFileSync(credentialsPath, 'utf8'));
      if (parsed?.client_email && parsed?.private_key) return parsed;
    } catch (err) {
      throw new Error(`Failed to read GOOGLE_APPLICATION_CREDENTIALS: ${err.message}`);
    }
  }

  const clientEmail = String(process.env.GOOGLE_SERVICE_ACCOUNT_EMAIL || '').trim();
  const privateKey = String(process.env.GOOGLE_PRIVATE_KEY || process.env.GOOGLE_SERVICE_ACCOUNT_PRIVATE_KEY || '')
    .replace(/\\n/g, '\n')
    .trim();
  if (clientEmail && privateKey) {
    return {
      client_email: clientEmail,
      private_key: privateKey,
    };
  }

  return null;
}

async function getDriveAccessToken({ write = false, scope: requestedScope = '' } = {}) {
  const explicitToken = requestedScope ? '' : String(process.env.GOOGLE_DRIVE_ACCESS_TOKEN || '').trim();
  if (explicitToken) return explicitToken;

  const scope = requestedScope || (write ? DRIVE_UPLOAD_SCOPE : DRIVE_READ_SCOPE);
  const cachedDriveToken = cachedDriveTokens.get(scope);
  if (cachedDriveToken && cachedDriveToken.expiresAt > Date.now() + 60000) {
    return cachedDriveToken.accessToken;
  }

  const credentials = getServiceAccountCredentials();
  if (!credentials) return '';

  const nowSeconds = Math.floor(Date.now() / 1000);
  const assertionHeader = base64Url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
  const assertionPayload = base64Url(JSON.stringify({
    iss: credentials.client_email,
    scope,
    aud: DRIVE_TOKEN_URL,
    iat: nowSeconds,
    exp: nowSeconds + 3600,
  }));
  const unsignedAssertion = `${assertionHeader}.${assertionPayload}`;
  const signature = crypto
    .createSign('RSA-SHA256')
    .update(unsignedAssertion)
    .sign(credentials.private_key, 'base64')
    .replace(/=/g, '')
    .replace(/\+/g, '-')
    .replace(/\//g, '_');

  const response = await fetch(DRIVE_TOKEN_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
      assertion: `${unsignedAssertion}.${signature}`,
    }),
  });

  const data = await response.json().catch(() => ({}));
  if (!response.ok || !data.access_token) {
    throw new Error(data.error_description || data.error || 'Failed to authenticate with Google Drive');
  }

  const token = {
    accessToken: data.access_token,
    expiresAt: Date.now() + (Math.max(60, Number(data.expires_in) || 3600) * 1000),
  };
  cachedDriveTokens.set(scope, token);
  return token.accessToken;
}

async function driveFetch(url, options = {}, { write = false } = {}) {
  const accessToken = await getDriveAccessToken({ write });
  if (write && !accessToken) throw projectError('Google Drive uploads need service-account credentials or a write-enabled access token.', 503);
  const apiKey = String(process.env.GOOGLE_DRIVE_API_KEY || process.env.GOOGLE_API_KEY || '').trim();
  const requestUrl = new URL(url);

  if (!accessToken && apiKey) {
    requestUrl.searchParams.set('key', apiKey);
  }

  const headers = {
    ...(options.headers || {}),
  };
  if (accessToken) {
    headers.Authorization = `Bearer ${accessToken}`;
  }

  if (!accessToken && !apiKey) {
    throw new Error('Google Drive access is not configured. Set GOOGLE_DRIVE_API_KEY/GOOGLE_API_KEY or service-account credentials.');
  }

  const response = await fetch(requestUrl.toString(), {
    ...options,
    headers,
  });

  return response;
}

function getDriveFolderIds(settings = {}) {
  const savedFolderIds = Array.isArray(settings.driveFolderIds)
    ? settings.driveFolderIds.map((folderId) => String(folderId || '').trim()).filter(Boolean)
    : [];
  if (savedFolderIds.length > 0) return savedFolderIds;

  return String(process.env.PRINT_STL_DRIVE_FOLDER_IDS || process.env.PRINT_STL_DRIVE_FOLDER_ID || '')
    .split(',')
    .map((folderId) => folderId.trim())
    .filter(Boolean);
}

function getAllowedExtensions(settings = {}) {
  const extensions = String(settings.stlExtensions || process.env.PRINT_STL_EXTENSIONS || 'form,stl,3mf')
    .split(',')
    .map((ext) => ext.trim().replace(/^\./, '').toLowerCase())
    .filter(Boolean);
  return [...new Set([...extensions, 'form'])];
}

function getFileExtension(name) {
  return path.extname(String(name || '')).replace(/^\./, '').toLowerCase();
}

function getFileStem(name) {
  return String(name || '').replace(/\.[^.]+$/, '').trim();
}

function compactName(value) {
  return String(value || '').trim().toUpperCase().replace(/[^A-Z0-9]/g, '');
}

function scoreDriveFileForSku(file, sku, allowedExtensions) {
  if (file?.appProperties?.printQueueUpload === 'true') return -1;
  const extension = getFileExtension(file?.name);
  if (!allowedExtensions.includes(extension)) return -1;

  const skuText = normalizeSku(sku);
  const compactSku = compactName(skuText);
  const name = String(file?.name || '').trim().toUpperCase();
  const stem = getFileStem(name);
  const compactStem = compactName(stem);
  const compactFileName = compactName(name);
  const formatScore = extension === 'form' ? 30 : extension === '3mf' ? 20 : 10;
  if (stem === skuText) return 401 + formatScore;
  if (compactStem === compactSku) return 400 + formatScore;
  if (compactSku && (compactStem.includes(compactSku) || compactFileName.includes(compactSku))) {
    return 100 + formatScore;
  }
  return -1;
}

function scoreDrivePdfForSku(file, sku) {
  const extension = getFileExtension(file?.name);
  if (extension !== 'pdf') return -1;

  const skuText = normalizeSku(sku);
  const compactSku = compactName(skuText);
  const name = String(file?.name || '').trim().toUpperCase();
  const stem = getFileStem(name);
  const compactStem = compactName(stem);

  if (stem === skuText) return 120;
  if (compactStem === compactSku) return 100;
  return -1;
}

function getSafeDriveUrlForError(url) {
  const safeUrl = new URL(url);
  safeUrl.searchParams.delete('key');
  return safeUrl.toString();
}

function formatDriveApiError({ response, data, url, query }) {
  const error = data?.error || {};
  const details = Array.isArray(error.errors)
    ? error.errors.map((entry) => entry.message || entry.reason).filter(Boolean).join('; ')
    : '';
  const message = error.message || details || response.statusText || `HTTP ${response.status}`;
  return [
    `Google Drive search failed (${response.status}): ${message}`,
    query ? `Query: ${query}` : '',
    url ? `URL: ${getSafeDriveUrlForError(url)}` : '',
  ].filter(Boolean).join(' | ');
}

async function runDriveFilesSearchPage(url, query) {
  const response = await driveFetch(url.toString());
  const data = await response.json().catch(() => ({}));
  if (response.ok) {
    return {
      files: Array.isArray(data.files) ? data.files : [],
      nextPageToken: String(data.nextPageToken || ''),
    };
  }

  return {
    error: formatDriveApiError({
      response,
      data,
      url: url.toString(),
      query,
    }),
    status: response.status,
  };
}

async function listDriveFilesByQuery(query, { fields, pageSize = 100 } = {}) {
  const fileFields = fields || 'id,name,mimeType,size,modifiedTime,webViewLink,webContentLink,parents';
  const files = [];
  let pageToken = '';
  let useAllDrives = true;

  do {
    const url = new URL(`${DRIVE_API_BASE}/files`);
    url.searchParams.set('q', query);
    url.searchParams.set('fields', `nextPageToken,files(${fileFields})`);
    url.searchParams.set('pageSize', String(pageSize));
    if (pageToken) url.searchParams.set('pageToken', pageToken);
    if (useAllDrives) {
      url.searchParams.set('supportsAllDrives', 'true');
      url.searchParams.set('includeItemsFromAllDrives', 'true');
    }

    const result = await runDriveFilesSearchPage(url, query);
    if (!result.error) {
      files.push(...result.files);
      pageToken = result.nextPageToken;
      continue;
    }

    if (useAllDrives && result.status === 400) {
      useAllDrives = false;
      pageToken = '';
      files.length = 0;
      continue;
    }

    throw new Error(result.error);
  } while (pageToken);

  return files;
}

async function listDriveFilesForSku(sku, settings = {}) {
  const normalizedSku = normalizeSku(sku);
  const folderIds = getDriveFolderIds(settings);
  const variants = [...new Set([
    normalizedSku, normalizedSku.replace(/[-_\s]+/g, ' '),
    normalizedSku.replace(/[-_\s]+/g, '_'), compactName(normalizedSku),
  ])];
  const searches = variants.map((name) => `name contains '${escapeDriveQueryValue(name)}'`);
  const tokens = normalizedSku.split(/[^A-Z0-9]+/).filter(Boolean);
  if (tokens.length > 1) searches.push(`(${tokens.map((token) => `name contains '${escapeDriveQueryValue(token)}'`).join(' and ')})`);
  const qParts = ['trashed = false', `(${searches.join(' or ')})`];
  if (folderIds.length > 0) {
    const parents = folderIds.map((id) => `'${escapeDriveQueryValue(id)}' in parents`).join(' or ');
    qParts.push(`(${parents})`);
  }
  return listDriveFilesByQuery(qParts.join(' and '), {
    fields: 'id,name,mimeType,size,modifiedTime,webViewLink,webContentLink,appProperties', pageSize: 100,
  });
}

async function listDrivePdfFilesForSku(sku) {
  const normalizedSku = normalizeSku(sku);
  if (!normalizedSku) return [];

  const query = [
    'trashed = false',
    `name contains '${escapeDriveQueryValue(normalizedSku)}'`,
    "mimeType = 'application/pdf'",
  ].join(' and ');

  return listDriveFilesByQuery(query, {
    fields: 'id,name,mimeType,size,modifiedTime,webViewLink,webContentLink,parents',
    pageSize: 100,
  });
}

async function getDriveFileById(fileId) {
  const normalizedFileId = String(fileId || '').trim();
  if (!normalizedFileId) return null;

  const url = new URL(`${DRIVE_API_BASE}/files/${encodeURIComponent(normalizedFileId)}`);
  url.searchParams.set('fields', 'id,name,mimeType,size,modifiedTime,webViewLink,webContentLink');
  url.searchParams.set('supportsAllDrives', 'true');

  const response = await driveFetch(url.toString());
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw new Error(data.error?.message || `Google Drive file lookup failed (${response.status})`);
  }

  return data;
}

async function getDriveFileMetadata(fileId, { fields = 'id,name,mimeType,parents' } = {}) {
  const normalizedFileId = String(fileId || '').trim();
  if (!normalizedFileId) return null;

  const url = new URL(`${DRIVE_API_BASE}/files/${encodeURIComponent(normalizedFileId)}`);
  url.searchParams.set('fields', fields);
  url.searchParams.set('supportsAllDrives', 'true');

  const response = await driveFetch(url.toString());
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw new Error(data.error?.message || `Google Drive file metadata lookup failed (${response.status})`);
  }

  return data;
}

async function isDriveFileInsideFolders(file, rootFolderIds, metadataCache = new Map()) {
  const roots = new Set((Array.isArray(rootFolderIds) ? rootFolderIds : [])
    .map((folderId) => String(folderId || '').trim())
    .filter(Boolean));
  if (roots.size === 0) return true;

  const pendingParentIds = [...(Array.isArray(file?.parents) ? file.parents : [])]
    .map((folderId) => String(folderId || '').trim())
    .filter(Boolean);
  const visited = new Set();

  while (pendingParentIds.length > 0) {
    const parentId = pendingParentIds.pop();
    if (!parentId || visited.has(parentId)) continue;
    if (roots.has(parentId)) return true;
    visited.add(parentId);

    try {
      if (!metadataCache.has(parentId)) {
        metadataCache.set(parentId, await getDriveFileMetadata(parentId));
      }
      const parent = metadataCache.get(parentId);
      if (parent?.mimeType !== DRIVE_FOLDER_MIME_TYPE) continue;
      (Array.isArray(parent.parents) ? parent.parents : []).forEach((nextParentId) => {
        if (nextParentId && !visited.has(String(nextParentId))) {
          pendingParentIds.push(String(nextParentId));
        }
      });
    } catch (err) {
      console.warn(`Failed to inspect Google Drive parent ${parentId}:`, err.message || err);
    }
  }

  return false;
}

function extractDriveFileId(value) {
  const text = String(value || '').trim();
  if (!text) return '';

  const patterns = [
    /\/file\/d\/([^/?#]+)/i,
    /[?&]id=([^&#]+)/i,
    /\/uc\?[^#]*id=([^&#]+)/i,
  ];

  for (const pattern of patterns) {
    const match = text.match(pattern);
    if (match?.[1]) return decodeURIComponent(match[1]);
  }

  return '';
}

async function findDriveFileForSku(sku, settings = {}) {
  const allowedExtensions = getAllowedExtensions(settings);
  // Custom files use a case-safe library key because SKU keys are uppercased.
  const fileKey = normalizeSku(sku).match(/^DRIVEFILE:([0-9A-F]+)$/);
  if (fileKey && fileKey[1].length % 2 === 0) {
    const file = await getDriveFileById(Buffer.from(fileKey[1], 'hex').toString('utf8'));
    return [...allowedExtensions, 'step', 'stp'].includes(getFileExtension(file?.name)) ? file : null;
  }
  const files = await listDriveFilesForSku(sku, settings);
  const scoredFiles = files
    .map((file) => ({
      file,
      score: scoreDriveFileForSku(file, sku, allowedExtensions),
    }))
    .filter((entry) => entry.score >= 0)
    .sort((left, right) => {
      if (right.score !== left.score) return right.score - left.score;
      return String(right.file.modifiedTime || '').localeCompare(String(left.file.modifiedTime || ''));
    });

  return scoredFiles[0]?.file || null;
}

async function getDriveModelFileForSku(sku, settings = {}) {
  return findDriveFileForSku(sku, settings);
}

async function getPrintUploadFolders(settings = {}) {
  const uploadFolder = String(process.env.PRINT_UPLOAD_DRIVE_FOLDER_ID || '').trim();
  return Promise.all((uploadFolder ? [uploadFolder] : getDriveFolderIds(settings)).map(async (id) => {
    let file;
    try { file = await getDriveFileMetadata(id, { fields: 'id,name,mimeType,driveId,capabilities(canAddChildren)' }); }
    catch (err) { throw projectError('The app cannot access the Google Drive upload folder. Ask an administrator to share it with the app as Editor, then retry.', 503); }
    return { id, name: file.name, sharedDrive: Boolean(file.driveId), writable: file.mimeType === DRIVE_FOLDER_MIME_TYPE && file.capabilities?.canAddChildren === true };
  }));
}

async function uploadPrintModelToDrive({ fileName, buffer, folderId, uploadId, shop }) {
  if (!Buffer.isBuffer(buffer) || !buffer.length) throw projectError('The uploaded file is empty.', 400);
  const shopKey = crypto.createHash('sha256').update(String(shop)).digest('hex');
  const properties = { printQueueUpload: 'true', printUploadId: uploadId, printUploadShop: shopKey };
  const fields = 'id,name,mimeType,size,modifiedTime,webViewLink,md5Checksum,appProperties';
  const conditions = Object.entries(properties).map(([key, value]) => `appProperties has { key='${escapeDriveQueryValue(key)}' and value='${escapeDriveQueryValue(value)}' }`);
  const existing = await listDriveFilesByQuery(`trashed = false and '${escapeDriveQueryValue(folderId)}' in parents and ${conditions.join(' and ')}`, { fields, pageSize: 100 });
  const checksum = crypto.createHash('md5').update(buffer).digest('hex');
  if (existing.length) {
    const found = existing.find((file) => file.name === fileName && Number(file.size) === buffer.length && file.md5Checksum === checksum);
    if (!found) throw projectError('This upload reference already belongs to different file contents. Choose the file again.', 409);
    return found;
  }
  const url = new URL('https://www.googleapis.com/upload/drive/v3/files');
  url.searchParams.set('uploadType', 'resumable');
  url.searchParams.set('supportsAllDrives', 'true');
  url.searchParams.set('fields', fields);
  const start = await driveFetch(url.toString(), {
    method: 'POST', headers: { 'Content-Type': 'application/json; charset=UTF-8', 'X-Upload-Content-Type': 'application/octet-stream', 'X-Upload-Content-Length': String(buffer.length) },
    body: JSON.stringify({ name: fileName, parents: [folderId], appProperties: properties }),
  }, { write: true });
  const failUpload = async (response) => {
    const data = await response.json().catch(() => ({}));
    const reason = data.error?.errors?.[0]?.reason;
    if (reason === 'storageQuotaExceeded') throw projectError('Google Drive cannot store this upload with the app’s service account. Use a Shared Drive folder or configure delegated user access. No print job was added.', 422);
    throw projectError(`Google Drive upload failed: ${data.error?.message || response.statusText || response.status}`, 502);
  };
  if (!start.ok) await failUpload(start);
  const location = start.headers.get('location');
  if (!location) throw projectError('Google Drive did not provide an upload session. Please retry.', 502);
  const session = new URL(location);
  if (session.protocol !== 'https:' || !session.hostname.endsWith('.googleapis.com')) throw projectError('Google Drive returned an invalid upload session.', 502);
  const complete = await driveFetch(session.toString(), {
    method: 'PUT', headers: { 'Content-Type': 'application/octet-stream', 'Content-Length': String(buffer.length) }, body: buffer,
  }, { write: true });
  if (!complete.ok) await failUpload(complete);
  const file = await complete.json();
  if (!file.id || Number(file.size) !== buffer.length || file.md5Checksum !== checksum) throw projectError('Google Drive could not verify the complete uploaded file. Please retry.', 502);
  return file;
}

async function findDriveQcPdfForSku(sku, settings = {}) {
  const files = await listDrivePdfFilesForSku(sku);
  const rootFolderIds = getDriveFolderIds(settings);
  const metadataCache = new Map();
  const eligibleFiles = [];

  for (const file of files) {
    if (scoreDrivePdfForSku(file, sku) < 0) continue;
    if (await isDriveFileInsideFolders(file, rootFolderIds, metadataCache)) {
      eligibleFiles.push(file);
    }
  }

  const scoredFiles = eligibleFiles
    .map((file) => ({
      file,
      score: scoreDrivePdfForSku(file, sku),
    }))
    .filter((entry) => entry.score >= 0)
    .sort((left, right) => {
      if (right.score !== left.score) return right.score - left.score;
      return String(right.file.modifiedTime || '').localeCompare(String(left.file.modifiedTime || ''));
    });

  return scoredFiles[0]?.file || null;
}

async function downloadDriveFile({ file, targetDir, label }) {
  if (!file?.id) throw new Error('Missing Google Drive file id');

  fs.mkdirSync(targetDir, { recursive: true });
  const fileIdentity = crypto.createHash('sha256').update(String(file.id)).digest('hex').slice(0, 16);
  const localFileName = `${sanitizeFilePart(label)}__${fileIdentity}__${sanitizeFilePart(file.name, 'model.stl')}`;
  const localPath = path.join(targetDir, localFileName);
  const url = new URL(`${DRIVE_API_BASE}/files/${encodeURIComponent(file.id)}`);
  url.searchParams.set('alt', 'media');
  url.searchParams.set('supportsAllDrives', 'true');

  const response = await driveFetch(url.toString());
  if (!response.ok) {
    const body = await response.text().catch(() => '');
    throw new Error(`Failed to download ${file.name || file.id} (${response.status}): ${body}`);
  }

  const buffer = await response.buffer();
  fs.writeFileSync(localPath, buffer);

  return localPath;
}

function evictStlPreview(key) {
  const entry = stlPreviewCache.get(key);
  if (!entry) return;
  cancelExpiry(entry.expiry);
  stlPreviewBytes -= entry.size;
  stlPreviewCache.delete(key);
}

async function openCachedStlPreview(shop, file, url, size) {
  const key = JSON.stringify([shop, file.id, file.modifiedTime, size]);
  let entry = stlPreviewCache.get(key);
  if (entry) {
    // Refresh LRU order without extending the five-minute lifetime.
    stlPreviewCache.delete(key);
    stlPreviewCache.set(key, entry);
  } else {
    // Count in-flight loads against the same budget. Concurrent previews
    // share the raw bytes, never the stream or a previously applied pose.
    while (stlPreviewCache.size >= STL_PREVIEW_MAX_ENTRIES || stlPreviewBytes + size > STL_PREVIEW_MAX_BYTES) {
      evictStlPreview(stlPreviewCache.keys().next().value);
    }
    const pending = driveFetch(url, { size }).then(async (response) => {
      if (!response.ok) {
        response.body?.destroy();
        throw new Error('Drive download failed');
      }
      const bytes = await response.buffer();
      if (bytes.length !== size) throw new Error('Drive file size changed');
      return bytes;
    }).catch(() => {
      if (stlPreviewCache.get(key) === entry) evictStlPreview(key);
      throw new Error('Could not load the complete STL preview from Google Drive. Please retry.');
    });
    entry = { size, pending, expiry: scheduleExpiry(() => evictStlPreview(key), STL_PREVIEW_TTL_MS) };
    entry.expiry.unref();
    stlPreviewBytes += size;
    stlPreviewCache.set(key, entry);
  }
  const bytes = await entry.pending;
  return new fetch.Response(Readable.from(bytes), {
    headers: { 'content-type': 'model/stl', 'content-length': String(size) },
  });
}

async function openDriveModelFileStreamForSku(sku, settings = {}, { preview = false, shop, resolvedFile } = {}) {
  const normalizedSku = normalizeSku(sku);
  if (!normalizedSku) return null;

  const file = resolvedFile || await findDriveFileForSku(normalizedSku, settings);
  if (!file) return null;
  if (preview && getFileExtension(file.name) === 'form') {
    return { file, previewFile: await getFormModelPreview(file, normalizedSku) };
  }

  const url = new URL(`${DRIVE_API_BASE}/files/${encodeURIComponent(file.id)}`);
  url.searchParams.set('alt', 'media');
  url.searchParams.set('supportsAllDrives', 'true');

  const size = Number(file.size);
  if (preview && shop && file.id && file.modifiedTime && getFileExtension(file.name) === 'stl'
    && Number.isSafeInteger(size) && size > 0 && size <= STL_PREVIEW_MAX_FILE_BYTES) {
    return { file, response: await openCachedStlPreview(shop, file, url.toString(), size) };
  }

  const response = await driveFetch(url.toString());
  if (!response.ok) {
    const body = await response.text().catch(() => '');
    throw new Error(`Failed to download ${file.name || normalizedSku} (${response.status}): ${body}`);
  }

  return {
    file,
    response,
  };
}

async function openDriveQcPdfStreamForSku(sku, settings = {}) {
  const normalizedSku = normalizeSku(sku);
  if (!normalizedSku) return null;

  const file = await findDriveQcPdfForSku(normalizedSku, settings);
  if (!file) return null;

  const url = new URL(`${DRIVE_API_BASE}/files/${encodeURIComponent(file.id)}`);
  url.searchParams.set('alt', 'media');
  url.searchParams.set('supportsAllDrives', 'true');

  const response = await driveFetch(url.toString());
  if (!response.ok) {
    const body = await response.text().catch(() => '');
    throw new Error(`Failed to download ${file.name || `${normalizedSku}.pdf`} (${response.status}): ${body}`);
  }

  return {
    file,
    response,
  };
}

function expandQueueItemToBuildParts(item) {
  if (isManualCadQueueItem(item)) return [];
  const parts = [];
  const queueItemId = Number(item?.id);
  const sourceType = String(item?.sourceType || '').trim().toLowerCase();

  if (isCustomPreformFile(item)) {
    return [{ sourceType: 'custom', sku: '', title: String(item.title || item.customFileName || `Custom ${queueItemId || ''}`).trim(),
      typeRaw: 'CUSTOM', requiresCage: item.requiresCage === true, notes: String(item.notes || '').trim(),
      quantity: Math.max(1, Number(item.quantity) || 1), customFileUrl: String(item.customFileUrl || '').trim(),
      queueItemIds: Number.isFinite(queueItemId) ? [queueItemId] : [],
      planningSources: [{ queueItemId, quantity: Math.max(1, Number(item.quantity) || 1),
        familyKey: `CUSTOM:${getCustomPreformFileKey(item)}`, queuedAt: item.createdAt || null }] }];
  }

  if (!item?.isRework && sourceType === 'catalog' && item?.sku && shouldResolvePartFile(item)) {
    parts.push({
      sourceType: 'catalog',
      sku: normalizeSku(item.sku),
      title: String(item.title || item.sku).trim(),
      typeRaw: String(item.typeRaw || '').trim(),
      requiresCage: item.requiresCage === true,
      quantity: Math.max(1, Number(item.quantity) || 1),
      queueItemIds: Number.isFinite(queueItemId) ? [queueItemId] : [],
      planningSources: [{ queueItemId, quantity: Math.max(1, Number(item.quantity) || 1),
        familyKey: normalizeSku(item.rootSku || item.sku), queuedAt: item.createdAt || null,
        rootSku: normalizeSku(item.rootSku || item.sku), parentSku: normalizeSku(item.parentSku), bundleMultiplier: 1 }],
    });
  }

  (Array.isArray(item?.childItems) ? item.childItems : []).forEach((childItem) => {
    const sku = normalizeSku(childItem?.sku);
    if (!sku || childItem.isRework || childItem.preformBuildExcluded === true || !shouldResolvePartFile(childItem)) return;
    const buildQuantity = getPreformChildBuildQuantity(childItem);
    if (!buildQuantity) return;
    parts.push({
      sourceType: 'catalog',
      sku,
      title: String(childItem.title || sku).trim(),
      typeRaw: String(childItem.typeRaw || '').trim(),
      requiresCage: childItem.requiresCage === true,
      quantity: buildQuantity,
      queueItemIds: Number.isFinite(queueItemId) ? [queueItemId] : [],
      planningSources: [{ queueItemId, quantity: buildQuantity,
        familyKey: normalizeSku(item.rootSku || item.sku || childItem.parentSku || sku), queuedAt: item.createdAt || null,
        rootSku: normalizeSku(item.rootSku || item.sku), parentSku: normalizeSku(childItem.parentSku || item.sku),
        bundleMultiplier: buildQuantity / Math.max(1, Number(item.quantity) || 1) }],
    });
  });

  return parts;
}

// Both approval and printer completion need the actual selected copies.
// Parent quantity alone misses component-only assemblies and reduced picks.
function getRequiredPreformCopies(item) {
  const copies = new Map();
  try {
    for (const part of expandQueueItemToBuildParts(item)) {
      copies.set(part.sku, (copies.get(part.sku) || 0) + part.quantity);
    }
  } catch (err) {
    if (err.code === 'PREFORM_COMPONENT_QUANTITY_INVALID') return new Map();
    throw err;
  }
  return copies;
}

function applyPartFileRequirement(part, settings = {}) {
  if (isCustomPreformFile(part) || part?._preflightSaved === true) return part;
  const sku = normalizeSku(part?.sku), requirement = settings.partFileRequirements?.[sku];
  return typeof requirement === 'boolean' ? { ...part, requiresModelFile: requirement, hideOwnPickRow: !requirement } : part;
}

function shouldResolvePartFile(part, settings = {}) {
  return part?._preflightSaved === true || isCustomPreformFile(part)
    || isPreformPartFileRequired(applyPartFileRequirement(part, settings));
}

function applyQueueItemFileRequirements(item, settings = {}) {
  return { ...applyPartFileRequirement(item, settings), childItems: (item.childItems || []).map(child => applyPartFileRequirement(child, settings)) };
}

function expandQueueItemsToBuildParts(items, settings = {}) {
  return (Array.isArray(items) ? items : []).flatMap(item => expandQueueItemToBuildParts(applyQueueItemFileRequirements(item, settings)));
}

function getPrintQueueOrientationKeys(items, settings = {}) {
  return Array.from(new Set(expandQueueItemsToBuildParts(items, settings)
    .map(getPartOrientationKey)
    .filter(Boolean)));
}

function getPartOrientationKey(part) {
  if (isCustomPreformFile(part)) {
    const key = getCustomPreformFileKey(part);
    return key.startsWith('DRIVEFILE:') ? key : '';
  }
  if (part?.sku) return normalizeSku(part.sku);
  const fileId = extractDriveFileId(part?.customFileUrl);
  return fileId ? `DRIVEFILE:${Buffer.from(fileId).toString('hex').toUpperCase()}` : '';
}

function mergeBuildParts(parts) {
  const merged = new Map();

  parts.forEach((input) => {
    const part = normalizeBuildPartSource(input);
    const key = getBuildPartKey(part);
    if (!merged.has(key)) {
      merged.set(key, {
        ...part,
        quantity: 0,
        queueItemIds: [],
        planningSources: [],
      });
    }

    const existing = merged.get(key);
    existing.requiresCage = existing.requiresCage === true || part.requiresCage === true;
    existing.quantity += Math.max(1, Number(part.quantity) || 1);
    existing.planningSources.push(...(Array.isArray(part.planningSources) ? part.planningSources : []));
    (part.queueItemIds || []).forEach((id) => {
      if (!existing.queueItemIds.includes(id)) existing.queueItemIds.push(id);
    });
  });

  return Array.from(merged.values());
}

function normalizeBuildPartSource(part) {
  return isCustomPreformFile(part) ? { ...part, sourceType: 'custom', sku: '', rootSku: '', parentSku: '', typeRaw: 'CUSTOM', isRework: false } : part;
}

function normalizePreformOrientation(value) {
  if (!value || typeof value !== 'object') return null;
  const angles = [value.x, value.y, value.z];
  if (angles.some((angle) => typeof angle !== 'number' || !Number.isFinite(angle))) return null;
  return { x: value.x, y: value.y, z: value.z };
}

function quaternionFromEulerOrientation(orientation) {
  const normalized = normalizePreformOrientation(orientation);
  if (!normalized) return null;

  const c1 = Math.cos(normalized.x / 2);
  const c2 = Math.cos(normalized.y / 2);
  const c3 = Math.cos(normalized.z / 2);
  const s1 = Math.sin(normalized.x / 2);
  const s2 = Math.sin(normalized.y / 2);
  const s3 = Math.sin(normalized.z / 2);

  return {
    x: s1 * c2 * c3 + c1 * s2 * s3,
    y: c1 * s2 * c3 - s1 * c2 * s3,
    z: c1 * c2 * s3 + s1 * s2 * c3,
    w: c1 * c2 * c3 - s1 * s2 * s3,
  };
}

function rotateVectorByQuaternion(vector, quaternion) {
  const x = Number(vector?.x || 0);
  const y = Number(vector?.y || 0);
  const z = Number(vector?.z || 0);
  const qx = quaternion.x;
  const qy = quaternion.y;
  const qz = quaternion.z;
  const qw = quaternion.w;

  const ix = qw * x + qy * z - qz * y;
  const iy = qw * y + qz * x - qx * z;
  const iz = qw * z + qx * y - qy * x;
  const iw = -qx * x - qy * y - qz * z;

  return {
    x: ix * qw + iw * -qx + iy * -qz - iz * -qy,
    y: iy * qw + iw * -qy + iz * -qx - ix * -qz,
    z: iz * qw + iw * -qz + ix * -qy - iy * -qx,
  };
}

function normalizeVector(vector) {
  const length = Math.sqrt((vector.x ** 2) + (vector.y ** 2) + (vector.z ** 2));
  if (!Number.isFinite(length) || length <= 0) return vector;
  return {
    x: vector.x / length,
    y: vector.y / length,
    z: vector.z / length,
  };
}

function looksLikeBinaryStl(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 84) return false;
  const triangleCount = buffer.readUInt32LE(80);
  const expectedLength = 84 + triangleCount * 50;
  if (expectedLength === buffer.length) return true;

  const prefix = buffer.subarray(0, 5).toString('utf8').toLowerCase();
  if (prefix === 'solid') return false;

  return expectedLength > 84 && expectedLength <= buffer.length;
}

function readBinaryStlVector(buffer, offset) {
  return {
    x: buffer.readFloatLE(offset),
    y: buffer.readFloatLE(offset + 4),
    z: buffer.readFloatLE(offset + 8),
  };
}

function writeBinaryStlVector(buffer, offset, vector) {
  buffer.writeFloatLE(Number.isFinite(vector.x) ? vector.x : 0, offset);
  buffer.writeFloatLE(Number.isFinite(vector.y) ? vector.y : 0, offset + 4);
  buffer.writeFloatLE(Number.isFinite(vector.z) ? vector.z : 0, offset + 8);
}

function transformBinaryStlBuffer(buffer, quaternion) {
  const transformed = Buffer.from(buffer);
  const triangleCount = transformed.readUInt32LE(80);
  const maxTriangles = Math.floor((transformed.length - 84) / 50);
  const safeTriangleCount = Math.min(triangleCount, maxTriangles);

  for (let triangleIndex = 0; triangleIndex < safeTriangleCount; triangleIndex += 1) {
    const baseOffset = 84 + triangleIndex * 50;
    const normal = normalizeVector(rotateVectorByQuaternion(readBinaryStlVector(transformed, baseOffset), quaternion));
    writeBinaryStlVector(transformed, baseOffset, normal);

    [12, 24, 36].forEach((vertexOffset) => {
      const rotatedVertex = rotateVectorByQuaternion(
        readBinaryStlVector(transformed, baseOffset + vertexOffset),
        quaternion
      );
      writeBinaryStlVector(transformed, baseOffset + vertexOffset, rotatedVertex);
    });
  }

  return transformed;
}

function formatStlNumber(value) {
  const number = Number(value);
  if (!Number.isFinite(number) || Math.abs(number) < 1e-9) return '0';
  return Number(number.toFixed(6)).toString();
}

function transformAsciiStlBuffer(buffer, quaternion) {
  const numberPattern = '([+-]?(?:\\d+(?:\\.\\d*)?|\\.\\d+)(?:[eE][+-]?\\d+)?)';
  const stlLinePattern = new RegExp(
    `\\b(facet\\s+normal|vertex)\\s+${numberPattern}\\s+${numberPattern}\\s+${numberPattern}`,
    'gi'
  );
  const text = buffer.toString('utf8');
  const transformed = text.replace(stlLinePattern, (match, label, x, y, z) => {
    let vector = rotateVectorByQuaternion({ x, y, z }, quaternion);
    if (/normal/i.test(label)) vector = normalizeVector(vector);
    return `${label} ${formatStlNumber(vector.x)} ${formatStlNumber(vector.y)} ${formatStlNumber(vector.z)}`;
  });

  return Buffer.from(transformed, 'utf8');
}

function transformStlBufferOrientation(buffer, orientation) {
  const sourceBuffer = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer || []);
  const quaternion = quaternionFromEulerOrientation(orientation);
  if (!quaternion || sourceBuffer.length === 0) return sourceBuffer;

  if (looksLikeBinaryStl(sourceBuffer)) {
    return transformBinaryStlBuffer(sourceBuffer, quaternion);
  }

  return transformAsciiStlBuffer(sourceBuffer, quaternion);
}

function toPreformOrientation(orientation) {
  // The viewer uses Three.js XYZ radians; PreForm Euler angles use ZXY degrees.
  // A matrix preserves the saved pose without mixing these conventions.
  const quaternion = quaternionFromEulerOrientation(orientation);
  if (!quaternion) return null;
  const x = rotateVectorByQuaternion({ x: 1, y: 0, z: 0 }, quaternion);
  const y = rotateVectorByQuaternion({ x: 0, y: 1, z: 0 }, quaternion);
  const z = rotateVectorByQuaternion({ x: 0, y: 0, z: 1 }, quaternion);
  return { linear: [[x.x, y.x, z.x], [x.y, y.y, z.y], [x.z, y.z, z.z]] };
}

function getMatchingPartOrientation({ part, file, settings = {} }) {
  if (!file?.id || getFileExtension(file.name) === 'form') return null;
  if (part._preflightSaved === true && String(part.driveFileId || `CACHED:${getPartOrientationKey(part)}`) === String(file.id)
    && String(part.driveModifiedTime || '') === String(file.modifiedTime || '') && normalizePreformOrientation(part.orientation)) {
    return { orientation: normalizePreformOrientation(part.orientation), lockMode: part.lockMode || PREFORM_ROTATION_LOCK, updatedAt: part.orientationUpdatedAt || null };
  }
  const orientations = settings.partOrientations && typeof settings.partOrientations === 'object'
    ? settings.partOrientations
    : {};
  const record = orientations[getPartOrientationKey(part)];
  if (getPrintPartOrientationStatus(record, file) !== 'current') return null;

  const orientation = normalizePreformOrientation(record.orientation);
  if (!orientation) return null;

  return {
    orientation,
    lockMode: PREFORM_ROTATION_LOCK,
    updatedAt: record.updatedAt || null,
  };
}

function getPrintPartOrientationStatus(record, file) {
  if (file?.id && getFileExtension(file.name) === 'form') return 'current';
  if (!normalizePreformOrientation(record?.orientation)) return 'missing';
  if (!file?.id) return 'file_missing';
  if (String(record.driveFileId || '').trim() !== String(file.id).trim()
    || String(record.driveModifiedTime || '').trim() !== String(file.modifiedTime || '').trim()) return 'stale';
  return 'current';
}

function usesNativeFormOrientation(part) {
  return getFileExtension(part.localPath || part.driveFileName) === 'form';
}

function getPreformPackingConfig() {
  const buildVolumeMl = getPositiveEnvNumber('PREFORM_BUILD_VOLUME_ML', DEFAULT_FUSE_BUILD_VOLUME_ML);

  return {
    modelSpacingMm: PREFORM_MODEL_SPACING_MM,
    wallSpacingMm: PREFORM_WALL_SPACING_MM,
    buildVolumeMl,
  };
}

function expandPartsToModelJobs(parts) {
  const jobGroups = [];

  (Array.isArray(parts) ? parts : []).forEach((part) => {
    const { planningSources, ...sourcePart } = part;
    const quantity = Math.max(1, Number(part.quantity) || 1);
    const sources = (part.planningSources || []).flatMap(source =>
      Array.from({ length: Math.max(0, Math.floor(Number(source.quantity) || 0)) }, (_, index) => ({ source, index })));
    const partJobs = [];
    for (let index = 0; index < quantity; index += 1) {
      const contribution = sources[index];
      const source = contribution?.source;
      partJobs.push({
        ...sourcePart,
        ...(source ? { queueItemIds: Number.isSafeInteger(source.queueItemId) && source.queueItemId > 0 ? [source.queueItemId] : [],
          planning: { familyKey: source.familyKey, queuedAt: source.queuedAt,
            rootSku: source.rootSku, parentSku: source.parentSku,
            ...(Number.isInteger(source.bundleMultiplier) && source.bundleMultiplier > 0
              ? { bundleKey: `${source.queueItemId}:${Math.floor((contribution.index + (source.offset || 0)) / source.bundleMultiplier)}` } : {}) } } : {}),
        sourcePartQuantity: quantity,
        quantity: 1,
        instanceIndex: index + 1,
        instanceTotal: quantity,
        instanceName: part.sku
          ? `${part.purpose === 'overstock' ? 'Overstock ' : ''}${part.sku} ${index + 1}/${quantity}`
          : `${part.title} ${index + 1}/${quantity}`,
      });
    }
    if (partJobs.length > 0) jobGroups.push(partJobs);
  });

  return jobGroups.flat();
}

function getBuildPartKey(part) {
  return isCustomPreformFile(part)
    ? `CUSTOM:${getCustomPreformFileKey(part)}`
    : `${part.purpose === 'overstock' ? 'OVERSTOCK' : 'SKU'}:${part.sku}`;
}

function summarizeBuildJobs(jobs) {
  const summaries = new Map();

  (Array.isArray(jobs) ? jobs : []).forEach((job) => {
    const key = getBuildPartKey(job);
    if (!summaries.has(key)) {
      summaries.set(key, {
        sourceType: job.sourceType,
        purpose: job.purpose || 'queued',
        sku: job.sku,
        title: job.title,
        notes: job.notes || '',
        location: job.location || '',
        typeRaw: job.typeRaw,
        quantity: 0,
        queueItemIds: [],
        driveFileId: job.driveFileId,
        driveFileName: job.driveFileName,
        driveWebViewLink: job.driveWebViewLink,
        localPath: job.localPath,
        requiresCage: job.requiresCage === true,
        ...(job.nativeFormCage ? { nativeFormCage: true } : {}),
        ...(isCustomPreformFile(job) ? { customFileUrl: job.customFileUrl || '' } : {}),
      });
    }

    const summary = summaries.get(key);
    summary.quantity += 1;
    (job.queueItemIds || []).forEach((id) => {
      if (!summary.queueItemIds.includes(id)) summary.queueItemIds.push(id);
    });
  });

  return Array.from(summaries.values());
}

function getSceneMaterialVolumeMl(scene) {
  const value = Number(scene?.material_usage?.total_sintered_powder_ml ?? scene?.material_usage?.volume_ml ?? 0);
  return Number.isFinite(value) && value > 0 ? value : 0;
}

function getSceneModelCount(scene) {
  return Array.isArray(scene?.models) ? scene.models.length : 0;
}

function getSceneLayerCount(scene) {
  const value = Number(scene?.layer_count || scene?.layerCount || 0);
  return Number.isFinite(value) && value > 0 ? value : 0;
}

function getPreformJobLabel(job) {
  return String(job?.instanceName || job?.sku || job?.title || job?.localPath || 'Unnamed model').trim();
}

function getPreformServerBaseUrl() {
  return String(process.env.PREFORM_SERVER_URL || '').trim().replace(/\/+$/, '');
}

function getPreformRequestTimeoutMs() {
  return Math.floor(getPositiveEnvNumber('PREFORM_REQUEST_TIMEOUT_MS', 10 * 60 * 1000));
}

function normalizePreformLabel(value) {
  return String(value || '').trim().toLowerCase().replace(/\s+/g, ' ')
    .replace(/^fuse\s*1\s*\+\s*30\s*w$/, 'fuse 1+');
}

function tokenizePreformLabel(value) {
  return normalizePreformLabel(value)
    .replace(/\+/g, ' plus ')
    .replace(/[^a-z0-9]+/g, ' ')
    .split(' ')
    .filter(Boolean);
}

function scorePreformLabel(label, requestedLabel) {
  const normalizedLabel = normalizePreformLabel(label);
  const normalizedRequested = normalizePreformLabel(requestedLabel);
  if (!normalizedLabel || !normalizedRequested) return -1;
  if (normalizedLabel === normalizedRequested) return 1000;

  const labelTokens = tokenizePreformLabel(label);
  const requestedTokens = tokenizePreformLabel(requestedLabel);
  if (!labelTokens.length || !requestedTokens.length) return -1;

  const requestedPrefixMatches = requestedTokens.every((token, index) => labelTokens[index] === token);
  if (requestedPrefixMatches) {
    const extraTokens = labelTokens.slice(requestedTokens.length);
    if (extraTokens.length === 0) return 950;
    if (extraTokens.length === 1 && extraTokens[0] === 'powder') return 920;
    return 700 - extraTokens.length;
  }

  const compactLabel = labelTokens.join('');
  const compactRequested = requestedTokens.join('');
  if (compactLabel === compactRequested) return 900;
  if (compactLabel.includes(compactRequested)) return 250;

  return -1;
}

function findPreformLabelMatch(entries, requestedLabel) {
  return (Array.isArray(entries) ? entries : [])
    .map((entry) => ({
      entry,
      score: scorePreformLabel(entry?.label, requestedLabel),
    }))
    .filter((candidate) => candidate.score >= 0)
    .sort((left, right) => {
      if (right.score !== left.score) return right.score - left.score;
      return String(left.entry?.label || '').length - String(right.entry?.label || '').length;
    })[0]?.entry || null;
}

function getPreformEntryLabels(entries) {
  return (Array.isArray(entries) ? entries : [])
    .map((entry) => String(entry?.label || '').trim())
    .filter(Boolean);
}

function normalizePreformSceneSettings(settings) {
  if (!settings || typeof settings !== 'object') return null;
  return settings.scene_settings || settings.sceneSettings || null;
}

function parsePreformLayerThickness(value) {
  const raw = String(value || '').trim();
  if (!raw) return null;
  if (raw.toUpperCase() === 'ADAPTIVE') return 'ADAPTIVE';

  const layerThickness = Number(raw);
  return Number.isFinite(layerThickness) && layerThickness > 0 ? layerThickness : null;
}

function buildExplicitPreformScenePayload() {
  const rawPayload = parseJsonishEnv(process.env.PREFORM_SCENE_JSON);
  if (rawPayload && typeof rawPayload === 'object') return rawPayload;

  const machineType = String(process.env.PREFORM_MACHINE_TYPE || '').trim();
  const materialCode = String(process.env.PREFORM_MATERIAL_CODE || '').trim();
  const printSetting = String(process.env.PREFORM_PRINT_SETTING || '').trim();
  const layerThickness = parsePreformLayerThickness(process.env.PREFORM_LAYER_THICKNESS_MM);

  const missing = [];
  if (!machineType) missing.push('PREFORM_MACHINE_TYPE');
  if (!materialCode) missing.push('PREFORM_MATERIAL_CODE');
  if (!printSetting) missing.push('PREFORM_PRINT_SETTING');
  if (!layerThickness) missing.push('PREFORM_LAYER_THICKNESS_MM');
  if (missing.length > 0) return null;

  return {
    machine_type: machineType,
    material_code: materialCode,
    print_setting: printSetting,
    layer_thickness_mm: layerThickness,
  };
}

async function buildPreformScenePayloadFromLabels() {
  const printerLabel = String(
    process.env.PREFORM_PRINTER_LABEL
    || process.env.PREFORM_MACHINE_LABEL
    || 'Fuse 1+ 30W'
  ).trim();
  const materialLabel = String(process.env.PREFORM_MATERIAL_LABEL || 'Nylon 12').trim();
  const materialSettingLabel = String(
    process.env.PREFORM_MATERIAL_SETTING_LABEL
    || process.env.PREFORM_PRINT_PROFILE_LABEL
    || ''
  ).trim();
  const materialData = await preformRequest('/v1/print-setting/list/', {});
  const printerTypes = Array.isArray(materialData?.printer_types)
    ? materialData.printer_types
    : (Array.isArray(materialData?.printerTypes) ? materialData.printerTypes : []);
  const printer = findPreformLabelMatch(printerTypes, printerLabel);
  if (!printer) {
    throw new Error(`PreForm printer "${printerLabel}" was not found. Available printers: ${getPreformEntryLabels(printerTypes).join(', ') || 'none'}.`);
  }

  const materials = Array.isArray(printer.materials) ? printer.materials : [];
  const material = findPreformLabelMatch(materials, materialLabel);
  if (!material) {
    throw new Error(`PreForm material "${materialLabel}" was not found for ${printer.label}. Available materials: ${getPreformEntryLabels(materials).join(', ') || 'none'}.`);
  }

  const materialSettings = Array.isArray(material.material_settings)
    ? material.material_settings
    : (Array.isArray(material.materialSettings) ? material.materialSettings : []);
  // Labels can rename the current DEFAULT profile to "Speed Optimized".
  // Resolve its canonical code first; catalog order often starts with Legacy.
  const defaultSetting = materialSettings.find((entry) => /^DEFAULT(?:_|$)/i.test(String(normalizePreformSceneSettings(entry)?.print_setting || '')))
    || materialSettings.find((entry) => /\bdefault\b/i.test(String(entry?.label || ''))
      && !/\blegacy\b/i.test(String(entry?.label || ''))
      && !/^LEGACY/i.test(String(normalizePreformSceneSettings(entry)?.print_setting || '')));
  const materialSetting = !materialSettingLabel || normalizePreformLabel(materialSettingLabel) === 'default'
    ? defaultSetting
    : findPreformLabelMatch(materialSettings, materialSettingLabel);
  if (!materialSetting) {
    throw new Error(`No PreForm ${materialSettingLabel || 'Default'} material setting found for ${printer.label} / ${material.label}. Available settings: ${getPreformEntryLabels(materialSettings).join(', ') || 'none'}.`);
  }

  const sceneSettings = normalizePreformSceneSettings(materialSetting);
  if (!sceneSettings) {
    throw new Error(`PreForm material setting "${materialSetting.label}" did not include scene_settings.`);
  }

  return sceneSettings;
}

async function buildPreformScenePayload() {
  return buildExplicitPreformScenePayload() || buildPreformScenePayloadFromLabels();
}

async function preformRequest(pathname, body, method = 'POST') {
  const baseUrl = getPreformServerBaseUrl();
  if (!baseUrl) {
    return null;
  }

  const response = await fetch(`${baseUrl}${pathname}`, {
    method,
    headers: { 'Content-Type': 'application/json' },
    ...(!['GET', 'HEAD'].includes(method) ? { body: JSON.stringify(body || {}) } : {}),
    timeout: getPreformRequestTimeoutMs(),
  });
  const data = await response.json().catch(() => ({}));
  logPreformFullResponse({
    method,
    pathname,
    status: response.status,
    ok: response.ok,
    requestBody: body || {},
    responseBody: data,
  });
  if (!response.ok) {
    const error = new Error(data.error?.message || data.message
      || (typeof data.error === 'string' ? data.error : '')
      || `PreFormServer request failed (${response.status}). Check that PreForm Server supports the v1 packing API.`);
    error.status = response.status;
    error.data = data;
    error.pathname = pathname;
    throw error;
  }
  return data;
}

async function deletePreformModel(sceneId, modelId) {
  if (!sceneId || !modelId) throw new Error('Cannot delete a PreForm model without its scene and model IDs.');
  return preformRequest('/v1/scene/model/delete/', {
    scene_id: sceneId, model_ids: [modelId],
  }, 'DELETE');
}

async function createPreformScene(scenePayload) {
  const scene = await preformRequest('/v1/scene/create/', scenePayload);
  const sceneId = scene?.scene_id || scene?.id || scene?.sceneId;
  if (!sceneId) {
    throw new Error('PreFormServer did not return a scene id.');
  }
  preformLog('Created scene.', { sceneId });
  return {
    scene,
    sceneId,
  };
}

async function openFormModel(file, sku) {
  const opened = await preformRequest('/v1/scene/open/?async=false', { file });
  const sceneIds = (opened?.scenes || []).map((scene) => scene.scene_id);
  const cleanup = async () => {
    for (const scene_id of sceneIds) {
      try { await preformRequest('/v1/scene/delete/', { scene_id }, 'DELETE'); }
      catch (err) { console.warn('Could not clean up a FORM source scene:', err.message); }
    }
  };
  try {
    const models = [];
    for (const sceneId of sceneIds) {
      const scene = await getPreformScene(sceneId);
      const cage = sourceCage(scene, sceneIds.length, sku);
      if (cage) return { sceneId, cage, cleanup };
      for (const model of scene.models || []) models.push({ sceneId, model });
    }
    let selected = models.length === 1 ? models[0] : null;
    if (!selected) {
      const matching = models.filter(({ model }) => {
        const name = String(model.name || '').trim().toUpperCase();
        return [name, getFileStem(name)].some((candidate) => candidate === normalizeSku(sku) || compactName(candidate) === compactName(sku));
      });
      if (matching.length === 1) selected = matching[0];
    }
    if (!selected || selected.model.visible === false) {
      throw new Error(`The FORM file for ${sku} must contain one visible part, one complete cage, or exactly one model named ${sku}. It contains ${models.length} models. No parts were added.`);
    }
    return { ...selected, cleanup };
  } catch (err) { await cleanup(); throw err; }
}

async function getFormModelPreview(file, sku) {
  const key = crypto.createHash('sha256').update(JSON.stringify(['native-pose-v2', file.id, file.modifiedTime, file.size, sku])).digest('hex');
  const folder = path.join(path.resolve(process.env.PRINT_STL_DOWNLOAD_DIR || DEFAULT_DOWNLOAD_ROOT), '.model-previews', key);
  const target = path.join(folder, 'base-mesh.stl');
  if (fs.existsSync(target)) return target;
  if (formPreviewRequests.has(key)) return formPreviewRequests.get(key);
  if (!getPreformServerBaseUrl()) throw new Error('PreFormServer is needed to preview FORM files. The original FORM file can still be downloaded.');
  const pending = (async () => {
    const source = await downloadDriveFile({ file, targetDir: folder, label: sku });
    const opened = await openFormModel(source, sku);
    try {
      const result = await preformRequest('/v1/scene/model/export/', {
        scene_id: opened.sceneId, model_ids: opened.cage?.group.model_ids || [opened.model.id], folder_path: folder,
        export_mode: 'NORMAL', single_file: true, filename_postfix: '_base_preview',
      });
      const exported = result?.exported_files?.[0];
      if (result?.exported_files?.length !== 1 || !exported
        || !path.resolve(exported).startsWith(`${path.resolve(folder)}${path.sep}`) || !fs.existsSync(exported)) {
        throw new Error(`PreForm could not create the base-mesh preview for ${sku}.`);
      }
      fs.renameSync(exported, target);
      return target;
    } finally { await opened.cleanup(); }
  })();
  formPreviewRequests.set(key, pending);
  try { return await pending; }
  finally { formPreviewRequests.delete(key); }
}

async function importFormModel(sceneId, job, templates, measuring = false) {
  const stat = fs.statSync(job.localPath);
  const key = JSON.stringify([job.localPath, stat.size, stat.mtimeMs]);
  let modelId;
  if (templates.has(key)) {
    const sourceId = templates.get(key);
    const copies = await preformRequest('/v1/scene/model/duplicate/', { scene_id: sceneId, model_ids: [sourceId], count: 1 });
    const ids = copies?.results?.find((entry) => entry.source_model_id === sourceId)?.new_model_ids;
    if (ids?.length !== 1 || !ids[0]) throw new Error(`PreForm could not duplicate the native FORM part for ${getPreformJobLabel(job)}.`);
    modelId = ids[0];
  } else {
    const opened = await openFormModel(job.localPath, job.sku || job.title);
    try {
      if (opened.cage) {
        // Discovery happens once per source during measurement. Never count
        // a single child as the dimensions or mass of the entire cage.
        if (measuring) return { nativeFormCage: true };
        if (!job.nativeFormCage) throw projectError('Repack the supplied FORM cage in a fresh build.', 422);
        return await transferNativeCage({ request: preformRequest, opened, sceneId, job, lockMode: PREFORM_ROTATION_LOCK });
      }
      if (job.nativeFormCage) throw projectError('The original FORM cage is missing. No build was saved.', 422);
      modelId = opened.model.id;
      // Move the native model, including textures and other PreForm edits.
      // STL exports deliberately omit these and must never be used for printing.
      await preformRequest('/v1/scene/model/send-to-scene/', {
        scene_id: opened.sceneId, target_scene_id: sceneId, model_ids: [modelId],
      });
      // The native file is authoritative for tilt, including when an older
      // project still contains an orientation-library record for this part.
    } finally { await opened.cleanup(); }
    templates.set(key, modelId);
  }
  await preformRequest('/v1/scene/model/update/', {
    scene_id: sceneId, model_ids: [modelId], name: job.instanceName || job.sku || job.title, lock: PREFORM_ROTATION_LOCK,
  });
  return { ...job, modelId, orientation: null, orientationSource: 'form', lockMode: PREFORM_ROTATION_LOCK, nativeForm: true };
}

async function importFreshPreformMeshModel(sceneId, job) {
  const stat = fs.statSync(job.localPath);
  const orientationKey = crypto.createHash('sha256')
    .update(JSON.stringify([job.localPath, stat.size, stat.mtimeMs, normalizePreformOrientation(job.orientation)]))
    .digest('hex');
  let orientedFile = preorientedModelFiles.get(orientationKey);
  if (orientedFile && !fs.existsSync(orientedFile)) {
    preorientedModelFiles.delete(orientationKey);
    orientedFile = null;
  }
  const payload = {
    scene_id: sceneId,
    file: orientedFile || job.localPath,
    repair_behavior: 'REPAIR',
    name: job.instanceName || job.sku || job.title,
    split_multi_model_file: false,
  };

  preformLog('Importing model.', {
    sceneId,
    job: getPreformJobLabel(job),
    file: job.localPath,
  });
  const importFile = async () => {
    const model = await preformRequest('/v1/scene/model/import/?async=false', payload);
    const id = model?.new_models?.[0]?.model_id;
    if (model?.new_models?.length !== 1 || !id) throw new Error(`PreForm must return exactly one model ID for ${getPreformJobLabel(job)}.`);
    return id;
  };
  let modelId = await importFile();
  if (!orientedFile) {
    try {
      await preformRequest('/v1/scene/model/orient/', {
        scene_id: sceneId,
        model_ids: [modelId],
        orientation: toPreformOrientation(job.orientation),
      });
    } catch (err) {
      const message = err.data?.error?.message || err.message || '';
      if (err.data?.error?.code !== 'TRANSFORM_NOT_ALLOWED'
        || !/keeps models inside|rotated out of the build volume/i.test(message)) throw err;
      preformLog('Applying the saved pose to the mesh before import because this scene restricts rotations at the build boundary.', {
        sceneId, job: getPreformJobLabel(job),
      });
      orientedFile = await createPreorientedModelFile({ sceneId, modelId, job, orientationKey });
      // Replace only the temporary source model. Existing packed parts stay untouched.
      await deletePreformModel(sceneId, modelId);
      payload.file = orientedFile;
      modelId = await importFile();
      preorientedModelFiles.set(orientationKey, orientedFile);
      while (preorientedModelFiles.size > 128) preorientedModelFiles.delete(preorientedModelFiles.keys().next().value);
    }
  }
  await preformRequest('/v1/scene/model/update/', {
    scene_id: sceneId,
    model_ids: [modelId],
    lock: PREFORM_ROTATION_LOCK,
  });
  preformLog('Imported model.', {
    sceneId,
    job: getPreformJobLabel(job),
    modelId,
  });

  return {
    ...job,
    lockMode: PREFORM_ROTATION_LOCK,
    modelId,
  };
}

const preformMeshImporter = createPreformModelImporter({
  importFresh: importFreshPreformMeshModel, request: (...args) => preformRequest(...args), lockMode: PREFORM_ROTATION_LOCK,
  getTemplateKey(job) {
    const stat = fs.statSync(job.localPath);
    return JSON.stringify([job.localPath, stat.size, stat.mtimeMs, normalizePreformOrientation(job.orientation)]);
  },
});

async function importPreformModel(sceneId, job, templates = new Map()) {
  if (getFileExtension(job.localPath) === 'form') return importFormModel(sceneId, job, templates);
  return preformMeshImporter.importModel(sceneId, job, templates);
}

async function createPreorientedModelFile({ sceneId, modelId, job, orientationKey }) {
  if (!normalizePreformOrientation(job.orientation)) throw new Error(`A saved orientation is required for ${getPreformJobLabel(job)}.`);
  const folder = path.join(path.dirname(job.localPath), '.preform-oriented');
  fs.mkdirSync(folder, { recursive: true });
  let source = job.localPath;
  if (path.extname(job.localPath).toLowerCase() !== '.stl') {
    // Convert the unrotated 3MF assembly to its canonical mesh, including the
    // file's internal component transforms, before applying the viewer's pose.
    const result = await preformRequest('/v1/scene/model/export/', {
      scene_id: sceneId, model_ids: [modelId], folder_path: folder,
      export_mode: 'CANONICAL_MODEL', single_file: true, filename_postfix: '_orientation_source',
    });
    source = result?.exported_files?.[0];
    if (result?.exported_files?.length !== 1 || !source
      || !path.resolve(source).startsWith(`${path.resolve(folder)}${path.sep}`) || !fs.existsSync(source)) {
      throw new Error(`PreForm could not prepare the saved orientation for ${getPreformJobLabel(job)}.`);
    }
  }
  const target = path.join(folder, `${orientationKey}.stl`);
  fs.writeFileSync(target, transformStlBufferOrientation(fs.readFileSync(source), job.orientation));
  if (source !== job.localPath) fs.rmSync(source);
  return target;
}

function buildPreformAutoPackPayload(packingConfig) {
  return {
    model_spacing_mm: packingConfig.modelSpacingMm,
    distance_from_wall_mm: packingConfig.wallSpacingMm,
    packing_mode: 'PACK_HEIGHT',
    seed: 42,
    on_pack_failure: 'PARK_OUTSIDE_BUILD_VOLUME',
  };
}

async function autoPackPreformScene(sceneId, packingConfig, modelIds = null) {
  reportPreformProgress({ stage: 'packing' });
  const payload = { scene_id: sceneId, ...buildPreformAutoPackPayload(packingConfig) };
  if (modelIds) payload.model_ids = modelIds;
  preformLog('Auto-packing scene with overflow reporting.', payload);
  try {
    return await preformRequest('/v1/scene/model/auto-pack/?async=false', payload);
  } catch (err) {
    err.code = 'PREFORM_AUTO_PACK_FAILED';
    throw err;
  }
}

async function getPreformScene(sceneId) {
  return preformRequest('/v1/scene/get/', { scene_id: sceneId });
}

async function savePreformProject({ buildId, buildDir, sceneIds, createdAt }) {
  if (!sceneIds.length) throw new Error('Cannot export a PreForm project without any packed scenes.');
  const outputRoot = String(process.env.PREFORM_OUTPUT_DIR || '').trim();
  // A shared output directory must still keep every saved revision immutable.
  // A failed later commit must never replace the earlier review download.
  const formDir = outputRoot
    ? path.join(path.resolve(outputRoot), sanitizeFilePart(buildId), path.basename(path.resolve(buildDir)))
    : path.resolve(buildDir);
  fs.mkdirSync(formDir, { recursive: true });
  reportPreformProgress({ stage: 'saving', completed: 0, total: sceneIds.length, unit: 'builds' });
  const formFilePath = path.join(formDir, `${buildId}.form`);
  preformLog('Saving all packed scenes in one PreForm project.', { buildId, sceneIds, formFilePath });
  await preformRequest('/v1/scene/save/?async=false', {
    scene_ids: sceneIds,
    project_name: preformBuildName({ id: buildId, createdAt, total: sceneIds.length }),
    file: formFilePath,
  });
  reportPreformProgress({ stage: 'saving', completed: sceneIds.length, total: sceneIds.length, unit: 'builds' });
  return formFilePath;
}

function partitionPreformPackResult(result, jobs) {
  if (!Array.isArray(result?.packed_model_ids) || !Array.isArray(result?.unpacked_model_ids)) {
    throw new Error('PreForm did not return packed and unpacked model IDs. Update PreForm Server to the v1 API with overflow packing support.');
  }

  const requested = new Set(jobs.map((job) => job.modelId));
  const reported = [...result.packed_model_ids, ...result.unpacked_model_ids];
  if (requested.size !== jobs.length || [...requested].some((id) => typeof id !== 'string' || !id)
    || reported.length !== jobs.length || new Set(reported).size !== reported.length
    || reported.some((id) => !requested.has(id))) {
    throw new Error('PreForm packing results do not account for every requested model exactly once. Build preparation stopped; no queue cards were moved.');
  }
  const packed = new Set(result.packed_model_ids);
  const buildJobs = jobs.filter((job) => packed.has(job.modelId));
  const overflowJobs = jobs.filter((job) => !packed.has(job.modelId));
  return { buildJobs, overflowJobs };
}

const preformNativeValidation = createPreformNativeValidation({ request: (...args) => preformRequest(...args) });
const preformCaging = createPreformCaging({
  request: (...args) => preformRequest(...args), getScene: getPreformScene,
  importModel: importPreformModel, deleteModel: deletePreformModel,
  partitionPackResult: partitionPreformPackResult,
  partLabel: getPreformJobLabel, lockMode: PREFORM_ROTATION_LOCK,
  validateScene: args => preformNativeValidation.validateCages(args),
  validateCage: args => preformNativeValidation.validateCage(args),
});
const packingCheckpoints = new Map();
const failedLayoutCaptures = new WeakSet();

async function refreshPreformPackingScene({ sceneId, buildDir, createdSceneIds }) {
  const folder = path.join(buildDir, '.packing-checkpoints');
  fs.mkdirSync(folder, { recursive: true });
  const file = path.join(folder, `${crypto.randomUUID()}.form`);
  const checkpoints = [...(packingCheckpoints.get(sceneId) || []), file];
  packingCheckpoints.set(sceneId, checkpoints);
  await preformRequest('/v1/scene/save/?async=false', { scene_ids: [sceneId], project_name: 'Packing checkpoint', file });
  const opened = await preformRequest('/v1/scene/open/?async=false', { file });
  for (const entry of opened?.scenes || []) createdSceneIds.add(entry.scene_id);
  if (opened?.scenes?.length !== 1 || !opened.scenes[0].scene_id) {
    throw projectError('PreForm could not reopen the complete cage geometry for packing. No build was saved.', 502);
  }
  const nextId = opened.scenes[0].scene_id;
  packingCheckpoints.set(nextId, checkpoints);
  await preformRequest('/v1/scene/delete/', { scene_id: sceneId }, 'DELETE');
  createdSceneIds.delete(sceneId);
  packingCheckpoints.delete(sceneId);
  return getPreformScene(nextId);
}

async function deletePreformPackingScene(sceneId) {
  try { await preformRequest('/v1/scene/delete/', { scene_id: sceneId }, 'DELETE'); }
  finally {
    for (const file of packingCheckpoints.get(sceneId) || []) fs.rmSync(file, { force: true });
    packingCheckpoints.delete(sceneId);
  }
}

async function preserveFailedPreformLayout({ error, buildId, buildDir, sceneIds }) {
  if (error?.code !== 'PREFORM_PACKING_INVALID' || !sceneIds.size || failedLayoutCaptures.has(error)) return;
  // Nested repacks also own the original, unchanged scene. Only the closest
  // failing operation may capture this error; an outer catch must not replace
  // its rejected layout with the older project or make a second export attempt.
  failedLayoutCaptures.add(error);
  try {
    // Keep rejected geometry separate from saved projects and queue changes.
    // A unique review-only file survives cleanup and cannot replace any valid
    // revision, including when normal exports use a shared output directory.
    const directory = path.join(buildDir, 'failed-review', crypto.randomUUID());
    fs.mkdirSync(directory, { recursive: true });
    const filename = `WARNING-REVIEW-ONLY-${sanitizeFilePart(buildId)}.form`;
    const formFilePath = path.join(directory, filename);
    reportPreformProgress({ stage: 'saving' });
    await preformRequest('/v1/scene/save/?async=false', {
      scene_ids: [...sceneIds], project_name: `FAILED REVIEW ONLY ${buildId}`, file: formFilePath,
    });
    if (!fs.existsSync(formFilePath) || !fs.statSync(formFilePath).isFile() || !fs.statSync(formFilePath).size) {
      throw new Error('PreForm did not save the failed layout.');
    }
    error.buildDiagnostics = { formFilePath, filename };
  } catch (_) {
    // Diagnostic export must never turn a failed check into a success or hide
    // the original packing error if PreForm cannot save its rejected scene.
    console.warn('Could not preserve the rejected PreForm layout for review.');
  }
}

async function packPreformJobs({ sceneId, jobs, packingConfig, buildDir, createdSceneIds, allowFixedCages = false }) {
  const hasCages = jobs.some(job => job.requiresCage)
    || (!allowFixedCages && jobs.length && (await getPreformScene(sceneId)).groups?.some(group => group.type === 'CAGE'));
  if (hasCages) return preformCaging.pack({ sceneId, jobs, packingConfig,
    refreshScene: id => refreshPreformPackingScene({ sceneId: id, buildDir, createdSceneIds }) });
  const imported = [];
  const formTemplates = new Map();
  reportPreformProgress({ stage: 'importing', completed: 0, total: jobs.length, unit: 'models' });
  for (const job of jobs) {
    imported.push(await importPreformModel(sceneId, cleanCageJob(job), formTemplates));
    reportPreformProgress({ stage: 'importing', completed: imported.length, total: jobs.length, unit: 'models' });
  }
  if (!imported.length) return { buildJobs: [], overflowJobs: [] };
  // Give the packer every requested model together. There are no SKU/family
  // batches or whole-batch deferrals; existing saved parts remain fixed only
  // during an explicit top-up, because they are outside this selection.
  const result = await autoPackPreformScene(sceneId, packingConfig, imported.map((job) => job.modelId));
  const partition = partitionPreformPackResult(result, imported);
  const overflowJobs = [];
  for (const { modelId, ...job } of partition.overflowJobs) {
    await deletePreformModel(sceneId, modelId);
    overflowJobs.push(job);
  }
  preformLog('Packed all requested models together with Z rotation free.', {
    sceneId, requested: jobs.length, fitted: partition.buildJobs.length, overflow: overflowJobs.length,
  });
  return { buildJobs: partition.buildJobs, overflowJobs };
}

async function exportPreformPreview(sceneId, buildId, buildDir, jobs) {
  const directory = path.join(buildDir, 'previews');
  const previews = {};
  const previewWarnings = [];
  for (const purpose of ['queued', 'overstock']) {
    const selected = jobs.filter((job) => (job.purpose || 'queued') === purpose);
    if (!selected.length) continue;
    if (selected.some(job => job.cageModelId)) previewWarnings.push({
      purpose, code: 'CAGE_FRAME_PREVIEW_UNAVAILABLE',
      skus: [...new Set(selected.filter(job => job.cageModelId).map(job => job.sku || job.title))],
      message: 'Cage frames are retained in the FORM download. The browser preview shows their contained parts.',
    });
    try {
      fs.mkdirSync(directory, { recursive: true });
      const result = await preformRequest('/v1/scene/model/export/', {
        scene_id: sceneId, folder_path: directory,
        model_ids: selected.map((job) => job.modelId),
        export_mode: 'NORMAL', single_file: true, filename_postfix: `_${purpose}`,
      });
      const source = result?.exported_files?.[0];
      if (result?.exported_files?.length !== 1 || !source
        || !path.resolve(source).startsWith(`${path.resolve(directory)}${path.sep}`) || !fs.existsSync(source)) {
        throw new Error('PreForm could not export the packed geometry for the 3D build view.');
      }
      const target = path.join(directory, `${sanitizeFilePart(buildId)}-${purpose}.stl`);
      if (path.resolve(source) !== path.resolve(target)) fs.renameSync(source, target);
      previews[purpose] = target;
    } catch (err) {
      // STL export is an optional browser preview. Native CAD-based FORM
      // models can still be packed and saved intact even when not exportable.
      const code = err.data?.error?.code || 'PREFORM_PREVIEW_UNAVAILABLE';
      previewWarnings.push({
        purpose, code, skus: [...new Set(selected.map((job) => job.sku || job.title))],
        message: code === 'MODEL_NOT_EXPORTABLE'
          ? 'Browser 3D preview unavailable for CAD-based parts. Download the FORM file to review the complete build in PreForm.'
          : 'The browser 3D preview could not be generated. Download the FORM file to review the complete build in PreForm.',
        details: err.message,
      });
      console.warn('Optional PreForm build preview unavailable:', { buildId, purpose, code, error: err.message });
    }
  }
  return { previews, previewWarnings };
}

async function fillIsolatedPreformCopies({ sceneId, job, packingConfig, fillToHeightMm, progressStage = 'filling' }) {
  const before = await getPreformScene(sceneId);
  const template = before.models?.[0];
  // Verified on 3.66.0.679: model_ids does not prevent this endpoint from
  // duplicating other models, including fully locked ones. Never run it with
  // queued work or cage members present, despite the documented selector.
  if (before.models?.length !== 1 || template.id !== job.modelId || template.group_id
    || before.groups?.length) {
    throw projectError('Native fill needs an isolated overstock model. No changes were saved.', 502);
  }
  reportPreformProgress({ stage: progressStage });
  const result = await preformRequest('/v1/scene/model/fill-build-chamber/?async=false', {
    scene_id: sceneId, model_ids: [job.modelId], fill_to_height_mm: fillToHeightMm,
    packing_options: {
      model_spacing_mm: packingConfig.modelSpacingMm,
      distance_from_wall_mm: packingConfig.wallSpacingMm,
      seed: 42,
    },
  });
  const ids = result?.new_model_ids;
  if (!Array.isArray(ids) || new Set(ids).size !== ids.length
    || ids.some(id => typeof id !== 'string' || !id || id === job.modelId)) {
    throw projectError('PreForm did not account for the filled copies. No changes were saved.', 502);
  }
  const modelIds = [job.modelId, ...ids];
  const expected = new Set(modelIds);
  const filled = await getPreformScene(sceneId);
  if (filled.models.length !== expected.size || new Set(filled.models.map(model => model.id)).size !== expected.size
    || filled.groups?.length || filled.models.some(model => !expected.has(model.id) || !model.in_bounds || model.group_id
      || ['raw_mesh_hash', 'original_file', 'scale', 'lock'].some(key => JSON.stringify(model[key]) !== JSON.stringify(template[key])))) {
    throw projectError('PreForm did not return exactly the chosen overstock copies inside the chamber. No changes were saved.', 502);
  }
  return { modelIds, scene: filled };
}

async function estimatePreformCageFillCapacity({ scene, job, packingConfig }) {
  reportPreformProgress({ stage: 'estimating_fill' });
  const settings = scene.scene_settings;
  const scratch = await createPreformScene({
    machine_type: settings.machine_type, material_code: settings.material_code,
    print_setting: settings.print_setting, layer_thickness_mm: Number(settings.layer_thickness_mm),
  });
  try {
    // Ask native fill for capacity once, rather than guessing 128, 256, 512,
    // 1,000 copies and rebuilding all saved cages at every step. These are
    // loose measurement copies only; every accepted part is caged separately
    // in the final mixed layout, with its saved orientation retained.
    const seed = await importPreformModel(scratch.sceneId, cleanCageJob(job));
    const cagePacking = job.requiresCage ? { ...packingConfig, modelSpacingMm: CAGE_POLICY.modelSpacingMm,
      wallSpacingMm: packingConfig.wallSpacingMm + CAGE_POLICY.barThicknessMm + CAGE_POLICY.distanceToCageMm } : packingConfig;
    const packed = partitionPreformPackResult(await autoPackPreformScene(scratch.sceneId, cagePacking, [seed.modelId]), [seed]);
    if (!packed.buildJobs.length) return { count: 0, capped: false };
    const filled = await fillIsolatedPreformCopies({ sceneId: scratch.sceneId, job: seed,
      packingConfig: cagePacking, fillToHeightMm: scene.build_volume.dimensions_mm.z, progressStage: 'estimating_fill' });
    const nativeCount = filled.modelIds.length;
    const nativeVolume = getSceneMaterialVolumeMl(filled.scene);
    const occupiedVolume = getSceneMaterialVolumeMl(scene);
    // A capacity estimate, never a guarantee: account for already saved solid
    // volume before offering the native packer another batch. Its exact result
    // decides the accepted quantity; required saved jobs must all survive.
    const available = nativeVolume > 0 && occupiedVolume > 0
      ? Math.max(1, Math.ceil(nativeCount * Math.max(0, 1 - occupiedVolume / nativeVolume))) : nativeCount;
    return { count: Math.min(1000, available), capped: available >= 1000 };
  } finally {
    try { await preformRequest('/v1/scene/delete/', { scene_id: scratch.sceneId }, 'DELETE'); }
    catch (err) { console.warn('Could not clean up overstock capacity scene:', err.message); }
  }
}

async function fillPreformRemainingSpace({ sceneId, job, packingConfig }) {
  const before = await getPreformScene(sceneId);
  const template = before.models.find((model) => model.id === job.modelId);
  if (!template) throw projectError('The selected fill part is missing. No changes were saved.', 502);
  const existing = new Map(before.models.filter((model) => model.id !== job.modelId).map((model) => [model.id, model]));
  const settings = before.scene_settings;
  const scratch = await createPreformScene({
    machine_type: settings.machine_type, material_code: settings.material_code,
    print_setting: settings.print_setting, layer_thickness_mm: Number(settings.layer_thickness_mm),
  });
  try {
    // Isolate the filler so queued parts can never become overstock copies.
    await preformRequest('/v1/scene/model/send-to-scene/', {
      scene_id: sceneId, target_scene_id: scratch.sceneId, model_ids: [job.modelId],
    });
    const { modelIds } = await fillIsolatedPreformCopies({ sceneId: scratch.sceneId, job,
      packingConfig, fillToHeightMm: before.build_volume.dimensions_mm.z });
    if (modelIds.some(id => existing.has(id))) throw projectError('PreForm reused an existing model ID. No changes were saved.', 502);
    await preformRequest('/v1/scene/model/send-to-scene/', {
      scene_id: scratch.sceneId, target_scene_id: sceneId, model_ids: modelIds,
    });
    // Generate capacity with native fill, then fit only those copies around
    // the existing fixed contents. Discard copies that do not fit here.
    const candidates = modelIds.map((modelId) => ({ ...job, modelId }));
    const packed = partitionPreformPackResult(await autoPackPreformScene(sceneId, packingConfig, modelIds), candidates);
    for (const overflow of packed.overflowJobs) await deletePreformModel(sceneId, overflow.modelId);
    if (!packed.buildJobs.length) throw projectError('No overstock copies fit in the remaining space. No changes were saved.');
    const after = await getPreformScene(sceneId);
    for (const model of after.models) {
      const original = existing.get(model.id);
      if (original && ['position', 'orientation', 'scale', 'lock', 'name'].some((key) => JSON.stringify(original[key]) !== JSON.stringify(model[key]))) {
        throw projectError('PreForm moved an existing part while filling the build. No changes were saved.', 502);
      }
    }
    const filledJobs = namePreformJobs(packed.buildJobs.map((filled, index) => ({
      ...filled, quantity: 1, sourcePartQuantity: packed.buildJobs.length,
      instanceIndex: index + 1, instanceTotal: packed.buildJobs.length,
      instanceName: `Overstock ${job.sku} fill ${index + 1}/${packed.buildJobs.length}`,
    })), new Set(before.models.map((model) => model.name)));
    // Native copies share their source's name. Unique names let later edits
    // match every saved job to its model without losing any copies.
    for (const filled of filledJobs) {
      await preformRequest('/v1/scene/model/update/', {
        scene_id: sceneId, model_ids: [filled.modelId], name: filled.instanceName, lock: PREFORM_ROTATION_LOCK,
      });
    }
    return filledJobs;
  } finally {
    try { await preformRequest('/v1/scene/delete/', { scene_id: scratch.sceneId }, 'DELETE'); }
    catch (err) { console.warn('Could not clean up overstock fill scene:', err.message); }
  }
}

function validatePreformPackingIntegrity(scene, jobs) {
  const invalid = (message, details = {}) => {
    const error = projectError(`${message} The layout was not saved as a valid packed build.`, 502);
    error.code = 'PREFORM_PACKING_INVALID';
    error.packingValidation = { valid: false, version: 1, ...details };
    throw error;
  };
  const expected = new Map(jobs.map(job => [job.modelId, job]));
  const models = scene?.models;
  if (!Array.isArray(models) || expected.size !== jobs.length || models.length !== expected.size
    || new Set(models.map(model => model.id)).size !== expected.size
    || models.some(model => !expected.has(model.id) || model.in_bounds !== true)) {
    invalid('PreForm did not return exactly the fitted models inside the build volume.', { modelCount: jobs.length });
  }
  const numericTree = value => {
    if (typeof value === 'number') return Number.isFinite(value) ? Math.round(value * 1e6) / 1e6 : null;
    if (Array.isArray(value)) {
      const result = value.map(numericTree);
      return result.length && result.every(item => item !== null) ? result : null;
    }
    if (value && typeof value === 'object') {
      const keys = Object.keys(value).sort();
      const result = Object.fromEntries(keys.map(key => [key, numericTree(value[key])]));
      return keys.length && Object.values(result).every(item => item !== null) ? result : null;
    }
    return null;
  };
  const occupied = new Map();
  for (const model of models) {
    const job = expected.get(model.id);
    const position = numericTree(model.position);
    const orientation = numericTree(model.orientation);
    const scale = numericTree(model.scale ?? 1);
    if (!position || !['x', 'y', 'z'].every(axis => Number.isFinite(position[axis])) || !orientation || scale === null) {
      invalid(`The packed position and orientation for ${getPreformJobLabel(job)} could not be checked.`,
        { modelCount: models.length, skus: [job.sku || job.title] });
    }
    // Coincident bounding boxes alone are not a collision test for concave
    // parts. Identical geometry at the same complete transform, however,
    // represents copies sitting directly on one another even if in_bounds is
    // true and the packer returned every ID in its successful result list.
    const geometry = model.raw_mesh_hash || job.driveFileId || job.localPath || `${job.sourceType}:${job.sku || job.customFileUrl}`;
    const key = JSON.stringify([geometry, position, orientation, scale]);
    if (occupied.has(key)) {
      const other = occupied.get(key);
      const skus = [...new Set([other.sku || other.title, job.sku || job.title].filter(Boolean))];
      invalid(`PreForm returned overlapping copies of ${skus.join(', ') || 'the same model'}.`,
        { modelCount: models.length, skus, coincidentModelCount: 2 });
    }
    occupied.set(key, job);
  }
  return { valid: true, version: 1, modelCount: models.length, checkedAt: new Date().toISOString(),
    checks: ['complete-model-list', 'inside-build-volume', 'no-coincident-identical-models'] };
}

async function validatePreformScenePacking({ sceneId, scene, jobs, packingConfig = getPreformPackingConfig() }) {
  jobs = physicalJobs(scene, jobs);
  const validation = validatePreformPackingIntegrity(scene, jobs);
  if (!(scene.groups || []).some(group => group.type === 'CAGE')) return validation;
  reportPreformProgress({ stage: 'validating' });
  const native = await preformNativeValidation.validateCages({ sceneId, scene, jobs, packingConfig });
  return { ...validation, version: 2, cageCount: native.cageCount,
    cageFrameValidation: native.cageFrameValidation,
    checks: [...validation.checks, CAGE_FRAME_CLEARANCE_CHECK] };
}

function remapPreformJobs(scene, sourceJobs) {
  const idsByName = new Map((scene.models || []).map(model => [model.name, model.id]));
  const roots = new Map((scene.groups || []).filter(group => group.type === 'CAGE').map(group => [group.name, group.id]));
  const cageByModel = new Map((scene.groups || []).filter(group => group.type === 'CAGE')
    .flatMap(group => group.model_ids.map(id => [id, group.id])));
  const jobs = sourceJobs.map(({ modelId, cageModelId, ...job }) => {
    if (job.nativeCage) {
      const root = roots.get(job.cageName);
      return { ...job, modelId: root, cageModelId: root };
    }
    const id = idsByName.get(job.instanceName);
    return { ...job, modelId: id, ...(cageByModel.has(id) ? { cageModelId: cageByModel.get(id) } : {}) };
  });
  if (jobs.some(job => !job.modelId)) {
    const error = projectError('The reopened parts could not be matched to their saved names. No changes were saved.', 502);
    error.code = 'PREFORM_PACKING_INVALID';
    throw error;
  }
  return jobs;
}

async function validateSavedPreformScene({ sceneId, build, packingConfig = getPreformPackingConfig() }) {
  const scene = await getPreformScene(sceneId);
  const jobs = remapPreformJobs(scene, build.jobs || []);
  build.packingValidation = await validatePreformScenePacking({ sceneId, scene, jobs, packingConfig });
}

function restorePreformJobs(scene, jobs) {
  const restored = remapPreformJobs(scene, jobs);
  const expected = physicalJobs(scene, restored);
  if (scene.models.length !== expected.length || new Set(expected.map(job => job.modelId)).size !== expected.length
    || new Set(scene.models.map(model => model.name)).size !== expected.length) {
    throw projectError('The saved parts could not be matched to the build contents. No changes were saved.', 502);
  }
  return restored;
}

async function capturePreformBuildScene({ buildId, buildDir, sceneId, buildJobs, overflowJobs = [], packingConfig = getPreformPackingConfig() }) {
  reportPreformProgress({ stage: 'saving' });
  const scene = await getPreformScene(sceneId);
  const packingValidation = await validatePreformScenePacking({ sceneId, scene, jobs: buildJobs, packingConfig });
  const cages = preformCaging.describeCages(scene, buildJobs);
  const dimensions = scene?.build_volume?.dimensions_mm || { x: 165, y: 165, z: 300 };
  const heights = (scene?.models || []).map((model) => Number(model?.bounding_box?.max_corner?.z)).filter(Number.isFinite);
  const partHeightMm = heights.length ? Math.max(0, ...heights) : 0;
  const layerHeightMm = getSceneLayerCount(scene) * (Number(scene?.scene_settings?.layer_thickness_mm) || 0);
  // Cage bars are virtual group geometry and do not appear in model bounds.
  const buildHeightMm = cages.length ? Math.max(partHeightMm, layerHeightMm) : (heights.length ? partHeightMm : layerHeightMm);
  const metrics = { buildHeightMm, buildDimensions: dimensions, heightRatio: dimensions.z > 0 ? buildHeightMm / dimensions.z : 0 };
  const { previews, previewWarnings } = await exportPreformPreview(sceneId, buildId, buildDir, physicalJobs(scene, buildJobs));
  const materialVolumeMl = getSceneMaterialVolumeMl(scene);
  const modelInstanceCount = cages.length ? buildJobs.length : (getSceneModelCount(scene) || buildJobs.length);
  const layerCount = getSceneLayerCount(scene);
  const volumePackingDensity = Number(scene?.material_usage?.volume_packing_density);
  const massPackingDensity = Number(scene?.material_usage?.mass_packing_density);
  const buildDensity = Number.isFinite(volumePackingDensity) ? volumePackingDensity
    : (packingConfig.buildVolumeMl > 0 ? materialVolumeMl / packingConfig.buildVolumeMl : 0);

  preformLog('Finalized build scene.', {
    buildId,
    sceneId,
    models: buildJobs.length,
    overflowModels: overflowJobs.length,
    materialVolumeMl: formatPreformNumber(materialVolumeMl),
    buildDensity: formatPreformDensity(buildDensity),
    layerCount,
  });

  return {
    buildId,
    sceneId,
    importedCount: buildJobs.length,
    modelInstanceCount,
    layerCount,
    materialVolumeMl,
    sinteredMassKg: Number.isFinite(scene?.material_usage?.total_sintered_powder_kg)
      ? scene.material_usage.total_sintered_powder_kg : null,
    totalPowderKg: Number.isFinite(scene?.material_usage?.total_powder_kg)
      ? scene.material_usage.total_powder_kg : null,
    buildDensity,
    volumePackingDensity: Number.isFinite(volumePackingDensity) ? volumePackingDensity : null,
    massPackingDensity: Number.isFinite(massPackingDensity) ? massPackingDensity : null,
    buildVolumeMl: packingConfig.buildVolumeMl,
    overflowJobs,
    jobs: buildJobs.map(({ modelId, cageModelId, ...job }) => job),
    cages,
    cageCount: cages.length,
    ...metrics,
    previews,
    previewWarnings,
    packingValidation,
    parts: summarizeBuildJobs(buildJobs),
  };
}

function isPreformPackFailure(err) {
  return String(err?.code || '') === 'PREFORM_AUTO_PACK_FAILED';
}

async function createPreformBuildFromJobGroup({
  buildId,
  buildDir,
  scenePayload,
  jobs,
  packingConfig,
  createdSceneIds,
  capture = true,
}) {
  const activeScene = await createPreformScene(scenePayload);
  createdSceneIds.add(activeScene.sceneId);

  preformLog('Started PreForm build attempt.', {
    buildId,
    sceneId: activeScene.sceneId,
    modelInstances: jobs.length,
    modelSpacingMm: packingConfig.modelSpacingMm,
    wallSpacingMm: packingConfig.wallSpacingMm,
  });

  const { buildJobs, overflowJobs, sceneId: refreshedId } = await packPreformJobs({
    sceneId: activeScene.sceneId, jobs, packingConfig, buildDir, createdSceneIds,
  });
  if (refreshedId) activeScene.sceneId = refreshedId;
  if (!buildJobs.length) {
    const error = new Error(`None of these parts fit in an empty build with ${packingConfig.modelSpacingMm} mm between parts, ${packingConfig.wallSpacingMm} mm from the walls and their saved orientations: ${jobs.map(getPreformJobLabel).join(', ')}.`);
    error.code = 'PREFORM_UNPLACEABLE_MODELS';
    throw error;
  }
  // Trial cage top-ups need only the exact fitted jobs and live scene. The
  // winning layout is fully validated/captured once by its caller. Avoid STL
  // previews, scene metrics and duplicate validation for discarded trials.
  if (!capture) return { sceneId: activeScene.sceneId, jobs: buildJobs, overflowJobs };
  return capturePreformBuildScene({
    buildId, buildDir, sceneId: activeScene.sceneId, buildJobs, overflowJobs, packingConfig,
  });
}

async function measurePreformPlanningJobs({ jobs, scenePayload, packingConfig, buildDir, createdSceneIds }) {
  let nativeVersion = null;
  try {
    const info = await preformRequest('/v1/', undefined, 'GET');
    if (typeof info?.version === 'string' && typeof info?.api_version === 'string') {
      nativeVersion = `${info.version}/${info.api_version}`;
    }
  } catch (_) { /* Unsupported version metadata disables persistent reuse. */ }
  const cache = createPreformPartMetricsCache({ directory: path.join(
    path.resolve(process.env.PRINT_STL_DOWNLOAD_DIR || DEFAULT_DOWNLOAD_ROOT), '.part-metrics'),
    profile: scenePayload, nativeVersion });
  const unique = new Map(jobs.map(job => [cache.key(job), job]));
  let sceneId;
  let completed = 0;
  reportPreformProgress({ stage: 'measuring', completed, total: unique.size, unit: 'files' });
  try {
    for (const job of unique.values()) {
      if (!cache.read(job)) {
        if (!sceneId) {
          const created = await createPreformScene(scenePayload);
          sceneId = created.sceneId;
          createdSceneIds.add(sceneId);
        }
        let imported;
        try {
          // Only one copy is measured. This scene performs no packing or
          // caging, and never contributes geometry to a saved build.
          imported = getFileExtension(job.localPath) === 'form'
            ? await importFormModel(sceneId, cleanCageJob(job), new Map(), true)
            : await importPreformModel(sceneId, cleanCageJob(job), new Map());
          const metrics = imported.nativeFormCage ? { version: 1, nativeFormCage: true, confidence: 'unknown' }
            : readNativePartMetrics(await getPreformScene(sceneId), imported.modelId);
          cache.write(job, metrics || { version: 1, massKg: null, dimensionsMm: null, confidence: 'unknown' });
        } finally {
          if (imported?.modelId) await deletePreformModel(sceneId, imported.modelId);
        }
      }
      reportPreformProgress({ stage: 'measuring', completed: ++completed, total: unique.size, unit: 'files' });
    }
  } finally {
    if (sceneId) {
      try {
        await deletePreformPackingScene(sceneId);
        createdSceneIds.delete(sceneId);
      } catch (err) {
        console.warn('Could not clean up the part measurement scene:', err.message);
      }
    }
  }
  return { cache, jobs: jobs.map(job => {
    const metrics = cache.read(job);
    return { ...job, ...(metrics?.nativeFormCage ? { nativeFormCage: true, requiresCage: true } : {}),
      planningEstimate: estimatePlanningCost(metrics, { requiresCage: job.requiresCage || metrics?.nativeFormCage,
        modelSpacingMm: packingConfig.modelSpacingMm }) };
  }) };
}

function uncoveredPreformPlanningContext(context, retainedBuilds) {
  const covered = new Map();
  for (const build of retainedBuilds) for (const job of build.jobs || []) {
    if (job.planning?.awaiting !== true) continue;
    const orderKey = job.planning.awaitingOrderKeys?.[0];
    if (!orderKey) continue;
    const key = JSON.stringify([normalizeSku(job.sku), orderKey]);
    covered.set(key, (covered.get(key) || 0) + 1);
  }
  return { ...context, awaiting: (context?.awaiting || []).map(row => ({ ...row,
    quantity: Math.max(0, row.quantity - (covered.get(JSON.stringify([normalizeSku(row.sku), row.orderKey])) || 0)),
  })).filter(row => row.quantity > 0) };
}

async function planPreformJobBuilds({ buildId, buildDir, scenePayload, jobs, packingConfig,
  createdSceneIds, planningContext = {}, sourceQueueItems = [], startingBuildIndex = 0, preservePriorities = false }) {
  const sources = new Map(sourceQueueItems.map(item => [Number(item.id), item]));
  jobs = jobs.map(job => {
    if (job.planning?.familyKey || job.planning?.familyKeys?.length) return job;
    const items = (job.queueItemIds || []).map(id => sources.get(Number(id))).filter(Boolean);
    return { ...job, planning: { ...job.planning,
      familyKeys: [...new Set(items.map(item => normalizeSku(item.rootSku || item.parentSku || item.sku)).filter(Boolean))],
      queuedAt: items.map(item => item.createdAt).filter(Boolean).sort()[0] || job.planning?.queuedAt } };
  });
  const measured = await measurePreformPlanningJobs({ jobs, scenePayload, packingConfig, buildDir, createdSceneIds });
  const prioritized = preservePriorities ? measured.jobs
    : assignPlanningPriorities(measured.jobs, planningContext?.awaiting || []);
  const planner = createPreformCandidatePlanner({ jobs: prioritized,
    packingConfig: { ...packingConfig, targetMassKg: measured.cache.targetMassKg() } });
  const builds = [];
  let attempts = 0;
  const discard = async build => {
    await deletePreformPackingScene(build.sceneId);
    createdSceneIds.delete(build.sceneId);
  };
  while (planner.remainingCount) {
    const buildIndex = startingBuildIndex + builds.length;
    let selection = planner.next({ buildIndex });
    if (!selection.jobs.length || attempts >= jobs.length * 2 + 1) {
      throw projectError('Build candidate planning made no progress. No queued quantities were changed.', 502);
    }
    const create = async candidates => {
      attempts++;
      return createPreformBuildFromJobGroup({ buildId: `${buildId}-${String(builds.length + 1).padStart(2, '0')}`,
        buildDir: path.join(buildDir, `candidate-${crypto.randomUUID()}`), scenePayload,
        jobs: candidates.jobs, packingConfig, createdSceneIds });
    };
    let build = await create(selection);
    // Refill only when every offered part fitted and queued work remains.
    // The larger candidate is a fresh scene; cages never get inserted into
    // the already packed first candidate. At most one expansion is attempted.
    if (!build.overflowJobs.length && selection.deferredCount && !getBuildReadiness(build).eligible) {
      const expanded = planner.next({ buildIndex, expansion: 1.5 });
      const largerNames = new Set(expanded.jobs.map(job => job.instanceName));
      if (expanded.jobs.length > selection.jobs.length && selection.jobs.every(job => largerNames.has(job.instanceName))) {
        const refill = await create(expanded);
        const fittedNames = new Set(refill.jobs.map(job => job.instanceName));
        if (build.jobs.every(job => fittedNames.has(job.instanceName)) && refill.jobs.length > build.jobs.length) {
          await discard(build);
          build = refill;
          selection = expanded;
        } else await discard(refill);
      }
    }
    planner.recordResult({ offered: selection.jobs, buildJobs: build.jobs,
      overflowJobs: build.overflowJobs, buildMetrics: build });
    measured.cache.learn(build);
    const { overflowJobs, ...saved } = build;
    builds.push({ ...saved, sceneIndex: buildIndex + 1,
      planning: { batchIndex: Math.floor(buildIndex / 4), batchSize: 4,
        candidateCount: selection.jobs.length, deferredCount: selection.deferredCount,
        awaitingCount: build.jobs.filter(job => job.planning?.awaiting).length } });
  }
  if (builds.reduce((sum, build) => sum + build.importedCount, 0) !== jobs.length) {
    throw projectError('The candidate planner did not account for every requested part. No changes were saved.', 502);
  }
  return { builds, packing: { ...planner.summary(), packAttempts: attempts } };
}

async function createPreformBuilds({ buildId, buildDir, parts, settings = {} }) {
  const unorientedParts = (Array.isArray(parts) ? parts : [])
    .filter((part) => !usesNativeFormOrientation(part) && !normalizePreformOrientation(part.orientation));
  if (unorientedParts.length) {
    const error = new Error('Every STL/3MF part must have a saved orientation before preparing a build. FORM files use their embedded orientation.');
    error.code = 'PRINT_ORIENTATION_REQUIRED';
    throw error;
  }
  if (!String(process.env.PREFORM_SERVER_URL || '').trim()) {
    return null;
  }

  const scenePayload = await buildPreformScenePayload();
  const packingConfig = getPreformPackingConfig();
  preformLog('PreForm packing configuration.', {
    buildId,
    modelSpacingMm: packingConfig.modelSpacingMm,
    wallSpacingMm: packingConfig.wallSpacingMm,
    buildVolumeMl: formatPreformNumber(packingConfig.buildVolumeMl),
  });

  const modelJobs = namePreformJobs(expandPartsToModelJobs(parts));
  preformLog('Preparing model jobs for PreForm.', {
    buildId,
    sourceParts: Array.isArray(parts) ? parts.length : 0,
    modelInstances: modelJobs.length,
  });

  const createdSceneIds = new Set();

  try {
    const planned = await planPreformJobBuilds({ buildId, buildDir, scenePayload, jobs: modelJobs,
      packingConfig, createdSceneIds, planningContext: settings.planning });
    const builds = planned.builds;
    builds.forEach((build, index) => {
      build.displayName = preformBuildName({ id: build.buildId, index: index + 1, total: builds.length });
    });
    const packAttempts = planned.packing.packAttempts;

    preformLog('PreForm build planning complete.', {
      buildId,
      finalBuildCount: builds.length,
      packAttempts,
      builds: builds.map((build, index) => ({
        build: index + 1,
        buildId: build.buildId,
        models: build.importedCount,
        density: formatPreformDensity(build.buildDensity),
        materialVolumeMl: formatPreformNumber(build.materialVolumeMl),
        layers: build.layerCount,
      })),
    });

    const importedCount = builds.reduce((sum, build) => sum + Math.max(0, Number(build.importedCount) || 0), 0);
    if (importedCount !== modelJobs.length) {
      throw new Error(`PreForm build planner imported ${importedCount} model instances, but ${modelJobs.length} were requested.`);
    }
    const formFilePath = await savePreformProject({
      buildId, buildDir, sceneIds: builds.map((build) => build.sceneId),
    });

    return {
      builds,
      sceneCount: builds.length,
      packing: {
        ...packingConfig,
        ...PREFORM_PACKING_POLICY,
        initialPlannedBuildCount: 1,
        finalBuildCount: builds.length,
        packAttempts,
        candidatePlanner: planned.packing,
      },
      scenePayload,
      importedCount,
      formFilePath,
    };
  } catch (error) {
    await preserveFailedPreformLayout({ error, buildId, buildDir, sceneIds: createdSceneIds });
    throw error;
  } finally {
    // Keep every packed scene alive until the combined project has been saved.
    // Include partially imported scenes in cleanup when any step fails.
    for (const sceneId of createdSceneIds) {
      try {
        await deletePreformPackingScene(sceneId);
      } catch (err) {
        console.warn('Failed to clean up the generated PreForm scene:', err.message);
      }
    }
  }
}

async function createPreformBuild({ buildId, buildDir, parts, settings = {} }) {
  const result = await createPreformBuilds({ buildId, buildDir, parts, settings });
  if (!result) return null;

  return {
    ...result,
    sceneId: result.builds[0]?.sceneId || '',
  };
}

function namePreformJobs(jobs, existingNames = new Set()) {
  return jobs.map((job) => {
    const base = job.instanceName || job.sku || job.title;
    let name = base;
    let suffix = 2;
    while (existingNames.has(name)) name = `${base} (${suffix++})`;
    existingNames.add(name);
    return { ...job, instanceName: name };
  });
}

async function inspectPreformBuildParts(buildParts, settings) {
  const resolvedParts = [];
  const orientationRequired = [];
  const missingFiles = [];
  const skippedCustomItems = [];
  const entries = [];
  let checkedCount = 0;
  const requiredParts = buildParts.map(part => applyPartFileRequirement(part, settings)).filter(part => shouldResolvePartFile(part, settings));
  reportPreformProgress({ stage: 'checking_files', completed: 0, total: requiredParts.length, unit: 'files' });

  for (const input of requiredParts) {
    const part = normalizeBuildPartSource(input);
    try {
      let file = null;
      if (part._preflightSaved === true && part.localPath) {
        // Existing builds use their saved geometry and pose, rather than
        // replacing it with a newer library version during a file check.
        file = { id: part.driveFileId || `CACHED:${getPartOrientationKey(part)}`,
          name: part.driveFileName || path.basename(part.localPath),
          modifiedTime: part.driveModifiedTime || '', size: part.driveFileSize || '' };
      } else if (isCustomPreformFile(part)) {
        const driveFileId = extractDriveFileId(part.customFileUrl);
        if (!driveFileId) {
          const reason = 'Custom job does not have a Google Drive file link.';
          skippedCustomItems.push({ ...part, reason });
          entries.push(preflightEntry(part, { status: 'missing', reason }));
          continue;
        }
        file = await getDriveFileById(driveFileId);
      } else {
        file = await findDriveFileForSku(part.sku, settings);
      }

      if (!file?.id) {
        const reason = 'No matching FORM/STL/3MF file found in Google Drive.';
        missingFiles.push({ ...part, reason });
        entries.push(preflightEntry(part, { status: 'missing', reason }));
        continue;
      }
      if (isCustomPreformFile(part)) {
        const uploadedFileId = extractDriveFileId(part.customFileUrl) || (part._preflightSaved === true ? part.driveFileId : '');
        if (!uploadedFileId || file.id !== uploadedFileId) throw new Error('The uploaded model file could not be verified. Choose its original Google Drive file link again.');
      }

      const storedOrientation = getMatchingPartOrientation({ part, file, settings });
      const nativeForm = getFileExtension(file.name) === 'form';
      if (!nativeForm && !storedOrientation) {
        const record = settings.partOrientations?.[getPartOrientationKey(part)];
        orientationRequired.push({
          sku: getPartOrientationKey(part),
          title: part.title,
          status: record ? 'stale' : 'missing',
          driveFile: { id: file.id, name: file.name, modifiedTime: file.modifiedTime || '' },
        });
      }
      entries.push(preflightEntry(part, { status: nativeForm || storedOrientation ? 'ready' : 'orientation_required',
        orientationStatus: getPrintPartOrientationStatus(settings.partOrientations?.[getPartOrientationKey(part)], file),
        driveFile: { id: file.id, name: file.name, modifiedTime: file.modifiedTime || '', size: String(file.size || '') } }));
      resolvedParts.push({
        ...part,
        driveFileId: file.id,
        driveFileName: file.name,
        driveModifiedTime: file.modifiedTime || '',
        driveFileSize: file.size || '',
        driveWebViewLink: file.webViewLink || '',
        file,
        orientation: storedOrientation?.orientation || null,
        orientationSource: nativeForm ? 'form' : 'library',
        lockMode: nativeForm ? PREFORM_ROTATION_LOCK : (storedOrientation?.lockMode || ''),
        orientationUpdatedAt: storedOrientation?.updatedAt || null,
      });
    } catch (err) {
      const reason = err.message || 'Failed to resolve model file.';
      missingFiles.push({ ...part, reason });
      entries.push(preflightEntry(part, { status: 'missing', reason }));
    } finally {
      reportPreformProgress({ stage: 'checking_files', completed: ++checkedCount, total: requiredParts.length, unit: 'files' });
    }
  }

  return { resolvedParts, missingFiles, skippedCustomItems, orientationRequired, entries };
}

function preflightEntry(part, values) {
  const orientationKey = getPartOrientationKey(part);
  const key = filePartKey({ ...part, orientationKey });
  const savedKey = part._preflightSaved === true ? `SAVED:${JSON.stringify([key, part.driveFileId || '', part.driveModifiedTime || '', part.driveFileName || ''])}` : key;
  return { key: savedKey, sku: part.sku || '', title: part.title || part.sku || 'Custom file',
    quantity: part.quantity, sourceType: part.sourceType || (part.customFileUrl ? 'custom' : 'catalog'),
    purpose: part.purpose || 'queued', orientationKey, ...values };
}

async function getPreformBuildPreflight({ items = [], parts = [], settings = {}, scope = {} } = {}) {
  const eligibleParts = parts.filter(part => (isCustomPreformFile(part) || !part.isRework) && shouldResolvePartFile(part, settings))
    .map(part => normalizeBuildPartSource(applyPartFileRequirement(part, settings)));
  // Saved geometry and fresh pending quantities can share a SKU while using
  // different file revisions. Never let a cached job hide that fresh lookup.
  const saved = new Map();
  for (const part of eligibleParts.filter(part => part._preflightSaved === true)) {
    const key = preflightEntry(part, {}).key;
    const previous = saved.get(key);
    saved.set(key, previous ? { ...previous, quantity: previous.quantity + Math.max(1, Number(part.quantity) || 1) } : { ...part });
  }
  const requested = [...saved.values(), ...mergeBuildParts([
    ...expandQueueItemsToBuildParts(items, settings),
    ...eligibleParts.filter(part => part._preflightSaved !== true),
  ])];
  const inspected = await inspectPreformBuildParts(requested, settings);
  return createPreformFileCheck({ scope, entries: inspected.entries });
}

function missingFileDecision(check, missingFiles) {
  const error = projectError('Some model files are unavailable. Decide whether to continue without them before packing.', 409);
  error.code = 'PREFORM_FILES_CONFIRMATION_REQUIRED';
  const failures = new Map(missingFiles.map(part => [part.key || filePartKey({ ...part, orientationKey: getPartOrientationKey(part) }), part]));
  error.preflight = normalizePreformFileCheck({ ...check, entries: check.entries.map(entry => failures.has(entry.key)
    ? { ...entry, status: 'missing', reason: failures.get(entry.key).reason } : entry) });
  return error;
}

async function resolvePreformBuildParts(buildParts, settings, buildDir) {
  const inspected = await inspectPreformBuildParts(buildParts, settings);
  const { resolvedParts, missingFiles, skippedCustomItems, orientationRequired, entries } = inspected;
  const approved = settings.filePreflight;
  const check = createPreformFileCheck({ scope: approved?.scope || {}, entries });
  // The app checks the complete operation before accepting a background task.
  // Each worker rechecks its actual downloads before creating any PreForm scene.
  const expected = new Map((approved?.entries || []).map(entry => [entry.key, entry]));
  const permitted = new Set(approved?.allowedMissingKeys || []);
  if (orientationRequired.length) {
    const error = projectError('Save the required model orientations before preparing this build. FORM files use their embedded orientation.', 409);
    error.code = 'PRINT_ORIENTATION_REQUIRED';
    error.orientationRequired = orientationRequired;
    throw error;
  }
  const changed = approved && entries.some(entry => {
    const previous = expected.get(entry.key);
    return !previous || JSON.stringify(previous.driveFile || null) !== JSON.stringify(entry.driveFile || null);
  });
  const unavailable = entries.filter(entry => entry.status === 'missing');
  if (changed || unavailable.some(entry => !permitted.has(entry.key))) {
    throw missingFileDecision({ ...check, fingerprint: changed ? check.fingerprint : approved?.fingerprint || check.fingerprint },
      unavailable.length ? unavailable : entries.filter(entry => !expected.has(entry.key)
        || JSON.stringify(expected.get(entry.key)?.driveFile || null) !== JSON.stringify(entry.driveFile || null))
        .map(entry => ({ ...entry, reason: 'The model file changed after the file check. Check all files again.' })));
  }
  // A download failure from this exact file snapshot can be explicitly skipped
  // on the next attempt. New failures are never covered by an earlier choice.
  for (const part of [...resolvedParts]) {
    const key = filePartKey({ ...part, orientationKey: getPartOrientationKey(part) });
    if (permitted.has(key)) {
      resolvedParts.splice(resolvedParts.indexOf(part), 1);
      delete part.file;
      missingFiles.push({ ...part, reason: 'Skipped after the operator confirmed this file was unavailable.' });
    }
  }

  // Validate all orientations before downloading or sending any models to PreForm.
  const downloadCount = resolvedParts.length;
  let downloadedCount = 0;
  reportPreformProgress({ stage: 'downloading', completed: 0, total: downloadCount, unit: 'files' });
  for (const part of [...resolvedParts]) {
    const file = part.file;
    delete part.file;
    try {
      part.localPath = await downloadDriveFile({ file, targetDir: buildDir, label: part.sku || part.title });
    } catch (err) {
      resolvedParts.splice(resolvedParts.indexOf(part), 1);
      missingFiles.push({ ...part, reason: err.message });
    } finally {
      reportPreformProgress({ stage: 'downloading', completed: ++downloadedCount, total: downloadCount, unit: 'files' });
    }
  }

  const downloadFailures = missingFiles.filter(part => !permitted.has(filePartKey({ ...part, orientationKey: getPartOrientationKey(part) })));
  if (downloadFailures.length) {
    const failures = new Map(downloadFailures.map(part => [filePartKey({ ...part, orientationKey: getPartOrientationKey(part) }), part]));
    const failedEntries = entries.map(entry => failures.has(entry.key) ? { ...entry, status: 'missing', reason: failures.get(entry.key).reason } : entry);
    const failedCheck = createPreformFileCheck({ scope: approved?.scope || {}, entries: failedEntries });
    throw missingFileDecision({ ...failedCheck, fingerprint: approved?.fingerprint || failedCheck.fingerprint }, failedCheck.missingFiles);
  }
  return { resolvedParts, missingFiles, skippedCustomItems };
}

function getPendingPreformProjectParts(manifest, settings = {}) {
  const issues = [...(manifest.missingFiles || []), ...(manifest.skippedCustomItems || [])]
    .map(part => applyPartFileRequirement(part, settings)).filter(part => shouldResolvePartFile(part, settings));
  if (!manifest.sourceQueueItems?.length) {
    return mergeBuildParts(issues.map((part) => ({ ...part,
      sourceType: part.sourceType || (part.customFileUrl ? 'custom' : 'catalog'),
    })));
  }
  const expected = mergeBuildParts(expandQueueItemsToBuildParts(manifest.sourceQueueItems, settings));
  const planned = new Map();
  const plannedBySource = new Map();
  for (const build of manifest.preformBuilds || []) {
    for (const job of build.jobs || []) {
      if (job.purpose === 'overstock') continue;
      const key = getBuildPartKey(job);
      planned.set(key, (planned.get(key) || 0) + 1);
      if (job.queueItemIds?.length === 1) {
        const sourceKey = JSON.stringify([key, Number(job.queueItemIds[0])]);
        plannedBySource.set(sourceKey, (plannedBySource.get(sourceKey) || 0) + 1);
      }
    }
  }
  return [
    ...expected.map((part) => {
      const key = getBuildPartKey(part), count = planned.get(key) || 0;
      let consumed = 0;
      const sources = (part.planningSources || []).map(source => {
        const fitted = Math.min(source.quantity, plannedBySource.get(JSON.stringify([key, Number(source.queueItemId)])) || 0);
        consumed += fitted;
        return { ...source, quantity: source.quantity - fitted, offset: fitted };
      });
      // Older manifests associated every shared SKU copy with all source
      // cards. Consume that ambiguous remainder once, preserving its total.
      let legacy = Math.max(0, count - consumed);
      for (const source of sources) {
        const fitted = Math.min(source.quantity, legacy);
        source.quantity -= fitted;
        source.offset += fitted;
        legacy -= fitted;
      }
      const planningSources = sources.filter(source => source.quantity > 0);
      return { ...part, quantity: part.quantity - count, planningSources,
        queueItemIds: [...new Set(planningSources.map(source => source.queueItemId))] };
    })
      .filter((part) => part.quantity > 0),
    ...issues.filter((part) => part.purpose === 'overstock'),
  ];
}

async function getPreformProjectRecoveryStatus({ manifest, settings = {} }) {
  const pending = getPendingPreformProjectParts(manifest, settings);
  const files = new Map();
  const entries = [];
  for (const part of pending) {
    const orientationKey = getPartOrientationKey(part);
    const entry = { sku: part.sku || '', title: part.title || part.sku || 'Custom file',
      quantity: part.quantity, purpose: part.purpose || 'queued', orientationKey };
    if (!orientationKey) {
      entries.push({ ...entry, status: 'missing', reason: 'A Google Drive file link is needed.' });
      continue;
    }
    try {
      if (!files.has(orientationKey)) files.set(orientationKey, getDriveModelFileForSku(orientationKey, settings));
      const file = await files.get(orientationKey);
      if (!file) {
        entries.push({ ...entry, status: 'missing', reason: 'Model file is still missing.' });
        continue;
      }
      const orientationStatus = getPrintPartOrientationStatus(settings.partOrientations?.[orientationKey], file);
      entries.push({ ...entry,
        status: orientationStatus === 'current' ? 'ready' : 'orientation_required', orientationStatus,
        driveFile: { id: file.id, name: file.name, modifiedTime: file.modifiedTime || '' },
        reason: orientationStatus === 'current' ? 'Ready to add. Regenerate builds to include it.'
          : 'File found. Save an orientation for this file, then regenerate builds.',
      });
    } catch (err) {
      entries.push({ ...entry, status: 'error', reason: err.message || 'Could not check the model file.' });
    }
  }
  const readyCount = entries.filter((entry) => entry.status === 'ready').length;
  const orientationRequiredCount = entries.filter((entry) => entry.status === 'orientation_required').length;
  return { checkedAt: new Date().toISOString(), entries, readyCount, orientationRequiredCount,
    needsRegeneration: readyCount > 0, canRegenerate: readyCount > 0 && orientationRequiredCount === 0 };
}

async function preparePreformBuildFromQueueItems(items, settings = {}) {
  reportPreformProgress({ stage: 'starting' });
  const needsPrintedItems = (Array.isArray(items) ? items : [])
    .map(item => applyQueueItemFileRequirements(item, settings))
    .filter((item) => isPreformQueueItemEligible(item) && String(item?.stageKey || '').trim() === 'needs_printed');
  const createdAt = new Date().toISOString();
  const buildId = `sls-build-${createdAt.replace(/[:.]/g, '-')}-${crypto.randomBytes(3).toString('hex')}`;
  const buildRoot = path.resolve(process.env.PRINT_STL_DOWNLOAD_DIR || DEFAULT_DOWNLOAD_ROOT);
  cleanupPreformBuildRoot(buildRoot);
  const buildDir = path.join(buildRoot, buildId);
  fs.mkdirSync(buildDir, { recursive: true });

  const buildParts = mergeBuildParts(expandQueueItemsToBuildParts(needsPrintedItems, settings));
  const { resolvedParts, missingFiles, skippedCustomItems } = await resolvePreformBuildParts(buildParts, settings, buildDir);
  const manifest = {
    buildId,
    createdAt,
    buildDir,
    sourceStage: 'needs_printed',
    queueItemCount: needsPrintedItems.length,
    requestedPartCount: buildParts.length,
    resolvedPartCount: resolvedParts.length,
    modelInstanceCount: resolvedParts.reduce((sum, part) => sum + Math.max(1, Number(part.quantity) || 1), 0),
    queueItemIds: Array.from(new Set(resolvedParts.flatMap((part) => part.queueItemIds || []))),
    parts: resolvedParts,
    missingFiles,
    skippedCustomItems,
  };

  const hasBuildIssues = missingFiles.length > 0 || skippedCustomItems.length > 0;
  let preform = null;
  if (resolvedParts.length > 0) {
    preform = await createPreformBuild({
      buildId,
      buildDir,
      parts: resolvedParts,
      settings,
    });
  }

  if (preform?.builds) {
    fs.writeFileSync(path.join(buildDir, '.open-project'), 'Saved until released\n');
    manifest.preformFormFilePath = preform.formFilePath;
    manifest.preformSceneCount = preform.sceneCount;
    manifest.preformBuilds = preform.builds;
    manifest.preformPacking = preform.packing || null;
    manifest.preformSceneSettings = preform.scenePayload;
    manifest.preformBuildCount = preform.builds.length;
    manifest.planning = settings.planning || null;
  }

  const manifestPath = path.join(buildDir, 'manifest.json');
  fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2));

  return {
    manifest,
    manifestPath,
    preform,
    hasBuildIssues,
    partialBuild: Boolean(preform && hasBuildIssues),
    mode: preform ? (hasBuildIssues ? 'partial-preform' : 'preform') : 'manifest',
  };
}

async function updateSavedPreformProject({ project, sceneKey, operation, parts = [], queueItems = [], settings = {} }) {
  reportPreformProgress({ stage: 'starting' });
  queueItems = queueItems.map(item => applyQueueItemFileRequirements(item, settings)).filter(isPreformQueueItemEligible);
  const manifest = JSON.parse(JSON.stringify(project.manifest));
  const builds = manifest.preformBuilds || [];
  const repacking = operation === 'repack';
  const rebuilding = operation === 'rebuild';
  const planning = repacking || rebuilding;
  let obsoleteWarningCount = 0;
  for (const collection of ['missingFiles', 'skippedCustomItems']) {
    const warnings = manifest[collection] || [];
    manifest[collection] = warnings.map(part => applyPartFileRequirement(part, settings))
      .filter(part => shouldResolvePartFile(part, settings));
    obsoleteWarningCount += warnings.length - manifest[collection].length;
  }
  if (planning) {
    for (const build of builds) for (const job of build.jobs || []) {
      if (isCustomPreformFile(job)) { Object.assign(job, normalizeBuildPartSource(job)); continue; }
      if (!settings.cageFlags || typeof settings.cageFlags !== 'object') continue;
      const sku = normalizeSku(job.sku);
      if (sku && Object.prototype.hasOwnProperty.call(settings.cageFlags, sku)) {
        job.requiresCage = settings.cageFlags[sku] === true;
      }
    }
  }
  const targetIndex = planning ? (builds.length ? 0 : -1) : builds.findIndex((build) => build.buildId === sceneKey);
  const hasIssues = Boolean(manifest.missingFiles?.length || manifest.skippedCustomItems?.length);
  if (rebuilding && !hasIssues) {
    if (obsoleteWarningCount) return { manifest, addedCount: 0, createdBuildCount: 0, repackedBuildCount: 0,
      recoveredParts: [], unavailableParts: [], layoutRepacked: false };
    throw projectError('There are no missing model files to retry.');
  }
  if (repacking && targetIndex < 0) throw projectError('There are no builds to repack.');
  if (targetIndex < 0) throw projectError('Saved build not found.', 404);
  if (!planning && builds[targetIndex].releasedAt) throw projectError('A released build cannot be changed.');
  if (planning) {
    for (const build of builds.filter((entry) => repacking || !entry.releasedAt)) {
      if (!build.jobs?.length || build.jobs.length !== build.importedCount) throw projectError('The saved model list is incomplete. No changes were saved.', 502);
      for (const job of build.jobs) {
        if (!usesNativeFormOrientation(job) && !normalizePreformOrientation(job.orientation)) throw projectError('Every saved STL/3MF part needs a valid orientation before repacking. Save its orientation and rebuild the job first.');
        if (!job.localPath || !fs.existsSync(job.localPath)) throw projectError(`The saved model file for ${getPreformJobLabel(job)} is unavailable. No changes were saved.`, 404);
      }
    }
  }
  for (const build of builds) for (const job of build.jobs || []) {
    if (!usesNativeFormOrientation(job) && !normalizePreformOrientation(job.orientation)) {
      throw projectError('A saved model has no valid orientation. No PreForm work has started.', 409);
    }
    if (!job.localPath || !fs.existsSync(job.localPath)) {
      throw projectError(`The saved model file for ${getPreformJobLabel(job)} is unavailable. No PreForm work has started.`, 404);
    }
  }
  const directory = path.join(manifest.buildDir, `revision-${project.revision + 1}-${crypto.randomUUID()}`);
  fs.mkdirSync(directory, { recursive: true });
  let additions = [];
  let fillAddition = null;
  let unavailableParts = [];
  let recoveredParts = [];
  if (rebuilding || (repacking && settings.recoverMissingParts === true)) {
    const requested = getPendingPreformProjectParts(manifest, settings);
    const resolved = await resolvePreformBuildParts(requested, settings, directory);
    manifest.missingFiles = resolved.missingFiles;
    manifest.skippedCustomItems = resolved.skippedCustomItems;
    additions = expandPartsToModelJobs(resolved.resolvedParts);
    recoveredParts = summarizeBuildJobs(additions);
  } else if (operation === 'overstock' || operation === 'fill_queue') {
    const requested = operation === 'fill_queue'
      ? mergeBuildParts(expandQueueItemsToBuildParts(queueItems, settings))
      : parts.map((part) => ({ ...part, quantity: part.fillRemaining === true ? 1 : part.quantity, sourceType: 'catalog', purpose: 'overstock', queueItemIds: [] }));
    if (!requested.length) throw projectError('Choose some parts to add first.', 400);
    if (requested.filter((part) => part.fillRemaining === true).length > 1) throw projectError('Choose one overstock part to fill the remaining space.', 400);
    const resolved = await resolvePreformBuildParts(requested, settings, directory);
    if (operation === 'overstock' && (resolved.missingFiles.length || resolved.skippedCustomItems.length)) {
      const missing = [...resolved.missingFiles, ...resolved.skippedCustomItems]
        .map((part) => `${part.sku || part.title}: ${part.reason}`).join('; ');
      throw projectError(`Overstock was not added. Model files are missing or unavailable: ${missing} No changes were saved.`, 422);
    }
    unavailableParts = [...resolved.missingFiles, ...resolved.skippedCustomItems];
    const requestedStock = new Set(requested.filter((part) => part.purpose === 'overstock').map(getBuildPartKey));
    const mergeIssues = (previous, incoming) => [...new Map([
      ...previous.filter((part) => !requestedStock.has(getBuildPartKey(part))), ...incoming,
    ].map((part) => [JSON.stringify([getBuildPartKey(part), part.queueItemIds || []]), part])).values()];
    manifest.missingFiles = mergeIssues(manifest.missingFiles || [], resolved.missingFiles);
    manifest.skippedCustomItems = mergeIssues(manifest.skippedCustomItems || [], resolved.skippedCustomItems);
    const existingNames = new Set(builds.flatMap((build) => (build.jobs || []).map((job) => job.instanceName)));
    const filler = resolved.resolvedParts.find((part) => part.fillRemaining === true);
    const quantityParts = resolved.resolvedParts.filter((part) => part !== filler).map(({ fillRemaining, ...part }) => part);
    additions = namePreformJobs(expandPartsToModelJobs(quantityParts), existingNames);
    if (filler) {
      const { fillRemaining, ...part } = filler;
      [fillAddition] = namePreformJobs(expandPartsToModelJobs([part]), existingNames);
    }
    if (operation === 'fill_queue') {
      const items = new Map((manifest.sourceQueueItems || []).map((item) => [Number(item.id), item]));
      queueItems.forEach((item) => items.set(Number(item.id), item));
      manifest.sourceQueueItems = [...items.values()];
      manifest.queueItemIds = [...items.keys()];
    }
    if (!additions.length && !fillAddition) {
      fs.writeFileSync(path.join(directory, 'manifest.json'), JSON.stringify(manifest, null, 2));
      return { manifest, addedCount: 0, unavailableParts };
    }
  }
  const createdSceneIds = new Set();
  try {
    const opened = await preformRequest('/v1/scene/open/?async=false', { file: manifest.preformFormFilePath });
    (opened?.scenes || []).forEach((scene) => createdSceneIds.add(scene.scene_id));
    if (opened?.scenes?.length !== builds.length) throw projectError('The saved project does not contain every expected build. No changes were saved.', 502);
    const sceneIds = opened.scenes.map((scene) => scene.scene_id);
    let targetId = sceneIds[targetIndex];
    const scene = await getPreformScene(targetId);
    let originalJobs = restorePreformJobs(scene, builds[targetIndex].jobs || []);
    let addedCount = 0;
    let notFitCount = 0;
    let acceptedParts = [];
    let notFitParts = [];
    let repackedBuildCount = 0;
    let cageFillLimitReached = false;
    let layoutRepacked = false;
    const originalBuildCount = builds.length;
    if (planning) {
      const selected = builds.filter((build) => repacking || !build.releasedAt);
      const retained = builds.filter((build) => rebuilding && build.releasedAt);
      const retainedIds = sceneIds.filter((_, index) => rebuilding && builds[index].releasedAt);
      repackedBuildCount = selected.length;
      // Repack selected layouts for review; missing-file retries retain
      // released scenes. Queue release history is tracked independently.
      for (let index = 0; index < builds.length; index += 1) {
        if (index === targetIndex) continue;
        const saved = await getPreformScene(sceneIds[index]);
        restorePreformJobs(saved, builds[index].jobs);
      }
      const retainedNames = new Set(retained.flatMap((build) => build.jobs.map((job) => job.instanceName)));
      const pending = namePreformJobs([
        ...selected.flatMap((build) => build.jobs.map(({ modelId, ...job }) => job)), ...additions,
      ], retainedNames);
      const scenePayload = repacking ? await buildPreformScenePayload() : manifest.preformSceneSettings || {
        machine_type: scene.scene_settings.machine_type, material_code: scene.scene_settings.material_code,
        print_setting: scene.scene_settings.print_setting, layer_thickness_mm: Number(scene.scene_settings.layer_thickness_mm),
      };
      const planned = await planPreformJobBuilds({
        buildId: `${project.id}-repack-${project.revision + 1}`, buildDir: directory,
        scenePayload, jobs: pending, packingConfig: getPreformPackingConfig(), createdSceneIds,
        planningContext: uncoveredPreformPlanningContext(settings.planning || manifest.planning, retained),
        sourceQueueItems: manifest.sourceQueueItems || [],
        startingBuildIndex: retained.length,
      });
      const replacement = planned.builds;
      builds.splice(0, builds.length, ...retained, ...replacement);
      sceneIds.splice(0, sceneIds.length, ...retainedIds, ...replacement.map((build) => build.sceneId));
      if (repacking) delete manifest.exportFilePath;
      manifest.preformSceneSettings = scenePayload;
      manifest.preformPacking = { ...getPreformPackingConfig(), ...PREFORM_PACKING_POLICY,
        candidatePlanner: planned.packing, finalBuildCount: builds.length };
      manifest.planning = settings.planning || manifest.planning || null;
    } else if (operation === 'release') {
      builds[targetIndex].packingValidation = await validatePreformScenePacking({ sceneId: targetId, scene, jobs: originalJobs });
      if (!getBuildReadiness(builds[targetIndex]).eligible) {
        throw projectError('A build needs at least 90% height and 20% packing density before release; 30% density is ideal.');
      }
      builds[targetIndex].releasedAt = new Date().toISOString();
    } else if (operation === 'remove_overstock') {
      const removeSkus = new Set(parts.map((part) => normalizeSku(part.sku)));
      const removed = originalJobs.filter((job) => job.purpose === 'overstock' && removeSkus.has(job.sku));
      if (!removed.length) throw projectError('No matching overstock parts were found in this build.', 400);
      const removedIds = new Set(physicalJobs(scene, removed).map(job => job.modelId));
      for (const group of scene.groups || []) if (group.type === 'CAGE' && group.model_ids.some(id => removedIds.has(id))) {
        if (!group.model_ids.every(id => removedIds.has(id))) {
          throw projectError('This cage contains other parts. Repack the build before removing its overstock.');
        }
        await deletePreformModel(targetId, group.id);
      }
      for (const id of removedIds) await deletePreformModel(targetId, id);
      builds[targetIndex] = await capturePreformBuildScene({
        buildId: sceneKey, buildDir: directory, sceneId: targetId,
        buildJobs: originalJobs.filter((job) => !removed.includes(job)),
      });
    } else if (operation === 'overstock' || operation === 'fill_queue') {
      const packingConfig = getPreformPackingConfig();
      let deferredAdditions = [];
      if (operation === 'overstock') {
        // Fixed-quantity top-ups bypass planning, so inspect FORM sources
        // before deciding whether to rebuild the target in a fresh scene.
        const forms = new Map();
        for (const job of [...additions, fillAddition].filter(Boolean)) {
          if (getFileExtension(job.localPath) !== 'form') continue;
          if (!forms.has(job.localPath)) {
            const opened = await openFormModel(job.localPath, job.sku || job.title);
            forms.set(job.localPath, Boolean(opened.cage));
            await opened.cleanup();
          }
          if (forms.get(job.localPath)) {
            if (job === fillAddition) throw projectError('Enter a quantity of whole cages for a supplied FORM cage.', 422);
            job.nativeFormCage = job.requiresCage = true;
          }
        }
      } else if (additions.length) {
        const measured = await measurePreformPlanningJobs({ jobs: additions,
          scenePayload: manifest.preformSceneSettings || {
            machine_type: scene.scene_settings.machine_type, material_code: scene.scene_settings.material_code,
            print_setting: scene.scene_settings.print_setting, layer_thickness_mm: Number(scene.scene_settings.layer_thickness_mm),
          }, packingConfig, buildDir: directory, createdSceneIds });
        const context = uncoveredPreformPlanningContext(settings.planning || manifest.planning, builds);
        const prioritized = assignPlanningPriorities(measured.jobs, context.awaiting);
        const candidate = createPreformCandidatePlanner({ jobs: prioritized,
          packingConfig: { ...packingConfig, targetMassKg: measured.cache.targetMassKg() } }).next({ buildIndex: targetIndex });
        const names = new Set(candidate.jobs.map(job => job.instanceName));
        deferredAdditions = prioritized.filter(job => !names.has(job.instanceName));
        additions = candidate.jobs;
      }
      const acceptScene = id => { if (id) { targetId = id; sceneIds[targetIndex] = id; } };
      if (scene.groups?.some(group => group.type === 'CAGE')) preformCaging.describeCages(scene, originalJobs);
      const requiresNewCages = additions.some(job => job.requiresCage) || fillAddition?.requiresCage;
      let partition;
      let unfilled = [];
      if (requiresNewCages) {
        // A cage is created in the unpacked scene that will be packed. Never
        // insert new cages into a saved, already packed layout. Rebuild the
        // complete target from authoritative source jobs, retaining every
        // saved part even when the native packer prefers incoming overstock.
        const sources = originalJobs.map(cleanCageJob);
        for (const job of sources) {
          if (!usesNativeFormOrientation(job) && !normalizePreformOrientation(job.orientation)) {
            throw projectError('Every saved STL/3MF part needs a valid orientation before topping up a caged build.');
          }
          if (!job.localPath || !fs.existsSync(job.localPath)) {
            throw projectError(`The saved model file for ${getPreformJobLabel(job)} is unavailable. No changes were saved.`, 404);
          }
        }
        const existingNames = new Set([...sources, ...additions].map(job => job.instanceName));
        const fillCapacity = fillAddition
          ? await estimatePreformCageFillCapacity({ scene, job: fillAddition, packingConfig }) : { count: 0, capped: false };
        const fillJobs = fillAddition ? namePreformJobs(Array.from({ length: fillCapacity.count }, (_, index) => ({
          ...cleanCageJob(fillAddition), instanceName: `${fillAddition.instanceName} fill ${index + 1}`,
          instanceIndex: index + 1, instanceTotal: fillCapacity.count, sourcePartQuantity: fillCapacity.count,
        })), existingNames) : [];
        const rebuilt = await rebuildCagedTopUp({ originalJobs: sources, additions, fillJobs,
          createCandidate: jobs => createPreformBuildFromJobGroup({
            buildId: sceneKey, buildDir: path.join(directory, `candidate-${crypto.randomUUID()}`),
            scenePayload: manifest.preformSceneSettings || {
              machine_type: scene.scene_settings.machine_type, material_code: scene.scene_settings.material_code,
              print_setting: scene.scene_settings.print_setting, layer_thickness_mm: Number(scene.scene_settings.layer_thickness_mm),
            }, jobs, packingConfig, createdSceneIds, capture: false,
          }),
          discardCandidate: async candidate => {
            await deletePreformPackingScene(candidate.sceneId);
            createdSceneIds.delete(candidate.sceneId);
          },
        });
        if (!rebuilt.build) throw projectError('None of the suggested parts fit. The saved build is unchanged; try different parts or quantities.');
        acceptScene(rebuilt.build.sceneId);
        const originalNames = new Set(sources.map(job => job.instanceName));
        originalJobs = remapPreformJobs(await getPreformScene(targetId),
          rebuilt.build.jobs.filter(job => originalNames.has(job.instanceName)));
        partition = { sceneId: targetId,
          buildJobs: remapPreformJobs(await getPreformScene(targetId), rebuilt.acceptedJobs),
          overflowJobs: rebuilt.overflowJobs };
        cageFillLimitReached = fillCapacity.capped && rebuilt.fillLimitReached;
        if (fillAddition && !rebuilt.fillCount) unfilled = [{ ...fillAddition, fillRemaining: true }];
        layoutRepacked = true;
      } else {
        partition = await packPreformJobs({
          sceneId: targetId, jobs: additions, packingConfig, buildDir: directory, createdSceneIds, allowFixedCages: true,
        });
        acceptScene(partition.sceneId);
        if (fillAddition) {
          const seed = await packPreformJobs({ sceneId: targetId, jobs: [fillAddition], packingConfig,
            buildDir: directory, createdSceneIds, allowFixedCages: true });
          acceptScene(seed.sceneId);
          if (seed.buildJobs.length) {
            partition.buildJobs.push(...await fillPreformRemainingSpace({ sceneId: targetId, job: seed.buildJobs[0], packingConfig }));
          } else unfilled = summarizeBuildJobs(seed.overflowJobs).map((part) => ({ ...part, fillRemaining: true }));
        }
      }
      if (!partition.buildJobs.length) throw projectError('None of the suggested parts fit. The saved build is unchanged; try different parts or quantities.');
      const packedScene = await getPreformScene(targetId);
      originalJobs = remapPreformJobs(packedScene, originalJobs);
      partition.buildJobs = remapPreformJobs(packedScene, partition.buildJobs);
      addedCount = partition.buildJobs.length;
      notFitCount = partition.overflowJobs.length;
      acceptedParts = summarizeBuildJobs(partition.buildJobs);
      notFitParts = [...summarizeBuildJobs(partition.overflowJobs), ...unfilled];
      builds[targetIndex] = await capturePreformBuildScene({
        buildId: sceneKey, buildDir: directory, sceneId: targetId,
        buildJobs: [...originalJobs, ...partition.buildJobs],
      });
      if (operation === 'fill_queue') {
        const pending = [...partition.overflowJobs, ...deferredAdditions].map(({ modelId, ...job }) => job);
        if (pending.length) {
          const planned = await planPreformJobBuilds({
            buildId: `${project.id}-extra`, buildDir: directory,
            scenePayload: manifest.preformSceneSettings || {
              machine_type: scene.scene_settings.machine_type, material_code: scene.scene_settings.material_code,
              print_setting: scene.scene_settings.print_setting, layer_thickness_mm: Number(scene.scene_settings.layer_thickness_mm),
            }, jobs: pending, planningContext: settings.planning || manifest.planning,
            sourceQueueItems: manifest.sourceQueueItems || [],
            preservePriorities: true,
            startingBuildIndex: builds.length, packingConfig: getPreformPackingConfig(), createdSceneIds,
          });
          builds.push(...planned.builds);
          sceneIds.push(...planned.builds.map(build => build.sceneId));
          manifest.preformPacking = { ...manifest.preformPacking, candidatePlanner: planned.packing };
        }
        manifest.planning = settings.planning || manifest.planning || null;
        notFitCount = 0;
      }
    } else throw projectError('Unknown build operation.', 400);

    // Combined review/export files can also contain retained or previously
    // released scenes. Check their actual geometry, not just the edited scene.
    for (let index = 0; index < builds.length; index += 1) {
      await validateSavedPreformScene({ sceneId: sceneIds[index], build: builds[index] });
      builds[index].sceneIndex = index + 1;
      builds[index].displayName = preformBuildName({ id: builds[index].buildId,
        createdAt: manifest.createdAt || project.createdAt, index: index + 1, total: builds.length });
    }
    manifest.preformBuilds = builds;
    manifest.preformSceneCount = builds.length;
    manifest.preformBuildCount = builds.length;
    manifest.parts = summarizeBuildJobs(builds.flatMap((build) => build.jobs || []));
    manifest.modelInstanceCount = builds.reduce((sum, build) => sum + build.importedCount, 0);
    manifest.queueItemIds = (manifest.sourceQueueItems || []).map((item) => Number(item.id));
    manifest.preformFormFilePath = await savePreformProject({ buildId: project.id, buildDir: directory, sceneIds,
      createdAt: manifest.createdAt || project.createdAt });
    if (operation === 'release') {
      const releasedIds = sceneIds.filter((_, index) => builds[index].releasedAt);
      manifest.exportFilePath = await savePreformProject({ buildId: `${project.id}-ready`, buildDir: directory, sceneIds: releasedIds,
        createdAt: manifest.createdAt || project.createdAt });
    }
    fs.writeFileSync(path.join(directory, 'manifest.json'), JSON.stringify(manifest, null, 2));
    return { manifest, addedCount, notFitCount, acceptedParts, notFitParts, unavailableParts, recoveredParts, repackedBuildCount,
      createdBuildCount: Math.max(0, builds.length - originalBuildCount), cageFillLimitReached, layoutRepacked };
  } catch (error) {
    await preserveFailedPreformLayout({ error, buildId: project.id, buildDir: directory, sceneIds: createdSceneIds });
    throw error;
  } finally {
    for (const sceneId of createdSceneIds) {
      try { await deletePreformPackingScene(sceneId); }
      catch (err) { console.warn('Could not clean up build editing scene:', err.message); }
    }
  }
}

module.exports = {
  expandQueueItemToBuildParts,
  getRequiredPreformCopies,
  getGoogleServiceAccessToken: (scope) => getDriveAccessToken({ scope }),
  getPrintUploadFolders,
  uploadPrintModelToDrive,
  getPendingPreformProjectParts,
  getPreformProjectRecoveryStatus,
  getPreformBuildPreflight,
  updateSavedPreformProject: (args) => withPreformProgress(args?.onProgress, () => updateSavedPreformProject(args)),
  getDriveModelFileForSku,
  getDriveFileMetadata,
  getPrintQueueOrientationKeys,
  getPrintPartOrientationStatus,
  openDriveModelFileStreamForSku,
  openDriveQcPdfStreamForSku,
  preparePreformBuildFromQueueItems: (items, settings, { onProgress } = {}) =>
    withPreformProgress(onProgress, () => preparePreformBuildFromQueueItems(items, settings)),
  readPreformBuildManifest,
  resolvePreformBuildArtifact,
  transformStlBufferOrientation,
};
