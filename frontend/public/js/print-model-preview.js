// Card previews and put-away share CPU-side meshes. Every visible canvas owns
// its renderer, so closing one view never changes another view's camera.
const PrintModelPreview = (() => {
  const maxBytes = 64 * 1024 * 1024;
  const maxEntries = 24;
  const maxAge = 5 * 60 * 1000;
  const models = new Map();
  let library;
  let putAwayViews = [];

  function loadLibrary() {
    if (!library) {
      library = Promise.all([
        import('three'),
        import('three/addons/loaders/STLLoader.js'),
        import('three/addons/controls/OrbitControls.js'),
        import('./print-preview-renderer.js?v=20261223'),
      ]).then(([THREE, { STLLoader }, { OrbitControls }, { createPrintPreviewRenderer }]) =>
        ({ THREE, STLLoader, OrbitControls, createPrintPreviewRenderer })
      ).catch(() => {
        library = null;
        throw new Error('Could not load the 3D viewer. Check your connection and retry.');
      });
    }
    return library;
  }

  async function download(key) {
    const response = await fetch(`/api/print-queue/stl/${encodeURIComponent(key)}/download?preview=1`, {
      headers: { Accept: 'application/octet-stream' },
    });
    if (response.status === 404) throw new Error('No model was found in Google Drive for this part.');
    if (!response.ok || response.redirected) throw new Error('Could not load this model from Google Drive.');
    const buffer = await response.arrayBuffer();
    const data = new DataView(buffer);
    // STLLoader trusts the binary triangle count when allocating arrays.
    const binary = buffer.byteLength >= 84 && data.getUint32(80, true) * 50 + 84 === buffer.byteLength;
    if (!binary) {
      if (buffer.byteLength >= 4 && data.getUint32(0) === 0x504b0304) {
        throw new Error('This is a 3MF file. Open the downloaded file in your slicer to inspect it.');
      }
      // The loader recognises "solid" only at byte offsets 0 through 4.
      const start = new TextDecoder().decode(new Uint8Array(buffer, 0, Math.min(buffer.byteLength, 9)));
      if (buffer.byteLength < 84 || !/^\s*solid/.test(start)) throw new Error('This file is not a readable STL.');
    }
    return {
      buffer,
      pose: response.headers.get('X-Print-Preview') === 'base-mesh' ? 'FORM base mesh'
        : response.headers.get('X-Print-Orientation-Applied') === 'true' ? 'Saved orientation' : 'File orientation',
    };
  }

  function trimCache() {
    let bytes = 0;
    for (const entry of models.values()) bytes += entry.bytes;
    for (const [key, entry] of models) {
      if (bytes <= maxBytes && models.size <= maxEntries) break;
      bytes -= entry.bytes;
      models.delete(key);
    }
  }

  function loadModel(key) {
    const shop = document.cookie?.match(/(?:^|;\s*)shop=([^;]*)/)?.[1] || '';
    const cacheKey = JSON.stringify([shop, key]);
    const existing = models.get(cacheKey);
    if (existing) {
      models.delete(cacheKey);
      if (existing.expires > Date.now()) {
        models.set(cacheKey, existing);
        return existing.pending;
      }
    }
    const entry = { bytes: 0, expires: Date.now() + maxAge };
    entry.pending = Promise.all([download(key), loadLibrary()]).then(([{ buffer, pose }, libs]) => {
      const geometry = new libs.STLLoader().parse(buffer);
      geometry.center();
      geometry.computeVertexNormals();
      geometry.computeBoundingSphere();
      if (!Number.isFinite(geometry.boundingSphere.radius) || geometry.boundingSphere.radius <= 0) {
        throw new Error('No visible triangles found in this model.');
      }
      entry.bytes = Object.values(geometry.attributes).reduce((sum, attr) => sum + attr.array.byteLength, 0);
      if (entry.bytes > maxBytes && models.get(cacheKey) === entry) models.delete(cacheKey);
      trimCache();
      return { geometry, pose, libs };
    }).catch(error => {
      if (models.get(cacheKey) === entry) models.delete(cacheKey);
      throw error;
    });
    models.set(cacheKey, entry);
    trimCache();
    return entry.pending;
  }

  function mount(key, canvas, status, reset, retry) {
    let renderer;
    let closed = false;
    status.textContent = 'Loading preview…';
    status.dataset.type = 'loading';
    canvas.hidden = true;
    if (reset) reset.disabled = true;
    if (retry) retry.hidden = true;
    loadModel(key).then(({ geometry, pose, libs }) => {
      if (closed || !canvas.isConnected) return;
      canvas.hidden = false;
      renderer = libs.createPrintPreviewRenderer({ ...libs, canvas, geometry });
      if (reset) reset.disabled = false;
      status.textContent = `${pose} · Drag to rotate · Pinch or scroll to zoom`;
      status.dataset.type = 'ready';
    }).catch(error => {
      if (closed || !canvas.isConnected) return;
      canvas.hidden = true;
      status.textContent = error.message || 'Preview unavailable.';
      status.dataset.type = 'error';
      if (retry) retry.hidden = false;
    });
    return {
      reset() { renderer?.reset(); },
      destroy() { closed = true; renderer?.destroy(); },
    };
  }

  function open(button) {
    // Keep a snapshot of this card's options. The board replaces its cards
    // on each poll, but the operator can keep inspecting this part.
    const card = button.closest('.print-queue-card');
    const main = card?.querySelector('.print-queue-card__foot [data-print-preview]') || button;
    const parts = new Map([[main.dataset.printPreview, main.dataset.previewLabel]]);
    for (const node of card?.querySelectorAll('[data-print-preview]') || []) {
      parts.set(node.dataset.printPreview, node.dataset.previewLabel);
    }
    const dialog = document.createElement('dialog');
    dialog.className = 'print-model-dialog';
    dialog.setAttribute('aria-label', '3D part preview');
    dialog.innerHTML = `
      <div class="print-model-panel">
        <header>
          <div>
            <span>3D preview</span>
            <h2></h2>
            <select aria-label="Part to preview"></select>
          </div>
          <button type="button" data-close autofocus>Close</button>
        </header>
        <div class="print-model-stage"></div>
        <footer>
          <p role="status"></p>
          <button type="button" data-retry hidden>Retry</button>
          <button type="button" data-reset disabled>Reset view</button>
        </footer>
      </div>`;
    const select = dialog.querySelector('select');
    const title = dialog.querySelector('h2');
    const stage = dialog.querySelector('.print-model-stage');
    const status = dialog.querySelector('[role=status]');
    const reset = dialog.querySelector('[data-reset]');
    const retry = dialog.querySelector('[data-retry]');
    select.hidden = parts.size === 1;
    title.hidden = !select.hidden;
    for (const [key, label] of parts) select.add(new Option(label, key));
    select.value = button.dataset.printPreview;

    let view;
    function showSelected() {
      view?.destroy();
      const canvas = document.createElement('canvas');
      const label = parts.get(select.value);
      title.textContent = label;
      canvas.setAttribute('aria-label', `3D model of ${label}`);
      stage.replaceChildren(canvas);
      view = mount(select.value, canvas, status, reset, retry);
    }
    select.addEventListener('change', showSelected);
    retry.addEventListener('click', showSelected);
    reset.addEventListener('click', () => view.reset());
    dialog.querySelector('[data-close]').addEventListener('click', () => dialog.close());
    dialog.addEventListener('click', event => { if (event.target === dialog) dialog.close(); });
    dialog.addEventListener('close', () => {
      view?.destroy();
      dialog.remove();
    }, { once: true });
    document.body.append(dialog);
    dialog.showModal();
    showSelected();
  }

  function clearPutAway() {
    putAwayViews.forEach(view => view.destroy());
    putAwayViews = [];
  }

  function showPutAway(container) {
    clearPutAway();
    for (const part of container.querySelectorAll('[data-stl-preview-sku]')) {
      putAwayViews.push(mount(part.dataset.stlPreviewSku.trim().toUpperCase(),
        part.querySelector('canvas'), part.querySelector('.print-stl-preview__status')));
    }
  }

  document.addEventListener('click', event => {
    const button = event.target.closest('[data-print-preview]');
    if (button) open(button);
    if (event.target.closest('#printQueueRefreshBtn')) models.clear();
  });
  window.addEventListener('storage', event => {
    if (event.key === 'printModelOrientationUpdatedAt') models.clear();
  });
  window.addEventListener('pagehide', () => models.clear());

  return { showPutAway, clearPutAway };
})();
