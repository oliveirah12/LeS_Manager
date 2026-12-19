import { Prisma } from '@prisma/client';

/**
 * What the running prints hold of each product: the inputs their open plates still need, and the good pieces of their
 * ended plates, which wait in stock for the order to end. Operational outputs never take what is held.
 */
export async function reservations(db: Prisma.TransactionClient, { productIds, exceptOrderId }: { productIds?: string[]; exceptOrderId?: string } = {}) {
  const zero = new Prisma.Decimal(0);
  if (productIds && !productIds.length) return () => zero;
  const order = { status: 'PRINTING' as const, ...(exceptOrderId ? { id: { not: exceptOrderId } } : {}) };
  const inputs = await db.productionConsumption.groupBy({
    by: ['inputId'], where: { ...(productIds ? { inputId: { in: productIds } } : {}), item: { order } }, _sum: { planned: true, released: true },
  });
  const pieces = await db.productionSlotItem.groupBy({
    by: ['productId'], where: { ...(productIds ? { productId: { in: productIds } } : {}), lost: { not: null }, slot: { finishedAt: { not: null }, order } },
    _sum: { quantity: true, lost: true },
  });
  const held = new Map<string, Prisma.Decimal>();
  const add = (id: string, value: Prisma.Decimal) => held.set(id, (held.get(id) ?? zero).plus(value));
  for (const row of inputs) add(row.inputId, (row._sum.planned ?? zero).minus(row._sum.released ?? zero));
  for (const row of pieces) add(row.productId, (row._sum.quantity ?? zero).minus(row._sum.lost ?? zero));
  return (id: string) => held.get(id) ?? zero;
}
