const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { buildHypLabel, buildHypOrderLabels, printHypLabels } = require('../hypLabelService');
const { buildBagLabelsPdf, buildStructuredBagLabelsPdf } = require('../bagLabelService');

const receiverProduct = 'gid://shopify/Product/15917023625589';
function item(colour, quantity, extras = {}) {
  return { node: { sku: 'HYP-AR-M4', title: 'HYP-AR Receiver', variantTitle: colour, quantity, product: { id: receiverProduct }, ...extras } };
}
const order = { name: '#AT12345', lineItems: { edges: [item('Black', 2), item('Tan', 1)] } };

test('HYP labels preserve separate variants sharing a SKU and print once per current unit', async () => {
  const input = { ...order, lineItems: { edges: [...order.lineItems.edges,
    item('Removed', 3, { currentQuantity: 0 }),
    item('Black', 1, { product: { id: 'gid://shopify/Product/15890678153589' } }),
    { node: { title: 'Ordinary adapter', sku: 'ADAPTER', quantity: 5 } },
  ] } };
  const labels = buildHypOrderLabels(input);
  assert.deepEqual(labels.map(({ sku, colour, quantity }) => ({ sku, colour, quantity })), [
    { sku: 'HYP-AR-M4', colour: 'Black', quantity: 2 }, { sku: 'HYP-AR-M4', colour: 'Tan', quantity: 1 },
  ]);
  const result = await printHypLabels(labels, { printPdf: async ({ labelTitle, orderNumber, pdfBuffer }) => {
    assert.equal(labelTitle, 'HYP labels'); assert.equal(orderNumber, '#AT12345');
    const pdf = pdfBuffer.toString('binary');
    assert.match(pdf, /\/Count 3\b/);
    assert.equal((pdf.match(/\(Black\) Tj/g) || []).length, 2);
    assert.equal((pdf.match(/\(Tan\) Tj/g) || []).length, 1);
    assert.equal((pdf.match(/\(HYP-AR-M4\) Tj/g) || []).length, 3);
    return { printStatus: 'submitted', printNodeJobId: 'dymo-job' };
  } });
  assert.equal(result.labelCount, 3); assert.equal(result.printNodeJobId, 'dymo-job');
});

test('colour comes from the named Shopify option; identifiers and punctuation remain intact', () => {
  const label = buildHypLabel({ orderNumber: '#AT(42)', sku: 'HYP-AR-[M4]', variantTitle: 'Large / Black', variant: { selectedOptions: [{ name: 'Size', value: 'Large' }, { name: 'Colour', value: 'Tan' }] } });
  assert.equal(label.colour, 'Tan');
  const pdf = buildStructuredBagLabelsPdf([label]).pdfBuffer.toString('binary');
  assert.ok(pdf.includes('(#AT\\(42\\)) Tj')); assert.ok(pdf.includes('(HYP-AR-[M4]) Tj'));
  assert.equal(buildHypLabel({ orderNumber: '#AT1', sku: 'HYP-AR', variantTitle: 'Color: Black' }).colour, 'Black');
  assert.equal(buildHypLabel({ orderNumber: '#AT1', sku: 'HYP-AR' }).colour, 'Colour unspecified');
  assert.equal(buildHypLabel({ orderNumber: '#AT1', sku: 'HYP-AR', variantTitle: 'Default Title' }).colour, 'Colour unspecified');
});

test('HYP PDF uses the same dimensions and rotation as Bag Labels without truncating long SKUs', (t) => {
  const old = { ...process.env };
  t.after(() => { for (const key of ['BAG_LABEL_WIDTH_MM', 'BAG_LABEL_HEIGHT_MM', 'BAG_LABEL_ROTATE_TEXT']) { if (old[key] == null) delete process.env[key]; else process.env[key] = old[key]; } });
  for (const rotate of ['true', 'false']) {
    process.env.BAG_LABEL_WIDTH_MM = '25'; process.env.BAG_LABEL_HEIGHT_MM = '54'; process.env.BAG_LABEL_ROTATE_TEXT = rotate;
    const label = buildHypLabel({ orderNumber: '#AT12345', variantTitle: 'Flat Dark Earth', sku: 'HYP-AR-COMPACT-MP5-EXTENDED-VARIANT' });
    const hyp = buildStructuredBagLabelsPdf([label]);
    const bag = buildBagLabelsPdf([{ text: 'Ordinary bag label', quantity: 1 }]);
    assert.deepEqual(hyp.pageSize, bag.pageSize); assert.equal(hyp.rotatedText, bag.rotatedText);
    const source = hyp.pdfBuffer.toString('binary');
    assert.match(source, /\/MediaBox \[0 0 70\.87 153\.07\]/);
    assert.equal(source.includes('0 1 -1 0 70.87 0 cm'), rotate === 'true');
    assert.ok(source.includes(`(${label.sku}) Tj`)); assert.ok(!source.includes('...'));
  }
});

test('ordinary orders submit no DYMO job; oversized or incomplete requests fail instead of losing labels', async () => {
  assert.deepEqual(await printHypLabels([], { printPdf: () => assert.fail('No DYMO job expected') }), { printStatus: 'not_required', labelCount: 0 });
  assert.throws(() => buildStructuredBagLabelsPdf([buildHypLabel({ orderNumber: '#AT1', sku: 'HYP-AR', quantity: 201 })]), /at most 200/);
  assert.throws(() => buildHypOrderLabels({ lineItems: { pageInfo: { hasNextPage: true } } }), /too many line items/);
  assert.throws(() => buildHypLabel({ orderNumber: '#AT1' }), /Missing.*SKU/);
});

test('HYP jobs use the Bag Labels DYMO printer and exact PrintNode stock options', async () => {
  const calls = [];
  const context = vm.createContext({ Buffer, console: { info() {}, warn() {} }, module: { exports: {} },
    process: { env: { PRINTNODE_API_KEY: 'test-only', PRINTNODE_PRINTER_ID: '11', PRINTNODE_PACKING_SLIP_PRINTER_ID: '22', PRINTNODE_BAG_LABEL_PRINTER_ID: '33', PRINTNODE_BAG_LABEL_PAPER: '30336 1 in x 2-1/8 in', PRINTNODE_BAG_LABEL_BIN: 'Automatically Select', PRINTNODE_BAG_LABEL_DPI: '300x300', PRINTNODE_BAG_LABEL_NUP: '1', PRINTNODE_BAG_LABEL_FIT_TO_PAGE: 'true' } },
    require: (name) => name === 'node-fetch' ? async (url, options) => { calls.push({ url, ...JSON.parse(options.body) }); return { ok: true, text: async () => '123' }; } : require(name),
  });
  vm.runInContext(fs.readFileSync(path.join(__dirname, '../printNodeService.js'), 'utf8'), context);
  await printHypLabels(buildHypOrderLabels(order), { printPdf: context.module.exports.printBagLabelsPdf });
  assert.equal(calls.length, 1); assert.equal(calls[0].printerId, 33); assert.equal(calls[0].title, 'HYP labels #AT12345');
  assert.deepEqual(calls[0].options, { paper: '30336 1 in x 2-1/8 in', bin: 'Automatically Select', dpi: '300x300', nup: 1, fit_to_page: true });
  assert.match(Buffer.from(calls[0].content, 'base64').toString('binary'), /\/Count 3/);
});

function routeFixture() {
  const source = fs.readFileSync(path.join(__dirname, '../routes.js'), 'utf8');
  const handlers = new Map(); const calls = [];
  const state = { failDymo: false, failPacking: false, auth: true };
  const context = vm.createContext({ console: { error() {} }, Number, Set,
    router: { post: (name, handler) => handlers.set(name, handler) },
    resolveAuthenticatedRequest: (_req, res) => { if (!state.auth) { res.status(401).json({ success: false }); return null; } return { shop: 'shop-a', session: {} }; },
    normalizeScanBarcode: (value) => String(value || '').trim(), shopifyClient: () => ({}),
    findOrderForShipping: async (args) => { assert.equal(args.includeHypLabels, true); return order; },
    buildPackingOrderLabelPdf: ({ orderNumber }) => ({ pdfBuffer: Buffer.from('packing'), orderNumber }),
    buildPackingLabelCustomerName: () => '', buildPackingLabelCountry: () => '',
    printPackingSlipPdf: async () => { calls.push('packing'); if (state.failPacking) throw new Error('Packing unavailable'); return { printStatus: 'submitted' }; },
    buildHypLabel, buildHypOrderLabels,
    printHypLabels: (labels) => printHypLabels(labels, { printPdf: async () => { calls.push('dymo'); if (state.failDymo) throw new Error('DYMO offline'); return { printStatus: 'submitted' }; } }),
    sessionsStore: { getHypReceiverById: ({ shop, id }) => { assert.equal(shop, 'shop-a'); return id === 1 ? { orderNumber: '#AT12345', sku: 'HYP-AR-M4', variantTitle: 'Tan' } : null; } },
  });
  vm.runInContext(source.slice(source.indexOf("router.post('/api/pick-list/hyp-labels/print'"), source.indexOf("router.post('/api/pick-list-picked-progress'")), context);
  vm.runInContext(source.slice(source.indexOf("router.post('/api/hyp-ar-production/labels/print'"), source.indexOf("router.post('/api/hyp-ar-production/sync'")), context);
  async function call(endpoint, body = { barcode: 'AT12345' }) {
    let data; let status = 200;
    const res = { status(code) { status = code; return res; }, json(value) { data = value; } };
    await handlers.get(endpoint)({ body }, res);
    return { status, data };
  }
  return { calls, state, call };
}

test('order printing submits both labels; a DYMO failure can retry without duplicating the packing label', async () => {
  const { calls, state, call } = routeFixture();
  state.failDymo = true;
  const first = await call('/api/pick-list/packing-slip/print');
  assert.equal(first.status, 200); assert.equal(first.data.success, true); assert.equal(first.data.hypLabels.printStatus, 'failed');
  assert.match(first.data.hypLabels.error, /DYMO offline/); assert.deepEqual(calls, ['packing', 'dymo']);
  state.failDymo = false;
  const retry = await call('/api/pick-list/hyp-labels/print');
  assert.equal(retry.data.hypLabels.labelCount, 3); assert.deepEqual(calls, ['packing', 'dymo', 'dymo']);
});

test('HYP-AR printing resolves receivers in the logged-in shop and rejects invalid selections', async () => {
  const { calls, state, call } = routeFixture();
  assert.equal((await call('/api/hyp-ar-production/labels/print', { receiverIds: [1] })).data.labelCount, 1);
  assert.equal((await call('/api/hyp-ar-production/labels/print', { receiverIds: [2] })).status, 404);
  assert.equal((await call('/api/hyp-ar-production/labels/print', { receiverIds: [1, 1] })).status, 400);
  assert.equal((await call('/api/hyp-ar-production/labels/print', { receiverIds: ['1'] })).status, 400);
  state.auth = false;
  assert.equal((await call('/api/hyp-ar-production/labels/print', { receiverIds: [1] })).status, 401);
  assert.deepEqual(calls, ['dymo']);
});

test('a failed packing submission never also submits DYMO labels', async () => {
  const { calls, state, call } = routeFixture();
  state.failPacking = true;
  assert.equal((await call('/api/pick-list/packing-slip/print')).status, 500);
  assert.deepEqual(calls, ['packing']);
});

test('label printing loads variants and current quantities only for the exact matched order', async () => {
  const source = fs.readFileSync(path.join(__dirname, '../routes.js'), 'utf8');
  const calls = [];
  const context = vm.createContext({ normalizeScanBarcode: (code) => code, getShippingOrderQuery: () => 'search-orders', buildOrderSearchQuery: (code) => code,
    selectExactOrderNode: () => ({ id: 'exact-order', name: '#AT12345' }),
    client: { graphql: async (query, { variables }) => {
      calls.push({ query, variables });
      return query === 'search-orders' ? {} : { data: { order: { lineItems: order.lineItems } } };
    } },
  });
  vm.runInContext(source.slice(source.indexOf('async function findOrderForShipping('), source.indexOf('function buildPackingLabelCustomerName(')), context);
  const result = await vm.runInContext('findOrderForShipping({client,barcode:"AT12345",includeHypLabels:true})', context);
  assert.equal(calls.length, 2); assert.equal(calls[1].variables.id, 'exact-order');
  assert.match(calls[1].query, /currentQuantity/); assert.match(calls[1].query, /selectedOptions/);
  assert.equal(result.lineItems.edges[1].node.variantTitle, 'Tan');
});
