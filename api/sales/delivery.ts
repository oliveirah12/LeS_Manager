import { BadRequestException, ConflictException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { auditChange, auditContext } from '../audit/recorder';
import { sumValues } from '../stock/cost';
import { reservations } from '../stock/reservations';
import type { StockService } from '../stock/stock';

/**
 * How the pieces of a sale leave the stock, and what a sale made to order shares with its production order.
 * While the order is open it holds the pieces and the sale follows its lines. When the order ends, the sale takes over.
 */
const deliveryInclude = { items: { orderBy: { productId: 'asc' } }, kits: { orderBy: { kitId: 'asc' }, include: { components: { orderBy: { productId: 'asc' } } } } } as const;
type Deliverable = Prisma.SaleGetPayload<{ include: typeof deliveryInclude }>;
const zero = new Prisma.Decimal(0);

/** Takes every piece out of stock at once, freezing today's average as what left. The average itself does not change. */
export async function deliver(tx: Prisma.TransactionClient, stock: StockService, sale: Deliverable, userId: string) {
  const reason = 'Venda #' + sale.number;
  for (const item of sale.items) {
    const product = await tx.product.findUniqueOrThrow({ where: { id: item.productId } });
    await stock.record(tx, product, item.quantity.neg(), 'SALE_OUT', userId, reason, product.currentCost, undefined, undefined, sale.id);
    await tx.saleItem.update({ where: { saleId_productId: { saleId: sale.id, productId: item.productId } }, data: { unitCost: product.currentCost, short: zero } });
  }
  // Each component leaves with the kit's link, and one kit costs the frozen averages of what it took.
  for (const kit of sale.kits) {
    const costs: Prisma.Decimal[] = [];
    for (const part of kit.components) {
      const product = await tx.product.findUniqueOrThrow({ where: { id: part.productId } });
      await stock.record(tx, product, part.quantity.neg(), 'SALE_OUT', userId, reason, product.currentCost, kit.kitId, undefined, sale.id);
      await tx.saleKitComponent.update({
        where: { saleId_kitId_productId: { saleId: sale.id, kitId: kit.kitId, productId: part.productId } }, data: { unitCost: product.currentCost },
      });
      costs.push(part.quantity.times(product.currentCost ?? 0));
    }
    await tx.saleKit.update({ where: { saleId_kitId: { saleId: sale.id, kitId: kit.kitId } }, data: { unitCost: sumValues(costs).div(kit.quantity).toDecimalPlaces(12) } });
  }
  await tx.sale.update({ where: { id: sale.id }, data: { deliveredAt: new Date() } });
}

/** The pieces a line asks for beyond what is free. A loss or a canceled order may leave the sale short. */
export const shortage = (quantity: Prisma.Decimal, free: Prisma.Decimal) => Prisma.Decimal.min(quantity, Prisma.Decimal.max(0, quantity.minus(free)));

/**
 * The order of a sale ended or was corrected. A draft starts holding the pieces that exist and marks the missing ones, so it
 * never holds what stock does not have. A sale already concluded delivers now, or waits while a piece is missing.
 */
export async function settleSale(tx: Prisma.TransactionClient, stock: StockService, orderId: string, userId: string) {
  const sale = await tx.sale.findUnique({ where: { productionOrderId: orderId }, include: deliveryInclude });
  if (!sale || sale.status === 'CANCELED' || sale.deliveredAt) return;
  auditContext({ Venda: '#' + sale.number });
  const products = await tx.product.findMany({ where: { id: { in: sale.items.map(item => item.productId) } }, select: { id: true, sku: true, quantity: true } });
  const held = await reservations(tx, { productIds: products.map(product => product.id), exceptSaleId: sale.id });
  const missing: string[] = [];
  for (const item of sale.items) {
    const product = products.find(row => row.id === item.productId)!;
    const inKits = sumValues(sale.kits.flatMap(kit => kit.components).filter(part => part.productId === item.productId).map(part => part.quantity));
    const short = shortage(item.quantity, product.quantity.minus(held(product.id)).minus(inKits));
    if (short.gt(0)) missing.push(product.sku + ' × ' + short.toFixed());
    await tx.saleItem.update({ where: { saleId_productId: { saleId: sale.id, productId: item.productId } }, data: { short } });
  }
  // Someone with the sale open has to read it again.
  await tx.sale.update({ where: { id: sale.id }, data: { updatedAt: new Date() } });
  if (missing.length) auditChange(null, { 'Peças que faltam para a venda': missing });
  else if (sale.status === 'DONE') await deliver(tx, stock, sale, userId);
}

/** Lets go of the pieces a waiting sale holds, so a correction of its order may take the ones that never existed. `settleSale` holds them again. */
export async function releaseSale(tx: Prisma.TransactionClient, orderId: string) {
  const sale = await tx.sale.findUnique({ where: { productionOrderId: orderId }, include: { items: true } });
  if (!sale || sale.status === 'CANCELED' || sale.deliveredAt) return;
  for (const item of sale.items) {
    await tx.saleItem.update({ where: { saleId_productId: { saleId: sale.id, productId: item.productId } }, data: { short: item.quantity } });
  }
}

type OrderLines = { id: string; items: { productId: string; planned: Prisma.Decimal; fromStock: Prisma.Decimal; salePrice: Prisma.Decimal | null; product: { sku: string } }[] };

/** An edited order takes its products and quantities to the draft sale. The sale keeps its own prices. */
export async function followOrder(tx: Prisma.TransactionClient, order: OrderLines) {
  const sale = await tx.sale.findUnique({ where: { productionOrderId: order.id }, include: { items: true } });
  if (!sale || sale.status === 'CANCELED') return;
  const lines = order.items.map(item => {
    const current = sale.items.find(row => row.productId === item.productId);
    return { productId: item.productId, sku: item.product.sku, quantity: item.planned.plus(item.fromStock), current, salePrice: current?.salePrice ?? item.salePrice };
  });
  if (lines.length === sale.items.length && lines.every(line => line.current?.quantity.eq(line.quantity))) return;
  if (sale.status === 'DONE') {
    throw new ConflictException('A venda #' + sale.number + ' já foi concluída com os produtos desta ordem. Cancele a venda antes de mudar produtos ou quantidades.');
  }
  const items = lines.map(({ productId, sku, quantity, salePrice }) => {
    if (!salePrice?.gt(0)) throw new BadRequestException('Informe o preço de ' + sku + ', que entra na venda #' + sale.number + '.');
    return { productId, quantity, salePrice };
  });
  await tx.saleItem.deleteMany({ where: { saleId: sale.id } });
  await tx.sale.update({ where: { id: sale.id }, data: { updatedAt: new Date(), items: { create: items } } });
  auditContext({ Venda: '#' + sale.number });
}
