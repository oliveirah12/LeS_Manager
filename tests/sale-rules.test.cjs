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
