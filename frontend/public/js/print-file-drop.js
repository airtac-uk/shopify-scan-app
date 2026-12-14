(() => {
  const MAX_BYTES = 100 * 1024 * 1024;
  let files = [];
  let busy = false;
  let folders = [];
  let configReady = false;
  let returnFocus = null;
  const el = (id) => document.getElementById(id);
  const html = (value) => String(value ?? '').replace(/[&<>"']/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[char]));
  const externalFiles = (event) => Array.from(event.dataTransfer?.types || []).includes('Files');
  const uuid = () => {
    const bytes = crypto.getRandomValues(new Uint8Array(16));
    bytes[6] = (bytes[6] & 15) | 64; bytes[8] = (bytes[8] & 63) | 128;
    const hex = [...bytes].map((byte) => byte.toString(16).padStart(2, '0')).join('');
    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
  };
  async function read(response) {
    const data = await response.json().catch(() => null);
    if (!response.ok || !data?.success) throw new Error(data?.error || 'Could not upload this file. Please retry.');
    return data;
  }
  function message(text, error = false) {
    el('printFileUploadStatus').textContent = text;
    el('printFileUploadStatus').dataset.type = error ? 'error' : 'info';
  }
  function controls() {
    el('printFileUploadForm').inert = busy;
    el('printFileUploadDialog').setAttribute('aria-busy', String(busy));
    el('printFileUploadBusy').hidden = !busy;
    for (const node of el('printFileUploadForm').querySelectorAll('input,textarea,select,button')) node.disabled = busy || Boolean(node.closest('[data-upload-complete="true"]'));
    el('printFileUploadSubmit').disabled = busy || !configReady || !files.some((file) => file.state !== 'queued');
    el('printFileUploadCancel').disabled = busy;
    el('printFileUploadSubmit').textContent = busy ? 'Uploading…' : files.some((file) => file.state === 'error') ? 'Retry failed files' : 'Upload & add to Needs Printed';
    el('printFileUploadCancel').textContent = files.every((file) => file.state === 'queued') ? 'Done' : 'Cancel';
  }
  function render() {
    el('printFileUploadList').innerHTML = files.map((entry) => `<fieldset class="print-file-upload-row" data-upload-id="${entry.id}" data-upload-complete="${entry.state === 'queued'}">
      <legend>${html(entry.file.name)} <small>${(entry.file.size / 1024 / 1024).toFixed(1)} MB</small></legend>
      <div class="print-file-upload-fields"><label>Job name<input data-upload-field="title" maxlength="200" required value="${html(entry.title)}" /></label>
      <label>Quantity<input data-upload-field="quantity" type="number" min="1" max="1000" step="1" required value="${entry.quantity}" /></label></div>
      <label>Special instructions<textarea data-upload-field="notes" rows="2" maxlength="4000" placeholder="Material, colour, handling or other instructions…">${html(entry.notes)}</textarea></label>
      <progress max="100" value="${entry.progress}" aria-label="Upload progress for ${html(entry.file.name)}"></progress>
      <p class="print-file-upload-row-status" role="status" data-type="${entry.state === 'error' ? 'error' : 'info'}">${html(entry.status)}</p>
    </fieldset>`).join('');
    controls();
  }
  function progress(entry, value, status) {
    entry.progress = value; entry.status = status;
    const row = el('printFileUploadList').querySelector(`[data-upload-id="${entry.id}"]`);
    if (row) {
      row.querySelector('progress').value = value;
      row.querySelector('.print-file-upload-row-status').textContent = status;
      row.querySelector('.print-file-upload-row-status').dataset.type = entry.state === 'error' ? 'error' : 'info';
      row.dataset.uploadComplete = String(entry.state === 'queued');
    }
  }
  async function loadFolders() {
    configReady = false; controls();
    try {
      const data = await read(await fetch('/api/print-queue/uploads/config', { headers: { Accept: 'application/json' } }));
      folders = (data.folders || []).filter((folder) => folder.writable);
      el('printFileUploadFolder').innerHTML = folders.map((folder) => `<option value="${html(folder.id)}">${html(folder.name)}</option>`).join('');
      configReady = folders.length > 0;
      message(configReady ? 'Files upload to Google Drive and become custom print jobs. STEP/STP files are for download and manual preparation. STL and 3MF files need a saved orientation for automatic SLS builds; FORM files use their embedded orientation.' : 'The app needs access to a writable Google Drive upload folder. Your files have not been uploaded.', !configReady);
    } catch (err) { message(err.message, true); }
    controls();
  }
  function open(fileList) {
    if (busy || printQueueLoading) return;
    const selected = Array.from(fileList || []);
    if (!selected.length) return;
    const invalid = selected.filter((file) => !/\.(stl|3mf|form|step|stp)$/i.test(file.name) || file.size < 1 || file.size > MAX_BYTES);
    if (invalid.length) { setStatus(`Choose non-empty STL, 3MF, FORM, STEP or STP files up to 100 MB each. Not added: ${invalid.map((file) => file.name).join(', ')}`, 'error'); return; }
    if (selected.length > 20) { setStatus('Drop up to 20 files at a time.', 'error'); return; }
    returnFocus = document.activeElement;
    files = selected.map((file) => ({ id: uuid(), file, title: file.name.replace(/\.(stl|3mf|form|step|stp)$/i, '').slice(0, 200), quantity: 1, notes: '', state: 'pending', progress: 0, status: 'Ready to upload' }));
    render();
    el('printFileUploadDialog').showModal();
    message('Checking the Google Drive upload folder…');
    loadFolders();
  }
  function upload(entry, url) {
    return new Promise((resolve, reject) => {
      const request = new XMLHttpRequest();
      request.open('PUT', url);
      request.setRequestHeader('Content-Type', 'application/octet-stream');
      request.timeout = 10 * 60 * 1000;
      request.upload.onprogress = (event) => {
        if (event.lengthComputable) {
          const percent = Math.round(event.loaded / event.total * 80);
          progress(entry, percent, percent === 80 ? 'Saving to Google Drive and creating the print job…' : `Sending file… ${Math.round(event.loaded / event.total * 100)}%`);
        }
      };
      request.onerror = () => reject(new Error('The connection was interrupted. Retry this file; completed jobs will not be duplicated.'));
      request.ontimeout = () => reject(new Error('The upload timed out. Retry this file; completed jobs will not be duplicated.'));
      request.onload = () => {
        let data; try { data = JSON.parse(request.responseText); } catch (err) { data = null; }
        if (request.status < 200 || request.status >= 300 || !data?.success) reject(new Error(data?.error || 'Upload failed. Please retry.'));
        else resolve(data);
      };
      request.send(entry.file);
    });
  }
  async function submit(event) {
    event.preventDefault();
    if (busy || !configReady || !el('printFileUploadForm').reportValidity()) return;
    busy = true; controls();
    message('Uploading files and adding them to Needs Printed. Please wait…');
    try {
      for (const entry of files.filter((file) => file.state !== 'queued')) {
        entry.state = 'uploading'; progress(entry, 0, 'Preparing the upload…');
        try {
          let data = await read(await fetch('/api/print-queue/uploads', {
            method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
            body: JSON.stringify({ id: entry.id, fileName: entry.file.name, size: entry.file.size, title: entry.title, quantity: entry.quantity, notes: entry.notes, folderId: el('printFileUploadFolder').value, queueKey: PRINT_QUEUE_KEY }),
          }));
          if (!data.complete) {
            if (!String(data.contentUrl).startsWith('/api/print-queue/uploads/')) throw new Error('The app returned an invalid upload destination.');
            data = await upload(entry, data.contentUrl);
          }
          entry.queueItemIds = (data.createdItems || []).map((item) => item.id);
          entry.state = 'queued'; progress(entry, 100, 'Added to Needs Printed · saved in Google Drive');
        } catch (err) { entry.state = 'error'; progress(entry, entry.progress, err.message); }
      }
      const done = files.filter((file) => file.state === 'queued');
      const failed = files.filter((file) => file.state === 'error');
      message(`${done.length} ${done.length === 1 ? 'job added' : 'jobs added'} to Needs Printed.${failed.length ? ` ${failed.length} uploads need a retry; your quantities and instructions are kept.` : ' Files are saved in Google Drive.'}`, failed.length > 0);
      if (done.length) {
        await fetchPrintQueue({ silent: true, includeCatalog: false });
        const needsOrientation = PRINT_QUEUE_CONFIG.supportsPreformBuild && done.some((file) => /\.(stl|3mf)$/i.test(file.file.name));
        setStatus(`Added ${done.length} custom print ${done.length === 1 ? 'job' : 'jobs'} from uploaded files.${failed.length ? ` ${failed.length} uploads need a retry.` : ''}`, failed.length ? 'error' : 'success', needsOrientation ? [{ href: '/print_config.html?walkthrough=urgent', label: 'Orient uploaded files' }] : []);
      }
      if (!failed.length) el('printFileUploadDialog').close();
    } finally {
      busy = false; controls();
    }
  }
  document.addEventListener('DOMContentLoaded', () => {
    const board = el('printQueueBoard');
    if (!board) return;
    document.body.insertAdjacentHTML('beforeend', `<input id="printFileDropInput" type="file" accept=".stl,.3mf,.form,.step,.stp" multiple hidden />
      <dialog id="printFileUploadDialog" class="print-file-upload-dialog" aria-labelledby="printFileUploadTitle">
        <p id="printFileUploadBusy" class="print-file-upload-busy" role="status" hidden>Uploading… Your files are being saved. Please wait.</p>
        <form id="printFileUploadForm">
        <h2 id="printFileUploadTitle">Add files to Needs Printed</h2><p>Set a quantity and any special instructions for each file.</p>
        <label>Google Drive folder<select id="printFileUploadFolder" aria-label="Google Drive upload folder"></select></label>
        <button id="printFileUploadRecheck" type="button">Recheck folder access</button>
        <p id="printFileUploadStatus" class="print-queue-status" role="status"></p><div id="printFileUploadList"></div>
        <div class="print-file-upload-actions"><button id="printFileUploadCancel" type="button">Cancel</button><button id="printFileUploadSubmit" type="submit">Upload &amp; add to Needs Printed</button></div>
      </form></dialog>`);
    el('printFileDropInput').addEventListener('change', (event) => { open(event.target.files); event.target.value = ''; });
    el('printFileUploadForm').addEventListener('input', (event) => {
      const row = event.target.closest('[data-upload-id]');
      const entry = files.find((file) => file.id === row?.dataset.uploadId);
      const field = event.target.dataset.uploadField;
      if (entry && field) entry[field] = field === 'quantity' ? Number(event.target.value) : event.target.value;
    });
    el('printFileUploadForm').addEventListener('submit', submit);
    el('printFileUploadRecheck').addEventListener('click', () => { if (!busy) loadFolders(); });
    el('printFileUploadCancel').addEventListener('click', () => { if (!busy) el('printFileUploadDialog').close(); });
    el('printFileUploadDialog').addEventListener('cancel', (event) => { if (busy) event.preventDefault(); });
    el('printFileUploadDialog').addEventListener('close', () => {
      const addedIds = files.filter((file) => file.state === 'queued').flatMap((file) => file.queueItemIds || []);
      files = [];
      if (!highlightUploadedPrintItems(addedIds)) returnFocus?.focus();
    });
    board.addEventListener('click', (event) => { if (event.target.closest('[data-print-file-browse]') && !busy) el('printFileDropInput').click(); });
    board.addEventListener('dragover', (event) => {
      if (!externalFiles(event)) return;
      event.preventDefault(); event.stopImmediatePropagation();
      const column = event.target.closest('[data-print-drop-stage]');
      if (column?.dataset.printDropStage === 'needs_printed') { column.classList.add('is-file-drop-target'); event.dataTransfer.dropEffect = 'copy'; }
      else event.dataTransfer.dropEffect = 'none';
    }, true);
    board.addEventListener('dragleave', (event) => {
      const column = event.target.closest('[data-print-drop-stage]');
      if (column && !(event.relatedTarget instanceof Node && column.contains(event.relatedTarget))) column.classList.remove('is-file-drop-target');
    });
    board.addEventListener('drop', (event) => {
      if (!externalFiles(event)) return;
      event.preventDefault(); event.stopImmediatePropagation();
      board.querySelectorAll('.is-file-drop-target').forEach((column) => column.classList.remove('is-file-drop-target'));
      if (event.target.closest('[data-print-drop-stage]')?.dataset.printDropStage === 'needs_printed') open(event.dataTransfer.files);
      else setStatus('Drop files onto Needs Printed to create new jobs.', 'info');
    }, true);
    for (const name of ['dragover', 'drop']) window.addEventListener(name, (event) => { if (externalFiles(event)) event.preventDefault(); });
  });
})();
