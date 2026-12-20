import { brl, decimal, displayDate, quantity } from './format';
import type { Report, ReportBrand, ReportSection } from './pdf';
import type { Sale } from './sales';

/** Only what the customer may read. Costs, fees, internal notes and the production order never enter the document. */
export type CustomerSale = Pick<Sale, 'number' | 'customerName' | 'customerContact' | 'concludedAt' | 'paymentName' | 'discountPercent' | 'gross' | 'discount' | 'total' | 'received'> & {
  items: Pick<Sale['items'][number], 'name' | 'symbol' | 'quantity' | 'salePrice'>[];
  kits: Pick<Sale['kits'][number], 'name' | 'quantity' | 'salePrice'>[];
  installments: Pick<Sale['installments'][number], 'label' | 'dueDate' | 'amount' | 'receivedAt' | 'receivedAmount' | 'paymentName'>[];
};

const day = (value: string) => new Date(value).toLocaleDateString('pt-BR', { timeZone: 'America/Sao_Paulo' });

/** It is a receipt once everything is paid. Until then it proves the sale and shows what is still to be paid. */
export function saleReceipt(sale: CustomerSale, letterhead: { brand: ReportBrand; footer: string | null }, now = new Date()): Report {
  const paid = sale.installments.filter(row => row.receivedAt);
  const open = sale.installments.filter(row => !row.receivedAt);
  const settled = open.length === 0;
  const received = Number(sale.received) > 0;
  const lines = [...sale.items, ...sale.kits.map(kit => ({ ...kit, symbol: 'kit' }))];
  const table: ReportSection['table'] = {
    columns: [{ label: 'Item', weight: .6 }, { label: 'Produto', weight: 4 }, { label: 'Quantidade', end: true, weight: 1.2 },
      { label: 'Valor unitário', end: true, weight: 1.4 }, { label: 'Total', end: true, weight: 1.4 }],
    rows: lines.map((line, index) => [String(index + 1), line.name, quantity(line.quantity) + ' ' + line.symbol, brl(line.salePrice),
      brl(Number(line.quantity) * Number(line.salePrice))]),
  };
  return {
    title: (settled && received ? 'Recibo da venda #' : 'Comprovante da venda #') + sale.number,
    status: !received && !settled ? 'Pagamento em aberto' : settled ? 'Pago' : 'Pago em parte',
    generated: 'Emitido em ' + now.toLocaleDateString('pt-BR', { timeZone: 'America/Sao_Paulo' }), brand: letterhead.brand, footer: letterhead.footer,
    sections: [
      { heading: 'Cliente', fields: [['Nome', sale.customerName], ...(sale.customerContact ? [['Contato', sale.customerContact] as [string, string]] : []),
        ...(sale.concludedAt ? [['Data da venda', day(sale.concludedAt)] as [string, string]] : [])] },
      { heading: 'Produtos', table },
      { heading: 'Valores', total: {
        lines: Number(sale.discountPercent) > 0 ? [['Subtotal', brl(sale.gross)], ['Desconto (' + decimal(sale.discountPercent) + '%)', '− ' + brl(sale.discount)]] : [],
        label: 'VALOR TOTAL', value: brl(sale.total),
      } },
      ...(paid.length ? [{
        heading: 'Pagamentos recebidos',
        notes: ['Recebemos de ' + sale.customerName + ' a quantia de ' + brl(sale.received) + ', referente aos produtos acima.'],
        table: {
          columns: [{ label: 'Parcela' }, { label: 'Recebida em' }, { label: 'Forma de pagamento', weight: 2 }, { label: 'Valor', end: true }],
          rows: paid.map(row => [row.label, displayDate(row.receivedAt!), row.paymentName ?? sale.paymentName ?? 'Não informada', brl(row.receivedAmount)]),
        },
      }] : []),
      ...(open.length ? [{
        heading: 'Parcelas em aberto',
        table: { columns: [{ label: 'Parcela' }, { label: 'Vencimento' }, { label: 'Valor', end: true }], rows: open.map(row => [row.label, displayDate(row.dueDate), brl(row.amount)]) },
      }] : []),
      { heading: 'Observação', notes: ['Este documento não substitui a nota fiscal.'] },
    ],
  };
}
