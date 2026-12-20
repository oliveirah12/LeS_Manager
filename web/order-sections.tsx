import type { Dispatch, ReactNode, SetStateAction } from 'react';
import { Plus, Trash2 } from 'lucide-react';
import { MarginHelp } from './margin-help';
import { quantity, brl, Select } from './ui';

/** Sections shared by the production order and the quote: products with price and margin, manual expenses and sale terms. */
/** `fromStock` is the part of a quote's quantity taken from stock. Orders leave it out. */
export type LineRow = { key: number; productId: string; quantity: string; salePrice: string; marginPercent: string; fromStock?: string };
export const blankLine = (key: number): LineRow => ({ key, productId: '', quantity: '', salePrice: '', marginPercent: '' });
export type LineProduct = { id: string; sku: string; name: string; symbol: string; salePrice?: string | null; marginPercent?: string | null };
/** The saved estimate of a line. A quote prices on the cost with its linked costs; an order on the unit cost alone. */
type Estimate = { productId: string; suggestedPrice: string | null; belowTargetMargin: boolean; pricedCost?: string | null; unitCost?: string; salePercent?: string };
export type ExpenseRow = { key: number; title: string; value: string };
/** An input outside the recipes, in its base unit. TOTAL is only offered by a quote: an order always splits among its products. */
export type Allocation = 'VALUE' | 'EQUAL' | 'TOTAL';
export type ExtraRow = { key: number; inputId: string; quantity: string; allocation: Allocation };
export type ExtraOption = { id: string; sku: string; name: string; symbol: string };
const allocationOptions: { id: Allocation; name: string }[] = [
  { id: 'VALUE', name: 'Por produto, pelo valor' }, { id: 'EQUAL', name: 'Por produto, em partes iguais' }, { id: 'TOTAL', name: 'No total do orçamento' },
];
export const extraPayload = (rows: ExtraRow[]) => rows.map(({ inputId, quantity, allocation }) => ({ inputId, quantity: quantity.trim(), allocation }));
/** What a folded block of extras holds. */
export function extrasSummary(rows: ExtraRow[], inputs: ExtraOption[]) {
  if (!rows.length) return 'Nenhum insumo extra';
  return rows.map(row => { const input = inputs.find(item => item.id === row.inputId); return input ? (row.quantity.trim() || '0') + ' ' + input.symbol + ' ' + input.sku : 'Em preenchimento'; }).join(', ');
}
type PaymentOption = { id: string; name: string; feePercent: string | null };

/**
 * Each product in its own block. Choosing a product brings its registered price and margin, which stay editable for
 * this document only, and `colors` draws the product's colors at the bottom of its block. `noun` names the lines,
 * as kits in a sale, and an `optional` list may be left empty.
 */
export function ProductLines({ rows, setRows, products, estimates = [], seeCosts, scope, priceRequired = false, colors, noun = 'produto', optional = false, locked = false }: {
  rows: LineRow[]; setRows: Dispatch<SetStateAction<LineRow[]>>; products: LineProduct[]; estimates?: Estimate[]; seeCosts: boolean;
  scope: string; priceRequired?: boolean; colors?: (row: LineRow, label: string) => ReactNode; noun?: string; optional?: boolean;
  /** The products and quantities come from elsewhere, so only the price changes here. */
  locked?: boolean;
}) {
  const title = noun[0].toUpperCase() + noun.slice(1);
  const change = (key: number, values: Partial<LineRow>) => setRows(items => items.map(item => item.key === key ? { ...item, ...values } : item));
  function choose(key: number, productId: string) {
    const product = products.find(item => item.id === productId);
    change(key, { productId, salePrice: product?.salePrice ?? '', marginPercent: product?.marginPercent ?? '' });
  }
  return <>
    {rows.map((row, index) => {
      const product = products.find(item => item.id === row.productId);
      const options = products.filter(item => item.id === row.productId || !rows.some(other => other.productId === item.id));
      const estimate = estimates.find(item => item.productId === row.productId);
      return <div className="stack product-line" role="group" aria-label={title + ' ' + (index + 1)} key={row.key}>
        {locked ? <strong>{product && product.sku + ' · ' + product.name + ' · ' + quantity(row.quantity) + ' ' + product.symbol}</strong>
          : <div className="component-row" style={{ gridTemplateColumns: 'minmax(0, 2fr) minmax(0, 1fr) auto' }}>
          <Select name={noun + row.key} label={title + ' ' + (index + 1)} options={options.map(item => ({ id: item.id, name: item.sku + ' · ' + item.name }))} defaultValue={row.productId}
            onChange={value => choose(row.key, value)} />
          <label>{'Quantidade' + (product ? ' (' + product.symbol + ')' : '')}
            <input name={'quantity' + row.key} inputMode="decimal" required value={row.quantity} onChange={event => change(row.key, { quantity: event.target.value })} /></label>
          <button type="button" className="icon-button" aria-label={'Remover ' + noun + ' ' + (index + 1)} disabled={!optional && rows.length === 1}
            onClick={() => setRows(items => items.filter(item => item.key !== row.key))}><Trash2 size={18} aria-hidden="true" /></button>
        </div>}
        <div className="form-grid">
          <label>Preço por unidade<input aria-label={'Preço do ' + noun + ' ' + (index + 1)} inputMode="decimal" required={priceRequired} value={row.salePrice}
            placeholder={priceRequired ? undefined : seeCosts ? 'Sem preço' : 'Preço do cadastro'} onChange={event => change(row.key, { salePrice: event.target.value })} />
            {estimate?.suggestedPrice && estimate.suggestedPrice !== row.salePrice && <button type="button" className="btn ghost small" style={{ alignSelf: 'flex-start' }}
              onClick={() => change(row.key, { salePrice: estimate.suggestedPrice! })}>Usar sugerido: {brl(estimate.suggestedPrice)}</button>}
            {estimate?.belowTargetMargin && <span className="hint">O preço está abaixo da margem desejada.</span>}</label>
          {seeCosts && <label>Margem desejada (%)<input aria-label={'Margem do produto ' + (index + 1)} inputMode="decimal" value={row.marginPercent}
            onChange={event => change(row.key, { marginPercent: event.target.value })} /><span className="hint with-help">Vale só para {scope}.
            <MarginHelp cost={estimate?.pricedCost ?? estimate?.unitCost} margin={row.marginPercent} salePercent={Number(estimate?.salePercent ?? 0)} /></span></label>}
        </div>
        {product && colors?.(row, product.sku + ' · ' + product.name)}
      </div>;
    })}
    {!locked && <button type="button" className="btn secondary" style={{ alignSelf: 'flex-start' }} disabled={rows.length >= products.length}
      onClick={() => setRows(items => [...items, blankLine(Math.max(-1, ...items.map(item => item.key)) + 1)])}>
      <Plus size={16} aria-hidden="true" />Adicionar {noun}</button>}
  </>;
}

export function ExpenseLines({ expenses, setExpenses }: { expenses: ExpenseRow[]; setExpenses: Dispatch<SetStateAction<ExpenseRow[]>> }) {
  const change = (key: number, values: Partial<ExpenseRow>) => setExpenses(items => items.map(item => item.key === key ? { ...item, ...values } : item));
  return <>
    {expenses.map((row, index) => <div className="component-row" style={{ gridTemplateColumns: 'minmax(0, 2fr) minmax(0, 1fr) auto' }} key={row.key}>
      <label>Título<input aria-label={'Título da despesa ' + (index + 1)} required maxLength={120} value={row.title} onChange={event => change(row.key, { title: event.target.value })} /></label>
      <label>Valor<input aria-label={'Valor da despesa ' + (index + 1)} required inputMode="decimal" value={row.value} onChange={event => change(row.key, { value: event.target.value })} /></label>
      <button type="button" className="icon-button" aria-label={'Remover despesa ' + (index + 1)}
        onClick={() => setExpenses(items => items.filter(item => item.key !== row.key))}><Trash2 size={18} aria-hidden="true" /></button>
    </div>)}
    <button type="button" className="btn secondary" style={{ alignSelf: 'flex-start' }}
      onClick={() => setExpenses(items => [...items, { key: Math.max(-1, ...items.map(item => item.key)) + 1, title: '', value: '' }])}>
      <Plus size={16} aria-hidden="true" />Adicionar despesa</button>
  </>;
}

/**
 * Inputs the recipes do not have, such as a bag or a label. The customer never sees them. Each one is shared among
 * the products by value or in equal parts, and in a quote it may stay off the price of each piece.
 */
export function ExtraLines({ rows, setRows, inputs, productIds, total = false }: {
  rows: ExtraRow[]; setRows: Dispatch<SetStateAction<ExtraRow[]>>; inputs: ExtraOption[]; productIds: string[]; total?: boolean;
}) {
  const change = (key: number, values: Partial<ExtraRow>) => setRows(items => items.map(item => item.key === key ? { ...item, ...values } : item));
  const allocations = total ? allocationOptions : allocationOptions.filter(option => option.id !== 'TOTAL');
  return <>
    {rows.map((row, index) => {
      const input = inputs.find(item => item.id === row.inputId);
      const options = inputs.filter(item => item.id === row.inputId || (!productIds.includes(item.id) && !rows.some(other => other.inputId === item.id)));
      return <div className="stack product-line" role="group" aria-label={'Insumo extra ' + (index + 1)} key={row.key}>
        <div className="component-row" style={{ gridTemplateColumns: 'minmax(0, 2fr) minmax(0, 1fr) auto' }}>
          <Select name={'extra' + row.key} label={'Insumo ' + (index + 1)} defaultValue={row.inputId}
            options={options.map(item => ({ id: item.id, name: item.sku + ' · ' + item.name }))} onChange={inputId => change(row.key, { inputId })} />
          <label>{'Quantidade' + (input ? ' (' + input.symbol + ')' : '')}
            <input aria-label={'Quantidade do insumo extra ' + (index + 1)} inputMode="decimal" required value={row.quantity} onChange={event => change(row.key, { quantity: event.target.value })} />
          </label>
          <button type="button" className="icon-button" aria-label={'Remover insumo extra ' + (index + 1)}
            onClick={() => setRows(items => items.filter(item => item.key !== row.key))}><Trash2 size={18} aria-hidden="true" /></button>
        </div>
        <Select name={'allocation' + row.key} label="Rateio" defaultValue={row.allocation} options={allocations}
          onChange={allocation => change(row.key, { allocation: (allocation || 'VALUE') as Allocation })} />
      </div>;
    })}
    <button type="button" className="btn secondary" style={{ alignSelf: 'flex-start' }}
      onClick={() => setRows(items => [...items, { key: Math.max(-1, ...items.map(item => item.key)) + 1, inputId: '', quantity: '', allocation: 'VALUE' }])}>
      <Plus size={16} aria-hidden="true" />Adicionar insumo extra</button>
  </>;
}

/** Discount over the whole sale, the payment method and its fee, with the totals the API will compute. */
export function SaleFields({ discount, setDiscount, payments, paymentId, setPaymentId, fee, setFee, sale }: {
  discount: string; setDiscount: (value: string) => void; payments: PaymentOption[]; paymentId: string; setPaymentId: (value: string) => void;
  fee: string; setFee: (value: string) => void; sale: Record<'gross' | 'discount' | 'total' | 'fee' | 'net', string | number> | null;
}) {
  const payment = payments.find(method => method.id === paymentId);
  return <>
    <div className="form-grid">
      <label>Desconto sobre o total (%)<input name="discountPercent" inputMode="decimal" placeholder="0" value={discount} onChange={event => setDiscount(event.target.value)} /></label>
      <Select name="paymentMethodId" label="Forma de pagamento" required={false} options={payments} defaultValue={paymentId || undefined} onChange={setPaymentId} />
      <label>Taxa (%)<input name="feePercent" inputMode="decimal" value={fee} placeholder={payment?.feePercent ?? '0'} onChange={event => setFee(event.target.value)} />
        <span className="hint">Vazio: usa a taxa da forma de pagamento.</span></label>
    </div>
    {sale && <p className="hint" role="status">Bruto {brl(sale.gross)} · Desconto {brl(sale.discount)} · Total {brl(sale.total)} · Taxa {brl(sale.fee)} · <strong>Líquido {brl(sale.net)}</strong></p>}
  </>;
}
