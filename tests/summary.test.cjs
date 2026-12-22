const assert = require('node:assert/strict');
const test = require('node:test');
const { addDays, countByDay, weekOf } = require('../dist/api/production/summary.js');

test('the week runs from Monday to Sunday, across months and years', () => {
  assert.deepEqual(weekOf('2026-12-22'), ['2026-12-21', '2026-12-22', '2026-12-23', '2026-12-24', '2026-12-25', '2026-12-26', '2026-12-27']);
  assert.equal(weekOf('2026-12-27')[0], '2026-12-21', 'Sunday closes the week that began on Monday');
  assert.deepEqual([weekOf('2027-01-01')[0], weekOf('2027-01-01')[6]], ['2026-12-28', '2027-01-03']);
  assert.equal(addDays('2026-03-01', -1), '2026-02-28');
});

test('plates count on their day in Brasília time, and empty days count zero', () => {
  const week = weekOf('2026-12-22');
  // 01:00 UTC on the 23rd is still the 22nd in Brasília.
  const counted = countByDay(week, [new Date('2026-12-23T01:00:00Z'), new Date('2026-12-22T15:00:00Z'), new Date('2026-12-28T15:00:00Z')]);
  assert.deepEqual(counted.map(row => row.plates), [0, 2, 0, 0, 0, 0, 0]);
});
