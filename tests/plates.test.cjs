const assert = require('node:assert/strict');
const { test } = require('node:test');
const { Prisma } = require('@prisma/client');
const { endedItems, orderClosing, plateClosing, plateCorrection, plateShares, replacement } = require('../dist/api/production/plates.js');

const d = value => new Prisma.Decimal(value);
const at = hour => new Date(Date.UTC(2026, 11, 20, hour));
const unit = { symbol: 'g', familyId: 'mass' };
const printer = { id: 'p', name: 'Impressora', powerWatts: d(0), hourlyCost: d(6), active: true };
const pieceRow = (slotId, quantity) => ({ slotId, productId: 'jesus', quantity: d(quantity), lost: null, unitCost: null, totalCost: null, lossCost: null, expenseCost: null, product: { sku: 'JESUS' } });
const plate = (position, quantity, values = {}) => ({
  id: 's' + position, position, startedAt: at(8 + position), finishedAt: null, printMinutes: null, machineCost: null, absorbLoss: false, minutes: 60,
  printer, items: [pieceRow('s' + position, quantity)], inputs: [], ...values,
});
/** Ten pieces of 12 g of PLA at 0.10, with a manual expense of 5 shared by the pieces. */
const order = (slots, released = '0') => ({
  id: 'o', number: 7, status: 'PRINTING', discountPercent: d(0), feePercent: null, paymentMethod: null,
  expenses: [{ id: 'm', source: 'MANUAL', inputId: null, title: 'Caixa', value: d(5), edited: true }],
  items: [{
    productId: 'jesus', planned: d(10), fromStock: d(0), salePrice: d(20), product: { sku: 'JESUS', name: 'Mini Jesus', unit },
    consumption: [{ productId: 'jesus', inputId: 'pla', planned: d(120), released: d(released), input: { sku: 'PLA', currentCost: d('0.1'), lastPurchaseExpense: null, unit } }],
  }],
  slots,
});
const finish = (hour, values = {}) => ({ finishedAt: at(hour), absorbLoss: false, shipOut: false, items: [], inputs: [], ...values });

test('each plate takes its share of the plan, and the last one closes it without rounding drift', () => {
  const thirds = [plate(1, '1'), plate(2, '1'), plate(3, '1')];
  const three = order(thirds.map(row => ({ ...row, items: [{ ...row.items[0], quantity: d(1) }] })));
  three.items[0].planned = d(3);
  three.items[0].consumption[0].planned = d(10);
  assert.equal(plateShares(three, three.slots[0])[0].planned.toFixed(), '3.333333333333');
  three.slots[0].finishedAt = at(10);
  three.items[0].consumption[0].released = d('3.333333333333');
  assert.equal(plateShares(three, three.slots[1])[0].planned.toFixed(), '3.333333333334');
  three.slots[1].finishedAt = at(11);
  three.items[0].consumption[0].released = d('6.666666666667');
  assert.equal(plateShares(three, three.slots[2])[0].planned.toFixed(), '3.333333333333');
});

test('a plate costs its own inputs, machine time and share of the expenses, and its losses stay on it', () => {
  const first = plateClosing(order([plate(1, '4'), plate(2, '6')]), 1, d(1), finish(11, { items: [{ productId: 'jesus', lost: d(1) }] }));
  assert.equal(first.last, false);
  // 48 g of PLA (4.80) + 2 h at 6 (12) + 4/10 of the box (2) = 18.80 for 4 pieces; the lost one keeps its cost on the plate.
  assert.deepEqual([first.used.get('pla').toFixed(), first.machineCost.toFixed(), first.costing.totalCost.toFixed()], ['48', '12', '18.8']);
  assert.deepEqual([first.costing.items[0].good.toFixed(), first.costing.items[0].unitCost.toFixed(), first.costing.items[0].lossCost.toFixed()], ['3', '4.7', '4.7']);
  assert.throws(() => plateClosing(order([plate(1, '4'), plate(2, '6')]), 1, d(1), finish(11, { shipOut: true })), /última placa/);
  assert.throws(() => plateClosing(order([plate(1, '4'), plate(2, '6')]), 1, d(1), finish(11, { items: [{ productId: 'jesus', lost: d(5) }] })), /passa das peças desta placa/);
  assert.throws(() => plateClosing(order([plate(1, '4'), plate(2, '6', { startedAt: null })]), 2, d(1), finish(11)), /não está imprimindo/);
});

test('the last plate ends the order with the sum of every plate, as each one entered stock', () => {
  const ended = plate(1, '4', {
    finishedAt: at(11), printMinutes: 120, machineCost: d(12),
    items: [{ ...pieceRow('s1', '4'), lost: d(1), unitCost: d('4.7'), totalCost: d('18.8'), lossCost: d('4.7'), expenseCost: d(2) }],
    inputs: [{ slotId: 's1', productId: 'jesus', inputId: 'pla', planned: d(48), used: d(50), unitCost: d('0.1') }],
  });
  const stored = order([ended, plate(2, '6')], '48');
  const last = plateClosing(stored, 2, d(1), finish(11));
  // 72 g (7.20) + 1 h (6) + the rest of the box (3) = 16.20 for 6 pieces.
  assert.deepEqual([last.last, last.used.get('pla').toFixed(), last.costing.totalCost.toFixed()], [true, '72', '16.2']);
  const total = orderClosing(stored, last);
  const item = total.items[0];
  assert.deepEqual([item.good.toFixed(), item.lost.toFixed(), item.totalCost.toFixed(), item.expenseCost.toFixed()], ['9', '1', '35', '5']);
  // 3 good pieces at 4.70 and 6 at 2.70.
  assert.equal(item.unitCost.toFixed(), '3.366666666667');
  assert.deepEqual([total.lines[0].used.toFixed(), total.printMinutes, total.machineCost.toFixed()], ['122', 180, '18']);
});

test('a plate ended before plates had pieces gives its machine time to the plate holding the pieces', () => {
  const legacy = plate(1, '0', { finishedAt: at(10), printMinutes: 60, machineCost: d(6), items: [] });
  const stored = order([legacy, plate(2, '10')]);
  const last = plateClosing(stored, 2, d(1), finish(11));
  // 120 g (12) + its own hour (6) + the old plate's hour (6) + the box (5).
  assert.deepEqual([last.machineCost.toFixed(), last.costing.totalCost.toFixed()], ['6', '29']);
  assert.deepEqual([orderClosing(stored, last).machineCost.toFixed(), orderClosing(stored, last).totalCost.toFixed()], ['12', '29']);
});

test('only lost pieces still waiting return to a plate, and each line of the plan grows by its own rate per piece', () => {
  const ended = plate(1, '4', { finishedAt: at(11), items: [{ ...pieceRow('s1', '4'), lost: d(1) }] });
  const stored = order([ended, plate(2, '6')], '48');
  assert.deepEqual(replacement(stored, 'jesus', d(1)).map(row => [row.inputId, row.amount.toFixed()]), [['pla', '12']]);
  assert.throws(() => replacement(stored, 'jesus', d(2)), /até 1 de JESUS/);
  assert.throws(() => replacement(stored, 'vase', d(1)), /Produto fora da ordem/);
  // Once the piece is on a plate and the plan grew, nothing waits, and the shares still close the larger plan.
  const reprinted = order([ended, plate(2, '6'), plate(3, '1')], '48');
  reprinted.items[0].consumption[0].planned = d(132);
  assert.throws(() => replacement(reprinted, 'jesus', d(1)), /Nenhuma peça perdida/);
  assert.equal(plateShares(reprinted, reprinted.slots[1])[0].planned.toFixed(), '72');
  reprinted.slots[1].finishedAt = at(12);
  reprinted.items[0].consumption[0].released = d(120);
  assert.equal(plateShares(reprinted, reprinted.slots[2])[0].planned.toFixed(), '12');
});

test('a canceled order keeps what its ended plates counted, and products no plate ended stay out', () => {
  const ended = plate(1, '4', {
    finishedAt: at(11), items: [{ ...pieceRow('s1', '4'), lost: d(1), unitCost: d('4.7'), totalCost: d('18.8'), lossCost: d('4.7'), expenseCost: d(2) }],
  });
  const [item] = endedItems(order([ended, plate(2, '6')], '48'));
  assert.deepEqual([item.good.toFixed(), item.lost.toFixed(), item.unitCost.toFixed(), item.lossCost.toFixed()], ['3', '1', '4.7', '4.7']);
  assert.deepEqual(endedItems(order([plate(1, '4'), plate(2, '6')])), []);
});

const endedPlate = () => plate(1, '4', {
  finishedAt: at(11), printMinutes: 120, machineCost: d(12),
  items: [{ ...pieceRow('s1', '4'), lost: d(1), unitCost: d('4.7'), totalCost: d('18.8'), lossCost: d('4.7'), expenseCost: d(2) }],
  inputs: [{ slotId: 's1', productId: 'jesus', inputId: 'pla', planned: d(48), used: d(48), unitCost: d('0.1') }],
});
const fixing = (data, slots = [endedPlate(), plate(2, '6')]) =>
  plateCorrection(order(slots, '48'), 1, { items: [], inputs: [], ...data }, new Map([['pla', d('0.2')]]), d(1));
const costsOf = item => [item.good, item.lost, item.unitCost, item.totalCost, item.lossCost].map(value => value.toFixed());

test('a plate correction moves only what changed, so an untouched plate keeps its frozen costs', () => {
  assert.deepEqual(costsOf(fixing({}).items[0]), ['3', '1', '4.7', '18.8', '4.7']);
  // The lost piece was good after all: same plate cost, now on 4 pieces.
  assert.deepEqual(costsOf(fixing({ items: [{ productId: 'jesus', lost: d(0) }] }).items[0]), ['4', '0', '4.7', '18.8', '0']);
  // Twelve more grams leave at the current average of 0.20, and the frozen 48 g keep 0.10.
  const more = fixing({ inputs: [{ inputId: 'pla', used: d(60) }] });
  assert.deepEqual([more.lines[0].extra.toFixed(), more.lines[0].unitCost.toFixed(), more.items[0].totalCost.toFixed()], ['12', '0.12', '21.2']);
  // Half the time charged: the plate's machine cost follows the minutes it froze.
  assert.deepEqual([fixing({ printMinutes: 60 }).machineCost.toFixed(), fixing({ printMinutes: 60 }).items[0].totalCost.toFixed()], ['6', '12.8']);
});

test('a plate correction keeps the loss that a reprint depends on, and waits for a printing order', () => {
  const reprinted = [endedPlate(), plate(2, '6'), plate(3, '1')];
  assert.throws(() => fixing({ items: [{ productId: 'jesus', lost: d(0) }] }, reprinted), /em reposição/);
  assert.throws(() => fixing({ items: [{ productId: 'jesus', lost: d(5) }] }), /passa das peças desta placa/);
  assert.throws(() => plateCorrection({ ...order([endedPlate(), plate(2, '6')]), status: 'DONE' }, 1, { items: [], inputs: [] }, new Map(), d(1)), /correção técnica/);
  assert.throws(() => fixing({}, [endedPlate(), plate(2, '6')]) && plateCorrection(order([endedPlate(), plate(2, '6')]), 2, { items: [], inputs: [] }, new Map(), d(1)), /Só uma placa terminada/);
});

test('the stock tells, per product, how many good pieces each running order already holds and from which plates', async () => {
  const { partialOrders } = require('../dist/api/stock/reservations.js');
  const row = (productId, quantity, lost, position, number) => ({ productId, quantity: d(quantity), lost: d(lost), slot: { position, order: { id: 'o' + number, number } } });
  const db = { productionSlotItem: { findMany: async () => [
    row('jesus', '4', '1', 2, 9), row('jesus', '4', '0', 1, 9), row('jesus', '6', '0', 1, 7), row('jesus', '2', '2', 3, 9), row('vase', '1', '1', 1, 7),
  ] }, productionItem: { findMany: async () => [{ productId: 'jesus', fromStock: d(20), order: { id: 'o9', number: 9 } }, { productId: 'cup', fromStock: d(5), order: { id: 'o3', number: 3 } }] } };
  const partial = await partialOrders(db);
  // Order #9 also takes 20 pieces from stock, and the cups of order #3 come only from stock.
  assert.deepEqual(partial('jesus').map(order => [order.number, order.quantity.toFixed(), order.plates, order.fromStock.toFixed()]), [[7, '6', [1], '0'], [9, '27', [1, 2], '20']]);
  assert.deepEqual(partial('cup').map(order => [order.number, order.quantity.toFixed(), order.plates]), [[3, '5', []]]);
  assert.deepEqual(partial('vase'), []);
});
