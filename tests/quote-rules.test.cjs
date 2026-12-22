const assert = require('node:assert/strict');
const { test } = require('node:test');
const { addDays, consolidatedPrice, lineTotal, quoteActions, quoteBlock } = require('../dist/api/quotes/rules.js');

test('each situation allows only its own actions', () => {
  assert.deepEqual(quoteActions('DRAFT'), ['edit', 'send', 'approve', 'reject', 'cancel']);
  assert.deepEqual(quoteActions('SENT'), ['edit', 'approve', 'reject', 'cancel']);
  assert.deepEqual(quoteActions('APPROVED'), []);
  assert.deepEqual(quoteActions('REJECTED'), ['delete']);
  assert.deepEqual(quoteActions('CANCELED'), ['delete']);
});

test('a refused action explains the rule', () => {
  assert.equal(quoteBlock('SENT', 'edit'), null);
  assert.match(quoteBlock('APPROVED', 'edit'), /elaboração ou enviado/);
  assert.match(quoteBlock('SENT', 'delete'), /recusado ou cancelado/);
  assert.match(quoteBlock('SENT', 'send'), /elaboração/);
  assert.match(quoteBlock('APPROVED', 'cancel'), /pela ordem ou pela venda/);
});

test('the validity counts calendar days across months and years', () => {
  assert.equal(addDays('2026-11-25', 15), '2026-12-10');
  assert.equal(addDays('2026-12-20', 15), '2027-01-04');
  assert.equal(addDays('2028-02-28', 1), '2028-02-29');
});

test('a quote costs what its plates consume at the chosen brand, and only stock access reveals it', async () => {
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
    printerId: null, type: { isManufactured: true }, unit, costs: [], recipe: [], colorRecipe: [{ quantity: d(25), colorInput: color }],
  };
  const printer = { id: 'i', name: 'I', powerWatts: d(0), hourlyCost: d(0) };
  const quote = ({ brand = 'cara', grams = '250', loss = '0', fromStock = '0', stockPrice = null, recipeColors = [], expenses = [] } = {}) => ({
    id: 'q', number: 1, status: 'DRAFT', details: [], estimatedMinutes: 60, validUntil: new Date('2099-01-01'), printer, customer: null, customerId: null,
    customerName: 'C', customerContact: null, paymentTerms: null, cancelReason: null,
    user: { name: 'U' }, productionOrder: null, sale: null, discountPercent: d(0), paymentMethod: null, paymentMethodId: null, feePercent: null, expenses,
    colorBrands: brand ? [{ colorInputId: 'red', inputId: brand, input: rolls.find(row => row.id === brand), colorInput: color }] : [],
    slots: [{
      position: 1, printerId: 'i', minutes: 60, lossPercent: d(loss), printer, items: [{ productId: 'p', quantity: d(10).minus(fromStock) }],
      inputs: [{ productId: 'p', inputId: null, colorInputId: 'red', quantity: d(grams), input: null, colorInput: color }],
    }],
    items: [{
      productId: 'p', quantity: d(10), fromStock: d(fromStock), salePrice: d(9), stockPrice: stockPrice && d(stockPrice), marginPercent: null, product,
      recipeInputs: [], recipeColors, extras: [], itemExpenses: [],
    }],
  });
  const overview = (stored, seeCosts) => new QuoteService({
    quote: { findMany: async () => [stored], count: async () => 1 }, printer: { findMany: async () => [] }, paymentMethod: { findMany: async () => [] },
    product: { findMany: async ({ where }) => where.type?.isInput ? [] : where.OR.some(row => row.colorId) ? rolls : [product] },
    companySettings: { findUniqueOrThrow: async () => ({ quoteValidityDays: 15 }) }, productionSettings: { findUniqueOrThrow: async () => ({ energyRate: d(0) }) },
    productionConsumption: { findMany: async () => [] }, productionSlotItem: { groupBy: async () => [] }, productionItem: { groupBy: async () => [], findMany: async () => [] }, saleItem: { groupBy: async () => [], findMany: async () => [] }, saleKitComponent: { groupBy: async () => [], findMany: async () => [] }, colorInput: { findMany: async () => [color] },
  }).overview({ page: 1 }, seeCosts);
  // 250 g at 0.14.
  const [priced] = (await overview(quote(), true)).quotes;
  assert.equal(priced.budget.materialCost.toString(), '35');
  assert.deepEqual([priced.colors[0].brand.needed.toString(), priced.colors[0].brand.free.toString(), priced.colors[0].brand.block], ['250', '1000', null]);
  // Without a brand the color costs the average of its brands: 250 × 0.11.
  const [average] = (await overview(quote({ brand: null }), true)).quotes;
  assert.deepEqual([average.budget.materialCost.toString(), average.colors[0].brand], ['27.5', null]);
  // The plate's lost material grows what it takes: 275 g.
  const [lossy] = (await overview(quote({ loss: '10' }), true)).quotes;
  assert.deepEqual([lossy.budget.materialCost.toString(), lossy.colors[0].brand.needed.toString()], ['38.5', '275']);
  const hidden = await overview(quote(), false);
  assert.equal(hidden.quotes[0].colors[0].brand.id, 'cara');
  assert.equal('inputs' in hidden.quotes[0].slots[0], false);
  assert.doesNotMatch(JSON.stringify(hidden), /"(free|needed|currentCost|materialCost|budget)":[^n]/);
  // An edited recipe shows with stock access only. What prices the quote is still the plate.
  const edited = quote({ grams: '100', recipeColors: [{ productId: 'p', colorInputId: 'red', quantity: d(10), colorInput: color }] });
  const [custom] = (await overview(edited, true)).quotes;
  assert.deepEqual([custom.budget.materialCost.toString(), custom.items[0].recipe.colors[0].quantity.toString(), custom.slots[0].inputs[0].label], ['14', '10', 'Filamento · Vermelho']);
  assert.equal(priced.items[0].recipe, null);
  assert.equal('recipe' in (await overview(edited, false)).quotes[0].items[0], false);
  // 4 of the 10 come from stock at 2.00 and sell at 7: the 6 produced take 150 g at 0.14 (21), and a piece costs (8 + 21) ÷ 10.
  const [mixed] = (await overview(quote({ grams: '150', fromStock: '4', stockPrice: '7' }), true)).quotes;
  const line = mixed.budget.items[0];
  assert.deepEqual([mixed.budget.materialCost.toString(), mixed.budget.stockCost.toString(), mixed.budget.totalCost.toString(), line.unitCost.toString(), line.productionUnitCost.toString()],
    ['21', '8', '29', '2.9', '3.5']);
  // The customer sees one price: (4 × 7 + 6 × 9) ÷ 10.
  assert.deepEqual([mixed.items[0].price.toString(), mixed.items[0].total.toString(), mixed.sale.gross.toString()], ['8.2', '82', '82']);
  // A general expense always costs; a charged one is also billed after the discount.
  const [freight] = (await overview(quote({ expenses: [{ title: 'Frete', value: d(10), charged: true }, { title: 'Caixa', value: d(3), charged: false }] }), true)).quotes;
  assert.deepEqual([freight.budget.totalCost.toString(), freight.sale.charges.toString(), freight.sale.total.toString(), freight.expenses.map(row => row.charged)],
    ['48', '10', '100', [true, false]]);
});

test('a line with pieces from stock sells them at their own price, and the customer sees the average', () => {
  const { Prisma } = require('@prisma/client');
  const d = value => new Prisma.Decimal(value);
  const line = (quantity, fromStock, salePrice, stockPrice) => ({ quantity: d(quantity), fromStock: d(fromStock), salePrice: d(salePrice), stockPrice: stockPrice && d(stockPrice) });
  assert.deepEqual([lineTotal(line(10, 4, 9, 7)).toFixed(), consolidatedPrice(line(10, 4, 9, 7)).toFixed()], ['82', '8.2']);
  // Without its own price, the stock follows the produced one.
  assert.deepEqual([lineTotal(line(3, 1, 10, null)).toFixed(), consolidatedPrice(line(3, 1, 10, null)).toFixed()], ['30', '10']);
  assert.equal(consolidatedPrice(line(3, 0, '10', '1')).toFixed(), '10');
});

test('several quotes become one draft order with each discount in the price', () => {
  const { Prisma } = require('@prisma/client');
  const { mergeQuotes } = require('../dist/api/quotes/import.js');
  const d = value => new Prisma.Decimal(value);
  const item = (productId, quantity, salePrice, marginPercent, extra = {}) => ({
    productId, sku: productId.toUpperCase(), quantity: d(quantity), fromStock: d(0), salePrice: d(salePrice), stockPrice: null, marginPercent: marginPercent && d(marginPercent),
    extras: [], expenses: [], ...extra,
  });
  const quote = (number, discount, extra) => ({
    id: 'q' + number, number, customerId: null, customerName: 'Cliente ' + number, customerContact: null, discountPercent: d(discount), paymentMethodId: 'pix', feePercent: null,
    slots: [{ printerId: 'p1', minutes: 60, lossPercent: d(5), items: [], inputs: [{ productId: 'vase', inputId: null, colorInputId: 'black', quantity: d(30) }] }],
    expenses: [{ title: 'Frete', value: d('7'), charged: true }], colorBrands: [], ...extra,
  });
  const draft = mergeQuotes([
    quote(1, '10', {
      items: [item('vase', '3', '20', '40', { extras: [{ inputId: 'bag', quantity: d(3) }], expenses: [{ title: 'Pintura', value: d(6) }] })],
      colorBrands: [{ colorInputId: 'black', inputId: 'brand-a', sku: 'PLA-A', color: 'PLA · Preto' }],
    }),
    quote(2, '0', {
      items: [item('vase', '1', '10', '25', { extras: [{ inputId: 'bag', quantity: d(1) }] }), item('cup', '2', '5', null)],
      colorBrands: [{ colorInputId: 'black', inputId: 'brand-b', sku: 'PLA-B', color: 'PLA · Preto' }],
      paymentMethodId: 'card',
    }),
  ]);
  // 3 × 18 + 1 × 10 = 64 over 4 pieces. The first quote keeps the margin and the brand.
  assert.deepEqual(draft.items.map(row => [row.productId, row.quantity.toFixed(), row.salePrice.toFixed(), row.marginPercent?.toFixed() ?? null]),
    [['vase', '4', '16', '40'], ['cup', '2', '5', null]]);
  assert.deepEqual(draft.items[0].extras.map(row => [row.inputId, row.quantity.toFixed()]), [['bag', '4']]);
  assert.deepEqual(draft.colorBrands, [{ colorInputId: 'black', inputId: 'brand-a' }]);
  assert.deepEqual(draft.conflicts, ['PLA · Preto: o orçamento #2 usa PLA-B, e ficou PLA-A, do orçamento #1.']);
  // The general expenses, and each product's own tied to that product.
  assert.deepEqual(draft.expenses.map(row => [row.title, row.productId]), [['#1 · Frete', null], ['#1 · Pintura', 'vase'], ['#2 · Frete', null]]);
  // The plates come pending, with their loss and consumption.
  assert.deepEqual(draft.slots.map(slot => [slot.plannedStart, slot.lossPercent.toFixed(), slot.inputs.length]), [[null, '5', 1], [null, '5', 1]]);
  // Different payments or customers leave the choice to the order.
  assert.deepEqual([draft.paymentMethodId, draft.customerName], [null, null]);
  assert.equal(draft.notes, 'Orçamentos #1 · Cliente 1; #2 · Cliente 2');
  // A single quote keeps its own titles, payment and customer.
  const single = mergeQuotes([quote(3, '0', { customerId: 'c3', customerContact: '99', items: [item('cup', '1', '3', null)] })]);
  assert.deepEqual([single.expenses[0].title, single.paymentMethodId, single.notes, single.customerId, single.customerName, single.customerContact],
    ['Frete', 'pix', 'Orçamento #3 · Cliente 3', 'c3', 'Cliente 3', '99']);
});

test('pieces from stock stay off the plates and the costing, and merged quotes add them up at their own price', () => {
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
  const quote = (number, quantity, fromStock, stockPrice = null) => ({
    id: 'q' + number, number, customerId: null, customerName: 'C', customerContact: null, discountPercent: d(0), paymentMethodId: null, feePercent: null, slots: [], expenses: [], colorBrands: [],
    items: [{ productId: 'jesus', sku: 'J', quantity: d(quantity), fromStock: d(fromStock), salePrice: d(10), stockPrice: stockPrice && d(stockPrice), marginPercent: null, extras: [], expenses: [] }],
  });
  const [line] = mergeQuotes([quote(1, '30', '20', '7'), quote(2, '5', '0')]).items;
  // 20 × 7 + 10 × 10 + 5 × 10 = 290 over 35 pieces.
  assert.deepEqual([line.quantity.toFixed(), line.fromStock.toFixed(), line.salePrice.toFixed()], ['15', '20', '8.285714285714']);
});

test('the extras and expenses of a product split between its produced pieces and the ones from stock', () => {
  const { lineShare, quoteBudget } = require('../dist/api/quotes/budget.js');
  const { Prisma } = require('@prisma/client');
  const d = value => new Prisma.Decimal(value);
  const budget = quoteBudget({
    plates: [{
      items: [{ productId: 'jesus', quantity: d(6) }], minutes: 60, machineCost: d(0),
      rows: [{ productId: 'jesus', inputId: 'pla', familyId: 'mass', unitCost: d('0.1'), sku: 'PLA', unitExpense: null, planned: d(60) }],
    }],
    items: [{
      productId: 'jesus', sku: 'JESUS', quantity: d(10), fromStock: d(4), currentCost: d(2), marginPercent: null, salePrice: null, costs: [],
      extras: [{ sku: 'SACO', quantity: d(10), currentCost: d('0.5'), lastPurchaseExpense: null }], expenses: [d(3)],
    }],
    general: [d(1)],
  });
  const [item] = budget.items;
  // 6 g of filament per produced piece, and 8 of extras for 10 pieces: 4.80 go with the 6 produced and 3.20 with the 4 from stock.
  assert.deepEqual([item.productionUnitCost.toFixed(), item.stockUnitCost.toFixed(), item.totalCost.toFixed()], ['1.8', '2.8', '22']);
  assert.deepEqual([budget.totalCost.toFixed(), budget.expenseCost.toFixed(), budget.stockCost.toFixed()], ['23', '4', '8']);
  assert.equal(lineShare(d(8), d(6), d(10)).toFixed(), '4.8');
});

test('a plate consumes an active input of an input type or a color of the product recipe', () => {
  const { requirePlateConsumption } = require('../dist/api/production/slots.js');
  const inputs = new Map([
    ['pla', { id: 'pla', sku: 'PLA', active: true, isInput: true }], ['old', { id: 'old', sku: 'VELHO', active: false, isInput: true }],
    ['vase', { id: 'vase', sku: 'VASO', active: true, isInput: true }], ['box', { id: 'box', sku: 'CAIXA', active: true, isInput: false }],
  ]);
  const check = (row, kept = []) => requirePlateConsumption([{ inputs: [{ productId: 'jesus', inputId: null, colorInputId: null, quantity: 1, ...row }] }], {
    inputs, recipeColors: () => ['red'], productIds: ['jesus', 'vase'], kept, skuOf: () => 'JESUS',
  });
  // An input outside the recipe is fine, as long as it is an active input.
  assert.doesNotThrow(() => check({ inputId: 'pla' }));
  assert.doesNotThrow(() => check({ colorInputId: 'red' }));
  assert.throws(() => check({ colorInputId: 'blue' }), /não está na ficha de JESUS/);
  assert.throws(() => check({ inputId: 'old' }), /não é um insumo ativo/);
  assert.doesNotThrow(() => check({ inputId: 'old' }, ['old']));
  assert.throws(() => check({ inputId: 'box' }), /não é um insumo ativo/);
  assert.throws(() => check({ inputId: 'vase' }), /produto deste documento/);
  assert.throws(() => check({ inputId: 'gone' }), /não encontrado/);
});
