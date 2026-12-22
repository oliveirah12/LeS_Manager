import { BadRequestException, Body, ConflictException, Controller, Get, HttpCode, Inject, Injectable, NotFoundException, Param, Post, Req } from '@nestjs/common';
import { MovementKind, Prisma, Product } from '@prisma/client';
import { z } from 'zod';
import { Authenticated, Require } from '../access/access';
import { canAccess } from '../access/security';
import { Audit, auditChange, auditContext } from '../audit/recorder';
import { averageAfterDifference, pieceCostImpact } from '../production/correction-rules';
import { Database, idField, nonnegative, parse, positive, serial, storedDecimal, symbolOf } from '../shared';
import { averageCost, costPerBaseUnit, sumValues } from '../stock/cost';
import { averagingKinds, StockService } from '../stock/stock';
import { PurchaseService, purchaseFields, purchaseLines, requireInputsAcknowledged, reversalBlock } from './purchases';
import { lineChanges, purchaseExit, splitCosts, storedDate } from './rules';

export const correctionFields = purchaseFields.extend({
  reason: z.string().trim().min(3, 'Informe o motivo da correção').max(500),
  // The sale price belongs to the product, not to the purchase, so a correction leaves it alone.
  items: z.array(z.object({ productId: idField, unitId: idField, quantity: positive, totalCost: nonnegative })).min(1).max(200),
});
export const confirmFields = correctionFields.extend({
  expectedRevision: z.number().int().min(0),
  stock: z.array(z.object({ productId: idField, revision: z.number().int().min(0) })).max(400),
});
type Correction = z.infer<typeof correctionFields>;
type Move = { productId: string; quantity: Prisma.Decimal; kind: MovementKind; unitCost: Prisma.Decimal | null };
type Snapshot = Record<string, unknown>;

const text = (value: Prisma.Decimal) => value.toFixed();
const loadInclude = {
  supplier: true, costs: true,
  items: { include: { product: { include: { unit: { include: { family: { include: { units: { where: { isBase: true } } } } } } } } } },
} satisfies Prisma.PurchaseInclude;
type Loaded = Prisma.PurchaseGetPayload<{ include: typeof loadInclude }>;

/** Readable picture of what a correction can change, in the declared units the person typed. */
function snapshotOf(purchase: {
  supplier: string | null; documentNumber: string | null; purchaseDate: string; notes: string | null; goodsTotal: Prisma.Decimal; costsTotal: Prisma.Decimal;
  items: { sku: string; declaredQuantity: Prisma.Decimal; declaredUnit: string; goodsTotal: Prisma.Decimal }[];
  costs: { title: string; amount: Prisma.Decimal }[];
}): Snapshot {
  return {
    Fornecedor: purchase.supplier, Documento: purchase.documentNumber, 'Data da compra': purchase.purchaseDate, Observações: purchase.notes,
    Itens: purchase.items.map(item => item.sku + ': ' + text(item.declaredQuantity) + ' ' + item.declaredUnit + ' por ' + text(item.goodsTotal)).sort(),
    'Custos adicionais': purchase.costs.map(cost => cost.title + ': ' + text(cost.amount)).sort(),
    Mercadorias: text(purchase.goodsTotal), 'Total dos custos adicionais': text(purchase.costsTotal),
  };
}

@Injectable()
export class PurchaseCorrectionService {
  constructor(
    @Inject(Database) private db: Database, @Inject(StockService) private stock: StockService, @Inject(PurchaseService) private purchases: PurchaseService,
  ) {}

  /** A correction is the way out only when the reversal, which undoes everything cleanly, is no longer possible. */
  private async load(tx: Prisma.TransactionClient, id: string) {
    const purchase = await tx.purchase.findUnique({ where: { id }, include: loadInclude });
    if (!purchase) throw new NotFoundException('Compra não encontrada.');
    auditContext({ Compra: purchase.number });
    if (purchase.reversedAt) throw new ConflictException('Uma compra estornada não pode ser corrigida.');
    if (!await reversalBlock(tx, this.stock, purchase)) throw new ConflictException('Esta compra ainda pode ser estornada. Estorne e lance de novo, sem deixar diferenças no estoque.');
    return purchase;
  }

  /** Units of this purchase still in the balance, from its first movement of the product on. */
  private async unitsInStock(tx: Prisma.TransactionClient, purchase: Loaded, product: Product) {
    const first = await tx.movement.findFirst({ where: { productId: product.id, purchaseId: purchase.id }, orderBy: { createdAt: 'asc' } });
    if (!first) return new Prisma.Decimal(0);
    return this.stock.ownInStock(tx, product, first.createdAt, row => row.purchaseId === purchase.id);
  }

  /** Everything a correction decides, shared by the preview and the confirmation so both show the same numbers. */
  private async plan(tx: Prisma.TransactionClient, purchase: Loaded, data: Correction) {
    const supplier = await this.purchases.assertSupplier(tx, data.supplierId, purchase.supplierId);
    await this.purchases.assertCostItems(tx, data.costs.flatMap(cost => cost.costItemId ? [cost.costItemId] : []));
    const { products: typed, lines } = await purchaseLines(tx, data.items);
    const split = splitCosts(lines, data.costs);
    const changes = lineChanges(
      purchase.items.map(item => ({ productId: item.productId, quantity: item.quantity, unitCost: item.unitCost })),
      lines.map(line => ({ productId: line.productId, quantity: storedDecimal(line.quantity), unitCost: storedDecimal(costPerBaseUnit(line.total, storedDecimal(line.quantity))) })),
    );
    // Only units that really enter stock skip the inputs of a manufactured product.
    requireInputsAcknowledged(changes.filter(change => change.difference.gt(0) && typed.find(row => row.id === change.productId)?.type.isManufactured)
      .map(change => typed.find(row => row.id === change.productId)!.sku), data.acknowledgeNoInputs);

    const products = new Map((await tx.product.findMany({ where: { id: { in: changes.map(change => change.productId) } } })).map(product => [product.id, product]));
    const state = new Map([...products].map(([id, product]) => [id, { quantity: product.quantity, cost: product.currentCost }]));
    const moves: Move[] = [];
    const averages = new Map<string, Prisma.Decimal | null>();
    const impacts: { inStock: Prisma.Decimal; issued: Prisma.Decimal }[] = [];
    for (const change of changes) {
      const product = products.get(change.productId)!;
      const current = state.get(change.productId)!;
      if (!change.difference.eq(0) && !product.active) throw new ConflictException('O produto ' + product.sku + ' está inativo.');
      const inStock = change.before ? await this.unitsInStock(tx, purchase, product) : new Prisma.Decimal(0);
      const impact = pieceCostImpact({
        goodBefore: change.before?.quantity ?? new Prisma.Decimal(0), goodAfter: change.after?.quantity ?? new Prisma.Decimal(0),
        costBefore: change.before?.unitCost ?? null, costAfter: change.after?.unitCost ?? null, inStock,
      });
      impacts.push(impact);
      // More units enter at the corrected cost and recalculate the average. Fewer units take this purchase's value back out of it.
      if (!change.difference.eq(0)) {
        const exit = change.difference.lt(0)
          ? purchaseExit({ balance: current.quantity, average: current.cost, removed: change.difference.neg(), inStock, unitCost: change.before?.unitCost ?? null })
          : null;
        const entry: Move = exit
          ? { productId: product.id, quantity: change.difference, kind: 'PURCHASE_ADJUST_OUT', unitCost: exit.unitCost && storedDecimal(exit.unitCost) }
          : { productId: product.id, quantity: change.difference, kind: 'PURCHASE_ADJUST_IN', unitCost: change.after!.unitCost };
        const quantity = storedDecimal(current.quantity.plus(entry.quantity));
        if (quantity.lt(0)) throw new ConflictException('Saldo insuficiente para tirar ' + product.sku + ' da compra. Confira o inventário antes de corrigir.');
        if (entry.quantity.lt(0) && quantity.lt(await this.stock.reservedBalance(tx, product.id))) {
          throw new ConflictException('O saldo de ' + product.sku + ' está reservado para uma impressão em andamento ou uma venda em rascunho.');
        }
        const cost = exit ? exit.average && storedDecimal(exit.average)
          : averagingKinds.includes(entry.kind) && entry.unitCost !== null ? storedDecimal(averageCost(current.quantity, current.cost, entry.quantity, entry.unitCost)) : current.cost;
        if (cost?.lt(0)) throw new ConflictException('A correção deixaria negativo o custo médio de ' + product.sku + '.');
        // The exit keeps the average when it records, so a changed one is set right after it.
        const changedAverage = cost === null ? current.cost !== null : current.cost === null || !cost.equals(current.cost);
        if (exit && changedAverage) averages.set(product.id, cost);
        state.set(product.id, { quantity, cost });
        moves.push(entry);
      }
      // A different unit cost reaches the average only for the units of this purchase still in stock.
      if (impact.inStock.eq(0)) continue;
      const after = state.get(product.id)!;
      const average = averageAfterDifference(after.quantity, after.cost, impact.inStock);
      if (average?.lt(0)) throw new ConflictException('A correção deixaria negativo o custo médio de ' + product.sku + '.');
      const stored = average && storedDecimal(average);
      state.set(product.id, { ...after, cost: stored });
      averages.set(product.id, stored);
    }

    const skuOf = (productId: string) => products.get(productId)!.sku;
    const before = snapshotOf({
      supplier: purchase.supplier?.name ?? null, documentNumber: purchase.documentNumber, purchaseDate: purchase.purchaseDate.toISOString().slice(0, 10), notes: purchase.notes,
      goodsTotal: purchase.goodsTotal, costsTotal: purchase.costsTotal,
      items: purchase.items.map(item => ({ sku: item.product.sku, declaredQuantity: item.declaredQuantity, declaredUnit: item.declaredUnit, goodsTotal: item.goodsTotal })),
      costs: purchase.costs.map(cost => ({ title: cost.title, amount: cost.amount })),
    });
    const after = snapshotOf({
      supplier: data.supplierId === purchase.supplierId ? purchase.supplier?.name ?? null : supplier?.name ?? null,
      documentNumber: data.documentNumber, purchaseDate: data.purchaseDate, notes: data.notes,
      goodsTotal: storedDecimal(split.goods), costsTotal: storedDecimal(split.costsTotal),
      items: lines.map(line => ({ sku: skuOf(line.productId), declaredQuantity: storedDecimal(line.declared), declaredUnit: line.unit, goodsTotal: storedDecimal(line.total) })),
      costs: split.costs.map(cost => ({ title: cost.title, amount: storedDecimal(cost.amount) })),
    });
    if (JSON.stringify(before) === JSON.stringify(after)) throw new BadRequestException('Nenhuma alteração para corrigir.');
    return {
      products, state, moves, averages, lines, split, supplier, before, after,
      costInStock: sumValues(impacts.map(row => row.inStock)), costIssued: sumValues(impacts.map(row => row.issued)),
    };
  }

  preview(id: string, data: Correction, seeCosts: boolean) {
    return serial(this.db, async tx => {
      const purchase = await this.load(tx, id);
      const plan = await this.plan(tx, purchase, data);
      const named = async (productId: string) => {
        const product = await tx.product.findUniqueOrThrow({ where: { id: productId }, include: { unit: { include: { family: { include: { units: { where: { isBase: true } } } } } } } });
        return { sku: product.sku, name: product.name, symbol: symbolOf(product) };
      };
      return {
        revision: purchase.revision,
        stock: [...plan.products.values()].map(product => ({ productId: product.id, revision: product.revision })),
        before: plan.before, after: plan.after,
        moves: await Promise.all(plan.moves.map(async row => ({
          productId: row.productId, ...await named(row.productId), kind: row.kind, quantity: row.quantity,
          ...(seeCosts ? { unitCost: row.unitCost, balanceBefore: plan.products.get(row.productId)!.quantity, balanceAfter: plan.state.get(row.productId)!.quantity } : {}),
        }))),
        ...(seeCosts ? {
          costInStock: plan.costInStock, costIssued: plan.costIssued,
          averages: await Promise.all([...plan.products.values()]
            .filter(product => plan.averages.has(product.id) || plan.moves.some(row => row.productId === product.id && row.kind === 'PURCHASE_ADJUST_IN'))
            .map(async product => ({ productId: product.id, ...await named(product.id), before: product.currentCost, after: plan.state.get(product.id)!.cost }))),
        } : {}),
      };
    });
  }

  correct(id: string, data: z.infer<typeof confirmFields>, userId: string) {
    const { expectedRevision, stock, ...correction } = data;
    return serial(this.db, async tx => {
      const purchase = await this.load(tx, id);
      if (purchase.revision !== expectedRevision) throw new ConflictException('A compra foi corrigida por outra pessoa. Confira a prévia novamente.');
      const plan = await this.plan(tx, purchase, correction);
      const changed = [...plan.products.values()].filter(product => stock.find(row => row.productId === product.id)?.revision !== product.revision);
      if (changed.length) throw new ConflictException('Confira novamente a prévia. Houve movimentação em: ' + changed.map(product => product.sku).join(', ') + '.');
      const number = purchase.revision + 1;
      auditContext({ Motivo: correction.reason, 'Revisão': number });
      const label = 'Correção da compra nº ' + purchase.number + ', revisão ' + number;
      // Whether this purchase was the latest of each product, before its items change.
      const latestBefore = await this.latestOf(tx, [...plan.products.keys()]);

      const entries = new Map<string, string>();
      for (const row of plan.moves) {
        const product = await tx.product.findUniqueOrThrow({ where: { id: row.productId } });
        const movement = await this.stock.record(tx, product, row.quantity, row.kind, userId, label, row.unitCost, undefined, undefined, undefined, purchase.id);
        if (row.kind === 'PURCHASE_ADJUST_IN') entries.set(row.productId, movement.id);
      }
      for (const [productId, average] of plan.averages) {
        const product = await tx.product.findUniqueOrThrow({ where: { id: productId } });
        await tx.product.update({ where: { id: productId }, data: { currentCost: average, revision: { increment: 1 } } });
        auditChange({ [product.sku + ' · custo médio']: product.currentCost }, { [product.sku + ' · custo médio']: average });
      }

      // The items and costs now describe the corrected purchase. What it was stays in the revision and in the movements.
      const itemIds = purchase.items.map(item => item.id);
      await tx.purchaseItemCost.deleteMany({ where: { itemId: { in: itemIds } } });
      await tx.purchaseCost.deleteMany({ where: { purchaseId: id } });
      const kept = new Set(plan.lines.map(line => line.productId));
      const removed = purchase.items.filter(item => !kept.has(item.productId));
      await tx.purchaseItem.deleteMany({ where: { id: { in: removed.map(item => item.id) } } });
      const costs = [];
      for (const { shares, ...cost } of plan.split.costs) {
        costs.push({ id: (await tx.purchaseCost.create({ data: { ...cost, amount: storedDecimal(cost.amount), purchaseId: id } })).id, shares });
      }
      for (const [index, line] of plan.lines.entries()) {
        const quantity = storedDecimal(line.quantity);
        const values = {
          declaredQuantity: storedDecimal(line.declared), declaredUnit: line.unit, quantity, goodsTotal: storedDecimal(line.total),
          unitCost: storedDecimal(costPerBaseUnit(line.total, quantity)), expenseTotal: storedDecimal(plan.split.expenses[index]),
          unitExpense: storedDecimal(costPerBaseUnit(plan.split.expenses[index], quantity)),
          shares: { create: costs.filter(cost => cost.shares[index].gt(0)).map(cost => ({ costId: cost.id, amount: storedDecimal(cost.shares[index]) })) },
        };
        const existing = purchase.items.find(item => item.productId === line.productId);
        if (existing) await tx.purchaseItem.update({ where: { id: existing.id }, data: values });
        else await tx.purchaseItem.create({ data: { ...values, purchaseId: id, productId: line.productId, movementId: entries.get(line.productId)! } });
      }
      const updated = await tx.purchase.update({
        where: { id },
        data: {
          revision: number, supplierId: correction.supplierId, documentNumber: correction.documentNumber, purchaseDate: storedDate(correction.purchaseDate),
          notes: correction.notes, goodsTotal: storedDecimal(plan.split.goods), costsTotal: storedDecimal(plan.split.costsTotal),
        },
      });

      // Each product shows its latest purchase, so the summary follows whenever this purchase was or became that one.
      const latestAfter = await this.latestOf(tx, [...plan.products.keys()]);
      for (const productId of plan.products.keys()) {
        if (latestBefore.get(productId)?.purchaseId !== id && latestAfter.get(productId)?.purchaseId !== id) continue;
        const latest = latestAfter.get(productId);
        const fallback = removed.find(item => item.productId === productId);
        await tx.product.update({
          where: { id: productId },
          data: latest ? {
            lastPurchaseCost: latest.unitCost, lastPurchaseExpense: latest.unitExpense, lastPurchaseAt: latest.purchase.purchaseDate, lastSupplierId: latest.purchase.supplierId,
          } : {
            lastPurchaseCost: fallback?.previousLastCost ?? null, lastPurchaseExpense: fallback?.previousLastExpense ?? null,
            lastPurchaseAt: fallback?.previousLastAt ?? null, lastSupplierId: fallback?.previousSupplierId ?? null,
          },
        });
      }

      await tx.purchaseRevision.create({
        data: {
          purchaseId: id, number, reason: correction.reason, userId, costInStock: plan.costInStock, costIssued: plan.costIssued,
          before: plan.before as Prisma.InputJsonValue, after: plan.after as Prisma.InputJsonValue,
        },
      });
      auditChange(plan.before, plan.after);
      return updated;
    });
  }

  /** The latest purchase item that still counts for each product. */
  private async latestOf(tx: Prisma.TransactionClient, productIds: string[]) {
    const latest = new Map<string, Prisma.PurchaseItemGetPayload<{ include: { purchase: { select: { purchaseDate: true; supplierId: true } } } }>>();
    for (const productId of productIds) {
      const item = await tx.purchaseItem.findFirst({
        where: { productId, purchase: { reversedAt: null } }, orderBy: { purchase: { number: 'desc' } },
        include: { purchase: { select: { purchaseDate: true, supplierId: true } } },
      });
      if (item) latest.set(productId, item);
    }
    return latest;
  }

  options() { return this.purchases.options(false); }

  async revisions(id: string, seeCosts: boolean) {
    const purchase = await this.db.purchase.findUnique({ where: { id }, select: { id: true } });
    if (!purchase) throw new NotFoundException('Compra não encontrada.');
    const rows = await this.db.purchaseRevision.findMany({ where: { purchaseId: id }, orderBy: { number: 'desc' }, include: { user: { select: { name: true } } } });
    return rows.map(row => ({
      id: row.id, number: row.number, reason: row.reason, user: row.user, createdAt: row.createdAt, before: row.before, after: row.after,
      ...(seeCosts ? { costInStock: row.costInStock, costIssued: row.costIssued } : {}),
    }));
  }
}

/** Averages and balances reveal stock values, which operating purchases alone does not show. */
const seesCosts = (request: Authenticated) => canAccess(request.identity.permissions, 'stock:view');

@Controller('purchases')
export class PurchaseCorrectionController {
  constructor(@Inject(PurchaseCorrectionService) private corrections: PurchaseCorrectionService) {}

  @Require('purchases:view')
  @Get(':id/revisions')
  revisions(@Req() request: Authenticated, @Param('id') id: string) { return this.corrections.revisions(parse(idField, id), seesCosts(request)); }

  /** The purchase form without the prices, since correcting a purchase does not imply operating purchases. */
  @Require('purchases:view', 'purchases:correct')
  @Get(':id/correction/options')
  options(@Param('id') id: string) { parse(idField, id); return this.corrections.options(); }

  @Require('purchases:view', 'purchases:correct')
  @Audit(false)
  @Post(':id/correction/preview')
  @HttpCode(200)
  preview(@Req() request: Authenticated, @Param('id') id: string, @Body() body: unknown) {
    return this.corrections.preview(parse(idField, id), parse(correctionFields, body), seesCosts(request));
  }

  @Require('purchases:view', 'purchases:correct')
  @Audit('Corrigir compra')
  @Post(':id/correction')
  @HttpCode(200)
  correct(@Req() request: Authenticated, @Param('id') id: string, @Body() body: unknown) {
    return this.corrections.correct(parse(idField, id), parse(confirmFields, body), request.identity.id);
  }
}
