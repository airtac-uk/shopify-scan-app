const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const clean = (value) => JSON.parse(JSON.stringify(value));
const dimensions = { length: 30, width: 20, height: 10, unit: 'centimeter' };
const shipment = {
  shipment_id: 'shipment-1', carrier_id: 'carrier-1', service_code: 'tracked',
  ship_to: { name: 'Customer', city_locality: 'London', country_code: 'GB' },
  ship_from: { name: 'Workshop', country_code: 'GB' },
  insurance_provider: 'carrier',
  customs: { contents: 'merchandise', non_delivery: 'return_to_sender', customs_items: [{ sku: 'A', quantity: 1,
    description: 'Adapter', harmonized_tariff_code: '39269097', country_of_origin: 'GB',
    value: { amount: 100, currency: 'GBP' } }] },
  packages: [{ package_code: 'package', dimensions, weight: { value: 100, unit: 'gram' },
    insured_value: { amount: 100, currency: 'GBP' }, products: [{ sku: 'A', quantity: 1 }] }],
};

function fixture() {
  const requests = [];
  const context = vm.createContext({ URL, console: { log() {}, warn() {} }, module: { exports: {} },
    process: { env: { SHIPSTATION_API_KEY: 'fixture-key', SHIPSTATION_API_BASE_URL: 'https://shipping.fixture' } },
    require(name) {
      assert.equal(name, 'node-fetch');
      return async (url, options) => {
        const body = options.body ? JSON.parse(options.body) : undefined;
        requests.push({ url, method: options.method, body });
        let data;
        if (options.method === 'PUT') data = { ...shipment, ...body };
        else if (url.endsWith('/v2/rates')) data = { rates: [{ rate_id: 'rate-1', shipment_id: 'shipment-1',
          shipping_amount: { amount: 10, currency: 'GBP' }, insurance_amount: { amount: 2, currency: 'GBP' },
          confirmation_amount: { amount: 1, currency: 'GBP' }, other_amount: { amount: .5, currency: 'GBP' } }] };
        else data = shipment;
        return { ok: true, text: async () => JSON.stringify(data) };
      };
    },
  });
  vm.runInContext(fs.readFileSync(path.join(__dirname, '../shipstationService.js'), 'utf8'), context);
  return { service: context.module.exports, requests };
}

for (const count of [1, 2]) {
  test(`${count}-package updates force insurance to none while preserving customs and package measurements`, async () => {
    const f = fixture();
    const packages = Array.from({ length: count }, (_, index) => ({ weightGrams: 500 + index, dimensions,
      insuredValueAmount: 200, insuredValueCurrency: 'GBP', insuranceValueAmount: 300,
      insuredValue: { amount: 400, currency: 'GBP' }, insured_value: { amount: 500, currency: 'GBP' } }));
    await f.service.updateShipmentPackages({ shipmentId: 'shipment-1', packages });
    const sent = f.requests.find((request) => request.method === 'PUT').body;
    assert.equal(sent.packages.length, count);
    assert.equal(sent.packages[0].weight.value, 500);
    assert.deepEqual(sent.packages[0].dimensions, dimensions);
    assert.equal(sent.insurance_provider, 'none');
    assert.ok(sent.packages.every((pkg) => !/insur/i.test(JSON.stringify(pkg))));
    assert.deepEqual(sent.customs, shipment.customs);
    assert.deepEqual(sent.packages[0].products, [{ sku: 'A', quantity: 1 }]);
    assert.equal(sent.service_code, 'tracked');
  });
}

test('rate totals still include every carrier-returned charge', async () => {
  const f = fixture();
  const result = await f.service.getShipmentRatesDetailed('shipment-1', { carrierId: 'carrier-1' });
  assert.deepEqual(clean(result.rates[0].totalAmount), { amount: 13.5, currency: 'GBP' });
  assert.ok(f.requests.every((request) => !/insur/i.test(JSON.stringify(request.body || {}))));
});

test('the shipping route normalizer discards insurance inputs while keeping package measurements', () => {
  const source = fs.readFileSync(path.join(__dirname, '../routes.js'), 'utf8');
  const context = vm.createContext({ inputs: [{ weightGrams: 500, packageDimensions: dimensions, insuredValueAmount: 100, insuranceValueCurrency: 'GBP' }] });
  vm.runInContext(source.slice(source.indexOf('function normalizeShippingPackageDimensionsInput('), source.indexOf('async function upsertRemoteShippingLabels(')), context);
  assert.deepEqual(clean(vm.runInContext('normalizeShippingPackagesInput(inputs)', context)), [{ weightGrams: 500, dimensions }]);
});

test('package contents remain assignable without calculating insured values or changing rate inputs', () => {
  const context = vm.createContext({ console, URL,
    document: { cookie: '', addEventListener() {} }, window: { location: { origin: 'https://fixture' } },
  });
  vm.runInContext(fs.readFileSync(path.join(__dirname, '../../frontend/public/js/pick-list.js'), 'utf8'), context);
  vm.runInContext(`
    verifyItems = [{key:'sku-a',sku:'A',productName:'Part A',requiredQty:2,unitValueAmount:100,valueCurrency:'GBP'}];
    shippingPanelState = { ...shippingPanelState, shipment:{shipmentId:'shipment-1'}, packages:[
      makeShippingPackageRow({weightGrams:500,packagePresetKey:'custom',packageDimensions:{length:30,width:20,height:10,unit:'centimeter'}})
    ] };
  `, context);
  const packages = clean(vm.runInContext('getNormalizedShippingPackages()', context));
  assert.deepEqual(packages, [{ weightGrams: 500, packageDimensions: dimensions }]);
  const before = vm.runInContext('getShippingRateInputSignature()', context);
  vm.runInContext('verifyItems[0].unitValueAmount = 500', context);
  assert.equal(vm.runInContext('getShippingRateInputSignature()', context), before);
  assert.equal(vm.runInContext('getShippingAssignableItems().length', context), 2);
  assert.equal(vm.runInContext('getShippingAllocationRows()[0].requiredQty', context), 2);
});

test('label purchases require a quote with insurance none; existing labels can still be reused', async () => {
  const source = fs.readFileSync(path.join(__dirname, '../routes.js'), 'utf8');
  let handler; let purchases = 0; let provider = 'carrier'; let existing = [];
  const context = vm.createContext({ console: { error() {} },
    router: { post: (_path, callback) => { handler = callback; } },
    resolveAuthenticatedRequest: () => ({ shop: 'shop', session: {} }),
    sessionsStore: {
      getShippingQuote: () => ({ barcode: 'AT12345', shipmentId: 'shipment-1', rateId: 'rate-1', shipment: { raw: { insurance_provider: provider } } }),
      markShippingQuotePurchased() {}, upsertShippingLabel: ({ label }) => label,
    },
    shopifyClient: () => ({}), findOrderForShipping: async () => ({ name: '#AT12345' }),
    getOrderWorkflowBlock: () => null, getOrderPaymentState: () => ({ canShip: true }), getShippingLabelPurchaseBlock: () => null,
    getKnownShippingLabelsForShipment: async () => existing, isReusableShippingLabel: () => true,
    purchaseLabelForRate: async () => { purchases += 1; return { labelId: 'new-label' }; },
    tryPrintStoredShippingLabel: async ({ label }) => label, summarizeShippingLabel: (label) => label,
  });
  vm.runInContext(source.slice(source.indexOf("router.post('/api/pick-list/shipping/labels',"), source.indexOf("router.post('/api/pick-list/shipping/labels/:labelId/print',")), context);
  async function call() {
    let data, status = 200;
    const res = { status(code) { status = code; return res; }, json(value) { data = value; } };
    await handler({ body: { quoteId: 'quote-1' } }, res);
    return { status, data };
  }
  assert.equal((await call()).status, 409); assert.equal(purchases, 0);
  provider = undefined;
  assert.equal((await call()).status, 409); assert.equal(purchases, 0);
  provider = 'none';
  assert.equal((await call()).status, 200); assert.equal(purchases, 1);
  provider = 'carrier'; existing = [{ labelId: 'existing-label' }];
  const reused = await call();
  assert.equal(reused.data.reusedExistingLabel, true); assert.equal(purchases, 1);
});
