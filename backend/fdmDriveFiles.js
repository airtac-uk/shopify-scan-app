const fetch = require('node-fetch');
const { getGoogleServiceAccessToken } = require('./preformBuildService');

const driveId = value => /^[A-Za-z0-9_-]{10,200}$/.test(value || '');
const searchError = (message, code = 'FDM_DRIVE_SEARCH_UNAVAILABLE', status = 503) => Object.assign(new Error(message), { code, status });
// Only dots need escaping after the strict SKU character validation below.
const escapeRegex = value => value.split('.').join('\\.');

// This finds candidates, not approved print files. The caller must inspect the
// actual archive and bind its source hash, printer and filament review before
// replacing an oriented source. A matching name alone never authorizes a print.
async function findFdmSlicedCandidates({ fileId, sku, quantityPerPlate, model, signal },
  { fetchImpl = fetch, getAccessToken = getGoogleServiceAccessToken } = {}) {
  const part = String(sku || '').trim().toUpperCase(), printerModel = String(model || '').trim().toUpperCase();
  if (!driveId(fileId) || !/^[A-Z0-9][A-Z0-9._-]{0,199}$/.test(part)
    || !Number.isSafeInteger(quantityPerPlate) || quantityPerPlate < 1 || quantityPerPlate > 1000
    || !['H2S', 'H2D', 'X1C'].includes(printerModel)) {
    throw searchError('Select an exact part, printer type and whole plate quantity before searching Drive.', 'FDM_DRIVE_SEARCH_INVALID', 422);
  }
  // Accept the existing SKUxN convention and an optional explicit printer token
  // on either side of xN. Do not infer quantities from arbitrary name digits.
  const namePattern = new RegExp(`^${escapeRegex(part)}(?:[-_ ]+(H2S|H2D|X1C))?[-_ ]*[x×][-_ ]*(${quantityPerPlate})(?:[-_ ]+(H2S|H2D|X1C))?\\.gcode\\.3mf$`, 'i');
  let token;
  try { token = await getAccessToken('https://www.googleapis.com/auth/drive.readonly'); }
  catch (_) { throw searchError('Drive could not be searched. Retry before preparing this plate.'); }
  if (typeof token !== 'string' || !token) throw searchError('Drive could not be searched. Retry before preparing this plate.');
  const candidates = new Map();
  let pageToken = '';
  for (let page = 0; page < 3; page++) {
    const url = new URL('https://www.googleapis.com/drive/v3/files');
    url.searchParams.set('q', `trashed = false and name contains '${part}'`);
    url.searchParams.set('supportsAllDrives', 'true');
    url.searchParams.set('includeItemsFromAllDrives', 'true');
    url.searchParams.set('corpora', 'allDrives');
    url.searchParams.set('fields', 'nextPageToken,incompleteSearch,files(id,name,size,mimeType,trashed,modifiedTime)');
    url.searchParams.set('pageSize', '100');
    if (pageToken) url.searchParams.set('pageToken', pageToken);
    let data;
    try {
      const response = await fetchImpl(url.toString(), { headers: { Authorization: `Bearer ${token}` }, signal,
        timeout: 15000, size: 2 * 1024 * 1024, redirect: 'error' });
      if (!response.ok) throw Error('Drive rejected the search');
      data = await response.json();
    } catch (_) { throw searchError('Drive could not be searched. Retry before preparing this plate.'); }
    if (!data || typeof data !== 'object' || Array.isArray(data)
      || data.files != null && !Array.isArray(data.files)
      || data.nextPageToken != null && (typeof data.nextPageToken !== 'string' || data.nextPageToken.length > 2048)) {
      throw searchError('Drive returned an incomplete file search. Retry before preparing this plate.', 'FDM_DRIVE_SEARCH_INCOMPLETE');
    }
    if (data.incompleteSearch === true) {
      throw searchError('Drive could not search every available folder. Retry before preparing this plate.', 'FDM_DRIVE_SEARCH_INCOMPLETE');
    }
    for (const file of data.files || []) {
      const name = typeof file?.name === 'string' ? file.name : '';
      const match = namePattern.exec(name), size = Number(file?.size);
      if (!driveId(file?.id) || file.id === fileId || file.trashed || file.mimeType === 'application/vnd.google-apps.folder'
        || !match || !Number.isSafeInteger(size) || size < 1 || size > 100 * 1024 * 1024) continue;
      const hints = [match[1], match[3]].filter(Boolean).map(value => value.toUpperCase());
      if (hints.some(hint => hint !== printerModel)) continue;
      candidates.set(file.id, { id: file.id, name, sourceFileUrl: `https://drive.google.com/file/d/${file.id}/view`,
        quantityPerPlate, modelHint: hints[0] || null });
      if (candidates.size > 12) {
        throw searchError('Several sliced files match this part and quantity. Select the correct Drive file in its recipe.', 'FDM_DRIVE_SEARCH_AMBIGUOUS', 409);
      }
    }
    pageToken = data.nextPageToken || '';
    if (!pageToken) return [...candidates.values()].sort((a, b) => Number(Boolean(b.modelHint)) - Number(Boolean(a.modelHint))
      || a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
  }
  throw searchError('Drive returned too many files to finish this search. Select the sliced file in its recipe or narrow its folder.', 'FDM_DRIVE_SEARCH_INCOMPLETE');
}

async function openFdmDriveFile({ fileId, signal }) {
  if (!/^[A-Za-z0-9_-]{10,200}$/.test(fileId || '')) throw Object.assign(new Error('Invalid Drive file.'), { status: 400 });
  const token = await getGoogleServiceAccessToken('https://www.googleapis.com/auth/drive.readonly');
  const base = `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(fileId)}`;
  const headers = { Authorization: `Bearer ${token}` };
  const metadata = await fetch(`${base}?supportsAllDrives=true&fields=id,name,size,mimeType,trashed`, { headers, signal, timeout: 30000 });
  if (!metadata.ok) throw Object.assign(new Error('The app cannot read this Google Drive file.'), { status: 422 });
  const file = await metadata.json(), size = Number(file.size);
  if (file.trashed || !/\.(?:3mf|stl)$/i.test(file.name || '') || !Number.isSafeInteger(size) || size < 1 || size > 100 * 1024 * 1024) {
    throw Object.assign(new Error('Choose an STL or 3MF file no larger than 100 MB.'), { status: 422 });
  }
  const response = await fetch(`${base}?supportsAllDrives=true&alt=media`, { headers, signal, timeout: 120000 });
  if (!response.ok) throw Object.assign(new Error('The model could not be downloaded from Google Drive.'), { status: 422 });
  return { body: response.body, size };
}
module.exports = { openFdmDriveFile, findFdmSlicedCandidates };
