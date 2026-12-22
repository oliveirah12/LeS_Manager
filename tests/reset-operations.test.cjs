const assert = require('node:assert/strict');
const { test } = require('node:test');
const { Prisma } = require('@prisma/client');
const { keptModels, numberedTables, steps } = require('../dist/api/reset-operations.js');

const clientName = model => model[0].toLowerCase() + model.slice(1);

test('the reset decides about every table: it keeps the registers and clears the operations', () => {
  const models = Prisma.dmmf.datamodel.models.map(model => clientName(model.name)).sort();
  const cleared = steps.map(step => step.model);
  assert.deepEqual(cleared.filter(model => keptModels.includes(model)), [], 'uma tabela não pode ser mantida e apagada');
  assert.equal(new Set(cleared).size, cleared.length);
  assert.deepEqual([...cleared, ...keptModels].sort(), models, 'toda tabela nova precisa entrar em uma das listas do reset');
  for (const kept of ['user', 'profile', 'session', 'bankConnection', 'product', 'customer', 'supplier', 'paymentMethod', 'companySettings']) {
    assert.ok(keptModels.includes(kept), kept);
  }
  assert.ok(cleared.includes('auditEvent'), 'o reset apaga a auditoria');
});

test('children go before their parents, so no foreign key stops the reset', () => {
  const order = model => steps.findIndex(step => step.model === model);
  for (const [child, parent] of [
    ['saleInstallment', 'bankReconciliation'], ['saleInstallment', 'sale'], ['quote', 'sale'], ['quote', 'productionOrder'], ['purchaseItem', 'movement'],
    ['movement', 'sale'], ['movement', 'productionOrder'], ['movement', 'purchase'], ['purchaseItemCost', 'purchaseCost'], ['purchaseDocument', 'purchase'],
    ['productionConsumption', 'productionItem'], ['productionSlotItem', 'productionSlot'], ['productionItem', 'productionOrder'], ['inventoryRow', 'inventoryBatch'],
  ]) assert.ok(order(child) < order(parent), child + ' antes de ' + parent);
});

test('the numbers of purchases, orders, quotes and sales start again at 1', () => {
  assert.deepEqual([...numberedTables].sort(), ['ProductionOrder', 'Purchase', 'Quote', 'Sale']);
});
