import { ConflictException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { lineTotal } from './rules';

/** What the merge reads of each quote: the lines that become the order, as the approval copies them. */
export type ImportedQuote = {
  id: string; number: number; customerId: string | null; customerName: string; customerContact: string | null;
  discountPercent: Prisma.Decimal; paymentMethodId: string | null; feePercent: Prisma.Decimal | null;
  items: {
    productId: string; sku: string; quantity: Prisma.Decimal; fromStock: Prisma.Decimal; salePrice: Prisma.Decimal; stockPrice: Prisma.Decimal | null;
    marginPercent: Prisma.Decimal | null; extras: { inputId: string; quantity: Prisma.Decimal }[]; expenses: { title: string; value: Prisma.Decimal }[];
  }[];
  slots: {
    printerId: string; minutes: number; lossPercent: Prisma.Decimal; items: { productId: string; quantity: Prisma.Decimal }[];
    inputs: { productId: string; inputId: string | null; colorInputId: string | null; quantity: Prisma.Decimal }[];
  }[];
  expenses: { title: string; value: Prisma.Decimal; charged: boolean }[];
  colorBrands: { colorInputId: string; inputId: string; sku: string; color: string }[];
};

const same = <T>(values: T[]) => values.every(value => String(value) === String(values[0])) ? values[0] : null;
const expenseTitleLimit = 120;

/**
 * A draft order from several quotes. Each quote's discount goes into the price of its own items, so the order starts
 * without a discount. A product in more than one quote becomes one line at the average price, which keeps the total.
 * The plates come as they are, pending. The first quote decides the margin of a shared product and the brand of a shared
 * color; a brand that differs is reported, so the person can see it before creating the order. The expenses of each
 * quote become expenses of the order, and a product's own ones stay tied to that product.
 */
export function mergeQuotes(quotes: ImportedQuote[]) {
  const items = new Map<string, {
    productId: string; quantity: Prisma.Decimal; fromStock: Prisma.Decimal; total: Prisma.Decimal; marginPercent: Prisma.Decimal | null;
    extras: { inputId: string; quantity: Prisma.Decimal }[];
  }>();
  const brands = new Map<string, { colorInputId: string; inputId: string; sku: string; color: string; number: number }>();
  const conflicts: string[] = [];
  const prefix = (number: number, title: string) => (quotes.length > 1 ? '#' + number + ' · ' + title : title).slice(0, expenseTitleLimit);
  for (const quote of quotes) {
    const kept = new Prisma.Decimal(1).minus(quote.discountPercent.div(100));
    for (const item of quote.items) {
      const value = lineTotal(item).times(kept);
      const line = items.get(item.productId) ?? { productId: item.productId, quantity: new Prisma.Decimal(0), fromStock: new Prisma.Decimal(0), total: new Prisma.Decimal(0), marginPercent: item.marginPercent, extras: [] };
      line.quantity = line.quantity.plus(item.quantity);
      line.fromStock = line.fromStock.plus(item.fromStock);
      line.total = line.total.plus(value);
      for (const extra of item.extras) {
        const seen = line.extras.find(row => row.inputId === extra.inputId);
        if (seen) seen.quantity = seen.quantity.plus(extra.quantity);
        else line.extras.push({ ...extra });
      }
      items.set(item.productId, line);
    }
    for (const brand of quote.colorBrands) {
      const chosen = brands.get(brand.colorInputId);
      if (!chosen) brands.set(brand.colorInputId, { ...brand, number: quote.number });
      else if (chosen.inputId !== brand.inputId) {
        conflicts.push(brand.color + ': o orçamento #' + quote.number + ' usa ' + brand.sku + ', e ficou ' + chosen.sku + ', do orçamento #' + chosen.number + '.');
      }
    }
  }
  const customerId = same(quotes.map(quote => quote.customerId));
  const customerName = same(quotes.map(quote => quote.customerName));
  return {
    quotes: quotes.map(quote => ({ id: quote.id, number: quote.number, customerName: quote.customerName })),
    customerId, customerName, customerContact: customerName ? same(quotes.map(quote => quote.customerContact)) : null,
    // The order's quantity is what it produces, and the pieces from stock come on top of it.
    items: [...items.values()].map(line => ({
      productId: line.productId, quantity: line.quantity.minus(line.fromStock), fromStock: line.fromStock,
      salePrice: line.total.div(line.quantity).toDecimalPlaces(12), marginPercent: line.marginPercent, extras: line.extras,
    })),
    slots: quotes.flatMap(quote => quote.slots.map(slot => ({
      printerId: slot.printerId, minutes: slot.minutes, lossPercent: slot.lossPercent, plannedStart: null,
      items: slot.items.map(({ productId, quantity }) => ({ productId, quantity })),
      inputs: slot.inputs.map(({ productId, inputId, colorInputId, quantity }) => ({ productId, inputId, colorInputId, quantity })),
    }))),
    expenses: quotes.flatMap(quote => [
      ...quote.expenses.map(row => ({ title: prefix(quote.number, row.title), value: row.value, charged: row.charged, productId: null as string | null })),
      ...quote.items.flatMap(item => item.expenses.map(row => ({ title: prefix(quote.number, row.title), value: row.value, charged: false, productId: item.productId as string | null }))),
    ]),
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
  if (count !== quoteIds.length) throw new ConflictException('Um dos orçamentos já foi aprovado, recusado, cancelado ou excluído. Escolha os orçamentos de novo.');
  const quotes = await tx.quote.findMany({ where: { id: { in: quoteIds } }, select: { number: true }, orderBy: { number: 'asc' } });
  return quotes.map(quote => quote.number);
}
