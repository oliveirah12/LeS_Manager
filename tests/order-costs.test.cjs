const assert = require('node:assert/strict');
const { test } = require('node:test');
require('reflect-metadata');
const { Prisma } = require('@prisma/client');
const { presentOrder, ProductionOrderService } = require('../dist/api/production/orders.js');
const { PlateLifecycleService } = require('../dist/api/production/plate-lifecycle.js');
const { pickBrands, planExpenses, setInputTotals, splitColor, substituteInputs } = require('../dist/api/production/plan.js');

const { brandPicker, brandsInUse, colorChoices, productColors } = require('../dist/api/production/brands.js');

const d = value => new Prisma.Decimal(value);
const date = new Date('2026-11-21T10:00:00.000Z');
const unit = { symbol: 'g', familyId: 'mass', family: { units: [{ symbol: 'g' }] } };
const order = (status = 'PRINTING') => ({
  id: 'order', number: 1, status, printerId: 'printer', userId: 'user', user: { name: 'Pessoa' }, notes: null, createdAt: date, plannedStart: date,
  estimatedMinutes: 60, expectedEnd: date, startedAt: date, finishedAt: null, printMinutes: null, absorbLoss: false,
  discountPercent: d(10), paymentMethodId: 'pix', paymentMethod: { id: 'pix', name: 'Pix', feePercent: d(5), active: true }, feePercent: null, paymentName: null,
  saleGross: null, saleDiscount: null, saleTotal: null, saleFee: null, saleNet: null, expenseCost: null,
  expenses: [{ id: 'e', source: 'INPUT', inputId: 'pla', title: 'Despesas de compra · PLA', value: d(0), edited: false }],
  powerWatts: d(200), energyRate: d(1), hourlyCost: d(2), machineCost: d(3), totalCost: d(4), lossCost: d(1),
  printer: { id: 'printer', name: 'Impressora', powerWatts: d(200), hourlyCost: d(2), active: true },
  slots: [{
    id: 'slot', position: 1, printerId: 'printer', plannedStart: date, minutes: 60, expectedEnd: date, absorbLoss: false, inputs: [],
    items: [{ slotId: 'slot', productId: 'piece', quantity: d(2), lost: null, unitCost: null, totalCost: null, lossCost: null, expenseCost: null, product: { sku: 'PECA' } }],
    startedAt: status === 'PLANNED' ? null : date, finishedAt: null, printMinutes: null, machineCost: null,
    printer: { id: 'printer', name: 'Impressora', powerWatts: d(200), hourlyCost: d(2), active: true },
  }],
  items: [{
    orderId: 'order', productId: 'piece', planned: d(2), fromStock: d(0), good: d(2), lost: d(0), unitCost: d(2), totalCost: d(4), lossCost: d(0), salePrice: d(10), marginPercent: d(40),
    product: { sku: 'PECA', name: 'Peça', unit },
    consumption: [{ orderId: 'order', productId: 'piece', inputId: 'pla', planned: d(10), released: d(0), used: null, unitCost: d('0.1'), input: { sku: 'PLA', name: 'PLA', currentCost: d('0.1'), lastPurchaseExpense: d('0.02'), unit } }],
  }],
});
const sensitive = /cost|energyRate|powerWatts/i;
function service(stored) {
  const db = {
    productionOrder: { findUnique: async () => stored, findMany: async () => [stored], count: async () => 1 },
    productionSettings: { findUniqueOrThrow: async () => ({ energyRate: d(1) }) },
    printer: { findMany: async () => [] }, product: { findMany: async () => [] }, paymentMethod: { findMany: async () => [] },
  };
  return new ProductionOrderService(db, {});
}
const plates = stored => new PlateLifecycleService(service(stored).db, {}, service(stored));

test('an order only carries costs for a profile with stock:view', () => {
  assert.doesNotMatch(JSON.stringify(presentOrder(order(), false)), sensitive);
  const full = presentOrder(order(), true);
  assert.equal(full.totalCost.toFixed(), '4');
  assert.equal(full.items[0].unitCost.toFixed(), '2');
  assert.equal(presentOrder(order(), false).inputs[0].planned.toFixed(), '10');
});

test('the list hides the live budget without stock:view', async () => {
  const page = { page: 1 };
  const hidden = await service(order('PLANNED')).overview(page, false);
  assert.equal(hidden.orders[0].budget, null);
  assert.doesNotMatch(JSON.stringify(hidden), sensitive);
  assert.equal((await service(order('PLANNED')).overview(page, true)).orders[0].budget.machineCost.toFixed(), '2.2');
});

test('the finish preview keeps pieces and time but drops values without stock:view', async () => {
  const data = {
    finishedAt: new Date('2026-11-21T11:00:00.000Z'), absorbLoss: false, shipOut: false,
    items: [{ productId: 'piece', lost: d(1) }], inputs: [{ inputId: 'pla', used: d(10) }],
  };
  const hidden = await plates(order()).preview('order', null, data, false);
  assert.doesNotMatch(JSON.stringify(hidden), sensitive);
  assert.deepEqual([hidden.printMinutes, hidden.items[0].good.toFixed(), hidden.items[0].lost.toFixed()], [60, '1', '1']);
  assert.ok((await plates(order()).preview('order', null, data, true)).totalCost.gt(0));
});

test('the sale stays visible but profit and margin need stock:view', () => {
  const hidden = presentOrder(order(), false).sale;
  assert.deepEqual([hidden.values.gross.toFixed(), hidden.values.total.toFixed(), hidden.values.net.toFixed()], ['20', '18', '17.1']);
  assert.equal(hidden.values.profit, undefined);
  assert.equal(presentOrder(order(), false).items[0].marginPercent, undefined);
  assert.equal(presentOrder(order(), true).sale.values.profit.toFixed(), '13.1');
});

test('pieces from stock enter the sale and its result at the average, never the production cost', () => {
  const stored = order('PLANNED');
  stored.items[0] = { ...stored.items[0], fromStock: d(1), product: { ...stored.items[0].product, currentCost: d(3) } };
  const { sale, items } = presentOrder(stored, true, d(4));
  // 3 pieces at 10 with 10% off and a 5% fee: net 25.65. Cost: 4 produced + 1 piece at 3. The plate typed nothing, so the
  // 10 g of PLA are extras of all 3 pieces: the stock piece keeps its third, 3.333 g at 0.1, out of the production cost.
  assert.deepEqual([sale.values.gross.toFixed(), sale.values.net.toFixed(), sale.values.profit.toFixed()], ['30', '25.65', '18.316666666667']);
  assert.equal(items[0].stockUnitCost.toFixed(), '3');
  const done = { ...stored, status: 'DONE', saleGross: d(30), saleDiscount: d(3), saleTotal: d(27), saleFee: d('1.35'), saleNet: d('25.65'), feePercent: d(5), paymentName: 'Pix' };
  done.items = [{ ...stored.items[0], stockUnitCost: d(2) }];
  // The stored production cost of 4 plus the frozen 2.00 of the stock piece.
  assert.equal(presentOrder(done, true).sale.values.profit.toFixed(), '19.65');
  assert.equal(presentOrder(done, false).items[0].stockUnitCost, undefined);
});

test('a finished order shows the frozen sale, even if the payment method changes later', () => {
  const stored = { ...order('DONE'), feePercent: d(5), paymentName: 'Pix', saleGross: d(20), saleDiscount: d(2), saleTotal: d(18), saleFee: d('0.9'), saleNet: d('17.1') };
  stored.paymentMethod = { id: 'pix', name: 'Pix novo', feePercent: d(50), active: false };
  const { sale } = presentOrder(stored, true);
  assert.deepEqual([sale.paymentName, sale.feePercent.toFixed(), sale.values.net.toFixed()], ['Pix', '5', '17.1']);
});

test('the finish preview sells only the good pieces, and a shortfall goes to a new plate instead', async () => {
  const data = { finishedAt: new Date('2026-11-21T11:00:00.000Z'), absorbLoss: false, shipOut: false, inputs: [{ inputId: 'pla', used: d(10) }] };
  const short = await plates(order()).preview('order', null, { ...data, items: [{ productId: 'piece', lost: d(1) }] }, false);
  assert.deepEqual([short.last, short.sale, short.missing.map(row => row.sku + ' × ' + row.quantity.toFixed())], [false, null, ['PECA × 1']]);
  // Three came off the plate and one was lost: the two ordered pieces are there, so the order ends and sells them.
  const { last, sale, items } = await plates(order()).preview('order', null, { ...data, items: [{ productId: 'piece', produced: d(3), approved: d(2) }] }, false);
  assert.deepEqual([last, items[0].good.toFixed(), items[0].lost.toFixed()], [true, '2', '1']);
  assert.deepEqual([sale.gross.toFixed(), sale.total.toFixed(), sale.net.toFixed()], ['20', '18', '17.1']);
  assert.equal(sale.profit, undefined);
});

test('an open order follows the input expense and a typed value stays', () => {
  assert.equal(presentOrder(order('PLANNED'), false).expenses[0].value.toFixed(), '0.2');
  const typed = order('PLANNED');
  typed.expenses = [{ ...typed.expenses[0], value: d(7), edited: true }];
  const [row] = presentOrder(typed, false).expenses;
  assert.deepEqual([row.value.toFixed(), row.suggested.toFixed()], ['7', '0.2']);
});

test('the finish preview charges the input expense on the real consumption', async () => {
  const data = {
    finishedAt: new Date('2026-11-21T11:00:00.000Z'), absorbLoss: false, shipOut: false, items: [], inputs: [{ inputId: 'pla', used: d(5) }],
  };
  const preview = await plates(order()).preview('order', null, data, true);
  assert.equal(preview.expenseCost.toFixed(), '0.1');
  assert.equal(preview.totalCost.toFixed(), '2.8');
});

const planRow = (productId, inputId, planned, originalInputId = null, colorInputId = null) => ({ productId, inputId, planned: d(planned), originalInputId, colorInputId });

test('a cor sugere a marca com mais saldo livre e completa com a próxima', () => {
  const show = rows => rows.map(row => row.inputId + ':' + row.planned.toString());
  const brands = [{ id: 'a', free: d(100) }, { id: 'b', free: d(300) }, { id: 'c', free: d(0) }];
  assert.deepEqual(show(pickBrands(d(250), brands)), ['b:250']);
  assert.deepEqual(show(pickBrands(d(350), brands)), ['b:300', 'a:50']);
  // What no balance covers stays on the brand with the most balance.
  assert.deepEqual(show(pickBrands(d(500), brands)), ['b:400', 'a:100']);
  assert.deepEqual(show(pickBrands(d(10), [{ id: 'a', free: d(0) }, { id: 'b', free: d(-5) }])), ['a:10']);
});

test('dividir a cor entre marcas mantém a parte de cada produto e fecha cada total', () => {
  const rows = [planRow('x', 'a', 30, null, 'preto'), planRow('y', 'a', 10, null, 'preto'), planRow('x', 'pla', 5)];
  const split = splitColor(rows, 'preto', [{ inputId: 'a', planned: d(20) }, { inputId: 'b', planned: d(40) }]);
  assert.deepEqual(split.map(row => [row.productId, row.inputId, row.planned.toString(), row.colorInputId]), [
    ['x', 'pla', '5', null], ['x', 'a', '15', 'preto'], ['y', 'a', '5', 'preto'], ['x', 'b', '30', 'preto'], ['y', 'b', '10', 'preto'],
  ]);
});

test('a substitute keeps the original input and joins repeated lines', () => {
  const rows = substituteInputs([planRow('a', 'pla', 10), planRow('a', 'petg', 5), planRow('b', 'pla', 3)], new Map([['pla', 'petg']]));
  assert.deepEqual(rows.map(row => [row.productId, row.inputId, row.planned.toFixed(), row.originalInputId]), [['a', 'petg', '15', 'pla'], ['b', 'petg', '3', 'pla']]);
});

test('returning to the recipe input clears the substitution', () => {
  const [row] = substituteInputs([planRow('a', 'petg', 10, 'pla')], new Map([['petg', 'pla']]));
  assert.deepEqual([row.inputId, row.originalInputId], ['pla', null]);
  const [chained] = substituteInputs([planRow('a', 'petg', 10, 'pla')], new Map([['petg', 'abs']]));
  assert.equal(chained.originalInputId, 'pla');
});

test('a typed input total keeps each item share and closes exactly', () => {
  const rows = setInputTotals([planRow('a', 'pla', 1), planRow('b', 'pla', 2)], new Map([['pla', d(10)]]));
  assert.equal(rows[0].planned.plus(rows[1].planned).toFixed(), '10');
  assert.equal(rows[0].planned.toFixed(), '3.333333333333');
});

test('expenses follow a substitute: suggestions recalculate and typed values travel', () => {
  const uses = new Map([['petg', { unitExpense: d(2), quantity: d(10) }]]);
  const replaced = new Map([['pla', 'petg']]);
  assert.equal(planExpenses([{ inputId: 'pla', value: d(1), edited: false }], replaced, uses, new Map())[0].value.toFixed(), '20');
  const typed = planExpenses([{ inputId: 'pla', value: d(7), edited: true }], replaced, uses, new Map())[0];
  assert.deepEqual([typed.value.toFixed(), typed.edited], ['7', true]);
  const reset = planExpenses([{ inputId: 'pla', value: d(7), edited: true }], replaced, uses, new Map([['petg', null]]))[0];
  assert.deepEqual([reset.value.toFixed(), reset.edited], ['20', false]);
});

const red = { id: 'red', typeId: 't', groupId: 'pla', colorId: 'c', familyId: 'mass', type: { name: 'Filamento' }, group: { name: 'PLA' }, color: { name: 'Vermelho' } };
const roll = (id, quantity) => ({
  id, sku: id, name: 'Rolo ' + id, brand: { name: 'Marca ' + id }, typeId: 't', groupId: 'pla', colorId: 'c', quantity: d(quantity), currentCost: d(1), lastPurchaseExpense: null, unit,
});
const colored = (sku, exact = []) => ({ sku, wastePercent: d(10), recipe: exact.map(inputId => ({ inputId })), colorRecipe: [{ quantity: d(2), colorInput: red }] });
const brandDb = {
  product: { findMany: async () => [roll('a', 100), roll('b', 90)] },
  // Brand a has more balance, but a running print holds 30 of it.
  productionConsumption: { findMany: async () => [{ orderId: 'o', productId: 'p', inputId: 'a', planned: d(30), released: d(0) }] }, productionSlot: { findMany: async () => [] }, productionSlotItem: { groupBy: async () => [] }, productionItem: { groupBy: async () => [], findMany: async () => [] }, saleItem: { groupBy: async () => [], findMany: async () => [] }, saleKitComponent: { groupBy: async () => [], findMany: async () => [] },
};

test('a chosen brand takes the whole color, and without a choice the free balance decides', async () => {
  const lines = picked => picked.map(row => row.inputId + ':' + row.planned);
  const automatic = await brandPicker(brandDb, [colored('PECA')]);
  assert.deepEqual(lines(automatic.pick(red, d(80), new Set())), ['b:80']);
  assert.deepEqual(lines(automatic.pick(red, d(75), new Set())), ['a:70', 'b:5']);
  const chosen = await brandPicker(brandDb, [colored('PECA')], [{ colorInputId: 'red', inputId: 'a' }]);
  assert.deepEqual(lines(chosen.pick(red, d(500), new Set())), ['a:500']);
});

test('a chosen brand must fill a color of the recipes and not repeat an exact input', async () => {
  const choose = (products, colorInputId, inputId) => brandPicker(brandDb, products, [{ colorInputId, inputId }]);
  await assert.rejects(choose([colored('PECA')], 'blue', 'a'), /não está na ficha/);
  await assert.rejects(choose([colored('PECA')], 'red', 'inativa'), /não está mais disponível/);
  await assert.rejects(choose([colored('PECA'), colored('OUTRA', ['a'])], 'red', 'a'), /insumo exato de OUTRA/);
  // A color that left the recipes no longer counts, so its old brand cannot stop an approval.
  assert.deepEqual(brandsInUse([colored('PECA')], [{ colorInputId: 'red', inputId: 'a' }, { colorInputId: 'blue', inputId: 'z' }]), [{ colorInputId: 'red', inputId: 'a' }]);
});

test('the forms get the most available brand first, and balances only with stock access', async () => {
  const product = colored('PECA', ['x']);
  const [full] = await colorChoices(brandDb, [product], true);
  assert.equal(full.label, 'Filamento · PLA · Vermelho');
  assert.deepEqual(full.brands.map(row => [row.id, row.brand, row.free.toString()]), [['b', 'Marca b', '90'], ['a', 'Marca a', '70']]);
  assert.equal(productColors(product, true).colors[0].needed.toString(), '2.2');
  const hidden = { choices: await colorChoices(brandDb, [product], false), product: productColors(product, false) };
  assert.deepEqual(hidden.product, { exactInputIds: ['x'], colors: [{ id: 'red' }] });
  assert.doesNotMatch(JSON.stringify(hidden), /free|needed|cost/i);
});

const { mergeExtras, requireExtras } = require('../dist/api/production/extras.js');

test('an extra belongs to one product: an active input, once per product, never a product of the same document', async () => {
  const inputs = [
    { id: 'bag', sku: 'SACO', active: true, type: { isInput: true } }, { id: 'old', sku: 'VELHO', active: false, type: { isInput: true } },
    { id: 'a', sku: 'PECA', active: true, type: { isInput: true } },
  ];
  const tx = { product: { findMany: async ({ where }) => inputs.filter(row => where.id.in.includes(row.id)) } };
  const line = (productId, ...ids) => ({ productId, extras: ids.map(inputId => ({ inputId, quantity: d(1) })) });
  // The same input may go with two products.
  assert.deepEqual((await requireExtras(tx, [line('a', 'bag'), line('b', 'bag')], ['a', 'b'])).map(row => row.sku), ['SACO']);
  await assert.rejects(requireExtras(tx, [line('a', 'bag', 'bag')], ['a']), /uma vez por produto/);
  await assert.rejects(requireExtras(tx, [line('b', 'a')], ['a', 'b']), /produto deste documento/);
  await assert.rejects(requireExtras(tx, [line('a', 'old')], ['a']), /não é um insumo ativo/);
  // An inactive input stays where the document already had it.
  assert.equal((await requireExtras(tx, [line('a', 'old')], ['a'], ['old'])).length, 1);
});

test('an extra adds to the line the product already has for that input, an exact one first', () => {
  const row = (productId, inputId, planned, colorInputId = null) => ({ productId, inputId, planned: d(planned), originalInputId: null, colorInputId });
  const merged = mergeExtras([row('a', 'pla', 10), row('a', 'brand', 4, 'black'), row('b', 'brand', 6, 'black')], [
    { productId: 'a', inputId: 'pla', planned: d(2) }, { productId: 'b', inputId: 'brand', planned: d(1) }, { productId: 'b', inputId: 'bag', planned: d(3) },
  ]);
  assert.deepEqual(merged.map(line => [line.productId, line.inputId, line.planned.toFixed(), line.colorInputId]), [
    ['a', 'pla', '12', null], ['a', 'brand', '4', 'black'], ['b', 'brand', '7', 'black'], ['b', 'bag', '3', null],
  ]);
});
