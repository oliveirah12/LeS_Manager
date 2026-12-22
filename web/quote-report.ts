import { brl, decimal, displayDate, duration, quantity } from './format';
import type { Report, ReportBrand, ReportImage, ReportSection } from './pdf';
import type { Quote } from './quote-types';

/**
 * Only what the customer may read. The function picks each field by name and never reads the budget, the margins,
 * the internal expenses or the result, so a profile that sees costs still sends a clean document. Of the expenses, only
 * the ones charged to the customer, such as freight, appear, and each line shows one price: its total over the quantity.
 */
export type CustomerQuote = Pick<Quote,
  'number' | 'customerName' | 'customerContact' | 'title' | 'description' | 'details' | 'printPlates' | 'estimatedMinutes' | 'deliveryDays' | 'validUntil' | 'discountPercent'
> & {
  items: Pick<Quote['items'][number], 'productId' | 'name' | 'colors' | 'symbol' | 'quantity' | 'price' | 'total'>[];
  sale: Pick<NonNullable<Quote['sale']>, 'gross' | 'discount' | 'total'> & { charges?: string } | null;
  expenses?: Quote['expenses'];
  paymentTerms?: string | null;
};

const plural = (count: number, one: string, many: string) => count + ' ' + (count === 1 ? one : many);
/** The priced items of a quote. Details often point to one by its number, as in "Item 2". The customer reads each color, never its brand. */
/** A line priced by its one price; a sample line may still name it `salePrice`. */
type ItemLine = Omit<CustomerQuote['items'][number], 'price'> & ({ price: string } | { salePrice: string });
export function quoteItemsTable(items: ItemLine[]): NonNullable<ReportSection['table']> {
  const colored = items.some(item => item.colors.length);
  return {
    columns: [
      { label: 'Item', weight: .6 }, { label: 'Produto', weight: colored ? 3.2 : 4 }, ...(colored ? [{ label: 'Cores', weight: 1.4 }] : []),
      { label: 'Quantidade', end: true, weight: 1.2 }, { label: 'Valor unitário', end: true, weight: 1.4 }, { label: 'Total', end: true, weight: 1.4 },
    ],
    rows: items.map((item, index) => [
      String(index + 1), item.name, ...(colored ? [item.colors.join(', ') || '—'] : []),
      quantity(item.quantity) + ' ' + item.symbol, brl('price' in item ? item.price : item.salePrice), brl(item.total),
    ]),
  };
}

/** Each line typed stays a line in the PDF. Blank ones are left out. */
const textLines = (text: string | null) => (text ?? '').split(/\r?\n/).filter(line => line.trim());

/** The company's payment data and notes, the same in every quote. Without them the section does not exist. */
export function companyNotes(notes: string | null): ReportSection[] {
  const lines = textLines(notes);
  return lines.length ? [{ heading: 'Pagamento e observações', notes: lines }] : [];
}

export function quoteReport(
  quote: CustomerQuote, letterhead: { brand: ReportBrand; notes: string | null; footer: string | null }, image: ReportImage | null, now = new Date(),
): Report {
  const time = [quote.printPlates ? plural(quote.printPlates, 'placa', 'placas') : '', duration(quote.estimatedMinutes)].filter(Boolean).join(' · ');
  const discounted = Number(quote.discountPercent) > 0 && quote.sale;
  const charged = quote.sale ? (quote.expenses ?? []).filter(row => row.charged && Number(row.value) > 0) : [];
  const lines: [string, string][] = [
    ...(discounted || charged.length ? [['Subtotal', brl(quote.sale!.gross)]] as [string, string][] : []),
    ...(discounted ? [['Desconto (' + decimal(quote.discountPercent) + '%)', '− ' + brl(quote.sale!.discount)]] as [string, string][] : []),
    ...charged.map(row => [row.title, brl(row.value)] as [string, string]),
  ];
  const terms = textLines(quote.paymentTerms ?? null);
  return {
    title: 'Orçamento #' + quote.number, status: 'Válido até ' + displayDate(quote.validUntil),
    generated: 'Emitido em ' + now.toLocaleDateString('pt-BR'), brand: letterhead.brand, footer: letterhead.footer,
    sections: [
      { heading: 'Cliente', fields: [['Nome', quote.customerName], ...(quote.customerContact ? [['Contato', quote.customerContact] as [string, string]] : [])] },
      { heading: quote.title, notes: textLines(quote.description), image },
      { heading: 'Produtos', table: quoteItemsTable(quote.items) },
      ...(quote.details.length ? [{
        heading: 'Detalhes do pedido',
        table: { columns: [{ label: 'Descrição', weight: 1 }, { label: 'Detalhes', weight: 2 }], rows: quote.details.map(row => [row.label, row.value]) },
      }] : []),
      {
        heading: 'Produção e entrega',
        fields: [
          ['Tempo estimado de impressão', time],
          ...(quote.deliveryDays ? [['Prazo de entrega', plural(quote.deliveryDays, 'dia', 'dias')] as [string, string]] : []),
        ],
      },
      {
        heading: 'Valores', total: { lines, label: 'VALOR TOTAL', value: brl(quote.sale?.total) },
        notes: [...terms.map((line, index) => (index ? '' : 'Condições de pagamento: ') + line), 'Orçamento válido até ' + displayDate(quote.validUntil) + '.'],
      },
      ...companyNotes(letterhead.notes),
    ],
  };
}
