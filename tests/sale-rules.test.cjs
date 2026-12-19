const assert = require('node:assert/strict');
const { test } = require('node:test');
const { repeatedProduct, saleActions, saleBlock } = require('../dist/api/sales/rules.js');

test('a draft may change, be concluded or deleted, and a concluded sale allows nothing', () => {
  assert.deepEqual(saleActions('DRAFT'), ['edit', 'conclude', 'delete']);
  assert.deepEqual(saleActions('DONE'), []);
});

test('a refused sale action explains the rule', () => {
  assert.equal(saleBlock('DRAFT', 'conclude'), null);
  assert.match(saleBlock('DONE', 'edit'), /rascunho/);
  assert.match(saleBlock('DONE', 'conclude'), /concluída/);
  assert.match(saleBlock('DONE', 'delete'), /rascunho/);
});

test('each product enters the sale once', () => {
  assert.equal(repeatedProduct([{ productId: 'a' }, { productId: 'b' }]), null);
  assert.equal(repeatedProduct([{ productId: 'a' }, { productId: 'b' }, { productId: 'a' }]), 'a');
});
