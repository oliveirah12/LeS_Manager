const assert = require('node:assert/strict');
const { test } = require('node:test');
const { addDays, quoteActions, quoteBlock } = require('../dist/api/quotes/rules.js');

test('each situation allows only its own actions', () => {
  assert.deepEqual(quoteActions('DRAFT'), ['edit', 'send', 'approve', 'reject']);
  assert.deepEqual(quoteActions('SENT'), ['edit', 'approve', 'reject']);
  assert.deepEqual(quoteActions('APPROVED'), []);
  assert.deepEqual(quoteActions('REJECTED'), ['delete']);
});

test('a refused action explains the rule', () => {
  assert.equal(quoteBlock('SENT', 'edit'), null);
  assert.match(quoteBlock('APPROVED', 'edit'), /rascunho ou enviado/);
  assert.match(quoteBlock('SENT', 'delete'), /recusado/);
  assert.match(quoteBlock('SENT', 'send'), /rascunho/);
});

test('the validity counts calendar days across months and years', () => {
  assert.equal(addDays('2026-11-25', 15), '2026-12-10');
  assert.equal(addDays('2026-12-20', 15), '2027-01-04');
  assert.equal(addDays('2028-02-28', 1), '2028-02-29');
});

test('a quote costs the chosen brand, and only stock access reveals its balance', async () => {
  require('reflect-metadata');
  const { Prisma } = require('@prisma/client');
  const { QuoteService } = require('../dist/api/quotes/quotes.js');
  const d = value => new Prisma.Decimal(value);
  const unit = { symbol: 'g', familyId: 'mass', family: { units: [{ symbol: 'g' }] } };
  const color = { id: 'red', typeId: 't', groupId: null, colorId: 'c', familyId: 'mass', type: { name: 'Filamento' }, group: null, color: { name: 'Vermelho' } };
  const roll = (id, quantity, cost) => ({
    id, sku: id, name: id, brand: null, typeId: 't', groupId: null, colorId: 'c', quantity: d(quantity), currentCost: d(cost), lastPurchaseExpense: null, unit,
  });
  const rolls = [roll('barata', 1000, '0.08'), roll('cara', 1000, '0.14')];
  const product = {
    id: 'p', sku: 'P', name: 'Peça', active: true, imageFileId: null, quantity: d(40), currentCost: d(2), salePrice: d(9), marginPercent: null, wastePercent: d(0), printMinutes: null,
    type: { isManufactured: true }, unit, costs: [], recipe: [], colorRecipe: [{ quantity: d(25), colorInput: color }],
  };
  const quote = (colorBrands, recipeColors = [], fromStock = d(0)) => ({
    id: 'q', number: 1, status: 'DRAFT', details: [], estimatedMinutes: 60, validUntil: new Date('2099-01-01'), printer: { id: 'i', name: 'I', powerWatts: d(0), hourlyCost: d(0) },
    user: { name: 'U' }, productionOrder: null, discountPercent: d(0), paymentMethod: null, paymentMethodId: null, feePercent: null, expenses: [], colorBrands, inputs: [],
    slots: [{ position: 1, printerId: 'i', plannedStart: null, minutes: 60, items: [], printer: { id: 'i', name: 'I', powerWatts: d(0), hourlyCost: d(0) } }],
    items: [{ productId: 'p', quantity: d(10), fromStock, salePrice: d(9), marginPercent: null, product, recipeInputs: [], recipeColors }],
  });
  const overview = (stored, seeCosts) => new QuoteService({
    quote: { findMany: async () => [stored], count: async () => 1 }, printer: { findMany: async () => [] }, paymentMethod: { findMany: async () => [] },
    product: { findMany: async ({ where }) => where.type?.isInput ? [] : where.OR.some(row => row.colorId) ? rolls : [product] },
    companySettings: { findUniqueOrThrow: async () => ({ quoteValidityDays: 15 }) }, productionSettings: { findUniqueOrThrow: async () => ({ energyRate: d(0) }) },
    productionConsumption: { groupBy: async () => [] }, productionSlotItem: { groupBy: async () => [] }, productionItem: { groupBy: async () => [], findMany: async () => [] }, saleItem: { groupBy: async () => [], findMany: async () => [] }, saleKitComponent: { groupBy: async () => [], findMany: async () => [] }, colorInput: { findMany: async () => [color] },
  }).overview({ page: 1 }, seeCosts);
  const chosen = quote([{ colorInputId: 'red', inputId: 'cara', input: rolls[1] }]);
  const [priced] = (await overview(chosen, true)).quotes;
  assert.equal(priced.budget.materialCost.toString(), '35');
  assert.deepEqual([priced.colors[0].brand.needed.toString(), priced.colors[0].brand.free.toString(), priced.colors[0].brand.block], ['250', '1000', null]);
  // Quotes saved before the choice existed keep the average: 250 × 0.11.
  const [average] = (await overview(quote([]), true)).quotes;
  assert.deepEqual([average.budget.materialCost.toString(), average.colors[0].brand], ['27.5', null]);
  const hidden = await overview(chosen, false);
  assert.equal(hidden.quotes[0].colors[0].brand.id, 'cara');
  assert.doesNotMatch(JSON.stringify(hidden), /"(free|needed|currentCost|materialCost)"/);
  // A recipe edited for the quote prices it instead of the registered one: 10 pieces × 10 g × 0.14.
  const edited = quote([{ colorInputId: 'red', inputId: 'cara', input: rolls[1] }], [{ productId: 'p', colorInputId: 'red', quantity: d(10), colorInput: color }]);
  const [custom] = (await overview(edited, true)).quotes;
  assert.deepEqual([custom.budget.materialCost.toString(), custom.items[0].recipe.colors[0].quantity.toString(), custom.colors[0].brand.needed.toString()], ['14', '10', '100']);
  assert.equal((await overview(chosen, true)).quotes[0].items[0].recipe, null);
  assert.equal('recipe' in (await overview(edited, false)).quotes[0].items[0], false);
  // 4 of the 10 come from stock at 2.00: the 6 produced take 150 g at 0.14 (21), and a piece costs (8 + 21) ÷ 10.
  const [mixed] = (await overview(quote([{ colorInputId: 'red', inputId: 'cara', input: rolls[1] }], [], d(4)), true)).quotes;
  const line = mixed.budget.items[0];
  assert.deepEqual([mixed.budget.materialCost.toString(), mixed.budget.stockCost.toString(), mixed.budget.totalCost.toString(), line.unitCost.toString(), line.producedUnitCost.toString()],
    ['21', '8', '29', '2.9', '3.5']);
  assert.equal(mixed.colors[0].brand.needed.toString(), '150');
});

test('quotes merged into one order must agree on the recipe of a shared product', () => {
  const { Prisma } = require('@prisma/client');
  const { sharedRecipes } = require('../dist/api/quotes/import.js');
  const d = value => new Prisma.Decimal(value);
  const item = (number, productId, inputs) => ({
    productId, product: { sku: productId.toUpperCase() }, quote: { number },
    recipeInputs: inputs.map(([inputId, quantity]) => ({ inputId, quantity: d(quantity) })), recipeColors: [],
  });
  const recipes = sharedRecipes([item(1, 'vase', [['pla', '12']]), item(2, 'vase', [['pla', '12.000']]), item(1, 'cup', [])]);
  assert.deepEqual([...recipes.keys()], ['vase']);
  assert.equal(recipes.get('vase').recipe[0].quantity.toFixed(), '12');
  assert.throws(() => sharedRecipes([item(1, 'vase', [['pla', '12']]), item(2, 'vase', [])]), /VASE tem fichas diferentes nos orçamentos #1 e #2/);
});

test('several quotes become one draft order with each discount in the price', () => {
  const { Prisma } = require('@prisma/client');
  const { mergeQuotes } = require('../dist/api/quotes/import.js');
  const d = value => new Prisma.Decimal(value);
  const quote = (number, discount, extra) => ({
    id: 'q' + number, number, customerName: 'Cliente ' + number, discountPercent: d(discount), paymentMethodId: 'pix', feePercent: null,
    slots: [{ printerId: 'p1', minutes: 60, plannedStart: null, items: [] }], expenses: [{ title: 'Frete', value: d('7') }],
    inputs: [], colorBrands: [], ...extra,
  });
  const draft = mergeQuotes([
    quote(1, '10', {
      items: [{ productId: 'vase', quantity: d('3'), fromStock: d(0), salePrice: d('20'), marginPercent: d('40') }],
      inputs: [{ inputId: 'bag', quantity: d('3'), allocation: 'EQUAL' }],
      colorBrands: [{ colorInputId: 'black', inputId: 'brand-a', sku: 'PLA-A', color: 'PLA · Preto' }],
    }),
    quote(2, '0', {
      items: [{ productId: 'vase', quantity: d('1'), fromStock: d(0), salePrice: d('10'), marginPercent: d('25') }, { productId: 'cup', quantity: d('2'), fromStock: d(0), salePrice: d('5'), marginPercent: null }],
      inputs: [{ inputId: 'bag', quantity: d('1'), allocation: 'VALUE' }],
      colorBrands: [{ colorInputId: 'black', inputId: 'brand-b', sku: 'PLA-B', color: 'PLA · Preto' }],
      paymentMethodId: 'card',
    }),
  ]);
  // 3 × 18 + 1 × 10 = 64 over 4 pieces. The first quote keeps the margin, the allocation and the brand.
  assert.deepEqual(draft.items.map(item => [item.productId, item.quantity.toFixed(), item.salePrice.toFixed(), item.marginPercent?.toFixed() ?? null]),
    [['vase', '4', '16', '40'], ['cup', '2', '5', null]]);
  assert.deepEqual(draft.extraInputs.map(row => [row.inputId, row.quantity.toFixed(), row.allocation]), [['bag', '4', 'EQUAL']]);
  assert.deepEqual(draft.colorBrands, [{ colorInputId: 'black', inputId: 'brand-a' }]);
  assert.deepEqual(draft.conflicts, ['PLA · Preto: o orçamento #2 usa PLA-B, e ficou PLA-A, do orçamento #1.']);
  assert.deepEqual(draft.expenses.map(row => row.title), ['#1 · Frete', '#2 · Frete']);
  assert.equal(draft.slots.length, 2);
  // Different payments leave the choice to the order.
  assert.equal(draft.paymentMethodId, null);
  assert.equal(draft.notes, 'Orçamentos #1 · Cliente 1; #2 · Cliente 2');
  // A single quote keeps its own titles and payment.
  const single = mergeQuotes([quote(3, '0', { items: [{ productId: 'cup', quantity: d('1'), fromStock: d(0), salePrice: d('3'), marginPercent: null }] })]);
  assert.deepEqual([single.expenses[0].title, single.paymentMethodId, single.notes], ['Frete', 'pix', 'Orçamento #3 · Cliente 3']);
});

test('pieces from stock stay off the plates and the costing, and merged quotes add them up', () => {
  const { Prisma } = require('@prisma/client');
  const { mergeQuotes } = require('../dist/api/quotes/import.js');
  const { productionCosting } = require('../dist/api/stock/cost.js');
  const { plateContents } = require('../dist/api/production/slots.js');
  const d = value => new Prisma.Decimal(value);
  // 30 mini Jesus, 20 from stock: the plate prints 10, and a line only from stock is not printed at all.
  const [plate] = plateContents([{}], [{ productId: 'jesus', quantity: d(10), sku: 'J' }, { productId: 'cup', quantity: d(0), sku: 'C' }]);
  assert.deepEqual(plate.items.map(item => [item.productId, item.quantity.toFixed()]), [['jesus', '10']]);
  const costing = productionCosting({
    items: [{ productId: 'jesus', planned: d(10), lost: d(0) }, { productId: 'cup', planned: d(0), lost: d(0) }],
    rows: [{ productId: 'jesus', inputId: 'pla', planned: d(120), familyId: 'mass', unitCost: d('0.1') }], used: new Map(), machineCost: d(6), absorbLoss: false,
    expenses: [{ inputId: null, value: d(4) }],
  });
  assert.deepEqual(costing.items.map(item => [item.productId, item.totalCost.toFixed(), item.unitCost?.toFixed() ?? null]), [['jesus', '22', '2.2'], ['cup', '0', null]]);
  const quote = (number, quantity, fromStock) => ({
    id: 'q' + number, number, customerName: 'C', discountPercent: d(0), paymentMethodId: null, feePercent: null, slots: [], expenses: [], inputs: [], colorBrands: [],
    items: [{ productId: 'jesus', quantity: d(quantity), fromStock: d(fromStock), salePrice: d(10), marginPercent: null }],
  });
  const [line] = mergeQuotes([quote(1, '30', '20'), quote(2, '5', '0')]).items;
  assert.deepEqual([line.quantity.toFixed(), line.fromStock.toFixed(), line.salePrice.toFixed()], ['15', '20', '10']);
});
