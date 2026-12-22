const assert = require('node:assert/strict');
const { test } = require('node:test');
const { Prisma } = require('@prisma/client');
const { endedItems, goodPieces, orderClosing, plateClosing, plateCorrection, plateShares, replacementPlate } = require('../dist/api/production/plates.js');

const d = value => new Prisma.Decimal(value);
const at = hour => new Date(Date.UTC(2026, 11, 20, hour));
const unit = { symbol: 'g', familyId: 'mass' };
const printer = { id: 'p', name: 'Impressora', powerWatts: d(0), hourlyCost: d(6), active: true };
const pieceRow = (slotId, quantity) => ({ slotId, productId: 'jesus', quantity: d(quantity), lost: null, unitCost: null, totalCost: null, lossCost: null, expenseCost: null, product: { sku: 'JESUS' } });
const plate = (position, quantity, values = {}) => ({
  id: 's' + position, position, startedAt: at(8 + position), finishedAt: null, printMinutes: null, machineCost: null, absorbLoss: false, minutes: 60, lossPercent: d(0), replacesId: null, printerId: 'p',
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
  // Without a reprint, the plate shares the plan only with the pieces still on the other plate.
  const first = plateClosing(order([plate(1, '4'), plate(2, '6')]), 1, d(1), finish(11, { replace: false, items: [{ productId: 'jesus', lost: d(1) }] }));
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
  // A spare came off the last plate, so the lost piece needs no reprint.
  const last = plateClosing(stored, 2, d(1), finish(11, { items: [{ productId: 'jesus', produced: d(7), approved: d(7) }] }));
  // 72 g (7.20) + 1 h (6) + the rest of the box (3) = 16.20 for 7 pieces.
  assert.deepEqual([last.last, last.used.get('pla').toFixed(), last.costing.totalCost.toFixed()], [true, '72', '16.2']);
  const total = orderClosing(stored, last);
  const item = total.items[0];
  assert.deepEqual([item.good.toFixed(), item.lost.toFixed(), item.totalCost.toFixed(), item.expenseCost.toFixed()], ['10', '1', '35', '5']);
  // 3 good pieces at 4.70 and 7 at 16.20 / 7.
  assert.equal(item.unitCost.toFixed(), '3.03');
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

test('pieces missing after a plate go to a new pending plate, with time and consumption in proportion', () => {
  const typed = [{ slotId: 's1', productId: 'jesus', inputId: 'pla', planned: d(48) }];
  const stored = order([plate(1, '4', { inputs: typed, lossPercent: d(10) }), plate(2, '6', { inputs: [{ slotId: 's2', productId: 'jesus', inputId: 'pla', planned: d(72) }] })]);
  const closing = plateClosing(stored, 1, d(1), finish(11, { items: [{ productId: 'jesus', produced: d(4), approved: d(3) }] }));
  assert.deepEqual([closing.last, closing.missing.map(row => row.productId + ' × ' + row.quantity.toFixed())], [false, ['jesus × 1']]);
  // The plate takes its typed 48 g with its 10% of lost material.
  assert.equal(closing.rows[0].planned.toFixed(), '52.8');
  const next = replacementPlate(stored.slots[0], closing.missing);
  assert.deepEqual([next.printerId, next.minutes, next.lossPercent.toFixed(), next.inputs.map(row => row.inputId + ':' + row.planned.toFixed())], ['p', 15, '10', ['pla:12']]);
  // An ended plate stored what it took with its losses, so the typed share comes back without them.
  const ended = { ...stored.slots[0], finishedAt: at(11), inputs: [{ ...typed[0], planned: d('52.8') }] };
  assert.deepEqual(replacementPlate(ended, closing.missing).inputs.map(row => row.planned.toFixed()), ['12']);
  // More pieces off the plate cover the lost ones, and the extra good one enters stock too.
  const spare = plateClosing(stored, 1, d(1), finish(11, { items: [{ productId: 'jesus', produced: d(5), approved: d(4) }] }));
  assert.deepEqual([spare.missing, spare.costing.items[0].good.toFixed(), goodPieces({ quantity: d(4), produced: d(5), lost: d(1) }).toFixed()], [[], '4', '4']);
  // Once the piece is on a plate and the plan grew, the shares still close the larger plan.
  const reprinted = order([plate(1, '4', { finishedAt: at(11), items: [{ ...pieceRow('s1', '4'), lost: d(1) }] }), plate(2, '6'), plate(3, '1')], '48');
  reprinted.items[0].consumption[0].planned = d(132);
  assert.equal(plateShares(reprinted, reprinted.slots[1])[0].planned.toFixed(), '72');
  reprinted.slots[1].finishedAt = at(12);
  reprinted.items[0].consumption[0].released = d(120);
  assert.equal(plateShares(reprinted, reprinted.slots[2])[0].planned.toFixed(), '12');
});

test('lost pieces reused in another product enter it at the plate cost and stop counting as a loss', () => {
  const data = finish(11, { replace: false, items: [{ productId: 'jesus', lost: d(1), disposition: 'REUSE', reuseProductId: 'keyring' }] });
  const closing = plateClosing(order([plate(1, '4'), plate(2, '6')]), 1, d(1), data);
  const [item] = closing.costing.items;
  // 18.80 for 4 pieces: the reused one leaves 4.70 with it, and the 3 good ones keep 4.70 each.
  assert.deepEqual([item.reuseValue.toFixed(), item.totalCost.toFixed(), item.lossCost.toFixed(), item.fullUnitCost.toFixed(), item.unitCost.toFixed()], ['4.7', '14.1', '0', '4.7', '4.7']);
  assert.throws(() => plateClosing(order([plate(1, '4'), plate(2, '6')]), 1, d(1), finish(11, { items: [{ productId: 'jesus', lost: d(1), reuseProductId: 'keyring' }] })), /Só peças reaproveitadas/);
  assert.throws(() => plateClosing(order([plate(1, '4'), plate(2, '6')]), 1, d(1), finish(11, { items: [{ productId: 'jesus', produced: d(2), approved: d(3) }] })), /aprovadas/);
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
  const reprinted = [endedPlate(), plate(2, '6'), plate(3, '1', { replacesId: 's1' })];
  assert.throws(() => fixing({ items: [{ productId: 'jesus', lost: d(0) }] }, reprinted), /não pode ficar abaixo de 1/);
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

const { expenseShare, reuseTargetBlock, stockExtras, stockShares } = require('../dist/api/production/plates.js');
const { lossChangeBlock } = require('../dist/api/production/correction-rules.js');
const { orderHolds } = require('../dist/api/stock/reservations.js');

test('a manual expense always closes at its value, whatever the order in which a reprint ends', () => {
  // Ten pieces on two plates of five, two lost on the first and reprinted, and an expense of 100.
  const start = () => {
    const stored = order([plate(1, '5'), plate(2, '5')]);
    stored.expenses[0].value = d(100);
    return stored;
  };
  const first = plateClosing(start(), 1, d(1), finish(10, { items: [{ productId: 'jesus', lost: d(2) }] }));
  assert.deepEqual([first.replace, first.last, first.costing.expenseCost.toFixed()], [true, false, '50']);
  const afterFirst = () => {
    const stored = start();
    stored.slots[0] = { ...stored.slots[0], finishedAt: at(10), items: [{ ...pieceRow('s1', '5'), lost: d(2) }] };
    stored.slots.push(plate(3, '2', { replacesId: 's1' }));
    stored.items[0].consumption[0].released = first.rows[0].planned;
    return stored;
  };
  // The second plate ends before the reprint: 50 and 0.
  const second = plateClosing(afterFirst(), 2, d(1), finish(11));
  const reprintLast = afterFirst();
  reprintLast.slots[1] = { ...reprintLast.slots[1], finishedAt: at(11), items: [{ ...pieceRow('s2', '5'), lost: d(0) }] };
  const reprint = plateClosing(reprintLast, 3, d(1), finish(12));
  assert.deepEqual([second.costing.expenseCost.toFixed(), reprint.last, reprint.costing.expenseCost.toFixed()], ['50', true, '0']);
  // The reprint ends first: 20, and the second plate closes the rest with 30.
  const early = plateClosing(afterFirst(), 3, d(1), finish(12));
  const secondLast = afterFirst();
  secondLast.slots[2] = { ...secondLast.slots[2], finishedAt: at(12), items: [{ ...pieceRow('s3', '2'), lost: d(0) }] };
  const closing = plateClosing(secondLast, 2, d(1), finish(13));
  assert.deepEqual([early.costing.expenseCost.toFixed(), closing.last, closing.costing.expenseCost.toFixed()], ['20', true, '30']);
  assert.equal(expenseShare(d(100), { ordered: d(10), ended: d(10), pieces: d(2), last: true }).toFixed(), '0');
});

test('a plate shares the extras only with the plates still open, never with what an ended plate recorded', () => {
  const ended = plate(1, '4', {
    finishedAt: at(10), items: [{ ...pieceRow('s1', '4'), lost: d(0) }],
    inputs: [{ slotId: 's1', productId: 'jesus', inputId: 'pla', planned: d(48), used: d(48), unitCost: d('0.1') }],
  });
  const typed = slotId => [{ slotId, productId: 'jesus', inputId: 'pla', planned: d(36) }];
  const stored = order([ended, plate(2, '3', { inputs: typed('s2') }), plate(3, '3', { inputs: typed('s3') })], '48');
  // 72 g left and both open plates typed 36: no extras, each takes its own.
  assert.equal(plateShares(stored, stored.slots[1])[0].planned.toFixed(), '36');
  // The second plate typed nothing: the 36 g the third did not type are extras of the six open pieces.
  const loose = order([ended, plate(2, '3'), plate(3, '3', { inputs: typed('s3') })], '48');
  assert.equal(plateShares(loose, loose.slots[1])[0].planned.toFixed(), '18');
});

test('the extras of a product belong to all its pieces, and the ones from stock keep their part out of the plates', () => {
  const typed = [{ slotId: 's1', productId: 'jesus', inputId: 'pla', planned: d(6) }];
  const stored = order([plate(1, '2', { inputs: typed })]);
  stored.items[0] = { ...stored.items[0], planned: d(2), fromStock: d(1) };
  stored.items[0].consumption[0].planned = d(10);
  // 4 g of extras for 3 pieces: the plate's 2 take 2.667 g and the stock piece 1.333 g.
  assert.deepEqual(stockShares(stored).map(row => row.quantity.toFixed()), ['1.333333333333']);
  const closing = plateClosing(stored, 1, d(1), finish(10));
  assert.equal(closing.rows[0].planned.toFixed(), '8.666666666667');
  const extras = stockExtras(stored, closing);
  assert.deepEqual(extras.map(row => row.quantity.toFixed()), ['1.333333333333']);
  // The stock piece's part leaves at the current average and goes to the sale cost, not to the produced pieces.
  const total = orderClosing(stored, closing, extras);
  assert.deepEqual([total.stockCost.get('jesus').toFixed(), total.lines[0].used.toFixed()], ['0.133333333333', '10']);
});

test('reused pieces only enter an active manufactured product of the same unit family that the order does not consume', () => {
  const piece = { id: 'jesus', sku: 'JESUS', familyId: 'mass' };
  const target = { id: 'keyring', sku: 'CHAVEIRO', active: true, isManufactured: true, familyId: 'mass' };
  assert.equal(reuseTargetBlock(piece, target, ['pla']), null);
  assert.match(reuseTargetBlock(piece, { ...target, id: 'jesus' }, []), /outro produto/);
  assert.match(reuseTargetBlock(piece, { ...target, active: false }, []), /inativo/);
  assert.match(reuseTargetBlock(piece, { ...target, isManufactured: false }, []), /não é um produto fabricado/);
  assert.match(reuseTargetBlock(piece, { ...target, familyId: 'length' }, []), /família de unidade/);
  assert.match(reuseTargetBlock(piece, target, ['keyring']), /insumo desta ordem/);
  // A product typed on the spot also takes the pieces off the loss, and only reused pieces may create one.
  const created = plateClosing(order([plate(1, '4'), plate(2, '6')]), 1, d(1), finish(11, {
    replace: false, items: [{ productId: 'jesus', lost: d(1), disposition: 'REUSE', reuseProduct: { sku: 'NOVO', name: 'Novo' } }],
  }));
  assert.deepEqual([created.costing.items[0].lossCost.toFixed(), created.costing.items[0].reuseValue.toFixed()], ['0', '4.7']);
  assert.throws(() => plateClosing(order([plate(1, '4'), plate(2, '6')]), 1, d(1), finish(11, {
    items: [{ productId: 'jesus', lost: d(1), reuseProduct: { sku: 'NOVO', name: 'Novo' } }],
  })), /Só peças reaproveitadas/);
});

test('a loss cannot drop below the pieces already reprinted or reused', () => {
  const block = values => lossChangeBlock({ sku: 'JESUS', before: d(3), reprinted: d(1), reused: d(1), ...values });
  assert.match(block({ after: d(1) }), /abaixo de 2/);
  assert.equal(block({ after: d(2) }), null);
  assert.equal(block({ after: d(4) }), null);
});

test('only running plates hold their inputs, and the extras stay held while the order prints', () => {
  const line = { productId: 'jesus', inputId: 'pla', planned: d(130), released: d(0) };
  const typed = planned => [{ productId: 'jesus', inputId: 'pla', planned: d(planned) }];
  const running = { started: true, lossPercent: d(0), inputs: typed(60) };
  const pending = { started: false, lossPercent: d(0), inputs: typed(60) };
  // 60 g on the running plate and 10 g of extras; the pending plate's 60 g wait for its start.
  assert.equal(orderHolds([line], [running, pending]).get('pla').toFixed(), '70');
  assert.equal(orderHolds([line], [pending, pending]).get('pla').toFixed(), '10');
  // Nothing beyond what the line still has to consume.
  assert.equal(orderHolds([{ ...line, released: d(100) }], [running]).get('pla').toFixed(), '30');
});

test('a product expense falls only on that product, plate by plate, and its stock pieces keep their part for the sale', () => {
  const { stockExpenses, productionPart } = require('../dist/api/production/extras.js');
  const pla = { sku: 'PLA', currentCost: d('0.1'), lastPurchaseExpense: null, unit };
  const vaseRow = (slotId, quantity) => ({ ...pieceRow(slotId, quantity), productId: 'vase', product: { sku: 'VASO' } });
  const typed = (slotId, productId, planned) => ({ slotId, productId, inputId: 'pla', planned: d(planned) });
  const build = () => {
    const stored = order([
      plate(1, '10', { items: [pieceRow('s1', '10'), vaseRow('s1', '2')], inputs: [typed('s1', 'jesus', 120), typed('s1', 'vase', 20)] }),
      plate(2, '2', { items: [vaseRow('s2', '2')], inputs: [typed('s2', 'vase', 20)] }),
    ]);
    // Four vases are produced and two come from stock; the vase's own expense of 12 is theirs alone.
    stored.items.push({
      productId: 'vase', planned: d(4), fromStock: d(2), salePrice: d(30), product: { sku: 'VASO', name: 'Vaso', unit },
      consumption: [{ productId: 'vase', inputId: 'pla', planned: d(40), released: d(0), input: pla }],
    });
    stored.expenses = [{ id: 'v', source: 'MANUAL', inputId: null, productId: 'vase', title: 'Pintura', value: d(12), edited: true, charged: false }];
    return stored;
  };
  // 8 for the four produced vases and 4 kept by the two from stock.
  assert.deepEqual([productionPart(d(12), build().items[1]).toFixed(), stockExpenses(build().expenses, build().items).get('vase').toFixed()], ['8', '4']);
  const first = plateClosing(build(), 1, d(1), finish(10));
  const cost = productId => first.costing.items.find(item => item.productId === productId).expenseCost.toFixed();
  // The mixed plate gives the vase half of its produced part, and the other product nothing.
  assert.deepEqual([cost('vase'), cost('jesus')], ['4', '0']);
  const later = build();
  later.slots[0] = {
    ...later.slots[0], finishedAt: at(10),
    items: later.slots[0].items.map(row => ({ ...row, ...first.costing.items.find(item => item.productId === row.productId), lost: d(0) })),
    inputs: first.costing.rows.map(row => ({ slotId: 's1', productId: row.productId, inputId: row.inputId, planned: row.planned, used: row.used, unitCost: row.unitCost })),
  };
  later.items[0].consumption[0].released = d(120);
  later.items[1].consumption[0].released = d(20);
  const last = plateClosing(later, 2, d(1), finish(12));
  assert.deepEqual([last.last, last.costing.items[0].expenseCost.toFixed()], [true, '4']);
  const total = orderClosing(later, last, stockExtras(later, last));
  const vase = total.items.find(item => item.productId === 'vase');
  // The produced vases carried exactly 8, and the stock ones keep 4 out of the production cost.
  assert.deepEqual([vase.expenseCost.toFixed(), total.expenseCost.toFixed(), total.stockCost.get('vase').toFixed()], ['8', '8', '4']);
});
