const test = require('node:test');
const assert = require('node:assert/strict');
const { createPreformComponentReview, applyPreformComponentSelection, getPreformComponentScope,
  getPreformComponentSourceSignature } = require('../preformComponentSelection');

const item = (id, sku, childItems = [], extra = {}) => ({ id, sku, rootSku: sku, title: `Parent ${sku}`,
  sourceType: 'catalog', typeRaw: 'ADAPTER', quantity: 2, location: 'P-1-A', stageKey: 'needs_printed', childItems, ...extra });
const child = (sku, quantity = 4, extra = {}) => ({ sku, title: `Child ${sku}`, typeRaw: 'SLS', quantity,
  location: 'C-1-A', ...extra });
const sheet = entries => new Map(entries.map(([sku, extra]) => [sku, { title: `Sheet ${sku}`, type: 'SLS', ...extra }]));
const reviewFor = (items, skuMap = new Map(), extra = {}) => createPreformComponentReview({ items, skuMap,
  scope: getPreformComponentScope({ shop: 'test-shop', items, ...extra }) });
const select = (items, review, selectedKeys) => applyPreformComponentSelection({ items, review,
  selection: { fingerprint: review.fingerprint, selectedKeys } });

test('review lists only eligible children under the top-level SKU with current parent and child stock locations', () => {
  const items = [item(7, 'ADAPTER', [child('CHILD-A'), child('REWORK', 3), child('CHILD-B', 6)])];
  const skuMap = sheet([['ADAPTER', { type: 'Adapter', location: 'A-12-C', secondaryLocation: 'S-20-A' }],
    ['CHILD-A', { location: 'B-20-D', secondaryLocation: 'S-30-B' }], ['REWORK', { rework: 'Yes' }],
    ['CHILD-B', { type: 'Hardware', location: 'C-30-E', secondaryLocation: 'PERM-1-A' }]]);
  const review = reviewFor(items, skuMap);
  assert.match(review.fingerprint, /^[a-f0-9]{64}$/);
  assert.equal(review.componentCount, 2); assert.equal(review.componentQuantity, 10);
  const [group] = review.groups;
  assert.equal(group.sku, 'ADAPTER'); assert.equal(group.title, 'Sheet ADAPTER'); assert.equal(group.quantity, 2);
  assert.deepEqual(group.queueItemIds, [7]);
  assert.deepEqual([group.primaryLocation, group.secondaryLocation, group.hasSecondaryLocation, group.isOverstock], ['A-12-C', 'S-20-A', true, true]);
  assert.deepEqual(group.parts.map(part => [part.sku, part.quantity, part.primaryLocation, part.secondaryLocation, part.isOverstock]),
    [['CHILD-A', 4, 'B-20-D', 'S-30-B', true], ['CHILD-B', 6, 'C-30-E', 'PERM-1-A', false]]);
  assert.equal(group.parts[0].key, JSON.stringify([7, 0, 'CHILD-A']));
  assert.equal(group.parts[0].queueItemId, 7); assert.equal(group.parts[0].childIndex, 0);
  assert.ok(!group.parts.some(part => part.sku === 'ADAPTER'), 'root file is automatic and never selectable');
});

test('Show Pick No assembly models are omitted while their printable descendants keep the parent group', () => {
  const items = [item(7, 'ASSEMBLY', [child('MIDDLE', 4),
    child('LIPS', 8, { parentSku: 'MIDDLE' }), child('PIN', 2)])];
  const before = JSON.parse(JSON.stringify(items));
  const skuMap = sheet([['ASSEMBLY', { hideOwnPickRow: true }], ['MIDDLE', { hideOwnPickRow: true }],
    ['LIPS', { hideOwnPickRow: false }], ['PIN', { hideOwnPickRow: false }]]);
  const review = reviewFor(items, skuMap);
  assert.equal(review.componentCount, 2);
  assert.equal(review.componentQuantity, 10);
  assert.equal(review.groups[0].sku, 'ASSEMBLY');
  assert.deepEqual(review.groups[0].queueItemIds, [7]);
  assert.deepEqual(review.groups[0].parts.map(part => [part.sku, part.childIndex, part.quantity]),
    [['LIPS', 1, 8], ['PIN', 2, 2]]);
  const selected = select(items, review, review.groups[0].parts.map(part => part.key));
  assert.deepEqual(selected[0].childItems.map(part => [part.sku, part.quantity, part.preformBuildQuantity, part.preformBuildExcluded]),
    [['MIDDLE', 4, 0, true], ['LIPS', 8, 8, false], ['PIN', 2, 2, false]]);
  assert.deepEqual(items, before, 'excluding a model never rewrites the underlying assembly requirements');
});

test('file eligibility falls back to saved metadata and fresh Show Pick rows supersede stale metadata', () => {
  const items = [item(1, 'A', [child('NO-FILE', 2, { requiresModelFile: false }),
    child('HIDDEN', 3, { hideOwnPickRow: true }), child('FILE', 4)])];
  assert.deepEqual(reviewFor(items).groups[0].parts.map(part => part.sku), ['FILE']);
  const fresh = reviewFor(items, sheet([['NO-FILE', { hideOwnPickRow: false }], ['HIDDEN', { hideOwnPickRow: false }],
    ['FILE', { hideOwnPickRow: true }]]));
  assert.deepEqual(fresh.groups[0].parts.map(part => part.sku), ['HIDDEN', 'NO-FILE']);
});

test('changing only a root model eligibility invalidates the review while immutable source signatures stay stable', () => {
  const items = [item(1, 'A', [child('B')], { requiresModelFile: true })];
  const initial = reviewFor(items, sheet([['A', { hideOwnPickRow: false }], ['B', {}]]));
  const excluded = reviewFor(items, sheet([['A', { hideOwnPickRow: true }], ['B', {}]]));
  assert.deepEqual(excluded.groups, initial.groups, 'the printable child choices are unchanged');
  assert.notEqual(excluded.fingerprint, initial.fingerprint, 'automatic root eligibility is part of the signed review');
  assert.throws(() => applyPreformComponentSelection({ items, review: excluded,
    selection: { fingerprint: initial.fingerprint, selectedKeys: initial.groups[0].parts.map(part => part.key) } }),
  { code: 'PREFORM_COMPONENT_SELECTION_STALE', status: 409 });
  const historical = [{ ...items[0], requiresModelFile: false }];
  assert.notEqual(reviewFor(historical).fingerprint, reviewFor(items).fingerprint);
  assert.equal(getPreformComponentSourceSignature(historical[0]), getPreformComponentSourceSignature(items[0]),
    'sheet flags must not alter manufacturing quantity signatures');
});

test('a custom upload review never inherits Show Pick file flags from a colliding catalogue SKU', () => {
  const upload = item(9, 'A', [child('B')], { sourceType: 'custom', requiresModelFile: false,
    customFileName: 'A.form', customFileUrl: 'https://drive.google.com/file/d/exact-upload-file/view' });
  const initial = reviewFor([upload]);
  const changedSheet = reviewFor([upload], sheet([['A', { hideOwnPickRow: true }], ['B', { hideOwnPickRow: true }]]));
  assert.equal(changedSheet.fingerprint, initial.fingerprint);
  assert.equal(changedSheet.componentCount, 0);
  assert.deepEqual(applyPreformComponentSelection({ items: [upload], review: changedSheet })[0], upload);
});

test('same-SKU children stay separately selectable for each source card and parent group', () => {
  const items = [item(3, 'A', [child('COMMON', 6)]), item(1, 'A', [child('COMMON', 2)]), item(2, 'B', [child('COMMON', 4)])];
  const review = reviewFor(items);
  assert.deepEqual(review.groups.map(group => [group.sku, group.quantity, group.queueItemIds]), [['A', 4, [1, 3]], ['B', 2, [2]]]);
  assert.deepEqual(review.groups[0].parts.map(part => part.queueItemId), [1, 3]);
  const picked = select(items, review, [review.groups[0].parts[0].key]);
  assert.deepEqual(picked.map(card => [card.id, card.childItems[0].preformBuildExcluded]), [[3, true], [1, false], [2, true]]);
  assert.equal(reviewFor([...items].reverse()).fingerprint, review.fingerprint, 'card ordering does not change the receipt');
});

test('selection requires an exact current receipt and rejects injected, duplicate or stale component keys', () => {
  const items = [item(1, 'A', [child('CHILD')])], review = reviewFor(items), key = review.groups[0].parts[0].key;
  for (const selection of [undefined, {}, { fingerprint: review.fingerprint }]) {
    assert.throws(() => applyPreformComponentSelection({ items, review, selection }), { status: 409, code: 'PREFORM_COMPONENT_SELECTION_REQUIRED' });
  }
  for (const selection of [{ fingerprint: '0'.repeat(64), selectedKeys: [key] },
    { fingerprint: review.fingerprint, selectedKeys: ['unknown'] },
    { fingerprint: review.fingerprint, selectedKeys: [key, key] },
    { fingerprint: review.fingerprint, selectedKeys: [12] }]) {
    assert.throws(() => applyPreformComponentSelection({ items, review, selection }), { status: 409, code: 'PREFORM_COMPONENT_SELECTION_STALE' });
  }
  const changed = reviewFor([item(1, 'A', [child('CHILD', 5)])]);
  assert.throws(() => applyPreformComponentSelection({ items, review: changed,
    selection: { fingerprint: review.fingerprint, selectedKeys: [key] } }), { code: 'PREFORM_COMPONENT_SELECTION_STALE' });
});

test('selection retains the full immutable source quantities and annotates omissions without mutating queue cards', () => {
  const items = [item(1, 'A', [child('B', 4), child('C', 8), child('REWORK', 2, { isRework: true })])];
  const before = JSON.parse(JSON.stringify(items)), review = reviewFor(items);
  const selected = select(items, review, [review.groups[0].parts[0].key]);
  assert.deepEqual(items, before);
  assert.equal(selected[0].quantity, 2);
  assert.deepEqual(selected[0].childItems.map(part => [part.sku, part.quantity, part.preformBuildExcluded]),
    [['B', 4, false], ['C', 8, true], ['REWORK', 2, true]]);
  assert.deepEqual(select(items, review, [])[0].childItems.map(part => part.preformBuildExcluded), [true, true, true]);
});

test('root-only files and prototypes remain automatic while rework-only and manual CAD sources are excluded', () => {
  const items = [item(1, 'A'), item(2, '', [], { sourceType: 'custom', customFileName: 'prototype.stl', customFileUrl: 'drive://prototype' }),
    item(3, 'REWORK', [child('CHILD')], { isRework: true }), item(4, 'CAD', [], { sourceType: 'custom', customFileName: 'manual.STP' })];
  const review = reviewFor(items);
  assert.equal(review.componentCount, 1);
  assert.deepEqual(select(items, review, []).map(card => card.id), [1, 2]);
  assert.deepEqual(select(items, review, [review.groups[0].parts[0].key]).map(card => card.id), [1, 2, 3]);
  const rootOnly = [items[0], items[1]], empty = reviewFor(rootOnly);
  assert.equal(empty.componentCount, 0);
  assert.deepEqual(applyPreformComponentSelection({ items: rootOnly, review: empty }).map(card => card.id), [1, 2]);
});

test('a custom upload sharing a catalogue SKU never asks for that SKU’s component quantities', () => {
  const upload = item(1, 'ADAPTER', [child('LIPS', 200)], { sourceType: 'custom', quantity: 3,
    customFileName: 'ADAPTER.stl', customFileUrl: 'https://drive.google.com/file/d/exact-upload/view' });
  const catalogue = item(2, 'ADAPTER', [child('LIPS', 8)]);
  const review = reviewFor([upload, catalogue]);
  assert.equal(review.groups.length, 1);
  assert.deepEqual(review.groups[0].queueItemIds, [2]);
  assert.equal(review.componentQuantity, 8);
  const chosen = select([upload, catalogue], review, []);
  assert.equal(chosen[0].sourceType, 'custom');
  assert.equal(chosen[0].quantity, 3);
  assert.deepEqual(chosen[0].childItems, upload.childItems, 'custom source data is retained without becoming selectable catalogue work');
  const { getPreformComponentSourceSignature: signature } = require('../preformComponentSelection');
  assert.notEqual(signature(upload), signature({ ...upload, customFileUrl: 'https://drive.google.com/file/d/different-upload/view' }));
  assert.notEqual(signature(upload), signature({ ...upload, sourceType: 'catalog' }));
});

test('scope, source changes and current stock locations invalidate the component selection receipt', () => {
  const items = [item(1, 'A', [child('B')])];
  const base = reviewFor(items, sheet([['A', { location: 'A-1-A' }], ['B', { secondaryLocation: 'B-1-A' }]]));
  for (const review of [reviewFor(items, sheet([['A', { location: 'A-2-A' }], ['B', { secondaryLocation: 'B-1-A' }]])),
    reviewFor(items, sheet([['A', { location: 'A-1-A' }], ['B', { secondaryLocation: 'B-2-A' }]])),
    reviewFor(items, new Map(), { operation: 'fill_queue', project: { id: 'project', revision: 2 } })]) {
    assert.notEqual(review.fingerprint, base.fingerprint);
  }
  assert.deepEqual(getPreformComponentScope({ shop: 'shop', operation: 'fill_queue', project: { id: 'project', revision: 3 }, items: [{ id: 7 }, { id: 2 }] }),
    { shop: 'shop', operation: 'fill_queue', projectId: 'project', revision: 3, queueItemIds: [2, 7] });
});

test('selected sub-SKU quantities remain per source and preserve original manufacturing signatures', () => {
  const items = [item(1, 'A', [child('B', 6), child('C', 4)]), item(2, 'A', [child('B', 6)])];
  const review = reviewFor(items), parts = review.groups[0].parts;
  const first = parts.find(part => part.queueItemId === 1 && part.sku === 'B');
  const second = parts.find(part => part.queueItemId === 2);
  const zero = parts.find(part => part.sku === 'C');
  const result = applyPreformComponentSelection({ items, review, selection: { fingerprint: review.fingerprint,
    selectedKeys: [first.key, second.key], quantities: [{ key: first.key, quantity: 2 }, { key: second.key, quantity: 5 }, { key: zero.key, quantity: 0 }] } });
  assert.deepEqual(result.map(card => card.childItems.map(part => [part.quantity, part.preformBuildQuantity, part.preformBuildExcluded])),
    [[[6, 2, false], [4, 0, true]], [[6, 5, false]]]);
  const { getPreformComponentSourceSignature } = require('../preformComponentSelection');
  assert.equal(getPreformComponentSourceSignature(items[0]), getPreformComponentSourceSignature(result[0]));
  assert.equal(select(items, review, [first.key])[0].childItems[0].preformBuildQuantity, 6, 'legacy selection retains the full quantity');
});

test('quantity selection rejects fractional, overflowing, duplicate and selected-zero choices', () => {
  const items = [item(1, 'A', [child('B', 4)])], review = reviewFor(items), key = review.groups[0].parts[0].key;
  for (const quantities of [[{ key, quantity: -1 }], [{ key, quantity: 1.5 }], [{ key, quantity: 5 }],
    [{ key, quantity: '2' }], [{ key, quantity: 0 }], [{ key, quantity: 2 }, { key, quantity: 3 }],
    [{ key: 'unknown', quantity: 1 }], {}]) {
    assert.throws(() => applyPreformComponentSelection({ items, review, selection: { fingerprint: review.fingerprint,
      selectedKeys: [key], quantities } }), { status: 400, code: 'PREFORM_COMPONENT_QUANTITY_INVALID' });
  }
  assert.throws(() => applyPreformComponentSelection({ items, review, selection: { fingerprint: review.fingerprint,
    selectedKeys: [], quantities: [{ key, quantity: 1 }] } }), { code: 'PREFORM_COMPONENT_QUANTITY_INVALID' });
});

test('saved suggestions include zero and never change the source review receipt or new-part stock defaults', () => {
  const items = [item(1, 'A', [child('B', 4), child('C', 6)])], original = reviewFor(items);
  const [b, c] = original.groups[0].parts;
  assert.equal(Object.hasOwn(b, 'suggestedQuantity'), false);
  const changed = createPreformComponentReview({ items, scope: getPreformComponentScope({ shop: 'test-shop', items }),
    choices: { [b.key]: 0, [c.key]: 2 } });
  assert.deepEqual(changed.groups[0].parts.map(part => part.suggestedQuantity), [0, 2]);
  assert.equal(changed.fingerprint, original.fingerprint, 'confirmation cannot invalidate the next preflight receipt');
});
