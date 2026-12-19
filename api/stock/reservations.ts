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
  // Pieces an order takes from stock are held from the approval until the order ends.
  const stocked = await db.productionItem.groupBy({
    by: ['productId'], where: { ...(productIds ? { productId: { in: productIds } } : {}), fromStock: { gt: 0 }, order: { ...order, status: { in: ['PLANNED', 'PRINTING'] } } },
    _sum: { fromStock: true },
  });
  const pieces = await db.productionSlotItem.groupBy({
    by: ['productId'], where: { ...(productIds ? { productId: { in: productIds } } : {}), lost: { not: null }, slot: { finishedAt: { not: null }, order } },
    _sum: { quantity: true, lost: true },
  });
  const held = new Map<string, Prisma.Decimal>();
  const add = (id: string, value: Prisma.Decimal) => held.set(id, (held.get(id) ?? zero).plus(value));
  for (const row of inputs) add(row.inputId, (row._sum.planned ?? zero).minus(row._sum.released ?? zero));
  for (const row of pieces) add(row.productId, (row._sum.quantity ?? zero).minus(row._sum.lost ?? zero));
  for (const row of stocked) add(row.productId, row._sum.fromStock ?? zero);
  return (id: string) => held.get(id) ?? zero;
}

/** The pieces each open order holds in stock, by product: good pieces of its ended plates and the ones it takes from stock. */
export async function partialOrders(db: Prisma.TransactionClient) {
  const rows = await db.productionSlotItem.findMany({
    where: { lost: { not: null }, slot: { finishedAt: { not: null }, order: { status: 'PRINTING' } } },
    select: { productId: true, quantity: true, lost: true, slot: { select: { position: true, order: { select: { id: true, number: true } } } } },
  });
  const stocked = await db.productionItem.findMany({
    where: { fromStock: { gt: 0 }, order: { status: { in: ['PLANNED', 'PRINTING'] } } },
    select: { productId: true, fromStock: true, order: { select: { id: true, number: true } } },
  });
  const zero = new Prisma.Decimal(0);
  const byProduct = new Map<string, { orderId: string; number: number; quantity: Prisma.Decimal; plates: number[]; fromStock: Prisma.Decimal }[]>();
  const entry = (productId: string, order: { id: string; number: number }) => {
    const orders = byProduct.get(productId) ?? [];
    let found = orders.find(row => row.orderId === order.id);
    if (!found) {
      found = { orderId: order.id, number: order.number, quantity: zero, plates: [], fromStock: zero };
      byProduct.set(productId, [...orders, found].sort((a, b) => a.number - b.number));
    }
    return found;
  };
  for (const row of rows) {
    const good = row.quantity.minus(row.lost!);
    if (good.lte(0)) continue;
    const order = entry(row.productId, row.slot.order);
    order.quantity = order.quantity.plus(good);
    order.plates = [...order.plates, row.slot.position].sort((a, b) => a - b);
  }
  for (const row of stocked) {
    const order = entry(row.productId, row.order);
    order.quantity = order.quantity.plus(row.fromStock);
    order.fromStock = row.fromStock;
  }
  return (id: string) => byProduct.get(id) ?? [];
}
