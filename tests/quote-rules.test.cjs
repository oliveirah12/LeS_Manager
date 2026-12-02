const assert = require('node:assert/strict');
const { test } = require('node:test');
const { addDays, quoteActions, quoteBlock } = require('../dist/api/quotes/rules.js');

test('each situation allows only its own actions', () => {
  assert.deepEqual(quoteActions('DRAFT'), ['edit', 'send', 'approve', 'reject']);
  assert.deepEqual(quoteActions('SENT'), ['edit', 'approve', 'reject']);
  assert.deepEqual(quoteActions('APPROVED'), []);
  assert.deepEqual(quoteActions('REJECTED'), ['delete']);
});

test('a refused action explains the rule', () => {
  assert.equal(quoteBlock('SENT', 'edit'), null);
  assert.match(quoteBlock('APPROVED', 'edit'), /rascunho ou enviado/);
  assert.match(quoteBlock('SENT', 'delete'), /recusado/);
  assert.match(quoteBlock('SENT', 'send'), /rascunho/);
});

test('the validity counts calendar days across months and years', () => {
  assert.equal(addDays('2026-11-25', 15), '2026-12-10');
  assert.equal(addDays('2026-12-20', 15), '2027-01-04');
  assert.equal(addDays('2028-02-28', 1), '2028-02-29');
});

test('a quote costs the chosen brand, and only stock access reveals its balance', async () => {
  require('reflect-metadata');
  const { Prisma } = require('@prisma/client');
  const { QuoteService } = require('../dist/api/quotes/quotes.js');
  const d = value => new Prisma.Decimal(value);
  const unit = { symbol: 'g', familyId: 'mass', family: { units: [{ symbol: 'g' }] } };
  const color = { id: 'red', typeId: 't', groupId: null, colorId: 'c', familyId: 'mass', type: { name: 'Filamento' }, group: null, color: { name: 'Vermelho' } };
  const roll = (id, quantity, cost) => ({
    id, sku: id, name: id, brand: null, typeId: 't', groupId: null, colorId: 'c', quantity: d(quantity), currentCost: d(cost), lastPurchaseExpense: null, unit,
  });
  const rolls = [roll('barata', 1000, '0.08'), roll('cara', 1000, '0.14')];
  const product = {
    id: 'p', sku: 'P', name: 'Peça', active: true, imageFileId: null, salePrice: d(9), marginPercent: null, wastePercent: d(0), printMinutes: null,
    type: { isManufactured: true }, unit, costs: [], recipe: [], colorRecipe: [{ quantity: d(25), colorInput: color }],
  };
  const quote = colorBrands => ({
    id: 'q', number: 1, status: 'DRAFT', details: [], estimatedMinutes: 60, validUntil: new Date('2099-01-01'), printer: { id: 'i', name: 'I', powerWatts: d(0), hourlyCost: d(0) },
    user: { name: 'U' }, productionOrder: null, discountPercent: d(0), paymentMethod: null, paymentMethodId: null, feePercent: null, expenses: [], colorBrands, inputs: [],
    slots: [{ position: 1, plates: null, printerId: 'i', plannedStart: null, minutes: 60, printer: { id: 'i', name: 'I', powerWatts: d(0), hourlyCost: d(0) } }],
    items: [{ productId: 'p', quantity: d(10), salePrice: d(9), marginPercent: null, product }],
  });
  const overview = (stored, seeCosts) => new QuoteService({
    quote: { findMany: async () => [stored], count: async () => 1 }, printer: { findMany: async () => [] }, paymentMethod: { findMany: async () => [] },
    product: { findMany: async ({ where }) => where.type?.isInput ? [] : where.OR.some(row => row.colorId) ? rolls : [product] },
    companySettings: { findUniqueOrThrow: async () => ({ quoteValidityDays: 15 }) }, productionSettings: { findUniqueOrThrow: async () => ({ energyRate: d(0) }) },
    productionConsumption: { groupBy: async () => [] },
  }).overview({ page: 1 }, seeCosts);
  const chosen = quote([{ colorInputId: 'red', inputId: 'cara', input: rolls[1] }]);
  const [priced] = (await overview(chosen, true)).quotes;
  assert.equal(priced.budget.materialCost.toString(), '35');
  assert.deepEqual([priced.colors[0].brand.needed.toString(), priced.colors[0].brand.free.toString(), priced.colors[0].brand.block], ['250', '1000', null]);
  // Quotes saved before the choice existed keep the average: 250 × 0.11.
  const [average] = (await overview(quote([]), true)).quotes;
  assert.deepEqual([average.budget.materialCost.toString(), average.colors[0].brand], ['27.5', null]);
  const hidden = await overview(chosen, false);
  assert.equal(hidden.quotes[0].colors[0].brand.id, 'cara');
  assert.doesNotMatch(JSON.stringify(hidden), /"(free|needed|currentCost|materialCost)"/);
});
