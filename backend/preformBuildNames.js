const londonDayMonth = new Intl.DateTimeFormat('en-GB', {
  timeZone: 'Europe/London', day: '2-digit', month: '2-digit',
});

function namingDate(value, id) {
  const fromId = String(id || '').match(/sls-build-(\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2})/)?.[1]
    ?.replace(/T(\d{2})-(\d{2})-(\d{2})$/, 'T$1:$2:$3Z');
  for (const candidate of [value, fromId]) {
    if (candidate == null || candidate === '') continue;
    const date = new Date(candidate);
    if (Number.isFinite(date.getTime())) return date;
  }
  return new Date();
}

function preformBuildName({ id, createdAt, index = 1, total = 1 }) {
  if (!Number.isSafeInteger(index) || !Number.isSafeInteger(total) || index < 1 || total < index) {
    throw new TypeError('A build name needs its position and total build count.');
  }
  const suffix = String(id || '').replace(/[\r\n\x00-\x1f\x7f]/g, '').trim();
  const prefix = `${londonDayMonth.format(namingDate(createdAt, suffix))} ${index} of ${total}`;
  return suffix ? `${prefix} - ${suffix}` : prefix;
}

function preformProjectName(manifest = {}) {
  return preformBuildName({ id: manifest.buildId, createdAt: manifest.createdAt,
    total: Math.max(1, manifest.preformBuilds?.length || manifest.preformSceneCount || 1) });
}

function preformDownloadName(manifest, kind = 'review') {
  // Slashes cannot appear in a filename. Keep the readable date and spaces;
  // the name embedded inside PreForm retains the requested DD/MM spelling.
  return `${preformProjectName(manifest).replace(/\//g, '-')}-${kind}.form`;
}

module.exports = { preformBuildName, preformProjectName, preformDownloadName };
