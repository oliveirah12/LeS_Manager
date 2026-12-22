const assert = require('node:assert/strict');
const { test } = require('node:test');
const {
  customerBlock, customerCopy, customerFields, customerUpdateFields, documentField, formatDocument, saleCustomerFields, validCnpj, validCpf,
} = require('../dist/api/customers/rules.js');
const { z } = require('zod');

test('a CPF and a CNPJ are checked by their digits, and the alphanumeric CNPJ too', () => {
  assert.equal(validCpf('52998224725'), true);
  assert.equal(validCpf('52998224724'), false);
  assert.equal(validCpf('11111111111'), false);
  assert.equal(validCnpj('11222333000181'), true);
  assert.equal(validCnpj('11222333000180'), false);
  assert.equal(validCnpj('00000000000000'), false);
  // The format the Receita Federal adopts from July 2026: letters in the first 12 characters, digits at the end.
  assert.equal(validCnpj('12ABC34501DE35'), true);
  assert.equal(validCnpj('12ABC34501DE36'), false);
});

test('a document is stored without punctuation, so the same one typed two ways is one customer', () => {
  assert.equal(documentField.parse('529.982.247-25'), '52998224725');
  assert.equal(documentField.parse(' 11.222.333/0001-81 '), '11222333000181');
  assert.equal(documentField.parse('12.abc.345/01de-35'), '12ABC34501DE35');
  assert.equal(documentField.safeParse('123.456.789-00').success, false);
  assert.equal(formatDocument('52998224725'), '529.982.247-25');
  assert.equal(formatDocument('12ABC34501DE35'), '12.ABC.345/01DE-35');
});

test('only the name is required, blanks become null, and the ZIP code and the state are normalized', () => {
  const customer = customerFields.parse({ name: 'Ana', document: '', zipCode: '01310100', state: 'sp', email: 'Ana@Exemplo.com' });
  assert.deepEqual([customer.document, customer.zipCode, customer.state, customer.email, customer.city, customer.active], [null, '01310-100', 'SP', 'ana@exemplo.com', null, true]);
  assert.equal(customerFields.safeParse({ name: 'Ana', zipCode: '1234' }).success, false);
  assert.equal(customerFields.safeParse({ name: 'Ana', state: 'São Paulo' }).success, false);
  assert.equal(customerFields.safeParse({ name: '' }).success, false);
  // An edit states the situation, so leaving it out never reactivates an inactive customer.
  assert.equal(customerUpdateFields.safeParse({ name: 'Ana' }).success, false);
});

const registered = {
  name: 'Ana Souza', document: '52998224725', contact: '11 99999-0000', email: 'ana@exemplo.com', address: 'Rua A, 1', district: 'Centro',
  zipCode: '01310-100', city: 'São Paulo', state: 'SP',
};

test('a sale copies the registered customer, and what was typed wins over the register', () => {
  const copy = customerCopy({}, registered);
  assert.deepEqual([copy.customerName, copy.customerDocument, copy.customerCity], ['Ana Souza', '52998224725', 'São Paulo']);
  const typed = customerCopy({ customerName: 'Ana S.', customerAddress: 'Rua B, 2', customerEmail: null }, registered);
  assert.deepEqual([typed.customerName, typed.customerAddress, typed.customerEmail, typed.customerZipCode], ['Ana S.', 'Rua B, 2', null, '01310-100']);
});

test('a walk-in customer needs only the name', () => {
  const copy = customerCopy({ customerName: 'Balcão' }, null);
  assert.deepEqual(copy, {
    customerName: 'Balcão', customerContact: null, customerDocument: null, customerEmail: null, customerAddress: null, customerDistrict: null,
    customerZipCode: null, customerCity: null, customerState: null,
  });
  assert.throws(() => customerCopy({ customerName: '  ' }, null), /nome do cliente/);
});

test('the copy fields of a sale go through the same checks, and left out they stay undefined', () => {
  const fields = z.object(saleCustomerFields);
  assert.deepEqual(fields.parse({}), {});
  assert.deepEqual(fields.parse({ customerDocument: '', customerZipCode: '01310100' }), { customerDocument: null, customerZipCode: '01310-100' });
  assert.equal(fields.safeParse({ customerDocument: '111.111.111-11' }).success, false);
  assert.equal(fields.safeParse({ customerId: 'not-an-id' }).success, false);
});

test('a customer in a quote, an order or a sale is inactivated instead of deleted', () => {
  assert.equal(customerBlock({ quotes: 0, orders: 0, sales: 0 }), null);
  for (const usage of [{ quotes: 1, orders: 0, sales: 0 }, { quotes: 0, orders: 1, sales: 0 }, { quotes: 0, orders: 0, sales: 2 }]) {
    assert.match(customerBlock(usage), /Inative/);
  }
});

const { resolveCustomer } = require('../dist/api/customers/resolve.js');
const lookup = (...customers) => ({ customer: { findUnique: async ({ where }) => customers.find(row => row.id === where.id) ?? null } });
const ana = { ...registered, id: 'ana', active: true };
const gone = { ...registered, id: 'gone', name: 'Inativo', active: false };

test('one rule picks the customer of a quote, an order or a sale', async () => {
  const tx = lookup(ana, gone);
  assert.deepEqual(await resolveCustomer(tx, { customerId: 'ana' }), { customerId: 'ana', customerName: 'Ana Souza', customerContact: '11 99999-0000', customer: ana });
  // Typed text wins, null clears and a field left out comes from the register.
  const typed = await resolveCustomer(tx, { customerId: 'ana', customerName: ' Ana S. ', customerContact: null });
  assert.deepEqual([typed.customerName, typed.customerContact], ['Ana S.', null]);
  assert.equal((await resolveCustomer(tx, { customerId: 'ana', customerContact: '  outro ' })).customerContact, 'outro');
  // Without a register the name is required.
  assert.deepEqual(await resolveCustomer(tx, { customerName: 'Balcão' }), { customerId: null, customerName: 'Balcão', customerContact: null, customer: null });
  await assert.rejects(resolveCustomer(tx, { customerId: null, customerName: ' ' }), { status: 400 });
  await assert.rejects(resolveCustomer(tx, { customerId: 'nobody' }), { status: 404 });
});

test('an inactive customer is refused as a new choice and kept where it already is', async () => {
  const tx = lookup(ana, gone);
  await assert.rejects(resolveCustomer(tx, { customerId: 'gone' }), { status: 409 });
  await assert.rejects(resolveCustomer(tx, { customerId: 'gone' }, 'ana'), { status: 409 });
  assert.equal((await resolveCustomer(tx, { customerId: 'gone' }, 'gone')).customerName, 'Inativo');
});
