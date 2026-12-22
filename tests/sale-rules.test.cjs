const assert = require('node:assert/strict');
const { test } = require('node:test');
const { repeatedProduct, saleActions, saleBlock } = require('../dist/api/sales/rules.js');

test('a draft may change, be concluded or deleted, a concluded sale may only be canceled, and a canceled one allows nothing', () => {
  assert.deepEqual(saleActions('DRAFT'), ['edit', 'conclude', 'delete']);
  assert.deepEqual(saleActions('DONE'), ['cancel']);
  assert.deepEqual(saleActions('CANCELED'), []);
});

test('a refused sale action explains the rule', () => {
  assert.equal(saleBlock('DRAFT', 'conclude'), null);
  assert.match(saleBlock('DONE', 'edit'), /rascunho/);
  assert.match(saleBlock('DONE', 'conclude'), /rascunho/);
  assert.match(saleBlock('DRAFT', 'cancel'), /concluída/);
  assert.match(saleBlock('CANCELED', 'cancel'), /concluída/);
  assert.match(saleBlock('DONE', 'delete'), /rascunho/);
});

test('each product enters the sale once', () => {
  assert.equal(repeatedProduct([{ productId: 'a' }, { productId: 'b' }]), null);
  assert.equal(repeatedProduct([{ productId: 'a' }, { productId: 'b' }, { productId: 'a' }]), 'a');
});

test('a sale made to order waits for its order to be deleted or delivered', () => {
  const open = { orderOpen: true, waiting: false };
  assert.deepEqual(saleActions('DRAFT', open), ['edit', 'conclude']);
  assert.match(saleBlock('DRAFT', 'delete', open), /Cancele antes a ordem/);
  assert.deepEqual(saleActions('DONE', { orderOpen: true, waiting: true }), ['cancel']);
  assert.match(saleBlock('DONE', 'deliver', { orderOpen: true, waiting: true }), /quando a ordem de produção terminar/);
  assert.deepEqual(saleActions('DONE', { orderOpen: false, waiting: true }), ['cancel', 'deliver']);
});

const { Prisma } = require('@prisma/client');
const { followOrder, releaseSale, settleSale, shortage } = require('../dist/api/sales/delivery.js');
const d = value => new Prisma.Decimal(value);

test('a sale holds only the pieces that exist', () => {
  assert.equal(shortage(d(10), d(12)).toFixed(), '0');
  assert.equal(shortage(d(10), d(8)).toFixed(), '2');
  assert.equal(shortage(d(10), d(-3)).toFixed(), '10');
});

/** A sale of 10 pieces made to order, with what stock has when the order ends. */
function ended(status, balance, held = '0') {
  const writes = [];
  const product = { id: 'p', sku: 'VASO', quantity: d(balance), currentCost: d(3) };
  const sale = { id: 's', number: 7, status, deliveredAt: null, items: [{ productId: 'p', quantity: d(10), salePrice: d(5) }], kits: [] };
  const none = { groupBy: async () => [], findMany: async () => [] };
  const tx = {
    sale: { findUnique: async () => sale, update: async ({ data }) => { if (data.deliveredAt) writes.push('delivered'); if (data.items) writes.push(data.items.create); } },
    saleItem: { groupBy: async () => [{ productId: 'p', _sum: { quantity: d(held), short: d(0) } }], update: async ({ data }) => writes.push(['short', data.short.toFixed()]), deleteMany: async () => {} },
    saleKitComponent: none, productionConsumption: none, productionSlotItem: none, productionItem: none,
    product: { findMany: async () => [product], findUniqueOrThrow: async () => product },
  };
  const stock = { record: async (_tx, _product, quantity, kind) => writes.push([kind, quantity.toFixed()]) };
  return { tx, stock, writes };
}

test('when the order ends a draft holds its pieces, and a concluded sale delivers them', async () => {
  const draft = ended('DRAFT', 10);
  await settleSale(draft.tx, draft.stock, 'o', 'u');
  assert.deepEqual(draft.writes, [['short', '0']]);
  const done = ended('DONE', 10);
  await settleSale(done.tx, done.stock, 'o', 'u');
  assert.deepEqual(done.writes, [['short', '0'], ['SALE_OUT', '-10'], ['short', '0'], 'delivered']);
});

test('a loss leaves the sale waiting instead of blocking the order, and never takes what others hold', async () => {
  const lost = ended('DONE', 8);
  await settleSale(lost.tx, lost.stock, 'o', 'u');
  assert.deepEqual(lost.writes, [['short', '2']]);
  const shared = ended('DONE', 12, 5);
  await settleSale(shared.tx, shared.stock, 'o', 'u');
  assert.deepEqual(shared.writes, [['short', '3']]);
});

test('a correction of the order first lets go of what a waiting sale holds', async () => {
  const waiting = ended('DONE', 10);
  await releaseSale(waiting.tx, 'o');
  assert.deepEqual(waiting.writes, [['short', '10']]);
});

test('an edited order takes its quantities to the draft, and a concluded sale refuses them', async () => {
  const order = quantity => ({ id: 'o', items: [{ productId: 'p', planned: d(quantity), fromStock: d(2), salePrice: d(9), product: { sku: 'VASO' } }] });
  const draft = ended('DRAFT', 0);
  await followOrder(draft.tx, order(8));
  assert.deepEqual(draft.writes, []);
  await followOrder(draft.tx, order(10));
  assert.deepEqual(draft.writes[0].map(row => [row.quantity.toFixed(), row.salePrice.toFixed()]), [['12', '5']]);
  await assert.rejects(followOrder(ended('DONE', 0).tx, order(10)), /já foi concluída/);
});

const { saleTotals } = require('../dist/api/sales/cost.js');
const soldFor = (price, unitCost, extra = {}) => ({
  status: 'DONE', deliveredAt: new Date(), discountPercent: d(10), feePercent: d(5), paymentMethod: null, productionOrder: null, kits: [], charges: [],
  items: [{ productId: 'p', quantity: d(2), salePrice: d(price), unitCost: unitCost && d(unitCost), product: { currentCost: d(99) } }], ...extra,
});

test('the period adds up the sales, and the profit leaves out the ones without a known cost', () => {
  const open = soldFor(50, null, { deliveredAt: null, productionOrder: { status: 'PRINTING', items: [] } });
  const totals = saleTotals([soldFor(50, 10), open, soldFor(50, null)], true);
  assert.deepEqual([totals.count, totals.total.toFixed(), totals.net.toFixed(), totals.average.toFixed()], [3, '270', '256.5', '90']);
  // One sale: 90 sold, 85.5 after the fee, 20 of cost.
  assert.deepEqual([totals.result.cost.toFixed(), totals.result.profit.toFixed(), totals.result.marginPercent.toFixed(), totals.result.unknown], ['20', '65.5', '72.78', 2]);
  assert.equal('result' in saleTotals([soldFor(50, 10)], false), false);
  const empty = saleTotals([], true);
  assert.deepEqual([empty.average, empty.result.marginPercent, empty.total.toFixed()], [null, null, '0']);
});

test('charges add to the total after the discount, pay the fee and never enter the cost', () => {
  // 2 × 50 = 100, less 10% = 90, plus 15 of freight = 105. The fee of 5% falls on the whole 105.
  const totals = saleTotals([soldFor(50, 10, { charges: [{ value: d(15) }] })], true);
  assert.deepEqual([totals.total.toFixed(), totals.net.toFixed(), totals.result.cost.toFixed()], ['105', '99.75', '20']);
  const { chargedSale } = require('../dist/api/sales/cost.js');
  const sale = chargedSale([{ quantity: d(1), salePrice: d(10) }], d(50), d(0), [{ value: d(2.5) }, { value: d(0.5) }]);
  assert.deepEqual([sale.gross, sale.discount, sale.chargesTotal, sale.total, sale.fee].map(value => value.toFixed()), ['10', '5', '3', '8', '0']);
});

test('a sale made to order costs what its order cost, with the losses and the pieces from stock', () => {
  const order = { status: 'DONE', items: [{ productId: 'p', good: d(1), fromStock: d(1), totalCost: d(30), stockUnitCost: d(10) }] };
  assert.equal(saleTotals([soldFor(50, 3, { productionOrder: order })], true).result.cost.toFixed(), '40');
});
