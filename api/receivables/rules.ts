import { Prisma } from '@prisma/client';
import { z } from 'zod';
import { decimalField } from '../shared';

/** Money the customer pays, in reais and cents. */
export const centsField = decimalField.refine(value => value.gt(0) && value.decimalPlaces() <= 2, 'Informe um valor maior que zero, com até 2 casas');
export const dayField = z.iso.date('Informe a data como aaaa-mm-dd');
export const brazilToday = () => new Intl.DateTimeFormat('sv-SE', { timeZone: 'America/Sao_Paulo' }).format(new Date());
export const storedDay = (day: string) => new Date(day + 'T00:00:00.000Z');
export const dayOf = (date: Date) => date.toISOString().slice(0, 10);

/** What the customer owes for a sale, in cents. The installments add up to it exactly. */
export const owed = (total: Prisma.Decimal) => total.toDecimalPlaces(2);

/** "2" for an installment and "2.1" for the first part left open after a partial receipt. */
export const installmentLabel = (row: { number: number; sub: number }) => row.sub ? row.number + '.' + row.sub : String(row.number);

/** Why a plan does not fit the sale, or null. Without a plan the sale is received at once, in a single installment. */
export function planBlock(total: Prisma.Decimal, plan: { amount: Prisma.Decimal }[]) {
  if (!plan.length) return null;
  const sum = plan.reduce((value, row) => value.plus(row.amount), new Prisma.Decimal(0));
  if (!sum.eq(owed(total))) return 'As parcelas somam ' + sum.toFixed(2) + ', mas o total da venda é ' + owed(total).toFixed(2) + '.';
  return null;
}

/**
 * A receipt closes the title with what came in. Less than the title leaves the rest open as the next sub-installment;
 * more than it is refused, since a title is never received twice.
 */
export function receiptSplit(amount: Prisma.Decimal, received: Prisma.Decimal) {
  if (received.lte(0)) return { block: 'Informe um valor recebido maior que zero.', rest: null };
  if (received.gt(amount)) return { block: 'O valor recebido passa do valor da parcela, ' + amount.toFixed(2) + '.', rest: null };
  const rest = amount.minus(received);
  return { block: null, rest: rest.gt(0) ? rest : null };
}

type MatchRow = { id: string; name: string; amount: Prisma.Decimal; received: boolean };
/**
 * How an entry of the statement pays the chosen installments. It may pay several, and never less than nothing of each:
 * the missing part is either the fee the payment method kept, with every installment paid in full, or a balance left
 * open in the last one. An entry larger than the installments is refused, since the rest would belong to nobody.
 */
export function matchPlan(entry: Prisma.Decimal, rows: MatchRow[], difference?: 'FEE' | 'OPEN') {
  const sum = rows.reduce((total, row) => total.plus(row.amount), new Prisma.Decimal(0));
  const missing = sum.minus(entry);
  const open = rows.filter(row => !row.received);
  const receipts = new Map(open.map(row => [row.id, row.amount]));
  const refuse = (block: string) => ({ block, difference: missing, receipts: new Map<string, Prisma.Decimal>() });
  if (missing.lt(0)) return refuse('O lançamento tem ' + missing.abs().toFixed(2) + ' a mais que as parcelas escolhidas. Escolha outras parcelas ou concilie só com uma referência.');
  if (missing.gt(0) && !difference) return refuse('O lançamento tem ' + missing.toFixed(2) + ' a menos que as parcelas. Diga se a diferença é taxa ou saldo em aberto.');
  if (missing.gt(0) && difference === 'OPEN') {
    const last = open.at(-1);
    if (!last) return refuse('As parcelas escolhidas já foram recebidas, então a diferença só pode ser taxa.');
    if (last.amount.lte(missing)) return refuse('O lançamento não chega a pagar ' + last.name + '. Tire-a da escolha.');
    receipts.set(last.id, last.amount.minus(missing));
  }
  return { block: null, difference: missing, receipts };
}

const words = (text: string) => text.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().split(/[^a-z0-9]+/).filter(word => word.length > 3);
/** The likeliest installments first: the same value, then the customer's name in the entry, then the closest day. */
export function rankTitles<T extends { amount: Prisma.Decimal; customerName: string; day: string }>(rows: T[], entry: { amount: Prisma.Decimal; date: string; text: string }) {
  const said = new Set(words(entry.text));
  const days = (day: string) => Math.abs(Date.parse(day) - Date.parse(entry.date));
  return rows.map(row => ({ ...row, exact: row.amount.eq(entry.amount), named: words(row.customerName).filter(word => said.has(word)).length }))
    .sort((a, b) => Number(b.exact) - Number(a.exact) || b.named - a.named || days(a.day) - days(b.day));
}

export type TitleState = 'OPEN' | 'OVERDUE' | 'RECEIVED';
export const titleStateNames: Record<TitleState, string> = { OPEN: 'Em aberto', OVERDUE: 'Vencida', RECEIVED: 'Recebida' };

export function titleState(row: { dueDate: Date; receivedAt: Date | null }, today: string): TitleState {
  if (row.receivedAt) return 'RECEIVED';
  return dayOf(row.dueDate) < today ? 'OVERDUE' : 'OPEN';
}
