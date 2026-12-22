import type { ExpenseRow, ExtraRow, LineRow } from './order-sections';
import { addQuantities } from './format';
import { platesFrom, type PrintPlate } from './slots';

export { addQuantities } from './format';

/**
 * What the API drafts from the chosen quotes. Prices already carry each quote's discount, `quantity` is what the order
 * produces and `fromStock` the pieces it takes from stock on top. The product expenses come as general ones, named by SKU.
 */
export type QuoteDraft = {
  quotes: { id: string; number: number; customerName: string }[];
  /** The customer, when every quote has the same one. */
  customerId: string | null; customerName: string | null; customerContact: string | null;
  items: { productId: string; quantity: string; fromStock: string; salePrice: string; marginPercent?: string | null; extras: { inputId: string; quantity: string }[] }[];
  slots: {
    printerId: string; minutes: number; lossPercent: string; plannedStart: string | null; items: { productId: string; quantity: string }[];
    inputs: { productId: string; inputId: string | null; colorInputId: string | null; quantity: string }[];
  }[];
  expenses: { title: string; value: string; charged?: boolean; productId?: string | null }[];
  colorBrands: { colorInputId: string; inputId: string }[];
  conflicts: string[];
  paymentMethodId: string | null; feePercent: string | null; notes: string;
};
type FormParts = { rows: LineRow[]; expenses: ExpenseRow[] };
/**
 * The keys of the lines that came from the last draft; the others were typed by the person and stay. A typed line that
 * joined a quote's line is kept in `absorbed`, so it comes back as typed when that quote leaves.
 */
export type FromQuotes = { rows: number[]; expenses: number[]; absorbed: { rows: LineRow[] } };
export const noQuotes: FromQuotes = { rows: [], expenses: [], absorbed: { rows: [] } };

/** The extras of a line, each input once, adding what the typed lines had. */
function mergedExtras(first: { inputId: string; quantity: string }[], typed: LineRow[]) {
  const merged: { inputId: string; quantity: string }[] = first.map(row => ({ ...row }));
  for (const extra of typed.flatMap(row => row.extras ?? [])) {
    const seen = merged.find(row => row.inputId === extra.inputId);
    if (seen) seen.quantity = addQuantities(seen.quantity, extra.quantity || '0');
    else merged.push({ inputId: extra.inputId, quantity: extra.quantity });
  }
  return merged.map((row, key): ExtraRow => ({ key, ...row }));
}

/**
 * The form after choosing quotes: what came from the previous choice leaves, the new draft comes in, and what the
 * person typed stays. A typed product that is also in a quote joins its line, adding the quantity and extras at the
 * quote's price. The plates are the quotes', pending and with their consumption; an empty choice gives one empty plate.
 */
export function applyDraft(form: FormParts, from: FromQuotes, draft: QuoteDraft | null) {
  const manualRows = [...form.rows.filter(row => row.productId && !from.rows.includes(row.key)), ...from.absorbed.rows];
  const manualExpenses = form.expenses.filter(row => !from.expenses.includes(row.key));
  let key = Math.max(-1, ...[...form.rows, ...form.expenses, ...manualRows].map(row => row.key)) + 1;
  const items = draft?.items ?? [];
  const quoteRows: LineRow[] = items.map(item => {
    const typed = manualRows.filter(row => row.productId === item.productId);
    return {
      key: key++, productId: item.productId, quantity: typed.reduce((sum, row) => addQuantities(sum, row.quantity || '0'), item.quantity),
      salePrice: item.salePrice, marginPercent: item.marginPercent ?? '', fromStock: item.fromStock, extras: mergedExtras(item.extras, typed),
    };
  });
  const quoteExpenses = (draft?.expenses ?? []).map(row => ({ key: key++, ...row, productId: row.productId ?? '' }));
  const rows = [...quoteRows, ...manualRows.filter(row => !items.some(item => item.productId === row.productId))];
  const plates: PrintPlate[] = platesFrom(draft?.slots.map(slot => ({ ...slot, printer: { id: slot.printerId }, plannedStart: null })));
  return {
    rows: rows.length ? rows : [{ key: key++, productId: '', quantity: '', salePrice: '', marginPercent: '' }],
    plates,
    expenses: [...quoteExpenses, ...manualExpenses],
    from: {
      rows: quoteRows.map(row => row.key), expenses: quoteExpenses.map(row => row.key),
      absorbed: { rows: manualRows.filter(row => items.some(item => item.productId === row.productId)) },
    },
    brands: Object.fromEntries((draft?.colorBrands ?? []).map(row => [row.colorInputId, row.inputId])),
  };
}
