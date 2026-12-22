const assert = require('node:assert/strict');
const { test } = require('node:test');
// tsx loads the panel's TypeScript directly, without a separate build.
const { require: load } = require('tsx/cjs/api');
const {
  accessible, applyFilters, brl, compareDecimal, decimal, displayDate, fileSize, marginShortfall, nextSort, pageFromHash, sortParam, sortRows, suggestedConsumption, suggestedMinutes, suggestedPrice, yesNo,
} = load('../web/format.ts', __filename);
const { clashingPeriods, dayPeriods, platesFrom, platesPayload, recipeRows, unsharedPieces, withRecipeRows, localValue, monthDays, periodName, siblingsOf } = load('../web/slots.ts', __filename);
const { Prisma } = require('@prisma/client');
const { salePricing } = require('../dist/api/stock/cost.js');

const { productsSummary } = load('../web/format.ts', __filename);

test('the products line adds exact quantities only within one unit', () => {
  const item = (sku, planned, symbol = 'un') => ({ sku, planned, symbol });
  assert.equal(productsSummary([item('PECA', '2.500000000000')]), '2,5 un PECA');
  assert.equal(productsSummary([item('A', '0.1'), item('B', '0.2')]), '2 produtos · 0,3 un');
  assert.equal(productsSummary([item('A', '123456789012345678.000000000001'), item('B', '1')]), '2 produtos · 123.456.789.012.345.679,000000000001 un');
  assert.equal(productsSummary([item('A', '1'), item('B', '5', 'g')]), '2 produtos');
});

const { orderReport } = load('../web/order-report.ts', __filename);
const { fitImage, imageKind, renderPdf, wrapText } = load('../web/pdf.ts', __filename);
const { PDFDocument } = require('pdf-lib');
const period = (number, start, end) => ({ number, start: start.toISOString(), end: end.toISOString() });
const reportOrder = (values = {}) => ({
  id: 'o', number: 12, revision: 0, status: 'DONE', notes: 'Cliente Ação 😀', printer: { id: 'p', name: 'Impressora A' }, user: { name: 'Pessoa' },
  plannedStart: '2026-11-24T13:00:00.000Z', estimatedMinutes: 90, expectedEnd: '2026-11-24T14:30:00.000Z', startedAt: '2026-11-24T13:00:00.000Z', finishedAt: '2026-11-24T14:30:00.000Z', printMinutes: 90,
  absorbLoss: false, machineCost: '3', expenseCost: '1', totalCost: '10', lossCost: '0', budget: null, expenses: [],
  sale: { discountPercent: '0', paymentMethodId: null, paymentName: 'Pix', feePercent: '5', customFee: false, values: { gross: '50', discount: '0', total: '50', fee: '2.5', net: '47.5', partial: false, profit: '37.5', marginPercent: '75' } },
  items: [{ productId: 'x', sku: 'PECA', name: 'Peça', symbol: 'un', planned: '2', good: '2', lost: '0', unitCost: '5', salePrice: '25' }],
  inputs: [{ inputId: 'i', sku: 'PLA', name: 'Filamento', brand: null, symbol: 'g', familyId: 'f', planned: '100', used: '98', parts: [], replaces: [], colors: [] }],
  ...values,
});

test('the order report carries costs only for who can see them', () => {
  const full = JSON.stringify(orderReport(reportOrder(), 'Concluída', true, []));
  assert.match(full, /Custo total/);
  assert.match(full, /Resultado/);
  const hidden = orderReport(reportOrder({ machineCost: undefined, expenseCost: undefined, totalCost: undefined, lossCost: undefined }), 'Concluída', false, []);
  assert.doesNotMatch(JSON.stringify(hidden), /Custo|Resultado|Máquina/);
  assert.ok(hidden.sections.some(section => section.heading === 'Insumos'));
});

test('the order report goes from the order to its money, and then to the revisions', () => {
  const budget = { machineCost: '1', expenseCost: '1', materialCost: '1', totalCost: '3', partialCost: false, missingCost: [], items: [] };
  const expenses = [{ id: 'e', source: 'MANUAL', inputId: null, title: 'Embalagem', value: '1', edited: true, suggested: null }];
  const revision = { number: 1, reason: 'Ajuste', user: { name: 'Pessoa' }, createdAt: '2026-11-25T12:00:00.000Z', before: { Perdidas: '0' }, after: { Perdidas: '1' } };
  const headings = orderReport(reportOrder({ budget, expenses }), 'Concluída', true, [revision]).sections.map(section => section.heading);
  assert.deepEqual(headings.slice(0, -1), ['Dados da ordem', 'Produtos', 'Insumos', 'Custos', 'Orçamento estimado', 'Despesas', 'Venda']);
  assert.match(headings.at(-1), /^Revisão 1/);
});

const { productionSheet } = load('../web/production-sheet.ts', __filename);

test('the production sheet never shows a value, even from an order full of them', async () => {
  const color = label => ({ id: label, label, typeId: 't', groupId: null, colorId: label });
  const input = (sku, brand, planned, extra = {}) => ({ inputId: sku, sku, name: 'Rolo', brand, symbol: 'g', familyId: 'f', planned, used: null, parts: [], replaces: [], colors: [], ...extra });
  const order = reportOrder({
    status: 'PLANNED', startedAt: null, finishedAt: null, notes: 'Orçamento #9 · Cliente', machineCost: '31.11', expenseCost: '32.22', totalCost: '33.33', lossCost: '34.44',
    powerWatts: '35.55', energyRate: '36.66', hourlyCost: '37.77',
    expenses: [{ id: 'e', source: 'MANUAL', inputId: null, title: 'Embalagem secreta', value: '38.88', edited: true, suggested: null }],
    budget: { machineCost: '41.11', expenseCost: '42.22', materialCost: '43.33', totalCost: '44.44', partialCost: true, missingCost: ['SEM-CUSTO'], items: [{ productId: 'x', totalCost: '45.55', unitCost: '46.66', suggestedPrice: '47.77' }] },
    items: [{ ...reportOrder().items[0], good: null, lost: null, unitCost: '48.88', totalCost: '49.99', salePrice: '51.11', marginPercent: '52.22' }],
    inputs: [
      input('VM-2', 'Marca Dois', '40', { colors: [color('PLA · Vermelho')] }), input('ARGOLA', null, '2', { symbol: 'un', replaces: ['ARGOLA-VELHA'] }),
      input('VM-1', 'Marca Um', '60', { colors: [color('PLA · Vermelho')] }), input('BR-1', null, '20', { colors: [color('PLA · Branco')] }),
    ],
  });
  const sheet = productionSheet(order, 'Planejada');
  const text = JSON.stringify(sheet);
  assert.doesNotMatch(text, /R\$|[Cc]usto|[Pp]reço|[Dd]espesa|[Vv]enda|[Mm]argem|Resultado|Taxa|Pix|secreta|SEM-CUSTO|\d[.,](11|22|33|44|55|66|77|88|99)\b/);
  const section = heading => sheet.sections.find(item => item.heading === heading);
  assert.deepEqual(sheet.sections.map(item => item.heading), ['Impressora e horários', 'Observação', 'Produtos', 'Cores e marcas', 'Outros insumos']);
  assert.deepEqual(section('Observação').notes, ['Orçamento #9 · Cliente']);
  // What was not recorded yet is left empty, to be filled in by hand.
  assert.deepEqual(section('Produtos').table.rows, [['Peça (PECA)', '2 un', '', '']]);
  assert.deepEqual(section('Cores e marcas').table.rows, [
    ['PLA · Branco', 'BR-1 · Rolo', '20 g', ''], ['PLA · Vermelho', 'Marca Um · VM-1 · Rolo', '60 g', ''], ['PLA · Vermelho', 'Marca Dois · VM-2 · Rolo', '40 g', ''],
  ]);
  assert.deepEqual(section('Outros insumos').table.rows, [['ARGOLA · Rolo · substitui ARGOLA-VELHA', '2 un', '']]);
  assert.equal(Buffer.from((await renderPdf(sheet)).slice(0, 4)).toString(), '%PDF');
  // A finished order shows what was recorded, and zero is not the same as empty.
  const done = productionSheet(reportOrder(), 'Concluída');
  assert.deepEqual(done.sections.find(item => item.heading === 'Produtos').table.rows, [['Peça (PECA)', '2 un', '2 un', '0 un']]);
  assert.deepEqual(done.sections.find(item => item.heading === 'Insumos').table.rows, [['PLA · Filamento', '100 g', '98 g']]);
  assert.deepEqual(done.sections.find(item => item.heading === 'Impressora e horários').fields.slice(-2).map(([label]) => label), ['Início real', 'Encerrada em']);
});

test('the PDF keeps long orders on new pages and survives characters outside its font', async () => {
  const items = Array.from({ length: 120 }, (_, index) => ({ ...reportOrder().items[0], productId: 'x' + index, sku: 'PECA-' + index }));
  const bytes = await renderPdf(orderReport(reportOrder({ items }), 'Concluída', true, []));
  assert.equal(Buffer.from(bytes.slice(0, 4)).toString(), '%PDF');
  assert.ok((await PDFDocument.load(bytes)).getPageCount() > 1);
});

test('report images are told apart by their bytes and fit without stretching', () => {
  const bytes = text => new Uint8Array(Buffer.from(text, 'latin1'));
  assert.equal(imageKind(bytes('\x89PNG\r\n\x1a\n')), 'png');
  assert.equal(imageKind(bytes('\xff\xd8\xff\xe0')), 'jpg');
  assert.equal(imageKind(bytes('RIFF\0\0\0\0WEBPVP8 ')), 'webp');
  assert.equal(imageKind(bytes('GIF89a')), null);
  assert.deepEqual(fitImage(200, 50, 120, 56), { width: 120, height: 30 });
  assert.deepEqual(fitImage(28, 112, 120, 56), { width: 14, height: 56 });
  assert.deepEqual(fitImage(20, 10, 120, 56), { width: 20, height: 10 });
});

test('the branded PDF carries the logo, section images, the highlighted total and the footer', async () => {
  const png = { kind: 'png', bytes: new Uint8Array(Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64')) };
  const broken = { kind: 'jpg', bytes: new Uint8Array([0xff, 0xd8, 0xff, 0]) };
  const report = {
    title: 'Orçamento', status: 'Exemplo', generated: 'Hoje', footer: 'Obrigado pela preferência\nPix: 00.000.000/0001-00',
    brand: { name: 'Lar&Stock3D', tagline: 'Impressão 3D', contact: '(11) 90000-0000\ncontato@exemplo.com', logo: png },
    sections: [
      { heading: 'Produto', image: png, notes: ['Estatueta'] },
      { heading: 'Imagem danificada', image: broken },
      { heading: 'Valores', total: { lines: [['Valor por unidade', 'R$ 16,00'], ['Quantidade', '32']], label: 'VALOR TOTAL', value: 'R$ 512,00' } },
    ],
  };
  const bytes = await renderPdf(report);
  const doc = await PDFDocument.load(bytes);
  assert.equal(doc.getPageCount(), 1);
  // The image appears twice, in the letterhead and in the section; its transparency travels as a mask. The damaged one is skipped.
  const { PDFName } = require('pdf-lib');
  const images = doc.context.enumerateIndirectObjects().filter(([, object]) => object.dict?.get(PDFName.of('Subtype'))?.toString() === '/Image' && object.dict.has(PDFName.of('SMask')));
  assert.equal(images.length, 2);
  // Without a brand the plain internal header stays as it was.
  assert.equal(Buffer.from((await renderPdf({ ...report, brand: undefined, sections: [] })).slice(0, 4)).toString(), '%PDF');
});

const { quoteReport } = load('../web/quote-report.ts', __filename);
const fullQuote = (values = {}) => ({
  id: 'q', number: 7, status: 'SENT', actions: [], customerName: 'Maria Cliente', customerContact: '(11) 98888-0000', title: 'Estatueta decorativa',
  description: 'Peça pintada à mão', details: [{ label: 'Tamanho', value: '15 cm' }, { label: 'Cores', value: 'Dourado' }],
  printPlates: 2, estimatedMinutes: 330, deliveryDays: 7, plannedStart: '2026-12-03T15:47:00.000Z', validUntil: '2026-12-10', expired: false, notes: 'Cliente pediu urgência interna',
  printer: { id: 'p', name: 'Impressora Secreta' }, user: { name: 'Vendedor' }, createdAt: '2026-11-25T12:00:00.000Z', sentAt: null, decidedAt: null, productionOrder: null,
  discountPercent: '10', paymentMethodId: 'm', paymentName: 'Pix', feePercent: '3.5', customFee: false,
  items: [{ productId: 'x', sku: 'EST-01', name: 'Estatueta', symbol: 'un', imageFileId: null, colors: ['Branco', 'Dourado'], quantity: '32', salePrice: '16', total: '512', marginPercent: '41.37' }],
  colors: [{ id: 'c', label: 'Filamento · PLA · Dourado', brand: { id: 'b', sku: 'PLA-DOURADO-X', name: 'Rolo Premium', brand: 'Marca Sigilosa', symbol: 'g', block: null, needed: '123', free: '987' } }],
  expenses: [{ title: 'Frete do insumo', value: '9.91' }],
  sale: { gross: '512', discount: '51.2', total: '460.8', fee: '16.128', net: '444.672', profit: '213.47', marginPercent: '46.33' },
  budget: {
    machineCost: '7.77', expenseCost: '9.91', materialCost: '221.13', totalCost: '238.81', partialCost: false, missingCost: [],
    items: [{ productId: 'x', totalCost: '238.81', unitCost: '7.4628', pricedCost: '8.1234', suggestedPrice: '13.97', realMargin: '49.22', belowTargetMargin: false }],
  },
  ...values,
});
const letterhead = { brand: { name: 'Lar&Stock3D', tagline: 'Impressão 3D' }, notes: null, footer: 'Obrigado pela preferência' };

test('the customer quote shows the sale and never a cost, input, margin or internal note', async () => {
  const report = quoteReport(fullQuote(), letterhead, null, new Date('2026-11-25T12:00:00Z'));
  const text = JSON.stringify(report);
  for (const hidden of ['Custo', 'custo', 'Margem', 'margem', 'Insumo', 'insumo', 'Resultado', 'Líquido', 'Taxa', 'Frete do insumo', '03/12/2026', '2026-12-03', ':47', 'Marca Sigilosa', 'PLA-DOURADO-X', 'Rolo Premium', '987', 'Impressora Secreta', 'urgência interna',
    '238', '221', '7,77', '7,46', '13,97', '41,37', '46,33', '49,22', '213', '444', '16,13', '9,91']) {
    assert.ok(!text.includes(hidden), 'O PDF do cliente mostrou ' + hidden);
  }
  const section = heading => report.sections.find(item => item.heading === heading);
  assert.deepEqual(section('Produtos').table.rows.map(row => row.map(plain)), [['1', 'Estatueta', 'Branco, Dourado', '32 un', 'R$ 16,00', 'R$ 512,00']]);
  assert.deepEqual(section('Detalhes do pedido').table.rows, [['Tamanho', '15 cm'], ['Cores', 'Dourado']]);
  assert.deepEqual(section('Produção e entrega').fields, [['Tempo estimado de impressão', '2 placas · 5 h 30 min'], ['Prazo de entrega', '7 dias']]);
  const total = report.sections.find(section => section.total).total;
  assert.equal(total.label, 'VALOR TOTAL');
  assert.match(total.value, /460,80/);
  assert.deepEqual(total.lines.map(([label]) => label), ['Subtotal', 'Desconto (10%)']);
  assert.equal(report.status, 'Válido até 10/12/2026');
  assert.equal(report.footer, 'Obrigado pela preferência');
  assert.equal(Buffer.from((await renderPdf(report)).slice(0, 4)).toString(), '%PDF');
});

test('each line shows one consolidated price, a charged expense is a line of the total, and the payment terms reach the customer', () => {
  const items = [{ productId: 'a', sku: 'A', name: 'Vaso', symbol: 'un', imageFileId: null, colors: [], quantity: '3', fromStock: '1', salePrice: '10', stockPrice: '7', price: '9', total: '27' }];
  const report = quoteReport(fullQuote({
    items, discountPercent: '0', paymentTerms: '50% na aprovação\n50% na entrega',
    expenses: [{ title: 'Frete', value: '15', charged: true }, { title: 'Embalagem interna', value: '4', charged: false }],
    sale: { gross: '27', discount: '0', charges: '15', total: '42' },
  }), letterhead, null);
  const text = JSON.stringify(report);
  assert.ok(!text.includes('Embalagem interna') && !text.includes('R$ 7,00'), 'O PDF mostrou uma despesa interna ou o preço do estoque');
  const section = heading => report.sections.find(item => item.heading === heading);
  assert.deepEqual(section('Produtos').table.rows.map(row => row.map(plain)), [['1', 'Vaso', '3 un', 'R$ 9,00', 'R$ 27,00']]);
  const total = report.sections.find(item => item.total);
  assert.deepEqual(total.total.lines.map(([label, value]) => [label, plain(value)]), [['Subtotal', 'R$ 27,00'], ['Frete', 'R$ 15,00']]);
  assert.match(total.total.value, /42,00/);
  assert.deepEqual(total.notes.slice(0, 2), ['Condições de pagamento: 50% na aprovação', '50% na entrega']);
});

const { saleReceipt } = load('../web/sale-receipt.ts', __filename);
const receiptSale = (values = {}) => ({
  id: 's', number: 9, status: 'DONE', statusName: 'Concluída', customerName: 'Maria Cliente', customerContact: null, notes: 'Anotação interna', discountPercent: '10', paymentMethodId: 'm', paymentName: 'Pix',
  feePercent: '3.77', customFee: false, concludedAt: '2026-12-19T01:30:00.000Z', order: { id: 'o', number: 4321, status: 'DONE' }, quote: { id: 'q', number: 8765 },
  items: [{ productId: 'x', sku: 'EST-01', name: 'Estatueta', symbol: 'un', quantity: '2', salePrice: '40', unitCost: '7.77', short: '0' }],
  kits: [{ kitId: 'k', sku: 'KIT-01', name: 'Kit festa', quantity: '1', salePrice: '20', unitCost: '6.66', components: [{ productId: 'y', sku: 'PARTE-SECRETA', symbol: 'un', quantity: '3' }] }],
  gross: '100', discount: '10', total: '90', fee: '3.39', net: '86.61', cost: '22.2', result: { profit: '64.41', marginPercent: '71.57' },
  installments: [
    { id: '1', label: '1', number: 1, sub: 0, dueDate: '2026-12-18', amount: '45', state: 'RECEIVED', receivedAt: '2026-12-18', receivedAmount: '45', paymentName: 'Pix', receivedByName: 'Operador' },
    { id: '2', label: '2', number: 2, sub: 0, dueDate: '2027-01-18', amount: '45', state: 'OPEN', receivedAt: null, receivedAmount: null, paymentName: null, receivedByName: null },
  ], received: '45', ...values,
});

test('the receipt shows what was sold and paid, and never a cost, a fee or an internal note', async () => {
  const report = saleReceipt(receiptSale(), letterhead, new Date('2026-12-19T12:00:00Z'));
  const text = JSON.stringify(report);
  for (const hidden of ['Custo', 'Lucro', 'Margem', 'Taxa', 'Líquido', '7,77', '6,66', '22,2', '64,41', '71,57', '3,39', '86,61', 'Anotação interna', '4321', '8765', 'PARTE-SECRETA', 'Operador']) {
    assert.ok(!text.includes(hidden), 'O recibo mostrou ' + hidden);
  }
  const section = heading => report.sections.find(item => item.heading === heading);
  assert.deepEqual([report.title, report.status], ['Comprovante da venda #9', 'Pago em parte']);
  // 01:30 UTC is still the day before in Brazil.
  assert.deepEqual(section('Cliente').fields.at(-1), ['Data da venda', '18/12/2026']);
  assert.deepEqual(section('Produtos').table.rows.map(row => row.map(plain)), [['1', 'Estatueta', '2 un', 'R$ 40,00', 'R$ 80,00'], ['2', 'Kit festa', '1 kit', 'R$ 20,00', 'R$ 20,00']]);
  assert.match(plain(section('Pagamentos recebidos').notes[0]), /Maria Cliente a quantia de R\$ 45,00/);
  assert.equal(section('Parcelas em aberto').table.rows.length, 1);
  assert.equal(Buffer.from((await renderPdf(report)).slice(0, 4)).toString(), '%PDF');
});

test('a paid sale gives a receipt, and an unpaid one only proves the sale', () => {
  const [paid, open] = receiptSale().installments;
  const full = saleReceipt(receiptSale({ installments: [paid], received: '90' }), letterhead);
  assert.deepEqual([full.title, full.status, full.sections.some(row => row.heading === 'Parcelas em aberto')], ['Recibo da venda #9', 'Pago', false]);
  const unpaid = saleReceipt(receiptSale({ installments: [open], received: '0' }), letterhead);
  assert.deepEqual([unpaid.title, unpaid.status, unpaid.sections.some(row => row.heading === 'Pagamentos recebidos')], ['Comprovante da venda #9', 'Pagamento em aberto', false]);
});

test('the receipt lists the charges after the discount', () => {
  const report = saleReceipt(receiptSale({ charges: [{ title: 'Frete', value: '15' }], total: '105' }), letterhead);
  const lines = report.sections.find(item => item.total).total.lines.map(row => row.map(plain));
  assert.deepEqual(lines, [['Subtotal', 'R$ 100,00'], ['Desconto (10%)', '− R$ 10,00'], ['Frete', 'R$ 15,00']]);
});

const { saleInvoice } = load('../web/sale-invoice.ts', __filename);

test('the invoice data has the company, the customer, the items, the charges and the payment, and nothing internal', async () => {
  const sale = receiptSale({
    customerDocument: '52998224725', customerEmail: 'maria@exemplo.com', customerAddress: 'Rua A, 1', customerDistrict: 'Centro', customerZipCode: '01310-100',
    customerCity: 'São Paulo', customerState: 'SP', customerContact: '11 99999-0000', paymentTerms: '50% no pedido e 50% na entrega',
    charges: [{ title: 'Frete', value: '15' }], total: '105', createdAt: '2026-12-18T10:00:00.000Z',
  });
  const report = saleInvoice(sale, { brand: { ...letterhead.brand, contact: 'CNPJ 11.222.333/0001-81\nRua da Empresa, 10' }, footer: null }, new Date('2026-12-19T12:00:00Z'));
  const text = JSON.stringify(report);
  for (const hidden of ['Custo', 'Lucro', 'Margem', 'Taxa', 'Líquido', '7,77', '6,66', '22,2', '64,41', '3,39', '86,61', 'Anotação interna', '4321', '8765', 'PARTE-SECRETA', 'Operador']) {
    assert.ok(!text.includes(hidden), 'Os dados para nota mostraram ' + hidden);
  }
  const section = heading => report.sections.find(item => item.heading === heading);
  assert.equal(report.title, 'Dados para nota fiscal · venda #9');
  assert.deepEqual(section('Emitente').fields[1], ['Dados da empresa', 'CNPJ 11.222.333/0001-81 · Rua da Empresa, 10']);
  assert.deepEqual(section('Destinatário').fields.slice(0, 2), [['Nome ou razão social', 'Maria Cliente'], ['CPF/CNPJ', '529.982.247-25']]);
  assert.equal(section('Destinatário').notes, undefined);
  assert.deepEqual(section('Produtos').table.rows.map(row => row.map(plain)), [
    ['1', 'EST-01', 'Estatueta', '2 un', 'R$ 40,00', 'R$ 80,00'], ['2', 'KIT-01', 'Kit festa', '1 kit', 'R$ 20,00', 'R$ 20,00'],
  ]);
  const total = report.sections.find(item => item.total).total;
  assert.deepEqual(total.lines.map(row => row.map(plain)), [['Produtos', 'R$ 100,00'], ['Desconto nos produtos (10%)', '− R$ 10,00'], ['Frete', 'R$ 15,00']]);
  assert.equal(plain(total.value), 'R$ 105,00');
  assert.deepEqual(section('Pagamento').fields.slice(0, 2), [['Forma de pagamento', 'Pix'], ['Condições', '50% no pedido e 50% na entrega']]);
  assert.equal(Buffer.from((await renderPdf(report)).slice(0, 4)).toString(), '%PDF');
});

test('the invoice data warns what is missing from a walk-in customer', () => {
  const report = saleInvoice(receiptSale({ charges: [], createdAt: '2026-12-18T10:00:00.000Z' }), letterhead);
  const customer = report.sections.find(item => item.heading === 'Destinatário');
  assert.deepEqual(customer.fields, [['Nome ou razão social', 'Maria Cliente']]);
  assert.match(customer.notes[0], /Faltam CPF\/CNPJ, endereço, CEP, cidade e UF/);
});

test('a quote with several products lists each line, and no discount means no discount line', () => {
  const items = [
    { productId: 'a', sku: 'A', name: 'Vaso', symbol: 'un', imageFileId: null, colors: [], quantity: '2', salePrice: '10.5', total: '21' },
    { productId: 'b', sku: 'B', name: 'Placa', symbol: 'un', imageFileId: null, colors: [], quantity: '1', salePrice: '30', total: '30' },
  ];
  const report = quoteReport(fullQuote({ items, details: [], discountPercent: '0', printPlates: 0, deliveryDays: null, sale: { gross: '51', discount: '0', total: '51' } }), letterhead, null);
  const section = heading => report.sections.find(item => item.heading === heading);
  assert.deepEqual(section('Produtos').table.rows.map(row => row.map(plain)), [
    ['1', 'Vaso', '2 un', 'R$ 10,50', 'R$ 21,00'], ['2', 'Placa', '1 un', 'R$ 30,00', 'R$ 30,00'],
  ]);
  assert.equal(section('Detalhes do pedido'), undefined);
  assert.deepEqual(section('Produção e entrega').fields, [['Tempo estimado de impressão', '5 h 30 min']]);
  assert.deepEqual(report.sections.find(item => item.total).total.lines, []);
});

const { colorBrands, colorSelections } = load('../web/color-choice.ts', __filename);

test('each color starts on its first brand, keeps a valid choice and warns about the balance', () => {
  const brand = (id, free) => ({ id, sku: id, name: id, brand: null, ...(free === undefined ? {} : { free }) });
  const colors = [
    { id: 'red', label: 'Vermelho', symbol: 'g', brands: [brand('x', '100'), brand('y', '40')] },
    { id: 'white', label: 'Branco', symbol: 'g', brands: [] },
    { id: 'blue', label: 'Azul', symbol: 'g', brands: [brand('z', '5')] },
  ];
  const products = [
    { id: 'a', name: 'A', exactInputIds: [], colors: [{ id: 'red', needed: '10.1' }] },
    { id: 'b', name: 'B', exactInputIds: ['x'], colors: [{ id: 'red', needed: '2' }, { id: 'white', needed: '1' }] },
  ];
  const rows = [{ productId: 'a', quantity: '3' }, { productId: '', quantity: '' }];
  const select = (lines, chosen = {}, list = colors) => colorSelections(lines, products, list, chosen);
  assert.deepEqual(select(rows).map(row => [row.color.id, row.brand.id, row.missing]), [['red', 'x', null]]);
  assert.equal(select(rows, { red: 'y' })[0].brand.id, 'y');
  assert.equal(select(rows, { red: 'gone' })[0].brand.id, 'x');
  // Both products share the color: 4.5 × 10.1 + 2 × 2 = 49.45. Brand x is an exact input of B, so only y is left, with 40.
  const shared = select([{ productId: 'a', quantity: '4,5' }, { productId: 'b', quantity: '2' }], { red: 'x' });
  assert.deepEqual(shared.map(row => [row.color.id, row.brands.map(item => item.id), row.products, row.missing]), [['red', ['y'], ['A', 'B'], 9.45], ['white', [], ['B'], null]]);
  assert.deepEqual(colorBrands(shared), [{ colorInputId: 'red', inputId: 'y' }]);
  // Without stock:view neither the balance nor the consumption arrives, so there is no warning.
  const hidden = colorSelections(rows, [{ id: 'a', name: 'A', colors: [{ id: 'red' }] }], [{ ...colors[0], brands: [brand('x')] }], {});
  assert.deepEqual([hidden[0].brand.id, hidden[0].missing], ['x', null]);
});

const { expensesSummary, saleSummary } = load('../web/format.ts', __filename);

test('a folded block sums up what it holds', () => {
  assert.equal(expensesSummary([]), 'Nenhuma despesa');
  assert.equal(expensesSummary(['']).replace(/\s/g, ' '), '1 despesa · R$ 0,00');
  assert.equal(expensesSummary(['10,5', '24.50']).replace(/\s/g, ' '), '2 despesas · R$ 35,00');
  const sale = values => saleSummary({ discount: '', notes: '', ...values }).replace(/\s/g, ' ');
  assert.equal(sale({}), 'Nada informado');
  assert.equal(sale({ discount: '0', notes: '  ' }), 'Nada informado');
  assert.equal(sale({ total: 63, payment: 'Pix', discount: '10', notes: 'Urgente' }), 'Total R$ 63,00 · Pix · 10% de desconto · com observação');
});

test('the company notes come right after the total, one line each, and only when filled', () => {
  const headings = notes => quoteReport(fullQuote(), { ...letterhead, notes }, null).sections.map(section => section.heading);
  assert.deepEqual(headings('Pix: chave@exemplo.com').slice(-2), ['Valores', 'Pagamento e observações']);
  for (const empty of [null, '', ' \n ']) assert.equal(headings(empty).at(-1), 'Valores');
  const report = quoteReport(fullQuote(), { ...letterhead, notes: 'Pix: chave@exemplo.com\r\n\r\nTitular: Lar&Stock3D' }, null);
  assert.deepEqual(report.sections.at(-1).notes, ['Pix: chave@exemplo.com', 'Titular: Lar&Stock3D']);
});

/** Every text of the PDF with where it starts and ends, read back from the page content. */
async function placedTexts(bytes) {
  const { PDFRawStream, StandardFonts, decodePDFRawStream } = require('pdf-lib');
  const doc = await PDFDocument.load(bytes);
  const font = await (await PDFDocument.create()).embedFont(StandardFonts.Helvetica);
  return doc.context.enumerateIndirectObjects().filter(([, object]) => object instanceof PDFRawStream).flatMap(([, object], page) => {
    const content = Buffer.from(decodePDFRawStream(object).decode()).toString('latin1');
    return [...content.matchAll(/\/\S+ ([\d.]+) Tf[\s\S]*?1 0 0 1 ([\d.]+) ([\d.]+) Tm\s*<([0-9A-F]+)> Tj/g)].map(([, size, x, , hex]) => {
      const text = Buffer.from(hex, 'hex').toString('latin1');
      return { page, text, start: Number(x), end: Number(x) + font.widthOfTextAtSize(text, Number(size)) };
    });
  });
}

test('a short section never splits between pages, and a title never stays alone', async () => {
  const fields = ['Bruto', 'Desconto', 'Total', 'Pagamento', 'Taxa', 'Resultado'].map(label => [label, 'R$ 1,00']);
  const last = {
    fields: { section: { heading: 'Venda', fields }, together: ['Venda', 'Bruto', 'Resultado'] },
    total: { section: { heading: 'Valores', notes: ['Válido'], total: { lines: [['Subtotal', 'R$ 1,00']], label: 'VALOR TOTAL', value: 'R$ 1,00' } }, together: ['Valores', 'Subtotal', 'VALOR TOTAL'] },
    table: { section: { heading: 'Produtos', table: { writable: true, columns: [{ label: 'Nome' }, { label: 'Boas' }], rows: [['Primeira', ''], ['Segunda', '']] } }, together: ['Produtos', 'Nome', 'Primeira'] },
  };
  for (const [name, { section, together }] of Object.entries(last)) {
    const pages = new Set();
    // Each extra line pushes the section a little further down, until it no longer fits.
    for (let count = 28; count <= 46; count++) {
      const texts = await placedTexts(await renderPdf({ title: 'T', status: 'S', generated: 'G', sections: [{ heading: 'Início', notes: Array(count).fill('linha') }, section] }));
      const found = together.map(text => texts.find(item => item.text === text).page);
      assert.equal(new Set(found).size, 1, name + ' com ' + count + ' linhas: ' + found);
      pages.add(found[0]);
    }
    assert.equal(pages.size, 2, name + ' deveria mudar de página durante o teste');
  }
  // A long section starts right where it is and continues on the next page, instead of leaving the first one empty.
  const long = await placedTexts(await renderPdf({ title: 'T', status: 'S', generated: 'G', sections: [{ heading: 'Longa', notes: Array.from({ length: 50 }, (_, index) => 'linha ' + index) }] }));
  const pageOf = text => long.find(item => item.text === text).page;
  assert.equal(pageOf('Longa'), pageOf('G'));
  assert.equal(pageOf('linha 0'), pageOf('G'));
  assert.notEqual(pageOf('linha 49'), pageOf('G'));
});

test('a long label beside the total never runs over its value', async () => {
  const label = 'CHAVEIRO NOME PERSONALIZAVEL EM DUAS LINHAS 60mm - VERMELHO E BRANCO (5 UN)';
  const texts = await placedTexts(await renderPdf({
    title: 'Teste', status: 'Teste', generated: 'Hoje',
    sections: [{ heading: 'Valores', total: { lines: [[label, 'R$ 17,50']], label: 'VALOR TOTAL', value: 'R$ 99,00' } }],
  }));
  const value = texts.find(item => item.text === 'R$ 17,50');
  const parts = texts.filter(item => label.includes(item.text));
  assert.ok(parts.length > 1);
  assert.equal(parts.map(item => item.text).join(' '), label);
  for (const part of parts) assert.ok(part.end < value.start, part.text);
});

test('text wraps by words and breaks a word only when it is too long', () => {
  const measure = text => text.length;
  assert.deepEqual(wrapText('uma frase curta', 9, measure), ['uma frase', 'curta']);
  assert.deepEqual(wrapText('abcdefghij', 4, measure), ['abcd', 'efgh', 'ij']);
});

test('a day lists what holds the printer, including prints that cross midnight', () => {
  const night = period(1, new Date(2026, 10, 23, 22), new Date(2026, 10, 24, 6));
  const afternoon = period(2, new Date(2026, 10, 24, 14), new Date(2026, 10, 24, 16));
  const nextDay = period(3, new Date(2026, 10, 25, 0), new Date(2026, 10, 25, 2));
  assert.deepEqual(dayPeriods(new Date(2026, 10, 24), [night, afternoon, nextDay]).map(row => row.number), [1, 2]);
});

test('any minute is a valid start unless the print touches a busy period', () => {
  const first = period(1, new Date(2026, 10, 24, 14), new Date(2026, 10, 24, 16));
  const second = period(2, new Date(2026, 10, 24, 17), new Date(2026, 10, 24, 18));
  const at = (hour, minute) => localValue(new Date(2026, 10, 24, hour, minute));
  assert.deepEqual(clashingPeriods(at(11, 17), 163, [first, second]), []);
  assert.deepEqual(clashingPeriods(at(11, 17), 164, [first, second]).map(row => row.number), [1]);
  assert.deepEqual(clashingPeriods(at(16, 0), 60, [first, second]), []);
  assert.deepEqual(clashingPeriods(at(15, 59), 120, [first, second]).map(row => row.number), [1, 2]);
  assert.deepEqual(clashingPeriods(at(14, 0), 0, [first]).map(row => row.number), [1]);
  assert.deepEqual(clashingPeriods('', 60, [first]), []);
});

test('the month grid has six weeks starting on Sunday', () => {
  const days = monthDays(2026, 10);
  assert.equal(days.length, 42);
  assert.equal(days[0].getDay(), 0);
  assert.ok(days.some(day => day.getMonth() === 10 && day.getDate() === 30));
});

test('file sizes are shown in the closest unit', () => {
  assert.deepEqual([512, 2048, 1536, 5 * 1024 * 1024, 100 * 1024 * 1024].map(fileSize), ['512 B', '2 KB', '1,5 KB', '5 MB', '100 MB']);
});

test('the price preview matches the API rule exactly', () => {
  for (const [cost, margin] of [['60', '40'], ['20', '30'], ['0.0853', '40'], ['7.77', '12.34'], ['10', '33.33'], ['10', '0'], ['0.000000000001', '99.99'], ['123456.789012345678', '0.01']]) {
    const api = salePricing(null, new Prisma.Decimal(cost), new Prisma.Decimal(margin)).suggestedPrice.toFixed();
    assert.equal(suggestedPrice(cost, margin), api, cost + ' / ' + margin);
    assert.equal(marginShortfall(api, cost, margin), null, cost + ' / ' + margin);
  }
  assert.equal(suggestedPrice('60', '40,5'), '100.85');
  for (const [cost, margin] of [[null, '40'], ['0', '40'], ['60', '100'], ['60', '1.234'], ['60', 'x'], ['60', '']]) assert.equal(suggestedPrice(cost, margin), null);
});

test('the price preview with registered costs matches the API rule', () => {
  const costs = [{ mode: 'VALUE', base: 'COST', value: '2.5' }, { mode: 'PERCENT', base: 'COST', value: '3.333' }, { mode: 'PERCENT', base: 'SALE', value: '12' }];
  const exact = costs.map(row => ({ ...row, value: new Prisma.Decimal(row.value) }));
  for (const [cost, margin] of [['60', '40'], ['20', '30'], ['0.0853', '40'], ['7.77', '12.34'], ['123456.789012345678', '0.01']]) {
    const api = salePricing(null, new Prisma.Decimal(cost), new Prisma.Decimal(margin), exact).suggestedPrice.toFixed();
    assert.equal(suggestedPrice(cost, margin, costs), api, cost + ' / ' + margin);
    assert.equal(marginShortfall(api, cost, margin, costs), null, cost + ' / ' + margin);
  }
  assert.equal(suggestedPrice('60', '40', [{ mode: 'PERCENT', base: 'SALE', value: '60' }]), null);
  assert.equal(marginShortfall('100', '60', '30', [{ mode: 'PERCENT', base: 'SALE', value: '10' }]), null);
  assert.equal(marginShortfall('99.99', '60', '30', [{ mode: 'PERCENT', base: 'SALE', value: '10' }]), '29.99');
});

test('the order time comes from the recipes only when every product has one', () => {
  assert.equal(suggestedMinutes([{ quantity: '32', printMinutes: '15' }, { quantity: '2,5', printMinutes: '10.2' }]), 506);
  assert.equal(suggestedMinutes([{ quantity: '3', printMinutes: '30' }]), 90);
  assert.equal(suggestedMinutes([{ quantity: '3', printMinutes: '30' }, { quantity: '1', printMinutes: null }]), null);
  assert.equal(suggestedMinutes([{ quantity: '', printMinutes: '30' }]), null);
  assert.equal(suggestedMinutes([]), null);
});

test('the margin warning shows the real margin without rounding it up', () => {
  assert.equal(marginShortfall('90', '60', '40'), '33.33');
  assert.equal(marginShortfall('100', '60', '40'), null);
  assert.equal(marginShortfall('99.99', '60', '40'), '39.99');
  assert.equal(marginShortfall('50', '60', '10'), '-20.00');
  assert.equal(marginShortfall('', '60', '40'), null);
});

// Intl separates the currency symbol with a non-breaking space.
const plain = text => text.replace(/\s/g, ' ');

test('compares decimal strings exactly, beyond float precision', () => {
  assert.equal(compareDecimal('9', '10'), -1);
  assert.equal(compareDecimal('-2', '-10'), 1);
  assert.equal(compareDecimal('1.50', '1.5'), 0);
  assert.equal(compareDecimal('0', '-0.000'), 0);
  assert.equal(compareDecimal('1e-7', '0.000001'), -1);
  assert.equal(compareDecimal('12345678901234567.000000000001', '12345678901234567.000000000002'), -1);
});

test('sorts text without accents or case, numbers by value and empty values last', () => {
  const same = (rows, direction, numeric) => sortRows(rows, row => row, direction, numeric);
  assert.deepEqual(same(['Zinco', 'água', 'Bronze'], 'asc'), ['água', 'Bronze', 'Zinco']);
  assert.deepEqual(same(['SKU-10', 'SKU-9'], 'asc'), ['SKU-9', 'SKU-10']);
  assert.deepEqual(same(['10', null, '9', ''], 'asc', true), ['9', '10', null, '']);
  assert.deepEqual(same(['10', null, '9'], 'desc', true), ['10', '9', null]);
  const ties = [{ id: 1, value: 'a' }, { id: 2, value: 'A' }];
  assert.deepEqual(sortRows(ties, row => row.value, 'desc').map(row => row.id), [1, 2]);
});

test('cycles a column through ascending, descending and the default order', () => {
  const asc = nextSort(null, 'name');
  assert.deepEqual(asc, { key: 'name', direction: 'asc' });
  assert.deepEqual(nextSort(asc, 'name'), { key: 'name', direction: 'desc' });
  assert.equal(nextSort({ key: 'name', direction: 'desc' }, 'name'), null);
  assert.deepEqual(nextSort(asc, 'sku'), { key: 'sku', direction: 'asc' });
  assert.equal(sortParam({ key: 'name', direction: 'desc' }), 'name:desc');
  assert.equal(sortParam(null), undefined);
});

test('formats exact decimals in pt-BR without losing digits', () => {
  assert.equal(decimal('1234567.5'), '1.234.567,5');
  assert.equal(decimal('-0.016159090909'), '−0,016159090909');
  assert.equal(decimal('1000.000'), '1.000');
  assert.equal(decimal('0'), '0');
  assert.equal(decimal(null), '—');
  assert.equal(decimal(''), '—');
});

test('formats money with two decimals, or four for small unit costs', () => {
  assert.equal(plain(brl('152340.18')), 'R$ 152.340,18');
  assert.equal(plain(brl('0.016159090909')), 'R$ 0,0162');
  assert.equal(plain(brl('0')), 'R$ 0,00');
  assert.equal(plain(brl('-12.5')), '-R$ 12,50');
  assert.equal(brl(null), '—');
  assert.equal(brl('abc'), '—');
});

test('suggests the consumption from the lost pieces and how much of them was printed', () => {
  const parts = [{ productId: 'p', planned: '210' }];
  const suggest = (lost, printedPercent) => suggestedConsumption('210', parts, [{ productId: 'p', planned: '20', lost, printedPercent }]);
  assert.equal(suggest('', ''), '210');
  assert.equal(suggest('1', ''), '210');
  assert.equal(suggest('1', '100'), '210');
  assert.equal(suggest('1', '50'), '204.75');
  assert.equal(suggest('1,5', '0'), '194.25');
  assert.equal(suggest('20', '0'), '0');
  assert.equal(suggest('21', '0'), '210');
  assert.equal(suggest('1', '101'), '210');
  assert.equal(suggest('abc', '50'), '210');
});

test('only the item with lost pieces reduces a shared input', () => {
  const parts = [{ productId: 'a', planned: '100' }, { productId: 'b', planned: '50' }];
  assert.equal(suggestedConsumption('150', parts, [
    { productId: 'a', planned: '10', lost: '1', printedPercent: '0' }, { productId: 'b', planned: '5', lost: '', printedPercent: '' },
  ]), '140');
});

test('combines table filters and matches lists of values', () => {
  const rows = [
    { id: 1, type: 'a', recipe: true, parts: ['x', 'y'] }, { id: 2, type: 'a', recipe: false, parts: ['y'] }, { id: 3, type: 'b', recipe: true, parts: [] },
  ];
  const filters = [
    { id: 'type', label: 'Tipo', options: [], value: row => row.type },
    { id: 'recipe', label: 'Ficha', options: [], value: row => yesNo(row.recipe) },
    { id: 'part', label: 'Parte', options: [], value: row => row.parts },
  ];
  const ids = selected => applyFilters(rows, filters, selected).map(row => row.id);
  assert.deepEqual(ids({}), [1, 2, 3]);
  assert.deepEqual(ids({ type: '', recipe: '' }), [1, 2, 3]);
  assert.deepEqual(ids({ type: 'a' }), [1, 2]);
  assert.deepEqual(ids({ type: 'a', recipe: 'no' }), [2]);
  assert.deepEqual(ids({ part: 'x' }), [1]);
  assert.deepEqual(ids({ type: 'b', part: 'x' }), []);
  assert.deepEqual(ids({ type: 'a,b' }), [1, 2, 3]);
  assert.deepEqual(ids({ type: 'a,b', recipe: 'yes' }), [1, 3]);
  assert.deepEqual(ids({ part: 'x,z' }), [1]);
  assert.deepEqual(ids({ part: 'y,z' }), [1, 2]);
});

test('shows ISO dates in the Brazilian order', () => {
  assert.equal(displayDate('2026-01-31'), '31/01/2026');
});

test('mirrors the backend permission rule', () => {
  assert.equal(accessible(['admin'], 'finance:operate'), true);
  assert.equal(accessible(['stock:operate'], 'stock:view'), true);
  assert.equal(accessible(['stock:view'], 'stock:operate'), false);
  assert.equal(accessible(['stock:operate'], 'finance:view'), false);
  assert.equal(accessible([], 'stock:view'), false);
});

test('finds the screen from the address', () => {
  const paths = { home: '', statement: 'financeiro/extrato', stock: 'estoque' };
  assert.equal(pageFromHash('#/financeiro/extrato', paths), 'statement');
  assert.equal(pageFromHash('#/Financeiro/Extrato/', paths), 'statement');
  assert.equal(pageFromHash('#/est%6Fque', paths), 'stock');
  assert.equal(pageFromHash('', paths), 'home');
  assert.equal(pageFromHash('#/desconhecida', paths), undefined);
  assert.equal(pageFromHash('#/%E0%A4%A', paths), undefined);
  assert.equal(pageFromHash('#/estoque?aba=kits&busca=a%3Fb', paths), 'stock');
});

const { dateRange, hashPath, pageNumber, readHash, record, sorting, text, writeHash } = load('../web/url-state.ts', __filename);

test('screen filters survive in the address and leave the path alone', () => {
  const filters = record(['status', 'from']);
  let hash = writeHash('#/orcamentos', 'filtro', filters, {}, { status: 'SENT', from: '2026-11-01' });
  hash = writeHash(hash, 'busca', text(), '', 'caneca & cia');
  assert.equal(hash, '#/orcamentos?filtro.status=SENT&filtro.from=2026-11-01&busca=caneca+%26+cia');
  assert.equal(hashPath(hash), '#/orcamentos');
  assert.deepEqual(readHash(hash, 'filtro', filters, {}), { status: 'SENT', from: '2026-11-01' });
  assert.equal(readHash(hash, 'busca', text(), ''), 'caneca & cia');
  // Clearing writes the default, which leaves the address clean.
  hash = writeHash(hash, 'filtro', filters, {}, {});
  assert.equal(writeHash(hash, 'busca', text(), '', ''), '#/orcamentos');
});

test('a default filter stays out of the address, and every status ticked stays in it', () => {
  const filters = record(['status']);
  const open = { status: 'PLANNED,PRINTING' };
  assert.equal(writeHash('#/producao/ordens', 'filtro', filters, open, open), '#/producao/ordens');
  assert.deepEqual(readHash('#/producao/ordens', 'filtro', filters, open), open);
  const every = { status: 'PLANNED,PRINTING,DONE,CANCELED' };
  const hash = writeHash('#/producao/ordens', 'filtro', filters, open, every);
  assert.equal(hash, '#/producao/ordens?filtro.status=PLANNED%2CPRINTING%2CDONE%2CCANCELED');
  assert.deepEqual(readHash(hash, 'filtro', filters, open), every);
});

test('values from the address are checked before a screen uses them', () => {
  const hash = '#/x?filtro.status=SENT&filtro.page=9&aba=nada&pagina=0&ordem=a:sideways&periodo=2026-02-30..2026-03-01';
  assert.deepEqual(readHash(hash, 'filtro', record(['status']), {}), { status: 'SENT' });
  assert.deepEqual(readHash(hash, 'filtro', record(), {}), { status: 'SENT', page: '9' });
  assert.equal(readHash(hash, 'aba', text(['users', 'profiles']), 'users'), 'users');
  assert.equal(readHash(hash, 'pagina', pageNumber, 1), 1);
  assert.equal(readHash('#/x?pagina=3', 'pagina', pageNumber, 1), 3);
  assert.equal(readHash(hash, 'ordem', sorting, null), null);
  assert.deepEqual(readHash('#/x?ordem=number:asc', 'ordem', sorting, null), { key: 'number', direction: 'asc' });
  // An unsorted choice stays unsorted even when the screen sorts by default.
  const newest = { key: 'number', direction: 'desc' };
  assert.equal(readHash(writeHash('#/x', 'ordem', sorting, newest, null), 'ordem', sorting, newest), null);
  const fallback = { from: '2026-11-01', to: '2026-11-30' };
  assert.deepEqual(readHash(hash, 'periodo', dateRange, fallback), fallback);
  assert.deepEqual(readHash('#/x?periodo=2026-10-01..2026-10-31', 'periodo', dateRange, fallback), { from: '2026-10-01', to: '2026-10-31' });
  assert.deepEqual(readHash('#/x?periodo=2026-10-31..2026-10-01', 'periodo', dateRange, fallback), fallback);
});

const { rangePresets, rangeSummary } = load('../web/format.ts', __filename);

test('the period button names the chosen days, even with an open end', () => {
  assert.equal(rangeSummary({ from: '2026-11-01', to: '2026-11-30' }), '01/11/2026 – 30/11/2026');
  assert.equal(rangeSummary({ from: '2026-11-05', to: '2026-11-05' }), '05/11/2026');
  assert.equal(rangeSummary({ from: '2026-11-01', to: '' }), 'A partir de 01/11/2026');
  assert.equal(rangeSummary({ from: '', to: '2026-11-30' }), 'Até 30/11/2026');
  assert.equal(rangeSummary({ from: '', to: '' }), 'Qualquer data');
});

test('period shortcuts end today and cross month and year turns', () => {
  const [month, week, thirty] = rangePresets('2026-01-03').map(preset => preset.range);
  assert.deepEqual(month, { from: '2026-01-01', to: '2026-01-03' });
  assert.deepEqual(week, { from: '2025-12-28', to: '2026-01-03' });
  assert.deepEqual(thirty, { from: '2025-12-05', to: '2026-01-03' });
});

const { marginExample, percent } = load('../web/format.ts', __filename);

test('the margin help shows the price, the profit and the markup that means the same', () => {
  const example = marginExample(4.48, 90);
  assert.equal(example.price.toFixed(2), '44.80');
  assert.equal(example.profit.toFixed(2), '40.32');
  assert.equal(percent(example.markup), '900%');
  assert.equal(percent(example.marginForMarkup), '47,37%');
  // The suggested price from the form wins, so the help and the screen agree to the cent.
  assert.equal(marginExample(4.479, 90, 0, 44.79).price, 44.79);
  // A percentage on the sale shrinks the divisor and the margin a markup needs.
  const withFee = marginExample(10, 30, 5);
  assert.equal(withFee.price.toFixed(2), '15.38');
  assert.equal(percent(withFee.marginForMarkup), '18,08%');
  assert.equal(marginExample(10, 96, 5), null);
  assert.equal(marginExample(0, 30), null);
});

const { selectionLines } = load('../web/color-brands.tsx', __filename);

test('a product block shows each color with its brand and what needs a look', () => {
  const color = (id, label) => ({ id, label, symbol: 'g', brands: [] });
  const brand = { id: 'b', sku: 'PLA-PT', name: 'PLA preto', brand: 'Marca X', free: '100' };
  assert.deepEqual(selectionLines([
    { color: color('c1', 'PLA · Preto'), brands: [brand], brand, products: ['Caneca'], missing: null },
    { color: color('c2', 'PLA · Branco'), brands: [brand], brand, products: ['Caneca'], missing: 25.5 },
    { color: color('c3', 'PETG · Azul'), brands: [], brand: undefined, products: ['Caneca'], missing: null },
  ]), [
    { id: 'c1', label: 'PLA · Preto', decided: 'Marca X · PLA-PT · PLA preto', warning: undefined },
    { id: 'c2', label: 'PLA · Branco', decided: 'Marca X · PLA-PT · PLA preto', warning: 'Faltam 25,5 g' },
    { id: 'c3', label: 'PETG · Azul', decided: 'Sem marca disponível', warning: 'Sem marca' },
  ]);
});

test('plates come from what was saved with their loss and consumption, and an order keeps the start each plate had', () => {
  const saved = [
    { printer: { id: 'a' }, plannedStart: '2099-06-01T10:00:30.000Z', minutes: 90, lossPercent: '5', items: [],
      inputs: [{ productId: 'cup', inputId: 'brand-a', colorInputId: 'black', quantity: '40' }, { productId: 'cup', inputId: 'ring', colorInputId: null, quantity: '2' }] },
    { printer: { id: 'b' }, plannedStart: null, minutes: 45, lossPercent: '0', items: [] },
  ];
  const plates = platesFrom(saved);
  assert.deepEqual(plates.map(plate => [plate.printerId, plate.hours, plate.minutes, plate.lossPercent, plate.start]), [['a', '1', '30', '5', saved[0].plannedStart], ['b', '', '45', '', '']]);
  assert.deepEqual(plates[0].inputs.map(row => [row.source, row.quantity, row.brandId]), [['c:black', '40', 'brand-a'], ['i:ring', '2', undefined]]);
  const products = [{ id: 'cup', label: 'Caneca', quantity: '3' }];
  // A single plate prints every piece; the color keeps its brand, and an order sends the start each plate had.
  assert.deepEqual(platesPayload([plates[0]], products, { starts: true }), [{
    printerId: 'a', minutes: 90, lossPercent: '5', items: [], plannedStart: saved[0].plannedStart,
    inputs: [{ productId: 'cup', quantity: '40', colorInputId: 'black', inputId: 'brand-a' }, { productId: 'cup', quantity: '2', inputId: 'ring' }],
  }]);
  // A quote without stock access leaves the consumption out, and the API keeps what each plate had.
  assert.deepEqual(platesPayload([plates[1]], products, { inputs: false }), [{ printerId: 'b', minutes: 45, lossPercent: '0', items: [] }]);
  assert.deepEqual(platesFrom(undefined).map(plate => [plate.printerId, plate.start, plate.inputs]), [['', '', []]]);
});

test('every plate needs its printer, whole minutes, a loss up to 100% and complete consumption', () => {
  const plate = { key: 0, printerId: 'a', hours: '1', minutes: '', lossPercent: '', start: '', items: {}, inputs: [] };
  assert.throws(() => platesPayload([{ ...plate, hours: '', minutes: '' }]), /tempo de impressão/);
  assert.throws(() => platesPayload([{ ...plate, printerId: '' }]), /impressora/);
  assert.throws(() => platesPayload([{ ...plate, lossPercent: '101' }]), /perda da placa|perda de 0 a 100/);
  assert.throws(() => platesPayload([{ ...plate, lossPercent: '1,234' }]), /até 2 casas/);
  const products = [{ id: 'cup', label: 'Caneca', quantity: '1' }];
  assert.throws(() => platesPayload([{ ...plate, inputs: [{ key: 0, productId: 'cup', source: 'i:', quantity: '1' }] }], products), /Escolha o insumo ou a cor/);
  assert.throws(() => platesPayload([{ ...plate, inputs: [{ key: 0, productId: 'cup', source: 'i:x', quantity: '0' }] }], products), /maiores que zero/);
  assert.deepEqual(platesPayload([{ ...plate, lossPercent: '7,5' }]), [{ printerId: 'a', minutes: 60, lossPercent: '7.5', items: [], inputs: [] }]);
});

test('several plates share out every piece of the form, and a single plate needs none typed', () => {
  const products = [{ id: 'jesus', label: 'Mini Jesus', quantity: '10' }, { id: 'key', label: 'Chaveiro', quantity: '1,5' }];
  const plate = (key, items, inputs = []) => ({ key, printerId: 'a', hours: '1', minutes: '', lossPercent: '', start: '', items, inputs });
  assert.deepEqual(platesPayload([plate(0, {})], products)[0].items, []);
  const shared = [plate(0, { jesus: '6', key: '1.5' }), plate(1, { jesus: '4', gone: '9' }, [
    { key: 0, productId: 'jesus', source: 'c:white', quantity: '20' }, { key: 1, productId: 'key', source: 'i:ring', quantity: '1' },
  ])];
  assert.deepEqual(unsharedPieces(shared, products), []);
  // A product taken out of the form, or off the plate, no longer counts there, nor does its consumption.
  const payload = platesPayload(shared, products);
  assert.deepEqual(payload.map(row => row.items), [
    [{ productId: 'jesus', quantity: '6' }, { productId: 'key', quantity: '1.5' }], [{ productId: 'jesus', quantity: '4' }],
  ]);
  assert.deepEqual(payload[1].inputs, [{ productId: 'jesus', quantity: '20', colorInputId: 'white' }]);
  const short = [plate(0, { jesus: '6', key: '1,5' }), plate(1, { jesus: '3' })];
  assert.deepEqual(unsharedPieces(short, products).map(row => [row.id, row.printed]), [['jesus', '9']]);
  assert.throws(() => platesPayload(short, products), /imprimem 9 de Mini Jesus, mas a lista tem 10/);
  assert.throws(() => platesPayload([shared[0], plate(1, {})], products), /Informe as peças da placa 2./);
  assert.throws(() => platesPayload([shared[0], plate(1, { jesus: '0' })], products), /maiores que zero/);
  assert.equal(unsharedPieces([shared[0], plate(1, { jesus: 'x' })], products)[0].printed, null);
});

test('the recipe suggests each plate consumption for its pieces, and fills only the products nobody typed', () => {
  const recipe = { inputs: [{ inputId: 'ring', quantity: '1' }, { inputId: 'glue', quantity: null }], colors: [{ colorInputId: 'white', quantity: '2.345' }] };
  assert.deepEqual(recipeRows('jesus', '3', recipe, 5), [
    { key: 5, productId: 'jesus', source: 'i:ring', quantity: '3' }, { key: 6, productId: 'jesus', source: 'c:white', quantity: '7.035' },
  ]);
  assert.deepEqual(recipeRows('jesus', 'x', recipe, 0), []);
  const products = [{ id: 'jesus', label: 'Mini Jesus', quantity: '3', recipe }, { id: 'key', label: 'Chaveiro', quantity: '2', recipe: { inputs: [], colors: [] } }];
  const typed = { key: 0, productId: 'jesus', source: 'i:ring', quantity: '9' };
  const [single] = withRecipeRows([{ key: 0, printerId: 'a', hours: '1', minutes: '', lossPercent: '', start: '', items: {}, inputs: [typed] }], products);
  assert.deepEqual(single.inputs, [typed]);
  const [filled] = withRecipeRows([{ key: 0, printerId: 'a', hours: '1', minutes: '', lossPercent: '', start: '', items: {}, inputs: [] }], products);
  assert.deepEqual(filled.inputs.map(row => [row.source, row.quantity]), [['i:ring', '3'], ['c:white', '7.035']]);
});

test('the calendar of a plate shows the other plates of the same document on its printer', () => {
  const plates = [
    { key: 0, printerId: 'a', start: '2099-06-01T10:00', minutes: 60 },
    { key: 1, printerId: 'a', start: '2099-06-01T12:00', minutes: 30 },
    { key: 2, printerId: 'b', start: '2099-06-01T10:00', minutes: 30 },
    { key: 3, printerId: 'a', start: '', minutes: 30 },
  ];
  const others = siblingsOf(plates, 0, 'a');
  assert.deepEqual(others.map(period => [period.plate, period.own, period.end]), [[2, true, new Date('2099-06-01T12:30').toISOString()]]);
  assert.equal(periodName(others[0]), 'a placa 2 deste documento');
  assert.equal(periodName({ number: 7, plate: 3, start: '', end: '' }), 'a ordem #7 (placa 3)');
  assert.equal(periodName({ number: 7, start: '', end: '' }), 'a ordem #7');
});

test('quotes brought into an order replace the previous ones and keep what was typed', () => {
  const { addQuantities, applyDraft, noQuotes } = load('../web/quote-import.ts', __filename);
  assert.equal(addQuantities('0.1', '0.2'), '0.3');
  assert.equal(addQuantities('3', '1,5'), '4.5');
  const draft = (items, extra = {}) => ({
    quotes: [{ id: 'q1', number: 1, customerName: 'A' }], customerId: null, customerName: 'A', customerContact: null, items,
    slots: [{ printerId: 'p1', minutes: 90, lossPercent: '5', plannedStart: null, items: [{ productId: 'cup', quantity: '0.2' }],
      inputs: [{ productId: 'cup', inputId: null, colorInputId: 'black', quantity: '12' }] }],
    expenses: [{ title: 'Frete', value: '7' }],
    colorBrands: [{ colorInputId: 'black', inputId: 'brand-a' }], conflicts: [], paymentMethodId: null, feePercent: null, notes: 'Orçamento #1 · A', ...extra,
  });
  const typed = {
    rows: [
      { key: 0, productId: 'cup', quantity: '0.1', salePrice: '5', marginPercent: '', extras: [{ key: 0, inputId: 'bag', quantity: '1' }] },
      { key: 1, productId: 'pen', quantity: '1', salePrice: '', marginPercent: '' },
    ],
    expenses: [{ key: 2, title: 'Caixa', value: '3' }],
  };
  const first = applyDraft(typed, noQuotes, draft([{ productId: 'cup', quantity: '0.2', fromStock: '1', salePrice: '4.5', extras: [{ inputId: 'bag', quantity: '2' }] }]));
  // The typed cup joins the quote's line at the quote's price, extras added; the pen and the box stay as typed.
  assert.deepEqual(first.rows.map(row => [row.productId, row.quantity, row.salePrice, row.fromStock]), [['cup', '0.3', '4.5', '1'], ['pen', '1', '', undefined]]);
  assert.deepEqual(first.rows[0].extras.map(row => [row.inputId, row.quantity]), [['bag', '3']]);
  assert.deepEqual(first.expenses.map(row => row.title), ['Frete', 'Caixa']);
  // The quote's plates come pending, with their loss and consumption.
  assert.deepEqual(first.plates.map(plate => [plate.printerId, plate.hours, plate.minutes, plate.lossPercent, plate.start, plate.items]), [['p1', '1', '30', '5', '', { cup: '0.2' }]]);
  assert.deepEqual(first.plates[0].inputs.map(row => [row.source, row.quantity]), [['c:black', '12']]);
  assert.deepEqual(first.brands, { black: 'brand-a' });
  // A new choice takes the old quote's lines out, and no quotes leave only what was typed.
  // A typed line that joined a quote's line comes back as typed when the quote leaves.
  const second = applyDraft(first, first.from, draft([{ productId: 'vase', quantity: '1', fromStock: '0', salePrice: '9', extras: [] }], { expenses: [] }));
  assert.deepEqual(second.rows.map(row => [row.productId, row.quantity, row.salePrice]), [['vase', '1', '9'], ['pen', '1', ''], ['cup', '0.1', '5']]);
  assert.deepEqual(second.rows[2].extras.map(row => [row.inputId, row.quantity]), [['bag', '1']]);
  assert.deepEqual(second.expenses.map(row => row.title), ['Caixa']);
  const none = applyDraft(second, second.from, null);
  assert.deepEqual(none.rows.map(row => row.productId), ['pen', 'cup']);
  assert.equal(new Set([...none.rows, ...none.expenses].map(row => row.key)).size, 3);
  assert.equal(none.plates.length, 1);
});

test('an edited recipe replaces the exact inputs and colors the brand choice sees, and blank lines never reach the API', () => {
  const { recipeDraft, recipePayload, withDraft } = load('../web/recipe-draft.ts', __filename);
  const draft = recipeDraft({ inputs: [{ inputId: 'ring', quantity: '1' }], colors: [{ colorInputId: 'red', quantity: '20' }] });
  const product = { id: 'jesus', name: 'Mini Jesus', wastePercent: '10', exactInputIds: ['bag'], colors: [{ id: 'white', needed: '5' }] };
  assert.deepEqual(withDraft(product, draft), { ...product, exactInputIds: ['ring'], colors: [{ id: 'red', needed: '22' }] });
  assert.equal(withDraft(product, null), product);
  assert.deepEqual(recipePayload({ ...draft, colors: [{ key: 0, colorInputId: 'red', quantity: '2,5' }] }, 'JESUS').colors, [{ colorInputId: 'red', quantity: '2.5' }]);
  assert.throws(() => recipePayload({ inputs: [], colors: [] }, 'JESUS'), /pelo menos um insumo ou uma cor/);
  assert.throws(() => recipePayload({ inputs: [{ key: 0, inputId: '', quantity: '1' }], colors: [] }, 'JESUS'), /Escolha o insumo ou a cor/);
  assert.throws(() => recipePayload({ inputs: [{ key: 0, inputId: 'ring', quantity: '0' }], colors: [] }, 'JESUS'), /maiores que zero/);
});

test('the pieces to produce are the quantity minus the pieces from stock, without floating point', () => {
  const { subtractQuantities } = load('../web/format.ts', __filename);
  assert.equal(subtractQuantities('30', '20'), '10');
  assert.equal(subtractQuantities('0,3', '0.1'), '0.2');
  assert.equal(subtractQuantities('5', '5'), '0');
  assert.equal(subtractQuantities('5', '6'), null);
  assert.equal(subtractQuantities('5', 'abc'), null);
});

test('the installments split the total to the cent and follow the calendar', () => {
  const { monthsLater, splitInstallments, toCents, totalCents } = load('../web/format.ts', __filename);
  assert.deepEqual(splitInstallments(10000, 3, '2027-01-31'), [
    { dueDate: '2027-01-31', amount: '33.34' }, { dueDate: '2027-02-28', amount: '33.33' }, { dueDate: '2027-03-31', amount: '33.33' },
  ]);
  assert.equal(monthsLater('2026-12-19', 1), '2027-01-19');
  assert.deepEqual(['10', '10,5', '0.07', '1,234', 'abc', ''].map(toCents), [1000, 1050, 7, null, null, null]);
  // Floating point would round 1.005 down.
  assert.equal(totalCents([{ quantity: '1', salePrice: '1,005' }], ''), 101);
  assert.equal(totalCents([{ quantity: '3', salePrice: '19.9' }, { quantity: '', salePrice: '5' }], '10'), 5373);
  // The charges add after the discount, which falls only on the items.
  const { chargedTotalCents } = load('../web/format.ts', __filename);
  assert.equal(chargedTotalCents([{ quantity: '3', salePrice: '19.9' }], '10', [{ value: '15' }, { value: '0,5' }, { value: '' }]), 5373 + 1550);
  assert.equal(chargedTotalCents([], '', [{ value: '12.34' }]), 1234);
});

test('the total in cents matches what the API charges', () => {
  const { totalCents } = load('../web/format.ts', __filename);
  const { orderSale } = require('../dist/api/production/sale.js');
  const { owed } = require('../dist/api/receivables/rules.js');
  const d = value => new Prisma.Decimal(value);
  for (const [quantity, salePrice, discount] of [['3', '33.333', '7.5'], ['0.333', '9.99', '0'], ['7', '0.715', '33.33'], ['1', '2.675', '0']]) {
    const sale = orderSale([{ quantity: d(quantity), salePrice: d(salePrice) }], d(discount), d('0'));
    assert.equal(totalCents([{ quantity, salePrice }], discount), owed(sale.total).times(100).toNumber(), quantity + ' x ' + salePrice);
  }
});

test('a plan that does not close the total is explained', () => {
  const { planProblem } = load('../web/installments.tsx', __filename);
  const row = amount => ({ key: 0, dueDate: '2027-01-10', amount });
  assert.equal(planProblem([], 100), null);
  assert.equal(planProblem([row('0,40'), row('0.60')], 100), null);
  assert.match(planProblem([row('0.40')], 100), /somam/);
  assert.match(planProblem([row('')], 100), /valor de cada parcela/);
});

test('the conclusion shows the plan, or one installment due today', () => {
  const { titlesToOpen } = load('../web/installments.tsx', __filename);
  const plan = [{ number: 1, dueDate: '2027-01-10', amount: '40' }, { number: 2, dueDate: '2027-02-10', amount: '60' }];
  assert.deepEqual(titlesToOpen(plan, 10000, '2026-12-19'), plan);
  assert.deepEqual(titlesToOpen([], 3333, '2026-12-19'), [{ number: 1, dueDate: '2026-12-19', amount: '33.33' }]);
  assert.deepEqual(titlesToOpen([], 0, '2026-12-19'), []);
});
