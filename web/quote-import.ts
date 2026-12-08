import type { ExpenseRow, ExtraRow, LineRow } from './order-sections';
import { blankGroup, localValue, type PrintGroup } from './slots';

/** What the API drafts from the chosen quotes. Prices already carry each quote's discount. */
export type QuoteDraft = {
  quotes: { id: string; number: number; customerName: string }[];
  items: { productId: string; quantity: string; salePrice: string; marginPercent?: string | null }[];
  slots: { plates: number | null; printerId: string; minutes: number; plannedStart: string | null }[];
  expenses: { title: string; value: string }[];
  extraInputs: { inputId: string; quantity: string; allocation: ExtraRow['allocation'] }[];
  colorBrands: { colorInputId: string; inputId: string }[];
  conflicts: string[];
  paymentMethodId: string | null; feePercent: string | null; notes: string;
};
type FormParts = { rows: LineRow[]; expenses: ExpenseRow[]; extras: ExtraRow[] };
/**
 * The keys of the lines that came from the last draft; the others were typed by the person and stay. A typed line that
 * joined a quote's line is kept in `absorbed`, so it comes back as typed when that quote leaves.
 */
export type FromQuotes = { rows: number[]; expenses: number[]; extras: number[]; absorbed: { rows: LineRow[]; extras: ExtraRow[] } };
export const noQuotes: FromQuotes = { rows: [], expenses: [], extras: [], absorbed: { rows: [], extras: [] } };

const scale = 12;
const toUnits = (value: string) => {
  const [whole, fraction = ''] = value.trim().replace(',', '.').split('.');
  return BigInt(whole || '0') * 10n ** BigInt(scale) + BigInt((fraction + '0'.repeat(scale)).slice(0, scale));
};
/** Sum of two non-negative decimals typed in the form, without the rounding of floating point. */
export function addQuantities(a: string, b: string) {
  const units = (toUnits(a) + toUnits(b)).toString().padStart(scale + 1, '0');
  const fraction = units.slice(-scale).replace(/0+$/, '');
  return units.slice(0, -scale) + (fraction ? '.' + fraction : '');
}

/**
 * The form after choosing quotes: what came from the previous choice leaves, the new draft comes in, and what the
 * person typed stays. A typed product that is also in a quote joins its line, adding the quantity at the quote's price.
 * The plate groups are the quotes', since each quote planned its own; an empty choice gives one empty group.
 */
export function applyDraft(form: FormParts, from: FromQuotes, draft: QuoteDraft | null) {
  const manualRows = [...form.rows.filter(row => row.productId && !from.rows.includes(row.key)), ...from.absorbed.rows];
  const manualExpenses = form.expenses.filter(row => !from.expenses.includes(row.key));
  const manualExtras = [...form.extras.filter(row => !from.extras.includes(row.key)), ...from.absorbed.extras];
  let key = Math.max(-1, ...[...form.rows, ...form.expenses, ...form.extras, ...manualRows, ...manualExtras].map(row => row.key)) + 1;
  const items = draft?.items ?? [];
  const quoteRows: LineRow[] = items.map(item => {
    const typed = manualRows.filter(row => row.productId === item.productId);
    return {
      key: key++, productId: item.productId, quantity: typed.reduce((sum, row) => addQuantities(sum, row.quantity || '0'), item.quantity),
      salePrice: item.salePrice, marginPercent: item.marginPercent ?? '',
    };
  });
  const quoteExpenses = (draft?.expenses ?? []).map(row => ({ key: key++, ...row }));
  const quoteExtras: ExtraRow[] = (draft?.extraInputs ?? []).map(row => ({
    key: key++, inputId: row.inputId, allocation: row.allocation,
    quantity: manualExtras.filter(extra => extra.inputId === row.inputId).reduce((sum, extra) => addQuantities(sum, extra.quantity || '0'), row.quantity),
  }));
  const rows = [...quoteRows, ...manualRows.filter(row => !items.some(item => item.productId === row.productId))];
  const groups: PrintGroup[] = draft?.slots.length ? draft.slots.map((slot, index) => ({
    key: index, plates: slot.plates?.toString() ?? '', printerId: slot.printerId,
    hours: slot.minutes >= 60 ? String(Math.floor(slot.minutes / 60)) : '', minutes: slot.minutes % 60 ? String(slot.minutes % 60) : '',
    // A forecast start is only a suggestion: the new order checks it against the agenda like any start.
    start: slot.plannedStart ? localValue(new Date(slot.plannedStart)) : '',
  })) : [blankGroup(0)];
  return {
    rows: rows.length ? rows : [{ key: key++, productId: '', quantity: '', salePrice: '', marginPercent: '' }],
    groups,
    expenses: [...quoteExpenses, ...manualExpenses],
    extras: [...quoteExtras, ...manualExtras.filter(row => !quoteExtras.some(extra => extra.inputId === row.inputId))],
    from: {
      rows: quoteRows.map(row => row.key), expenses: quoteExpenses.map(row => row.key), extras: quoteExtras.map(row => row.key),
      absorbed: {
        rows: manualRows.filter(row => items.some(item => item.productId === row.productId)),
        extras: manualExtras.filter(row => quoteExtras.some(extra => extra.inputId === row.inputId)),
      },
    },
    brands: Object.fromEntries((draft?.colorBrands ?? []).map(row => [row.colorInputId, row.inputId])),
  };
}
