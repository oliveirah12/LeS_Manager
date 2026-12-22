const assert = require('node:assert/strict');
const { test } = require('node:test');
const { busyPeriod, busyWithin, findClash, overlaps } = require('../dist/api/production/schedule.js');
const { orderSearch } = require('../dist/api/production/order-search.js');

test('the order search reads numbers, drops accents and keeps wildcards literal', () => {
  assert.deepEqual(orderSearch(' Peça '), { pattern: '%Peca%', number: null });
  assert.equal(orderSearch('12').number, 12);
  assert.equal(orderSearch('#12').number, 12);
  assert.equal(orderSearch('12A').number, null);
  assert.equal(orderSearch('1234567890').number, null);
  assert.equal(orderSearch('50%_a').pattern, '%50\\%\\_a%');
});

const at = hour => new Date(Date.UTC(2026, 10, 23, hour));
const order = values => ({ number: 1, status: 'PLANNED', plannedStart: at(10), expectedEnd: at(12), startedAt: null, finishedAt: null, ...values });
const period = (start, end) => ({ start: at(start), end: at(end) });

test('a print may start at the exact time the previous one ends', () => {
  assert.equal(overlaps(period(10, 12), period(12, 14)), false);
  assert.equal(overlaps(period(10, 12), period(11, 13)), true);
  assert.equal(overlaps(period(10, 14), period(11, 12)), true);
});

test('each status holds the printer for its own period', () => {
  const now = at(13);
  assert.deepEqual(busyPeriod(order(), now), period(10, 12));
  assert.equal(busyPeriod(order({ status: 'CANCELED' }), now), null);
  assert.deepEqual(busyPeriod(order({ status: 'DONE', startedAt: at(9), finishedAt: at(11) }), now), period(9, 11));
  assert.deepEqual(busyPeriod(order({ status: 'PRINTING', startedAt: at(9), expectedEnd: at(15) }), now), period(9, 15));
});

test('a late print stays busy until now', () => {
  const late = order({ status: 'PRINTING', startedAt: at(9), expectedEnd: at(11) });
  assert.deepEqual(busyPeriod(late, at(13)), period(9, 13));
  assert.equal(findClash([late], period(12, 14), at(13)).order.number, 1);
  assert.equal(findClash([late], period(13, 14), at(13)), null);
});

test('the agenda lists whole periods in time order and only what touches the window', () => {
  const orders = [
    order({ number: 3, plannedStart: at(14), expectedEnd: at(20) }),
    order({ number: 2, plannedStart: at(8), expectedEnd: at(11) }),
    order({ number: 4, plannedStart: at(1), expectedEnd: at(2) }),
    order({ number: 5, status: 'CANCELED' }),
  ];
  assert.deepEqual(busyWithin(orders, period(10, 15), at(9)), [
    { number: 2, start: at(8), end: at(11) },
    { number: 3, start: at(14), end: at(20) },
  ]);
});

test('a canceled order never clashes', () => {
  assert.equal(findClash([order({ status: 'CANCELED' })], period(10, 12), at(9)), null);
});

const slots = require('../dist/api/production/slots.js');
const plate = (printerId, start, minutes) => ({ printerId, plannedStart: at(start), minutes });

test('a plate without a start is pending: it holds no printer and the agenda leaves it out', () => {
  const pending = { position: 1, plannedStart: null, expectedEnd: null, startedAt: null, finishedAt: null, order: { number: 7, status: 'PLANNED', _count: { slots: 1 } } };
  assert.equal(slots.slotAsOrder(pending), null);
  assert.doesNotThrow(() => slots.requireApartSlots([{ printerId: 'a', plannedStart: null, minutes: 60 }, plate('a', 10, 60)]));
  assert.deepEqual(slots.slotRows([{ printerId: 'a', plannedStart: null, minutes: 60 }]).map(row => [row.plannedStart, row.expectedEnd]), [[null, null]]);
  // Every plate pending: the order starts now only as a reference for the lists.
  assert.deepEqual(slots.slotSummary([{ printerId: 'a', plannedStart: null, minutes: 30 }, { printerId: 'b', plannedStart: null, minutes: 60 }], at(8)), {
    printerId: 'a', plannedStart: at(8), estimatedMinutes: 90, expectedEnd: new Date(at(8).getTime() + 90 * 60000),
  });
  assert.deepEqual(slots.slotSummary([{ printerId: 'a', plannedStart: null, minutes: 30 }, plate('b', 9, 60)], at(8)).plannedStart, at(9));
});

test('the order sums its plates: first printer, earliest start, total time and latest end', () => {
  assert.deepEqual(slots.slotSummary([plate('a', 14, 60), plate('b', 9, 120)]), {
    printerId: 'a', plannedStart: at(9), estimatedMinutes: 180, expectedEnd: at(15),
  });
  assert.deepEqual(slots.slotRows([plate('a', 14, 60)]).map(row => [row.position, row.expectedEnd]), [[1, at(15)]]);
});

test('two plates of one order never share a printer at the same time', () => {
  assert.throws(() => slots.requireApartSlots([plate('a', 10, 120), plate('b', 10, 60), plate('a', 11, 60)]), /placas 1 e 3/);
  assert.doesNotThrow(() => slots.requireApartSlots([plate('a', 10, 120), plate('a', 12, 60), plate('b', 10, 60)]));
});

test('each plate holds the printer by its own progress, and the agenda names the plate only when there are several', () => {
  const slot = values => ({
    position: 2, plannedStart: at(10), expectedEnd: at(12), startedAt: null, finishedAt: null, order: { number: 7, status: 'PRINTING', _count: { slots: 2 } }, ...values,
  });
  assert.equal(slots.slotAsOrder(slot()).status, 'PLANNED');
  assert.equal(slots.slotAsOrder(slot({ startedAt: at(10) })).status, 'PRINTING');
  assert.equal(slots.slotAsOrder(slot({ startedAt: at(10), finishedAt: at(11) })).status, 'DONE');
  assert.equal(slots.slotAsOrder(slot({ order: { number: 7, status: 'CANCELED', _count: { slots: 2 } } })).status, 'CANCELED');
  assert.deepEqual(busyWithin([slots.slotAsOrder(slot())], period(9, 13), at(8)), [{ number: 7, plate: 2, start: at(10), end: at(12) }]);
  assert.equal(slots.slotAsOrder(slot({ order: { number: 7, status: 'PLANNED', _count: { slots: 1 } } })).plate, undefined);
});

test('a plate takes its typed consumption grown by its lost material, and each consumption belongs to a product it prints', () => {
  const { Prisma } = require('@prisma/client');
  const d = value => new Prisma.Decimal(value);
  assert.equal(slots.withLoss(d(100), d('12.5')).toFixed(), '112.5');
  assert.equal(slots.withLoss(d('0.3'), d(0)).toFixed(), '0.3');
  const plateOf = inputs => [{ items: [{ productId: 'jesus', quantity: d(2) }], inputs }];
  assert.doesNotThrow(() => slots.requirePlateInputs(plateOf([{ productId: 'jesus', inputId: 'pla', quantity: d(20) }, { productId: 'jesus', colorInputId: 'red', quantity: d(5) }])));
  assert.throws(() => slots.requirePlateInputs(plateOf([{ productId: 'key', inputId: 'pla', quantity: d(1) }])), /produto que ela não imprime/);
  assert.throws(() => slots.requirePlateInputs(plateOf([{ productId: 'jesus', inputId: 'pla', quantity: d(1) }, { productId: 'jesus', inputId: 'pla', quantity: d(2) }])), /uma vez por produto/);
  assert.deepEqual(slots.quoteSlotRows([{ printerId: 'a', minutes: 60, lossPercent: d(5), items: [], inputs: [{ productId: 'jesus', colorInputId: 'red', quantity: d(5) }] }])[0].inputs.create,
    [{ productId: 'jesus', inputId: null, colorInputId: 'red', quantity: d(5) }]);
});

test('a single plate prints every piece, and several plates must add up to each product without repeating one', () => {
  const { Prisma } = require('@prisma/client');
  const d = value => new Prisma.Decimal(value);
  const products = [{ productId: 'jesus', quantity: d(10), sku: 'JESUS' }, { productId: 'key', quantity: d(4), sku: 'CHAVEIRO' }];
  const items = rows => rows.map(([productId, quantity]) => ({ productId, quantity: d(quantity) }));
  const show = plates => plates.map(plate => plate.items.map(item => item.productId + ' ' + item.quantity.toFixed()));
  assert.deepEqual(show(slots.plateContents([plate('a', 9, 60)], products)), [['jesus 10', 'key 4']]);
  const split = [{ ...plate('a', 9, 60), items: items([['jesus', '6'], ['key', '4']]) }, { ...plate('a', 14, 60), items: items([['jesus', '4']]) }];
  assert.deepEqual(show(slots.plateContents(split, products)), [['jesus 6', 'key 4'], ['jesus 4']]);
  assert.throws(() => slots.plateContents([split[0], { ...split[1], items: items([['jesus', '3']]) }], products), /imprimem 9 de JESUS, mas a lista tem 10/);
  assert.throws(() => slots.plateContents([split[0], { ...split[1], items: [] }], products), /o que a placa 2 imprime/);
  assert.throws(() => slots.plateContents([split[0], { ...split[1], items: items([['jesus', '2'], ['jesus', '2']]) }], products), /cada produto uma vez na placa 2/);
  assert.throws(() => slots.plateContents([split[0], { ...split[1], items: items([['vase', '4']]) }], products), /A placa 2 imprime um produto que não está na lista/);
});

test('a quote sums its plates into the first printer and the total time, and never schedules them', () => {
  assert.deepEqual(slots.quoteSlotSummary([plate('a', 14, 60), plate('b', 9, 30)]), { printerId: 'a', estimatedMinutes: 90 });
  assert.deepEqual(slots.slotValues([{ position: 1, printer: { name: 'A1' }, minutes: 60, items: [] }]), ['Placa 1 · A1 · sem peças · 60 min']);
  assert.deepEqual(slots.slotValues([{ position: 1, printer: { name: 'A1' }, plannedStart: null, minutes: 60, items: [] }]), ['Placa 1 · A1 · sem peças · pendente · 60 min']);
});
