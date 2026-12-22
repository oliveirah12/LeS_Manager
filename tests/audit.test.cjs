require('reflect-metadata');
const assert = require('node:assert/strict');
const { test } = require('node:test');
const { METHOD_METADATA, PATH_METADATA } = require('@nestjs/common/constants');
const { RequestMethod } = require('@nestjs/common');
const { AUDIT } = require('../dist/api/audit/recorder.js');

const controllers = [
  require('../dist/api/access/access.js').AccessController,
  require('../dist/api/audit/audit.js').AuditController,
  require('../dist/api/catalog/catalog.js').CatalogController,
  require('../dist/api/catalog/products.js').ProductController,
  require('../dist/api/catalog/recipe.js').RecipeController,
  require('../dist/api/files/files.js').ProductFilesController,
  require('../dist/api/files/files.js').ProductImageController,
  require('../dist/api/files/files.js').PendingUploadController,
  require('../dist/api/finance/finance.js').FinanceController,
  require('../dist/api/production/corrections.js').ProductionCorrectionController,
  require('../dist/api/production/plate-corrections.js').PlateCorrectionController,
  require('../dist/api/production/orders.js').ProductionOrderController,
  require('../dist/api/production/payments.js').PaymentMethodController,
  require('../dist/api/production/production.js').ProductionController,
  require('../dist/api/purchases/documents.js').PurchaseDocumentController,
  require('../dist/api/purchases/documents.js').PurchaseDocumentSearchController,
  require('../dist/api/purchases/purchases.js').PurchaseController,
  require('../dist/api/purchases/suppliers.js').SupplierController,
  require('../dist/api/customers/customers.js').CustomerController,
  require('../dist/api/quotes/quotes.js').QuoteController,
  require('../dist/api/sales/sales.js').SaleController,
  require('../dist/api/receivables/receivables.js').ReceivableController,
  require('../dist/api/receivables/bank-match.js').BankMatchController,
  require('../dist/api/registrations/company.js').CompanyController,
  require('../dist/api/registrations/costs.js').CostItemController,
  require('../dist/api/stock/controller.js').StockController,
];

test('purchase document routes read with purchases:view and write with purchases:operate', () => {
  const controller = require('../dist/api/purchases/documents.js').PurchaseDocumentController;
  const routes = Object.getOwnPropertyNames(controller.prototype).filter(name => Reflect.getMetadata(METHOD_METADATA, controller.prototype[name]) !== undefined);
  assert.equal(routes.length, 4);
  for (const name of routes) {
    const handler = controller.prototype[name];
    const reads = Reflect.getMetadata(METHOD_METADATA, handler) === RequestMethod.GET;
    assert.deepEqual(Reflect.getMetadata('permissions', handler), [reads ? 'purchases:view' : 'purchases:operate'], name);
    assert.equal(typeof Reflect.getMetadata(AUDIT, handler), reads ? 'undefined' : 'string', name);
  }
  const search = require('../dist/api/purchases/documents.js').PurchaseDocumentSearchController;
  for (const name of ['search', 'filters']) assert.deepEqual(Reflect.getMetadata('permissions', search.prototype[name]), ['purchases:view'], name);
});

test('the price panel reads and saves with stock:operate, and only the save is audited', () => {
  const controller = require('../dist/api/stock/controller.js').StockController;
  for (const name of ['pricingOptions', 'pricingView', 'settings']) assert.deepEqual(Reflect.getMetadata('permissions', controller.prototype[name]), ['stock:operate'], name);
  assert.equal(Reflect.getMetadata(AUDIT, controller.prototype.pricingView), undefined);
  assert.equal(Reflect.getMetadata(AUDIT, controller.prototype.settings), 'Alterar parâmetros de estoque');
});

test('production routes require the production permission', () => {
  const productionControllers = [
    require('../dist/api/production/production.js').ProductionController, require('../dist/api/production/orders.js').ProductionOrderController,
  ];
  for (const controller of productionControllers) {
    for (const name of Object.getOwnPropertyNames(controller.prototype)) {
      const handler = controller.prototype[name];
      const method = Reflect.getMetadata(METHOD_METADATA, handler);
      if (method === undefined) continue;
      assert.deepEqual(Reflect.getMetadata('permissions', handler), [method === RequestMethod.GET ? 'production:view' : 'production:operate'], name);
    }
  }
});

test('quote routes read with quotes:view, write with quotes:operate, and drafting an order also needs production:operate', () => {
  const controller = require('../dist/api/quotes/quotes.js').QuoteController;
  const routes = Object.getOwnPropertyNames(controller.prototype).filter(name => Reflect.getMetadata(METHOD_METADATA, controller.prototype[name]) !== undefined);
  assert.equal(routes.length, 13);
  const labels = {
    create: 'Criar orçamento', update: 'Editar orçamento', send: 'Enviar orçamento', reject: 'Recusar orçamento', approve: 'Aprovar orçamento', remove: 'Excluir orçamento', cancel: 'Cancelar orçamento',
  };
  for (const name of routes) {
    const handler = controller.prototype[name];
    const reads = Reflect.getMetadata(METHOD_METADATA, handler) === RequestMethod.GET;
    // The order draft only reads, but creating that order approves the quotes. An approval checks the module of what it opens.
    const expected = name === 'importDraft' ? ['quotes:operate', 'production:operate'] : reads ? ['quotes:view'] : ['quotes:operate'];
    assert.deepEqual(Reflect.getMetadata('permissions', handler), expected, name);
    assert.equal(Reflect.getMetadata(AUDIT, handler), reads ? undefined : labels[name], name);
  }
  assert.ok(require('../dist/api/access/security.js').configurablePermissions.includes('quotes:operate'));
});

test('sale routes read with sales:view and write with sales:operate, each with its own label', () => {
  const controller = require('../dist/api/sales/sales.js').SaleController;
  const routes = Object.getOwnPropertyNames(controller.prototype).filter(name => Reflect.getMetadata(METHOD_METADATA, controller.prototype[name]) !== undefined);
  assert.equal(routes.length, 11);
  const labels = { deliver: 'Dar baixa da venda', create: 'Criar venda', update: 'Editar venda', conclude: 'Concluir venda', remove: 'Excluir venda', cancel: 'Cancelar venda' };
  for (const name of routes) {
    const handler = controller.prototype[name];
    const reads = Reflect.getMetadata(METHOD_METADATA, handler) === RequestMethod.GET;
    // Canceling puts stock back, so it needs its own permission.
    const expected = name === 'cancel' ? ['sales:view', 'sales:cancel'] : [reads ? 'sales:view' : 'sales:operate'];
    assert.deepEqual(Reflect.getMetadata('permissions', handler), expected, name);
    assert.equal(Reflect.getMetadata(AUDIT, handler), reads ? undefined : labels[name], name);
  }
  const { canAccess, configurablePermissions } = require('../dist/api/access/security.js');
  assert.ok(configurablePermissions.includes('sales:operate') && configurablePermissions.includes('sales:cancel'));
  assert.equal(canAccess(['sales:operate'], 'sales:cancel'), false);
  assert.equal(canAccess(['admin'], 'sales:cancel'), true);
});

test('receivables read with finance:view and write with finance:operate, each with its own label', () => {
  const controller = require('../dist/api/receivables/receivables.js').ReceivableController;
  const labels = { receive: 'Receber parcela', reverse: 'Estornar recebimento', dueDate: 'Alterar vencimento' };
  const routes = Object.getOwnPropertyNames(controller.prototype).filter(name => Reflect.getMetadata(METHOD_METADATA, controller.prototype[name]) !== undefined);
  assert.equal(routes.length, 4);
  for (const name of routes) {
    const handler = controller.prototype[name];
    const reads = Reflect.getMetadata(METHOD_METADATA, handler) === RequestMethod.GET;
    assert.deepEqual(Reflect.getMetadata('permissions', handler), [reads ? 'finance:view' : 'finance:operate'], name);
    assert.equal(Reflect.getMetadata(AUDIT, handler), reads ? undefined : labels[name], name);
  }
});

test('correcting a finished order needs its own permission, which nothing else grants', () => {
  const { canAccess, configurablePermissions } = require('../dist/api/access/security.js');
  const controller = require('../dist/api/production/corrections.js').ProductionCorrectionController;
  assert.deepEqual(Reflect.getMetadata('permissions', controller.prototype.revisions), ['production:view']);
  for (const name of ['preview', 'correct']) assert.deepEqual(Reflect.getMetadata('permissions', controller.prototype[name]), ['production:view', 'production:correct'], name);
  assert.equal(Reflect.getMetadata(AUDIT, controller.prototype.preview), false);
  assert.equal(typeof Reflect.getMetadata(AUDIT, controller.prototype.correct), 'string');
  assert.ok(configurablePermissions.includes('production:correct'));
  assert.equal(canAccess(['production:operate', 'production:view', 'stock:operate'], 'production:correct'), false);
  assert.equal(canAccess(['production:correct'], 'production:operate'), false);
  assert.equal(canAccess(['admin'], 'production:correct'), true);
});

test('correcting a purchase needs its own permission, which nothing else grants', () => {
  const { canAccess, configurablePermissions } = require('../dist/api/access/security.js');
  const controller = require('../dist/api/purchases/corrections.js').PurchaseCorrectionController;
  assert.deepEqual(Reflect.getMetadata('permissions', controller.prototype.revisions), ['purchases:view']);
  for (const name of ['options', 'preview', 'correct']) assert.deepEqual(Reflect.getMetadata('permissions', controller.prototype[name]), ['purchases:view', 'purchases:correct'], name);
  assert.equal(Reflect.getMetadata(AUDIT, controller.prototype.preview), false);
  assert.equal(Reflect.getMetadata(AUDIT, controller.prototype.correct), 'Corrigir compra');
  assert.ok(configurablePermissions.includes('purchases:correct'));
  assert.equal(canAccess(['purchases:operate', 'purchases:view', 'stock:operate'], 'purchases:correct'), false);
  assert.equal(canAccess(['purchases:correct'], 'purchases:operate'), false);
  assert.equal(canAccess(['admin'], 'purchases:correct'), true);
});

test('product file routes read with catalog:view and write with catalog:operate', () => {
  const controller = require('../dist/api/files/files.js').ProductFilesController;
  const routes = Object.getOwnPropertyNames(controller.prototype).filter(name => Reflect.getMetadata(METHOD_METADATA, controller.prototype[name]) !== undefined);
  assert.equal(routes.length, 5);
  for (const name of routes) {
    const handler = controller.prototype[name];
    const reads = Reflect.getMetadata(METHOD_METADATA, handler) === RequestMethod.GET;
    assert.deepEqual(Reflect.getMetadata('permissions', handler), [reads ? 'catalog:view' : 'catalog:operate'], name);
    if (!reads) assert.equal(typeof Reflect.getMetadata(AUDIT, handler), 'string', name);
  }
});

test('the product save is one audited route, and the empty recipe editor needs catalog:operate', () => {
  const controller = require('../dist/api/catalog/products.js').ProductController;
  assert.deepEqual([controller.prototype.create, controller.prototype.update].map(handler => Reflect.getMetadata(AUDIT, handler)), ['Criar produto', 'Alterar produto']);
  for (const name of ['create', 'update']) assert.deepEqual(Reflect.getMetadata('permissions', controller.prototype[name]), ['catalog:operate'], name);
  const recipe = require('../dist/api/catalog/recipe.js').RecipeController;
  assert.deepEqual(Reflect.getMetadata('permissions', recipe.prototype.options), ['catalog:operate']);
});

test('pending uploads need catalog:operate and are not audited until the product links them', () => {
  const controller = require('../dist/api/files/files.js').PendingUploadController;
  for (const name of ['image', 'file']) {
    assert.deepEqual(Reflect.getMetadata('permissions', controller.prototype[name]), ['catalog:operate'], name);
    assert.equal(Reflect.getMetadata(AUDIT, controller.prototype[name]), false, name);
  }
});

test('supplier routes read with registrations:view and write with registrations:operate', () => {
  const controller = require('../dist/api/purchases/suppliers.js').SupplierController;
  for (const name of ['list', 'create', 'update', 'remove']) {
    const handler = controller.prototype[name];
    const reads = Reflect.getMetadata(METHOD_METADATA, handler) === RequestMethod.GET;
    assert.deepEqual(Reflect.getMetadata('permissions', handler), [reads ? 'registrations:view' : 'registrations:operate'], name);
    if (!reads) assert.equal(typeof Reflect.getMetadata(AUDIT, handler), 'string', name);
  }
});

test('customer routes write with registrations:operate, and the picker reads with any screen that fills a customer', () => {
  const { CustomerController } = require('../dist/api/customers/customers.js');
  for (const name of ['create', 'update', 'remove']) {
    assert.deepEqual(Reflect.getMetadata('permissions', CustomerController.prototype[name]), ['registrations:operate'], name);
    assert.equal(typeof Reflect.getMetadata(AUDIT, CustomerController.prototype[name]), 'string', name);
  }
  assert.deepEqual(Reflect.getMetadata('permissions', CustomerController.prototype.register), ['registrations:view']);
  const controller = new CustomerController({ search: async search => ['found', search], get: async id => ['one', id] });
  const as = (...permissions) => ({ identity: { permissions } });
  const id = '00000000-0000-4000-8000-000000000001';
  for (const permission of ['quotes:view', 'sales:view', 'production:view', 'registrations:view', 'sales:operate', 'admin']) {
    assert.doesNotThrow(() => controller.search(as(permission), { search: 'Ana' }), permission);
    assert.doesNotThrow(() => controller.get(as(permission), id), permission);
  }
  assert.throws(() => controller.search(as('stock:view', 'purchases:operate'), {}), { status: 403 });
  assert.throws(() => controller.get(as('catalog:view'), id), { status: 403 });
});

test('payment method routes read with registrations:view and write with registrations:operate', () => {
  const controller = require('../dist/api/production/payments.js').PaymentMethodController;
  for (const name of ['list', 'create', 'update', 'remove']) {
    const handler = controller.prototype[name];
    const reads = Reflect.getMetadata(METHOD_METADATA, handler) === RequestMethod.GET;
    assert.deepEqual(Reflect.getMetadata('permissions', handler), [reads ? 'registrations:view' : 'registrations:operate'], name);
    assert.equal(typeof Reflect.getMetadata(AUDIT, handler), reads ? 'undefined' : 'string', name);
  }
});

test('registered cost routes read with registrations:view and write with registrations:operate', () => {
  const controller = require('../dist/api/registrations/costs.js').CostItemController;
  for (const name of ['list', 'create', 'update', 'remove']) {
    const handler = controller.prototype[name];
    const reads = Reflect.getMetadata(METHOD_METADATA, handler) === RequestMethod.GET;
    assert.deepEqual(Reflect.getMetadata('permissions', handler), [reads ? 'registrations:view' : 'registrations:operate'], name);
    assert.equal(typeof Reflect.getMetadata(AUDIT, handler), reads ? 'undefined' : 'string', name);
  }
});

test('company routes read with registrations:view, and only the save is audited', () => {
  const controller = require('../dist/api/registrations/company.js').CompanyController;
  for (const name of ['show', 'logo', 'save', 'uploadLogo']) {
    const handler = controller.prototype[name];
    const reads = Reflect.getMetadata(METHOD_METADATA, handler) === RequestMethod.GET;
    assert.deepEqual(Reflect.getMetadata('permissions', handler), [reads ? 'registrations:view' : 'registrations:operate'], name);
  }
  assert.equal(Reflect.getMetadata(AUDIT, controller.prototype.save), 'Alterar dados da empresa');
  assert.equal(Reflect.getMetadata(AUDIT, controller.prototype.uploadLogo), false);
});

test('purchase routes read with purchases:view and write with purchases:operate', () => {
  const controller = require('../dist/api/purchases/purchases.js').PurchaseController;
  for (const name of ['list', 'details', 'create', 'update', 'reverse']) {
    const handler = controller.prototype[name];
    const reads = Reflect.getMetadata(METHOD_METADATA, handler) === RequestMethod.GET;
    assert.deepEqual(Reflect.getMetadata('permissions', handler), [reads ? 'purchases:view' : 'purchases:operate'], name);
    if (!reads) assert.equal(typeof Reflect.getMetadata(AUDIT, handler), 'string', name);
  }
  assert.deepEqual(Reflect.getMetadata('permissions', controller.prototype.options), ['purchases:operate']);
});

test('every route that writes declares whether it is audited', () => {
  const missing = [];
  let audited = 0;
  for (const controller of controllers) {
    for (const name of Object.getOwnPropertyNames(controller.prototype)) {
      const handler = controller.prototype[name];
      const method = Reflect.getMetadata(METHOD_METADATA, handler);
      if (method === undefined || method === RequestMethod.GET) continue;
      const action = Reflect.getMetadata(AUDIT, handler);
      if (action === undefined) missing.push(controller.name + '.' + name + ' (' + Reflect.getMetadata(PATH_METADATA, handler) + ')');
      else if (action) {
        audited++;
        // The audit filter sends several actions as "A,B", so a label cannot hold a comma.
        assert.ok(!action.includes(','), action);
      }
    }
  }
  assert.deepEqual(missing, [], 'Adicione @Audit(rótulo) ou @Audit(false) a estas rotas.');
  assert.ok(audited > 20);
});

test('reads a list filter sent as "A,B"', () => {
  const { z } = require('zod');
  const { listFilter } = require('../dist/api/shared.js');
  const field = z.object({ status: listFilter(z.enum(['PLANNED', 'PRINTING', 'DONE'])) });
  assert.deepEqual(field.parse({ status: 'PLANNED, PRINTING,PLANNED' }), { status: ['PLANNED', 'PRINTING'] });
  assert.deepEqual(field.parse({ status: 'DONE' }), { status: ['DONE'] });
  assert.deepEqual(field.parse({ status: '' }), { status: undefined });
  assert.deepEqual(field.parse({}), {});
  assert.equal(field.safeParse({ status: 'PLANNED,OTHER' }).success, false);
});

test('matching the bank with the installments needs finance:operate to read and to write', () => {
  const { BankMatchController } = require('../dist/api/receivables/bank-match.js');
  const { suggestions, match } = BankMatchController.prototype;
  for (const handler of [suggestions, match]) assert.deepEqual(Reflect.getMetadata('permissions', handler), ['finance:operate']);
  assert.deepEqual([suggestions, match].map(handler => Reflect.getMetadata(AUDIT, handler)), [undefined, 'Conciliar lançamento com parcelas']);
});
