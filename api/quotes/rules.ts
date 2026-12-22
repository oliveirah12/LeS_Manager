import { Prisma } from '@prisma/client';

export type QuoteStatus = 'DRAFT' | 'SENT' | 'APPROVED' | 'REJECTED' | 'CANCELED';
export const quoteStatusNames: Record<QuoteStatus, string> = {
  DRAFT: 'Em elaboração', SENT: 'Enviado', APPROVED: 'Aprovado', REJECTED: 'Recusado', CANCELED: 'Cancelado',
};

/**
 * Where each action is allowed. An approved quote is locked: its order or sale is what gets canceled. Only a rejected or
 * canceled quote may be deleted.
 */
const allowed = {
  edit: ['DRAFT', 'SENT'], send: ['DRAFT'], approve: ['DRAFT', 'SENT'], reject: ['DRAFT', 'SENT'], cancel: ['DRAFT', 'SENT'], delete: ['REJECTED', 'CANCELED'],
} as const satisfies Record<string, readonly QuoteStatus[]>;
export type QuoteAction = keyof typeof allowed;

const refusals: Record<QuoteAction, string> = {
  edit: 'Só um orçamento em elaboração ou enviado pode ser editado.',
  send: 'Só um orçamento em elaboração pode ser enviado.',
  approve: 'Só um orçamento em elaboração ou enviado pode ser aprovado.',
  reject: 'Só um orçamento em elaboração ou enviado pode ser recusado.',
  cancel: 'Só um orçamento em elaboração ou enviado pode ser cancelado. Um aprovado se cancela pela ordem ou pela venda.',
  delete: 'Só um orçamento recusado ou cancelado pode ser excluído.',
};

/** Why the action is refused in this situation, or null when it is allowed. */
export function quoteBlock(status: QuoteStatus, action: QuoteAction) {
  return (allowed[action] as readonly QuoteStatus[]).includes(status) ? null : refusals[action];
}

/** The actions the panel may offer, so the buttons follow the same rule as the API. */
export const quoteActions = (status: QuoteStatus) => (Object.keys(allowed) as QuoteAction[]).filter(action => !quoteBlock(status, action));

/** Calendar day `days` after `day`, both as YYYY-MM-DD, without time zones moving the date. */
export function addDays(day: string, days: number) {
  const date = new Date(day + 'T12:00:00Z');
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
}

type PricedLine = { quantity: Prisma.Decimal; fromStock: Prisma.Decimal; salePrice: Prisma.Decimal; stockPrice: Prisma.Decimal | null };

/** What the customer pays for a line: the pieces from stock at their own price, empty following the price of the produced ones. */
export const lineTotal = (item: PricedLine) =>
  item.fromStock.times(item.stockPrice ?? item.salePrice).plus(item.quantity.minus(item.fromStock).times(item.salePrice)).toDecimalPlaces(12);

/** The only price the customer sees: the line's total over its quantity. */
export const consolidatedPrice = (item: PricedLine) => item.quantity.gt(0) ? lineTotal(item).div(item.quantity).toDecimalPlaces(12) : item.salePrice;
