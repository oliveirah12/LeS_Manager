import { brl, decimal, displayDate, formatDocument, lineTotal, quantity } from './format';
import type { Report, ReportBrand } from './pdf';
import type { Sale } from './sales';

/**
 * What the invoice needs, and nothing internal: costs, fees, margins, notes and the production order stay out.
 * The items carry their code (SKU), since the invoice system usually asks for it.
 */
export type InvoiceSale = Pick<Sale, 'number' | 'status' | 'customerName' | 'customerContact' | 'customerDocument' | 'customerEmail' | 'customerAddress'
  | 'customerDistrict' | 'customerZipCode' | 'customerCity' | 'customerState' | 'concludedAt' | 'createdAt' | 'paymentName' | 'paymentTerms'
  | 'discountPercent' | 'gross' | 'discount' | 'total'> & {
  items: Pick<Sale['items'][number], 'sku' | 'name' | 'symbol' | 'quantity' | 'salePrice' | 'total'>[];
  kits: Pick<Sale['kits'][number], 'sku' | 'name' | 'quantity' | 'salePrice' | 'total'>[];
  charges: Pick<Sale['charges'][number], 'title' | 'value'>[];
  installments: Pick<Sale['installments'][number], 'label' | 'dueDate' | 'amount'>[];
};
/** The letterhead, as the receipt takes it. Its contact block usually holds the CNPJ and the address of the company. */
export type InvoiceCompany = { brand: ReportBrand; footer: string | null };

const day = (value: string) => new Date(value).toLocaleDateString('pt-BR', { timeZone: 'America/Sao_Paulo' });
const field = (label: string, value: string | null | undefined): [string, string][] => value?.trim() ? [[label, value.trim()]] : [];

/** "Dados para nota fiscal": the base to issue the invoice in another system. It has no fiscal value of its own. */
export function saleInvoice(sale: InvoiceSale, company: InvoiceCompany, now = new Date()): Report {
  const lines = [...sale.items, ...sale.kits.map(kit => ({ ...kit, symbol: 'kit' }))];
  const cityState = [sale.customerCity, sale.customerState].filter(Boolean).join(' / ');
  const missing = [!sale.customerDocument && 'CPF/CNPJ', !sale.customerAddress && 'endereço', !sale.customerZipCode && 'CEP', !cityState && 'cidade e UF'].filter(Boolean);
  return {
    title: 'Dados para nota fiscal · venda #' + sale.number,
    status: sale.status === 'DONE' ? 'Venda concluída' : sale.status === 'CANCELED' ? 'Venda cancelada' : 'Venda em rascunho',
    generated: 'Gerado em ' + now.toLocaleDateString('pt-BR', { timeZone: 'America/Sao_Paulo' }), brand: company.brand, footer: company.footer,
    sections: [
      { heading: 'Emitente', fields: [['Nome', company.brand.name], ...field('Dados da empresa', company.brand.contact?.split(/\r?\n/).filter(line => line.trim()).join(' · '))] },
      {
        heading: 'Destinatário',
        ...(missing.length ? { notes: ['Faltam ' + missing.join(', ') + ' do cliente. Complete na venda antes de emitir a nota.'] } : {}),
        fields: [
          ['Nome ou razão social', sale.customerName], ...field('CPF/CNPJ', formatDocument(sale.customerDocument)), ...field('Telefone', sale.customerContact),
          ...field('E-mail', sale.customerEmail), ...field('Endereço', sale.customerAddress), ...field('Bairro', sale.customerDistrict),
          ...field('CEP', sale.customerZipCode), ...field('Cidade / UF', cityState),
        ],
      },
      {
        heading: 'Produtos',
        table: {
          columns: [{ label: 'Item', weight: .5 }, { label: 'Código', weight: 1.4 }, { label: 'Descrição', weight: 3 }, { label: 'Quantidade', end: true, weight: 1.2 },
            { label: 'Valor unitário', end: true, weight: 1.3 }, { label: 'Total', end: true, weight: 1.3 }],
          rows: lines.map((line, index) => [String(index + 1), line.sku, line.name, quantity(line.quantity) + ' ' + line.symbol, brl(line.salePrice),
            brl(lineTotal(line))]),
        },
      },
      {
        heading: 'Valores', total: {
          lines: [
            ['Produtos', brl(sale.gross)],
            ...(Number(sale.discountPercent) > 0 ? [['Desconto nos produtos (' + decimal(sale.discountPercent) + '%)', '− ' + brl(sale.discount)] as [string, string]] : []),
            ...sale.charges.map(charge => [charge.title, brl(charge.value)] as [string, string]),
          ],
          label: 'VALOR TOTAL', value: brl(sale.total),
        },
      },
      {
        heading: 'Pagamento',
        fields: [
          ['Forma de pagamento', sale.paymentName ?? 'Não informada'], ...field('Condições', sale.paymentTerms),
          ['Data da venda', day(sale.concludedAt ?? sale.createdAt)],
        ],
        ...(sale.installments.length ? { table: {
          columns: [{ label: 'Parcela' }, { label: 'Vencimento' }, { label: 'Valor', end: true }],
          rows: sale.installments.map(row => [row.label, displayDate(row.dueDate), brl(row.amount)]),
        } } : {}),
      },
      { heading: 'Observação', notes: ['Documento interno de apoio para emitir a nota fiscal em outro sistema. Ele não substitui a nota fiscal.'] },
    ],
  };
}
