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

export type TitleState = 'OPEN' | 'OVERDUE' | 'RECEIVED';
export const titleStateNames: Record<TitleState, string> = { OPEN: 'Em aberto', OVERDUE: 'Vencida', RECEIVED: 'Recebida' };

export function titleState(row: { dueDate: Date; receivedAt: Date | null }, today: string): TitleState {
  if (row.receivedAt) return 'RECEIVED';
  return dayOf(row.dueDate) < today ? 'OVERDUE' : 'OPEN';
}
