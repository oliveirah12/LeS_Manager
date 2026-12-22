import { Prisma } from '@prisma/client';
import { withLoss } from '../production/slots';

export type HoldLine = { productId: string; inputId: string; planned: Prisma.Decimal; released: Prisma.Decimal };
export type HoldPlate = { started: boolean; lossPercent: Prisma.Decimal; inputs: { productId: string; inputId: string; planned: Prisma.Decimal }[] };

/**
 * What a printing order holds of each input: what its running plates typed, with their lost material, plus the part of each
 * line that no open plate typed (the product's extras, for all its pieces). A pending plate holds nothing until it starts.
 * `open` are the plates not ended yet. Nothing is ever held beyond what the line still has to consume.
 */
export function orderHolds(lines: HoldLine[], open: HoldPlate[]) {
  const zero = new Prisma.Decimal(0);
  const held = new Map<string, Prisma.Decimal>();
  for (const line of lines) {
    const left = Prisma.Decimal.max(0, line.planned.minus(line.released));
    const typed = (plates: HoldPlate[]) => plates.reduce((sum, plate) => sum.plus(plate.inputs
      .filter(row => row.productId === line.productId && row.inputId === line.inputId)
      .reduce((total, row) => total.plus(withLoss(row.planned, plate.lossPercent)), zero)), zero);
    const extras = Prisma.Decimal.max(0, left.minus(typed(open)));
    const amount = Prisma.Decimal.min(left, typed(open.filter(plate => plate.started)).plus(extras));
    held.set(line.inputId, (held.get(line.inputId) ?? zero).plus(amount));
  }
  return held;
}

/**
 * The sales that hold pieces by themselves: drafts, and concluded ones still waiting to deliver. While the order of a sale
 * is open, the order holds its pieces, and counting the sale too would hold them twice.
 */
const holdingSale = {
  AND: [
    { OR: [{ status: 'DRAFT' }, { status: 'DONE', deliveredAt: null }] },
    { OR: [{ productionOrderId: null }, { productionOrder: { status: { in: ['DONE', 'CANCELED'] } } }] },
  ],
} satisfies Prisma.SaleWhereInput;

/**
 * What the running prints hold of each product: the inputs their running plates and extras still need, and the good pieces of their
 * ended plates, which wait in stock for the order to end, and the pieces of draft sales. Operational outputs never take what is held.
 * A finishing order or a concluding sale leaves its own reservation out.
 */
export async function reservations(db: Prisma.TransactionClient, { productIds, exceptOrderId, exceptSaleId }: {
  productIds?: string[]; exceptOrderId?: string; exceptSaleId?: string;
} = {}) {
  const zero = new Prisma.Decimal(0);
  if (productIds && !productIds.length) return () => zero;
  const order = { status: 'PRINTING' as const, ...(exceptOrderId ? { id: { not: exceptOrderId } } : {}) };
  const lines = await db.productionConsumption.findMany({
    where: { ...(productIds ? { inputId: { in: productIds } } : {}), item: { order } }, select: { orderId: true, productId: true, inputId: true, planned: true, released: true },
  });
  const orderIds = [...new Set(lines.map(line => line.orderId))];
  const plates = orderIds.length ? await db.productionSlot.findMany({
    where: { orderId: { in: orderIds }, finishedAt: null },
    select: { orderId: true, startedAt: true, lossPercent: true, inputs: { select: { productId: true, inputId: true, planned: true } } },
  }) : [];
  // Pieces an order takes from stock are held from the approval until the order ends.
  const stocked = await db.productionItem.groupBy({
    by: ['productId'], where: { ...(productIds ? { productId: { in: productIds } } : {}), fromStock: { gt: 0 }, order: { ...order, status: { in: ['PLANNED', 'PRINTING'] } } },
    _sum: { fromStock: true },
  });
  // The good pieces of an ended plate: what came off it (the planned pieces on older plates) minus the lost ones.
  const ended = { ...(productIds ? { productId: { in: productIds } } : {}), lost: { not: null }, slot: { finishedAt: { not: null }, order } };
  const pieces = await db.productionSlotItem.groupBy({ by: ['productId'], where: { ...ended, produced: null }, _sum: { quantity: true, lost: true } });
  const counted = await db.productionSlotItem.groupBy({ by: ['productId'], where: { ...ended, produced: { not: null } }, _sum: { produced: true, lost: true } });
  const draft = { ...holdingSale, ...(exceptSaleId ? { id: { not: exceptSaleId } } : {}) };
  const sold = await db.saleItem.groupBy({
    by: ['productId'], where: { ...(productIds ? { productId: { in: productIds } } : {}), sale: draft }, _sum: { quantity: true, short: true },
  });
  // A kit of a draft holds its components as they were when the draft was saved.
  const kitted = await db.saleKitComponent.groupBy({
    by: ['productId'], where: { ...(productIds ? { productId: { in: productIds } } : {}), saleKit: { sale: draft } }, _sum: { quantity: true },
  });
  const held = new Map<string, Prisma.Decimal>();
  const add = (id: string, value: Prisma.Decimal) => held.set(id, (held.get(id) ?? zero).plus(value));
  for (const orderId of orderIds) {
    const open = plates.filter(plate => plate.orderId === orderId).map(plate => ({ started: plate.startedAt !== null, lossPercent: plate.lossPercent, inputs: plate.inputs }));
    for (const [inputId, amount] of orderHolds(lines.filter(line => line.orderId === orderId), open)) add(inputId, amount);
  }
  for (const row of pieces) add(row.productId, (row._sum.quantity ?? zero).minus(row._sum.lost ?? zero));
  for (const row of counted) add(row.productId, (row._sum.produced ?? zero).minus(row._sum.lost ?? zero));
  for (const row of stocked) add(row.productId, row._sum.fromStock ?? zero);
  for (const row of sold) add(row.productId, (row._sum.quantity ?? zero).minus(row._sum.short ?? zero));
  for (const row of kitted) add(row.productId, row._sum.quantity ?? zero);
  return (id: string) => held.get(id) ?? zero;
}

/** The pieces each open sale holds, by product, so the stock shows which sale is holding them. */
export async function draftSales(db: Prisma.TransactionClient) {
  const sale = { select: { id: true, number: true } } as const;
  const [items, parts] = await Promise.all([
    db.saleItem.findMany({ where: { sale: holdingSale }, select: { productId: true, quantity: true, short: true, sale } }),
    db.saleKitComponent.findMany({ where: { saleKit: { sale: holdingSale } }, select: { productId: true, quantity: true, saleKit: { select: { sale } } } }),
  ]);
  const byProduct = new Map<string, { saleId: string; number: number; quantity: Prisma.Decimal }[]>();
  const add = (productId: string, held: { id: string; number: number }, quantity: Prisma.Decimal) => {
    const sales = byProduct.get(productId) ?? [];
    const found = sales.find(row => row.saleId === held.id);
    if (found) found.quantity = found.quantity.plus(quantity);
    else byProduct.set(productId, [...sales, { saleId: held.id, number: held.number, quantity }].sort((a, b) => a.number - b.number));
  };
  for (const row of items) if (row.quantity.gt(row.short)) add(row.productId, row.sale, row.quantity.minus(row.short));
  for (const row of parts) add(row.productId, row.saleKit.sale, row.quantity);
  return (id: string) => byProduct.get(id) ?? [];
}

/** The pieces each open order holds in stock, by product: good pieces of its ended plates and the ones it takes from stock. */
export async function partialOrders(db: Prisma.TransactionClient) {
  const rows = await db.productionSlotItem.findMany({
    where: { lost: { not: null }, slot: { finishedAt: { not: null }, order: { status: 'PRINTING' } } },
    select: { productId: true, quantity: true, produced: true, lost: true, slot: { select: { position: true, order: { select: { id: true, number: true } } } } },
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
    const good = (row.produced ?? row.quantity).minus(row.lost!);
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
