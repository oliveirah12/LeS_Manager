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
const group = (printerId, start, minutes, plates = null) => ({ plates, printerId, plannedStart: at(start), minutes });

test('an older client still sends one printer, start and time, and it becomes a single group', () => {
  assert.deepEqual(slots.slotsOf({ printerId: 'a', plannedStart: at(10), estimatedMinutes: 90 }), [group('a', 10, 90)]);
  assert.deepEqual(slots.slotsOf({ slots: [group('b', 8, 30)], printerId: 'a', plannedStart: at(10), estimatedMinutes: 90 }), [group('b', 8, 30)]);
  assert.throws(() => slots.slotsOf({ printerId: 'a' }), /impressora, o início e o tempo/);
});

test('the order sums its groups: first printer, earliest start, total time and latest end', () => {
  assert.deepEqual(slots.slotSummary([group('a', 14, 60), group('b', 9, 120)]), {
    printerId: 'a', plannedStart: at(9), estimatedMinutes: 180, expectedEnd: at(15),
  });
  assert.deepEqual(slots.slotRows([group('a', 14, 60, 2)]).map(row => [row.position, row.plates, row.expectedEnd]), [[1, 2, at(15)]]);
});

test('two groups of one order never share a printer at the same time', () => {
  assert.throws(() => slots.requireApartSlots([group('a', 10, 120), group('b', 10, 60), group('a', 11, 60)]), /grupos 1 e 3/);
  assert.doesNotThrow(() => slots.requireApartSlots([group('a', 10, 120), group('a', 12, 60), group('b', 10, 60)]));
});

test('each group holds the printer by its own progress, and the agenda names the group only when there are several', () => {
  const slot = values => ({
    position: 2, plannedStart: at(10), expectedEnd: at(12), startedAt: null, finishedAt: null, order: { number: 7, status: 'PRINTING', _count: { slots: 2 } }, ...values,
  });
  assert.equal(slots.slotAsOrder(slot()).status, 'PLANNED');
  assert.equal(slots.slotAsOrder(slot({ startedAt: at(10) })).status, 'PRINTING');
  assert.equal(slots.slotAsOrder(slot({ startedAt: at(10), finishedAt: at(11) })).status, 'DONE');
  assert.equal(slots.slotAsOrder(slot({ order: { number: 7, status: 'CANCELED', _count: { slots: 2 } } })).status, 'CANCELED');
  assert.deepEqual(busyWithin([slots.slotAsOrder(slot())], period(9, 13), at(8)), [{ number: 7, group: 2, start: at(10), end: at(12) }]);
  assert.equal(slots.slotAsOrder(slot({ order: { number: 7, status: 'PLANNED', _count: { slots: 1 } } })).group, undefined);
});

test('a quote forecast shows only groups with a start that touch the window', () => {
  const forecast = (position, start, minutes, count = 2) => ({ position, plannedStart: start === null ? null : at(start), minutes, quote: { number: 4, _count: { slots: count } } });
  assert.deepEqual(slots.forecastWithin([forecast(2, 14, 60), forecast(1, 9, 60), forecast(3, null, 60), forecast(4, 1, 60)], period(8, 20)), [
    { number: 4, group: 1, start: at(9), end: at(10) },
    { number: 4, group: 2, start: at(14), end: at(15) },
  ]);
  assert.deepEqual(slots.forecastWithin([forecast(1, 9, 60, 1)], period(8, 20)), [{ number: 4, start: at(9), end: at(10) }]);
});

test('a quote sums the plates of its groups, keeps a start when an older client leaves it out, and starts are optional', () => {
  assert.deepEqual(slots.quoteSlotSummary([{ ...group('a', 14, 60, 2) }, { ...group('b', 9, 30, 3) }], 1), {
    printerId: 'a', estimatedMinutes: 90, plannedStart: at(9), printPlates: 5,
  });
  assert.deepEqual(slots.quoteSlotSummary([{ plates: null, printerId: 'a', plannedStart: null, minutes: 60 }], 4), {
    printerId: 'a', estimatedMinutes: 60, plannedStart: null, printPlates: 4,
  });
  assert.deepEqual(slots.quoteSlotsOf({ printerId: 'a', estimatedMinutes: 60, printPlates: 2 }, at(8)), [{ plates: 2, printerId: 'a', minutes: 60, plannedStart: at(8) }]);
  assert.equal(slots.quoteSlotsOf({ printerId: 'a', estimatedMinutes: 60, printPlates: null, plannedStart: null }, at(8))[0].plannedStart, null);
});
