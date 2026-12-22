import { Prisma } from '@prisma/client';
import { suggestedExpense } from '../production/expenses';
import { lineShare } from '../production/extras';
import { PricingCost, pricingBreakdown, productionBudget, sumValues } from '../stock/cost';

/*
 * The live cost of a quote, from plain values, so it can be tested without the database. Each plate costs its filament with
 * losses, its printer's energy and wear and the purchase expenses of what it takes, shared among the products it prints.
 * A product's extras and its own expenses belong to all its pieces, produced or from stock: the produced ones carry their part
 * into the production cost and the stock ones keep theirs, never entering the average. Pieces from stock cost their average.
 */

const zero = new Prisma.Decimal(0);

export type BudgetRow = {
  productId: string; inputId: string; familyId: string; unitCost: Prisma.Decimal | null; sku: string; unitExpense: Prisma.Decimal | null; planned: Prisma.Decimal;
};
export type BudgetPlate = { items: { productId: string; quantity: Prisma.Decimal }[]; rows: BudgetRow[]; minutes: number; machineCost: Prisma.Decimal };
export type BudgetItem = {
  productId: string; sku: string; quantity: Prisma.Decimal; fromStock: Prisma.Decimal; currentCost: Prisma.Decimal | null;
  marginPercent: Prisma.Decimal | null; salePrice: Prisma.Decimal | null; costs: PricingCost[];
  extras: { sku: string; quantity: Prisma.Decimal; currentCost: Prisma.Decimal | null; lastPurchaseExpense: Prisma.Decimal | null }[];
  expenses: Prisma.Decimal[];
};

export { lineShare };

/** The purchase expense each input of a plate suggests, by what the plate takes of it. */
export function purchaseExpenses(rows: BudgetRow[]) {
  const uses = new Map<string, { unitExpense: Prisma.Decimal | null; quantity: Prisma.Decimal }>();
  for (const row of rows) uses.set(row.inputId, { unitExpense: row.unitExpense, quantity: (uses.get(row.inputId)?.quantity ?? zero).plus(row.planned) });
  return [...uses].map(([inputId, use]) => ({ inputId, value: suggestedExpense(use) }));
}

/** The general expenses enter the total, charged to the customer or not. */
export function quoteBudget({ plates: slots, items: lines, general: generalExpenses }: { plates: BudgetPlate[]; items: BudgetItem[]; general: Prisma.Decimal[] }) {
  const plates = slots.map(slot => ({
    rows: slot.rows,
    budget: productionBudget({
      items: slot.items.map(item => ({ productId: item.productId, planned: item.quantity })), rows: slot.rows, minutes: slot.minutes, hourCost: zero,
      machineCost: slot.machineCost, expenses: purchaseExpenses(slot.rows),
    }),
  }));
  const missing: string[] = plates.flatMap(plate => plate.rows.filter(row => row.unitCost === null && row.planned.gt(0)).map(row => row.sku));
  const items = lines.map(item => {
    const produced = item.quantity.minus(item.fromStock);
    const producedCost = sumValues(plates.flatMap(plate => plate.budget.items.filter(row => row.productId === item.productId).map(row => row.totalCost)));
    const extrasCost = sumValues(item.extras.map(row => row.currentCost?.times(row.quantity).toDecimalPlaces(12) ?? zero));
    const extrasExpense = sumValues(item.extras.map(row => suggestedExpense({ unitExpense: row.lastPurchaseExpense, quantity: row.quantity })));
    const itemExpense = sumValues(item.expenses);
    missing.push(...item.extras.filter(row => row.currentCost === null).map(row => row.sku));
    if (item.fromStock.gt(0) && item.currentCost === null) missing.push(item.sku);
    const extras = extrasCost.plus(extrasExpense).plus(itemExpense);
    const producedExtras = lineShare(extras, produced, item.quantity);
    const stockExtras = extras.minus(producedExtras);
    const stockCost = item.fromStock.times(item.currentCost ?? 0).toDecimalPlaces(12);
    const productionUnitCost = produced.gt(0) ? producedCost.plus(producedExtras).div(produced).toDecimalPlaces(12) : null;
    const stockUnitCost = item.fromStock.gt(0) && item.currentCost ? stockCost.plus(stockExtras).div(item.fromStock).toDecimalPlaces(12) : null;
    const totalCost = producedCost.plus(stockCost).plus(extras).toDecimalPlaces(12);
    const unitCost = item.quantity.gt(0) ? totalCost.div(item.quantity).toDecimalPlaces(12) : zero;
    const line = pricingBreakdown(unitCost, item.costs, item.marginPercent, item.salePrice);
    return {
      productId: item.productId, totalCost, unitCost, produced, producedCost, productionUnitCost, fromStock: item.fromStock, stockUnitCost, stockCost,
      extrasCost: extrasCost.plus(extrasExpense), expenseCost: itemExpense,
      pricedCost: line.totalCost, salePercent: line.salePercent, realMargin: line.realMargin, belowTargetMargin: line.belowTargetMargin,
      suggestedPrice: pricingBreakdown(productionUnitCost, item.costs, item.marginPercent).suggestedPrice,
      suggestedStockPrice: stockUnitCost && pricingBreakdown(stockUnitCost, item.costs, item.marginPercent).suggestedPrice,
    };
  });
  const general = sumValues(generalExpenses);
  const plateExpense = sumValues(plates.map(plate => plate.budget.expenseCost));
  return {
    machineCost: sumValues(plates.map(plate => plate.budget.machineCost)), stockCost: sumValues(items.map(item => item.stockCost)),
    materialCost: sumValues([...plates.map(plate => plate.budget.materialCost), ...lines.flatMap(item => item.extras.map(row => row.currentCost?.times(row.quantity) ?? zero))])
      .toDecimalPlaces(12),
    expenseCost: sumValues([plateExpense, general, ...items.map(item => item.expenseCost),
      ...lines.flatMap(item => item.extras.map(row => suggestedExpense({ unitExpense: row.lastPurchaseExpense, quantity: row.quantity })))]).toDecimalPlaces(12),
    generalCost: general,
    totalCost: sumValues([...items.map(item => item.totalCost), general]).toDecimalPlaces(12),
    partialCost: missing.length > 0, missingCost: [...new Set(missing)].sort(),
    items,
  };
}
