const fetch = require('node-fetch');
const { getGoogleServiceAccessToken } = require('./preformBuildService');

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
module.exports = { openFdmDriveFile };
