const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { mkdtempSync, readdirSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { test } = require('node:test');
const { setTimeout: delay } = require('node:timers/promises');

const databaseUrl = process.env.TEST_DATABASE_URL;

test('API REST com PostgreSQL', {
  skip: databaseUrl ? false : 'Defina TEST_DATABASE_URL para um banco PostgreSQL de testes já migrado.',
  timeout: 90_000,
}, async t => {
  process.env.DATABASE_URL = databaseUrl;
  process.env.COOKIE_SECURE = 'false';
  // Requests without X-Forwarded-For keep the socket address, so only the limit test below sets it.
  process.env.TRUST_PROXY = '1';
  process.env.CONFIG_ENCRYPTION_KEY ??= require('node:crypto').randomBytes(32).toString('base64');
  const fileRoot = mkdtempSync(join(tmpdir(), 'les-http-files-'));
  process.env.FILE_STORAGE_DIR = fileRoot;
  t.after(() => rmSync(fileRoot, { recursive: true, force: true }));
  const { PrismaClient } = require('@prisma/client');
  const { Workbook } = require('exceljs');
  const { hashPassword } = require('../dist/api/access/security.js');
  const { createApp } = require('../dist/api/main.js');
  const db = new PrismaClient({ datasources: { db: { url: databaseUrl } } });
  t.after(() => db.$disconnect());
  const app = await createApp();
  t.after(() => app.close());
  await app.listen(0, '127.0.0.1');
  const baseUrl = await app.getUrl();

  // Each run uses its own records so the suite can be repeated on an isolated database.
  const run = randomUUID().slice(0, 8).toUpperCase();
  const sku = name => run + '-' + name;
  const adminEmail = run.toLowerCase() + '-admin@example.com';
  const password = 'Senha-testes9';
  await db.user.create({
    data: {
      email: adminEmail,
      name: 'Administrador de teste',
      passwordHash: await hashPassword(password),
      profile: { create: { name: sku('ADMIN'), permissions: ['admin'] } },
    },
  });

  async function request(path, { method = 'GET', cookie, body, headers: extra = {} } = {}) {
    const headers = { ...extra };
    if (cookie) headers.cookie = cookie;
    if (body !== undefined && !(body instanceof FormData)) {
      headers['Content-Type'] = 'application/json';
      body = JSON.stringify(body);
    }
    const response = await fetch(baseUrl + '/api' + path, { method, headers, body });
    const data = response.headers.get('content-type')?.includes('application/json')
      ? await response.json()
      : await response.arrayBuffer();
    return {
      status: response.status,
      cookie: response.headers.get('set-cookie')?.split(';')[0],
      cacheControl: response.headers.get('cache-control'),
      headers: response.headers,
      data,
    };
  }

  function expectStatus(response, expected) {
    const statuses = Array.isArray(expected) ? expected : [expected];
    assert.ok(statuses.includes(response.status), `Esperado ${statuses.join(' ou ')}, recebido ${response.status}: ${JSON.stringify(response.data)}`);
    return response.data;
  }

  const login = await request('/access/login', { method: 'POST', body: { email: adminEmail, password } });
  expectStatus(login, 200);
  assert.match(login.cookie, /^les_session=/);
  const admin = (path, options = {}) => request(path, { ...options, cookie: login.cookie });
  const post = (path, body) => admin(path, { method: 'POST', body });
  // A refused request never reaches the interceptor, so its event is completed just after the response.
  async function waitForAuditEvent(filters, matches, timeoutMs = 2_000) {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const { events } = expectStatus(await admin('/audit?' + new URLSearchParams(filters)), 200);
      const event = events.find(matches);
      if (event) return event;
      if (Date.now() >= deadline) assert.fail(`Evento de auditoria não concluído em ${timeoutMs} ms: ${JSON.stringify(filters)}`);
      await delay(25);
    }
  }
  async function loadTemplate(path) {
    const bytes = expectStatus(await admin(path), 200);
    const workbook = new Workbook();
    await workbook.xlsx.load(Buffer.from(bytes));
    return workbook;
  }
  async function uploadWorkbook(path, workbook, caller = admin) {
    const bytes = await workbook.xlsx.writeBuffer();
    const file = new Blob([bytes], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' });
    const body = new FormData();
    body.append('file', file, 'estoque.xlsx');
    return caller(path, { method: 'POST', body });
  }
  const createFamily = (name, baseSymbol) => post('/catalog/families', { name: sku(name), baseSymbol }).then(response => expectStatus(response, 201));
  const createProduct = (name, unitId) => post('/catalog/products', {
    sku: sku(name), name, unitId,
  }).then(response => expectStatus(response, 201));
  // Entries with a cost are purchases, which live in their own module.
  const movement = (productId, unitId, kind, quantity, unitCost) => kind === 'PURCHASE' ? post('/purchases', {
    purchaseDate: new Intl.DateTimeFormat('sv-SE', { timeZone: 'America/Sao_Paulo' }).format(new Date()),
    items: [{ productId, unitId, quantity, totalCost: new (require('@prisma/client').Prisma.Decimal)(quantity).times(unitCost).toFixed() }],
  }) : post('/stock/movements', {
    productId, unitId, kind, quantity, reason: 'Movimentação de teste',
  });
  const productRow = id => db.product.findUniqueOrThrow({ where: { id } });
  const productMovements = (productId, kind) => db.movement.findMany({
    where: { productId, kind },
  });

  const weight = await createFamily('PESO', sku('G'));
  const gram = weight.units[0];
  const kilogram = expectStatus(await post('/catalog/units', {
    familyId: weight.id, symbol: sku('KG'), factor: '1000',
  }), 201);
  const pieces = await createFamily('CONTAGEM', sku('UN'));
  const unit = pieces.units[0];

  await t.test('ativação obrigatória, senha válida, expiração, uso único e autorização', async () => {
    const anonymous = await request('/stock');
    expectStatus(anonymous, 401);
    assert.equal(anonymous.cacheControl, 'no-store');
    // Calls without a valid session are refused before the audit, so they cannot fill it.
    const eventsBefore = await db.auditEvent.count();
    expectStatus(await request('/stock/movements', { method: 'POST', body: {} }), 401);
    expectStatus(await request('/stock/movements', { method: 'POST', cookie: 'les_session=' + 'x'.repeat(32), body: {} }), 401);
    assert.equal(await db.auditEvent.count(), eventsBefore);
    const profile = expectStatus(await post('/access/profiles', { name: sku('LEITURA'), permissions: ['stock:view'] }), 201);
    const email = run.toLowerCase() + '-estoque@example.com';
    const user = expectStatus(await post('/access/users', { name: 'Pessoa de estoque', email, profileId: profile.id }), 201);
    assert.ok(new Date(user.expiresAt).getTime() - Date.now() > 23 * 60 * 60 * 1_000);
    const pending = await request('/access/login', { method: 'POST', body: { email, password } });
    expectStatus(pending, 401);
    assert.equal(pending.cookie, undefined);

    const activate = (code, newPassword = password, confirmation = newPassword) => request('/access/activate', {
      method: 'POST', body: { email, code, password: newPassword, confirmation },
    });
    await db.user.update({ where: { id: user.id }, data: { activationExpires: new Date(0) } });
    expectStatus(await activate(user.code), 401);
    const replacement = expectStatus(await post(`/access/users/${user.id}/code`), 201);
    expectStatus(await activate(user.code), 401);
    for (const weak of ['abc1234', 'abcdefgh', '12345678']) {
      const invalid = await activate(replacement.code, weak);
      expectStatus(invalid, 400);
      assert.equal(invalid.cookie, undefined);
    }
    expectStatus(await activate(replacement.code, password, 'Outra-senha5'), 400);
    const attempts = await Promise.all([activate(replacement.code), activate(replacement.code)]);
    assert.deepEqual(attempts.map(response => response.status).sort(), [200, 401]);
    const { cookie } = attempts.find(response => response.status === 200);
    assert.match(cookie, /^les_session=/);
    assert.deepEqual(expectStatus(await request('/access/me', { cookie }), 200).permissions, ['stock:view']);
    const authorized = await request('/stock', { cookie });
    expectStatus(authorized, 200);
    assert.equal(authorized.cacheControl, 'no-store');
    expectStatus(await request('/stock/movements', { method: 'POST', cookie, body: {} }), 403);
    expectStatus(await request('/catalog', { cookie }), 403);
    expectStatus(await request('/access/users', { cookie }), 403);
    expectStatus(await activate(replacement.code), 401);
    const otherSession = await request('/access/login', { method: 'POST', body: { email, password } });
    expectStatus(otherSession, 200);
    const updateMe = body => request('/access/me', { cookie, method: 'PATCH', body });
    const self = expectStatus(await updateMe({ name: 'Nome atualizado' }), 200);
    assert.equal(self.name, 'Nome atualizado');
    assert.equal(self.profileName, profile.name);
    assert.deepEqual(self.permissions, ['stock:view']);
    expectStatus(await updateMe({ name: 'Outra pessoa', profileId: randomUUID() }), 400);
    assert.equal(expectStatus(await request('/access/me', { cookie }), 200).name, 'Nome atualizado');

    const newPassword = 'Nova-senha12';
    const changePassword = currentPassword => request('/access/me/password', {
      cookie, method: 'POST', body: { currentPassword, password: newPassword, confirmation: newPassword },
    });
    expectStatus(await changePassword('Senha-incorreta1'), 403);
    expectStatus(await changePassword(password), 200);
    expectStatus(await request('/access/me', { cookie }), 401);
    expectStatus(await request('/access/me', { cookie: otherSession.cookie }), 401);
    expectStatus(await request('/access/login', { method: 'POST', body: { email, password } }), 401);
    expectStatus(await request('/access/login', { method: 'POST', body: { email, password: newPassword } }), 200);
  });

  await t.test('limite de tentativas pelo endereço real e por conta', async () => {
    const from = address => ({ 'x-forwarded-for': '203.0.113.' + address });
    const login = (email, attempt, address) => request('/access/login', { method: 'POST', headers: from(address), body: { email, password: attempt } });
    const email = run.toLowerCase() + '-bloqueio@example.com';
    await db.user.create({
      data: {
        email, name: 'Pessoa bloqueada', passwordHash: await hashPassword(password),
        profile: { create: { name: sku('BLOQUEIO'), permissions: ['stock:view'] } },
      },
    });
    // Ten failures from different addresses lock the account, even for the right password.
    for (let address = 1; address <= 10; address++) expectStatus(await login(email, 'Senha-errada1', address), 401);
    expectStatus(await login(email, password, 11), 429);

    // The address limit follows the forwarded client, not the proxy, and spares other clients.
    const stranger = attempt => run.toLowerCase() + '-ninguem' + attempt + '@example.com';
    for (let attempt = 0; attempt < 20; attempt++) expectStatus(await login(stranger(attempt), password, 100), 401);
    expectStatus(await login(stranger(20), password, 100), 429);
    expectStatus(await login(stranger(21), password, 101), 401);
  });

  await t.test('permissões independentes para catálogo, cadastros, estoque e financeiro', async () => {
    const product = await createProduct('CATALOGO-RESTRITO', unit.id);
    expectStatus(await movement(product.id, unit.id, 'PURCHASE', '9', '3'), 201);
    const kit = expectStatus(await post('/catalog/kits', {
      sku: sku('KIT-RESTRITO'), name: 'Kit sem exposição de saldo',
      components: [{ productId: product.id, quantity: '2', unitId: unit.id }],
    }), 201);
    assert.equal('currentCost' in product, false);
    assert.equal('quantity' in product, false);
    const stockView = expectStatus(await admin('/stock'), 200);
    const stockRows = [stockView.products.find(row => row.id === product.id), stockView.kits.find(row => row.id === kit.id).components[0].product];
    for (const row of stockRows) {
      assert.equal(row.currentCost, '3');
      for (const field of ['wastePercent', 'revision', 'typeId', 'groupId']) assert.equal(field in row, false, field);
    }
    const profile = expectStatus(await post('/access/profiles', {
      name: sku('CATALOGO'), permissions: ['catalog:operate'],
    }), 201);
    const email = run.toLowerCase() + '-catalogo@example.com';
    const user = expectStatus(await post('/access/users', { name: 'Pessoa de catálogo', email, profileId: profile.id }), 201);
    const activation = await request('/access/activate', {
      method: 'POST', body: { email, code: user.code, password, confirmation: password },
    });
    expectStatus(activation, 200);
    const catalog = (path, options = {}) => request(path, { ...options, cookie: activation.cookie });
    const overview = expectStatus(await catalog('/catalog'), 200);
    const item = overview.products.find(row => row.id === product.id);
    const kitItem = overview.kits.find(row => row.id === kit.id);
    for (const row of [item, kitItem.components[0].product]) {
      assert.equal(row.sku, product.sku);
      assert.equal('quantity' in row, false);
      assert.equal('currentCost' in row, false);
    }
    assert.equal('available' in kitItem, false);
    const encodedProduct = '%' + product.id.charCodeAt(0).toString(16) + product.id.slice(1);
    expectStatus(await catalog('/catalog/products/' + encodedProduct, { method: 'PATCH', body: { name: 'Produto editado' } }), 200);
    expectStatus(await catalog('/audit'), 403);
    const audit = expectStatus(await admin('/audit?' + new URLSearchParams({ userId: user.id })), 200);
    assert.ok(audit.events.every(event => event.actorId === user.id));
    const edited = audit.events.find(event => event.action === 'Alterar produto' && event.targetId === product.id && event.status === 200);
    assert.deepEqual(edited.details.before, { Nome: 'CATALOGO-RESTRITO' });
    assert.deepEqual(edited.details.after, { Nome: 'Produto editado' });
    assert.ok(audit.events.some(event => event.action === 'Ativar conta' && event.details.context['E-mail'] === email));
    assert.equal(audit.events.some(event => event.action.startsWith('Consultar')), false);
    assert.equal(JSON.stringify(audit).includes(password), false);
    assert.equal(JSON.stringify(audit).includes(user.code), false);
    expectStatus(await catalog('/catalog/registrations'), 403);
    expectStatus(await catalog('/catalog/references', { method: 'POST', body: { kind: 'COR', name: sku('COR') } }), 403);
    await waitForAuditEvent({ result: 'denied', action: 'Criar classificação' },
      event => event.actorId === user.id && event.status === 403 && !event.details?.after);
    expectStatus(await catalog('/stock'), 403);
    expectStatus(await catalog('/stock/initial/template'), 403);
    expectStatus(await catalog('/stock/initial/preview', { method: 'POST' }), 403);
    expectStatus(await catalog(`/stock/initial/${randomUUID()}/confirm`, { method: 'POST' }), 403);
    expectStatus(await catalog('/finance/balance'), 403);

    expectStatus(await admin('/access/profiles/' + profile.id, {
      method: 'PATCH', body: { name: profile.name, permissions: ['registrations:operate', 'finance:view'] },
    }), 200);
    expectStatus(await catalog('/catalog'), 403);
    expectStatus(await catalog('/catalog/registrations'), 200);
    expectStatus(await catalog('/catalog/references', { method: 'POST', body: { kind: 'COR', name: sku('COR') } }), 201);
    expectStatus(await catalog('/catalog/families', { method: 'POST', body: { name: sku('OUTRA'), baseSymbol: sku('X') } }), 403);
    assert.equal('balance' in expectStatus(await catalog('/finance/balance'), 200), true);
    expectStatus(await catalog('/finance/refresh', { method: 'POST' }), 403);
  });

  let sessions = 0;
  // Each profile activates from its own address, so the suite does not use up the limit of 20 attempts per minute.
  async function session(name, permissions) {
    const profile = expectStatus(await post('/access/profiles', { name: sku(name), permissions }), 201);
    const email = (run + '-' + name).toLowerCase() + '@example.com';
    const user = expectStatus(await post('/access/users', { name, email, profileId: profile.id }), 201);
    const activation = await request('/access/activate', {
      method: 'POST', headers: { 'x-forwarded-for': '198.51.100.' + ++sessions }, body: { email, code: user.code, password, confirmation: password },
    });
    expectStatus(activation, 200);
    const call = (path, options = {}) => request(path, { ...options, cookie: activation.cookie });
    call.cookie = activation.cookie;
    return call;
  }

  await t.test('mínimo, margem e preço exigem as permissões de estoque', async () => {
    const product = await createProduct('COMERCIAL', unit.id);
    expectStatus(await movement(product.id, unit.id, 'PURCHASE', '1', '60'), 201);
    const settings = '/stock/products/' + product.id + '/settings';
    const details = '/catalog/products/' + product.id + '/details';
    const body = { minStock: '2', salePrice: '90', marginPercent: '40' };

    const stranger = await session('COM-SEM', ['finance:view']);
    expectStatus(await stranger('/stock'), 403);
    expectStatus(await stranger(settings, { method: 'PATCH', body }), 403);

    const cataloger = await session('COM-CATALOGO', ['catalog:operate']);
    expectStatus(await cataloger(settings, { method: 'PATCH', body }), 403);
    expectStatus(await cataloger('/catalog/products/' + product.id, { method: 'PATCH', body: { name: 'COMERCIAL', ...body } }), 200);
    expectStatus(await cataloger('/catalog/products/' + product.id, { method: 'PATCH', body: { name: 'COMERCIAL', commercial: { ...body, minStock: '2' } } }), 403);
    const untouched = await productRow(product.id);
    assert.deepEqual([untouched.minStock, untouched.salePrice, untouched.marginPercent], [null, null, null]);
    const hidden = expectStatus(await cataloger(details), 200);
    assert.equal(hidden.stock, null);
    assert.equal(JSON.stringify(hidden).includes('marginPercent'), false);
    assert.equal('marginPercent' in expectStatus(await cataloger('/catalog'), 200).products.find(row => row.id === product.id), false);

    const operator = await session('COM-OPERA', ['stock:operate']);
    expectStatus(await operator(settings, { method: 'PATCH', body: { ...body, marginPercent: '100' } }), 400);
    expectStatus(await operator(settings, { method: 'PATCH', body }), 200);
    const reader = await session('COM-LEITURA', ['stock:view', 'catalog:view']);
    expectStatus(await reader(settings, { method: 'PATCH', body }), 403);
    const low = expectStatus(await reader('/stock'), 200).products.find(row => row.id === product.id);
    assert.deepEqual([low.marginPercent, low.suggestedPrice, low.belowTargetMargin, low.salePrice], ['40', '100', true, '90']);
    assert.equal(expectStatus(await reader(details), 200).stock.suggestedPrice, '100');

    // The suggestion never changes the price by itself, and a client without the margin keeps it.
    expectStatus(await operator(settings, { method: 'PATCH', body: { minStock: '2', salePrice: '100' } }), 200);
    const confirmed = expectStatus(await reader('/stock'), 200).products.find(row => row.id === product.id);
    assert.deepEqual([confirmed.marginPercent, confirmed.belowTargetMargin], ['40', false]);
    const { events } = expectStatus(await admin('/audit?' + new URLSearchParams({ action: 'Alterar parâmetros de estoque' })), 200);
    assert.ok(events.some(row => row.targetId === product.id && row.details?.after?.['Margem desejada (%)'] === '40'));
  });

  await t.test('dados técnicos do produto respeitam leitura e operação do catálogo', async () => {
    const product = expectStatus(await post('/catalog/products', {
      sku: sku('TECNICO'), name: 'Técnico', unitId: unit.id, lengthMm: '120.5', diameterMm: '1,75',
      purchaseUrl: 'https://loja.example/item', measures: [{ name: 'Passo', value: '0.4', unit: 'mm' }],
    }), 201);
    assert.equal(product.lengthMm, '120.5');
    assert.equal(product.diameterMm, '1.75');
    const path = '/catalog/products/' + product.id;
    const change = { name: 'Técnico', widthMm: '30', measures: [{ name: 'Bico', value: '0.6', unit: 'mm' }] };

    const stranger = await session('TEC-SEM', ['finance:view']);
    expectStatus(await stranger('/catalog'), 403);
    expectStatus(await stranger(path + '/details'), 403);
    expectStatus(await stranger(path, { method: 'PATCH', body: change }), 403);

    const reader = await session('TEC-LEITURA', ['catalog:view']);
    const listed = expectStatus(await reader('/catalog'), 200).products.find(row => row.id === product.id);
    assert.equal(listed.purchaseUrl, 'https://loja.example/item');
    assert.deepEqual(listed.measures, [{ name: 'Passo', value: '0.4', unit: 'mm' }]);
    assert.equal('currentCost' in listed, false);
    const details = expectStatus(await reader(path + '/details'), 200);
    assert.equal(details.technical.lengthMm, '120.5');
    assert.equal(details.stock, null);
    expectStatus(await reader(path, { method: 'PATCH', body: change }), 403);
    assert.equal((await productRow(product.id)).widthMm, null);

    const operator = await session('TEC-OPERA', ['catalog:operate']);
    expectStatus(await operator(path, { method: 'PATCH', body: { name: 'Técnico', purchaseUrl: 'javascript:alert(1)' } }), 400);
    assert.equal((await productRow(product.id)).purchaseUrl, 'https://loja.example/item');
    const saved = expectStatus(await operator(path, { method: 'PATCH', body: change }), 200);
    assert.equal(saved.widthMm, '30');
    assert.equal(saved.lengthMm, '120.5');
    assert.deepEqual(saved.measures, [{ name: 'Bico', value: '0.6', unit: 'mm' }]);
    const kept = expectStatus(await operator(path, { method: 'PATCH', body: { name: 'Técnico' } }), 200);
    assert.equal(kept.measures.length, 1);
    const { events } = expectStatus(await admin('/audit?' + new URLSearchParams({ action: 'Alterar produto' })), 200);
    const event = events.find(row => row.targetId === product.id && row.details?.after?.['Largura (mm)'] === '30');
    assert.deepEqual(event.details.after.Medidas, ['Bico: 0.6 mm']);

    expectStatus(await operator(path, { method: 'DELETE' }), 200);
    assert.equal(await db.productMeasure.count({ where: { productId: product.id } }), 0);
  });

  await t.test('conciliação persiste na reimportação e isola provedores', async () => {
    const { FinanceService } = require('../dist/api/finance/finance.js');
    const finance = app.get(FinanceService);
    const date = '2099-01-01';
    const range = { from: date, to: date };
    const entry = { id: randomUUID(), date, amount: '19.90', direction: 'C', type: 'PIX', title: 'Teste', description: '' };
    const duplicate = { ...entry, id: 'duplicate-' + run };
    let entries = [entry, duplicate, duplicate, { ...entry, id: null }];
    const source = id => ({ id, name: id, open: () => ({ balance: async () => '50.00', statement: async () => entries }) });
    await finance.refresh(range, source('inter'));
    const read = await admin('/finance?' + new URLSearchParams({ ...range, provider: 'inter' }));
    const { transactions } = expectStatus(read, 200);
    const [{ key }] = transactions;
    assert.ok(key);
    assert.ok(transactions.slice(1).every(row => row.key === null));

    const update = { provider: 'inter', date, key, matched: true, reference: 'Documento QA' };
    expectStatus(await post('/finance/reconciliation', update), 201);
    entries = [...entries].reverse();
    const refreshed = await finance.refresh(range, source('inter'));
    assert.equal(refreshed.transactions.at(-1).reconciliation.reference, 'Documento QA');
    const other = await finance.refresh(range, source('qa-' + run));
    assert.equal(other.transactions.at(-1).reconciliation, null);
    expectStatus(await post('/finance/reconciliation', { ...update, matched: false }), 201);
    const unlinked = await finance.view(range, 'inter');
    assert.equal(unlinked.transactions.at(-1).reconciliation, null);
  });

  await t.test('conversão exata e preservação do custo registrado em cada saída', async () => {
    const product = await createProduct('PESO', gram.id);
    expectStatus(await movement(product.id, kilogram.id, 'PURCHASE', '2', '14.25'), 201);
    expectStatus(await movement(product.id, gram.id, 'OUT', '250'), 201);
    assert.equal((await productRow(product.id)).quantity.toString(), '1750');
    expectStatus(await movement(product.id, kilogram.id, 'PURCHASE', '1', '19.5'), 201);
    expectStatus(await movement(product.id, gram.id, 'OUT', '500'), 201);

    const out = await productMovements(product.id, 'OUT');
    assert.deepEqual(new Map(out.map(row => [row.quantity.abs().toString(), row.unitCost.toString()])), new Map([
      ['250', '0.01425'], ['500', '0.016159090909'],
    ]));
    const stock = await productRow(product.id);
    assert.equal(stock.quantity.toString(), '2250');
    // (1750 g × 0.01425 + 1000 g × 0.0195) / 2750 g
    assert.equal(stock.currentCost.toString(), '0.016159090909');
    assert.equal(stock.lastPurchaseCost.toString(), '0.0195');
    const outs = expectStatus(await admin('/stock/movements?' + new URLSearchParams({ productId: product.id, kind: 'OUT' })), 200);
    assert.deepEqual(outs.movements.map(row => row.quantity), ['-500', '-250']);
    assert.equal(outs.nextCursor, null);
    const tomorrow = new Date(Date.now() + 2 * 86400000).toISOString().slice(0, 10);
    const future = expectStatus(await admin('/stock/movements?' + new URLSearchParams({ productId: product.id, from: tomorrow })), 200);
    assert.equal(future.movements.length, 0);
    expectStatus(await admin('/stock/movements?kind=INVALIDO'), 400);
    const sortedOuts = async sort => expectStatus(await admin('/stock/movements?' + new URLSearchParams({ productId: product.id, kind: 'OUT', sort })), 200).movements.map(row => row.quantity);
    assert.deepEqual(await sortedOuts('quantity:asc'), ['-500', '-250']);
    assert.deepEqual(await sortedOuts('quantity:desc'), ['-250', '-500']);
    expectStatus(await admin('/stock/movements?sort=unitCost:asc'), 400);
    expectStatus(await admin('/audit?sort=actorName:asc'), 400);
    expectStatus(await admin('/audit?sort=action:asc'), 200);
    const orderPage = expectStatus(await admin('/production/orders?page=1&sort=printer:asc'), 200);
    assert.equal(orderPage.page, 1);
    assert.equal(typeof orderPage.total, 'number');
    expectStatus(await admin('/production/orders?sort=notes:asc'), 400);
    expectStatus(await admin('/production/orders?page=0'), 400);

    const precise = await createProduct('PRECISAO', gram.id);
    expectStatus(await movement(precise.id, gram.id, 'PURCHASE', '123456789012345678.123456789012', '1'), 201);
    expectStatus(await movement(precise.id, gram.id, 'ADJUSTMENT', '0.000000000001'), 201);
    assert.equal((await productRow(precise.id)).quantity.toFixed(), '123456789012345678.123456789013');
  });

  await t.test('a baixa do kit é atômica e registra todos os componentes quando há saldo', async () => {
    const first = await createProduct('KIT-PRIMEIRO', unit.id);
    const second = await createProduct('KIT-SEGUNDO', gram.id);
    expectStatus(await movement(first.id, unit.id, 'PURCHASE', '5', '8'), 201);
    expectStatus(await movement(second.id, gram.id, 'PURCHASE', '10', '2'), 201);
    const kit = expectStatus(await post('/catalog/kits', {
      sku: sku('KIT'), name: 'Kit de teste',
      components: [
        { productId: first.id, quantity: '2', unitId: unit.id },
        { productId: second.id, quantity: '100', unitId: gram.id },
      ],
    }), 201);
    const out = () => post(`/stock/kits/${kit.id}/out`, { quantity: '1', reason: 'Saída de kit de teste' });
    expectStatus(await out(), [400, 409]);
    assert.equal((await productRow(first.id)).quantity.toString(), '5');
    assert.equal((await productRow(second.id)).quantity.toString(), '10');
    assert.equal(await db.movement.count({ where: { kitId: kit.id } }), 0);

    expectStatus(await movement(second.id, gram.id, 'PURCHASE', '120', '3'), 201);
    expectStatus(await out(), 201);
    assert.equal((await productRow(first.id)).quantity.toString(), '3');
    assert.equal((await productRow(second.id)).quantity.toString(), '30');
    assert.equal(await db.movement.count({ where: { kitId: kit.id, kind: 'KIT_OUT' } }), 2);

    const view = expectStatus(await admin('/stock'), 200).kits.find(row => row.id === kit.id);
    const [firstRow, secondRow] = [await productRow(first.id), await productRow(second.id)];
    assert.ok(firstRow.currentCost.times(2).plus(secondRow.currentCost.times(100)).toDecimalPlaces(10)
      .eq(new (require('@prisma/client').Prisma.Decimal)(view.totalCost).toDecimalPlaces(10)));
    assert.equal(view.partialCost, false);
    assert.equal(view.available, '0');
    assert.equal(view.components.find(row => row.productId === first.id).yields, '1');
  });

  await t.test('saídas concorrentes nunca deixam saldo negativo', async () => {
    const product = await createProduct('CONCORRENCIA', unit.id);
    expectStatus(await movement(product.id, unit.id, 'PURCHASE', '5', '1'), 201);
    const requests = await Promise.all([
      movement(product.id, unit.id, 'OUT', '4'), movement(product.id, unit.id, 'OUT', '4'),
    ]);
    assert.equal(requests.filter(response => response.status === 201).length, 1);
    expectStatus(requests.find(response => response.status !== 201), [400, 409]);
    assert.equal((await productRow(product.id)).quantity.toString(), '1');
    assert.equal((await productMovements(product.id, 'OUT')).length, 1);
  });

  await t.test('clientes: cadastro, busca para quem preenche documentos, cópia na venda e despesas cobradas', async () => {
    const registrar = await session('CLIENTE-CADASTRO', ['registrations:operate']);
    const seller = await session('CLIENTE-VENDA', ['sales:operate']);
    const quoter = await session('CLIENTE-ORCAMENTO', ['quotes:view']);
    const stranger = await session('CLIENTE-SEM', ['stock:operate']);
    const name = sku('Cliente Cadastrado');
    const body = { name, document: '529.982.247-25', contact: '11 99999-0000', email: 'Cliente@Exemplo.com', address: 'Rua A, 1', district: 'Centro', zipCode: '01310100', city: 'São Paulo', state: 'sp' };

    expectStatus(await seller('/customers', { method: 'POST', body }), 403);
    expectStatus(await registrar('/customers', { method: 'POST', body: { ...body, document: '111.111.111-11' } }), 400);
    const customer = expectStatus(await registrar('/customers', { method: 'POST', body }), 201);
    assert.deepEqual([customer.document, customer.zipCode, customer.state, customer.email], ['52998224725', '01310-100', 'SP', 'cliente@exemplo.com']);
    expectStatus(await registrar('/customers', { method: 'POST', body: { ...body, name: sku('Outro'), document: '52998224725' } }), 409);
    const created = await waitForAuditEvent({ action: 'Cadastrar cliente' }, event => event.targetId === customer.id);
    assert.equal(created.details.after['CPF/CNPJ'], '529.982.247-25');

    // Whoever fills a customer in a quote, an order or a sale searches the active ones; nobody else does.
    expectStatus(await stranger('/customers'), 403);
    expectStatus(await stranger('/customers/' + customer.id), 403);
    expectStatus(await seller('/customers/register'), 403);
    assert.deepEqual(expectStatus(await quoter('/customers?search=' + encodeURIComponent('529.982')), 200).map(row => row.id), [customer.id]);
    assert.equal(expectStatus(await seller('/customers/' + customer.id), 200).city, 'São Paulo');

    // A sale with the customer's id copies the register; what is typed wins. Charges add after the discount and never enter the cost.
    const product = await createProduct('VENDA-CLIENTE', unit.id);
    expectStatus(await movement(product.id, unit.id, 'PURCHASE', '5', '4'), 201);
    const line = { productId: product.id, quantity: '2', salePrice: '50' };
    expectStatus(await seller('/sales', { method: 'POST', body: { items: [line] } }), 400);
    expectStatus(await seller('/sales', { method: 'POST', body: { customerId: randomUUID(), items: [line] } }), 404);
    const sale = expectStatus(await seller('/sales', { method: 'POST', body: {
      customerId: customer.id, customerAddress: 'Rua B, 2', discountPercent: '10', paymentTerms: 'Metade no pedido', items: [line],
      charges: [{ title: 'Frete', value: '15' }], installments: [{ dueDate: '2099-01-10', amount: '105' }],
    } }), 201);
    assert.deepEqual([sale.customerId, sale.customerName, sale.customerDocument, sale.customerAddress, sale.customerCity, sale.paymentTerms],
      [customer.id, name, '52998224725', 'Rua B, 2', 'São Paulo', 'Metade no pedido']);
    assert.deepEqual([sale.gross, sale.discount, sale.chargesTotal, sale.total, sale.charges.map(row => [row.title, row.value])], ['100', '10', '15', '105', [['Frete', '15']]]);
    // The installments must add up to the total with the charges.
    expectStatus(await seller('/sales/' + sale.id, { method: 'PATCH', body: { customerId: customer.id, items: [line], installments: [{ dueDate: '2099-01-10', amount: '90' }], updatedAt: sale.updatedAt } }), 400);
    // A walk-in customer drops the link and keeps only what was typed.
    const walkIn = expectStatus(await seller('/sales/' + sale.id, { method: 'PATCH', body: {
      customerId: null, customerName: 'Balcão', customerDocument: '', items: [line], charges: [], installments: [], updatedAt: sale.updatedAt,
    } }), 200);
    assert.deepEqual([walkIn.customerId, walkIn.customerName, walkIn.customerDocument, walkIn.chargesTotal, walkIn.total], [null, 'Balcão', null, '0', '90']);

    // A customer in a sale is inactivated instead of deleted, and an inactive one cannot start a new sale.
    expectStatus(await seller('/sales/' + sale.id, { method: 'PATCH', body: { customerId: customer.id, items: [line], updatedAt: walkIn.updatedAt } }), 200);
    expectStatus(await registrar('/customers/' + customer.id, { method: 'DELETE' }), 409);
    expectStatus(await registrar('/customers/' + customer.id, { method: 'PATCH', body: { ...body, active: false } }), 200);
    assert.deepEqual(expectStatus(await seller('/customers?search=' + encodeURIComponent(name)), 200), []);
    expectStatus(await seller('/sales', { method: 'POST', body: { customerId: customer.id, items: [{ ...line, quantity: '1' }] } }), 409);
    const unused = expectStatus(await registrar('/customers', { method: 'POST', body: { name: sku('Sem uso') } }), 201);
    expectStatus(await registrar('/customers/' + unused.id, { method: 'DELETE' }), 200);
    expectStatus(await admin('/sales/' + sale.id, { method: 'DELETE' }), 200);
    // Without the sale nothing holds it back, and the document is free for the next run on this database.
    expectStatus(await registrar('/customers/' + customer.id, { method: 'DELETE' }), 200);
  });

  await t.test('clientes: o orçamento de um cliente inativado ainda é aprovado, e só uma escolha nova recebe 409', async () => {
    const customer = expectStatus(await post('/customers', { name: sku('Cliente que sai'), contact: '11 98888-0000', city: 'Campinas' }), 201);
    // A quote prices printed pieces: a manufactured product with a recipe, here with ready pieces in stock.
    const typedProduct = async (name, typeId) => {
      const created = await createProduct(name, unit.id);
      expectStatus(await admin('/catalog/products/' + created.id, { method: 'PATCH', body: { name, typeId } }), 200);
      return created;
    };
    const filament = await typedProduct('APROVA-INATIVO-FIO', '00000000-0000-4000-8000-000000000002');
    const product = await typedProduct('APROVA-INATIVO', '00000000-0000-4000-8000-000000000003');
    expectStatus(await admin('/catalog/products/' + product.id + '/recipe', { method: 'PUT', body: { wastePercent: '0', inputs: [{ inputId: filament.id, unitId: unit.id, quantity: '10' }] } }), 200);
    expectStatus(await post('/stock/movements', { productId: product.id, unitId: unit.id, kind: 'ADJUSTMENT', quantity: '5', reason: 'Peças prontas', acknowledgeNoInputs: true }), 201);
    const printer = expectStatus(await post('/production/printers', { name: sku('INATIVO-IMPRESSORA'), powerWatts: '100', hourlyCost: '0' }), 201);
    const quote = expectStatus(await post('/quotes', {
      customerId: customer.id, customerName: customer.name, title: 'Peças prontas', slots: [{ printerId: printer.id, minutes: 60 }],
      items: [{ productId: product.id, quantity: '2', fromStock: '1', salePrice: '20' }],
    }), 201);
    expectStatus(await admin('/customers/' + customer.id, { method: 'PATCH', body: { name: customer.name, contact: customer.contact, city: customer.city, active: false } }), 200);

    // The customer was already in the quote, so the sale is born with it.
    expectStatus(await post('/quotes/' + quote.id + '/approve', { mode: 'SALE' }), [200, 201]);
    const { sale } = await db.quote.findUniqueOrThrow({ where: { id: quote.id }, include: { sale: true } });
    assert.deepEqual([sale.customerId, sale.customerName, sale.customerCity], [customer.id, customer.name, 'Campinas']);
    // Editing that sale keeps the customer, but a new sale cannot choose it.
    expectStatus(await admin('/sales/' + sale.id, { method: 'PATCH', body: { customerId: customer.id, items: [{ productId: product.id, quantity: '1', salePrice: '22' }] } }), 200);
    expectStatus(await post('/sales', { customerId: customer.id, items: [{ productId: product.id, quantity: '1', salePrice: '20' }] }), 409);
  });

  await t.test('vendas: acessos, rascunho que reserva, edição, conclusão com baixa e exclusão do rascunho', async () => {
    const reader = await session('VENDA-LEITURA', ['sales:view']);
    const seller = await session('VENDA-OPERA', ['sales:operate']);
    const stranger = await session('VENDA-SEM', ['stock:view']);
    const first = await createProduct('VENDIDO-A', unit.id);
    const second = await createProduct('VENDIDO-B', unit.id);
    expectStatus(await movement(first.id, unit.id, 'PURCHASE', '10', '4'), 201);
    expectStatus(await movement(second.id, unit.id, 'PURCHASE', '3', '2'), 201);
    const method = expectStatus(await post('/payment-methods', { name: sku('VENDA-CARTAO'), feePercent: '5' }), 201);
    const line = (product, quantity, salePrice) => ({ productId: product.id, quantity, salePrice });
    const body = (items, extra = {}) => ({ customerName: 'Cliente da venda', discountPercent: '10', paymentMethodId: method.id, items, ...extra });

    expectStatus(await stranger('/sales'), 403);
    expectStatus(await reader('/sales'), 200);
    expectStatus(await reader('/sales', { method: 'POST', body: body([line(first, '1', '10')]) }), 403);
    expectStatus(await seller('/sales', { method: 'POST', body: body([line(first, '11', '10')]) }), 409);
    expectStatus(await seller('/sales', { method: 'POST', body: body([line(first, '1', '10'), line(first, '2', '10')]) }), 400);
    expectStatus(await seller('/sales', { method: 'POST', body: body([]) }), 400);
    expectStatus(await seller('/sales', { method: 'POST', body: body([line(first, '0.0000000000001', '10')]) }), 400);

    // A draft holds its pieces: they leave the free balance, and the stock shows which sale holds them.
    const draft = expectStatus(await seller('/sales', { method: 'POST', body: body([line(first, '6', '10'), line(second, '1', '5')]) }), 201);
    assert.deepEqual([draft.status, draft.gross, draft.discount, draft.total], ['DRAFT', '65', '6.5', '58.5']);
    assert.equal('cost' in draft, false);
    assert.equal(draft.items.some(item => 'unitCost' in item), false);
    // The sale serves the picture of its own products only, and this one has none.
    assert.equal(draft.items[0].imageFileId, null);
    expectStatus(await seller('/sales/products/' + first.id + '/image'), 404);
    const held = () => admin('/stock').then(response => expectStatus(response, 200).products.find(row => row.id === first.id));
    const holding = await held();
    assert.deepEqual([holding.reserved, holding.available, holding.draftSales[0].number], ['6', '4', draft.number]);
    expectStatus(await movement(first.id, unit.id, 'OUT', '5'), 409);
    expectStatus(await post('/sales', body([line(first, '5', '10')])), 409);
    assert.equal(expectStatus(await seller('/sales'), 200).products.find(row => row.id === first.id).free, '4');

    // On an edit, what the draft already holds counts as free for it.
    const edit = items => body(items, { updatedAt: draft.updatedAt });
    const edited = expectStatus(await seller('/sales/' + draft.id, { method: 'PATCH', body: edit([line(first, '7', '10'), line(second, '1', '5')]) }), 200);
    assert.equal(edited.items.find(item => item.productId === first.id).quantity, '7');
    // A form opened before that edit is stale and never overwrites it.
    expectStatus(await seller('/sales/' + draft.id, { method: 'PATCH', body: edit([line(first, '1', '10')]) }), 409);
    await waitForAuditEvent({ action: 'Editar venda' }, row => row.details?.context?.Venda === '#' + draft.number);

    const done = expectStatus(await seller(`/sales/${draft.id}/conclude`, { method: 'POST' }), 200);
    assert.deepEqual([done.status, done.total, done.fee, 'cost' in done], ['DONE', '67.5', '3.375', false]);
    const [firstRow, secondRow] = [await productRow(first.id), await productRow(second.id)];
    assert.deepEqual([firstRow.quantity.toString(), firstRow.currentCost.toString(), secondRow.quantity.toString()], ['3', '4', '2']);
    const outputs = await db.movement.findMany({ where: { saleId: draft.id }, orderBy: { productId: 'asc' } });
    assert.deepEqual(outputs.map(row => row.kind), ['SALE_OUT', 'SALE_OUT']);
    assert.equal((await held()).reserved, '0');
    const costed = expectStatus(await admin('/sales?search=' + draft.number), 200).sales.find(row => row.id === draft.id);
    assert.deepEqual([costed.cost, costed.items.find(item => item.productId === first.id).unitCost], ['30', '4']);
    // The fee is frozen with the sale, so a later change to the payment method leaves it alone.
    expectStatus(await admin('/payment-methods/' + method.id, { method: 'PATCH', body: { name: method.name, feePercent: '50', active: true } }), 200);
    const frozen = expectStatus(await admin('/sales?search=' + draft.number), 200).sales.find(row => row.id === draft.id);
    assert.deepEqual([frozen.feePercent, frozen.fee, frozen.net], ['5', '3.375', '64.125']);
    expectStatus(await seller('/sales/' + draft.id, { method: 'PATCH', body: body([line(first, '1', '10')]) }), 409);
    expectStatus(await seller(`/sales/${draft.id}/conclude`, { method: 'POST' }), 409);
    expectStatus(await seller('/sales/' + draft.id, { method: 'DELETE' }), 409);

    // The totals count concluded sales only, and the result needs stock:view.
    expectStatus(await stranger('/sales/totals'), 403);
    expectStatus(await reader('/sales/totals?from=2026-02-01&to=2026-01-01'), 400);
    const totals = async (caller = admin, query = '') => expectStatus(await caller('/sales/totals' + query), 200);
    const sold = await totals();
    assert.equal('result' in await totals(reader), false);
    assert.equal((await totals(admin, '?to=2000-01-01')).count, 0);
    expectStatus(await stranger('/sales/letterhead'), 403);
    assert.equal('notes' in expectStatus(await reader('/sales/letterhead'), 200), false);

    // Canceling needs its own permission and a reason, and brings the pieces back at the frozen cost without moving the average.
    expectStatus(await seller(`/sales/${draft.id}/cancel`, { method: 'POST', body: { reason: 'Cliente desistiu' } }), 403);
    expectStatus(await post(`/sales/${draft.id}/cancel`, { reason: '' }), 400);
    expectStatus(await movement(first.id, unit.id, 'PURCHASE', '3', '10'), 201);
    const averageBefore = (await productRow(first.id)).currentCost.toString();
    const canceled = expectStatus(await post(`/sales/${draft.id}/cancel`, { reason: 'Cliente desistiu' }), 200);
    assert.deepEqual([canceled.status, canceled.cancelReason, canceled.actions], ['CANCELED', 'Cliente desistiu', []]);
    const afterCancel = await totals();
    assert.deepEqual([sold.count - afterCancel.count, Number((sold.total - afterCancel.total).toFixed(2)), Number((sold.result.cost - afterCancel.result.cost).toFixed(2))], [1, 67.5, 30]);
    const restored = await productRow(first.id);
    assert.deepEqual([restored.quantity.toString(), restored.currentCost.toString()], ['13', averageBefore]);
    const returns = await db.movement.findMany({ where: { saleId: draft.id, kind: 'SALE_RETURN' }, orderBy: { productId: 'asc' } });
    assert.equal(returns.length, 2);
    assert.equal(returns.find(row => row.productId === first.id).unitCost.toString(), '4');
    assert.equal(await db.movement.count({ where: { saleId: draft.id, kind: 'SALE_OUT' } }), 2);
    expectStatus(await post(`/sales/${draft.id}/cancel`, { reason: 'De novo' }), 409);
    await waitForAuditEvent({ action: 'Cancelar venda' }, row => row.details?.context?.Motivo === 'Cliente desistiu');

    // A deleted draft never touched the stock and releases what it held.
    const dropped = expectStatus(await seller('/sales', { method: 'POST', body: body([line(second, '2', '5')]) }), 201);
    assert.equal((await productRow(second.id)).quantity.toString(), '3');
    expectStatus(await seller('/sales/' + dropped.id, { method: 'DELETE' }), 200);
    expectStatus(await seller('/sales/' + dropped.id, { method: 'DELETE' }), 404);
    expectStatus(await movement(second.id, unit.id, 'OUT', '2'), 201);
  });

  await t.test('contas a receber: parcelas somam o total, baixa parcial abre subparcela, estorno de trás para frente', async () => {
    const seller = await session('RECEBER-VENDA', ['sales:operate']);
    const cashier = await session('RECEBER-CAIXA', ['finance:operate', 'sales:view']);
    const product = await createProduct('PARCELADO', unit.id);
    expectStatus(await movement(product.id, unit.id, 'PURCHASE', '10', '2'), 201);
    const body = installments => ({ customerName: 'Cliente parcelado', items: [{ productId: product.id, quantity: '2', salePrice: '50' }], installments });
    const plan = [{ dueDate: '2099-01-10', amount: '40' }, { dueDate: '2099-02-10', amount: '60' }];
    expectStatus(await seller('/sales', { method: 'POST', body: body([{ dueDate: '2099-01-10', amount: '30' }, plan[1]]) }), 400);
    expectStatus(await seller('/sales', { method: 'POST', body: body([{ dueDate: '2099-01-10', amount: '40.001' }, plan[1]]) }), 400);
    const sale = expectStatus(await seller('/sales', { method: 'POST', body: body(plan) }), 201);
    assert.deepEqual(sale.installments.map(row => [row.label, row.amount, row.state]), [['1', '40', null], ['2', '60', null]]);
    // A new price that no longer matches the plan is refused until the installments follow it.
    expectStatus(await seller('/sales/' + sale.id, { method: 'PATCH', body: { customerName: 'Cliente parcelado', items: [{ productId: product.id, quantity: '2', salePrice: '55' }] } }), 400);
    // Left out on an edit that keeps the total, the plan stays.
    const kept = expectStatus(await seller('/sales/' + sale.id, { method: 'PATCH', body: body(undefined) }), 200);
    assert.deepEqual(kept.installments.map(row => row.amount), ['40', '60']);

    expectStatus(await seller(`/sales/${sale.id}/conclude`, { method: 'POST', body: { receive: [1] } }), 403);
    expectStatus(await post(`/sales/${sale.id}/conclude`, { receive: [3] }), 400);
    const done = expectStatus(await post(`/sales/${sale.id}/conclude`, { receive: [1] }), 200);
    assert.deepEqual(done.installments.map(row => [row.label, row.receivedAmount, row.state]), [['1', '40', 'RECEIVED'], ['2', null, 'OPEN']]);

    expectStatus(await seller('/receivables'), 403);
    const listed = expectStatus(await cashier('/receivables?search=' + sale.number), 200);
    assert.deepEqual(listed.titles.map(row => row.label), ['1', '2']);
    const second = listed.titles.find(row => row.label === '2');
    const receive = (id, amount, receivedAt = '2026-12-01') => cashier(`/receivables/${id}/receive`, { method: 'POST', body: { receivedAt, amount } });
    expectStatus(await receive(second.id, '25', '2999-01-01'), 400);
    expectStatus(await receive(second.id, '70'), 409);
    expectStatus(await receive(second.id, '25'), 200);
    const split = expectStatus(await cashier('/receivables?search=' + sale.number), 200).titles.find(row => row.label === '2.1');
    assert.deepEqual([split.amount, split.dueDate, split.state], ['35', '2099-02-10', 'OPEN']);
    expectStatus(await receive(second.id, '25'), 409);
    expectStatus(await receive(split.id, '10'), 200);
    const third = expectStatus(await cashier('/receivables?state=OPEN&search=' + sale.number), 200).titles;
    assert.deepEqual(third.map(row => [row.label, row.amount]), [['2.2', '25']]);
    expectStatus(await cashier('/receivables/' + split.id, { method: 'PATCH', body: { dueDate: '2099-03-10' } }), 409);
    expectStatus(await cashier(`/receivables/${second.id}/reverse`, { method: 'POST' }), 409);
    expectStatus(await cashier(`/receivables/${split.id}/reverse`, { method: 'POST' }), 200);
    const reopened = expectStatus(await cashier(`/receivables/${second.id}/reverse`, { method: 'POST' }), 200);
    assert.deepEqual([reopened.amount, reopened.receivedAt, reopened.state], ['60', null, 'OPEN']);
    assert.equal(await db.saleInstallment.count({ where: { saleId: sale.id } }), 2);
    await waitForAuditEvent({ action: 'Estornar recebimento' }, row => row.details?.context?.Parcela === '2');
    const moved = expectStatus(await cashier('/receivables/' + second.id, { method: 'PATCH', body: { dueDate: '2099-03-10' } }), 200);
    assert.equal(moved.dueDate, '2099-03-10');

    // A sale with receipts is only canceled after they are undone.
    const first = listed.titles.find(row => row.label === '1');
    expectStatus(await post(`/sales/${sale.id}/cancel`, { reason: 'Cliente devolveu' }), 409);
    expectStatus(await cashier(`/receivables/${first.id}/reverse`, { method: 'POST' }), 200);
    const canceled = expectStatus(await post(`/sales/${sale.id}/cancel`, { reason: 'Cliente devolveu' }), 200);
    assert.deepEqual(canceled.installments.map(row => row.state), [null, null]);
    expectStatus(await cashier('/receivables/' + second.id, { method: 'PATCH', body: { dueDate: '2099-04-10' } }), 409);
    expectStatus(await receive(second.id, '60'), 409);
    assert.equal(expectStatus(await cashier('/receivables?search=' + sale.number), 200).titles.length, 0);

    // Without a plan, the conclusion opens one installment due today with the whole total.
    const single = expectStatus(await seller('/sales', { method: 'POST', body: { customerName: 'À vista', items: [{ productId: product.id, quantity: '1', salePrice: '33.333' }] } }), 201);
    const paid = expectStatus(await seller(`/sales/${single.id}/conclude`, { method: 'POST', body: {} }), 200);
    assert.deepEqual(paid.installments.map(row => [row.label, row.amount, row.receivedAt]), [['1', '33.33', null]]);

    // Every installment may be received at once, and the sale's method still counts after it is inactivated.
    const method = expectStatus(await post('/payment-methods', { name: sku('RECEBER-PIX'), feePercent: '0' }), 201);
    const whole = expectStatus(await seller('/sales', { method: 'POST', body: { ...body(plan), paymentMethodId: method.id } }), 201);
    expectStatus(await admin('/payment-methods/' + method.id, { method: 'PATCH', body: { name: method.name, feePercent: '0', active: false } }), 200);
    const settled = expectStatus(await post(`/sales/${whole.id}/conclude`, { receive: [2, 1, 1] }), 200);
    assert.deepEqual([settled.received, ...settled.installments.map(row => row.state)], ['100', 'RECEIVED', 'RECEIVED']);
    const redo = settled.installments[0].id;
    expectStatus(await cashier(`/receivables/${redo}/reverse`, { method: 'POST' }), 200);
    assert.equal(expectStatus(await receive(redo, '40'), 200).paymentName, method.name);

    // The cancellation may undo every receipt at once, parts included, for who also operates the finance.
    expectStatus(await cashier(`/receivables/${redo}/reverse`, { method: 'POST' }), 200);
    expectStatus(await receive(redo, '15'), 200);
    const canceler = await session('RECEBER-CANCELA', ['sales:view', 'sales:cancel']);
    expectStatus(await canceler(`/sales/${whole.id}/cancel`, { method: 'POST', body: { reason: 'Desistiu', reverseReceipts: true } }), 403);
    expectStatus(await canceler(`/sales/${whole.id}/cancel`, { method: 'POST', body: { reason: 'Desistiu' } }), 409);
    const undone = expectStatus(await post(`/sales/${whole.id}/cancel`, { reason: 'Desistiu de tudo', reverseReceipts: true }), 200);
    assert.deepEqual([undone.status, undone.received, ...undone.installments.map(row => [row.label, row.amount, row.receivedAt])], ['CANCELED', '0', ['1', '40', null], ['2', '60', null]]);
    await waitForAuditEvent({ action: 'Cancelar venda' }, row => row.details?.context?.['Recebimentos estornados']?.length === 2);

    // A total that rounds to zero owes nothing, so it opens no title that could never be received.
    const tiny = expectStatus(await seller('/sales', { method: 'POST', body: { customerName: 'Centavos', items: [{ productId: product.id, quantity: '1', salePrice: '0.004' }] } }), 201);
    assert.deepEqual(expectStatus(await seller(`/sales/${tiny.id}/conclude`, { method: 'POST', body: {} }), 200).installments, []);
  });

  await t.test('conciliação com parcelas: recebe pelo extrato, separa taxa de saldo e volta a pendente no estorno', async () => {
    const { FinanceService } = require('../dist/api/finance/finance.js');
    const cashier = await session('BANCO-CAIXA', ['finance:operate', 'sales:view']);
    const viewer = await session('BANCO-LEITURA', ['finance:view']);
    const product = await createProduct('CONCILIADO', unit.id);
    expectStatus(await movement(product.id, unit.id, 'PURCHASE', '10', '2'), 201);
    const date = '2099-06-15';
    const row = (amount, direction = 'C') => ({ id: randomUUID(), date, amount, direction, type: 'PIX', title: 'Recebido', description: '' });
    const entries = [row('40.00'), row('57.00'), row('50.00'), row('97.00'), row('40.00', 'D'), row('999.00')];
    await app.get(FinanceService).refresh({ from: date, to: date }, { id: 'inter', name: 'Inter', open: () => ({ balance: async () => '0.00', statement: async () => entries }) });
    const statement = async () => expectStatus(await cashier('/finance?' + new URLSearchParams({ from: date, to: date, provider: 'inter' })), 200).transactions;
    const keys = (await statement()).map(item => item.key);
    const body = { customerName: 'Cliente do banco', items: [{ productId: product.id, quantity: '2', salePrice: '50' }], installments: [{ dueDate: '2099-06-10', amount: '40' }, { dueDate: '2099-07-10', amount: '60' }] };
    const sell = async () => {
      const draft = expectStatus(await post('/sales', body), 201);
      return expectStatus(await post(`/sales/${draft.id}/conclude`, {}), 200);
    };
    const match = (index, installments, extra = {}, caller = cashier) => caller('/receivables/bank', { method: 'POST', body: { provider: 'inter', date, key: keys[index], installments, ...extra } });
    const state = async id => db.saleInstallment.findMany({ where: { saleId: id }, orderBy: [{ number: 'asc' }, { sub: 'asc' }] });

    const sale = await sell();
    const [first, second] = sale.installments;
    const query = '/receivables/bank?' + new URLSearchParams({ provider: 'inter', date, key: keys[0], search: String(sale.number) });
    expectStatus(await viewer(query), 403);
    expectStatus(await match(0, [first.id], {}, viewer), 403);
    const offered = expectStatus(await cashier(query), 200).titles;
    assert.deepEqual(offered.map(item => [item.id, item.exact]), [[first.id, true], [second.id, false]]);

    // Only credits pay installments, never more than they hold, and a smaller one needs a reason.
    expectStatus(await match(4, [first.id]), 409);
    expectStatus(await match(5, [first.id]), 400);
    expectStatus(await match(1, [second.id]), 400);
    expectStatus(await match(0, []), 400);
    expectStatus(await match(0, [first.id], { reference: 'Pedido 7' }), 200);
    expectStatus(await match(0, [second.id]), 409);
    expectStatus(await match(2, [first.id]), 409);
    expectStatus(await match(2, [second.id], { difference: 'OPEN' }), 200);
    const rows = await state(sale.id);
    assert.deepEqual(rows.map(item => [item.number, item.sub, item.receivedAmount?.toString() ?? null, item.bankKey]), [[1, 0, '40', keys[0]], [2, 0, '50', keys[2]], [2, 1, null, null]]);
    assert.equal(rows[0].receivedAt.toISOString().slice(0, 10), date);
    const linked = (await statement()).find(item => item.key === keys[0]).reconciliation;
    assert.deepEqual([linked.reference, linked.titles.map(item => [item.label, item.saleNumber, item.amount])], ['Pedido 7', [['1', sale.number, '40']]]);
    await waitForAuditEvent({ action: 'Conciliar lançamento com parcelas' }, item => item.details?.after?.['Saldo em aberto'] === '10.00');

    // Undoing the reconciliation keeps the receipt, and the entry can then be tied to an installment already received.
    expectStatus(await cashier('/finance/reconciliation', { method: 'POST', body: { provider: 'inter', date, key: keys[0], matched: false } }), 201);
    assert.deepEqual((await state(sale.id)).slice(0, 1).map(item => [item.receivedAmount.toString(), item.bankKey]), [['40', null]]);
    expectStatus(await match(0, [first.id]), 200);

    // Reversing the receipt sends its entry back to pending.
    expectStatus(await cashier(`/receivables/${first.id}/reverse`, { method: 'POST' }), 200);
    assert.equal((await statement()).find(item => item.key === keys[0]).reconciliation, null);

    // One entry pays two installments with the fee taken out, and the cancellation releases it.
    const other = await sell();
    expectStatus(await match(3, other.installments.map(item => item.id), { difference: 'FEE' }), 200);
    assert.deepEqual((await state(other.id)).map(item => item.receivedAmount.toString()), ['40', '60']);
    expectStatus(await post(`/sales/${other.id}/cancel`, { reason: 'Desistiu', reverseReceipts: true }), 200);
    assert.equal((await statement()).find(item => item.key === keys[3]).reconciliation, null);
    expectStatus(await match(3, other.installments.map(item => item.id), { difference: 'FEE' }), 409);
  });

  await t.test('vendas: kit reserva e baixa os componentes como estavam no rascunho e congela o custo', async () => {
    const piece = await createProduct('KITV-PECA', unit.id);
    const box = await createProduct('KITV-CAIXA', unit.id);
    expectStatus(await movement(piece.id, unit.id, 'PURCHASE', '10', '3'), 201);
    expectStatus(await movement(box.id, unit.id, 'PURCHASE', '10', '1'), 201);
    const kitBody = quantity => ({ sku: sku('KITV'), name: 'Kit da venda', components: [
      { productId: piece.id, unitId: unit.id, quantity }, { productId: box.id, unitId: unit.id, quantity: '1' },
    ] });
    const kit = expectStatus(await post('/catalog/kits', kitBody('2')), 201);
    const body = (kits, items = []) => ({ customerName: 'Cliente do kit', items, kits });
    expectStatus(await post('/sales', body([{ kitId: kit.id, quantity: '1.5', salePrice: '20' }])), 400);
    expectStatus(await post('/sales', body([])), 400);
    // Directly and inside the kit, the same product adds up against its free balance.
    expectStatus(await post('/sales', body([{ kitId: kit.id, quantity: '5', salePrice: '20' }], [{ productId: piece.id, quantity: '1', salePrice: '6' }])), 409);
    const offered = expectStatus(await admin('/sales'), 200).kits.find(row => row.id === kit.id);
    assert.deepEqual([offered.free, offered.currentCost], ['5', '7']);
    const draft = expectStatus(await post('/sales', body([{ kitId: kit.id, quantity: '3', salePrice: '20' }], [{ productId: piece.id, quantity: '1', salePrice: '6' }])), 201);
    assert.deepEqual([draft.total, draft.cost, draft.kits[0].unitCost], ['66', '24', '7']);
    const reserved = async id => expectStatus(await admin('/stock'), 200).products.find(row => row.id === id).reserved;
    assert.deepEqual([await reserved(piece.id), await reserved(box.id)], ['7', '3']);

    // A later change to the kit never changes what the draft already holds.
    expectStatus(await admin('/catalog/kits/' + kit.id, { method: 'PATCH', body: kitBody('1') }), 200);
    assert.equal(await reserved(piece.id), '7');
    // Editing the draft keeps the kit as it was saved, and its own pieces count as free for it.
    const edited = expectStatus(await admin('/sales/' + draft.id, { method: 'PATCH', body: { ...body([{ kitId: kit.id, quantity: '4', salePrice: '20' }], [{ productId: piece.id, quantity: '1', salePrice: '6' }]), updatedAt: draft.updatedAt } }), 200);
    assert.deepEqual([edited.kits[0].components.find(part => part.productId === piece.id).quantity, await reserved(piece.id)], ['8', '9']);
    const reverted = expectStatus(await admin('/sales/' + draft.id, { method: 'PATCH', body: body([{ kitId: kit.id, quantity: '3', salePrice: '20' }], [{ productId: piece.id, quantity: '1', salePrice: '6' }]) }), 200);
    assert.equal(reverted.cost, '24');
    expectStatus(await admin('/catalog/kits/' + kit.id, { method: 'DELETE' }), 409);

    const done = expectStatus(await post(`/sales/${draft.id}/conclude`, {}), 200);
    assert.deepEqual([done.status, done.kits[0].unitCost, done.cost], ['DONE', '7', '24']);
    assert.deepEqual([(await productRow(piece.id)).quantity.toString(), (await productRow(box.id)).quantity.toString()], ['3', '7']);
    const kitOutputs = await db.movement.findMany({ where: { saleId: draft.id, kitId: kit.id }, orderBy: { productId: 'asc' } });
    assert.deepEqual(kitOutputs.map(row => row.kind), ['SALE_OUT', 'SALE_OUT']);
    assert.equal(await db.movement.count({ where: { saleId: draft.id } }), 3);
    assert.equal(await reserved(piece.id), '0');

    // Canceling brings each component back with the kit, at its frozen cost, leaving the average alone.
    expectStatus(await movement(piece.id, unit.id, 'PURCHASE', '3', '9'), 201);
    const average = (await productRow(piece.id)).currentCost.toString();
    expectStatus(await post(`/sales/${draft.id}/cancel`, { reason: 'Devolvido na loja' }), 200);
    const back = await db.movement.findMany({ where: { saleId: draft.id, kind: 'SALE_RETURN', kitId: kit.id }, orderBy: { productId: 'asc' } });
    assert.deepEqual(back.map(row => [row.productId, row.quantity.toString(), row.unitCost.toString()]).sort(),
      [[piece.id, '6', '3'], [box.id, '3', '1']].sort());
    const pieceRow = await productRow(piece.id);
    assert.deepEqual([pieceRow.quantity.toString(), pieceRow.currentCost.toString(), await reserved(piece.id)], ['13', average, '0']);

    expectStatus(await admin(`/catalog/kits/${kit.id}/status`, { method: 'POST', body: { active: false } }), 200);
    expectStatus(await post('/sales', body([{ kitId: kit.id, quantity: '1', salePrice: '20' }])), 409);
  });

  await t.test('inventário rejeita uma prévia desatualizada e ajusta somente os produtos contados', async () => {
    const first = await createProduct('CONTADO-1', unit.id);
    const second = await createProduct('CONTADO-2', unit.id);
    const uncounted = await createProduct('NAO-CONTADO', unit.id);
    for (const product of [first, second, uncounted]) {
      expectStatus(await movement(product.id, unit.id, 'PURCHASE', '5', '2'), 201);
    }
    const preview = async () => expectStatus(await post('/stock/inventory/preview', { rows: [
      { sku: first.sku, quantity: '3', unit: unit.symbol },
      { sku: second.sku, quantity: '7', unit: unit.symbol },
    ] }), 201);

    const batch = await preview();
    expectStatus(await movement(second.id, unit.id, 'OUT', '1'), 201);
    expectStatus(await post(`/stock/inventory/${batch.id}/confirm`), 409);
    assert.equal((await productRow(first.id)).quantity.toString(), '5');
    assert.equal((await productRow(second.id)).quantity.toString(), '4');

    const workbook = await loadTemplate('/stock/inventory/template');
    const sheet = workbook.worksheets[0];
    assert.deepEqual(sheet.getRow(1).values.slice(1), ['SKU', 'Quantidade', 'Unidade']);
    sheet.getRow(2).values = [first.sku, '3', unit.symbol];
    sheet.getRow(3).values = [second.sku, '7', unit.symbol];
    const fresh = expectStatus(await uploadWorkbook('/stock/inventory/upload', workbook), 201);
    expectStatus(await post(`/stock/inventory/${fresh.id}/confirm`), [200, 201]);
    assert.equal((await productRow(first.id)).quantity.toString(), '3');
    assert.equal((await productRow(second.id)).quantity.toString(), '7');
    assert.equal((await productRow(uncounted.id)).quantity.toString(), '5');
    assert.equal((await productRow(second.id)).currentCost.toString(), '2');
    assert.equal((await productMovements(uncounted.id, 'INVENTORY')).length, 0);
  });

  await t.test('edição e exclusão respeitam o histórico', async () => {
    const symbol = 'T' + Date.now();
    const family = expectStatus(await post('/catalog/families', { name: 'Família ' + symbol, baseSymbol: symbol }), 201);
    const otherUnit = family.units[0];
    const patch = (path, body) => admin(path, { method: 'PATCH', body });
    const remove = path => admin(path, { method: 'DELETE' });

    const unused = await createProduct('SEM-USO', unit.id);
    const newSku = sku('RENOMEADO');
    const changed = expectStatus(await patch('/catalog/products/' + unused.id, { sku: newSku, name: 'Sem uso', unitId: otherUnit.id }), 200);
    assert.equal(changed.sku, newSku);
    assert.equal(changed.unitId, otherUnit.id);
    expectStatus(await remove('/catalog/products/' + unused.id), 200);
    assert.equal(await db.product.count({ where: { id: unused.id } }), 0);

    const used = await createProduct('COM-USO', unit.id);
    expectStatus(await movement(used.id, unit.id, 'PURCHASE', '2', '3'), 201);
    expectStatus(await patch('/catalog/products/' + used.id, { name: 'Com uso', unitId: otherUnit.id }), 409);
    expectStatus(await remove('/catalog/products/' + used.id), 409);

    const component = await createProduct('COMPONENTE', unit.id);
    const newKit = () => post('/catalog/kits', {
      sku: sku('KIT-EXCLUSAO'), name: 'Kit para excluir', components: [{ productId: component.id, quantity: '1', unitId: unit.id }],
    });
    const freeKit = expectStatus(await newKit(), 201);
    expectStatus(await remove('/catalog/products/' + component.id), 409);
    expectStatus(await remove('/catalog/kits/' + freeKit.id), 200);
    expectStatus(await remove('/catalog/products/' + component.id), 200);

    const soldKit = expectStatus(await post('/catalog/kits', {
      sku: sku('KIT-VENDIDO'), name: 'Kit vendido', components: [{ productId: used.id, quantity: '1', unitId: unit.id }],
    }), 201);
    expectStatus(await post(`/stock/kits/${soldKit.id}/out`, { quantity: '1', reason: 'Venda' }), 201);
    expectStatus(await remove('/catalog/kits/' + soldKit.id), 409);
  });

  await t.test('tipos de produto definem comportamento e ficam protegidos em uso', async () => {
    const standard = '00000000-0000-4000-8000-000000000001';
    const remove = path => admin(path, { method: 'DELETE' });
    const product = await createProduct('TIPADO', unit.id);
    assert.equal((await productRow(product.id)).typeId, standard);

    const type = expectStatus(await post('/catalog/product-types', { name: 'Tipo ' + sku('T'), isInput: true, isManufactured: false }), 201);
    expectStatus(await admin('/catalog/products/' + product.id, { method: 'PATCH', body: { name: 'Tipado', typeId: type.id } }), 200);
    assert.equal((await productRow(product.id)).typeId, type.id);
    const listed = expectStatus(await admin('/catalog/registrations'), 200).productTypes.find(row => row.id === type.id);
    assert.equal(listed.products, 1);
    assert.ok(listed.deleteBlock);

    expectStatus(await remove('/catalog/product-types/' + type.id), 409);
    expectStatus(await remove('/catalog/product-types/' + standard), 409);
    expectStatus(await admin('/catalog/products/' + product.id, { method: 'PATCH', body: { name: 'Tipado', typeId: standard } }), 200);
    expectStatus(await remove('/catalog/product-types/' + type.id), 200);
  });

  await t.test('ficha técnica valida insumos e protege o que está em uso', async () => {
    const [standard, filamentType, printedType] = [1, 2, 3].map(n => '00000000-0000-4000-8000-00000000000' + n);
    const patch = (id, name, typeId) => admin('/catalog/products/' + id, { method: 'PATCH', body: { name, typeId } });
    const saveRecipe = (id, wastePercent, inputs) => admin(`/catalog/products/${id}/recipe`, { method: 'PUT', body: { wastePercent, inputs } });
    const line = inputId => [{ inputId, unitId: unit.id, quantity: '120' }];
    const filament = await createProduct('FILAMENTO', unit.id);
    const printed = await createProduct('IMPRESSO', unit.id);
    const common = await createProduct('COMUM', unit.id);
    expectStatus(await patch(filament.id, 'Filamento', filamentType), 200);

    expectStatus(await saveRecipe(printed.id, '5', line(filament.id)), 409);
    expectStatus(await patch(printed.id, 'Impresso', printedType), 200);
    expectStatus(await saveRecipe(printed.id, '5', line(common.id)), 400);
    expectStatus(await saveRecipe(printed.id, '5', line(printed.id)), 400);
    expectStatus(await saveRecipe(printed.id, '101', line(filament.id)), 400);
    expectStatus(await saveRecipe(printed.id, '5', line(filament.id)), 200);
    const recipe = expectStatus(await admin(`/catalog/products/${printed.id}/recipe`), 200);
    assert.equal(recipe.wastePercent, '5');
    assert.deepEqual(recipe.inputs, [{ inputId: filament.id, quantity: '120' }]);
    // Print time and default printer live on the recipe, and the printer cannot be deleted while it is the default.
    const recipePrinter = expectStatus(await post('/production/printers', { name: sku('FICHA-IMPRESSORA'), powerWatts: '100', hourlyCost: '1' }), 201);
    const timedRecipe = printMinutes => admin(`/catalog/products/${printed.id}/recipe`, {
      method: 'PUT', body: { wastePercent: '5', inputs: line(filament.id), printMinutes, printerId: recipePrinter.id },
    });
    expectStatus(await timedRecipe('0'), 400);
    expectStatus(await timedRecipe('45.555'), 400);
    expectStatus(await timedRecipe('45.5'), 200);
    const timed = expectStatus(await admin(`/catalog/products/${printed.id}/recipe`), 200);
    assert.deepEqual([timed.printMinutes, timed.printerId, timed.printers.some(row => row.id === recipePrinter.id)], ['45.5', recipePrinter.id, true]);
    expectStatus(await admin('/production/printers/' + recipePrinter.id, { method: 'DELETE' }), 409);
    expectStatus(await post(`/production/printers/${recipePrinter.id}/status`, { active: false }), 200);
    expectStatus(await timedRecipe('45.5'), 200);
    const listed = expectStatus(await admin('/catalog'), 200).products;
    assert.equal(listed.find(row => row.id === printed.id).hasRecipe, true);
    assert.equal(listed.find(row => row.id === filament.id).hasRecipe, false);

    expectStatus(await admin('/catalog/products/' + filament.id, { method: 'DELETE' }), 409);
    expectStatus(await post(`/catalog/products/${filament.id}/status`, { active: false }), 409);
    expectStatus(await patch(filament.id, 'Filamento', standard), 409);
    expectStatus(await patch(printed.id, 'Impresso', standard), 409);
    expectStatus(await admin('/catalog/product-types/' + filamentType, {
      method: 'PATCH', body: { name: 'Filamento', isInput: false, isManufactured: false },
    }), 409);
    // Without inputs the recipe keeps its time and printer, which leave the product when it stops being manufactured.
    expectStatus(await admin(`/catalog/products/${printed.id}/recipe`, {
      method: 'PUT', body: { wastePercent: '0', inputs: [], printMinutes: '10', printerId: recipePrinter.id },
    }), 200);
    expectStatus(await admin('/catalog/products/' + filament.id, { method: 'DELETE' }), 200);
    expectStatus(await admin('/production/printers/' + recipePrinter.id, { method: 'DELETE' }), 409);
    expectStatus(await patch(printed.id, 'Impresso', standard), 200);
    const plain = await productRow(printed.id);
    assert.deepEqual([plain.printMinutes, plain.printerId], [null, null]);
    expectStatus(await admin('/production/printers/' + recipePrinter.id, { method: 'DELETE' }), 200);
  });

  await t.test('impressoras somam energia e desgaste no custo por hora', async () => {
    const name = sku('IMPRESSORA');
    const printer = expectStatus(await post('/production/printers', { name, powerWatts: '200', hourlyCost: '2' }), 201);
    expectStatus(await post('/production/printers', { name, powerWatts: '200', hourlyCost: '2' }), 409);
    expectStatus(await post('/production/printers', { name: sku('INVALIDA'), powerWatts: '0', hourlyCost: '2' }), 400);
    expectStatus(await admin('/production/energy-rate', { method: 'PUT', body: { energyRate: '0,9' } }), 200);
    const listed = expectStatus(await admin('/production/printers'), 200).printers.find(row => row.id === printer.id);
    assert.equal(listed.hourCost, '2.18');
    expectStatus(await post(`/production/printers/${printer.id}/status`, { active: false }), 200);
    expectStatus(await admin('/production/printers/' + printer.id, { method: 'DELETE' }), 200);
  });

  await t.test('ordem de produção reserva, baixa o consumo real e congela o custo', async () => {
    const [filamentType, printedType] = [2, 3].map(n => '00000000-0000-4000-8000-00000000000' + n);
    const typed = async (name, typeId) => {
      const product = await createProduct(name, unit.id);
      expectStatus(await admin('/catalog/products/' + product.id, { method: 'PATCH', body: { name, typeId } }), 200);
      return product;
    };
    const filament = await typed('ORDEM-FILAMENTO', filamentType);
    const printed = await typed('ORDEM-PECA', printedType);
    expectStatus(await movement(filament.id, unit.id, 'PURCHASE', '3000', '0.1'), 201);
    expectStatus(await admin(`/catalog/products/${printed.id}/recipe`, {
      method: 'PUT', body: { wastePercent: '5', inputs: [{ inputId: filament.id, unitId: unit.id, quantity: '120' }] },
    }), 200);
    expectStatus(await admin('/production/energy-rate', { method: 'PUT', body: { energyRate: '0.9' } }), 200);
    const printer = expectStatus(await post('/production/printers', { name: sku('ORDEM-IMPRESSORA'), powerWatts: '200', hourlyCost: '2' }), 201);
    // Without typed consumption, the plate takes the recipe: 120 g a piece, plus the plate's 5% of lost material.
    const newOrder = (pieces, plannedStart = '2026-11-21T10:00:00.000Z') => post('/production/orders', {
      slots: [{ printerId: printer.id, minutes: 600, plannedStart, lossPercent: '5' }], items: [{ productId: printed.id, quantity: pieces }],
    });
    const action = (id, name, body) => post(`/production/orders/${id}/${name}`, body);
    const started = '2026-11-21T10:00:00.000Z';
    // 21 pieces came off the plate and 20 were approved, so the order has all it needs and the lost one is discarded.
    const closing = { finishedAt: '2026-11-21T20:00:00.000Z', items: [{ productId: printed.id, produced: '21', approved: '20' }], inputs: [{ inputId: filament.id, used: '2520' }] };

    const tooBig = expectStatus(await newOrder('100'), 201);
    expectStatus(await action(tooBig.id, 'start', { startedAt: started }), 409);
    expectStatus(await action(tooBig.id, 'cancel', {}), 200);

    const order = expectStatus(await newOrder('20'), 201);
    assert.equal(order.inputs[0].planned, '2520');
    assert.equal(order.expectedEnd, '2026-11-21T20:00:00.000Z');
    expectStatus(await action(order.id, 'finish', closing), 409);
    expectStatus(await action(order.id, 'start', { startedAt: started }), 200);
    assert.equal((await productRow(filament.id)).quantity.toString(), '3000');
    const stock = expectStatus(await admin('/stock'), 200).products.find(row => row.id === filament.id);
    assert.equal(stock.reserved, '2520');
    expectStatus(await movement(filament.id, unit.id, 'OUT', '500'), 409);
    expectStatus(await movement(filament.id, unit.id, 'OUT', '480'), 201);

    const preview = expectStatus(await action(order.id, 'preview', { ...closing, absorbLoss: true }), 200);
    assert.deepEqual([preview.items[0].unitCost, preview.last, preview.missing], ['13.69', true, []]);
    assert.equal((await productRow(printed.id)).quantity.toString(), '0');
    const finished = expectStatus(await action(order.id, 'finish', closing), 200);
    assert.equal(finished.status, 'DONE');
    // 252 of filament and 21,80 of machine over the 21 pieces made; the lost one is the loss.
    assert.equal(finished.totalCost, '273.8');
    assert.equal(finished.items[0].unitCost, '13.038095238095');
    assert.equal(finished.lossCost, '13.038095238095');
    assert.deepEqual([finished.slots[0].items[0].produced, finished.slots[0].items[0].approved, finished.slots[0].items[0].disposition], ['21', '20', 'DISCARD']);
    assert.equal((await productRow(filament.id)).quantity.toString(), '0');
    const piece = await productRow(printed.id);
    assert.equal(piece.quantity.toString(), '20');
    assert.equal(piece.currentCost.toString(), '13.038095238095');
    assert.equal(await db.movement.count({ where: { productionOrderId: order.id } }), 2);
    expectStatus(await action(order.id, 'cancel', {}), 409);
    expectStatus(await admin('/production/printers/' + printer.id, { method: 'DELETE' }), 409);
    expectStatus(await admin('/catalog/products/' + printed.id, { method: 'DELETE' }), 409);

    expectStatus(await movement(filament.id, unit.id, 'PURCHASE', '1000', '0.1'), 201);
    const canceled = expectStatus(await newOrder('5', '2099-02-01T10:00:00.000Z'), 201);
    expectStatus(await action(canceled.id, 'start', { startedAt: started }), 200);
    const closed = expectStatus(await action(canceled.id, 'cancel', { inputs: [{ inputId: filament.id, used: '100' }] }), 200);
    assert.equal(closed.lossCost, '10');
    assert.equal((await productRow(filament.id)).quantity.toString(), '900');
    assert.equal(expectStatus(await admin('/stock'), 200).products.find(row => row.id === filament.id).reserved, '0');

    // Costs of an order need stock:view on every route, reads and writes alike.
    const noCosts = value => assert.doesNotMatch(JSON.stringify(value), /cost|energyRate|powerWatts/i);
    const listedOrder = async (client, id) => expectStatus(await client('/production/orders'), 200).orders.find(row => row.id === id);
    const stranger = await session('ORDEM-SEM', ['finance:view']);
    expectStatus(await stranger('/production/orders'), 403);
    const reader = await session('ORDEM-LEITURA', ['production:view']);
    noCosts(await listedOrder(reader, order.id));
    expectStatus(await reader('/production/orders', { method: 'POST', body: {} }), 403);
    expectStatus(await reader(`/production/orders/${order.id}/preview`, { method: 'POST', body: closing }), 403);

    const operator = await session('ORDEM-OPERA', ['production:operate']);
    const send = (path, body) => operator('/production/orders' + path, { method: 'POST', body });
    const operated = expectStatus(await send('', {
      slots: [{ printerId: printer.id, minutes: 60, plannedStart: '2099-02-02T10:00:00.000Z', lossPercent: '5' }], items: [{ productId: printed.id, quantity: '1' }],
    }), 201);
    noCosts(operated);
    noCosts(await listedOrder(operator, operated.id));
    noCosts(expectStatus(await send(`/${operated.id}/start`, { startedAt: started }), 200));
    const ending = { finishedAt: '2026-11-21T11:00:00.000Z', items: [{ productId: printed.id, lost: '0' }], inputs: [{ inputId: filament.id, used: '126' }] };
    const reviewed = expectStatus(await send(`/${operated.id}/preview`, ending), 200);
    noCosts(reviewed);
    assert.equal(reviewed.items[0].good, '1');
    noCosts(expectStatus(await send(`/${operated.id}/finish`, ending), 200));

    const costs = await session('ORDEM-CUSTOS', ['production:view', 'stock:view']);
    assert.ok(Number((await listedOrder(costs, operated.id)).totalCost) > 0);
  });

  await t.test('placas: só a placa iniciada reserva, a reposição é dispensável, a placa pendente sai e a perda reaproveitada entra em outro produto', async () => {
    const [filamentType, printedType] = [2, 3].map(n => '00000000-0000-4000-8000-00000000000' + n);
    const typed = async (name, typeId) => {
      const product = await createProduct(name, unit.id);
      expectStatus(await admin('/catalog/products/' + product.id, { method: 'PATCH', body: { name, typeId } }), 200);
      return product;
    };
    const filament = await typed('PLACA-FIO', filamentType);
    const piece = await typed('PLACA-PECA', printedType);
    const keyring = await typed('PLACA-CHAVEIRO', printedType);
    expectStatus(await movement(filament.id, unit.id, 'PURCHASE', '1000', '0.1'), 201);
    expectStatus(await admin('/catalog/products/' + piece.id + '/recipe', { method: 'PUT', body: { wastePercent: '0', inputs: [{ inputId: filament.id, unitId: unit.id, quantity: '10' }] } }), 200);
    const printer = expectStatus(await post('/production/printers', { name: sku('PLACA-IMPRESSORA'), powerWatts: '100', hourlyCost: '1' }), 201);
    const reserved = async () => expectStatus(await admin('/stock'), 200).products.find(row => row.id === filament.id).reserved;
    const plate = pieces => ({ printerId: printer.id, minutes: 60, lossPercent: '0', items: [{ productId: piece.id, quantity: pieces }] });
    const newOrder = async (...plates) => expectStatus(await post('/production/orders', {
      slots: plates.map(pieces => plate(pieces)), items: [{ productId: piece.id, quantity: String(plates.reduce((sum, pieces) => sum + Number(pieces), 0)) }],
    }), 201);
    const path = (id, rest) => '/production/orders/' + id + rest;
    const at = hour => '2027-05-01T' + String(hour).padStart(2, '0') + ':00:00.000Z';
    const ending = (hour, items, extra = {}) => ({ finishedAt: at(hour), items, inputs: [], ...extra });

    // Two plates of two pieces: only the started plate holds its 20 g.
    const order = await newOrder('2', '2');
    expectStatus(await post(path(order.id, '/start'), { startedAt: at(8), position: 1 }), 200);
    assert.equal(await reserved(), '20');

    // An input of the order or the piece itself never receives the reused pieces.
    const lost = target => [{ productId: piece.id, produced: '2', approved: '1', disposition: 'REUSE', reuseProductId: target }];
    expectStatus(await post(path(order.id, '/slots/1/preview'), ending(9, lost(filament.id))), 409);
    // The lost piece enters the keyring at its full cost, off the loss, and a pending plate reprints it.
    const first = expectStatus(await post(path(order.id, '/slots/1/finish'), ending(9, lost(keyring.id))), 200);
    assert.deepEqual(first.slots.map(slot => [slot.position, slot.status, slot.replaces]), [[1, 'DONE', null], [2, 'PENDING', null], [3, 'PENDING', 1]]);
    const [reuse] = await db.movement.findMany({ where: { productId: keyring.id, kind: 'PRODUCTION_IN', productionOrderId: order.id } });
    const slotItem = await db.productionSlotItem.findFirstOrThrow({ where: { slot: { orderId: order.id, position: 1 } } });
    assert.deepEqual([reuse.quantity.toFixed(), slotItem.lossCost.toFixed(), slotItem.reuseProductId], ['1', '0', keyring.id]);
    // The keyring had no stock, so its average is the reused piece's cost.
    assert.ok(reuse.unitCost.gt(0));
    assert.equal((await productRow(keyring.id)).currentCost.toFixed(), reuse.unitCost.toFixed());
    // Pending plates, the reprint included, hold nothing until they start.
    assert.equal(await reserved(), '0');
    expectStatus(await post(path(order.id, '/start'), { startedAt: at(10), position: 3 }), 200);
    assert.equal(await reserved(), '10');

    // A started plate stays; a pending one leaves with its consumption, and its pieces are missing.
    expectStatus(await admin(path(order.id, '/slots/3'), { method: 'DELETE' }), 409);
    const removed = expectStatus(await admin(path(order.id, '/slots/2'), { method: 'DELETE' }), 200);
    assert.deepEqual([removed.status, removed.slots.map(slot => slot.position), removed.inputs[0].planned], ['PRINTING', [1, 3], '30']);
    await waitForAuditEvent({ action: 'Excluir placa pendente da ordem de produção' }, event => event.targetId === order.id);
    // Dismissing the reprint ends the order short: the two pieces wait for a complementary production.
    const done = expectStatus(await post(path(order.id, '/finish'), ending(11, [{ productId: piece.id, lost: '0' }], { replace: false })), 200);
    assert.deepEqual([done.status, done.items[0].good, done.items[0].short], ['DONE', '2', '2']);
    assert.equal(await reserved(), '0');

    // Without another open plate, removing the pending one ends the order with what the plates made.
    const second = await newOrder('1', '1');
    expectStatus(await post(path(second.id, '/start'), { startedAt: at(12), position: 1 }), 200);
    const reused = name => [{ productId: piece.id, produced: '1', approved: '0', disposition: 'REUSE', reuseProduct: { sku: sku(name), name: 'Peça reaproveitada' } }];
    // Creating a product for the reused pieces also needs catalog:operate.
    const operator = await session('PLACA-OPERA', ['production:operate']);
    expectStatus(await operator(path(second.id, '/slots/1/preview'), { method: 'POST', body: ending(13, reused('PLACA-NOVA')) }), 403);
    expectStatus(await operator(path(second.id, '/slots/1/finish'), { method: 'POST', body: ending(13, reused('PLACA-NOVA')) }), 403);
    const ended = expectStatus(await post(path(second.id, '/slots/1/finish'), ending(13, reused('PLACA-NOVA'), { replace: false })), 200);
    assert.deepEqual(ended.slots.map(slot => [slot.position, slot.status]), [[1, 'DONE'], [2, 'PENDING']]);
    const created = await db.product.findUniqueOrThrow({ where: { sku: sku('PLACA-NOVA') } });
    assert.deepEqual([created.unitId, created.typeId, created.quantity.toFixed()], [(await productRow(piece.id)).unitId, printedType, '1']);
    const finishEvent = await waitForAuditEvent({ action: 'Terminar placa da ordem de produção' }, event => event.targetId === second.id);
    assert.deepEqual(finishEvent.details.after['Produto criado para o reaproveitamento'], [created.sku + ' · Peça reaproveitada']);
    const closed = expectStatus(await admin(path(second.id, '/slots/2'), { method: 'DELETE' }), 200);
    assert.deepEqual([closed.status, closed.items[0].good, closed.items[0].short], ['DONE', '0', '2']);
  });

  await t.test('formas de pagamento e venda da ordem respeitam acessos e congelam ao concluir', async () => {
    const reader = await session('PAGTO-LEITURA', ['registrations:view']);
    const operator = await session('PAGTO-OPERA', ['registrations:operate']);
    const stranger = await session('PAGTO-SEM', ['production:view']);
    const name = sku('PIX');
    expectStatus(await stranger('/payment-methods'), 403);
    expectStatus(await reader('/payment-methods'), 200);
    expectStatus(await reader('/payment-methods', { method: 'POST', body: { name } }), 403);
    expectStatus(await operator('/payment-methods', { method: 'POST', body: { name, feePercent: '101' } }), 400);
    const method = expectStatus(await operator('/payment-methods', { method: 'POST', body: { name, feePercent: '5' } }), 201);
    const hidden = expectStatus(await operator('/payment-methods', { method: 'POST', body: { name: sku('INATIVA'), active: false } }), 201);
    assert.equal(expectStatus(await stranger('/production/orders'), 200).paymentMethods.some(row => row.id === hidden.id), false);

    const input = await createProduct('VENDA-INSUMO', unit.id);
    const piece = await createProduct('VENDA-PECA', unit.id);
    for (const [product, typeId] of [[input, 2], [piece, 3]]) {
      expectStatus(await admin('/catalog/products/' + product.id, { method: 'PATCH', body: { name: product.name, typeId: '00000000-0000-4000-8000-00000000000' + typeId } }), 200);
    }
    expectStatus(await movement(input.id, unit.id, 'PURCHASE', '100', '1'), 201);
    expectStatus(await admin(`/catalog/products/${piece.id}/recipe`, { method: 'PUT', body: { wastePercent: '0', inputs: [{ inputId: input.id, unitId: unit.id, quantity: '10' }] } }), 200);
    const printer = expectStatus(await post('/production/printers', { name: sku('VENDA-IMPRESSORA'), powerWatts: '100', hourlyCost: '0' }), 201);
    const base = { slots: [{ printerId: printer.id, minutes: 60, plannedStart: '2026-11-21T10:00:00.000Z' }], discountPercent: '10', paymentMethodId: method.id };
    expectStatus(await post('/production/orders', { ...base, paymentMethodId: hidden.id, items: [{ productId: piece.id, quantity: '2', salePrice: '50' }] }), 409);
    const order = expectStatus(await post('/production/orders', { ...base, items: [{ productId: piece.id, quantity: '2', salePrice: '50', marginPercent: '40' }] }), 201);
    assert.equal(order.sale.values.net, '85.5');
    expectStatus(await admin('/payment-methods/' + method.id, { method: 'DELETE' }), 409);
    expectStatus(await post(`/production/orders/${order.id}/start`, { startedAt: '2026-11-21T10:00:00.000Z' }), 200);
    // One of the 3 pieces made was lost, so the order sells its 2 good ones: 100, less 10%, less the 5% fee.
    const done = expectStatus(await post(`/production/orders/${order.id}/finish`, {
      finishedAt: '2026-11-21T11:00:00.000Z', items: [{ productId: piece.id, produced: '3', approved: '2' }], inputs: [{ inputId: input.id, used: '20' }],
    }), 200);
    assert.deepEqual([done.sale.values.gross, done.sale.values.total, done.sale.values.net], ['100', '90', '85.5']);
    expectStatus(await admin('/payment-methods/' + method.id, { method: 'PATCH', body: { name: name + '-NOVO', feePercent: '50', active: false } }), 200);
    const frozen = expectStatus(await admin('/production/orders'), 200).orders.find(row => row.id === order.id);
    assert.deepEqual([frozen.sale.paymentName, frozen.sale.feePercent, frozen.sale.values.net], [name, '5', '85.5']);
  });

  await t.test('custos cadastrados respeitam acessos e só são excluídos sem uso', async () => {
    const reader = await session('CUSTO-LEITURA', ['registrations:view']);
    const operator = await session('CUSTO-OPERA', ['registrations:operate']);
    const stranger = await session('CUSTO-SEM', ['purchases:view']);
    const name = sku('EMBALAGEM');
    expectStatus(await stranger('/costs'), 403);
    expectStatus(await reader('/costs'), 200);
    expectStatus(await reader('/costs', { method: 'POST', body: { name, mode: 'VALUE', value: '2' } }), 403);
    expectStatus(await operator('/costs', { method: 'POST', body: { name, mode: 'PERCENT', base: 'SALE', value: '100' } }), 400);
    const cost = expectStatus(await operator('/costs', { method: 'POST', body: { name, mode: 'VALUE', base: 'SALE', value: '2.5' } }), 201);
    assert.equal(cost.base, 'COST');
    expectStatus(await operator('/costs/' + cost.id, { method: 'PATCH', body: { name, mode: 'PERCENT', base: 'SALE', value: '6' } }), 400);
    const edited = expectStatus(await operator('/costs/' + cost.id, { method: 'PATCH', body: { name, mode: 'PERCENT', base: 'SALE', value: '6', active: false } }), 200);
    assert.deepEqual([edited.base, edited.value, edited.active], ['SALE', '6', false]);
    const listed = expectStatus(await reader('/costs'), 200).find(row => row.id === cost.id);
    assert.deepEqual([listed.purchases, listed.deleteBlock], [0, null]);
    expectStatus(await reader('/costs/' + cost.id, { method: 'DELETE' }), 403);
    expectStatus(await operator('/costs/' + cost.id, { method: 'DELETE' }), 200);
    expectStatus(await operator('/costs/' + cost.id, { method: 'DELETE' }), 404);

    // The purchase copies the typed values, so later edits to the registered cost never reach it.
    const freight = expectStatus(await operator('/costs', { method: 'POST', body: { name: sku('FRETE'), mode: 'PERCENT', value: '10' } }), 201);
    const hidden = expectStatus(await operator('/costs', { method: 'POST', body: { name: sku('FRETE-INATIVO'), mode: 'VALUE', value: '3', active: false } }), 201);
    const options = expectStatus(await admin('/purchases/options'), 200);
    assert.deepEqual(options.costs.filter(row => [freight.id, hidden.id].includes(row.id)).map(row => row.id), [freight.id]);
    const product = await createProduct('CUSTO-COMPRA', unit.id);
    const items = [{ productId: product.id, unitId: unit.id, quantity: '10', totalCost: '200' }];
    expectStatus(await post('/purchases', { purchaseDate: '2026-01-01', items, costs: [{ costItemId: hidden.id, title: 'Frete', mode: 'VALUE', value: '3', split: 'VALUE' }] }), 409);
    const purchase = expectStatus(await post('/purchases', {
      purchaseDate: '2026-01-01', items, costs: [{ costItemId: freight.id, title: 'Frete expresso', mode: 'PERCENT', value: '5', split: 'VALUE' }],
    }), 201);
    expectStatus(await operator('/costs/' + freight.id, { method: 'PATCH', body: { name: freight.name, mode: 'VALUE', value: '99', active: true } }), 200);
    const [stored] = expectStatus(await admin('/purchases/' + purchase.id), 200).costs;
    assert.deepEqual([stored.costItemId, stored.title, stored.mode, stored.value, stored.amount], [freight.id, 'Frete expresso', 'PERCENT', '5', '10']);
    const used = expectStatus(await reader('/costs'), 200).find(row => row.id === freight.id);
    assert.deepEqual([used.purchases, typeof used.deleteBlock], [1, 'string']);
    expectStatus(await operator('/costs/' + freight.id, { method: 'DELETE' }), 409);
  });

  await t.test('formação de preço lê os custos vinculados e bloqueia margem impossível', async () => {
    const product = await createProduct('PRECO', unit.id);
    expectStatus(await movement(product.id, unit.id, 'PURCHASE', '1', '60'), 201);
    const settings = '/stock/products/' + product.id + '/settings';
    const pricing = '/stock/products/' + product.id + '/pricing';
    const save = body => admin(settings, { method: 'PATCH', body: { minStock: null, salePrice: '90', ...body } });
    const reader = await session('PRECO-LEITURA', ['stock:view']);
    expectStatus(await reader(pricing), 403);
    const fee = expectStatus(await post('/costs', { name: sku('TAXA-VENDA'), mode: 'PERCENT', base: 'SALE', value: '10' }), 201);
    const pack = expectStatus(await post('/costs', { name: sku('EMBALAGEM-PRECO'), mode: 'VALUE', value: '2' }), 201);
    const off = expectStatus(await post('/costs', { name: sku('INATIVO-PRECO'), mode: 'VALUE', value: '5', active: false }), 201);
    expectStatus(await save({ marginPercent: '30', costItemIds: [off.id] }), 409);
    expectStatus(await save({ marginPercent: '30', costItemIds: [fee.id, fee.id] }), 400);
    expectStatus(await save({ marginPercent: '90', costItemIds: [fee.id] }), 400);
    expectStatus(await save({ marginPercent: '30', costItemIds: [fee.id, pack.id] }), 200);
    // (60 + 2) ÷ (1 − 30% − 10%) = 103.33…, rounded up.
    const view = expectStatus(await admin(pricing), 200);
    assert.deepEqual([view.baseCost, view.totalCost, view.suggestedPrice, view.costs.length], ['60', '62', '103.34', 2]);
    assert.deepEqual([view.options.some(row => row.id === fee.id), view.options.some(row => row.id === off.id)], [true, false]);

    // Editing the registered cost reprices the product, but never to a margin no price can cover.
    expectStatus(await admin('/costs/' + pack.id, { method: 'PATCH', body: { name: pack.name, mode: 'VALUE', value: '8', active: true } }), 200);
    assert.equal(expectStatus(await admin(pricing), 200).suggestedPrice, '113.34');
    expectStatus(await admin('/costs/' + fee.id, { method: 'PATCH', body: { name: fee.name, mode: 'PERCENT', base: 'SALE', value: '70', active: true } }), 409);
    const stockRow = expectStatus(await admin('/stock'), 200).products.find(row => row.id === product.id);
    assert.deepEqual([stockRow.suggestedPrice, stockRow.belowTargetMargin, 'costs' in stockRow], ['113.34', true, false]);
    assert.equal(expectStatus(await admin('/catalog/products/' + product.id + '/details'), 200).stock.priceCost, '68');
    const listed = expectStatus(await admin('/costs'), 200).find(row => row.id === pack.id);
    assert.deepEqual([listed.products, typeof listed.deleteBlock], [1, 'string']);
    expectStatus(await admin('/costs/' + pack.id, { method: 'DELETE' }), 409);

    // A client without the costs keeps the links, and an empty list frees the cost for deletion.
    expectStatus(await save({}), 200);
    assert.equal(expectStatus(await admin(pricing), 200).costs.length, 2);
    expectStatus(await save({ costItemIds: [] }), 200);
    expectStatus(await admin('/costs/' + pack.id, { method: 'DELETE' }), 200);
    const { events } = expectStatus(await admin('/audit?' + new URLSearchParams({ action: 'Alterar parâmetros de estoque' })), 200);
    assert.ok(events.some(row => row.targetId === product.id && row.details?.after?.['Custos vinculados']?.length === 2));

    // The purchase may update the sale price in its own transaction, which takes stock:operate.
    const buyer = await session('PRECO-COMPRA', ['purchases:operate']);
    const item = { productId: product.id, unitId: unit.id, quantity: '1', totalCost: '70', salePrice: '120' };
    expectStatus(await buyer('/purchases', { method: 'POST', body: { purchaseDate: '2026-01-02', items: [item] } }), 403);
    const hidden = expectStatus(await buyer('/purchases/options'), 200).products.find(row => row.id === product.id);
    assert.deepEqual(['marginPercent' in hidden, 'salePrice' in hidden, 'costs' in hidden], [false, false, false]);
    const shown = expectStatus(await admin('/purchases/options'), 200).products.find(row => row.id === product.id);
    assert.deepEqual([shown.marginPercent, shown.salePrice, shown.costs], ['30', '90', []]);
    const purchase = expectStatus(await post('/purchases', { purchaseDate: '2026-01-02', items: [item] }), 201);
    assert.equal((await productRow(product.id)).salePrice.toFixed(), '120');
    const registered = expectStatus(await admin('/audit?' + new URLSearchParams({ action: 'Registrar compra' })), 200).events.find(row => row.targetId === purchase.id);
    assert.deepEqual(registered.details.after['Preços de venda atualizados'], [product.sku + ': 90 → 120']);
  });

  await t.test('despesas entram uma única vez no custo e na média do fabricado', async () => {
    const input = await createProduct('DESPESA-INSUMO', unit.id);
    const piece = await createProduct('DESPESA-PECA', unit.id);
    for (const [product, typeId] of [[input, 2], [piece, 3]]) {
      expectStatus(await admin('/catalog/products/' + product.id, { method: 'PATCH', body: { name: product.name, typeId: '00000000-0000-4000-8000-00000000000' + typeId } }), 200);
    }
    expectStatus(await post('/purchases', {
      purchaseDate: '2026-01-01', items: [{ productId: input.id, unitId: unit.id, quantity: '100', totalCost: '100' }],
      costs: [{ title: 'Frete', mode: 'VALUE', value: '50', split: 'VALUE' }],
    }), 201);
    const stocked = await productRow(input.id);
    assert.deepEqual([stocked.currentCost.toString(), stocked.lastPurchaseExpense.toString()], ['1', '0.5']);
    expectStatus(await admin(`/catalog/products/${piece.id}/recipe`, { method: 'PUT', body: { wastePercent: '0', inputs: [{ inputId: input.id, unitId: unit.id, quantity: '10' }] } }), 200);
    const printer = expectStatus(await post('/production/printers', { name: sku('DESPESA-IMPRESSORA'), powerWatts: '100', hourlyCost: '0' }), 201);
    await db.productionSettings.update({ where: { id: 'default' }, data: { energyRate: 0 } });
    const order = expectStatus(await post('/production/orders', {
      slots: [{ printerId: printer.id, minutes: 60, plannedStart: '2026-11-21T10:00:00.000Z' }],
      manualExpenses: [{ title: 'Embalagem', value: '2' }], items: [{ productId: piece.id, quantity: '2' }],
    }), 201);
    assert.deepEqual(order.expenses.map(row => [row.source, row.value]).sort(), [['INPUT', '10'], ['MANUAL', '2']]);
    expectStatus(await post(`/production/orders/${order.id}/start`, { startedAt: '2026-11-21T10:00:00.000Z' }), 200);
    const done = expectStatus(await post(`/production/orders/${order.id}/finish`, {
      finishedAt: '2026-11-21T11:00:00.000Z', items: [{ productId: piece.id, lost: '0' }], inputs: [{ inputId: input.id, used: '20' }],
    }), 200);
    // 20 g at the average of 1, plus 20 g × 0.5 of purchase expense, plus 2 of packaging.
    assert.deepEqual([done.expenseCost, done.totalCost], ['12', '32']);
    assert.equal((await productRow(piece.id)).currentCost.toString(), '16');
    assert.equal((await productRow(input.id)).currentCost.toString(), '1');
    await db.product.update({ where: { id: input.id }, data: { lastPurchaseExpense: 9 } });
    const frozen = expectStatus(await admin('/production/orders'), 200).orders.find(row => row.id === order.id);
    assert.equal(frozen.expenses.find(row => row.source === 'INPUT').value, '10');
  });

  await t.test('ordem planejada é editável e troca o insumo pelo consumo da placa', async () => {
    const typed = async (name, typeId, unitId = unit.id) => {
      const product = await createProduct(name, unitId);
      expectStatus(await admin('/catalog/products/' + product.id, { method: 'PATCH', body: { name, typeId: '00000000-0000-4000-8000-00000000000' + typeId } }), 200);
      return product;
    };
    const original = await typed('EDITA-PLA', 2);
    const substitute = await typed('EDITA-PETG', 2);
    const piece = await typed('EDITA-PECA', 3);
    const other = await typed('EDITA-OUTRA', 3);
    const notInput = await createProduct('EDITA-COMUM', unit.id);
    expectStatus(await movement(original.id, unit.id, 'PURCHASE', '100', '1'), 201);
    expectStatus(await movement(substitute.id, unit.id, 'PURCHASE', '15', '2'), 201);
    for (const product of [piece, other]) {
      expectStatus(await admin(`/catalog/products/${product.id}/recipe`, { method: 'PUT', body: { wastePercent: '0', inputs: [{ inputId: original.id, unitId: unit.id, quantity: '10' }] } }), 200);
    }
    const printer = expectStatus(await post('/production/printers', { name: sku('EDITA-IMPRESSORA'), powerWatts: '100', hourlyCost: '0' }), 201);
    const started = '2026-11-21T10:00:00.000Z';
    const plate = (plannedStart = started, extra = {}) => ({ printerId: printer.id, minutes: 60, plannedStart, ...extra });
    const plan = { slots: [plate()] };
    const order = expectStatus(await post('/production/orders', { ...plan, items: [{ productId: piece.id, quantity: '2', salePrice: '50' }] }), 201);
    assert.deepEqual(order.slots.map(slot => [slot.status, slot.inputs.map(row => [row.inputId, row.quantity])]), [['SCHEDULED', [[original.id, '20']]]]);
    const edit = (body, client = admin) => client('/production/orders/' + order.id, { method: 'PATCH', body: { ...plan, items: [{ productId: piece.id, quantity: '2' }], ...body } });
    const consume = (inputId, quantity, extra = {}) => ({ slots: [plate(started, { inputs: [{ productId: piece.id, inputId, quantity }], ...extra })] });

    expectStatus(await edit(consume(notInput.id, '20')), 409);
    expectStatus(await edit(consume(piece.id, '20')), 409);
    const reader = await session('EDITA-LEITURA', ['production:view']);
    expectStatus(await edit(consume(substitute.id, '20'), reader), 403);
    const unrelated = await session('EDITA-SEM', ['stock:operate']);
    expectStatus(await edit(consume(substitute.id, '20'), unrelated), 403);

    // The plate's consumption replaces the recipe: 20 g of the substitute, on a 90-minute plate.
    const swapped = expectStatus(await edit(consume(substitute.id, '20', { minutes: 90 })), 200);
    assert.deepEqual([swapped.inputs.map(row => [row.inputId, row.planned]), swapped.estimatedMinutes], [[[substitute.id, '20']], 90]);
    assert.equal(swapped.items[0].salePrice, '50');
    const listed = expectStatus(await admin('/production/orders'), 200).orders.find(row => row.id === order.id);
    assert.equal(listed.budget.materialCost, '40');

    // 20 g of the substitute with only 15 g in stock: the plan is saved, but the print cannot start.
    expectStatus(await post(`/production/orders/${order.id}/start`, { startedAt: started }), 409);
    assert.equal((await productRow(substitute.id)).quantity.toString(), '15');
    const fitted = expectStatus(await edit(consume(substitute.id, '15')), 200);
    assert.equal(fitted.inputs[0].planned, '15');

    const operator = await session('EDITA-OPERA', ['production:operate']);
    const kept = expectStatus(await edit({ items: [{ productId: piece.id, quantity: '2', marginPercent: '90' }] }, operator), 200);
    assert.equal(kept.items[0].marginPercent, undefined);
    assert.equal((await db.productionItem.findFirst({ where: { orderId: order.id } })).marginPercent, null);

    // A plate may mix products, each with its own consumption or its recipe.
    const grown = expectStatus(await edit({ items: [{ productId: piece.id, quantity: '1' }, { productId: other.id, quantity: '1' }] }), 200);
    assert.deepEqual(grown.inputs.map(row => [row.inputId, row.planned]), [[original.id, '20']]);
    expectStatus(await edit({ items: [{ productId: piece.id, quantity: '1' }], ...consume(substitute.id, '10') }), 200);
    expectStatus(await post(`/production/orders/${order.id}/start`, { startedAt: started }), 200);
    expectStatus(await edit({}), 409);

    // The default list follows the start date, whatever the order number, and the real start replaces the planned one.
    const items = [{ productId: other.id, quantity: '1' }];
    const later = expectStatus(await post('/production/orders', { slots: [plate('2099-01-02T10:00:00.000Z')], items }), 201);
    const earlier = expectStatus(await post('/production/orders', { slots: [plate('2099-01-01T10:00:00.000Z')], items }), 201);
    const positions = async query => {
      const ids = expectStatus(await admin('/production/orders' + query), 200).orders.map(row => row.id);
      return [order.id, earlier.id, later.id].map(id => ids.indexOf(id));
    };
    const [startedRow, earlierRow, laterRow] = await positions('');
    assert.ok(laterRow >= 0 && laterRow < earlierRow && earlierRow < startedRow);
    const [startedAsc, earlierAsc, laterAsc] = await positions('?sort=start:asc');
    assert.ok(startedAsc >= 0 && startedAsc < earlierAsc && earlierAsc < laterAsc);

    // The same printer cannot hold two prints at once, on create, on edit or in a race.
    const book = plannedStart => post('/production/orders', { slots: [plate(plannedStart)], items });
    expectStatus(await book('2099-01-02T10:30:00.000Z'), 409);
    expectStatus(await book('2099-01-02T11:00:00.000Z'), 201);
    const moveEarlier = plannedStart => admin('/production/orders/' + earlier.id, { method: 'PATCH', body: { slots: [plate(plannedStart)], items } });
    expectStatus(await moveEarlier('2099-01-02T09:30:00.000Z'), 409);
    expectStatus(await moveEarlier('2099-01-01T10:00:00.000Z'), 200);
    const race = await Promise.all([book('2099-01-05T10:00:00.000Z'), book('2099-01-05T10:00:00.000Z')]);
    assert.deepEqual(race.map(response => response.status).sort(), [201, 409]);

    // The agenda needs production:view and shows only numbers and times.
    const window = { printerId: printer.id, from: '2099-01-02T00:00:00.000Z', to: '2099-01-03T00:00:00.000Z' };
    const agenda = (client, values = {}) => client('/production/orders/schedule?' + new URLSearchParams({ ...window, ...values }));
    expectStatus(await agenda(unrelated), 403);
    const { busy } = expectStatus(await agenda(reader), 200);
    assert.deepEqual(busy.map(row => [row.start, row.end]), [
      ['2099-01-02T10:00:00.000Z', '2099-01-02T11:00:00.000Z'], ['2099-01-02T11:00:00.000Z', '2099-01-02T12:00:00.000Z'],
    ]);
    assert.equal(busy[0].number, later.number);
    assert.deepEqual(Object.keys(busy[0]).sort(), ['end', 'number', 'start']);
    const editing = expectStatus(await agenda(reader, { ignoreOrderId: later.id }), 200).busy;
    assert.equal(editing.some(row => row.number === later.number), false);
    expectStatus(await agenda(admin, { to: window.from }), 400);
    expectStatus(await agenda(admin, { to: '2099-06-01T00:00:00.000Z' }), 400);

    // Filters combine, and the total follows them so the pagination stays right.
    const filtered = async values => expectStatus(await admin('/production/orders?' + new URLSearchParams({ printerId: printer.id, ...values })), 200);
    const running = await filtered({ status: 'PRINTING' });
    assert.deepEqual([running.orders.map(row => row.id), running.total], [[order.id], 1]);
    const firstDay = await filtered({ from: '2099-01-01', to: '2099-01-01' });
    assert.deepEqual([firstDay.orders.map(row => row.id), firstDay.total], [[earlier.id], 1]);
    assert.equal((await filtered({ status: 'DONE' })).total, 0);
    // Several values in one filter match any of them.
    assert.deepEqual((await filtered({ status: 'PRINTING,DONE' })).orders.map(row => row.id), [order.id]);
    assert.equal((await filtered({ status: 'PLANNED,PRINTING' })).total, (await filtered({ status: 'PLANNED' })).total + 1);
    assert.equal((await filtered({ status: '', from: '', to: '' })).total, 5);
    assert.ok(running.filterPrinters.some(row => row.id === printer.id));
    expectStatus(await admin('/production/orders?status=OUTRA'), 400);
    expectStatus(await admin('/production/orders?from=2099-01-02&to=2099-01-01'), 400);

    // The search finds an order by SKU, by product name without accents, or by its number.
    const found = async search => (await filtered({ search })).orders.map(row => row.id);
    assert.deepEqual(await found(piece.sku.toLowerCase()), [order.id]);
    const accentedName = 'Ação ' + sku('BUSCA');
    await db.product.update({ where: { id: piece.id }, data: { name: accentedName } });
    assert.deepEqual(await found(accentedName.replace('Ação', 'acao')), [order.id]);
    // Plain digits may also match a SKU, while the # asks for the number alone.
    assert.ok((await found(String(later.number))).includes(later.id));
    assert.deepEqual(await found('#' + earlier.number), [earlier.id]);
    assert.deepEqual(await found('%'), []);
    assert.deepEqual((await filtered({ search: piece.sku, status: 'PLANNED' })).orders, []);
    expectStatus(await admin('/production/orders?search=' + 'x'.repeat(121)), 400);
  });

  await t.test('correção técnica compensa por diferença e preserva o histórico', async () => {
    const typed = async (name, typeId) => {
      const product = await createProduct(name, unit.id);
      expectStatus(await admin('/catalog/products/' + product.id, { method: 'PATCH', body: { name, typeId: '00000000-0000-4000-8000-00000000000' + typeId } }), 200);
      return product;
    };
    const input = await typed('CORRIGE-INSUMO', 2);
    const piece = await typed('CORRIGE-PECA', 3);
    expectStatus(await movement(input.id, unit.id, 'PURCHASE', '120', '1'), 201);
    expectStatus(await admin(`/catalog/products/${piece.id}/recipe`, { method: 'PUT', body: { wastePercent: '0', inputs: [{ inputId: input.id, unitId: unit.id, quantity: '10' }] } }), 200);
    const printer = expectStatus(await post('/production/printers', { name: sku('CORRIGE-IMPRESSORA'), powerWatts: '100', hourlyCost: '0' }), 201);
    await db.productionSettings.update({ where: { id: 'default' }, data: { energyRate: 0 } });
    const started = '2026-11-21T10:00:00.000Z';
    let day = 0;
    const freeSlot = () => new Date(Date.UTC(2099, 2, ++day, 10)).toISOString();
    const plate = () => ({ printerId: printer.id, minutes: 60, plannedStart: freeSlot() });
    // The order gets all its pieces approved; `lost` more came off the plate and were discarded.
    const produce = async (quantity, lost, salePrice) => {
      const order = expectStatus(await post('/production/orders', {
        slots: [plate()], items: [{ productId: piece.id, quantity, ...(salePrice ? { salePrice } : {}) }],
      }), 201);
      expectStatus(await post(`/production/orders/${order.id}/start`, { startedAt: started }), 200);
      return expectStatus(await post(`/production/orders/${order.id}/finish`, {
        finishedAt: '2026-11-21T11:00:00.000Z', items: [{ productId: piece.id, produced: String(Number(quantity) + Number(lost)), approved: quantity }],
        inputs: [{ inputId: input.id, used: String(Number(quantity) * 10) }],
      }), 200);
    };
    const order = await produce('10', '0');
    assert.equal((await productRow(piece.id)).currentCost.toString(), '10');
    expectStatus(await movement(piece.id, unit.id, 'OUT', '4'), 201);
    expectStatus(await movement(input.id, unit.id, 'PURCHASE', '180', '3'), 201);
    assert.equal((await productRow(input.id)).currentCost.toString(), '2.8');
    const original = await db.movement.findMany({ where: { OR: [{ productionOrderId: order.id }, { productId: piece.id, kind: 'OUT' }] }, orderBy: { id: 'asc' } });

    const path = `/production/orders/${order.id}/correction`;
    const more = { reason: 'Pesagem refeita', inputs: [{ inputId: input.id, used: '120' }] };
    const noCosts = value => assert.doesNotMatch(JSON.stringify(value), /cost|energyRate|powerWatts|balance|averages/i);
    for (const [name, permissions] of [['COR-SEM', ['stock:operate']], ['COR-LE', ['production:view']], ['COR-OPERA', ['production:operate', 'stock:operate']], ['COR-SO', ['production:correct']]]) {
      const client = await session(name, permissions);
      expectStatus(await client(path + '/preview', { method: 'POST', body: more }), 403);
      expectStatus(await client(path, { method: 'POST', body: { ...more, expectedRevision: 0, stock: [] } }), 403);
    }
    const corrector = await session('COR-CORRIGE', ['production:view', 'production:correct']);
    const hidden = expectStatus(await corrector(path + '/preview', { method: 'POST', body: more }), 200);
    noCosts(hidden);
    expectStatus(await corrector(path + '/preview', { method: 'POST', body: { ...more, hourlyCost: '1' } }), 403);
    expectStatus(await post(path + '/preview', { inputs: more.inputs }), 400);
    expectStatus(await post(path + '/preview', { reason: 'Sem mudança' }), 400);
    const planned = expectStatus(await post(`/production/orders`, { slots: [plate()], items: [{ productId: piece.id, quantity: '1' }] }), 201);
    expectStatus(await post(`/production/orders/${planned.id}/correction/preview`, more), 409);

    // Partial balance: 20 g more at the average of 2.8 raises the piece from 10 to 15.6, and only the 6 still in stock reach the average.
    const preview = expectStatus(await post(path + '/preview', more), 200);
    assert.deepEqual([preview.costInStock, preview.costIssued, preview.averages[0].after], ['33.6', '22.4', '15.6']);
    assert.equal((await productRow(input.id)).quantity.toString(), '200');
    const confirm = (plan, body, client = admin) => client(path, { method: 'POST', body: { ...body, expectedRevision: plan.revision, stock: plan.stock } });
    const first = expectStatus(await confirm(preview, more, corrector), 200);
    noCosts(first);
    assert.equal(first.revision, 1);
    expectStatus(await confirm(preview, { ...more, inputs: [{ inputId: input.id, used: '125' }] }), 409);
    let stockedPiece = await productRow(piece.id);
    assert.deepEqual([stockedPiece.quantity.toString(), stockedPiece.currentCost.toString()], ['6', '15.6']);
    const stockedInput = await productRow(input.id);
    assert.deepEqual([stockedInput.quantity.toString(), stockedInput.currentCost.toString()], ['180', '2.8']);
    const untouched = await db.movement.findMany({ where: { id: { in: original.map(row => row.id) } }, orderBy: { id: 'asc' } });
    assert.deepEqual(JSON.parse(JSON.stringify(untouched)), JSON.parse(JSON.stringify(original)));
    const adjust = await db.movement.findFirst({ where: { productionOrderId: order.id, kind: 'PRODUCTION_ADJUST_OUT' } });
    assert.deepEqual([adjust.quantity.toString(), adjust.unitCost.toString()], ['-20', '2.8']);

    // Reserved balance cannot pay for extra consumption.
    const reserving = expectStatus(await post('/production/orders', { slots: [plate()], items: [{ productId: piece.id, quantity: '17' }] }), 201);
    expectStatus(await post(`/production/orders/${reserving.id}/start`, { startedAt: started }), 200);
    expectStatus(await post(path + '/preview', { reason: 'Mais insumo', inputs: [{ inputId: input.id, used: '140' }] }), 409);
    expectStatus(await post(`/production/orders/${reserving.id}/cancel`, {}), 200);
    expectStatus(await post(path + '/preview', { reason: 'Demais', inputs: [{ inputId: input.id, used: '100000' }] }), 409);

    // Zero balance: the difference stays on the revision and the average does not move.
    expectStatus(await movement(piece.id, unit.id, 'OUT', '6'), 201);
    expectStatus(await post(path + '/preview', { reason: 'Peças a menos', items: [{ productId: piece.id, lost: '1' }] }), 409);
    const machine = { reason: 'Custo da máquina', hourlyCost: '10' };
    const zero = expectStatus(await post(path + '/preview', machine), 200);
    assert.deepEqual([zero.costInStock, zero.costIssued, zero.averages], ['0', '10', []]);
    const second = expectStatus(await confirm(zero, machine), 200);
    assert.deepEqual([second.revision, second.totalCost, second.machineCost], [2, '166', '10']);
    stockedPiece = await productRow(piece.id);
    assert.deepEqual([stockedPiece.quantity.toString(), stockedPiece.currentCost.toString()], ['0', '15.6']);

    // Two simultaneous corrections from the same preview: exactly one goes through.
    const back = { reason: 'Sobrou filamento', inputs: [{ inputId: input.id, used: '110' }] };
    const race = expectStatus(await post(path + '/preview', back), 200);
    const results = await Promise.all([confirm(race, back), confirm(race, back)]);
    assert.deepEqual(results.map(row => row.status).sort(), [200, 409]);
    assert.equal((await productRow(input.id)).quantity.toString(), '190');
    assert.equal(await db.productionRevision.count({ where: { orderId: order.id } }), 3);

    const history = expectStatus(await corrector(`/production/orders/${order.id}/revisions`), 200);
    assert.deepEqual(history.map(row => row.number), [3, 2, 1]);
    assert.equal(history[2].reason, 'Pesagem refeita');
    noCosts(history);
    const full = expectStatus(await admin(`/production/orders/${order.id}/revisions`), 200);
    assert.deepEqual([full[2].costInStock, full[2].costIssued, full[2].after['Custo total']], ['33.6', '22.4', '156']);
    const audit = await waitForAuditEvent({ action: 'Corrigir ordem de produção concluída' }, row => row.details?.context?.Motivo === 'Pesagem refeita');
    assert.deepEqual([audit.details.before['Custo total'], audit.details.after['Custo total']], ['100', '156']);

    // Recovered pieces enter at the new cost, and the sale follows the good pieces.
    const lossy = await produce('2', '1', '50');
    assert.equal(lossy.sale.values.total, '100');
    const fixed = { reason: 'Peça aproveitada', items: [{ productId: piece.id, lost: '0' }] };
    const recovered = expectStatus(await admin(`/production/orders/${lossy.id}/correction/preview`, { method: 'POST', body: fixed }), 200);
    const updated = expectStatus(await admin(`/production/orders/${lossy.id}/correction`, { method: 'POST', body: { ...fixed, expectedRevision: recovered.revision, stock: recovered.stock } }), 200);
    assert.deepEqual([updated.items[0].good, updated.sale.values.total], ['3', '150']);
    assert.equal((await productRow(piece.id)).quantity.toString(), '3');
  });

  await t.test('famílias e unidades só mudam o que não afeta o histórico', async () => {
    const id = 'M' + Date.now();
    const patch = (path, body) => admin(path, { method: 'PATCH', body });
    const remove = path => admin(path, { method: 'DELETE' });
    const family = expectStatus(await post('/catalog/families', { name: 'Família ' + id, baseSymbol: id + 'b' }), 201);
    const base = family.units[0];
    const box = expectStatus(await post('/catalog/units', { familyId: family.id, symbol: id + 'c', factor: '12' }), 201);
    const spare = expectStatus(await post('/catalog/units', { familyId: family.id, symbol: id + 'd', factor: '6' }), 201);

    expectStatus(await patch('/catalog/families/' + family.id, { name: 'Renomeada ' + id }), 200);
    expectStatus(await patch('/catalog/units/' + base.id, { symbol: base.symbol, factor: '2' }), 409);
    assert.equal(expectStatus(await patch('/catalog/units/' + spare.id, { symbol: spare.symbol, factor: '24' }), 200).factor, '24');
    expectStatus(await remove('/catalog/units/' + base.id), 409);
    expectStatus(await remove('/catalog/units/' + spare.id), 200);

    const product = await createProduct('MEDIDA', base.id);
    expectStatus(await remove('/catalog/families/' + family.id), 409);
    expectStatus(await movement(product.id, box.id, 'PURCHASE', '1', '24'), 201);
    assert.equal((await productRow(product.id)).quantity.toString(), '12');
    expectStatus(await patch('/catalog/units/' + box.id, { symbol: box.symbol, factor: '10' }), 409);
    expectStatus(await remove('/catalog/units/' + box.id), 409);
    expectStatus(await patch('/catalog/units/' + box.id, { symbol: id + 'x', factor: '12' }), 200);
    const listed = expectStatus(await admin('/catalog/registrations'), 200).units.find(row => row.id === box.id);
    assert.ok(listed.factorBlock);
    assert.ok(listed.deleteBlock);

    const empty = expectStatus(await post('/catalog/families', { name: 'Vazia ' + id, baseSymbol: id + 'v' }), 201);
    expectStatus(await post('/catalog/units', { familyId: empty.id, symbol: id + 'w', factor: '5' }), 201);
    expectStatus(await remove('/catalog/families/' + empty.id), 200);
    assert.equal(await db.unit.count({ where: { familyId: empty.id } }), 0);
  });

  await t.test('entrada manual de produto fabricado exige ciência de que não baixa insumos', async () => {
    const product = await createProduct('ENTRADA-FABRICADO', unit.id);
    expectStatus(await admin('/catalog/products/' + product.id, {
      method: 'PATCH', body: { name: 'Fabricado', typeId: '00000000-0000-4000-8000-000000000003' },
    }), 200);
    const entry = extra => post('/purchases', { purchaseDate: '2026-01-01', items: [{ productId: product.id, unitId: unit.id, quantity: '2', totalCost: '10' }], ...extra });
    expectStatus(await entry(), 409);
    assert.equal((await productRow(product.id)).quantity.toString(), '0');
    expectStatus(await entry({ acknowledgeNoInputs: true }), 201);
    assert.equal((await productRow(product.id)).quantity.toString(), '2');
    expectStatus(await movement(product.id, unit.id, 'OUT', '1'), 201);
  });

  await t.test('inativação exige saldo zerado, bloqueia movimentações e preserva o histórico', async () => {
    const product = await createProduct('INATIVO', unit.id);
    expectStatus(await movement(product.id, unit.id, 'PURCHASE', '2', '3'), 201);
    const kit = expectStatus(await post('/catalog/kits', {
      sku: sku('KIT-INATIVO'), name: 'Kit para inativar', components: [{ productId: product.id, quantity: '1', unitId: unit.id }],
    }), 201);
    const status = (kind, id, active) => post(`/catalog/${kind}/${id}/status`, { active });

    expectStatus(await status('products', product.id, false), 409);
    expectStatus(await movement(product.id, unit.id, 'OUT', '2'), 201);
    expectStatus(await status('products', product.id, false), 409);
    expectStatus(await status('kits', kit.id, false), 200);
    expectStatus(await post(`/stock/kits/${kit.id}/out`, { quantity: '1', reason: 'Kit inativo' }), 409);
    expectStatus(await status('products', product.id, false), 200);

    expectStatus(await movement(product.id, unit.id, 'PURCHASE', '1', '3'), 409);
    expectStatus(await status('kits', kit.id, true), 409);
    const stock = expectStatus(await admin('/stock'), 200);
    assert.equal(stock.products.some(row => row.id === product.id), false);
    // The API values each product and sums the stock with exact decimals.
    const { Prisma } = require('@prisma/client');
    for (const row of stock.products) {
      const value = new Prisma.Decimal(row.quantity).times(row.currentCost ?? 0).toDecimalPlaces(12);
      assert.ok(new Prisma.Decimal(row.value).eq(value), row.sku + ': ' + row.value + ' ≠ ' + value.toFixed());
    }
    const expected = stock.products.reduce((sum, row) => sum.plus(row.value), new Prisma.Decimal(0));
    assert.equal(new Prisma.Decimal(stock.totalValue).toFixed(), expected.toFixed());
    const catalog = expectStatus(await admin('/catalog'), 200);
    assert.equal(catalog.products.find(row => row.id === product.id).active, false);
    assert.equal((await productMovements(product.id, 'OUT')).length, 1);
    const audit = expectStatus(await admin('/audit?' + new URLSearchParams({ action: 'Alterar situação do produto' })), 200);
    assert.ok(audit.events.some(event => event.targetId === product.id && event.details?.after?.['Situação'] === 'Inativo'));

    expectStatus(await status('products', product.id, true), 200);
    expectStatus(await movement(product.id, unit.id, 'PURCHASE', '1', '3'), 201);
  });

  await t.test('integração bancária: somente administradores, sem expor segredos', async () => {
    const { makeCertificate } = require('./certificates.cjs');
    const pair = makeCertificate('Empresa HTTP');
    const secret = 'segredo-http-' + run;
    const form = () => {
      const data = new FormData();
      for (const [key, value] of Object.entries({ environment: 'sandbox', clientId: 'cliente-' + run, secret, account: '1234' })) data.append(key, value);
      data.append('certificate', new Blob([pair.certificate]), 'cert.crt');
      data.append('privateKey', new Blob([pair.privateKey]), 'key.key');
      return data;
    };
    const saved = expectStatus(await admin('/finance/connection', { method: 'POST', body: form() }), 200);
    assert.equal(saved.configured, true);
    assert.equal(saved.certificate.subject, 'Empresa HTTP');
    const described = expectStatus(await admin('/finance/connection'), 200);
    for (const text of [JSON.stringify(saved), JSON.stringify(described)]) {
      assert.equal(text.includes(secret), false);
      assert.equal(text.includes('PRIVATE KEY'), false);
    }
    const stored = await db.bankConnection.findUniqueOrThrow({ where: { provider: 'inter' } });
    assert.match(stored.secret, /^v1:/);
    assert.equal(stored.secret.includes(secret), false);
    const audit = expectStatus(await admin('/audit?' + new URLSearchParams({ action: 'Alterar integração bancária' })), 200);
    assert.ok(audit.events.length);
    const trail = JSON.stringify(audit);
    assert.equal(trail.includes(secret), false);
    assert.equal(trail.includes('PRIVATE KEY'), false);
    assert.equal(trail.includes('BEGIN CERTIFICATE'), false);

    // Someone who operates the finance module still cannot see or change the integration.
    const email = run.toLowerCase() + '-financeiro@example.com';
    await db.user.create({
      data: {
        email, name: 'Pessoa do financeiro', passwordHash: await hashPassword(password),
        profile: { create: { name: sku('FINANCEIRO'), permissions: ['finance:operate'] } },
      },
    });
    const session = await request('/access/login', { method: 'POST', headers: { 'x-forwarded-for': '203.0.113.200' }, body: { email, password } });
    expectStatus(session, 200);
    const finance = (path, options = {}) => request(path, { ...options, cookie: session.cookie });
    expectStatus(await finance('/finance/connection'), 403);
    expectStatus(await finance('/finance/connection', { method: 'POST', body: form() }), 403);
    expectStatus(await finance('/finance/connection/test', { method: 'POST', body: {} }), 403);
  });

  await t.test('a limpeza remove somente prévias antigas não confirmadas', async () => {
    const { PreviewCleanup } = require('../dist/api/stock/stock.js');
    const { id: userId } = await db.user.findUniqueOrThrow({ where: { email: adminEmail } });
    const old = new Date(Date.now() - 8 * 24 * 60 * 60 * 1000);
    const batch = data => db.inventoryBatch.create({ data: { userId, ...data } });
    const abandoned = await batch({ createdAt: old });
    const confirmed = await batch({ createdAt: old, confirmedAt: old });
    const recent = await batch({});
    const oldImport = await db.initialImport.create({ data: { userId, data: [], createdAt: old } });
    await app.get(PreviewCleanup).removeExpired();
    const kept = await db.inventoryBatch.findMany({ where: { id: { in: [abandoned.id, confirmed.id, recent.id] } } });
    assert.deepEqual(kept.map(row => row.id).sort(), [confirmed.id, recent.id].sort());
    assert.equal(await db.initialImport.findUnique({ where: { id: oldImport.id } }), null);
  });

  await t.test('a planilha inválida não grava produtos e a confirmação da carga é idempotente', async () => {
    const workbook = await loadTemplate('/stock/initial/template');
    const first = sku('IMPORTADO-1');
    const second = sku('IMPORTADO-2');
    const sheet = workbook.worksheets[0];
    assert.deepEqual(sheet.getRow(1).values.slice(1, 8), ['SKU', 'Nome', 'Tipo', 'Unidade', 'Quantidade', 'Custo total', 'Perda (%)']);
    sheet.getRow(2).values = [first, 'Produto por unidade', '', unit.symbol, '4', '60.00'];
    sheet.getRow(3).values = [second, 'Produto por peso', '', sku('UNIDADE-INVALIDA'), '2.5', '30.00'];

    const upload = () => uploadWorkbook('/stock/initial/preview', workbook);
    const products = () => db.product.findMany({ where: { sku: { in: [first, second] } }, orderBy: { sku: 'asc' } });
    expectStatus(await upload(), 400);
    assert.equal((await products()).length, 0);
    sheet.getCell('D3').value = kilogram.symbol;
    const batch = expectStatus(await upload(), 201);
    assert.equal((await products()).length, 0);

    const confirm = () => post(`/stock/initial/${batch.id}/confirm`);
    expectStatus(await confirm(), [200, 201]);
    expectStatus(await confirm(), [200, 201]);
    const imported = await products();
    assert.deepEqual(imported.map(product => [product.sku, product.quantity.toString(), product.currentCost.toString()]), [
      [first, '4', '15'], [second, '2500', '0.012'],
    ]);
    assert.equal(await db.movement.count({ where: { kind: 'INITIAL', productId: { in: imported.map(product => product.id) } } }), 2);
  });

  await t.test('a carga grava cadastro e medidas de forma atômica e aceita o arquivo antigo', async () => {
    const fill = (sheet, line, values) => sheet.getRow(1).eachCell((cell, column) => {
      if (cell.text in values) sheet.getCell(line, column).value = values[cell.text];
    });
    const workbook = await loadTemplate('/stock/initial/template');
    const sheet = workbook.getWorksheet('Carga inicial');
    const [first, second] = [sku('CADASTRO-1'), sku('CADASTRO-2')];
    fill(sheet, 2, {
      SKU: first, Nome: 'Com cadastro', Unidade: unit.symbol, Quantidade: '2', 'Custo total': '120', 'Estoque mínimo': '1', 'Margem (%)': '40',
      'Preço de venda': '100', 'Comprimento (mm)': '12.5', 'URL de compra': 'https://loja.example/a',
    });
    fill(sheet, 3, { SKU: second, Nome: 'Com erro', Unidade: unit.symbol, Quantidade: '0', 'Margem (%)': '100' });
    fill(workbook.getWorksheet('Medidas'), 2, { SKU: first, Nome: 'Passo', Valor: '0.4', Unidade: 'mm' });
    const stored = () => db.product.count({ where: { sku: { in: [first, second] } } });
    expectStatus(await uploadWorkbook('/stock/initial/preview', workbook), 400);
    assert.equal(await stored(), 0);

    fill(sheet, 3, { 'Margem (%)': '10' });
    const batch = expectStatus(await uploadWorkbook('/stock/initial/preview', workbook), 201);
    assert.equal(batch.rows[0].marginPercent, '40');
    assert.deepEqual(batch.measures.map(row => [row.sku, row.value]), [[first, '0.4']]);

    // A conflict in the second row at confirmation also keeps the first one out.
    const blocker = expectStatus(await post('/catalog/products', { sku: second, name: 'Bloqueio', unitId: unit.id }), 201);
    expectStatus(await post(`/stock/initial/${batch.id}/confirm`), 409);
    assert.equal(await db.product.count({ where: { sku: first } }), 0);
    expectStatus(await admin('/catalog/products/' + blocker.id, { method: 'DELETE' }), 200);

    expectStatus(await post(`/stock/initial/${batch.id}/confirm`), [200, 201]);
    const product = await db.product.findUniqueOrThrow({ where: { sku: first }, include: { measures: true } });
    assert.deepEqual([product.minStock, product.marginPercent, product.salePrice, product.lengthMm, product.currentCost].map(value => value.toString()), ['1', '40', '100', '12.5', '60']);
    assert.equal(product.purchaseUrl, 'https://loja.example/a');
    assert.deepEqual(product.measures.map(row => [row.name, row.value.toString(), row.unit]), [['Passo', '0.4', 'mm']]);

    const legacy = new Workbook();
    const legacySku = sku('CADASTRO-ANTIGO');
    legacy.addWorksheet('Carga inicial').addRows([['SKU', 'Nome', 'Unidade', 'Quantidade', 'Custo'], [legacySku, 'Antigo', unit.symbol, '2', '15']]);
    const oldBatch = expectStatus(await uploadWorkbook('/stock/initial/preview', legacy), 201);
    expectStatus(await post(`/stock/initial/${oldBatch.id}/confirm`), [200, 201]);
    const old = await db.product.findUniqueOrThrow({ where: { sku: legacySku } });
    assert.deepEqual([old.quantity.toString(), old.currentCost.toString(), old.marginPercent, old.purchaseUrl], ['2', '15', null, null]);
  });

  await t.test('a carga inicial cadastra tipos, perda e ficha técnica de forma atômica', async () => {
    const workbook = await loadTemplate('/stock/initial/template');
    const [sheet, recipes] = [workbook.getWorksheet('Carga inicial'), workbook.getWorksheet('Ficha técnica')];
    const filament = sku('CARGA-PLA');
    const printed = sku('CARGA-PECA');
    sheet.getRow(2).values = [filament, 'PLA da carga', 'Filamento', kilogram.symbol, '3', '300'];
    sheet.getRow(3).values = [printed, 'Peça da carga', 'Produto normal', unit.symbol, '0', '', '5'];
    recipes.getRow(2).values = [printed, filament, '120', gram.symbol];
    const packing = sku('CARGA-EMBALAGEM');
    workbook.getWorksheet('Custos').getRow(2).values = [packing, 'Percentual', 'Venda', '6'];
    // The piece takes its print time, printer and a cost of this same batch, and the margin must leave room for it.
    const loadPrinter = expectStatus(await post('/production/printers', { name: sku('CARGA-IMPRESSORA'), powerWatts: '100', hourlyCost: '1' }), 201);
    const column = header => sheet.getRow(1).values.indexOf(header);
    sheet.getCell(3, column('Tempo por peça (min)')).value = '30';
    sheet.getCell(3, column('Impressora')).value = loadPrinter.name;
    sheet.getCell(3, column('Custos vinculados')).value = packing;
    sheet.getCell(3, column('Margem (%)')).value = '95';
    const upload = () => uploadWorkbook('/stock/initial/preview', workbook);
    const stored = () => db.product.count({ where: { sku: { in: [filament, printed] } } });
    // Costs are registrations, so loading them also needs registrations:operate.
    const loader = await session('CARGA-SEM-CUSTOS', ['catalog:operate', 'stock:operate']);
    expectStatus(await uploadWorkbook('/stock/initial/preview', workbook, loader), 403);

    expectStatus(await upload(), 400);
    sheet.getCell('C3').value = 'Impresso 3D';
    recipes.getCell('B2').value = printed;
    expectStatus(await upload(), 400);
    recipes.getCell('B2').value = filament;
    expectStatus(await upload(), 400);
    sheet.getCell(3, column('Margem (%)')).value = '30';
    const batch = expectStatus(await upload(), 201);
    assert.equal(batch.rows[0].declaredCost, '100');
    assert.equal(batch.rows[1].typeName, 'Impresso 3D');
    assert.deepEqual(batch.costs, [{ name: packing, mode: 'PERCENT', base: 'SALE', value: '6', active: true }]);
    assert.equal(await stored(), 0);
    assert.equal(await db.costItem.count({ where: { name: packing } }), 0);

    expectStatus(await post(`/stock/initial/${batch.id}/confirm`), [200, 201]);
    const cost = await db.costItem.findUniqueOrThrow({ where: { name: packing } });
    assert.deepEqual([cost.mode, cost.base, cost.value.toString(), cost.active], ['PERCENT', 'SALE', '6', true]);
    const [input, product] = await Promise.all([
      db.product.findUniqueOrThrow({ where: { sku: filament } }),
      db.product.findUniqueOrThrow({ where: { sku: printed }, include: { recipe: true, costs: true } }),
    ]);
    assert.deepEqual([product.printMinutes.toString(), product.printerId, product.costs.map(row => row.costItemId)], ['30', loadPrinter.id, [cost.id]]);
    assert.equal(input.quantity.toString(), '3000');
    assert.equal(input.currentCost.toString(), '0.1');
    assert.equal(product.wastePercent.toString(), '5');
    assert.deepEqual(product.recipe.map(row => [row.inputId, row.quantity.toString()]), [[input.id, '120']]);
  });

  await t.test('arquivos do produto respeitam permissão, nome, tipo e exclusão', async () => {
    const family = await createFamily('ARQUIVOS', sku('ARQ'));
    const product = await createProduct('COM-ARQUIVO', family.units[0].id);
    const path = '/catalog/products/' + product.id + '/files';
    const form = (bytes, name, type = 'application/pdf') => {
      const body = new FormData();
      body.append('file', new Blob([bytes], { type }), name);
      return body;
    };
    const stored = () => readdirSync(fileRoot, { recursive: true, withFileTypes: true })
      .filter(entry => entry.isFile()).map(entry => join(entry.parentPath, entry.name));
    async function sessionWith(permissions, index) {
      const label = 'ARQ' + index;
      const email = run.toLowerCase() + '-' + label.toLowerCase() + '@example.com';
      await db.user.create({ data: {
        email, name: 'Perfil ' + label, passwordHash: await hashPassword(password),
        profile: { create: { name: sku(label), permissions } },
      } });
      const session = await request('/access/login', { method: 'POST', headers: { 'x-forwarded-for': '192.0.2.' + (index + 1) }, body: { email, password } });
      expectStatus(session, 200);
      const call = (route, options = {}) => request(route, { ...options, cookie: session.cookie });
      call.cookie = session.cookie;
      return call;
    }
    const [none, viewer, operator] = await Promise.all([['stock:view'], ['catalog:view'], ['catalog:operate']].map(sessionWith));

    expectStatus(await request(path), 401);
    expectStatus(await none(path), 403);
    expectStatus(await none(path, { method: 'POST', body: form('x', 'a.pdf') }), 403);
    expectStatus(await viewer(path, { method: 'POST', body: form('x', 'a.pdf') }), 403);
    assert.deepEqual(stored(), [], 'perfil recusado não grava em disco');

    const file = expectStatus(await operator(path, { method: 'POST', body: form('conteudo', 'Peça "final".pdf', 'text/html') }), 201);
    assert.equal(file.originalName, 'Peça _final_.pdf');
    assert.equal('storageKey' in file, false);
    assert.equal(file.sizeBytes, 8);
    const row = await db.storedFile.findUniqueOrThrow({ where: { id: file.id } });
    assert.equal(row.available, true);
    assert.match(row.storageKey, /^[0-9a-f]{2}\/[0-9a-f-]{36}$/);
    assert.equal(stored().length, 1);
    const audit = await waitForAuditEvent({ action: 'Enviar arquivo do produto' }, event => event.targetId === product.id && event.status === 201);
    assert.equal(audit.details.after.Arquivo, 'Peça _final_.pdf');

    const listed = expectStatus(await viewer(path), 200);
    assert.deepEqual(listed.map(item => item.id), [file.id]);
    assert.equal('storageKey' in listed[0], false);
    expectStatus(await none(path + '/' + file.id + '/download'), 403);
    const download = await fetch(baseUrl + '/api' + path + '/' + file.id + '/download', { headers: { cookie: viewer.cookie } });
    assert.equal(download.status, 200);
    assert.equal(download.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(download.headers.get('content-type'), 'application/octet-stream');
    assert.equal(download.headers.get('cache-control'), 'no-store');
    assert.match(download.headers.get('content-disposition'), /^attachment; filename="Peca _final_.pdf"; filename\*=UTF-8''/);
    assert.equal(await download.text(), 'conteudo');

    expectStatus(await operator(path, { method: 'POST', body: form('x', 'setup.exe') }), 415);
    expectStatus(await operator(path, { method: 'POST', body: form('MZ executavel', 'manual.pdf') }), 415);
    expectStatus(await operator(path, { method: 'POST', body: form('', 'vazio.pdf') }), 400);
    expectStatus(await operator('/catalog/products/' + randomUUID() + '/files', { method: 'POST', body: form('x', 'a.pdf') }), 404);
    assert.equal(stored().length, 1, 'envios recusados não deixam temporários');

    const other = await createProduct('SEM-ARQUIVO', family.units[0].id);
    expectStatus(await admin('/catalog/products/' + other.id + '/files/' + file.id + '/download'), 404);
    expectStatus(await admin('/catalog/products/' + other.id + '/files/' + file.id, { method: 'DELETE' }), 404);

    expectStatus(await viewer(path + '/' + file.id, { method: 'DELETE' }), 403);
    expectStatus(await operator(path + '/' + file.id, { method: 'DELETE' }), 200);
    assert.equal(await db.storedFile.count({ where: { id: file.id } }), 0);
    assert.deepEqual(stored(), []);

    const attached = expectStatus(await operator(path, { method: 'POST', body: form('outro', 'b.stl') }), 201);
    expectStatus(await admin('/catalog/products/' + product.id, { method: 'DELETE' }), 200);
    assert.equal(await db.storedFile.count({ where: { id: attached.id } }), 0);
    assert.deepEqual(stored(), [], 'excluir o produto não deixa arquivo órfão');

    const pictured = await createProduct('COM-IMAGEM', family.units[0].id);
    const imagePath = '/catalog/products/' + pictured.id + '/image';
    const png = Buffer.from('89504e470d0a1a0a00', 'hex');
    expectStatus(await viewer(imagePath, { method: 'POST', body: form(png, 'foto.png', 'image/png') }), 403);
    expectStatus(await operator(imagePath, { method: 'POST', body: form('<svg/>', 'foto.svg', 'image/svg+xml') }), 415);
    expectStatus(await operator(imagePath, { method: 'POST', body: form('texto', 'foto.png', 'image/png') }), 415);
    assert.deepEqual(stored(), [], 'imagem recusada não fica no disco');
    const first = expectStatus(await operator(imagePath, { method: 'POST', body: form(png, 'foto.png', 'text/html') }), 201);
    expectStatus(await none(imagePath), 403);
    const shown = await fetch(baseUrl + '/api' + imagePath, { headers: { cookie: viewer.cookie } });
    assert.equal(shown.status, 200);
    assert.equal(shown.headers.get('content-type'), 'image/png');
    assert.equal(shown.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(shown.headers.get('cache-control'), 'no-store');
    assert.deepEqual(Buffer.from(await shown.arrayBuffer()), png);
    const listedImage = expectStatus(await viewer('/catalog'), 200).products.find(row => row.id === pictured.id);
    assert.equal(listedImage.imageFileId, first.id);
    // The stock serves the same picture under its own permission, so its thumbnail does not need catalog:view.
    assert.equal(expectStatus(await admin('/stock'), 200).products.find(row => row.id === pictured.id).imageFileId, first.id);
    expectStatus(await viewer('/stock/products/' + pictured.id + '/image'), 403);
    assert.equal((await fetch(baseUrl + '/api/stock/products/' + pictured.id + '/image', { headers: { cookie: none.cookie } })).status, 200);
    const second = expectStatus(await operator(imagePath, { method: 'POST', body: form(png, 'nova.png', 'image/png') }), 201);
    assert.equal(await db.storedFile.count({ where: { id: first.id } }), 0, 'a imagem trocada sai do banco');
    assert.equal(stored().length, 1, 'a imagem trocada sai do disco');
    expectStatus(await viewer(imagePath, { method: 'DELETE' }), 403);
    expectStatus(await operator(imagePath, { method: 'DELETE' }), 200);
    assert.equal((await db.product.findUniqueOrThrow({ where: { id: pictured.id } })).imageFileId, null);
    assert.equal(await db.storedFile.count({ where: { id: second.id } }), 0);
    expectStatus(await viewer(imagePath), 404);
    const last = expectStatus(await operator(imagePath, { method: 'POST', body: form(png, 'final.png', 'image/png') }), 201);
    expectStatus(await admin('/catalog/products/' + pictured.id, { method: 'DELETE' }), 200);
    assert.equal(await db.storedFile.count({ where: { id: last.id } }), 0);
    assert.deepEqual(stored(), [], 'excluir o produto leva a imagem junto');
  });

  await t.test('produto salvo de uma vez: arquivos pendentes, ficha, preço, permissões e atomicidade', async () => {
    const form = (bytes, name, type = 'application/pdf') => {
      const body = new FormData();
      body.append('file', new Blob([bytes], { type }), name);
      return body;
    };
    const png = Buffer.from('89504e470d0a1a0a00', 'hex');
    const viewer = await session('UMA-VEZ-VER', ['catalog:view']);
    const cataloger = await session('UMA-VEZ-CAT', ['catalog:operate']);
    const stranger = await session('UMA-VEZ-OUTRO', ['catalog:operate']);
    const seller = await session('UMA-VEZ-PRECO', ['catalog:operate', 'stock:operate']);
    const upload = (caller, kind, ...file) => caller('/catalog/uploads/' + kind, { method: 'POST', body: form(...file) });

    expectStatus(await upload(viewer, 'file', 'x', 'a.pdf'), 403);
    expectStatus(await upload(viewer, 'image', png, 'foto.png', 'image/png'), 403);
    expectStatus(await upload(cataloger, 'image', 'texto', 'foto.png', 'image/png'), 415);
    expectStatus(await upload(cataloger, 'file', 'x', 'setup.exe'), 415);
    const image = expectStatus(await upload(seller, 'image', png, 'foto.png', 'image/png'), 201);
    const manual = expectStatus(await upload(seller, 'file', 'manual', 'manual.pdf'), 201);
    const fake = expectStatus(await upload(seller, 'file', 'texto', 'falsa.png', 'image/png'), 201);
    assert.equal(await db.productFile.count({ where: { fileId: manual.id } }), 0, 'o arquivo pendente não tem dono');

    const filament = await createProduct('UMA-VEZ-FILAMENTO', unit.id);
    expectStatus(await admin('/catalog/products/' + filament.id, { method: 'PATCH', body: { name: filament.name, typeId: '00000000-0000-4000-8000-000000000002' } }), 200);
    const fee = expectStatus(await post('/costs', { name: sku('UMA-VEZ-TAXA'), mode: 'PERCENT', base: 'SALE', value: '10' }), 201);
    const product = (name, extra = {}) => ({
      sku: sku(name), name, unitId: unit.id, typeId: '00000000-0000-4000-8000-000000000003',
      recipe: { wastePercent: '5', inputs: [{ inputId: filament.id, unitId: unit.id, quantity: '2' }], printMinutes: '30', printerId: null },
      ...extra,
    });
    const commercial = { minStock: '1', salePrice: '50', marginPercent: '30', costItemIds: [fee.id] };

    // The price keeps its own permission, and nobody links a file someone else sent.
    expectStatus(await cataloger('/catalog/products', { method: 'POST', body: product('UMA-VEZ-SEM', { commercial }) }), 403);
    expectStatus(await stranger('/catalog/products', { method: 'POST', body: product('UMA-VEZ-ALHEIO', { fileIds: [manual.id] }) }), 404);
    expectStatus(await seller('/catalog/products', { method: 'POST', body: product('UMA-VEZ-FALSA', { imageFileId: fake.id }) }), 415);
    // A failing part undoes the whole save: no product, and the files stay pending for the next try.
    expectStatus(await seller('/catalog/products', {
      method: 'POST', body: product('UMA-VEZ-FALHA', { imageFileId: image.id, fileIds: [manual.id], commercial: { ...commercial, marginPercent: '95' } }),
    }), 400);
    expectStatus(await seller('/catalog/products', {
      method: 'POST', body: product('UMA-VEZ-FALHA', { imageFileId: image.id, fileIds: [manual.id], commercial: { ...commercial, costItemIds: [randomUUID()] } }),
    }), 404);
    assert.equal(await db.product.count({ where: { sku: { in: ['UMA-VEZ-SEM', 'UMA-VEZ-ALHEIO', 'UMA-VEZ-FALSA', 'UMA-VEZ-FALHA'].map(sku) } } }), 0);
    assert.equal(await db.productFile.count({ where: { fileId: manual.id } }), 0);

    const created = expectStatus(await seller('/catalog/products', {
      method: 'POST', body: product('UMA-VEZ', { imageFileId: image.id, fileIds: [manual.id], commercial }),
    }), 201);
    assert.equal(created.imageFileId, image.id);
    const row = await db.product.findUniqueOrThrow({ where: { id: created.id }, include: { recipe: true, costs: true, files: true } });
    assert.deepEqual([row.salePrice.toString(), row.marginPercent.toString(), row.minStock.toString(), row.printMinutes.toString(), row.wastePercent.toString()], ['50', '30', '1', '30', '5']);
    assert.deepEqual(row.recipe.map(item => [item.inputId, item.quantity.toString()]), [[filament.id, '2']]);
    assert.deepEqual([row.costs.map(item => item.costItemId), row.files.map(item => item.fileId)], [[fee.id], [manual.id]]);
    const audit = await waitForAuditEvent({ action: 'Criar produto' }, event => event.targetId === created.id);
    assert.equal(audit.details.before ?? null, null, "a criação não tem estado anterior");
    assert.deepEqual([audit.details.after.Imagem, audit.details.after.Arquivos, audit.details.after['Preço de venda'], audit.details.after['Tempo por peça (min)']],
      ['foto.png', ['manual.pdf'], '50', '30']);
    // A linked file is no longer pending, so it cannot move to another product.
    expectStatus(await seller('/catalog/products', { method: 'POST', body: product('UMA-VEZ-DE-NOVO', { fileIds: [manual.id] }) }), 404);

    const second = expectStatus(await upload(seller, 'image', png, 'nova.png', 'image/png'), 201);
    expectStatus(await cataloger('/catalog/products/' + created.id, { method: 'PATCH', body: { name: 'UMA-VEZ', commercial } }), 403);
    expectStatus(await seller('/catalog/products/' + created.id, { method: 'PATCH', body: { name: 'UMA-VEZ', imageFileId: second.id, commercial: { ...commercial, salePrice: '60' } } }), 200);
    assert.equal(await db.storedFile.count({ where: { id: image.id } }), 0, 'a imagem trocada sai do banco');
    assert.deepEqual([(await productRow(created.id)).imageFileId, (await productRow(created.id)).salePrice.toString()], [second.id, '60']);
    const change = await waitForAuditEvent({ action: 'Alterar produto' }, event => event.targetId === created.id);
    assert.deepEqual([change.details.before.Imagem, change.details.after.Imagem, change.details.before['Preço de venda'], change.details.after['Preço de venda']],
      ['foto.png', 'nova.png', '50', '60']);

    // Extra photos pass the checks of an image, and only a photo is shown inline.
    const side = expectStatus(await upload(seller, 'image', png, 'lado.png', 'image/png'), 201);
    expectStatus(await seller('/catalog/products/' + created.id, { method: 'PATCH', body: { name: 'UMA-VEZ', photoIds: [fake.id] } }), 415);
    expectStatus(await seller('/catalog/products/' + created.id, { method: 'PATCH', body: { name: 'UMA-VEZ', photoIds: [side.id, side.id] } }), 400);
    // Links are web addresses only, kept in the order typed.
    expectStatus(await seller('/catalog/products/' + created.id, { method: 'PATCH', body: { name: 'UMA-VEZ', links: [{ label: null, url: 'javascript:alert(1)' }] } }), 400);
    expectStatus(await seller('/catalog/products/' + created.id, { method: 'PATCH', body: {
      name: 'UMA-VEZ', photoIds: [side.id], links: [{ label: 'Modelo', url: 'https://example.com/modelo' }, { label: '', url: 'https://example.com/video' }],
    } }), 200);
    const files = expectStatus(await viewer('/catalog/products/' + created.id + '/files'), 200);
    assert.deepEqual(files.map(file => [file.originalName, file.kind]).sort(), [['lado.png', 'PHOTO'], ['manual.pdf', 'FILE']]);
    const photo = await fetch(baseUrl + '/api/catalog/products/' + created.id + '/files/' + side.id + '/photo', { headers: { cookie: viewer.cookie } });
    assert.deepEqual([photo.status, photo.headers.get('content-type'), photo.headers.get('x-content-type-options')], [200, 'image/png', 'nosniff']);
    expectStatus(await viewer('/catalog/products/' + created.id + '/files/' + manual.id + '/photo'), 404);
    const listedProduct = expectStatus(await viewer('/catalog'), 200).products.find(item => item.id === created.id);
    assert.deepEqual([listedProduct.fileCount, listedProduct.photoCount, listedProduct.links], [1, 1, [{ label: 'Modelo', url: 'https://example.com/modelo' }, { label: null, url: 'https://example.com/video' }]]);
    const linked = await waitForAuditEvent({ action: 'Alterar produto' }, event => event.targetId === created.id && Boolean(event.details?.after?.Fotos));
    assert.deepEqual([linked.details.after.Fotos, linked.details.after.Links], [['lado.png'], ['Modelo: https://example.com/modelo', 'https://example.com/video']]);

    // A recipe line without quantity only says what the product uses: no estimate and no suggested price, but the price stays free.
    expectStatus(await seller('/catalog/products/' + created.id, { method: 'PATCH', body: {
      name: 'UMA-VEZ', recipe: { wastePercent: '5', inputs: [{ inputId: filament.id, unitId: unit.id, quantity: null }], printMinutes: '30', printerId: null },
    } }), 200);
    assert.equal((await db.productInput.findFirstOrThrow({ where: { productId: created.id } })).quantity, null);
    const pricing = expectStatus(await seller('/stock/products/' + created.id + '/pricing'), 200);
    assert.deepEqual([pricing.noEstimate, pricing.baseCost, pricing.suggestedPrice ?? null, pricing.salePrice], [true, null, null, '60']);
    const details = expectStatus(await seller('/catalog/products/' + created.id + '/details'), 200);
    assert.deepEqual([details.stock.estimateMissing, details.stock.estimate, details.recipe.inputs[0].quantity], [true, null, null]);
  });

  await t.test('cadastro da empresa: acessos, logo pendente e auditoria', async () => {
    const form = (bytes, name, type) => {
      const body = new FormData();
      body.append('file', new Blob([bytes], { type }), name);
      return body;
    };
    const png = Buffer.from('89504e470d0a1a0a00', 'hex');
    const reader = await session('EMPRESA-VER', ['registrations:view']);
    const operator = await session('EMPRESA-OPERA', ['registrations:operate']);
    const other = await session('EMPRESA-OUTRA', ['registrations:operate']);
    const stranger = await session('EMPRESA-SEM', ['catalog:operate']);
    const upload = (caller, ...file) => caller('/company/uploads/logo', { method: 'POST', body: form(...file) });
    const notes = 'Pix: chave@exemplo.com\nTitular: Lar&Stock3D';
    const data = { name: 'Lar&Stock3D', tagline: 'Impressão 3D', contact: '(11) 90000-0000', notes, footer: 'Obrigado pela preferência', quoteValidityDays: 10 };

    expectStatus(await stranger('/company'), 403);
    expectStatus(await stranger('/company/logo'), 403);
    expectStatus(await upload(stranger, png, 'logo.png', 'image/png'), 403);
    expectStatus(await upload(reader, png, 'logo.png', 'image/png'), 403);
    expectStatus(await reader('/company', { method: 'PUT', body: data }), 403);
    expectStatus(await operator('/company', { method: 'PUT', body: { ...data, quoteValidityDays: 0 } }), 400);
    expectStatus(await operator('/company', { method: 'PUT', body: { ...data, notes: 'x'.repeat(1001) } }), 400);
    expectStatus(await upload(operator, 'texto', 'logo.png', 'image/png'), 415);
    const logo = expectStatus(await upload(operator, png, 'logo.png', 'image/png'), 201);
    // Only who sent the logo links it, and a failed save keeps it pending.
    expectStatus(await other('/company', { method: 'PUT', body: { ...data, logoFileId: logo.id } }), 404);
    const saved = expectStatus(await operator('/company', { method: 'PUT', body: { ...data, tagline: ' ', logoFileId: logo.id } }), 200);
    assert.equal(saved.notes, notes);
    assert.deepEqual([saved.name, saved.tagline, saved.quoteValidityDays, saved.logoFileId, saved.logoName], ['Lar&Stock3D', null, 10, logo.id, 'logo.png']);
    const shown = await reader('/company/logo');
    assert.deepEqual([shown.status, shown.headers.get('content-type')], [200, 'image/png']);
    const audit = await waitForAuditEvent({ action: 'Alterar dados da empresa' }, event => event.details.after?.Logo === 'logo.png');
    assert.equal(audit.details.after['Pagamento e observações'], notes);
    assert.deepEqual([audit.details.after.Nome, audit.details.after['Validade do orçamento (dias)']], ['Lar&Stock3D', 10]);
    // The logo now has an owner, so the product form cannot take it.
    expectStatus(await admin('/catalog/products', { method: 'POST', body: { sku: sku('EMPRESA-LOGO'), name: 'Logo', unitId: unit.id, typeId: '00000000-0000-4000-8000-000000000003', imageFileId: logo.id } }), 404);

    // Leaving the logo out keeps it, and null removes it from the disk too.
    assert.equal(expectStatus(await operator('/company', { method: 'PUT', body: data }), 200).logoFileId, logo.id);
    assert.equal(expectStatus(await operator('/company', { method: 'PUT', body: { ...data, logoFileId: null } }), 200).logoName, null);
    assert.equal(await db.storedFile.count({ where: { id: logo.id } }), 0);
    expectStatus(await reader('/company/logo'), 404);
  });

  await t.test('ficha por cor: aceita qualquer marca do tipo, grupo e cor, audita e protege o tipo', async () => {
    const printedType = '00000000-0000-4000-8000-000000000003';
    const typeName = 'Tipo ' + sku('COR');
    const filamentType = expectStatus(await admin('/catalog/product-types', { method: 'POST', body: { name: typeName, isInput: true, isManufactured: false } }), 201).id;
    const reference = (kind, name) => admin('/catalog/references', { method: 'POST', body: { kind, name: sku(name) } }).then(response => expectStatus(response, 201));
    const [black, pla, brandA, brandB] = await Promise.all([reference('COR', 'PRETO'), reference('GRUPO', 'PLA'), reference('MARCA', 'A'), reference('MARCA', 'B')]);
    const typed = async (name, typeId, extra = {}) => {
      const product = await createProduct(name, unit.id);
      expectStatus(await admin('/catalog/products/' + product.id, { method: 'PATCH', body: { name, typeId, ...extra } }), 200);
      return product;
    };
    const brandAProduct = await typed('COR-PLA-A', filamentType, { colorId: black.id, groupId: pla.id, brandId: brandA.id });
    const brandBProduct = await typed('COR-PLA-B', filamentType, { colorId: black.id, groupId: pla.id, brandId: brandB.id });
    const piece = await typed('COR-PECA', printedType);
    const options = expectStatus(await admin('/catalog/products/' + piece.id + '/recipe'), 200);
    const offered = options.colors.find(row => row.colorId === black.id && row.groupId === pla.id);
    assert.equal(offered.brands, 2);
    const line = { typeId: filamentType, groupId: pla.id, colorId: black.id, unitId: unit.id, quantity: '30' };
    const save = colorInputs => admin('/catalog/products/' + piece.id + '/recipe', { method: 'PUT', body: { wastePercent: '0', inputs: [], colorInputs } });
    expectStatus(await save([line, line]), 400);
    expectStatus(await save([{ ...line, typeId: printedType }]), 400);
    expectStatus(await save([{ ...line, colorId: pla.id }]), 404);
    expectStatus(await save([line]), 200);
    const saved = expectStatus(await admin('/catalog/products/' + piece.id + '/recipe'), 200);
    assert.deepEqual(saved.colorInputs.map(row => [row.colorId, row.groupId, row.quantity]), [[black.id, pla.id, '30']]);
    const audit = await waitForAuditEvent({ action: 'Alterar ficha técnica' }, event => event.details.after?.['Insumos por cor']?.length === 1);
    assert.equal(audit.details.after['Insumos por cor'][0], [typeName, pla.name, black.name].join(' · ') + ' × 30');
    // Saving the same color again reuses it, and the product now counts as having a recipe.
    expectStatus(await save([{ ...line, quantity: '25' }]), 200);
    assert.equal(await db.colorInput.count({ where: { colorId: black.id } }), 1);
    const listed = expectStatus(await admin('/catalog'), 200).products.find(row => row.id === piece.id);
    assert.deepEqual([listed.hasRecipe, listed.deleteBlock], [true, 'O produto tem ficha técnica.']);
    expectStatus(await admin('/catalog/product-types/' + filamentType, { method: 'PATCH', body: { name: typeName, isInput: false, isManufactured: false } }), 409);
    // The estimate weighs each brand by its balance: 1000 g at 0.10 and 3000 g at 0.14 average 0.13, so 25 g cost 3.25.
    expectStatus(await movement(brandAProduct.id, unit.id, 'PURCHASE', '1000', '0.1'), 201);
    expectStatus(await movement(brandBProduct.id, unit.id, 'PURCHASE', '3000', '0.14'), 201);
    const pricing = expectStatus(await admin('/stock/products/' + piece.id + '/pricing'), 200);
    assert.deepEqual([pricing.source, pricing.materialCost, pricing.partialCost], ['RECIPE', '3.25', false]);
    const details = expectStatus(await admin('/catalog/products/' + piece.id + '/details'), 200);
    assert.deepEqual([details.stock.estimate.unitCost, details.stock.estimate.producible], ['3.25', '160']);

    // The order takes the brand with the most free balance, and the plate's consumption can split the color between brands.
    const printer = expectStatus(await post('/production/printers', { name: sku('COR-IMPRESSORA'), powerWatts: '100', hourlyCost: '1' }), 201);
    const plate = (plannedStart, inputs) => ({ printerId: printer.id, minutes: 60, plannedStart, ...(inputs ? { inputs } : {}) });
    const plan = { slots: [plate('2027-03-01T10:00:00.000Z')], items: [{ productId: piece.id, quantity: '10' }] };
    const order = expectStatus(await post('/production/orders', plan), 201);
    assert.deepEqual(order.inputs.map(input => [input.inputId, input.planned, input.colors.length]), [[brandBProduct.id, '250', 1]]);
    const colorInputId = order.inputs[0].colors[0].id;
    const edit = inputs => admin('/production/orders/' + order.id, { method: 'PATCH', body: { ...plan, slots: [plate('2027-03-01T10:00:00.000Z', inputs)] } });
    const colorLine = (inputId, quantity, color = colorInputId) => ({ productId: piece.id, colorInputId: color, inputId, quantity });
    expectStatus(await edit([colorLine(piece.id, '10')]), 409);
    // A color outside the recipe, an unknown id included, is refused by the plate consumption rule.
    expectStatus(await edit([colorLine(brandAProduct.id, '10', brandAProduct.id)]), 400);
    const split = expectStatus(await edit([colorLine(brandAProduct.id, '100'), colorLine(brandBProduct.id, '150')]), 200);
    assert.deepEqual(split.inputs.map(input => [input.inputId, input.planned]).sort(), [[brandAProduct.id, '100'], [brandBProduct.id, '150']].sort());
    // Starting reserves each brand, and finishing takes each brand at its own cost: 100 × 0.10 + 150 × 0.14 = 31.
    expectStatus(await post('/production/orders/' + order.id + '/start', { startedAt: '2027-03-01T10:00:00.000Z' }), 200);
    const done = expectStatus(await post('/production/orders/' + order.id + '/finish', { finishedAt: '2027-03-01T11:00:00.000Z', items: [{ productId: piece.id, lost: '0' }], inputs: [] }), 200);
    assert.equal(done.inputs.reduce((sum, input) => sum + Number(input.used), 0), 250);
    const balances = await db.product.findMany({ where: { id: { in: [brandAProduct.id, brandBProduct.id] } }, select: { id: true, quantity: true } });
    assert.deepEqual(balances.map(row => [row.id, row.quantity.toString()]).sort(), [[brandAProduct.id, '900'], [brandBProduct.id, '2850']].sort());
    const movements = await db.movement.findMany({ where: { productionOrderId: order.id, productId: { in: [brandAProduct.id, brandBProduct.id] } }, select: { productId: true, unitCost: true } });
    assert.deepEqual(movements.map(row => [row.productId, row.unitCost.toString()]).sort(), [[brandAProduct.id, '0.1'], [brandBProduct.id, '0.14']].sort());

    // A new order takes the chosen brand even though the other one has more balance.
    const chosenA = [{ colorInputId, inputId: brandAProduct.id }];
    const direct = expectStatus(await post('/production/orders', { ...plan, slots: [plate('2027-03-02T10:00:00.000Z')], colorBrands: chosenA }), 201);
    assert.deepEqual(direct.inputs.map(input => [input.inputId, input.planned]), [[brandAProduct.id, '250']]);
    const orderAudit = await waitForAuditEvent({ action: 'Criar ordem de produção' }, event => event.details.after?.Ordem === direct.number);
    assert.match(orderAudit.details.after.Insumos[0], /COR-PLA-A/);

    // The quote costs its chosen brand, 250 × 0.10, and hands it to the order.
    const seller = await session('COR-VENDE', ['quotes:operate']);
    const quoteBody = (extra = {}) => ({ customerName: 'Cliente', title: 'Peças', slots: [{ printerId: printer.id, minutes: 60 }], items: [{ productId: piece.id, quantity: '10', salePrice: '9' }], ...extra });
    const quote = (colorBrands, caller = admin) => caller('/quotes', { method: 'POST', body: quoteBody({ colorBrands }) });
    expectStatus(await quote([...chosenA, ...chosenA]), 400);
    expectStatus(await quote([{ colorInputId: brandAProduct.id, inputId: brandAProduct.id }]), 400);
    expectStatus(await quote([{ colorInputId, inputId: piece.id }]), 409);
    const quoted = expectStatus(await quote(chosenA), 201);
    assert.deepEqual([quoted.budget.materialCost, quoted.items[0].colors], ['25', [black.name]]);
    assert.deepEqual([quoted.colors[0].brand.id, quoted.colors[0].brand.needed, quoted.colors[0].brand.free, quoted.colors[0].brand.block], [brandAProduct.id, '250', '900', null]);
    // Leaving the brands out of an edit keeps them, and a seller chooses a brand without seeing its balance.
    assert.equal(expectStatus(await admin('/quotes/' + quoted.id, { method: 'PATCH', body: quoteBody() }), 200).colors[0].brand.id, brandAProduct.id);
    const sellerView = expectStatus(await seller('/quotes?search=' + quoted.number), 200);
    const choice = sellerView.colors.find(row => row.id === colorInputId);
    assert.deepEqual(choice.brands.map(row => [row.id, 'free' in row]), [[brandBProduct.id, false], [brandAProduct.id, false]]);
    assert.ok(!/"(free|needed)"/.test(JSON.stringify(sellerView)));
    // A brand that no longer matches the color stops the approval, and nothing is created.
    const recolor = colorId => admin('/catalog/products/' + brandAProduct.id, { method: 'PATCH', body: { name: 'COR-PLA-A', typeId: filamentType, colorId, groupId: pla.id, brandId: brandA.id } });
    const otherColor = await reference('COR', 'AZUL');
    const approve = () => admin('/quotes/' + quoted.id + '/approve', { method: 'POST', body: { mode: 'ORDER' } });
    expectStatus(await recolor(otherColor.id), 200);
    expectStatus(await approve(), 409);
    assert.equal((await db.quote.findUniqueOrThrow({ where: { id: quoted.id } })).status, 'DRAFT');
    expectStatus(await recolor(black.id), 200);
    const approvedQuote = expectStatus(await approve(), 200);
    const consumption = await db.productionConsumption.findMany({ where: { orderId: approvedQuote.productionOrder.id } });
    assert.deepEqual(consumption.map(row => [row.inputId, row.colorInputId, row.planned.toString()]), [[brandAProduct.id, colorInputId, '250']]);
  });

  await t.test('orçamentos: insumos extras e despesas de cada produto entram no custo dele e viram consumo da ordem', async () => {
    const [inputType, printedType] = [2, 3].map(n => '00000000-0000-4000-8000-00000000000' + n);
    const typed = async (name, typeId) => {
      const product = await createProduct(name, unit.id);
      expectStatus(await admin('/catalog/products/' + product.id, { method: 'PATCH', body: { name, typeId } }), 200);
      return product;
    };
    const filament = await typed('EXT-FILAMENTO', inputType);
    const bag = await typed('EXT-SAQUINHO', inputType);
    const keychain = await typed('EXT-CHAVEIRO', printedType);
    const cup = await typed('EXT-CANECA', printedType);
    expectStatus(await movement(filament.id, unit.id, 'PURCHASE', '1000', '0.1'), 201);
    expectStatus(await movement(bag.id, unit.id, 'PURCHASE', '100', '0.5'), 201);
    for (const [product, quantity] of [[keychain, '10'], [cup, '20']]) {
      expectStatus(await admin('/catalog/products/' + product.id + '/recipe', { method: 'PUT', body: { wastePercent: '0', inputs: [{ inputId: filament.id, unitId: unit.id, quantity }] } }), 200);
    }
    const printer = expectStatus(await post('/production/printers', { name: sku('EXT-IMPRESSORA'), powerWatts: '200', hourlyCost: '1' }), 201);
    const body = (keychainExtras = [{ inputId: bag.id, quantity: '3' }]) => ({
      customerName: 'Cliente Extra', title: 'Chaveiros e canecas', slots: [{ printerId: printer.id, minutes: 60 }],
      items: [
        { productId: keychain.id, quantity: '2', salePrice: '30', extras: keychainExtras, expenses: [{ title: 'Argola', value: '1' }] },
        { productId: cup.id, quantity: '1', salePrice: '40', extras: [{ inputId: bag.id, quantity: '2' }] },
      ],
      manualExpenses: [{ title: 'Frete', value: '12', charged: true }, { title: 'Lixa', value: '3' }],
    });
    const budgetOf = async quote => expectStatus(await admin('/quotes?search=' + quote.number), 200).quotes.find(row => row.id === quote.id).budget;
    const sum = items => items.reduce((total, item) => total + Number(item.totalCost), 0);

    // An input twice in one product, or a product of the quote, never becomes an extra.
    expectStatus(await admin('/quotes', { method: 'POST', body: body([{ inputId: bag.id, quantity: '1' }, { inputId: bag.id, quantity: '2' }]) }), 400);
    expectStatus(await admin('/quotes', { method: 'POST', body: body([{ inputId: cup.id, quantity: '1' }]) }), 409);
    const quote = expectStatus(await admin('/quotes', { method: 'POST', body: body() }), 201);
    const itemOf = (rows, product) => rows.find(row => row.productId === product.id);
    assert.deepEqual([keychain, cup].map(product => itemOf(quote.items, product).extras.map(row => [row.sku, row.quantity])), [[[bag.sku, '3']], [[bag.sku, '2']]]);
    assert.deepEqual(itemOf(quote.items, keychain).expenses, [{ title: 'Argola', value: '1' }]);
    // The extras and the product's expenses reach the cost of its pieces; the general expenses, charged or not, only the total.
    const budget = await budgetOf(quote);
    assert.deepEqual([keychain, cup].map(product => [itemOf(budget.items, product).extrasCost, itemOf(budget.items, product).expenseCost]), [['1.5', '1'], ['1', '0']]);
    assert.equal((sum(budget.items) + 15).toFixed(6), Number(budget.totalCost).toFixed(6));
    // The charged freight is billed after the discount: 100 of pieces plus 12.
    assert.deepEqual([quote.sale.gross, quote.sale.charges, quote.sale.total], ['100', '12', '112']);
    assert.deepEqual(quote.expenses.map(row => [row.title, row.charged]), [['Frete', true], ['Lixa', false]]);
    const audit = await waitForAuditEvent({ action: 'Criar orçamento' }, event => event.details?.after?.['Orçamento'] === quote.number);
    const symbol = quote.items[0].extras[0].symbol;
    assert.deepEqual([...audit.details.after['Insumos extras']].sort(), [cup.sku + ' · ' + bag.sku + ' × 2 ' + symbol, keychain.sku + ' · ' + bag.sku + ' × 3 ' + symbol]);

    // On approval the bags become consumption of each product, and each product's expenses enter the order tied to that product.
    const approved = expectStatus(await admin('/quotes/' + quote.id + '/approve', { method: 'POST', body: { mode: 'ORDER' } }), 200);
    const consumption = await db.productionConsumption.findMany({ where: { orderId: approved.productionOrder.id, inputId: bag.id } });
    assert.deepEqual(consumption.map(row => [row.productId === keychain.id ? 'chaveiro' : 'caneca', row.planned.toFixed()]).sort(), [['caneca', '2'], ['chaveiro', '3']]);
    const expenses = await db.productionExpense.findMany({ where: { orderId: approved.productionOrder.id, source: 'MANUAL' }, orderBy: { title: 'asc' } });
    assert.deepEqual(expenses.map(row => [row.title, row.value.toFixed(), row.productId]).sort(), [['Argola', '1', keychain.id], ['Frete', '12', null], ['Lixa', '3', null]].sort());
    const orderAudit = await waitForAuditEvent({ action: 'Aprovar orçamento' }, event => event.details?.after?.['Ordem de produção'] === approved.productionOrder.number);
    assert.ok(orderAudit.details.after.Despesas.includes('Argola (' + keychain.sku + '): 1'));
    // The keychain's expense only reaches the keychain: the cup's estimate carries none of it.
    const planned = expectStatus(await admin('/production/orders?search=' + approved.productionOrder.number), 200).orders.find(row => row.id === approved.productionOrder.id);
    assert.deepEqual(planned.expenses.filter(row => row.productId).map(row => [row.title, row.sku]), [['Argola', keychain.sku]]);
    // An expense of a product outside the order is refused.
    expectStatus(await admin('/production/orders/' + approved.productionOrder.id, { method: 'PATCH', body: {
      slots: planned.slots.map(slot => ({ printerId: slot.printer.id, minutes: slot.minutes, items: slot.items.map(({ productId, quantity }) => ({ productId, quantity })) })),
      items: planned.items.map(item => ({ productId: item.productId, quantity: item.planned, salePrice: item.salePrice })),
      manualExpenses: [{ title: 'Outro', value: '1', productId: bag.id }],
    } }), 400);
  });

  await t.test('orçamentos: acessos, custo oculto, aprovação gera a ordem e exclusão só do recusado', async () => {
    const [filamentType, printedType] = [2, 3].map(n => '00000000-0000-4000-8000-00000000000' + n);
    const typed = async (name, typeId) => {
      const product = await createProduct(name, unit.id);
      expectStatus(await admin('/catalog/products/' + product.id, { method: 'PATCH', body: { name, typeId } }), 200);
      return product;
    };
    const filament = await typed('ORC-FILAMENTO', filamentType);
    const statue = await typed('ORC-ESTATUETA', printedType);
    expectStatus(await movement(filament.id, unit.id, 'PURCHASE', '1000', '0.1'), 201);
    expectStatus(await admin('/catalog/products/' + statue.id + '/recipe', { method: 'PUT', body: { wastePercent: '0', inputs: [{ inputId: filament.id, unitId: unit.id, quantity: '20' }] } }), 200);
    const printer = expectStatus(await post('/production/printers', { name: sku('ORC-IMPRESSORA'), powerWatts: '200', hourlyCost: '1' }), 201);
    const stranger = await session('ORC-SEM', ['production:operate']);
    const viewer = await session('ORC-VER', ['quotes:view']);
    const seller = await session('ORC-VENDE', ['quotes:operate']);
    const approver = await session('ORC-APROVA', ['quotes:operate', 'production:operate']);
    const body = (extra = {}) => ({
      customerName: 'Cliente Orçamento', customerContact: '(11) 90000-0000', title: 'Estatuetas', description: 'Peças pintadas',
      details: [{ label: 'Tamanho', value: '10 cm' }], slots: [{ printerId: printer.id, minutes: 300 }], deliveryDays: 7,
      discountPercent: '10', items: [{ productId: statue.id, quantity: '32', salePrice: '16', marginPercent: '40' }],
      manualExpenses: [{ title: 'Embalagem', value: '5' }], ...extra,
    });
    const action = (caller, id, name, payload = {}) => caller('/quotes/' + id + '/' + name, { method: 'POST', body: payload });

    expectStatus(await stranger('/quotes'), 403);
    expectStatus(await viewer('/quotes', { method: 'POST', body: body() }), 403);
    // Only a manufactured product with a recipe can become an order.
    expectStatus(await seller('/quotes', { method: 'POST', body: body({ items: [{ productId: filament.id, quantity: '1', salePrice: '1' }] }) }), 409);
    const draft = expectStatus(await seller('/quotes', { method: 'POST', body: body() }), 201);
    assert.equal(draft.status, 'DRAFT');
    assert.deepEqual(draft.actions, ['edit', 'send', 'approve', 'reject', 'cancel']);
    assert.equal(draft.sale.total, '460.8');
    // Without stock:view the margin, the budget, the result and what each plate consumes stay in the API.
    assert.equal(draft.budget, null);
    assert.equal(draft.slots[0].inputs, undefined);
    expectStatus(await seller('/quotes', { method: 'POST', body: body({ slots: [{ printerId: printer.id, minutes: 300, inputs: [{ productId: statue.id, inputId: filament.id, quantity: '640' }] }] }) }), 403);
    assert.equal(draft.items[0].marginPercent, undefined);
    assert.equal(draft.sale.profit, undefined);
    // The margin the seller sent was ignored, as only stock:view sets it. Someone who sees costs edits it.
    assert.equal(expectStatus(await admin('/quotes?search=' + draft.number), 200).quotes.find(row => row.id === draft.id).items[0].marginPercent, null);
    expectStatus(await admin('/quotes/' + draft.id, { method: 'PATCH', body: body() }), 200);
    const company = expectStatus(await admin('/company'), 200);
    const today = new Intl.DateTimeFormat('sv-SE', { timeZone: 'America/Sao_Paulo' }).format(new Date());
    const expected = new Date(Date.parse(today + 'T12:00:00Z') + company.quoteValidityDays * 86_400_000).toISOString().slice(0, 10);
    assert.equal(draft.validUntil, expected);
    assert.ok(expectStatus(await viewer('/quotes?search=' + encodeURIComponent('orçamento')), 200).quotes.some(row => row.id === draft.id));
    assert.ok(expectStatus(await viewer('/quotes?search=' + draft.number), 200).quotes.some(row => row.id === draft.id));
    assert.equal(expectStatus(await viewer('/quotes/letterhead'), 200).notes, company.notes);
    expectStatus(await viewer('/quotes/products/' + statue.id + '/image'), 404);
    // The home page summary of production follows production:view, which this quote reader lacks.
    expectStatus(await viewer('/production/summary'), 403);
    const production = expectStatus(await admin('/production/summary'), 200);
    assert.deepEqual(Object.keys(production), ['plates', 'week', 'orders', 'today']);
    assert.equal(production.week.length, 7);
    const full = expectStatus(await admin('/quotes?status=DRAFT'), 200).quotes.find(row => row.id === draft.id);
    assert.ok(full.budget.totalCost);
    assert.equal(full.items[0].marginPercent, '40');
    // The plate took the recipe: 20 g for each of the 32 statues.
    assert.deepEqual(full.slots[0].inputs.map(row => [row.inputId, row.quantity]), [[filament.id, '640']]);

    expectStatus(await action(seller, draft.id, 'send'), 200);
    expectStatus(await action(seller, draft.id, 'send'), 409);
    expectStatus(await seller('/quotes/' + draft.id, { method: 'DELETE' }), 409);
    expectStatus(await action(seller, draft.id, 'approve', { mode: 'ORDER' }), 403);
    expectStatus(await action(approver, draft.id, 'approve', { mode: 'VENDA' }), 400);
    const approved = expectStatus(await action(approver, draft.id, 'approve', { mode: 'ORDER' }), 200);
    assert.equal(approved.status, 'APPROVED');
    assert.deepEqual(approved.actions, []);
    const order = await db.productionOrder.findUniqueOrThrow({ where: { id: approved.productionOrder.id }, include: { items: true, expenses: true, slots: true } });
    assert.deepEqual([order.status, order.printerId, order.estimatedMinutes, order.discountPercent.toFixed(), order.customerName], ['PLANNED', printer.id, 300, '10', 'Cliente Orçamento']);
    assert.deepEqual([order.items[0].planned.toFixed(), order.items[0].salePrice.toFixed(), order.items[0].marginPercent.toFixed()], ['32', '16', '40']);
    assert.ok(order.expenses.some(row => row.source === 'MANUAL' && row.title === 'Embalagem' && row.value.toFixed() === '5'));
    // The plates come pending: they hold no printer until scheduled in the order.
    assert.deepEqual(order.slots.map(row => [row.position, row.minutes, row.plannedStart]), [[1, 300, null]]);
    expectStatus(await seller('/quotes/' + draft.id, { method: 'PATCH', body: body() }), 409);
    expectStatus(await action(seller, draft.id, 'reject'), 409);
    expectStatus(await action(seller, draft.id, 'cancel', { reason: 'Desistiu' }), 409);
    const audit = await waitForAuditEvent({ action: 'Aprovar orçamento' }, event => event.details?.after?.['Ordem de produção'] === approved.productionOrder.number);
    assert.equal(audit.details.after['Situação'], 'Aprovado');

    // A seller reads the agenda without seeing the orders, and only numbers and times leave the API.
    const agenda = caller => caller('/quotes/schedule?' + new URLSearchParams({ printerId: printer.id, from: '2099-05-01T00:00:00.000Z', to: '2099-05-02T00:00:00.000Z' }));
    expectStatus(await stranger('/quotes/schedule'), 403);
    expectStatus(await viewer('/quotes/schedule'), 400);
    expectStatus(await viewer('/production/orders/schedule'), 403);
    assert.deepEqual(expectStatus(await agenda(viewer), 200).busy, []);
    const schedule = (caller, orderId, position, plannedStart, extra = {}) =>
      caller('/production/orders/' + orderId + '/slots/' + position + '/schedule', { method: 'POST', body: { plannedStart, ...extra } });
    expectStatus(await schedule(seller, order.id, 1, '2099-05-01T10:00:00.000Z'), 403);
    const scheduled = expectStatus(await schedule(approver, order.id, 1, '2099-05-01T10:00:00.000Z'), 200);
    assert.deepEqual([scheduled.slots[0].status, scheduled.plannedStart, scheduled.expectedEnd], ['SCHEDULED', '2099-05-01T10:00:00.000Z', '2099-05-01T15:00:00.000Z']);
    assert.deepEqual(expectStatus(await agenda(viewer), 200).busy, [{ number: approved.productionOrder.number, start: '2099-05-01T10:00:00.000Z', end: '2099-05-01T15:00:00.000Z' }]);
    await waitForAuditEvent({ action: 'Agendar placa da ordem de produção' }, event => event.details?.after?.['Início agendado'] === '2099-05-01T10:00:00.000Z');

    // Each plate has its printer, time and pieces. The quote sums them up and never books a printer.
    const plates = [
      { printerId: printer.id, minutes: 60, items: [{ productId: statue.id, quantity: '20' }] },
      { printerId: printer.id, minutes: 30, lossPercent: '10', items: [{ productId: statue.id, quantity: '12' }] },
    ];
    // Each plate lists its pieces, and the plates add up to the 32 statues.
    expectStatus(await seller('/quotes', { method: 'POST', body: body({ slots: [plates[0], { ...plates[1], items: [] }] }) }), 400);
    expectStatus(await seller('/quotes', { method: 'POST', body: body({ slots: [plates[0], { ...plates[1], items: [{ productId: statue.id, quantity: '11' }] }] }) }), 400);
    const planned = expectStatus(await seller('/quotes', { method: 'POST', body: body({ slots: plates }) }), 201);
    assert.deepEqual([planned.estimatedMinutes, planned.printPlates, planned.slots.map(slot => slot.lossPercent)], [90, 2, ['0', '10']]);
    const split = expectStatus(await action(approver, planned.id, 'approve', {}), 200);
    // The approval takes the pieces, the loss and the consumption of each plate to the order: 12 × 20 g plus 10%.
    const slots = await db.productionSlot.findMany({ where: { orderId: split.productionOrder.id }, orderBy: { position: 'asc' }, include: { items: true, inputs: true } });
    assert.deepEqual(slots.map(row => [row.position, row.minutes, row.plannedStart, row.lossPercent.toFixed(), row.items[0].quantity.toFixed(), row.inputs[0].planned.toFixed()]), [
      [1, 60, null, '0', '20', '400'], [2, 30, null, '10', '12', '240'],
    ]);
    const consumption = await db.productionConsumption.findFirstOrThrow({ where: { orderId: split.productionOrder.id } });
    assert.equal(consumption.planned.toFixed(), '664');
    // Two plates of one order never overlap on a printer, and a busy printer refuses the time.
    expectStatus(await schedule(approver, split.productionOrder.id, 1, '2099-06-01T10:00:00.000Z'), 200);
    expectStatus(await schedule(approver, split.productionOrder.id, 2, '2099-06-01T10:30:00.000Z'), 409);
    expectStatus(await schedule(approver, split.productionOrder.id, 2, '2099-05-01T11:00:00.000Z'), 409);
    expectStatus(await schedule(approver, split.productionOrder.id, 2, '2099-06-02T08:00:00.000Z', { minutes: 45 }), 200);
    const plateAgenda = await viewer('/quotes/schedule?' + new URLSearchParams({ printerId: printer.id, from: '2099-06-01T00:00:00.000Z', to: '2099-06-03T00:00:00.000Z' }));
    assert.deepEqual(expectStatus(plateAgenda, 200).busy.map(row => [row.number, row.plate, row.start, row.end]), [
      [split.productionOrder.number, 1, '2099-06-01T10:00:00.000Z', '2099-06-01T11:00:00.000Z'], [split.productionOrder.number, 2, '2099-06-02T08:00:00.000Z', '2099-06-02T08:45:00.000Z'],
    ]);
    // Back to pending, the plate frees its time.
    const pending = expectStatus(await schedule(approver, split.productionOrder.id, 2, null), 200);
    assert.deepEqual(pending.slots.map(slot => slot.status), ['SCHEDULED', 'PENDING']);
    // A plate only ends while its order prints, and only for production:operate.
    const finishPlate = (position, finishedAt) => approver('/production/orders/' + split.productionOrder.id + '/slots/' + position + '/finish', { method: 'POST', body: { finishedAt } });
    expectStatus(await finishPlate(1, '2099-06-01T11:00:00.000Z'), 409);
    expectStatus(await seller('/production/orders/' + split.productionOrder.id + '/slots/1/finish', { method: 'POST', body: { finishedAt: '2099-06-01T11:00:00.000Z' } }), 403);
    assert.equal(await db.productionOrder.count({ where: { printerId: printer.id } }), 2);

    // A quote that will not go ahead is canceled with a reason, and then it may be deleted.
    const dropped = expectStatus(await seller('/quotes', { method: 'POST', body: body() }), 201);
    expectStatus(await action(seller, dropped.id, 'cancel', {}), 400);
    const canceled = expectStatus(await action(seller, dropped.id, 'cancel', { reason: 'Cliente desistiu' }), 200);
    assert.deepEqual([canceled.status, canceled.cancelReason, canceled.actions], ['CANCELED', 'Cliente desistiu', ['delete']]);
    expectStatus(await action(approver, dropped.id, 'approve', {}), 409);
    await waitForAuditEvent({ action: 'Cancelar orçamento' }, event => event.details?.after?.Motivo === 'Cliente desistiu' && event.details?.after?.['Situação'] === 'Cancelado');
    expectStatus(await seller('/quotes/' + dropped.id, { method: 'DELETE' }), 200);

    const clash = expectStatus(await seller('/quotes', { method: 'POST', body: body() }), 201);
    expectStatus(await seller('/quotes/' + clash.id, { method: 'DELETE' }), 409);
    expectStatus(await action(seller, clash.id, 'reject'), 200);
    expectStatus(await viewer('/quotes/' + clash.id, { method: 'DELETE' }), 403);
    expectStatus(await seller('/quotes/' + clash.id, { method: 'DELETE' }), 200);
    assert.equal(await db.quote.count({ where: { id: clash.id } }), 0);
    await waitForAuditEvent({ action: 'Excluir orçamento' }, event => event.details?.before?.['Orçamento'] === clash.number);
    // A printer named in a quote stays in use.
    expectStatus(await admin('/production/printers/' + printer.id, { method: 'DELETE' }), 409);
  });

  await t.test('orçamentos: vários viram uma ordem, com o desconto no preço, e ficam aprovados junto', async () => {
    const [filamentType, printedType] = [2, 3].map(n => '00000000-0000-4000-8000-00000000000' + n);
    const typed = async (name, typeId) => {
      const product = await createProduct(name, unit.id);
      expectStatus(await admin('/catalog/products/' + product.id, { method: 'PATCH', body: { name, typeId } }), 200);
      return product;
    };
    const filament = await typed('IMP-FILAMENTO', filamentType);
    const vase = await typed('IMP-VASO', printedType);
    expectStatus(await movement(filament.id, unit.id, 'PURCHASE', '1000', '0.1'), 201);
    expectStatus(await admin('/catalog/products/' + vase.id + '/recipe', { method: 'PUT', body: { wastePercent: '0', inputs: [{ inputId: filament.id, unitId: unit.id, quantity: '10' }] } }), 200);
    const printer = expectStatus(await post('/production/printers', { name: sku('IMP-IMPRESSORA'), powerWatts: '200', hourlyCost: '1' }), 201);
    const seller = await session('IMP-VENDE', ['quotes:operate']);
    const maker = await session('IMP-PRODUZ', ['production:operate']);
    const approver = await session('IMP-APROVA', ['quotes:operate', 'production:operate']);
    const quote = async (customerName, discountPercent, salePrice, quantity) => expectStatus(await seller('/quotes', { method: 'POST', body: {
      customerName, title: 'Vasos', discountPercent, slots: [{ printerId: printer.id, minutes: 60 }],
      items: [{ productId: vase.id, quantity, salePrice }], manualExpenses: [{ title: 'Frete', value: '7' }],
    } }), 201);
    const first = await quote('Cliente A', '10', '20', '3');
    const second = await quote('Cliente B', '0', '10', '1');
    const ids = [first.id, second.id].join(',');

    expectStatus(await seller('/quotes/import?ids=' + ids), 403);
    // A repeated quote counts once, and an empty choice is refused.
    assert.deepEqual(expectStatus(await approver('/quotes/import?ids=' + first.id + ',' + first.id), 200).quotes.map(row => row.id), [first.id]);
    expectStatus(await approver('/quotes/import?ids='), 400);
    const draft = expectStatus(await approver('/quotes/import?ids=' + ids), 200);
    // 3 × 18 (20 with 10% off) + 1 × 10 = 64 for 4 pieces: one line at 16 keeps the total.
    assert.deepEqual(draft.items.map(item => [item.productId, item.quantity, item.salePrice]), [[vase.id, '4', '16']]);
    // Each quote's plate comes pending, to be scheduled in the order.
    assert.deepEqual(draft.slots.map(slot => [slot.minutes, slot.plannedStart, slot.items.map(item => item.quantity)]), [[60, null, ['3']], [60, null, ['1']]]);
    assert.deepEqual(draft.expenses.map(row => row.title), ['#' + first.number + ' · Frete', '#' + second.number + ' · Frete']);
    assert.equal(draft.notes, 'Orçamentos #' + first.number + ' · Cliente A; #' + second.number + ' · Cliente B');

    const order = (caller, quoteIds, day = '01') => caller('/production/orders', { method: 'POST', body: {
      slots: [{ printerId: printer.id, minutes: 60, plannedStart: '2099-08-' + day + 'T10:00:00.000Z', items: draft.slots[0].items },
        { printerId: printer.id, minutes: 60, plannedStart: '2099-08-' + day + 'T12:00:00.000Z', items: draft.slots[1].items }],
      items: draft.items.map(item => ({ productId: item.productId, quantity: item.quantity, salePrice: item.salePrice })),
      manualExpenses: draft.expenses, notes: draft.notes, quoteIds,
    } });
    // Creating the order approves the quotes, so it needs quotes:operate as well.
    expectStatus(await order(maker, [first.id, second.id]), 403);
    const created = expectStatus(await order(approver, [first.id, second.id]), 201);
    assert.deepEqual(created.quotes, [first.number, second.number]);
    const linked = await db.quote.findMany({ where: { id: { in: [first.id, second.id] } }, orderBy: { number: 'asc' } });
    assert.deepEqual(linked.map(row => [row.status, row.productionOrderId]), [['APPROVED', created.id], ['APPROVED', created.id]]);
    const audit = await waitForAuditEvent({ action: 'Criar ordem de produção' }, event => event.details?.after?.Ordem === created.number);
    assert.deepEqual(audit.details.after['Orçamentos aprovados'], ['#' + first.number, '#' + second.number]);

    // A quote already approved cannot enter another order, and nothing of that order is saved.
    const before = await db.productionOrder.count();
    expectStatus(await approver('/quotes/import?ids=' + first.id), 409);
    expectStatus(await order(approver, [first.id], '05'), 409);
    assert.equal(await db.productionOrder.count(), before);
  });

  await t.test('orçamentos: a aprovação abre venda, ordem com venda ou só a ordem, e a venda acompanha a ordem', async () => {
    const [filamentType, printedType] = [2, 3].map(n => '00000000-0000-4000-8000-00000000000' + n);
    const typed = async (name, typeId) => {
      const product = await createProduct(name, unit.id);
      expectStatus(await admin('/catalog/products/' + product.id, { method: 'PATCH', body: { name, typeId } }), 200);
      return product;
    };
    const filament = await typed('APV-FILAMENTO', filamentType);
    const vase = await typed('APV-VASO', printedType);
    expectStatus(await movement(filament.id, unit.id, 'PURCHASE', '1000', '0.1'), 201);
    expectStatus(await admin('/catalog/products/' + vase.id + '/recipe', { method: 'PUT', body: { wastePercent: '0', inputs: [{ inputId: filament.id, unitId: unit.id, quantity: '10' }] } }), 200);
    const printer = expectStatus(await post('/production/printers', { name: sku('APV-IMPRESSORA'), powerWatts: '200', hourlyCost: '1' }), 201);
    const maker = await session('APV-PRODUZ', ['quotes:operate', 'production:operate']);
    const seller = await session('APV-VENDE', ['quotes:operate', 'sales:operate']);
    const quote = async (quantity, fromStock = '0') => expectStatus(await seller('/quotes', { method: 'POST', body: {
      customerName: 'Cliente da aprovação', title: 'Vasos', slots: [{ printerId: printer.id, minutes: 60 }], discountPercent: '10',
      items: [{ productId: vase.id, quantity, fromStock, salePrice: '20' }],
    } }), 201);
    const approve = (caller, id, mode) => caller('/quotes/' + id + '/approve', { method: 'POST', body: { mode } });
    const sale = async id => expectStatus(await admin('/sales?search=' + (await db.sale.findUniqueOrThrow({ where: { id } })).number), 200).sales.find(row => row.id === id);
    const start = id => post('/production/orders/' + id + '/start', { startedAt: '2027-04-01T10:00:00.000Z' });
    const finish = (id, lost = '0', extra = {}) => post('/production/orders/' + id + '/finish', { finishedAt: '2027-04-01T11:00:00.000Z', items: [{ productId: vase.id, lost }], inputs: [], ...extra });
    const held = async () => expectStatus(await admin('/stock'), 200).products.find(row => row.id === vase.id).reserved;
    const adjust = quantity => post('/stock/movements', { productId: vase.id, unitId: unit.id, kind: 'ADJUSTMENT', quantity, reason: 'Peças prontas', acknowledgeNoInputs: true });

    // Each choice needs the module of what it opens, and a sale without pieces leaves the quote open.
    const ready = await quote('4');
    expectStatus(await approve(maker, ready.id, 'SALE'), 403);
    expectStatus(await approve(seller, ready.id, 'ORDER_SALE'), 403);
    expectStatus(await approve(maker, ready.id, 'ORDER_SALE'), 403);
    expectStatus(await approve(seller, ready.id, 'SALE'), 409);
    assert.equal((await db.quote.findUniqueOrThrow({ where: { id: ready.id } })).status, 'DRAFT');
    expectStatus(await adjust('6'), 201);
    const sold = expectStatus(await approve(seller, ready.id, 'SALE'), 200);
    assert.equal(sold.productionOrder, null);
    const plain = await sale(sold.saleLink.id);
    assert.deepEqual([plain.status, plain.total, plain.order, plain.quote.number], ['DRAFT', '72', null, ready.number]);
    assert.equal(await held(), '4');

    // Made to order: the order holds the pieces from stock and the sale does not hold them twice.
    const ordered = expectStatus(await approve(admin, (await quote('5', '2')).id, 'ORDER_SALE'), 200);
    const [orderId, saleId] = [ordered.productionOrder.id, ordered.saleLink.id];
    assert.equal(await held(), '6');
    let linked = await sale(saleId);
    assert.deepEqual([linked.order.status, linked.cost, linked.actions], ['PLANNED', undefined, ['edit', 'conclude']]);
    expectStatus(await admin('/sales/' + saleId, { method: 'DELETE' }), 409);
    const edit = (quantity, salePrice) => admin('/sales/' + saleId, { method: 'PATCH', body: { customerName: 'Cliente da aprovação', discountPercent: '0', items: [{ productId: vase.id, quantity, salePrice }] } });
    expectStatus(await edit('6', '20'), 409);
    assert.equal(expectStatus(await edit('5', '30'), 200).total, '150');

    // Concluded before the order, the sale only bills. The order can no longer be canceled, and it delivers when it ends.
    const billed = expectStatus(await post('/sales/' + saleId + '/conclude', {}), 200);
    assert.deepEqual([billed.status, billed.waitingDelivery, billed.installments.length], ['DONE', true, 1]);
    assert.equal(await db.movement.count({ where: { saleId } }), 0);
    expectStatus(await post('/production/orders/' + orderId + '/cancel', { inputs: [] }), 409);
    expectStatus(await post('/sales/' + saleId + '/deliver', {}), 409);
    expectStatus(await start(orderId), 200);
    expectStatus(await finish(orderId, '0', { shipOut: true }), 400);
    const made = expectStatus(await finish(orderId), 200);
    assert.deepEqual([made.sale.values, made.linkedSale.id], [null, saleId]);
    linked = await sale(saleId);
    assert.equal(linked.waitingDelivery, false);
    assert.deepEqual((await db.movement.findMany({ where: { saleId } })).map(row => [row.kind, row.quantity.toFixed()]), [['SALE_OUT', '-5']]);
    // The sale costs what the order cost, plus the two pieces it took from stock.
    const fromStock = Number(made.items[0].stockUnitCost ?? 0) * 2;
    assert.ok(Math.abs(Number(linked.cost) - Number(made.totalCost) - fromStock) < 1e-6);
    assert.equal(await held(), '4');

    // A lost piece goes to a new pending plate, so the order and its sale wait for it, and the sale delivers when it ends.
    const short = expectStatus(await approve(admin, (await quote('3')).id, 'ORDER_SALE'), 200);
    const shortId = short.productionOrder.id;
    expectStatus(await post('/sales/' + short.saleLink.id + '/conclude', {}), 200);
    expectStatus(await start(shortId), 200);
    const partial = expectStatus(await finish(shortId, '1'), 200);
    assert.equal(partial.status, 'PRINTING');
    assert.deepEqual(partial.slots.map(slot => [slot.position, slot.status, slot.items[0].quantity]), [[1, 'DONE', '3'], [2, 'PENDING', '1']]);
    assert.equal((await sale(short.saleLink.id)).waitingDelivery, true);
    expectStatus(await post('/production/orders/' + shortId + '/start', { startedAt: '2027-04-01T12:00:00.000Z', position: 2 }), 200);
    const complete = expectStatus(await finish(shortId, '0', { finishedAt: '2027-04-01T13:00:00.000Z' }), 200);
    assert.deepEqual([complete.status, complete.items[0].good], ['DONE', '3']);
    const waiting = await sale(short.saleLink.id);
    assert.deepEqual([waiting.waitingDelivery, waiting.items[0].short], [false, '0']);
    assert.deepEqual((await db.movement.findMany({ where: { saleId: short.saleLink.id } })).map(row => [row.kind, row.quantity.toFixed()]), [['SALE_OUT', '-3']]);

    // Canceling the order turns its sale into an ordinary draft, which is reviewed against the stock or deleted.
    const dropped = expectStatus(await approve(admin, (await quote('7')).id, 'ORDER_SALE'), 200);
    expectStatus(await post('/production/orders/' + dropped.productionOrder.id + '/cancel', { inputs: [] }), 200);
    const orphan = await sale(dropped.saleLink.id);
    assert.deepEqual([orphan.status, orphan.order.status, orphan.items[0].short, orphan.actions], ['DRAFT', 'CANCELED', '7', ['edit', 'conclude', 'delete']]);
    expectStatus(await post('/sales/' + orphan.id + '/conclude', {}), 409);
    expectStatus(await admin('/sales/' + orphan.id, { method: 'DELETE' }), 200);

    // A sale canceled before its order ends has nothing to bring back.
    const early = expectStatus(await approve(admin, (await quote('2')).id, 'ORDER_SALE'), 200);
    expectStatus(await post('/sales/' + early.saleLink.id + '/conclude', {}), 200);
    expectStatus(await post('/sales/' + early.saleLink.id + '/cancel', { reason: 'Cliente desistiu' }), 200);
    assert.equal(await db.movement.count({ where: { saleId: early.saleLink.id } }), 0);
    expectStatus(await post('/production/orders/' + early.productionOrder.id + '/cancel', { inputs: [] }), 200);
  });

  await t.test('compras: permissões, produto repetido, rateio, atomicidade e estorno', async () => {
    const day = new Intl.DateTimeFormat('sv-SE', { timeZone: 'America/Sao_Paulo' }).format(new Date());
    const purchase = (items, extra = {}) => ({ purchaseDate: day, items, ...extra });
    const line = (product, quantity, totalCost, unitId = unit.id) => ({ productId: product.id, unitId, quantity, totalCost });
    const none = await session('COMPRA-NADA', ['catalog:view']);
    const viewer = await session('COMPRA-VER', ['purchases:view']);
    const operator = await session('COMPRA-OPERA', ['purchases:operate']);
    const registrar = await session('COMPRA-CAD', ['registrations:operate']);
    const first = await createProduct('COMPRA-A', unit.id);
    const second = await createProduct('COMPRA-B', unit.id);
    const body = purchase([line(first, '1', '10')]);

    expectStatus(await none('/purchases'), 403);
    expectStatus(await none('/purchases', { method: 'POST', body }), 403);
    expectStatus(await viewer('/purchases'), 200);
    expectStatus(await viewer('/purchases/options'), 403);
    expectStatus(await viewer('/purchases', { method: 'POST', body }), 403);
    expectStatus(await none('/suppliers'), 403);
    expectStatus(await operator('/suppliers', { method: 'POST', body: { name: sku('FORN-X') } }), 403);
    const supplier = expectStatus(await registrar('/suppliers', { method: 'POST', body: { name: sku('FORN'), document: '12.345.678/0001-95' } }), 201);
    assert.equal(supplier.document, '12345678000195');
    const options = expectStatus(await operator('/purchases/options'), 200);
    assert.ok(options.suppliers.some(row => row.id === supplier.id));
    assert.equal(JSON.stringify(options.products).includes('currentCost'), false);

    // Repeated lines become one entry with the combined cost, and the extra cost stays out of the average.
    const posted = expectStatus(await operator('/purchases', { method: 'POST', body: purchase(
      [line(first, '2', '10'), line(second, '1', '30'), line(first, '2', '30')],
      { supplierId: supplier.id, documentNumber: 'NF-1', purchaseDate: '2026-01-15', costs: [{ title: 'Frete', mode: 'VALUE', value: '10', split: 'QUANTITY' }, { title: 'Taxa', mode: 'PERCENT', value: '10', split: 'VALUE' }] },
    ) }), 201);
    let row = await productRow(first.id);
    // Freight 10 over 5 pieces gives 8 to this item; the 7 of the fee follow the value, 40 of 70, so 4. Together 12 over 4 pieces.
    assert.deepEqual([row.quantity.toString(), row.currentCost.toString(), row.lastPurchaseCost.toString(), row.lastPurchaseExpense.toString()], ['4', '10', '10', '3']);
    assert.equal(row.lastSupplierId, supplier.id);
    assert.equal(row.lastPurchaseAt.toISOString().slice(0, 10), '2026-01-15');
    assert.equal((await productMovements(first.id, 'PURCHASE')).length, 1);
    const details = expectStatus(await viewer('/purchases/' + posted.id), 200);
    assert.deepEqual([details.goodsTotal, details.costsTotal, details.reversalBlock], ['70', '17', null]);
    assert.equal(details.items.reduce((total, item) => total + Number(item.expenseTotal), 0), 17);
    assert.equal(JSON.stringify(details).includes('previousCost'), false);

    // A failure on the last line leaves nothing behind.
    const inactive = await createProduct('COMPRA-INATIVO', unit.id);
    await db.product.update({ where: { id: inactive.id }, data: { active: false } });
    const before = await db.purchase.count();
    expectStatus(await operator('/purchases', { method: 'POST', body: purchase([line(first, '1', '99'), line(inactive, '1', '1')]) }), 409);
    assert.equal(await db.purchase.count(), before);
    assert.equal((await productRow(first.id)).quantity.toString(), '4');
    expectStatus(await operator('/purchases', { method: 'POST', body: purchase([line(first, '1', '1')], { purchaseDate: '2999-01-01' }) }), 400);

    // Informative data changes without touching stock, and reaches the product summary.
    expectStatus(await viewer('/purchases/' + posted.id, { method: 'PATCH', body: { purchaseDate: '2026-01-20' } }), 403);
    expectStatus(await operator('/purchases/' + posted.id, { method: 'PATCH', body: { purchaseDate: '2026-01-20', documentNumber: 'NF-2', supplierId: supplier.id } }), 200);
    row = await productRow(first.id);
    assert.equal(row.lastPurchaseAt.toISOString().slice(0, 10), '2026-01-20');
    assert.equal(row.quantity.toString(), '4');

    // A later purchase blocks the older one; reversing the newest restores the state before it.
    const later = expectStatus(await operator('/purchases', { method: 'POST', body: purchase([line(first, '4', '80')]) }), 201);
    assert.equal((await productRow(first.id)).currentCost.toString(), '15');
    expectStatus(await operator('/purchases/' + posted.id + '/reversal', { method: 'POST', body: { reason: 'Erro' } }), 409);
    expectStatus(await viewer('/purchases/' + later.id + '/reversal', { method: 'POST', body: { reason: 'Erro' } }), 403);
    expectStatus(await operator('/purchases/' + later.id + '/reversal', { method: 'POST', body: {} }), 400);
    expectStatus(await operator('/purchases/' + later.id + '/reversal', { method: 'POST', body: { reason: 'Nota errada' } }), 201);
    row = await productRow(first.id);
    assert.deepEqual([row.quantity.toString(), row.currentCost.toString(), row.lastPurchaseCost.toString(), row.lastPurchaseExpense.toString()], ['4', '10', '10', '3']);
    assert.equal(row.lastPurchaseAt.toISOString().slice(0, 10), '2026-01-20');
    assert.equal(row.lastSupplierId, supplier.id);
    assert.equal((await productMovements(first.id, 'PURCHASE_REVERSAL')).length, 1);
    expectStatus(await operator('/purchases/' + later.id + '/reversal', { method: 'POST', body: { reason: 'De novo' } }), 409);
    expectStatus(await operator('/purchases/' + later.id, { method: 'PATCH', body: { purchaseDate: day } }), 409);

    // Any later movement blocks the reversal.
    expectStatus(await movement(first.id, unit.id, 'OUT', '1'), 201);
    assert.match(expectStatus(await viewer('/purchases/' + posted.id), 200).reversalBlock, /movimentação ou alteração posterior/);
    expectStatus(await operator('/purchases/' + posted.id + '/reversal', { method: 'POST', body: { reason: 'Tarde' } }), 409);
    assert.equal((await productRow(second.id)).quantity.toString(), '1', 'o bloqueio de um item barra a compra inteira');

    // The free balance must cover the reversal when a running print holds the input.
    const held = await createProduct('COMPRA-RESERVA', unit.id);
    const heldPurchase = expectStatus(await operator('/purchases', { method: 'POST', body: purchase([line(held, '5', '5')]) }), 201);
    const printer = await db.printer.create({ data: { name: sku('COMPRA-IMP'), powerWatts: '100', hourlyCost: '1' } });
    const piece = await createProduct('COMPRA-PECA', unit.id);
    const adminUser = await db.user.findUniqueOrThrow({ where: { email: adminEmail } });
    const order = await db.productionOrder.create({ data: {
      status: 'PRINTING', printerId: printer.id, userId: adminUser.id, plannedStart: new Date(), estimatedMinutes: 10, expectedEnd: new Date(),
      items: { create: { productId: piece.id, planned: '1', consumption: { create: { inputId: held.id, planned: '2' } } } },
    } });
    assert.match(expectStatus(await viewer('/purchases/' + heldPurchase.id), 200).reversalBlock, /reservado/);
    expectStatus(await operator('/purchases/' + heldPurchase.id + '/reversal', { method: 'POST', body: { reason: 'Reservado' } }), 409);
    assert.equal((await productRow(held.id)).quantity.toString(), '5');
    await db.productionOrder.update({ where: { id: order.id }, data: { status: 'CANCELED' } });

    // A converted purchase keeps its data editable, without a reversal.
    const convertedMovement = await db.movement.create({ data: { kind: 'PURCHASE', quantity: '1', unitCost: '1', reason: 'Antiga', productId: second.id, userId: adminUser.id } });
    const converted = await db.purchase.create({ data: {
      purchaseDate: new Date('2025-01-01'), goodsTotal: '1', converted: true, userId: adminUser.id,
      items: { create: { productId: second.id, movementId: convertedMovement.id, declaredQuantity: '1', declaredUnit: unit.symbol, quantity: '1', goodsTotal: '1', unitCost: '1' } },
    } });
    expectStatus(await operator('/purchases/' + converted.id + '/reversal', { method: 'POST', body: { reason: 'Antiga' } }), 409);
    expectStatus(await operator('/purchases/' + converted.id, { method: 'PATCH', body: { purchaseDate: '2025-01-02', documentNumber: 'ANTIGA' } }), 200);

    // A supplier with history is inactivated, not removed, and leaves the purchase form.
    expectStatus(await registrar('/suppliers/' + supplier.id, { method: 'DELETE' }), 409);
    expectStatus(await registrar('/suppliers/' + supplier.id, { method: 'PATCH', body: { name: supplier.name, active: false } }), 200);
    expectStatus(await operator('/purchases', { method: 'POST', body: purchase([line(first, '1', '1')], { supplierId: supplier.id }) }), 409);
    await waitForAuditEvent({ action: 'Estornar compra' }, item => item.targetId === later.id && item.status === 201);
  });

  await t.test('correção de compra: só com estorno bloqueado, troca o produto, devolve a média e não estorna depois', async () => {
    const day = new Intl.DateTimeFormat('sv-SE', { timeZone: 'America/Sao_Paulo' }).format(new Date());
    const line = (product, quantity, totalCost) => ({ productId: product.id, unitId: unit.id, quantity, totalCost });
    const operator = await session('CORRIGE-OPERA', ['purchases:operate', 'purchases:view']);
    const onlyCorrect = await session('CORRIGE-SO', ['purchases:correct']);
    const corrector = await session('CORRIGE-COMPRA', ['purchases:view', 'purchases:correct']);
    const costly = await session('CORRIGE-CUSTO', ['purchases:view', 'purchases:correct', 'stock:view']);
    const wrong = await createProduct('CORRIGE-ERRADO', unit.id);
    const right = await createProduct('CORRIGE-CERTO', unit.id);
    expectStatus(await operator('/purchases', { method: 'POST', body: { purchaseDate: '2026-01-10', items: [line(wrong, '10', '200')] } }), 201);
    const posted = expectStatus(await operator('/purchases', { method: 'POST', body: { purchaseDate: day, documentNumber: 'NF-9', items: [line(wrong, '10', '100')] } }), 201);
    assert.equal((await productRow(wrong.id)).currentCost.toString(), '15');
    const fix = { purchaseDate: day, documentNumber: 'NF-9', reason: 'Filamento lançado errado', items: [line(right, '10', '100')] };

    // While the reversal still works, it is the way: it leaves no difference behind.
    expectStatus(await costly('/purchases/' + posted.id + '/correction/preview', { method: 'POST', body: fix }), 409);
    expectStatus(await movement(wrong.id, unit.id, 'OUT', '4'), 201);
    expectStatus(await operator('/purchases/' + posted.id + '/correction/preview', { method: 'POST', body: fix }), 403);
    expectStatus(await onlyCorrect('/purchases/' + posted.id + '/correction/preview', { method: 'POST', body: fix }), 403);
    expectStatus(await operator('/purchases/' + posted.id + '/correction/options'), 403);
    const correctionOptions = expectStatus(await corrector('/purchases/' + posted.id + '/correction/options'), 200);
    assert.ok(correctionOptions.products.some(product => product.id === right.id));
    assert.equal(JSON.stringify(correctionOptions.products).includes('salePrice'), false);
    expectStatus(await corrector('/purchases/' + posted.id + '/correction/preview', { method: 'POST', body: { ...fix, reason: '' } }), 400);

    // Averages and balances reveal stock values, so they only reach whoever sees stock.
    const hidden = expectStatus(await corrector('/purchases/' + posted.id + '/correction/preview', { method: 'POST', body: fix }), 200);
    assert.equal(hidden.averages, undefined);
    assert.equal(JSON.stringify(hidden.moves).includes('unitCost'), false);
    const preview = expectStatus(await costly('/purchases/' + posted.id + '/correction/preview', { method: 'POST', body: fix }), 200);
    assert.deepEqual(preview.moves.map(row => [row.sku, row.kind, row.quantity]).sort(), [
      [right.sku, 'PURCHASE_ADJUST_IN', '10'], [wrong.sku, 'PURCHASE_ADJUST_OUT', '-10'],
    ].sort());
    const averages = Object.fromEntries(preview.averages.map(row => [row.sku, row.after]));
    assert.deepEqual([averages[wrong.sku], averages[right.sku]], ['20', '10']);
    assert.equal((await productRow(wrong.id)).quantity.toString(), '16', 'a prévia não grava nada');

    // A stale preview is refused, and the confirmed one moves stock, restores the first purchase's cost and rewrites the items.
    expectStatus(await costly('/purchases/' + posted.id + '/correction', { method: 'POST', body: { ...fix, expectedRevision: 1, stock: preview.stock } }), 409);
    expectStatus(await corrector('/purchases/' + posted.id + '/correction', { method: 'POST', body: { ...fix, expectedRevision: preview.revision, stock: preview.stock } }), 200);
    let row = await productRow(wrong.id);
    assert.deepEqual([row.quantity.toString(), row.currentCost.toString(), row.lastPurchaseCost.toString()], ['6', '20', '20']);
    assert.equal(row.lastPurchaseAt.toISOString().slice(0, 10), '2026-01-10');
    row = await productRow(right.id);
    assert.deepEqual([row.quantity.toString(), row.currentCost.toString(), row.lastPurchaseCost.toString()], ['10', '10', '10']);
    assert.equal((await productMovements(wrong.id, 'PURCHASE')).length, 2, 'a entrada original continua no histórico');
    let details = expectStatus(await corrector('/purchases/' + posted.id), 200);
    assert.deepEqual(details.items.map(item => item.sku), [right.sku]);
    assert.equal(details.revision, 1);
    assert.match(details.reversalBlock, /corrigida/);
    expectStatus(await operator('/purchases/' + posted.id + '/reversal', { method: 'POST', body: { reason: 'Depois' } }), 409);

    // A corrected purchase takes further corrections, and a new cost reaches the average for what is still in stock.
    const second = { ...fix, reason: 'Valor da nota', items: [line(right, '10', '150')] };
    const again = expectStatus(await costly('/purchases/' + posted.id + '/correction/preview', { method: 'POST', body: second }), 200);
    assert.deepEqual([again.moves.length, again.costInStock, again.costIssued], [0, '50', '0']);
    expectStatus(await costly('/purchases/' + posted.id + '/correction', { method: 'POST', body: { ...second, expectedRevision: again.revision, stock: again.stock } }), 200);
    assert.equal((await productRow(right.id)).currentCost.toString(), '15');
    expectStatus(await costly('/purchases/' + posted.id + '/correction/preview', { method: 'POST', body: second }), 400);

    const revisions = expectStatus(await corrector('/purchases/' + posted.id + '/revisions'), 200);
    assert.deepEqual(revisions.map(item => [item.number, item.reason]), [[2, 'Valor da nota'], [1, 'Filamento lançado errado']]);
    assert.equal(revisions[0].costInStock, undefined);
    assert.equal(expectStatus(await costly('/purchases/' + posted.id + '/revisions'), 200)[0].costInStock, '50');
    details = expectStatus(await corrector('/purchases/' + posted.id), 200);
    assert.equal(details.goodsTotal, '150');
    await waitForAuditEvent({ action: 'Corrigir compra' }, item => item.targetId === posted.id && item.status === 200);
  });

  await t.test('documentos de compra: permissões, limite, tipos, filtros e nenhum arquivo órfão', async () => {
    const fileRootFiles = () => readdirSync(process.env.FILE_STORAGE_DIR, { recursive: true, withFileTypes: true }).filter(entry => entry.isFile()).length;
    const pdf = Buffer.from('%PDF-1.7 nota');
    const form = (bytes, name, type = 'INVOICE') => {
      const body = new FormData();
      if (type) body.append('type', type);
      body.append('file', new Blob([bytes]), name);
      return body;
    };
    const none = await session('DOC-NADA', ['stock:operate']);
    const viewer = await session('DOC-VER', ['purchases:view']);
    const operator = await session('DOC-OPERA', ['purchases:operate']);
    const supplier = expectStatus(await post('/suppliers', { name: sku('FORN-DOC') }), 201);
    const product = await createProduct('DOC-A', unit.id);
    const otherProduct = await createProduct('DOC-B', unit.id);
    const buy = (item, extra) => post('/purchases', { purchaseDate: '2026-03-10', items: [{ productId: item.id, unitId: unit.id, quantity: '1', totalCost: '10' }], ...extra });
    // Letters only: a search by the purchase's number also matches part of a document number, so a digit here could match by chance.
    const code = run.replace(/\d/g, digit => 'GHIJKLMNOP'[digit]);
    const purchase = expectStatus(await buy(product, { supplierId: supplier.id, documentNumber: code + '_NF' }), 201);
    const other = expectStatus(await buy(otherProduct, { purchaseDate: '2026-04-20', documentNumber: code + 'XNF' }), 201);
    const path = '/purchases/' + purchase.id + '/documents';
    const before = fileRootFiles();

    expectStatus(await request(path), 401);
    expectStatus(await none(path), 403);
    expectStatus(await none('/purchase-documents'), 403);
    expectStatus(await none('/purchase-documents/filters'), 403);
    expectStatus(await none(path, { method: 'POST', body: form(pdf, 'a.pdf') }), 403);
    expectStatus(await viewer(path, { method: 'POST', body: form(pdf, 'a.pdf') }), 403);

    // Refused uploads leave nothing behind: limit, blocked or wrong type, renamed content, missing type.
    expectStatus(await operator(path, { method: 'POST', body: form(Buffer.concat([pdf, Buffer.alloc(20 * 1024 * 1024)]), 'grande.pdf') }), 413);
    expectStatus(await operator(path, { method: 'POST', body: form('MZ', 'setup.exe') }), 415);
    expectStatus(await operator(path, { method: 'POST', body: form('<svg/>', 'a.svg') }), 415);
    expectStatus(await operator(path, { method: 'POST', body: form('PK', 'a.zip') }), 415);
    expectStatus(await operator(path, { method: 'POST', body: form('MZ executavel', 'nota.pdf') }), 415);
    expectStatus(await operator(path, { method: 'POST', body: form('texto comum', 'nota.pdf') }), 415);
    expectStatus(await operator(path, { method: 'POST', body: form(pdf, 'a.pdf', 'NADA') }), 400);
    expectStatus(await operator(path, { method: 'POST', body: form(pdf, 'a.pdf', null) }), 400);
    expectStatus(await operator('/purchases/' + randomUUID() + '/documents', { method: 'POST', body: form(pdf, 'a.pdf') }), 404);
    assert.equal(fileRootFiles(), before, 'envios recusados não deixam arquivo');

    const invoice = expectStatus(await operator(path, { method: 'POST', body: form(pdf, 'nota.pdf') }), 201);
    assert.equal('storageKey' in invoice, false);
    const audit = await waitForAuditEvent({ action: 'Anexar documento da compra' }, event => event.targetId === purchase.id && event.status === 201);
    assert.equal(audit.details.after.Arquivo, 'nota.pdf');
    assert.equal(audit.details.context['Tipo do documento'], 'Nota fiscal');
    const xml = expectStatus(await operator('/purchases/' + other.id + '/documents', { method: 'POST', body: form('<?xml version="1.0"?><nfe/>', 'nfe.xml', 'RECEIPT') }), 201);

    // Converted and reversed purchases still accept documents.
    expectStatus(await operator('/purchases/' + other.id + '/reversal', { method: 'POST', body: { reason: 'Teste' } }), 201);
    const late = expectStatus(await operator('/purchases/' + other.id + '/documents', { method: 'POST', body: form(pdf, 'estorno.pdf', 'OTHER') }), 201);
    const adminUser = await db.user.findUniqueOrThrow({ where: { email: adminEmail } });
    const oldMovement = await db.movement.create({ data: { kind: 'PURCHASE', quantity: '1', unitCost: '1', reason: 'Antiga', productId: otherProduct.id, userId: adminUser.id } });
    const converted = await db.purchase.create({ data: {
      purchaseDate: new Date('2025-01-01'), goodsTotal: '1', converted: true, userId: adminUser.id,
      items: { create: { productId: otherProduct.id, movementId: oldMovement.id, declaredQuantity: '1', declaredUnit: unit.symbol, quantity: '1', goodsTotal: '1', unitCost: '1' } },
    } });
    const old = expectStatus(await operator('/purchases/' + converted.id + '/documents', { method: 'POST', body: form(pdf, 'antiga.pdf', 'QUOTE') }), 201);

    // A file is only reached through its own purchase.
    expectStatus(await none(path + '/' + invoice.id + '/download'), 403);
    expectStatus(await viewer('/purchases/' + other.id + '/documents/' + invoice.id + '/download'), 404);
    expectStatus(await operator('/purchases/' + other.id + '/documents/' + invoice.id, { method: 'DELETE' }), 404);
    const download = await viewer(path + '/' + invoice.id + '/download');
    expectStatus(download, 200);
    assert.equal(Buffer.from(download.data).toString(), pdf.toString());
    assert.deepEqual(expectStatus(await viewer(path), 200).map(row => row.id), [invoice.id]);

    // Filters. Each search is narrowed to this run through its product or document number.
    const search = async query => expectStatus(await viewer('/purchase-documents?' + new URLSearchParams(query)), 200);
    const ids = async query => (await search(query)).documents.map(row => row.id).sort();
    const sorted = list => [...list].sort();
    assert.deepEqual(await ids({ supplierId: supplier.id }), [invoice.id]);
    assert.deepEqual(await ids({ productId: otherProduct.id }), sorted([xml.id, late.id, old.id]));
    assert.deepEqual(await ids({ productId: otherProduct.id, type: 'RECEIPT' }), [xml.id]);
    assert.deepEqual(await ids({ productId: otherProduct.id, from: '2026-04-01', to: '2026-04-30' }), sorted([xml.id, late.id]));
    assert.deepEqual(await ids({ productId: otherProduct.id, to: '2025-12-31' }), [old.id]);
    assert.deepEqual(await ids({ number: code.toLowerCase() + '_nf' }), [invoice.id], 'o sublinhado é literal');
    assert.deepEqual(await ids({ number: String(converted.number) }), [old.id]);
    expectStatus(await viewer('/purchase-documents?from=2026-02-01&to=2026-01-01'), 400);
    expectStatus(await viewer('/purchase-documents?sort=storageKey:asc'), 400);
    expectStatus(await viewer('/purchase-documents?page=0'), 400);

    // Sorting and paging happen on the server.
    const names = async (sort, page = 1) => (await search({ productId: otherProduct.id, sort, page })).documents.map(row => row.originalName);
    assert.deepEqual(await names('name:asc'), ['antiga.pdf', 'estorno.pdf', 'nfe.xml']);
    assert.deepEqual(await names('name:desc'), ['nfe.xml', 'estorno.pdf', 'antiga.pdf']);
    assert.deepEqual((await names('purchaseDate:asc'))[0], 'antiga.pdf');
    const page = await search({ productId: otherProduct.id, page: 2 });
    assert.deepEqual([page.total, page.page, page.documents.length], [3, 2, 0]);
    assert.equal(JSON.stringify(await search({ productId: otherProduct.id })).includes('storageKey'), false);
    const filters = expectStatus(await viewer('/purchase-documents/filters'), 200);
    assert.ok(filters.suppliers.some(row => row.id === supplier.id));
    assert.ok(filters.products.some(row => row.id === product.id));
    assert.equal(JSON.stringify(filters).includes('currentCost'), false);

    // Removing clears the row and the content.
    expectStatus(await viewer(path + '/' + invoice.id, { method: 'DELETE' }), 403);
    const filesBefore = fileRootFiles();
    expectStatus(await operator(path + '/' + invoice.id, { method: 'DELETE' }), 200);
    assert.equal(await db.storedFile.count({ where: { id: invoice.id } }), 0);
    assert.equal(await db.purchaseDocument.count({ where: { fileId: invoice.id } }), 0);
    assert.equal(fileRootFiles(), filesBefore - 1, 'excluir não deixa arquivo órfão');
    await waitForAuditEvent({ action: 'Excluir documento da compra' }, event => event.targetId === purchase.id && event.status === 200);
  });

  await t.test('carga inicial: colunas de compra, fornecedor desconhecido e lote sem gravação parcial', async () => {
    const supplier = expectStatus(await post('/suppliers', { name: sku('FORN-CARGA') }), 201);
    const workbook = await loadTemplate('/stock/initial/template');
    const sheet = workbook.worksheets[0];
    const put = (line, values) => sheet.getRow(1).eachCell((cell, column) => { if (cell.text in values) sheet.getCell(line, column).value = values[cell.text]; });
    put(2, { SKU: sku('CARGA-A'), Nome: 'Carga A', Unidade: unit.symbol, Quantidade: '4', 'Custo total': '40', 'Data da compra': '15/01/2026', Fornecedor: supplier.name, 'Despesas da compra': '8' });
    put(3, { SKU: sku('CARGA-B'), Nome: 'Carga B', Unidade: unit.symbol, Quantidade: '1', 'Custo total': '1', Fornecedor: sku('INEXISTENTE') });
    const refused = await uploadWorkbook('/stock/initial/preview', workbook);
    expectStatus(refused, 400);
    assert.match(refused.data.message, /Fornecedor desconhecido/);
    assert.equal(await db.product.count({ where: { sku: { in: [sku('CARGA-A'), sku('CARGA-B')] } } }), 0);
    put(3, { Fornecedor: supplier.name });
    const preview = expectStatus(await uploadWorkbook('/stock/initial/preview', workbook), 201);
    assert.equal(preview.rows[0].purchaseExpenses, '8');
    expectStatus(await post('/stock/initial/' + preview.id + '/confirm', {}), 201);
    const row = await db.product.findUniqueOrThrow({ where: { sku: sku('CARGA-A') } });
    assert.deepEqual([row.currentCost.toString(), row.lastPurchaseCost.toString(), row.lastPurchaseExpense.toString(), row.lastSupplierId], ['10', '10', '2', supplier.id]);
    assert.equal(row.lastPurchaseAt.toISOString().slice(0, 10), '2026-01-15');
    assert.equal(await db.purchaseItem.count({ where: { productId: row.id } }), 0, 'a carga não vira compra');
  });

  // It wipes the operations of the whole database, so it stays the last subtest: nothing else runs after it.
  await t.test('zerar operações: apaga compras, vendas, orçamentos, ordens, estoque e auditoria, e mantém cadastros, usuários e banco', async () => {
    const { resetOperations } = require('../dist/api/reset-operations.js');
    const adminUser = await db.user.findUniqueOrThrow({ where: { email: adminEmail } });
    const product = await createProduct('ZERAR', unit.id);
    expectStatus(await movement(product.id, unit.id, 'PURCHASE', '10', '4'), 201);
    expectStatus(await movement(product.id, unit.id, 'OUT', '1'), 201);
    expectStatus(await post('/stock/inventory/preview', { rows: [{ sku: product.sku, quantity: '8', unit: unit.symbol }] }), 201);
    const customer = expectStatus(await post('/customers', { name: sku('Cliente do reset') }), 201);
    const sale = expectStatus(await post('/sales', {
      customerId: customer.id, items: [{ productId: product.id, quantity: '2', salePrice: '10' }], installments: [{ dueDate: '2099-01-10', amount: '20' }],
    }), 201);
    const printer = expectStatus(await post('/production/printers', { name: sku('ZERAR-IMPRESSORA'), powerWatts: '100', hourlyCost: '1' }), 201);
    // The quote and the order go straight to the database, so this test only depends on their tables.
    await db.quote.create({ data: {
      customerName: 'Cliente do reset', title: 'Reset', estimatedMinutes: 60, validUntil: new Date('2099-01-01'), printerId: printer.id, userId: adminUser.id,
      slots: { create: [{ position: 1, printerId: printer.id, minutes: 60 }] },
    } });
    await db.productionOrder.create({ data: {
      printerId: printer.id, userId: adminUser.id, plannedStart: new Date(), estimatedMinutes: 60, expectedEnd: new Date(),
      slots: { create: [{ position: 1, printerId: printer.id, minutes: 60 }] },
    } });
    // Each event is completed just after its response, so the reset waits for the last ones.
    for (let tries = 0; await db.auditEvent.count({ where: { completedAt: null } }) && tries < 80; tries++) await delay(25);
    assert.ok(sale.number > 0);

    const operations = ['purchase', 'purchaseItem', 'movement', 'inventoryBatch', 'sale', 'saleItem', 'saleInstallment', 'quote', 'quoteSlot', 'productionOrder', 'productionSlot', 'auditEvent'];
    const registers = ['user', 'profile', 'session', 'bankConnection', 'bankBalance', 'bankDay', 'product', 'unit', 'customer', 'printer', 'supplier', 'paymentMethod', 'costItem', 'kit'];
    const count = model => db[model].count();
    for (const model of operations) assert.ok(await count(model) > 0, model + ' precisa ter linha antes do reset');
    const kept = Object.fromEntries(await Promise.all(registers.map(async model => [model, await count(model)])));

    const removed = await resetOperations(db);
    assert.ok(removed.find(([label]) => label === 'Vendas')[1] > 0);
    for (const model of operations) assert.equal(await count(model), 0, model + ' devia sumir');
    for (const model of registers) assert.equal(await count(model), kept[model], model + ' devia ficar');
    const row = await productRow(product.id);
    assert.deepEqual([row.quantity.toFixed(), row.currentCost, row.lastPurchaseCost, row.lastSupplierId, row.revision], ['0', null, null, null, 0]);
    assert.equal((await db.customer.findUniqueOrThrow({ where: { id: customer.id } })).name, customer.name);
    // The session survives, and the numbering starts again at 1.
    expectStatus(await movement(product.id, unit.id, 'PURCHASE', '1', '4'), 201);
    assert.deepEqual((await db.purchase.findMany({ select: { number: true } })).map(row => row.number), [1]);
  });
});
