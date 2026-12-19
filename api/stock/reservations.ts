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

/** The good pieces each running order already holds in stock, by product, with the plates that made them. */
export async function partialOrders(db: Prisma.TransactionClient) {
  const rows = await db.productionSlotItem.findMany({
    where: { lost: { not: null }, slot: { finishedAt: { not: null }, order: { status: 'PRINTING' } } },
    select: { productId: true, quantity: true, lost: true, slot: { select: { position: true, order: { select: { id: true, number: true } } } } },
  });
  const byProduct = new Map<string, { orderId: string; number: number; quantity: Prisma.Decimal; plates: number[] }[]>();
  for (const row of rows) {
    const good = row.quantity.minus(row.lost!);
    if (good.lte(0)) continue;
    const orders = byProduct.get(row.productId) ?? [];
    const order = orders.find(entry => entry.orderId === row.slot.order.id);
    if (order) {
      order.quantity = order.quantity.plus(good);
      order.plates = [...order.plates, row.slot.position].sort((a, b) => a - b);
    } else orders.push({ orderId: row.slot.order.id, number: row.slot.order.number, quantity: good, plates: [row.slot.position] });
    byProduct.set(row.productId, orders.sort((a, b) => a.number - b.number));
  }
  return (id: string) => byProduct.get(id) ?? [];
}
