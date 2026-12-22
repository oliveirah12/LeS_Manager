import { Prisma } from '@prisma/client';
import { orderSale, SaleLine, saleResult } from '../production/sale';
import { sumValues } from '../stock/cost';

/** What the values and the cost of a sale need. The panel's full sale has all of it, and the period totals read only this. */
export const costSelect = {
  status: true, deliveredAt: true, discountPercent: true, feePercent: true, paymentMethod: { select: { feePercent: true } },
  productionOrder: { select: { status: true, items: { select: { productId: true, good: true, fromStock: true, totalCost: true, stockUnitCost: true } } } },
  items: { select: { productId: true, quantity: true, salePrice: true, unitCost: true, product: { select: { currentCost: true } } } },
  kits: { select: { quantity: true, salePrice: true, components: { select: { quantity: true, unitCost: true, product: { select: { currentCost: true } } } } } },
  charges: { select: { value: true } },
} as const;
export type CostedSale = Prisma.SaleGetPayload<{ select: typeof costSelect }>;
const zero = new Prisma.Decimal(0);

/** A draft follows the payment method; concluding freezes the fee in the sale. */
export const saleFee = (sale: Pick<CostedSale, 'feePercent' | 'paymentMethod'>) => sale.feePercent ?? sale.paymentMethod?.feePercent ?? zero;
export const orderOpen = (sale: { productionOrder: { status: string } | null }) => sale.productionOrder?.status === 'PLANNED' || sale.productionOrder?.status === 'PRINTING';
/**
 * Commercial values of a sale. The discount applies only to the items, the charges, such as freight, are added after it,
 * and the fee of the payment method falls on the whole total. Charges never enter the cost.
 */
export function chargedSale(lines: SaleLine[], discountPercent: Prisma.Decimal, feePercent: Prisma.Decimal, charges: { value: Prisma.Decimal }[]) {
  const { charges: chargesTotal, ...values } = orderSale(lines, discountPercent, feePercent, sumValues(charges.map(charge => charge.value)).toDecimalPlaces(12))!;
  return { ...values, chargesTotal };
}
export const saleValues = (sale: Pick<CostedSale, 'items' | 'kits' | 'charges' | 'discountPercent' | 'feePercent' | 'paymentMethod'>) =>
  chargedSale([...sale.items, ...sale.kits], sale.discountPercent, saleFee(sale), sale.charges);

/** What one piece cost the order that made it, its losses and the pieces it took from stock included. Null for other products. */
function madeCost(sale: CostedSale, productId: string) {
  const row = sale.productionOrder?.status === 'DONE' ? sale.productionOrder.items.find(item => item.productId === productId) : undefined;
  const pieces = row && (row.good ?? zero).plus(row.fromStock);
  if (!pieces?.gt(0)) return null;
  return (row!.totalCost ?? zero).plus(row!.fromStock.times(row!.stockUnitCost ?? 0)).div(pieces);
}
/**
 * A sale made to order costs what its order cost, so a correction of the order reaches it. The others are valued at today's
 * average until the pieces leave, and then at the average frozen at that moment. Null when the product has no cost.
 */
export const itemCost = (sale: CostedSale, item: CostedSale['items'][number]) =>
  madeCost(sale, item.productId) ?? (sale.deliveredAt ? item.unitCost : item.product.currentCost);

const partCost = (sale: CostedSale, part: CostedSale['kits'][number]['components'][number]) => sale.deliveredAt ? part.unitCost : part.product.currentCost;
/** What a kit line costs: the components' averages frozen at the conclusion, or today's averages while it is a draft. */
export const kitLineCost = (sale: CostedSale, kit: CostedSale['kits'][number]) =>
  sumValues(kit.components.map(part => part.quantity.times(partCost(sale, part) ?? 0))).toDecimalPlaces(12);

export const saleCost = (sale: CostedSale) => sumValues([
  ...sale.items.map(item => item.quantity.times(itemCost(sale, item) ?? 0)), ...sale.kits.map(kit => kitLineCost(sale, kit)),
]).toDecimalPlaces(12);
/** False while the order still makes the pieces, or when a piece has no cost. Its profit would look larger than it is. */
export const costKnown = (sale: CostedSale) => !orderOpen(sale) && sale.items.every(item => itemCost(sale, item) !== null)
  && sale.kits.every(kit => kit.components.every(part => partCost(sale, part) !== null));

/** The concluded sales of a period added up. The result only counts the sales with a known cost and says how many stayed out. */
export function saleTotals(sales: CostedSale[], seeCosts: boolean) {
  const rows = sales.map(sale => ({ sale, values: saleValues(sale) }));
  const sum = (key: 'total' | 'net', list = rows) => sumValues(list.map(row => row.values[key]));
  const total = sum('total');
  const known = seeCosts ? rows.filter(row => costKnown(row.sale)) : [];
  const cost = sumValues(known.map(row => saleCost(row.sale)));
  return {
    count: rows.length, total, net: sum('net'), average: rows.length ? total.div(rows.length).toDecimalPlaces(2) : null,
    ...(seeCosts ? {
      result: { cost, ...saleResult({ total: sum('total', known), net: sum('net', known) }, cost), unknown: rows.length - known.length },
    } : {}),
  };
}
