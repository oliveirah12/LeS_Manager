const assert = require('node:assert/strict');
const { test } = require('node:test');
const { Prisma } = require('@prisma/client');
const { installmentLabel, matchPlan, planBlock, rankTitles, owed, receiptSplit, titleState } = require('../dist/api/receivables/rules.js');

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

test('an entry pays the chosen installments, and a smaller one says if the rest is a fee or a balance', () => {
  const rows = [{ id: 'a', name: 'A', amount: d('40'), received: false }, { id: 'b', name: 'B', amount: d('60'), received: false }];
  const receipts = plan => [...plan.receipts].map(([id, amount]) => [id, amount.toFixed()]);
  assert.deepEqual(receipts(matchPlan(d('100'), rows)), [['a', '40'], ['b', '60']]);
  assert.match(matchPlan(d('100.01'), rows).block, /0\.01 a mais/);
  assert.match(matchPlan(d('97'), rows).block, /3\.00 a menos/);
  assert.deepEqual(receipts(matchPlan(d('97'), rows, 'FEE')), [['a', '40'], ['b', '60']]);
  assert.deepEqual(receipts(matchPlan(d('97'), rows, 'OPEN')), [['a', '40'], ['b', '57']]);
  // The last one would receive nothing, so it does not belong to this entry.
  assert.match(matchPlan(d('40'), rows, 'OPEN').block, /não chega a pagar B/);
  // Installments received by hand only gain the link, and there is no open one to keep a balance.
  const paid = rows.map(row => ({ ...row, received: true }));
  assert.deepEqual([matchPlan(d('100'), paid).block, receipts(matchPlan(d('100'), paid))], [null, []]);
  assert.match(matchPlan(d('97'), paid, 'OPEN').block, /só pode ser taxa/);
});

test('the suggestions start with the same value, then the customer named in the entry, then the closest day', () => {
  const row = (id, amount, customerName, day) => ({ id, amount: d(amount), customerName, day });
  const ranked = rankTitles([row('far', '10', 'Outro', '2026-01-01'), row('near', '10', 'Outro', '2026-12-18'), row('named', '10', 'João Conceição', '2026-01-01'), row('exact', '50', 'Outro', '2026-01-01')],
    { amount: d('50'), date: '2026-12-19', text: 'PIX RECEBIDO JOAO CONCEICAO' });
  assert.deepEqual(ranked.map(item => item.id), ['exact', 'named', 'near', 'far']);
});
