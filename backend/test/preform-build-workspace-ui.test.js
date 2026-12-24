const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const clone = value => JSON.parse(JSON.stringify(value));
const project = id => ({ id, revision: 2, createdAt: '2026-12-14T12:00:00Z',
  reviewDownloadUrl: `/api/preform-projects/${id}/review`, hasIssues: false,
  reviewStatus: { level: 'ok', issues: [], message: 'Verified.' },
  builds: [{ key: `${id}-scene`, index: 1, count: 1, parts: [], previews: {},
    readiness: { eligible: true, heightRatio: .95, density: .3 } }],
});

function fixture({ stored = new Map() } = {}) {
  const elements = new Map(), calls = [];
  const element = id => {
    if (!elements.has(id)) {
      const listeners = new Map();
      elements.set(id, { hidden: false, disabled: false, textContent: '', innerHTML: '', value: '', dataset: {}, style: {}, attributes: {},
        classList: { toggle() {} }, addEventListener(type, listener) { if (!listeners.has(type)) listeners.set(type, new Set()); listeners.get(type).add(listener); },
        removeEventListener(type, listener) { listeners.get(type)?.delete(listener); },
        emit(type, event = {}) { for (const listener of [...listeners.get(type) || []]) listener({ preventDefault() {}, ...event }); },
        showModal() { this.open = true; }, close() { this.open = false; },
        setAttribute(name, value) { this.attributes[name] = value; }, getAttribute(name) { return this.attributes[name] || null; } });
    }
    return elements.get(id);
  };
  const state = { projects: [], requirements: [], postData: { success: true, project: project('new-project') }, postError: null,
    watched: [], monitorOptions: null, clears: 0, recoveries: {},
    preflight: { fingerprint: 'checked-files', missingFiles: [], orientationRequired: [] },
    componentReview: { quantitySelectionVersion: 1, fingerprint: 'checked-components', groups: [], componentCount: 0, componentQuantity: 0 },
    componentError: null, incoming: [], stockItems: [], confirm: false, confirmations: [] };
  const location = { origin: 'http://workspace.fixture', href: 'http://workspace.fixture/print_build.html', search: '' };
  const context = vm.createContext({ console, URL, URLSearchParams, Map, Set,
    document: { body: { dataset: {} }, hidden: false, getElementById: element, querySelectorAll: () => [], addEventListener() {} },
    window: { location, history: { replaceState(_state, _title, url) { location.href = String(url); location.search = new URL(url).search; } },
      localStorage: { getItem: key => stored.get(key), setItem: (key, value) => stored.set(key, value) },
      sessionStorage: { getItem: key => stored.get(key), setItem: (key, value) => stored.set(key, value), removeItem: key => stored.delete(key) },
      createPreformTaskMonitor: options => { state.monitorOptions = options; return { active: false,
        discover() {}, watch: async task => state.watched.push(clone(task)) }; },
      setTimeout() {}, confirm: text => { state.confirmations.push(text); return state.confirm; },
    },
    fetch: async (url, options = {}) => {
      calls.push({ url, options });
      let data;
      let ok = true;
      if (url.endsWith('/preform-components')) { ok = !state.componentError; data = state.componentError
        ? { success: false, ...state.componentError } : { success: true, componentReview: state.componentReview }; }
      else if (url.endsWith('/preform-preflight')) data = { success: true, preflight: state.preflight };
      else if (url.endsWith('/orientation-requests/clear-unused')) {
        state.clears += 1; data = { success: true, removedCount: 1, requirements: state.requirements };
      } else if (url.endsWith('/orientation-requests')) data = { success: true, requirements: state.requirements };
      else if (options.method === 'POST') { ok = !state.postError; data = state.postError ? { success: false, ...state.postError } : state.postData; }
      else if (url === '/api/preform-projects') data = { success: true, projects: state.projects };
      else if (url.includes('/recovery')) data = { success: true, revision: 2,
        recovery: state.recoveries[url.split('/')[3]] || { entries: [] } };
      else if (url.startsWith('/api/preform-projects/')) data = { success: true, project: project(url.split('/').at(-1)) };
      else if (url.startsWith('/api/print-queue?')) data = { success: true, items: state.incoming };
      else if (url === '/api/print-catalog?queue=sls') data = { success: true, items: state.stockItems };
      else data = { success: true, items: [] };
      return { ok, json: async () => clone(data) };
    },
  });
  vm.runInContext(fs.readFileSync(path.join(__dirname, '../../frontend/public/js/print-build.js'), 'utf8'), context);
  const run = code => vm.runInContext(code, context);
  return { state, calls, stored, element, run, context, location };
}

test('build top-ups offer the exact prototype even if its catalogue namesake is rework', async () => {
  const f = fixture();
  const upload = { sourceType: 'custom', sku: 'REWORK', customFileName: 'REWORK.stl', quantity: 3,
    isRework: true, stageKey: 'needs_printed', childItems: [{ sku: 'OLD', quantity: 20, isRework: true }] };
  f.state.incoming = [{ ...upload, id: 1 }, { ...upload, id: 2, sourceType: 'catalog' },
    { ...upload, id: 3, customFileName: 'manual.STEP' }, { ...upload, id: 4, savedBuild: { projectId: 'other' } }];
  await f.run('fetchIncomingJobs()');
  assert.deepEqual(clone(f.run('[...selectedIncoming]')), [1]);
  assert.match(f.element('buildIncomingJobs').innerHTML, /REWORK\.stl × 3/);
  assert.doesNotMatch(f.element('buildIncomingJobs').innerHTML, /OLD|manual.STEP/);
});

test('overstock search omits no-file assemblies while retaining their printable catalogue parts', async () => {
  const f = fixture();
  f.state.stockItems = [
    { sku: 'ASSEMBLY', title: 'Assembly', typeRaw: 'ADAPTER', requiresModelFile: false },
    { sku: 'ASSEMBLY-LIPS', title: 'Feed lips', typeRaw: 'SLS', requiresModelFile: true },
    { sku: 'ASSEMBLY-OLD', title: 'Historical hidden assembly', typeRaw: 'SLS', hideOwnPickRow: true },
    { sku: 'ASSEMBLY-REWORK', title: 'Rework part', typeRaw: 'SLS', isRework: true },
  ];
  await f.run('loadStockCatalog()');
  f.element('buildStockSearch').value = 'ASSEMBLY'; f.run('renderStockSearch()');
  assert.deepEqual(clone(f.run('stockMatches.map(item=>item.sku)')), ['ASSEMBLY-LIPS']);
  assert.doesNotMatch(f.element('buildStockMatches').innerHTML, /data-stock-sku="ASSEMBLY"/);
  assert.equal(f.state.stockItems.length, 4, 'filtering overstock choices does not edit the general catalogue');
  assert.ok(f.calls.every(call => !call.options.method || call.options.method === 'GET'));
});

const componentKey = (id = 9, child = 0, sku = 'SHIM') => JSON.stringify([id, child, sku]);
const componentReview = (fingerprint = 'chosen-snapshot') => ({ quantitySelectionVersion: 1, fingerprint, componentCount: 2, componentQuantity: 7,
  groups: [{ sku: 'PARENT<&', title: 'Parent adapter', quantity: 2, queueItemIds: [9, 10],
    primaryLocation: 'A-01-A', secondaryLocation: 'O-02-B', isOverstock: true, hasSecondaryLocation: true,
    parts: [{ key: componentKey(), sku: 'SHIM', title: 'Small shim', quantity: 3,
      primaryLocation: 'B-02-C', secondaryLocation: 'S-03-D', isOverstock: true, hasSecondaryLocation: true },
    { key: componentKey(10), sku: 'SHIM', title: 'Same SKU, separate queue request', quantity: 4,
      primaryLocation: 'C-03-D', secondaryLocation: 'SPARE<&', isOverstock: false, hasSecondaryLocation: true }] }] });
const nextTurn = () => new Promise(resolve => setImmediate(resolve));
const chooseComponent = (f, key, checked = true) => f.element('buildComponentsGroups').emit('change', {
  target: { dataset: { buildComponentKey: key }, checked },
});
const selectedComponentKeys = (f, operation = 'prepare') => JSON.parse(f.stored.get(`slsBuilds.componentSelection.${operation}.v3`)).selectedKeys;
const setComponentQuantity = (f, key, value) => f.element('buildComponentsGroups').emit('input', {
  target: { dataset: { buildComponentQuantity: key }, value: String(value) },
});

test('per-entry print quantities are bounded by required amounts and the same partial receipt reaches preflight and preparation', async () => {
  const f = fixture(); f.state.componentReview = componentReview();
  const pending = f.run('prepareSlsBuilds()'); await nextTurn();
  const html = f.element('buildComponentsGroups').innerHTML;
  assert.match(html, /<label class="build-component-row__choice"[^>]*>[\s\S]*?<\/label>\s*<label class="build-component-row__quantity"/,
    'quantity controls are outside the checkbox label');
  assert.match(html, /id="buildComponentQuantity-0"[^>]*type="number"[^>]*min="0"[^>]*max="3"[^>]*step="1"/);
  assert.match(html, /id="buildComponentQuantity-0"[^>]*aria-label="Print quantity for SHIM"/);
  assert.match(html, /id="buildComponentRequired-0">Required: 3/);
  setComponentQuantity(f, componentKey(), 1);
  assert.equal(f.element('buildComponentCheck-0').checked, true);
  assert.match(f.element('buildComponentsSummary').textContent, /2 of 2.*5 parts/);
  f.element('buildComponentsContinue').emit('click'); await pending;
  const expected = { fingerprint: 'chosen-snapshot', selectedKeys: [componentKey(), componentKey(10)],
    quantities: [{ key: componentKey(), quantity: 1 }, { key: componentKey(10), quantity: 4 }] };
  for (const endpoint of ['/preform-preflight', '/preform-build']) {
    assert.deepEqual(JSON.parse(f.calls.find(call => call.url.endsWith(endpoint)).options.body).componentSelection, expected,
      'different instances of the same sub-SKU retain their own chosen quantities');
  }
});

test('zero unchecks a child and checking it restores its previous positive quantity or its full required amount', async () => {
  const f = fixture(); f.state.componentReview = componentReview();
  const pending = f.run('prepareSlsBuilds()'); await nextTurn();
  chooseComponent(f, componentKey());
  assert.equal(f.element('buildComponentQuantity-0').value, '3', 'first check uses the full required amount');
  setComponentQuantity(f, componentKey(), 2); chooseComponent(f, componentKey(), false);
  assert.equal(f.element('buildComponentQuantity-0').value, '0');
  chooseComponent(f, componentKey()); assert.equal(f.element('buildComponentQuantity-0').value, '2');
  setComponentQuantity(f, componentKey(), 0);
  assert.equal(f.element('buildComponentCheck-0').checked, false);
  chooseComponent(f, componentKey()); assert.equal(f.element('buildComponentQuantity-0').value, '2');
  setComponentQuantity(f, componentKey(), 0); setComponentQuantity(f, componentKey(10), 0);
  assert.equal(f.element('buildComponentsContinue').textContent, 'Continue without sub-parts');
  f.element('buildComponentsContinue').emit('click'); await pending;
  assert.deepEqual(JSON.parse(f.calls.find(call => call.url.endsWith('/preform-build')).options.body).componentSelection.selectedKeys, []);
});

test('invalid child quantities remain visible, disable Continue and cannot start a file check through a synthetic click', async () => {
  const f = fixture(); f.state.componentReview = componentReview();
  const pending = f.run('prepareSlsBuilds()'); await nextTurn();
  for (const value of ['', '-1', '1.5', '4', 'Infinity', '9007199254740992']) {
    setComponentQuantity(f, componentKey(), value);
    assert.equal(f.element('buildComponentQuantity-0').value, value, 'does not silently replace an invalid value');
    assert.equal(f.element('buildComponentQuantity-0').attributes['aria-invalid'], 'true');
    assert.equal(f.element('buildComponentError-0').hidden, false);
    assert.equal(f.element('buildComponentsContinue').disabled, true);
    f.element('buildComponentsContinue').emit('click'); await nextTurn();
    assert.equal(f.element('buildComponentsDialog').open, true);
    assert.equal(f.calls.some(call => call.url.endsWith('/preform-preflight') || call.url.endsWith('/preform-build')), false);
  }
  setComponentQuantity(f, componentKey(), 2);
  assert.equal(f.element('buildComponentsContinue').disabled, false);
  assert.equal(f.element('buildComponentError-0').hidden, true);
  f.element('buildComponentsContinue').emit('click'); await pending;
  const selection = JSON.parse(f.calls.find(call => call.url.endsWith('/preform-build')).options.body).componentSelection;
  assert.equal(selection.quantities.find(entry => entry.key === componentKey()).quantity, 2);
});

test('saved per-job suggestions override stock defaults but are not copied to a new queue instance of the same SKU', async () => {
  const f = fixture(); f.state.componentReview = componentReview();
  f.state.componentReview.groups[0].parts[0].suggestedQuantity = 1;
  f.state.componentReview.groups[0].parts[1].suggestedQuantity = 0;
  const pending = f.run('prepareSlsBuilds()'); await nextTurn();
  assert.equal(f.element('buildComponentCheck-0').checked, true, 'an explicit saved overstock choice is kept');
  assert.equal(f.element('buildComponentQuantity-0').value, '1');
  assert.equal(f.element('buildComponentCheck-1').checked, false, 'an explicit saved zero is kept');
  assert.equal(f.element('buildComponentQuantity-1').value, '0');
  f.element('buildComponentsDialog').emit('cancel'); await pending;
  const next = fixture({ stored: f.stored }); next.state.componentReview = componentReview('another-queue-instance');
  next.state.componentReview.groups[0].parts = [{ key: componentKey(99), sku: 'SHIM', title: 'New request', quantity: 4,
    primaryLocation: 'A-01-A', secondaryLocation: '', isOverstock: false }];
  const fresh = next.run('prepareSlsBuilds()'); await nextTurn();
  assert.equal(next.element('buildComponentQuantity-0').value, '4', 'fresh queue instance uses its own required quantity');
  assert.deepEqual(selectedComponentKeys(next), [componentKey(99)]);
  next.element('buildComponentsDialog').emit('cancel'); await fresh;
});

test('partial quantities survive orientation refresh and changed snapshots use current per-job suggestions', async () => {
  const first = fixture(); first.state.componentReview = componentReview(); first.state.preflight.orientationRequired = [{ sku: 'SHIM' }];
  const pending = first.run('prepareSlsBuilds()'); await nextTurn();
  setComponentQuantity(first, componentKey(), 2); setComponentQuantity(first, componentKey(10), 0);
  first.element('buildComponentsContinue').emit('click'); await pending;
  const saved = JSON.parse(first.stored.get('slsBuilds.componentSelection.prepare.v3'));
  assert.deepEqual(saved.quantities, [{ key: componentKey(), quantity: 2 }]);
  for (const changed of [false, true]) {
    const restored = fixture({ stored: new Map(first.stored) }); restored.state.componentReview = componentReview(changed ? 'changed-request' : 'chosen-snapshot');
    if (changed) {
      restored.state.componentReview.groups[0].parts[0].suggestedQuantity = 1;
      restored.state.componentReview.groups[0].parts[1].suggestedQuantity = 0;
    }
    const retry = restored.run('prepareSlsBuilds()'); await nextTurn();
    assert.equal(restored.element('buildComponentQuantity-0').value, changed ? '1' : '2');
    assert.equal(restored.element('buildComponentQuantity-1').value, '0');
    restored.element('buildComponentsContinue').emit('click'); await retry;
    assert.deepEqual(JSON.parse(restored.calls.find(call => call.url.endsWith('/preform-build')).options.body).componentSelection.quantities,
      [{ key: componentKey(), quantity: changed ? 1 : 2 }]);
  }
});

test('sub-part choices precede all file checks and show grouped parent and child stock locations', async () => {
  const f = fixture(); f.state.componentReview = componentReview();
  const pending = f.run('prepareSlsBuilds()'); await nextTurn();
  assert.equal(f.element('buildComponentsDialog').open, true); assert.equal(f.run('buildBusy'), true);
  assert.deepEqual(f.calls.filter(call => call.options.method === 'POST').map(call => call.url), ['/api/print-queue/preform-components']);
  assert.deepEqual(JSON.parse(f.calls[0].options.body), { operation: 'prepare' });
  const html = f.element('buildComponentsGroups').innerHTML;
  assert.match(html, /<fieldset[^>]*>[\s\S]*<legend><strong>PARENT&lt;&amp;<\/strong><span> × 2/);
  assert.match(html, /Main: A-01-A · Overstock: O-02-B/);
  assert.match(html, /Main: B-02-C · Overstock: S-03-D/);
  assert.match(html, /Main: C-03-D · Secondary: SPARE&lt;&amp;/);
  assert.equal((html.match(/data-build-component-key=/g) || []).length, 2, 'only source children get checkboxes');
  const inputs = html.match(/<input\b[^>]*data-build-component-key[^>]*>/g);
  assert.doesNotMatch(inputs[0], /\bchecked\b/, 'child with overstock is initially unchecked');
  assert.match(inputs[1], /\bchecked\b/, 'a permanent secondary location does not imply overstock');
  assert.equal(f.element('buildComponentsChanged').hidden, true);
  assert.equal(f.element('buildComponentsContinue').textContent, 'Continue with 4 sub-parts');
  chooseComponent(f, componentKey()); chooseComponent(f, componentKey(10), false);
  assert.match(f.element('buildComponentsSummary').textContent, /1 of 2.*3 parts/);
  f.element('buildComponentsContinue').emit('click'); await pending;
  const selection = { fingerprint: 'chosen-snapshot', selectedKeys: [componentKey()] };
  for (const endpoint of ['/preform-preflight', '/preform-build']) {
    assert.deepEqual(JSON.parse(f.calls.find(call => call.url.endsWith(endpoint)).options.body).componentSelection, selection);
  }
  assert.equal(f.element('buildComponentsDialog').open, false);
  assert.equal(f.stored.has('slsBuilds.componentSelection.prepare.v3'), false, 'successful build clears its draft');
});

test('fresh child defaults exclude only their own nonempty overstock location and ignore old unchecked drafts', async () => {
  const f = fixture(), review = componentReview();
  const cases = [
    { sku: 'OVERSTOCK', isOverstock: true, secondaryLocation: 'O-01-A', expected: false },
    { sku: 'EMPTY-OVERSTOCK', isOverstock: true, secondaryLocation: '', expected: true },
    { sku: 'NO-SECONDARY', isOverstock: false, secondaryLocation: '', expected: true },
    { sku: 'PERMANENT-SECONDARY', isOverstock: false, secondaryLocation: 'S-01-A', expected: true },
    { sku: 'WHITESPACE-ONLY', isOverstock: true, secondaryLocation: '   ', expected: true },
  ];
  review.groups[0].parts = cases.map((part, index) => ({ ...part, quantity: 1, key: componentKey(9, index, part.sku) }));
  review.componentCount = cases.length; review.componentQuantity = cases.length;
  f.state.componentReview = review;
  f.stored.set('slsBuilds.componentSelection.prepare.v1', JSON.stringify({ scope: { operation: 'prepare' },
    fingerprint: review.fingerprint, selectedKeys: [] }));
  const pending = f.run('prepareSlsBuilds()'); await nextTurn();
  assert.equal(review.groups[0].isOverstock, true, 'parent overstock must not uncheck unrelated child entries');
  assert.deepEqual(selectedComponentKeys(f), review.groups[0].parts.filter((_, index) => cases[index].expected).map(part => part.key));
  const inputs = f.element('buildComponentsGroups').innerHTML.match(/<input\b[^>]*data-build-component-key[^>]*>/g);
  inputs.forEach((input, index) => assert.equal(/\bchecked\b/.test(input), cases[index].expected, cases[index].sku));
  f.element('buildComponentsContinue').emit('click'); await pending;
  assert.deepEqual(JSON.parse(f.calls.find(call => call.url.endsWith('/preform-build')).options.body).componentSelection.selectedKeys,
    review.groups[0].parts.filter((_, index) => cases[index].expected).map(part => part.key));
});

test('cancelling sub-parts or explicitly clearing every choice never silently selects children', async () => {
  for (const cancel of [true, false]) {
    const f = fixture(); f.state.componentReview = componentReview();
    f.run(`savedProject = ${JSON.stringify(project('old-project'))}; activeBuildKey = 'old-project-scene';`);
    const pending = f.run('prepareSlsBuilds()'); await nextTurn();
    if (cancel) f.element('buildComponentsDialog').emit('cancel');
    else { chooseComponent(f, componentKey(10), false); f.element('buildComponentsContinue').emit('click'); }
    await pending;
    if (cancel) {
      assert.equal(f.calls.some(call => call.url.endsWith('/preform-preflight') || call.url.endsWith('/preform-build')), false);
      assert.equal(f.run('savedProject.id'), 'old-project');
      assert.match(f.element('buildStatus').textContent, /cancelled.*No file checks or PreForm/);
    } else assert.deepEqual(JSON.parse(f.calls.find(call => call.url.endsWith('/preform-build')).options.body).componentSelection.selectedKeys, []);
    assert.equal(f.run('buildBusy'), false);
  }
});

test('orientation round trips restore checked sub-parts only for the identical fresh review snapshot', async () => {
  const first = fixture(); first.state.componentReview = componentReview();
  first.state.preflight.orientationRequired = [{ sku: 'SHIM' }];
  const pending = first.run('prepareSlsBuilds()'); await nextTurn();
  chooseComponent(first, componentKey()); chooseComponent(first, componentKey(10), false);
  first.element('buildComponentsContinue').emit('click'); await pending;
  assert.match(first.location.href, /print_config\.html.*walkthrough=urgent/);
  assert.equal(first.calls.some(call => call.url.endsWith('/preform-build')), false);
  for (const changed of [false, true]) {
    const restored = fixture({ stored: new Map(first.stored) });
    restored.state.componentReview = componentReview(changed ? 'changed-quantity-or-location' : 'chosen-snapshot');
    const retry = restored.run('prepareSlsBuilds()'); await nextTurn();
    const html = restored.element('buildComponentsGroups').innerHTML;
    assert.equal((html.match(/\bchecked\b/g) || []).length, 1);
    assert.deepEqual(selectedComponentKeys(restored), changed ? [componentKey(10)] : [componentKey()],
      'same snapshot keeps explicit opt-in/out choices; a changed snapshot resets to stock-aware defaults');
    assert.equal(restored.element('buildComponentsChanged').hidden, !changed);
    restored.element('buildComponentsContinue').emit('click'); await retry;
    assert.deepEqual(JSON.parse(restored.calls.find(call => call.url.endsWith('/preform-build')).options.body).componentSelection,
      { fingerprint: changed ? 'changed-quantity-or-location' : 'chosen-snapshot', selectedKeys: changed ? [componentKey(10)] : [componentKey()] });
  }
});

test('incoming top-ups review only the selected jobs and keep their selection through orientation and refresh', async () => {
  const first = fixture(); first.state.componentReview = componentReview();
  first.state.preflight.orientationRequired = [{ sku: 'SHIM' }];
  first.run(`savedProject = ${JSON.stringify(project('top-up'))}; activeBuildKey = 'top-up-scene';`);
  const pending = first.run('actOnBuild("fill_queue", {queueItemIds:[9]})'); await nextTurn();
  const scope = { operation: 'fill_queue', projectId: 'top-up', revision: 2, sceneKey: 'top-up-scene', queueItemIds: [9] };
  assert.deepEqual(JSON.parse(first.calls[0].options.body), scope);
  chooseComponent(first, componentKey()); chooseComponent(first, componentKey(10), false);
  first.element('buildComponentsContinue').emit('click'); await pending;
  assert.equal(first.calls.some(call => call.url.endsWith('/actions')), false);
  const restored = fixture({ stored: first.stored }); restored.state.componentReview = componentReview();
  restored.state.incoming = [9, 10].map(id => ({ id, sku: 'PARENT', stageKey: 'needs_printed', quantity: 2, childItems: [] }));
  restored.run(`savedProject = ${JSON.stringify(project('top-up'))}; activeBuildKey = 'top-up-scene';`);
  await restored.run('fetchIncomingJobs()');
  assert.deepEqual(JSON.parse(restored.run('JSON.stringify([...selectedIncoming])')), [9], 'does not replace the reviewed subset with all incoming jobs');
  const retry = restored.run('actOnBuild("fill_queue", {queueItemIds:[...selectedIncoming]})'); await nextTurn();
  assert.match(restored.element('buildComponentsGroups').innerHTML, /\bchecked\b/);
  restored.element('buildComponentsContinue').emit('click'); await retry;
  const selection = { fingerprint: 'chosen-snapshot', selectedKeys: [componentKey()] };
  assert.deepEqual(JSON.parse(restored.calls.find(call => call.url.endsWith('/preform-preflight')).options.body), { ...scope, componentSelection: selection });
  assert.deepEqual(JSON.parse(restored.calls.find(call => call.url.endsWith('/actions')).options.body).componentSelection, selection);
  assert.equal(restored.stored.has('slsBuilds.componentSelection.fill_queue.v3'), false);
});

test('draft choices cannot cross project scopes even when source keys and fingerprints happen to match', async () => {
  const f = fixture(); f.state.componentReview = componentReview();
  const draft = { scope: { operation: 'fill_queue', projectId: 'another', revision: 2, sceneKey: 'another-scene', queueItemIds: [9] },
    fingerprint: 'chosen-snapshot', selectedKeys: [componentKey()] };
  f.stored.set('slsBuilds.componentSelection.fill_queue.v3', JSON.stringify(draft));
  f.run(`savedProject = ${JSON.stringify(project('chosen'))}; activeBuildKey = 'chosen-scene';`);
  const pending = f.run('actOnBuild("fill_queue", {queueItemIds:[9]})'); await nextTurn();
  assert.deepEqual(selectedComponentKeys(f, 'fill_queue'), [componentKey(10)], 'new project uses fresh defaults, not the other project’s explicit choice');
  f.element('buildComponentsDialog').emit('cancel'); await pending;
});

test('an accepted async preparation keeps its choices through refresh and consumes its result without another review or build request', async () => {
  const f = fixture(); f.state.componentReview = componentReview();
  f.state.postData = { success: true, task: { id: 'chosen-task', operation: 'prepare', status: 'queued' } };
  f.run('initializeBuildTasks()');
  const pending = f.run('prepareSlsBuilds()'); await nextTurn();
  chooseComponent(f, componentKey()); chooseComponent(f, componentKey(10), false);
  f.element('buildComponentsContinue').emit('click'); await pending;
  assert.equal(f.stored.get('slsBuilds.prepareTask'), 'chosen-task');
  assert.equal(f.stored.has('slsBuilds.componentSelection.prepare.v3'), true, 'late orientation failures can still restore the draft');
  const restored = fixture({ stored: f.stored }); restored.run('initializeBuildTasks()');
  await restored.state.monitorOptions.onFinished({ id: 'chosen-task', operation: 'prepare', status: 'succeeded',
    result: { success: true, project: project('async-result') } });
  assert.equal(restored.run('savedProject.id'), 'async-result');
  assert.equal(restored.calls.some(call => call.options.method === 'POST'), false, 'refresh only reads the saved result');
  assert.equal(restored.stored.has('slsBuilds.componentSelection.prepare.v3'), false);
});

test('component errors and unsupported dialogs stop safely before file or build work', async () => {
  for (const failure of ['unavailable', 'required', 'incomplete']) {
    const f = fixture(); f.state.componentReview = componentReview();
    if (failure === 'unavailable') f.element('buildComponentsDialog').showModal = undefined;
    if (failure === 'required') f.state.componentError = { code: 'PREFORM_COMPONENT_SELECTION_REQUIRED', error: 'Review the choices first.' };
    if (failure === 'incomplete') f.state.componentReview = {};
    await f.run('prepareSlsBuilds()');
    assert.equal(f.calls.some(call => call.url.endsWith('/preform-preflight') || call.url.endsWith('/preform-build')), false);
    assert.equal(f.element('buildStatus').dataset.type, failure === 'required' ? 'warning' : 'error');
    assert.equal(f.run('buildBusy'), false);
  }
});

test('old backend reviews cannot offer quantities or start file checks when quantity selection is unsupported', async () => {
  for (const version of [undefined, 0, 2, '1']) {
    const f = fixture(); f.state.componentReview = componentReview();
    if (version === undefined) delete f.state.componentReview.quantitySelectionVersion;
    else f.state.componentReview.quantitySelectionVersion = version;
    await f.run('prepareSlsBuilds()');
    assert.equal(f.element('buildComponentsDialog').open, undefined, 'does not show unsupported quantity controls');
    assert.equal(f.calls.some(call => call.url.endsWith('/preform-preflight') || call.url.endsWith('/preform-build')), false);
    assert.match(f.element('buildStatus').textContent, /server needs the sub-part quantity update.*no file checks or builds/i);
    assert.equal(f.run('buildBusy'), false);
  }
});

test('stale component consent is a recoverable warning and does not mark an existing layout failed', async () => {
  const f = fixture(); f.run(`savedProject = ${JSON.stringify(project('keep'))}; activeBuildKey = 'keep-scene';`);
  f.state.postError = { code: 'PREFORM_COMPONENT_SELECTION_STALE', error: 'Queued parts changed.' };
  await f.run('actOnBuild("fill_queue", {queueItemIds:[9]})');
  assert.equal(f.element('buildStatus').dataset.type, 'warning');
  assert.match(f.element('buildStatus').textContent, /Review the sub-part choices again.*No PreForm work/);
  assert.equal(f.run('savedProject.reviewStatus.level'), 'ok');
});

test('a server quantity rejection keeps the valid per-job draft and the saved layout available for correction', async () => {
  const f = fixture(); f.state.componentReview = componentReview();
  f.run(`savedProject = ${JSON.stringify(project('keep'))}; activeBuildKey = 'keep-scene';`);
  f.state.postError = { code: 'PREFORM_COMPONENT_QUANTITY_INVALID', error: 'Check the requested print quantities.' };
  const pending = f.run('actOnBuild("fill_queue", {queueItemIds:[9]})'); await nextTurn();
  setComponentQuantity(f, componentKey(), 2); setComponentQuantity(f, componentKey(10), 0);
  f.element('buildComponentsContinue').emit('click'); await pending;
  assert.equal(f.element('buildStatus').dataset.type, 'warning');
  assert.equal(f.run('savedProject.reviewStatus.level'), 'ok');
  assert.deepEqual(JSON.parse(f.stored.get('slsBuilds.componentSelection.fill_queue.v3')).quantities,
    [{ key: componentKey(), quantity: 2 }]);
});

test('sub-part dialog uses native keyboard cancellation and labelled scrollable groups with touch-sized rows', () => {
  const html = fs.readFileSync(path.join(__dirname, '../../frontend/public/print_build.html'), 'utf8');
  const css = fs.readFileSync(path.join(__dirname, '../../frontend/public/css/style.css'), 'utf8');
  assert.match(html, /<dialog id="buildComponentsDialog"[^>]*aria-labelledby="buildComponentsTitle"[^>]*aria-describedby="buildComponentsDescription"/);
  assert.match(html, /id="buildComponentsCancel"[^>]*autofocus/);
  assert.match(html, /id="buildComponentsSummary"[^>]*role="status"[^>]*aria-live="polite"/);
  assert.match(css, /\.build-component-groups\s*\{[^}]*overflow-y:\s*auto/);
  assert.match(css, /\.build-component-row\s*\{[^}]*min-height:\s*44px/);
});

test('SLS workspace can prepare its first build without a saved project or the print queue page', async () => {
  const f = fixture();
  await f.run('loadSavedBuild()');
  assert.equal(f.element('buildPrepare').disabled, false);
  assert.match(f.element('buildStatus').textContent, /Choose Prepare new builds/);
  await f.run('prepareSlsBuilds()');
  const post = f.calls.find(call => call.url === '/api/print-queue/preform-build');
  assert.equal(post.url, '/api/print-queue/preform-build');
  assert.deepEqual(JSON.parse(post.options.body), { queueKey: 'sls', componentSelection: { fingerprint: 'checked-components', selectedKeys: [] }, preflight: { fingerprint: 'checked-files' } });
  assert.equal(f.run('savedProject.id'), 'new-project');
  assert.equal(f.element('buildWorkspace').hidden, false);
  assert.equal(f.element('buildStatus').dataset.type, 'success');
});

test('opening SLS builds starts with no project selected even when saved projects exist', async () => {
  const f = fixture();
  f.state.projects = [project('latest'), project('older')];
  await f.run('loadSavedBuild()');
  assert.equal(f.run('savedProject'), null);
  assert.equal(f.element('buildProjectSelect').value, '');
  assert.match(f.element('buildProjectSelect').innerHTML, /Start fresh.*latest.*older/);
  assert.equal(f.element('buildWorkspace').hidden, true);
  assert.equal(f.element('buildSavedActions').hidden, true);
  assert.equal(f.element('buildSceneField').hidden, true);
  assert.equal(f.element('buildPrepare').disabled, false);
  assert.equal(f.element('buildRepack').disabled, true);
  assert.ok(!f.calls.some(call => /^\/api\/preform-projects\/[^/]+$/.test(call.url)), 'does not load a project implicitly');
  assert.equal(f.location.search, '');
});

test('an explicit project link still opens, and Start fresh clears its view and URL without changing saved work', async () => {
  const f = fixture();
  f.state.projects = [project('chosen')];
  f.location.href += '?project=chosen'; f.location.search = '?project=chosen';
  await f.run('loadSavedBuild()');
  assert.equal(f.run('savedProject.id'), 'chosen');
  assert.equal(f.element('buildSavedActions').hidden, false);
  assert.equal(f.element('buildRepack').textContent, 'Repack this project');
  f.element('buildIssues').hidden = false;
  f.run("stockCart=[{sku:'OLD',quantity:2}]; buildViewRequested=true; buildViewer={destroy(){ window.viewerDestroyed=true; }};");
  await f.run("loadSavedBuild('')");
  assert.equal(f.run('savedProject'), null);
  assert.equal(f.run('stockCart.length'), 0);
  assert.equal(f.run('window.viewerDestroyed'), true);
  assert.equal(f.element('buildIssues').hidden, true);
  assert.equal(f.element('buildSceneSelect').innerHTML, '');
  assert.equal(f.element('buildProjectSelect').value, '');
  assert.equal(f.location.search, '');
  assert.equal(f.state.projects[0].id, 'chosen');
  assert.ok(f.calls.every(call => !call.options.method), 'clearing the view does not modify builds or queue reservations');
  await f.run("loadSavedBuild('chosen')");
  assert.equal(f.run('savedProject.id'), 'chosen');
});

test('discovered completed tasks offer a review link without reopening a project on the fresh workspace', async () => {
  const f = fixture();
  f.state.projects = [project('older')];
  await f.run('loadSavedBuild(); initializeBuildTasks();');
  await f.state.monitorOptions.onFinished({ id: 'another-task', operation: 'prepare', status: 'succeeded',
    result: { success: true, project: project('completed') } });
  assert.equal(f.run('savedProject'), null);
  assert.equal(f.element('buildWorkspace').hidden, true);
  assert.match(f.element('buildStatusActions').innerHTML, /project=completed/);
  assert.ok(!f.calls.some(call => call.url === '/api/preform-projects/completed'));
});

test('preparation started in this workspace reconnects and opens its new project rather than the old selection', async () => {
  const f = fixture();
  f.run(`savedProject = ${JSON.stringify(project('old-project'))}; activeBuildKey = 'old-project-scene'; stockCart = [{sku:'OLD',quantity:5}]; initializeBuildTasks();`);
  f.state.postData = { success: true, task: { id: 'prepare-task', operation: 'prepare', status: 'queued' } };
  await f.run('prepareSlsBuilds()');
  assert.deepEqual(JSON.parse(f.calls.find(call => call.url === '/api/print-queue/preform-build').options.body), { queueKey: 'sls', componentSelection: { fingerprint: 'checked-components', selectedKeys: [] }, preflight: { fingerprint: 'checked-files' }, async: true });
  assert.equal(f.state.watched[0].id, 'prepare-task');
  assert.equal(f.stored.get('slsBuilds.prepareTask'), 'prepare-task');
  // Reconstruct the in-memory marker as a refresh would; session storage owns
  // the accepted task while the server continues preparing it.
  f.run("initiatedPrepareTaskId = ''; ");
  await f.state.monitorOptions.onFinished({ id: 'prepare-task', operation: 'prepare', status: 'succeeded',
    result: { success: true, project: project('combined-project') } });
  assert.equal(f.run('savedProject.id'), 'combined-project');
  assert.equal(f.run('stockCart.length'), 0);
  assert.equal(f.stored.has('slsBuilds.prepareTask'), false);
});

test('manifest-only preparation lists missing files instead of claiming a saved build exists', async () => {
  const f = fixture();
  f.state.postData = { success: true, mode: 'manifest', manifest: {
    missingFiles: [{ sku: 'MISSING-SHIM', reason: 'No matching model file' }], skippedCustomItems: [],
  } };
  await f.run('prepareSlsBuilds()');
  assert.equal(f.run('savedProject'), null);
  assert.equal(f.element('buildStatus').dataset.type, 'warning');
  assert.match(f.element('buildStatus').textContent, /No saved build.*MISSING-SHIM.*No matching model file.*prepare again/);
});

test('global orientation failures remain actionable with no selected project', async () => {
  const f = fixture();
  const requirements = [{ sku: 'DRIVEFILE:ABCD', status: 'stale', driveFile: { name: 'Small & sharp.stl' } }];
  f.state.requirements = requirements;
  f.state.postError = { error: 'Save these orientations first.', code: 'PRINT_ORIENTATION_REQUIRED', orientationRequired: requirements };
  await f.run('prepareSlsBuilds()');
  assert.equal(f.element('buildOrientations').hidden, false);
  assert.match(f.element('buildOrientationsList').innerHTML, /orient=DRIVEFILE%3AABCD/);
  assert.match(f.element('buildOrientationsList').innerHTML, /Small &amp; sharp.stl.*Drive file changed/);
  assert.match(f.element('buildStatusActions').innerHTML, /walkthrough=urgent/);
  assert.equal(f.element('buildStatus').dataset.type, 'error');
});

test('orientation flag cleanup lives in the workspace and cannot compete with active build work', async () => {
  const f = fixture();
  f.run('buildTaskBusy = true; setBuildBusy(false);');
  assert.equal(f.element('buildPrepare').disabled, true);
  await f.run('prepareSlsBuilds(); clearUnusedBuildOrientations();');
  assert.equal(f.calls.length, 0);
  f.run('buildTaskBusy = false; setBuildBusy(false);');
  f.state.requirements = [{ sku: 'STILL-NEEDED' }];
  await f.run('clearUnusedBuildOrientations()');
  assert.equal(f.state.clears, 1);
  assert.match(f.element('buildOrientationsList').innerHTML, /STILL-NEEDED/);
  assert.match(f.element('buildStatus').textContent, /Cleared 1 unused/);
});

test('newly available models in other saved projects remain visible from the SLS workspace', async () => {
  const f = fixture();
  f.state.recoveries['other-project'] = { readyCount: 2, orientationRequiredCount: 1 };
  f.run(`savedProject = ${JSON.stringify(project('selected-project'))}; savedProjectList = [${JSON.stringify({ ...project('other-project'), hasIssues: true })}];`);
  await f.run('refreshOtherBuildRecovery()');
  assert.equal(f.element('buildOtherRecovery').hidden, false);
  assert.match(f.element('buildOtherRecoveryList').innerHTML, /project=other-project/);
  assert.match(f.element('buildOtherRecoveryList').innerHTML, /2 previously missing models are ready.*1 recovered model needs orientation/);
  assert.equal(f.run('savedProject.id'), 'selected-project');
  assert.ok(f.calls.findIndex(call => call.url.endsWith('/recovery')) < f.calls.findIndex(call => call.url.endsWith('/orientation-requests')));
});

test('file preflight is completed before creating any preparation task', async () => {
  const f = fixture();
  await f.run('prepareSlsBuilds()');
  const check = f.calls.findIndex(call => call.url.endsWith('/preform-preflight'));
  const action = f.calls.findIndex(call => call.url.endsWith('/preform-build'));
  assert.ok(check >= 0 && check < action);
  assert.deepEqual(JSON.parse(f.calls[check].options.body), { operation: 'prepare', componentSelection: { fingerprint: 'checked-components', selectedKeys: [] } });
  assert.equal(f.state.confirmations.length, 0);
});

test('missing-file dialog pauses preparation and only its Continue action acknowledges the checked files', async () => {
  const f = fixture();
  f.state.preflight.missingFiles = [{ key: 'missing-shim', sku: 'SHIM<&', quantity: 3, reason: 'Missing <model>' }];
  const dialog = f.element('buildPreflightDialog');
  dialog.showModal = () => { dialog.open = true; };
  dialog.close = () => { dialog.open = false; };
  const pending = f.run('prepareSlsBuilds()');
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(dialog.open, true);
  assert.equal(f.run('buildBusy'), true);
  assert.equal(f.calls.some(call => call.url.endsWith('/preform-build')), false);
  assert.match(f.element('buildPreflightFiles').innerHTML, /SHIM&lt;&amp; × 3.*Missing &lt;model&gt;/);
  f.element('buildPreflightContinue').emit('click');
  await pending;
  const action = f.calls.find(call => call.url.endsWith('/preform-build'));
  assert.deepEqual(JSON.parse(action.options.body).preflight, { fingerprint: 'checked-files', allowMissing: true, missingKeys: ['missing-shim'] });
  assert.equal(dialog.open, false);
});

test('cancelling a missing-file check starts no build and leaves the existing saved layout unchanged', async () => {
  const f = fixture();
  f.run(`savedProject = ${JSON.stringify(project('keep-project'))}; activeBuildKey = 'keep-project-scene';`);
  f.state.preflight.missingFiles = [{ sku: 'MISSING', reason: 'No matching file' }];
  const dialog = f.element('buildPreflightDialog');
  dialog.showModal = () => { dialog.open = true; }; dialog.close = () => { dialog.open = false; };
  const pending = f.run('actOnBuild("repack")');
  await new Promise(resolve => setImmediate(resolve));
  dialog.emit('cancel');
  await pending;
  assert.equal(f.calls.some(call => call.url.endsWith('/actions')), false);
  assert.equal(f.run('savedProject.id'), 'keep-project');
  assert.equal(f.run('savedProject.reviewStatus.level'), 'ok');
  assert.equal(f.run('buildBusy'), false);
  assert.match(f.element('buildStatus').textContent, /cancelled.*No PreForm work/);
});

test('newly found models needing orientation open the walkthrough before prompting for missing files or creating a task', async () => {
  const f = fixture();
  f.run(`savedProject = ${JSON.stringify(project('previous-project'))}; activeBuildKey = 'previous-project-scene';`);
  f.state.preflight.orientationRequired = [{ sku: 'NEW-SHIM', status: 'missing', driveFile: { name: 'NEW-SHIM.stl' } }];
  f.state.preflight.missingFiles = [{ sku: 'STILL-MISSING' }];
  await f.run('actOnBuild("repack")');
  const destination = new URL(f.location.href, f.location.origin);
  assert.equal(destination.pathname, '/print_config.html');
  assert.equal(destination.searchParams.get('walkthrough'), 'urgent');
  assert.equal(destination.searchParams.get('orient'), 'NEW-SHIM');
  assert.equal(destination.searchParams.get('returnTo'), '/print_build.html?project=previous-project');
  assert.equal(f.state.confirmations.length, 0);
  assert.equal(f.calls.some(call => call.url.endsWith('/actions')), false);
  assert.equal(f.run('savedProject.reviewStatus.level'), 'ok');
});

test('overstock and incoming queued top-ups check the exact selected project and parts first', async () => {
  for (const operation of ['overstock', 'fill_queue', 'rebuild']) {
    const f = fixture();
    f.run(`savedProject = ${JSON.stringify(project('top-up'))}; activeBuildKey = 'top-up-scene';`);
    await f.run(`actOnBuild(${JSON.stringify(operation)}, { parts: [{sku:'EXTRA',quantity:2}], queueItemIds:[9] })`);
    const check = f.calls.find(call => call.url.endsWith('/preform-preflight'));
    assert.deepEqual(JSON.parse(check.options.body), { operation, projectId: 'top-up', revision: 2,
      sceneKey: 'top-up-scene', parts: [{ sku: 'EXTRA', quantity: 2 }], queueItemIds: [9],
      ...(operation === 'fill_queue' ? { componentSelection: { fingerprint: 'checked-components', selectedKeys: [] } } : {}) });
    assert.deepEqual(JSON.parse(f.calls.find(call => call.url.endsWith('/actions')).options.body).preflight,
      { fingerprint: 'checked-files' });
  }
});

test('incomplete checks stop before PreForm without branding a saved layout as failed', async () => {
  const f = fixture();
  f.run(`savedProject = ${JSON.stringify(project('keep-project'))}; activeBuildKey = 'keep-project-scene';`);
  f.state.preflight = {};
  await f.run('actOnBuild("repack")');
  assert.equal(f.calls.some(call => call.url.endsWith('/actions')), false);
  assert.equal(f.run('savedProject.reviewStatus.level'), 'ok');
  assert.match(f.element('buildStatus').textContent, /check was incomplete.*No build was started/);
});

test('a discovered task sends only its initiating operator straight to orientation', async () => {
  for (const own of [false, true]) {
    const f = fixture();
    f.run(`savedProject = ${JSON.stringify(project('selected-project'))}; activeBuildKey = 'selected-project-scene'; initializeBuildTasks();`);
    if (own) f.stored.set('slsBuilds.actionTask', 'finished-action');
    await f.state.monitorOptions.onFinished({ id: 'finished-action', operation: 'repack', projectId: 'selected-project', status: 'failed',
      error: { code: 'PRINT_ORIENTATION_REQUIRED', message: 'Orient the recovered model.', orientationRequired: [{ sku: 'RECOVERED' }] } });
    if (own) {
      assert.equal(new URL(f.location.href, f.location.origin).pathname, '/print_config.html');
      assert.equal(f.stored.has('slsBuilds.actionTask'), false);
    } else assert.equal(f.location.href, 'http://workspace.fixture/print_build.html');
    assert.match(f.element('buildStatusActions').innerHTML, /walkthrough=urgent/);
    assert.equal(f.calls.some(call => call.url.endsWith('/preform-preflight') || call.url.endsWith('/actions')), false);
  }
});

test('orientation completion returns to the selected SLS project and rejects external return destinations', () => {
  const f = fixture();
  const context = vm.createContext({ URL, URLSearchParams,
    document: { addEventListener() {}, getElementById() { return null; } },
    window: { location: { origin: f.location.origin, search: '?returnTo=%2Fprint_build.html%3Fproject%3Dchosen' } },
  });
  vm.runInContext(fs.readFileSync(path.join(__dirname, '../../frontend/public/js/print-config.js'), 'utf8'), context);
  assert.equal(vm.runInContext('orientationBuildReturnUrl()', context), '/print_build.html?project=chosen&orientationReady=1');
  for (const value of ['https://outside.example/print_build.html', '/pick_list.html']) {
    context.window.location.search = `?returnTo=${encodeURIComponent(value)}`;
    assert.equal(vm.runInContext('orientationBuildReturnUrl()', context), '/print_build.html?orientationReady=1');
  }
});
