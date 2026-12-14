const { hasPreformBuildCages, isPreformBuildPackingVerified } = require('./preformPackingValidation');

function getPreformReviewStatus(project, { recovery } = {}) {
  const manifest = project?.manifest || project || {};
  if (manifest.returnedToQueueAt) {
    const message = 'Redundant build — its parts were returned to Needs Printed. This old layout is for reference only; do not print it. Prepare a new build from the queue.';
    return { level: 'warning', reviewOnly: true, message,
      issues: [{ code: 'RETURNED_TO_QUEUE', message, level: 'warning' }] };
  }
  const issues = [];
  const add = (code, message, level = 'warning') => {
    if (!issues.some(issue => issue.code === code)) issues.push({ code, message, level });
  };
  const failure = project?.reviewError;
  if (failure?.layoutInvalid) {
    add('PACKING_INVALID', 'Packing validation failed: the layout may contain overlapping or unplaced parts. Download for investigation only; do not print.', 'error');
  }
  if (failure) {
    if (failure.code === 'PRINT_ORIENTATION_REQUIRED') {
      add('ORIENTATION_REQUIRED', 'Save the required orientations, then regenerate the builds. The download is the last saved layout.');
    } else if (failure.code === 'PREFORM_PACKING_INVALID') {
      add('PACKING_INVALID', 'Packing validation failed: the layout may contain overlapping or unplaced parts. Download for investigation only; do not print.', 'error');
    } else {
      add('LAST_OPERATION_FAILED', failure.mayStillBeRunning
        ? 'The last build operation has not finished. The download is the last saved layout, for review only.'
        : 'The last build operation failed. The download is the last saved layout, for review only.', 'error');
    }
  }

  const builds = manifest.preformBuilds || [];
  if (builds.some(build => build.packingValidation?.valid === false)) {
    add('PACKING_INVALID', 'Packing validation failed: the layout may contain overlapping or unplaced parts. Download for investigation only; do not print.', 'error');
  }
  if (recovery?.orientationRequiredCount) {
    add('ORIENTATION_REQUIRED', 'Recovered model files still need orientation. Save their orientations, then regenerate builds to include them.');
  }
  if (recovery?.readyCount) {
    add('REGENERATION_REQUIRED', 'Recovered model files are not in the saved download yet. Regenerate builds to include them.');
  }
  if (recovery?.error || recovery?.entries?.some(entry => entry.status === 'error')) {
    add('RECOVERY_CHECK_FAILED', 'Some model files could not be checked. The download may be incomplete; review only.');
  }
  if (manifest.missingFiles?.length || manifest.skippedCustomItems?.length) {
    add('MISSING_PARTS', 'This saved build is incomplete: requested parts are missing from the download.');
  }
  if (!builds.length || builds.some(build => !isPreformBuildPackingVerified(build))) {
    const uncheckedCages = builds.some(build => hasPreformBuildCages(build) && !isPreformBuildPackingVerified(build));
    add('PACKING_UNVERIFIED', uncheckedCages
      ? 'Cage frame clearance has not been verified for this saved layout. Repack this project before printing.'
      : 'The saved packing has not been verified. Inspect this file in PreForm before printing.');
  }
  const level = issues.some(issue => issue.level === 'error') ? 'error' : issues.length ? 'warning' : 'ok';
  const leading = issues.find(issue => issue.level === level) || issues[0];
  return {
    level, reviewOnly: level !== 'ok', issues,
    message: leading?.message || 'Saved layout checks passed. Review the downloaded FORM in PreForm.',
  };
}

function makePreformReviewError({ operation, error, revision }) {
  const allowedOperations = new Set(['repack', 'rebuild', 'overstock', 'fill_queue', 'remove_overstock', 'release']);
  return {
    operation: allowedOperations.has(operation) ? operation : 'build',
    code: /^[A-Z0-9_]{1,80}$/.test(String(error?.code || '')) ? error.code : 'PREFORM_OPERATION_FAILED',
    mayStillBeRunning: error?.mayStillBeRunning === true,
    layoutInvalid: error?.code === 'PREFORM_PACKING_INVALID',
    revision, createdAt: new Date().toISOString(),
  };
}

function getPreformReviewFilename(filename, status) {
  if (status?.issues?.some(issue => issue.code === 'RETURNED_TO_QUEUE')) {
    return String(filename).replace(/(?:-WARNING-REVIEW-ONLY|-REDUNDANT-DO-NOT-PRINT)?(\.[^.]+)$/, '-REDUNDANT-DO-NOT-PRINT$1');
  }
  if (!status?.reviewOnly || filename.includes('-WARNING-REVIEW-ONLY')) return filename;
  return String(filename).replace(/(\.[^.]+)$/, '-WARNING-REVIEW-ONLY$1');
}

module.exports = { getPreformReviewStatus, makePreformReviewError, getPreformReviewFilename };
