const assert = require('node:assert/strict');
const { test } = require('node:test');
const { Prisma } = require('@prisma/client');
const { installmentLabel, planBlock, owed, receiptSplit, titleState } = require('../dist/api/receivables/rules.js');

const d = value => new Prisma.Decimal(value);

test('the installments add up to the total in cents, and a sale may go without a plan', () => {
  assert.equal(planBlock(d('100'), []), null);
  assert.equal(planBlock(d('100.004'), [{ dueDate: '2027-01-10', amount: d('40') }, { dueDate: '2027-02-10', amount: d('60') }]), null);
  assert.match(planBlock(d('100'), [{ dueDate: '2027-01-10', amount: d('40') }]), /somam 40.00.*100.00/);
  assert.equal(owed(d('58.335')).toFixed(), '58.34');
});

test('a partial receipt leaves the rest open, and paying more than the title is refused', () => {
  assert.deepEqual(receiptSplit(d('60'), d('60')), { block: null, rest: null });
  assert.equal(receiptSplit(d('60'), d('25')).rest.toFixed(), '35');
  assert.match(receiptSplit(d('60'), d('60.01')).block, /passa do valor/);
  assert.match(receiptSplit(d('60'), d('0')).block, /maior que zero/);
});

test('labels and states follow the installment and the day', () => {
  assert.equal(installmentLabel({ number: 2, sub: 0 }), '2');
  assert.equal(installmentLabel({ number: 2, sub: 1 }), '2.1');
  const due = new Date('2026-12-19T00:00:00.000Z');
  assert.equal(titleState({ dueDate: due, receivedAt: null }, '2026-12-19'), 'OPEN');
  assert.equal(titleState({ dueDate: due, receivedAt: null }, '2026-12-20'), 'OVERDUE');
  assert.equal(titleState({ dueDate: due, receivedAt: due }, '2026-12-20'), 'RECEIVED');
});
