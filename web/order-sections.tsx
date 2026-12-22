import type { Dispatch, ReactNode, SetStateAction } from 'react';
import { Plus, Trash2 } from 'lucide-react';
import { MarginHelp } from './margin-help';
import { quantity, brl, Select } from './ui';

/** Sections shared by the production order and the quote: products with price and margin, manual expenses and sale terms. */
/**
 * `fromStock` is the part of a quote's quantity taken from stock, with its own `stockPrice`; an order takes it on top of what it produces.
 * `extras` are inputs outside the plates, and `expenses` the quote's own expenses of the product. Sales leave them out.
 */
export type LineRow = {
  key: number; productId: string; quantity: string; salePrice: string; marginPercent: string; fromStock?: string; stockPrice?: string;
  extras?: ExtraRow[]; expenses?: ExpenseRow[];
};
export const blankLine = (key: number): LineRow => ({ key, productId: '', quantity: '', salePrice: '', marginPercent: '' });
export type LineProduct = { id: string; sku: string; name: string; symbol: string; salePrice?: string | null; marginPercent?: string | null };
/** The saved estimate of a line. A quote prices on the cost with its linked costs; an order on the unit cost alone. */
type Estimate = { productId: string; suggestedPrice: string | null; belowTargetMargin: boolean; pricedCost?: string | null; unitCost?: string; salePercent?: string };
/** `charged` bills a general expense, such as freight, to the customer too. `productId` ties an order's expense to one product's pieces. */
export type ExpenseRow = { key: number; title: string; value: string; charged?: boolean; productId?: string };
/** An input of one product outside its plates, such as a bag, in its base unit, for all the product's pieces. */
export type ExtraRow = { key: number; inputId: string; quantity: string };
export type ExtraOption = { id: string; sku: string; name: string; symbol: string };
export const extraPayload = (rows: ExtraRow[] = []) => rows.map(({ inputId, quantity }) => ({ inputId, quantity: quantity.trim().replace(',', '.') }));
const nextKey = (rows: { key: number }[]) => Math.max(-1, ...rows.map(row => row.key)) + 1;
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

/**
 * Expenses typed by hand. `chargeable` offers to bill each one to the customer; `of` names whose expenses they are.
 * `products` lets each expense fall on one product's pieces; left empty, it is shared by every produced piece.
 */
export function ExpenseLines({ expenses, setExpenses, chargeable = false, of = '', products }: {
  expenses: ExpenseRow[]; setExpenses: (update: (rows: ExpenseRow[]) => ExpenseRow[]) => void; chargeable?: boolean; of?: string;
  products?: { id: string; name: string }[];
}) {
  const change = (key: number, values: Partial<ExpenseRow>) => setExpenses(items => items.map(item => item.key === key ? { ...item, ...values } : item));
  const name = (index: number) => 'despesa ' + (index + 1) + (of ? ' de ' + of : '');
  return <>
    {expenses.map((row, index) => <div className="stack" style={{ gap: 4 }} key={row.key}>
      <div className="component-row" style={{ gridTemplateColumns: 'minmax(0, 2fr) minmax(0, 1fr) auto' }}>
        <label>Título<input aria-label={'Título da ' + name(index)} required maxLength={120} value={row.title} onChange={event => change(row.key, { title: event.target.value })} /></label>
        <label>Valor<input aria-label={'Valor da ' + name(index)} required inputMode="decimal" value={row.value} onChange={event => change(row.key, { value: event.target.value })} /></label>
        <button type="button" className="icon-button" aria-label={'Remover ' + name(index)}
          onClick={() => setExpenses(items => items.filter(item => item.key !== row.key))}><Trash2 size={18} aria-hidden="true" /></button>
      </div>
      {products && <label>Produto<select aria-label={'Produto da ' + name(index)} value={row.productId ?? ''} onChange={event => change(row.key, { productId: event.target.value })}>
        <option value="">Todos os produtos (rateio pelas peças)</option>
        {products.map(product => <option key={product.id} value={product.id}>{product.name}</option>)}
        {row.productId && !products.some(product => product.id === row.productId) && <option value={row.productId}>Produto fora da ordem</option>}
      </select></label>}
      {chargeable && <label className="check"><input type="checkbox" checked={Boolean(row.charged)} onChange={event => change(row.key, { charged: event.target.checked })} />
        Cobrar do cliente (entra no total e no PDF)</label>}
    </div>)}
    <button type="button" className="btn secondary" style={{ alignSelf: 'flex-start' }} disabled={expenses.length >= 20 && Boolean(of)}
      onClick={() => setExpenses(items => [...items, { key: nextKey(items), title: '', value: '', ...(chargeable ? { charged: false } : {}) }])}>
      <Plus size={16} aria-hidden="true" />Adicionar despesa</button>
  </>;
}

/**
 * Inputs of one product outside its plates, such as a bag or a label, for all its pieces. The customer never sees them.
 * `excluded` are the products of the document, which cannot be inputs of each other.
 */
export function ExtraLines({ rows, setRows, inputs, excluded, of }: {
  rows: ExtraRow[]; setRows: (update: (rows: ExtraRow[]) => ExtraRow[]) => void; inputs: ExtraOption[]; excluded: string[]; of: string;
}) {
  const change = (key: number, values: Partial<ExtraRow>) => setRows(items => items.map(item => item.key === key ? { ...item, ...values } : item));
  return <>
    {rows.map((row, index) => {
      const input = inputs.find(item => item.id === row.inputId);
      const options = inputs.filter(item => item.id === row.inputId || (!excluded.includes(item.id) && !rows.some(other => other.inputId === item.id)));
      return <div className="component-row" style={{ gridTemplateColumns: 'minmax(0, 2fr) minmax(0, 1fr) auto' }} key={row.key}>
        <Select name={'extra' + of + row.key} label={'Insumo extra ' + (index + 1)} defaultValue={row.inputId}
          options={options.map(item => ({ id: item.id, name: item.sku + ' · ' + item.name }))} onChange={inputId => change(row.key, { inputId })} />
        <label>{'Para todas as peças' + (input ? ' (' + input.symbol + ')' : '')}
          <input aria-label={'Quantidade do insumo extra ' + (index + 1) + ' de ' + of} inputMode="decimal" required value={row.quantity}
            onChange={event => change(row.key, { quantity: event.target.value })} />
        </label>
        <button type="button" className="icon-button" aria-label={'Remover insumo extra ' + (index + 1) + ' de ' + of}
          onClick={() => setRows(items => items.filter(item => item.key !== row.key))}><Trash2 size={18} aria-hidden="true" /></button>
      </div>;
    })}
    <button type="button" className="btn secondary small" style={{ alignSelf: 'flex-start' }} disabled={rows.length >= 50}
      onClick={() => setRows(items => [...items, { key: nextKey(items), inputId: '', quantity: '' }])}>
      <Plus size={14} aria-hidden="true" />Adicionar insumo extra</button>
  </>;
}

/** Discount over the whole sale, the payment method and its fee, with the totals the API will compute. */
export function SaleFields({ discount, setDiscount, payments, paymentId, setPaymentId, fee, setFee, sale }: {
  discount: string; setDiscount: (value: string) => void; payments: PaymentOption[]; paymentId: string; setPaymentId: (value: string) => void;
  fee: string; setFee: (value: string) => void; sale: Record<'gross' | 'discount' | 'total' | 'fee' | 'net', string | number> & { charges?: string | number } | null;
}) {
  const payment = payments.find(method => method.id === paymentId);
  return <>
    <div className="form-grid">
      <label>Desconto sobre o total (%)<input name="discountPercent" inputMode="decimal" placeholder="0" value={discount} onChange={event => setDiscount(event.target.value)} /></label>
      <Select name="paymentMethodId" label="Forma de pagamento" required={false} options={payments} defaultValue={paymentId || undefined} onChange={setPaymentId} />
      <label>Taxa (%)<input name="feePercent" inputMode="decimal" value={fee} placeholder={payment?.feePercent ?? '0'} onChange={event => setFee(event.target.value)} />
        <span className="hint">Vazio: usa a taxa da forma de pagamento.</span></label>
    </div>
    {sale && <p className="hint" role="status">Bruto {brl(sale.gross)} · Desconto {brl(sale.discount)}{Number(sale.charges ?? 0) > 0 ? <> · Cobrado à parte {brl(sale.charges)}</> : null} · Total {brl(sale.total)} · Taxa {brl(sale.fee)} · <strong>Líquido {brl(sale.net)}</strong></p>}
  </>;
}
