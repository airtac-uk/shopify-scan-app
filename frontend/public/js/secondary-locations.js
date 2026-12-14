(() => {
  const LOCATION_FORMAT_HELP = 'Start the location with a letter and use at least three groups of letters or digits separated by dashes, e.g. A-12-B or AB-1234-CD.';
  const normalizeLocation = (value) => String(value || '').trim().toUpperCase().replace(/\s*[-\u2010-\u2015\u2212]\s*/g, '-');
  const isValidLocation = (value) => value.length <= 120 && /^[A-Z][A-Z0-9]*(?:-[A-Z0-9]+){2,}$/.test(value);
  function prepareLocationInput(input) {
    input.setAttribute('autocapitalize', 'characters');
    input.setAttribute('spellcheck', 'false');
    input.setAttribute('pattern', '[A-Z][A-Z0-9]*(?:-[A-Z0-9]+){2,}');
    input.title = LOCATION_FORMAT_HELP;
    input.placeholder = 'e.g. A-12-B or AB-1234-CD';
    input.addEventListener('input', () => {
      const start = input.selectionStart, end = input.selectionEnd;
      input.value = input.value.toUpperCase();
      input.setSelectionRange(start, end);
      input.removeAttribute('aria-invalid');
    });
    input.addEventListener('blur', () => { input.value = normalizeLocation(input.value); });
  }
  const escape = (value) => String(value || '').replace(/[&<>"']/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[char]));
  async function request(url, body) {
    const response = await fetch(url, body === undefined ? { cache: 'no-store' } : {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    });
    const data = await response.json();
    if (!response.ok || !data.success) { const error = new Error(data.error || 'Could not update secondary location.'); error.status = response.status; throw error; }
    return data;
  }
  const endpoint = (sku) => `/api/parts/${encodeURIComponent(sku)}/secondary-location`;
  const read = async (sku) => (await request(endpoint(sku))).secondaryLocation;
  const changed = (state) => window.dispatchEvent(new CustomEvent('secondary-location-updated', { detail: state }));
  async function getStates(skus) {
    return (await request('/api/secondary-locations/check-required', { skus })).secondaryLocations || [];
  }
  function openDialog(title, content) {
    const dialog = document.createElement('dialog');
    dialog.className = 'secondary-location-dialog';
    dialog.setAttribute('aria-labelledby', 'secondaryLocationDialogTitle');
    dialog.innerHTML = `<h2 id="secondaryLocationDialogTitle">${escape(title)}</h2>${content}<p class="secondary-location-progress" role="status" hidden>Saving…</p><p class="secondary-location-error" role="alert"></p>`;
    document.body.appendChild(dialog);
    dialog.showModal();
    return dialog;
  }
  function checkLocation(initial, orderNumber) {
    let state = initial;
    let busy = false;
    const dialog = openDialog('Check secondary location', `
      <p class="secondary-location-part"></p><p class="secondary-location-address"></p><p class="secondary-location-help"></p>
      <label class="secondary-location-empty"><input type="checkbox" /> This overstock location is now empty</label>
      <p class="secondary-location-empty-help">Tick only if all remaining stock has been moved to the main location, or you have confirmed there is no stock left here.</p>
      <div class="secondary-location-actions"><button type="button" data-action="cancel">Cancel</button>
      <button type="button" data-action="missing">Not found — request parts</button><button type="button" data-action="found">Found the parts</button></div>`);
    const empty = dialog.querySelector('input');
    const error = dialog.querySelector('[role="alert"]');
    function render() {
      dialog.querySelector('.secondary-location-part').textContent = `${state.sku} · Main location: ${state.primaryLocation || 'Not set'}`;
      dialog.querySelector('.secondary-location-address').textContent = state.location || 'Secondary location has been cleared';
      dialog.querySelector('.secondary-location-help').textContent = state.isOverstock
        ? 'Check this location before requesting more parts. Finding parts does not clear the overstock location unless you confirm it is empty.'
        : 'This is a permanent secondary location. It will stay recorded whether or not you find parts.';
      dialog.querySelector('.secondary-location-empty').hidden = !state.isOverstock || !state.location;
      dialog.querySelector('.secondary-location-empty-help').hidden = !state.isOverstock || !state.location;
      dialog.querySelector('[data-action="found"]').hidden = !state.location;
      empty.checked = false;
    }
    render();
    return new Promise((resolve) => {
      let result = { cancelled: true };
      dialog.addEventListener('cancel', (event) => { if (busy) event.preventDefault(); });
      dialog.addEventListener('close', () => { dialog.remove(); resolve(result); }, { once: true });
      dialog.addEventListener('click', async (event) => {
        const action = event.target.closest('[data-action]')?.dataset.action;
        if (!action || busy) return;
        if (action === 'cancel') { dialog.close(); return; }
        busy = true;
        dialog.querySelector('.secondary-location-progress').hidden = false;
        dialog.querySelectorAll('button').forEach((button) => { button.disabled = true; });
        error.textContent = '';
        try {
          const outcome = action === 'found' ? 'found' : 'not_found';
          if (state.location) {
            const data = await request(`${endpoint(state.sku)}/check`, { token: state.token, outcome,
              clear: state.isOverstock && empty.checked, orderNumber });
            changed(data.secondaryLocation);
            if (empty.checked && data.secondaryLocation.syncError) window.alert(`Stock check saved. ${data.secondaryLocation.syncError}${data.secondaryLocation.syncPending ? ' The app will retry syncing to the sheet.' : ''}`);
          }
          result = { cancelled: false, found: outcome === 'found', sku: state.sku };
          dialog.close();
        } catch (err) {
          if (err.status === 409) {
            try { state = await read(state.sku); render(); } catch (_) { /* Keep the error visible. */ }
          }
          error.textContent = err.message;
        } finally {
          busy = false;
          dialog.querySelector('.secondary-location-progress').hidden = true;
          dialog.querySelectorAll('button').forEach((button) => { button.disabled = false; });
        }
      });
    });
  }
  async function checkRequests(items, { orderNumber = '' } = {}) {
    const states = await getStates(items.map((item) => item.sku));
    const found = [];
    for (const state of states.filter((entry) => entry.location)) {
      const result = await checkLocation(state, orderNumber);
      if (result.cancelled) return { cancelled: true, found };
      if (result.found) found.push(result.sku);
    }
    return { cancelled: false, found };
  }
  async function edit(sku) {
    let state = await read(sku);
    let busy = false;
    const dialog = openDialog(`Secondary location · ${sku}`, `
      <p>${escape(state.isOverstock ? 'Adapter/SLS overstock location. Clear it only when the location is empty.' : 'Permanent secondary location. Stock checks will keep this location recorded.')}</p>
      <label>Location<input type="text" maxlength="120" autocomplete="off" /><small>Start with a letter; use letters/digits in at least three dash-separated groups.</small></label>
      <div class="secondary-location-actions"><button type="button" data-action="cancel">Cancel</button>
      ${state.isOverstock && state.location ? '<button type="button" data-action="clear">Clear empty overstock</button>' : ''}
      <button type="button" data-action="save">Save location</button></div>`);
    const input = dialog.querySelector('input'); input.value = state.location; prepareLocationInput(input); input.focus();
    const error = dialog.querySelector('[role="alert"]');
    return new Promise((resolve) => {
      let result = null;
      dialog.addEventListener('cancel', (event) => { if (busy) event.preventDefault(); });
      dialog.addEventListener('close', () => { dialog.remove(); resolve(result); }, { once: true });
      dialog.addEventListener('click', async (event) => {
        const action = event.target.closest('[data-action]')?.dataset.action;
        if (!action || busy) return;
        if (action === 'cancel') { dialog.close(); return; }
        if (action === 'save' && !input.value.trim()) { error.textContent = 'Enter a location, or use Clear empty overstock.'; return; }
        if (action === 'save') {
          input.value = normalizeLocation(input.value);
          if (!isValidLocation(input.value)) { error.textContent = LOCATION_FORMAT_HELP; input.setAttribute('aria-invalid', 'true'); input.focus(); return; }
        }
        busy = true;
        dialog.querySelector('.secondary-location-progress').hidden = false;
        dialog.querySelectorAll('button').forEach((button) => { button.disabled = true; });
        try {
          const data = await request(endpoint(sku), { token: state.token, location: action === 'clear' ? '' : input.value.trim() });
          result = data.secondaryLocation; changed(result);
          if (result.syncError) window.alert(`Location saved in the app. ${result.syncError}${result.syncPending ? ' Syncing to the sheet will be retried.' : ''}`);
          dialog.close();
        } catch (err) {
          if (err.status === 409) {
            try { state = await read(sku); input.value = state.location; } catch (_) { /* Keep the error visible. */ }
          }
          error.textContent = err.message;
        } finally {
          busy = false; dialog.querySelector('.secondary-location-progress').hidden = true;
          dialog.querySelectorAll('button').forEach((button) => { button.disabled = false; });
        }
      });
    });
  }
  window.SecondaryLocations = { read, getStates, checkRequests, edit, normalizeLocation, isValidLocation, prepareLocationInput, LOCATION_FORMAT_HELP };
})();
