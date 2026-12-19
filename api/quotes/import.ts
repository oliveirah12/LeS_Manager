import { ConflictException } from '@nestjs/common';
import { ExtraAllocation, Prisma } from '@prisma/client';
import { colorLabelSelect } from '../catalog/colors';

/** What the merge reads of each quote: the lines that become the order, as the approval copies them. */
export type ImportedQuote = {
  id: string; number: number; customerName: string;
  discountPercent: Prisma.Decimal; paymentMethodId: string | null; feePercent: Prisma.Decimal | null;
  items: { productId: string; quantity: Prisma.Decimal; fromStock: Prisma.Decimal; salePrice: Prisma.Decimal; marginPercent: Prisma.Decimal | null }[];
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
  const items = new Map<string, { productId: string; quantity: Prisma.Decimal; fromStock: Prisma.Decimal; total: Prisma.Decimal; marginPercent: Prisma.Decimal | null }>();
  const extras = new Map<string, { inputId: string; quantity: Prisma.Decimal; allocation: ExtraAllocation }>();
  const brands = new Map<string, { colorInputId: string; inputId: string; sku: string; color: string; number: number }>();
  const conflicts: string[] = [];
  for (const quote of quotes) {
    const kept = new Prisma.Decimal(1).minus(quote.discountPercent.div(100));
    for (const item of quote.items) {
      const value = item.salePrice.times(kept).times(item.quantity);
      const line = items.get(item.productId);
      if (line) items.set(item.productId, { ...line, quantity: line.quantity.plus(item.quantity), fromStock: line.fromStock.plus(item.fromStock), total: line.total.plus(value) });
      else items.set(item.productId, { productId: item.productId, quantity: item.quantity, fromStock: item.fromStock, total: value, marginPercent: item.marginPercent });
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
    // The order's quantity is what it produces, and the pieces from stock come on top of it.
    items: [...items.values()].map(line => ({
      productId: line.productId, quantity: line.quantity.minus(line.fromStock), fromStock: line.fromStock,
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

type RecipeItem<I, C> = {
  productId: string; product: { sku: string }; quote: { number: number };
  recipeInputs: (I & { inputId: string; quantity: Prisma.Decimal })[]; recipeColors: (C & { colorInputId: string; quantity: Prisma.Decimal })[];
};

/**
 * The recipe each product takes into the order. One order line has one recipe, so quotes that share a product must agree:
 * all with the registered recipe, or all with the same edited one. The edited ones come back as the order reads a recipe.
 */
export function sharedRecipes<I, C>(items: RecipeItem<I, C>[]) {
  const chosen = new Map<string, { item: RecipeItem<I, C>; key: string }>();
  for (const item of items) {
    const key = [
      ...item.recipeInputs.map(row => 'i:' + row.inputId + '=' + row.quantity.toFixed()), ...item.recipeColors.map(row => 'c:' + row.colorInputId + '=' + row.quantity.toFixed()),
    ].sort().join(';');
    const seen = chosen.get(item.productId);
    if (!seen) chosen.set(item.productId, { item, key });
    else if (seen.key !== key) {
      throw new ConflictException(item.product.sku + ' tem fichas diferentes nos orçamentos #' + seen.item.quote.number + ' e #' + item.quote.number
        + '. Iguale as fichas ou aprove os orçamentos em ordens separadas.');
    }
  }
  return new Map([...chosen].filter(([, entry]) => entry.key).map(([productId, { item }]) => [productId, { recipe: item.recipeInputs, colorRecipe: item.recipeColors }]));
}

/** The edited recipes of the quotes a new order comes from, read in the order's transaction. */
export async function importedRecipes(tx: Prisma.TransactionClient, quoteIds: string[]) {
  if (!quoteIds.length) return new Map();
  return sharedRecipes(await tx.quoteItem.findMany({
    where: { quoteId: { in: quoteIds } },
    include: {
      quote: { select: { number: true } }, product: { select: { sku: true } },
      recipeInputs: { include: { input: true } }, recipeColors: { include: { colorInput: { select: colorLabelSelect } } },
    },
  }));
}
