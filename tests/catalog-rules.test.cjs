const assert = require('node:assert/strict');
const { test } = require('node:test');
require('reflect-metadata');
const { Prisma } = require('@prisma/client');
const { CatalogService, measuresField, purchaseUrlField } = require('../dist/api/catalog/catalog.js');
const { formsCycle } = require('../dist/api/catalog/recipe.js');

const unused = { movements: 0, kitComponents: 0, inventoryRows: 0, recipe: 0, colorRecipe: 0, usedInRecipes: 0, productionItems: 0, productionInputs: 0 };

test('finds a product that would consume itself through another input', () => {
  const edges = [{ productId: 'b', inputId: 'c' }, { productId: 'c', inputId: 'a' }];
  assert.equal(formsCycle('a', ['b'], edges), true);
  assert.equal(formsCycle('a', ['c'], edges), true);
});

test('accepts shared inputs and replaces the previous recipe of the product', () => {
  assert.equal(formsCycle('a', ['b', 'c'], [{ productId: 'b', inputId: 'd' }, { productId: 'c', inputId: 'd' }]), false);
  assert.equal(formsCycle('a', ['b'], [{ productId: 'a', inputId: 'a' }]), false);
});

test('a purchase link must be a plain http or https address', () => {
  for (const url of ['https://loja.example/item?id=1', 'http://loja.example']) assert.equal(purchaseUrlField.safeParse(url).success, true, url);
  for (const url of ['javascript:alert(1)', 'data:text/html,x', 'ftp://loja.example', 'loja.example', 'https://', 'https://user:senha@loja.example']) {
    assert.equal(purchaseUrlField.safeParse(url).success, false, url);
  }
});

test('extra measures are exact, positive and not repeated', () => {
  const row = (name, value = '1.5') => ({ name, value, unit: 'mm' });
  assert.equal(measuresField.parse([row('Passo', '0.123456789012')])[0].value.toFixed(), '0.123456789012');
  assert.equal(measuresField.safeParse([row('Passo'), row('Bico')]).success, true);
  assert.equal(measuresField.safeParse([row('Passo'), row('passo')]).success, false);
  assert.equal(measuresField.safeParse([row('Passo', '0')]).success, false);
});

test('the stock view reads products through an explicit field list', async () => {
  const queries = {};
  const d = value => new Prisma.Decimal(value);
  // One product with the pricing columns, which feed the suggestion and must not leave the API.
  const row = {
    id: 'p', quantity: d(1), currentCost: d(60), salePrice: null, marginPercent: d(40), minStock: null, wastePercent: d(5), printMinutes: d(30),
    type: { isManufactured: false }, printer: null, recipe: [], colorRecipe: [], costs: [{ costItem: { id: 'c', name: 'Taxa', mode: 'PERCENT', base: 'SALE', value: d(10), active: true } }],
  };
  const capture = (name, rows = []) => async args => { queries[name] = args; return rows; };
  const db = {
    product: { findMany: capture('product', [row]) }, kit: { findMany: capture('kit') },
    productionConsumption: { findMany: async () => [] }, productionSlotItem: { groupBy: async () => [], findMany: async () => [] }, productionItem: { groupBy: async () => [], findMany: async () => [] }, saleItem: { groupBy: async () => [], findMany: async () => [] }, saleKitComponent: { groupBy: async () => [], findMany: async () => [] }, productionSettings: { findUniqueOrThrow: async () => ({ energyRate: d(0) }) },
  };
  const view = await new CatalogService(db).stockView();
  const componentQuery = queries.kit.include.components.include.product;
  for (const query of [queries.product, componentQuery]) {
    assert.equal(query.include, undefined);
    assert.equal(query.select.currentCost, true);
    assert.equal(query.select.revision, undefined);
  }
  assert.equal(componentQuery.select.wastePercent, undefined);
  const [product] = view.products;
  for (const key of ['wastePercent', 'printMinutes', 'printer', 'recipe', 'colorRecipe', 'costs']) assert.equal(key in product, false, key);
  // 60 ÷ (1 − 40% − 10%) = 120
  assert.equal(product.suggestedPrice.toFixed(), '120');
});

function service(usage, unitFamily = 'mass') {
  const calls = [];
  const record = name => async args => { calls.push(name); return args; };
  const stored = {
    sku: 'P-1', name: 'Produto', type: { name: 'Produto normal' }, unitId: 'g', unit: { symbol: 'g', familyId: 'mass' }, group: null, brand: null, color: null, department: null, purchaseUrl: null, measures: [], links: [], _count: usage,
  };
  const tx = {
    reference: { findMany: async () => [] },
    unit: { findUnique: async () => ({ id: 'new', familyId: unitFamily }) },
    product: { findUnique: async () => stored, findUniqueOrThrow: async () => stored, update: record('update'), delete: record('delete') },
    inventoryRow: { deleteMany: record('rows') },
  };
  const files = {
    releaseProductFiles: async () => { calls.push('files'); return { ids: ['f1'], names: ['a.pdf'] }; },
    purge: async ids => { calls.push('purge ' + ids.join()); },
  };
  return { catalog: new CatalogService({ $transaction: work => work(tx) }, files), calls, tx };
}

const change = { name: 'Produto', unitId: 'new' };

test('a product with history stays in its unit family', async () => {
  const { catalog, calls, tx } = service({ ...unused, movements: 1 }, 'volume');
  await assert.rejects(catalog.updateProduct(tx, 'id', change), { status: 409 });
  assert.deepEqual(calls, []);
});

test('a product with history can use another unit of the same family', async () => {
  const { catalog, calls, tx } = service({ ...unused, movements: 1 });
  await catalog.updateProduct(tx, 'id', change);
  assert.deepEqual(calls, ['update']);
});

test('an unused product can move to another family', async () => {
  const { catalog, calls, tx } = service(unused, 'volume');
  await catalog.updateProduct(tx, 'id', change);
  assert.deepEqual(calls, ['update']);
});

for (const field of Object.keys(unused)) {
  test('a product is not deleted when it has ' + field, async () => {
    const { catalog, calls } = service({ ...unused, [field]: 1 });
    await assert.rejects(catalog.deleteProduct('id'), { status: 409 });
    assert.deepEqual(calls, []);
  });
}

function typeService(products) {
  const deleted = [];
  const tx = { productType: {
    findUnique: async () => ({ name: 'Resina', isInput: true, isManufactured: false, _count: { products } }),
    delete: async ({ where }) => { deleted.push(where.id); },
  } };
  return { catalog: new CatalogService({ $transaction: work => work(tx) }), deleted };
}

test('the default product type is never deleted', async () => {
  const { catalog, deleted } = typeService(0);
  await assert.rejects(catalog.deleteProductType('00000000-0000-4000-8000-000000000001'), { status: 409 });
  assert.deepEqual(deleted, []);
});

test('a product type in use is not deleted', async () => {
  const { catalog, deleted } = typeService(2);
  await assert.rejects(catalog.deleteProductType('type'), { status: 409 });
  assert.deepEqual(deleted, []);
});

test('an unused product type is deleted', async () => {
  const { catalog, deleted } = typeService(0);
  assert.deepEqual(await catalog.deleteProductType('type'), { id: 'type' });
  assert.deepEqual(deleted, ['type']);
});

function unitService({ isBase = false, products = 0, used = 0 } = {}) {
  const calls = [];
  const unit = { id: 'kg', symbol: 'kg', factor: new Prisma.Decimal(1000), isBase, familyId: 'mass', family: { name: 'Peso' }, _count: { products } };
  const tx = {
    product: { count: async () => used },
    unit: {
      findUnique: async () => unit,
      update: async ({ data }) => { calls.push('update'); return { ...unit, ...data }; },
      delete: async () => { calls.push('delete'); },
    },
  };
  return { catalog: new CatalogService({ $transaction: work => work(tx) }), calls };
}
const factor = value => ({ symbol: 'quilo', factor: new Prisma.Decimal(value) });

test('a unit can always be renamed, keeping its factor', async () => {
  const { catalog, calls } = unitService({ used: 1 });
  assert.equal((await catalog.updateUnit('kg', factor('1000'))).symbol, 'quilo');
  assert.deepEqual(calls, ['update']);
});

test('a factor only changes while the family is unused and the unit is not the base', async () => {
  for (const state of [{ used: 1 }, { isBase: true }]) {
    const { catalog, calls } = unitService(state);
    await assert.rejects(catalog.updateUnit('kg', factor('100')), { status: 409 });
    assert.deepEqual(calls, []);
  }
  const { catalog, calls } = unitService();
  await catalog.updateUnit('kg', factor('100'));
  assert.deepEqual(calls, ['update']);
});

test('a unit is deleted only when nothing depends on it', async () => {
  for (const state of [{ isBase: true }, { products: 1 }, { used: 1 }]) {
    const { catalog, calls } = unitService(state);
    await assert.rejects(catalog.deleteUnit('kg'), { status: 409 });
    assert.deepEqual(calls, []);
  }
  const { catalog, calls } = unitService();
  assert.deepEqual(await catalog.deleteUnit('kg'), { id: 'kg' });
  assert.deepEqual(calls, ['delete']);
});

function familyService(products) {
  const calls = [];
  const tx = {
    product: { count: async () => products },
    unit: { deleteMany: async () => { calls.push('units'); } },
    unitFamily: {
      findUnique: async () => ({ id: 'mass', name: 'Peso', units: [{ symbol: 'g' }] }),
      delete: async () => { calls.push('family'); },
    },
  };
  return { catalog: new CatalogService({ $transaction: work => work(tx) }), calls };
}

test('a family is deleted with its units only when it has no products', async () => {
  const blocked = familyService(1);
  await assert.rejects(blocked.catalog.deleteFamily('mass'), { status: 409 });
  assert.deepEqual(blocked.calls, []);
  const free = familyService(0);
  await free.catalog.deleteFamily('mass');
  assert.deepEqual(free.calls, ['units', 'family']);
});

test('an unused product is deleted with its count rows and files, whose content goes after the commit', async () => {
  const { catalog, calls } = service(unused);
  assert.deepEqual(await catalog.deleteProduct('id'), { id: 'id' });
  assert.deepEqual(calls, ['rows', 'files', 'delete', 'purge f1']);
});
