/* Pure functions shared by the screens: no React and no browser APIs, so they run in the tests. */

/** Formats an exact decimal string in pt-BR without losing digits: thousands with dots, trimmed fraction. */
export function decimal(value: string | null | undefined) {
  if (value == null || value === '') return '—';
  const [sign, digits] = value.startsWith('-') ? ['−', value.slice(1)] : ['', value];
  const [integer, fraction = ''] = digits.split('.');
  const grouped = integer.replace(/\B(?=(\d{3})+(?!\d))/g, '.');
  const trimmed = fraction.replace(/0+$/, '');
  return sign + grouped + (trimmed ? ',' + trimmed : '');
}
export const quantity = decimal;

const scale = 12;
/** A non-negative decimal typed in the form, with a comma or a dot. */
export const isQuantity = (value: string) => /^\d+([.,]\d{1,12})?$/.test(value.trim());
const toUnits = (value: string) => {
  const [whole, fraction = ''] = value.trim().replace(',', '.').split('.');
  return BigInt(whole || '0') * 10n ** BigInt(scale) + BigInt((fraction + '0'.repeat(scale)).slice(0, scale));
};
const fromUnits = (units: bigint) => {
  const digits = units.toString().padStart(scale + 1, '0');
  const fraction = digits.slice(-scale).replace(/0+$/, '');
  return digits.slice(0, -scale) + (fraction ? '.' + fraction : '');
};
/** Sum of two non-negative decimals typed in the form, without the rounding of floating point. */
export const addQuantities = (a: string, b: string) => fromUnits(toUnits(a) + toUnits(b));
/** What is left of `a` after `b`, exactly. Null when `b` is larger or either is not a quantity. */
export const subtractQuantities = (a: string, b: string) => {
  if (!isQuantity(a) || !isQuantity(b)) return null;
  const units = toUnits(a) - toUnits(b);
  return units < 0n ? null : fromUnits(units);
};
/** Product of two non-negative decimals typed in the form, kept to the 12 places the database stores (rounded half up). */
export const multiplyQuantities = (a: string, b: string) => {
  if (!isQuantity(a) || !isQuantity(b)) return null;
  const product = toUnits(a) * toUnits(b);
  const unit = 10n ** BigInt(scale);
  return fromUnits((product + unit / 2n) / unit);
};
/** Whether two typed decimals hold the same value, such as 1,50 and 1.5. */
export const sameQuantity = (a: string, b: string) => toUnits(a) === toUnits(b);
/** Adds decimal strings with BigInt on the 12 places the database keeps, so a total never picks up a floating-point residue. */
function exactSum(values: string[]) {
  const total = values.reduce((sum, value) => {
    const [integer, fraction = ''] = value.split('.');
    return sum + BigInt(integer + fraction.padEnd(12, '0').slice(0, 12));
  }, 0n).toString().padStart(13, '0');
  return total.slice(0, -12) + '.' + total.slice(-12);
}
/** One line for the products of an order. Units are only added when they are all the same. */
export function productsSummary(items: { sku: string; symbol: string; planned: string }[]) {
  if (items.length === 1) return decimal(items[0].planned) + ' ' + items[0].symbol + ' ' + items[0].sku;
  const sameUnit = items.every(item => item.symbol === items[0].symbol);
  return items.length + ' produtos' + (sameUnit ? ' · ' + decimal(exactSum(items.map(item => item.planned))) + ' ' + items[0].symbol : '');
}
export const duration = (minutes: number) => (minutes >= 60 ? Math.floor(minutes / 60) + ' h ' : '') + (minutes % 60 ? (minutes % 60) + ' min' : minutes >= 60 ? '' : '0 min');

/** Costs keep 12 places in the database. Reading them needs far fewer, so a residue of the division never looks like a change. */
const readable = (text: string) => text.replace(/\d+\.\d{7,}/g, number => String(Number(Number(number).toFixed(6))));
const shownValue = (value: unknown) => value === null || value === undefined || value === '' ? '—' : readable(Array.isArray(value) ? value.join(' · ') || '—' : String(value));
/** Field, before and after for what a technical correction changed. */
export function revisionChanges(before: Record<string, unknown>, after: Record<string, unknown>) {
  return [...new Set([...Object.keys(before), ...Object.keys(after)])].filter(key => JSON.stringify(before[key]) !== JSON.stringify(after[key]))
    .map(key => [key, shownValue(before[key]), shownValue(after[key])] as [string, string, string]);
}

const currency = (digits: number) => new Intl.NumberFormat('pt-BR', { style: 'currency', currency: 'BRL', minimumFractionDigits: 2, maximumFractionDigits: digits });
/** Money in reais. Small unit costs keep up to four decimals so per-gram costs stay readable. */
export function brl(value: string | number | null | undefined) {
  if (value == null || value === '') return '—';
  const number = Number(value);
  if (!Number.isFinite(number)) return '—';
  return currency(Math.abs(number) > 0 && Math.abs(number) < 1 ? 4 : 2).format(number);
}

/** Turns an ISO date (2026-01-31) into the Brazilian order (31/01/2026). */
export const displayDate = (value: string) => value.split('-').reverse().join('/');
export function fileSize(bytes: number) {
  if (bytes < 1024) return bytes + ' B';
  const [value, unit] = bytes < 1024 * 1024 ? [bytes / 1024, 'KB'] : [bytes / (1024 * 1024), 'MB'];
  return value.toLocaleString('pt-BR', { maximumFractionDigits: 1 }) + ' ' + unit;
}

/** Mirrors the backend rule: admin sees everything, and whoever operates a module can also view it. */
export const accessible = (permissions: string[], permission: string) => permissions.includes('admin') || permissions.includes(permission) ||
  (permission.endsWith(':view') && permissions.includes(permission.replace(':view', ':operate')));

/**
 * Suggests the real consumption of an input from the lost pieces and how much of them was printed.
 * Only a starting value for an editable field: the API stores what the person confirms.
 */
export function suggestedConsumption(
  planned: string, parts: { productId: string; planned: string }[],
  items: { productId: string; planned: string; lost: string; printedPercent: string }[],
) {
  const number = (value: string) => Number(value.trim().replace(',', '.'));
  const saved = parts.reduce((total, part) => {
    const item = items.find(row => row.productId === part.productId);
    if (!item) return total;
    const lost = number(item.lost);
    const printed = item.printedPercent.trim() ? number(item.printedPercent) : 100;
    if (!(lost > 0) || !(lost <= number(item.planned)) || !(printed >= 0 && printed <= 100)) return total;
    return total + number(part.planned) * (lost / number(item.planned)) * (1 - printed / 100);
  }, 0);
  if (saved <= 0) return planned;
  return String(Math.round(Math.max(0, number(planned) - saved) * 1000) / 1000);
}

const priceScale = 10n ** 12n;
/** Reads a typed decimal as an integer of 12 places, so the price preview never goes through a float. */
function scaled(text: string | null | undefined) {
  const match = /^(\d{1,18})(?:[.,](\d{1,12}))?$/.exec(text?.trim() ?? '');
  return match ? BigInt(match[1]) * priceScale + BigInt((match[2] ?? '').padEnd(12, '0')) : null;
}
const validMargin = (margin: bigint | null): margin is bigint => margin !== null && margin < 100n * priceScale && margin % (priceScale / 100n) === 0n;

/**
 * Print time suggested by the recipes: minutes per piece times the quantity, rounded up to whole minutes.
 * Only when every chosen product has its time, since a partial sum would look complete.
 */
export function suggestedMinutes(rows: { quantity: string; printMinutes?: string | null }[]) {
  if (!rows.length) return null;
  let total = 0;
  for (const row of rows) {
    const [amount, minutes] = [Number(row.quantity.trim().replace(',', '.')), Number(row.printMinutes ?? NaN)];
    if (!(amount > 0) || !(minutes > 0)) return null;
    total += amount * minutes;
  }
  // Float residue such as 90.00000000001 must not add a whole minute.
  return Math.ceil(Math.round(total * 1000) / 1000);
}

export type PricingCost = { mode: 'VALUE' | 'PERCENT'; base: 'COST' | 'SALE'; value: string };
/**
 * The cost before the sale percentages, scaled by 100 × 10^24, and the share of the price left after margin and sale
 * percentages, scaled by 10^12. Null when a value cannot be read or no price can cover the margin.
 */
function pricingTerms(cost: string | null, marginPercent: string, costs: PricingCost[]) {
  const [unit, margin] = [scaled(cost), scaled(marginPercent)];
  const values = costs.map(row => ({ ...row, scaled: scaled(row.value) }));
  if (unit === null || unit <= 0n || !validMargin(margin) || values.some(row => row.scaled === null)) return null;
  const sum = (match: (row: PricingCost) => boolean) => values.filter(match).reduce((total, row) => total + row.scaled!, 0n);
  const fixed = sum(row => row.mode === 'VALUE');
  const costShare = sum(row => row.mode === 'PERCENT' && row.base === 'COST');
  const saleShare = sum(row => row.mode === 'PERCENT' && row.base === 'SALE');
  const total = (unit + fixed) * 100n * priceScale + unit * costShare;
  const divisor = 100n * priceScale - margin - saleShare;
  return divisor > 0n ? { total, divisor, margin, saleShare } : null;
}

/** Same rule as pricingBreakdown in the API: (cost + fixed + %cost) ÷ (1 − margin − Σ%sale), rounded up, with 4 places under R$ 1. */
export function suggestedPrice(cost: string | null, marginPercent: string, costs: PricingCost[] = []) {
  const terms = pricingTerms(cost, marginPercent, costs);
  if (!terms) return null;
  const bottom = terms.divisor * priceScale;
  const places = terms.total >= bottom ? 2 : 4;
  const power = 10n ** BigInt(places);
  const price = (terms.total * power + bottom - 1n) / bottom;
  const fraction = (price % power).toString().padStart(places, '0').replace(/0+$/, '');
  return (price / power).toString() + (fraction ? '.' + fraction : '');
}

/** Real margin when it falls short of the desired one, cut to 2 places so it never looks better than it is. */
export function marginShortfall(salePrice: string, cost: string | null, marginPercent: string, costs: PricingCost[] = []) {
  const price = scaled(salePrice);
  const terms = pricingTerms(cost, marginPercent, costs);
  if (price === null || price <= 0n || !terms) return null;
  // What is left of the price after every cost, as 100 × price × 10^24, so it compares with the margin without rounding.
  const left = 100n * price * priceScale - terms.total - price * terms.saleShare;
  if (left >= terms.margin * price) return null;
  const hundredths = left * 100n / (price * priceScale);
  const sign = hundredths < 0n ? '-' : '';
  const size = hundredths < 0n ? -hundredths : hundredths;
  return sign + (size / 100n) + '.' + (size % 100n).toString().padStart(2, '0');
}

export type TableFilter<T> = {
  id: string; label: string; options: { id: string; name: string }[];
  /** The row's value for this filter. A list matches when any of its values was selected. */
  value: (row: T) => string | string[] | null | undefined;
};
export const yesNoOptions = [{ id: 'yes', name: 'Sim' }, { id: 'no', name: 'Não' }];
export const yesNo = (value: boolean) => value ? 'yes' : 'no';

/** Keeps the rows that match every selected filter. An empty selection does not filter. */
export function applyFilters<T>(rows: T[], filters: TableFilter<T>[], selected: Record<string, string>) {
  // A filter may hold several values, as "a,b": the row passes when it matches any of them.
  const active = filters.flatMap(filter => selected[filter.id] ? [{ filter, wanted: selected[filter.id].split(',') }] : []);
  return rows.filter(row => active.every(({ filter, wanted }) => {
    const value = filter.value(row);
    return Array.isArray(value) ? value.some(item => wanted.includes(item)) : value != null && wanted.includes(value);
  }));
}

export type SortValue = string | number | null | undefined;
export type SortDirection = 'asc' | 'desc';
export type SortState = { key: string; direction: SortDirection } | null;

// Ignores case and accents, and reads digits as numbers: "SKU-9" comes before "SKU-10".
const collator = new Intl.Collator('pt-BR', { sensitivity: 'base', numeric: true });

function decimalParts(value: string) {
  const match = /^([+-]?)(\d*)\.?(\d*)(?:e([+-]?\d+))?$/i.exec(value.trim());
  if (!match || !(match[2] || match[3])) return null;
  const digits = match[2] + match[3];
  const significant = digits.replace(/^0+/, '');
  if (!significant) return { sign: 0, magnitude: 0, digits: '' };
  const magnitude = match[2].length + Number(match[4] ?? 0) - (digits.length - significant.length);
  return { sign: match[1] === '-' ? -1 : 1, magnitude, digits: significant.replace(/0+$/, '') };
}

/** Compares decimal strings exactly, without passing through a float. */
export function compareDecimal(a: string, b: string) {
  const x = decimalParts(a);
  const y = decimalParts(b);
  if (!x || !y) return collator.compare(a, b);
  if (x.sign !== y.sign) return x.sign < y.sign ? -1 : 1;
  const order = x.magnitude !== y.magnitude ? (x.magnitude < y.magnitude ? -1 : 1) : x.digits < y.digits ? -1 : x.digits > y.digits ? 1 : 0;
  return order * x.sign || 0;
}

const isEmpty = (value: SortValue) => value === null || value === undefined || value === '';

/** Sorts a copy of the rows. Ties keep their order, and empty values stay last in both directions. */
export function sortRows<T>(rows: T[], value: (row: T) => SortValue, direction: SortDirection, numeric = false) {
  const factor = direction === 'asc' ? 1 : -1;
  return [...rows].sort((left, right) => {
    const a = value(left);
    const b = value(right);
    if (isEmpty(a) || isEmpty(b)) return Number(isEmpty(a)) - Number(isEmpty(b));
    const exact = numeric || (typeof a === 'number' && typeof b === 'number');
    return factor * (exact ? compareDecimal(String(a), String(b)) : collator.compare(String(a), String(b)));
  });
}

/** Header click cycle: ascending, descending, then back to the default order. */
export function nextSort(current: SortState, key: string): SortState {
  if (current?.key !== key) return { key, direction: 'asc' };
  return current.direction === 'asc' ? { key, direction: 'desc' } : null;
}
export const sortParam = (sort: SortState) => sort ? sort.key + ':' + sort.direction : undefined;

/** Finds the screen whose path matches the address hash, ignoring case, slashes at the ends, URL encoding and the screen's filters after "?". */
export function pageFromHash<P extends string>(hash: string, paths: Record<P, string>): P | undefined {
  let path = hash.replace(/\?.*$/s, '').replace(/^#\/?/, '').replace(/\/+$/, '');
  try { path = decodeURIComponent(path).toLowerCase(); } catch { return undefined; }
  return (Object.keys(paths) as P[]).find(page => paths[page] === path);
}

/** Estimate shown while typing. The API recalculates it in exact decimals when saving. */
/** What a folded expenses block holds. A value still being typed counts as zero. */
export function expensesSummary(values: string[]) {
  if (!values.length) return 'Nenhuma despesa';
  const total = values.reduce((sum, value) => sum + (Number(value.trim().replace(',', '.')) || 0), 0);
  return (values.length === 1 ? '1 despesa' : values.length + ' despesas') + ' · ' + brl(total);
}

/** What a folded sale block holds, the total first. */
export function saleSummary({ total, payment, discount, notes }: { total?: number; payment?: string; discount: string; notes: string }) {
  return [
    total !== undefined && 'Total ' + brl(total), payment, Number(discount.trim().replace(',', '.')) > 0 && discount.trim().replace('.', ',') + '% de desconto',
    notes.trim() && 'com observação',
  ].filter(Boolean).join(' · ') || 'Nada informado';
}

/** `charges` are expenses billed to the customer apart, added after the discount and before the fee. */
export function saleEstimate(rows: { quantity: string; salePrice: string }[], discountPercent: string, feePercent: string, charges = 0) {
  const number = (value: string) => {
    const parsed = Number(value.trim().replace(',', '.'));
    return Number.isFinite(parsed) ? parsed : 0;
  };
  const priced = rows.filter(row => row.salePrice.trim() && row.quantity.trim());
  if (!priced.length) return null;
  const gross = priced.reduce((total, row) => total + number(row.quantity) * number(row.salePrice), 0);
  const discount = gross * number(discountPercent) / 100;
  const total = gross - discount + charges;
  const fee = total * number(feePercent) / 100;
  return { gross, discount, charges, total, fee, net: total - fee };
}

/** A period of whole days, as "YYYY-MM-DD". Either end may be empty in a filter. */
export type DayRange = { from: string; to: string };
const shiftDay = (day: string, days: number) => new Date(Date.parse(day) + days * 86400000).toISOString().slice(0, 10);
/** Quick choices for a period ending today, given as "YYYY-MM-DD". */
export const rangePresets = (now: string) => [
  { id: 'month', name: 'Este mês', range: { from: now.slice(0, 8) + '01', to: now } },
  { id: '7', name: 'Últimos 7 dias', range: { from: shiftDay(now, -6), to: now } },
  { id: '30', name: 'Últimos 30 dias', range: { from: shiftDay(now, -29), to: now } },
];
/** The text of the button that opens the period calendars. */
export function rangeSummary({ from, to }: DayRange) {
  if (from && to) return from === to ? displayDate(from) : displayDate(from) + ' – ' + displayDate(to);
  if (from) return 'A partir de ' + displayDate(from);
  return to ? 'Até ' + displayDate(to) : 'Qualquer data';
}

/** A percentage for reading, with up to 2 decimals: 47.368 becomes "47,37%". */
export const percent = (value: number) => value.toLocaleString('pt-BR', { maximumFractionDigits: 2 }) + '%';

/**
 * The numbers behind the margin help, for reading only: the API keeps the exact price.
 * The margin is the share of the sale price left as profit, so price = cost ÷ (1 − margin − Σ% on the sale).
 * The suggested price, when known, replaces the computed one so both screens show the same value.
 */
export function marginExample(cost: number, marginPercent: number, salePercent = 0, suggested?: number | null) {
  const divisor = 1 - (marginPercent + salePercent) / 100;
  if (!(cost > 0) || !(marginPercent >= 0) || !(divisor > 0)) return null;
  const price = suggested && suggested > 0 ? suggested : cost / divisor;
  return {
    price, profit: price * marginPercent / 100,
    /** The markup over cost that reaches this same price. */
    markup: (price / cost - 1) * 100,
    /** The margin to type for a markup of the typed number over cost: 90% over cost is a 47,37% margin, less what the sale costs. */
    marginForMarkup: marginPercent / (100 + marginPercent) * 100 - salePercent,
  };
}

const centUnits = 10n ** BigInt(scale - 2);
const roundDiv = (value: bigint, by: bigint) => (value + by / 2n) / by;
/** What the customer pays, in whole cents, rounded as the API does so the installments can match it. */
export function totalCents(rows: { quantity: string; salePrice: string }[], discountPercent: string) {
  const one = 10n ** BigInt(scale);
  const gross = roundDiv(rows.filter(row => isQuantity(row.quantity) && isQuantity(row.salePrice))
    .reduce((sum, row) => sum + toUnits(row.quantity) * toUnits(row.salePrice), 0n), one);
  const discount = isQuantity(discountPercent) ? roundDiv(gross * toUnits(discountPercent), one * 100n) : 0n;
  return Number(roundDiv(gross - discount, centUnits));
}
/** A typed amount in cents, or null when it is not money. */
export const toCents = (value: string) => /^\d+([.,]\d{1,2})?$/.test(value.trim()) ? Number(toUnits(value) / centUnits) : null;
export const fromCents = (value: number) => (value / 100).toFixed(2);

/** The same day some months later, or the last day of a shorter month. */
export function monthsLater(day: string, months: number) {
  const [year, month, date] = day.split('-').map(Number);
  const last = new Date(Date.UTC(year, month + months, 0)).getUTCDate();
  return new Date(Date.UTC(year, month - 1 + months, Math.min(date, last))).toISOString().slice(0, 10);
}
/** Equal monthly installments. The first ones take the cents that do not divide evenly. */
export const splitInstallments = (total: number, count: number, firstDay: string) => Array.from({ length: count }, (_, index) => ({
  dueDate: monthsLater(firstDay, index), amount: fromCents(Math.floor(total / count) + (index < total % count ? 1 : 0)),
}));

/**
 * What the customer pays for a sale with charges, in whole cents: the discount falls only on the items, and the charges,
 * such as freight, are added after it. Rounded once at the end, as the API does, so the installments can match it.
 */
export function chargedTotalCents(rows: { quantity: string; salePrice: string }[], discountPercent: string, charges: { value: string }[]) {
  const one = 10n ** BigInt(scale);
  const gross = roundDiv(rows.filter(row => isQuantity(row.quantity) && isQuantity(row.salePrice))
    .reduce((sum, row) => sum + toUnits(row.quantity) * toUnits(row.salePrice), 0n), one);
  const discount = isQuantity(discountPercent) ? roundDiv(gross * toUnits(discountPercent), one * 100n) : 0n;
  const charged = charges.filter(row => isQuantity(row.value)).reduce((sum, row) => sum + toUnits(row.value), 0n);
  return Number(roundDiv(gross - discount + charged, centUnits));
}

/** A CPF as "123.456.789-09" and a CNPJ as "12.345.678/0001-95". Anything else is shown as it was stored. */
export function formatDocument(value: string | null | undefined) {
  if (!value) return '';
  if (/^\d{11}$/.test(value)) return value.replace(/^(\d{3})(\d{3})(\d{3})(\d{2})$/, '$1.$2.$3-$4');
  if (/^[0-9A-Z]{14}$/.test(value)) return value.replace(/^(.{2})(.{3})(.{3})(.{4})(.{2})$/, '$1.$2.$3/$4-$5');
  return value;
}

/** What a line adds before the discount: the exact total the API sends, or quantity times price in whole cents, never in floating point. */
export const lineTotal = (line: { quantity: string; salePrice: string; total?: string }) => line.total ?? fromCents(totalCents([line], ''));
