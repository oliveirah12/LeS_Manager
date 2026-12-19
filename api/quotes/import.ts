import { ConflictException } from '@nestjs/common';
import { ExtraAllocation, Prisma } from '@prisma/client';

/** What the merge reads of each quote: the lines that become the order, as the approval copies them. */
export type ImportedQuote = {
  id: string; number: number; customerName: string;
  discountPercent: Prisma.Decimal; paymentMethodId: string | null; feePercent: Prisma.Decimal | null;
  items: { productId: string; quantity: Prisma.Decimal; salePrice: Prisma.Decimal; marginPercent: Prisma.Decimal | null }[];
  slots: { printerId: string; minutes: number; plannedStart: Date | null; items: { productId: string; quantity: Prisma.Decimal }[] }[];
  expenses: { title: string; value: Prisma.Decimal }[];
  inputs: { inputId: string; quantity: Prisma.Decimal; allocation: ExtraAllocation }[];
  colorBrands: { colorInputId: string; inputId: string; sku: string; color: string }[];
};

const same = <T>(values: T[]) => values.every(value => String(value) === String(values[0])) ? values[0] : null;
const expenseTitleLimit = 120;

/**
 * A draft order from several quotes. Each quote's discount goes into the price of its own items, so the order starts
 * without a discount. A product in more than one quote becomes one line at the average price, which keeps the total.
 * The first quote decides the margin of a shared product, the allocation of a shared extra and the brand of a shared
 * color; a brand that differs is reported, so the person can see it before creating the order.
 */
export function mergeQuotes(quotes: ImportedQuote[]) {
  const items = new Map<string, { productId: string; quantity: Prisma.Decimal; total: Prisma.Decimal; marginPercent: Prisma.Decimal | null }>();
  const extras = new Map<string, { inputId: string; quantity: Prisma.Decimal; allocation: ExtraAllocation }>();
  const brands = new Map<string, { colorInputId: string; inputId: string; sku: string; color: string; number: number }>();
  const conflicts: string[] = [];
  for (const quote of quotes) {
    const kept = new Prisma.Decimal(1).minus(quote.discountPercent.div(100));
    for (const item of quote.items) {
      const value = item.salePrice.times(kept).times(item.quantity);
      const line = items.get(item.productId);
      if (line) items.set(item.productId, { ...line, quantity: line.quantity.plus(item.quantity), total: line.total.plus(value) });
      else items.set(item.productId, { productId: item.productId, quantity: item.quantity, total: value, marginPercent: item.marginPercent });
    }
    for (const input of quote.inputs) {
      const line = extras.get(input.inputId);
      extras.set(input.inputId, line ? { ...line, quantity: line.quantity.plus(input.quantity) } : { ...input });
    }
    for (const brand of quote.colorBrands) {
      const chosen = brands.get(brand.colorInputId);
      if (!chosen) brands.set(brand.colorInputId, { ...brand, number: quote.number });
      else if (chosen.inputId !== brand.inputId) {
        conflicts.push(brand.color + ': o orçamento #' + quote.number + ' usa ' + brand.sku + ', e ficou ' + chosen.sku + ', do orçamento #' + chosen.number + '.');
      }
    }
  }
  return {
    quotes: quotes.map(quote => ({ id: quote.id, number: quote.number, customerName: quote.customerName })),
    items: [...items.values()].map(line => ({
      productId: line.productId, quantity: line.quantity,
      salePrice: line.total.div(line.quantity).toDecimalPlaces(12), marginPercent: line.marginPercent,
    })),
    slots: quotes.flatMap(quote => quote.slots.map(({ printerId, minutes, plannedStart, items }) => ({
      printerId, minutes, plannedStart, items: items.map(({ productId, quantity }) => ({ productId, quantity })),
    }))),
    expenses: quotes.flatMap(quote => quote.expenses.map(row => ({
      title: (quotes.length > 1 ? '#' + quote.number + ' · ' + row.title : row.title).slice(0, expenseTitleLimit), value: row.value,
    }))),
    extraInputs: [...extras.values()],
    colorBrands: [...brands.values()].map(({ colorInputId, inputId }) => ({ colorInputId, inputId })),
    conflicts,
    paymentMethodId: same(quotes.map(quote => quote.paymentMethodId)),
    feePercent: same(quotes.map(quote => quote.feePercent)),
    notes: ((quotes.length > 1 ? 'Orçamentos ' : 'Orçamento ') + quotes.map(quote => '#' + quote.number + ' · ' + quote.customerName).join('; ')).slice(0, 500),
  };
}

/**
 * Approves the quotes that went into a new order, in the caller's transaction. Only a draft or sent quote enters,
 * so two people importing the same quote cannot both win: the second update finds it approved and the order rolls back.
 */
export async function approveIntoOrder(tx: Prisma.TransactionClient, quoteIds: string[], orderId: string) {
  if (!quoteIds.length) return [];
  const { count } = await tx.quote.updateMany({
    where: { id: { in: quoteIds }, status: { in: ['DRAFT', 'SENT'] }, productionOrderId: null },
    data: { status: 'APPROVED', decidedAt: new Date(), productionOrderId: orderId },
  });
  if (count !== quoteIds.length) throw new ConflictException('Um dos orçamentos já foi aprovado, recusado ou excluído. Escolha os orçamentos de novo.');
  const quotes = await tx.quote.findMany({ where: { id: { in: quoteIds } }, select: { number: true }, orderBy: { number: 'asc' } });
  return quotes.map(quote => quote.number);
}
