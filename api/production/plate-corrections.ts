import { Body, ConflictException, Controller, HttpCode, Inject, Injectable, NotFoundException, Param, Post, Req, BadRequestException } from '@nestjs/common';
import { MovementKind, Prisma } from '@prisma/client';
import { z } from 'zod';
import { Authenticated, Require } from '../access/access';
import { canAccess } from '../access/security';
import { Audit, auditChange, auditContext } from '../audit/recorder';
import { Database, idField, nonnegative, parse, serial, storedDecimal } from '../shared';
import { StockService } from '../stock/stock';
import { averageAfterDifference, pieceCostImpact } from './correction-rules';
import { LoadedOrder, minutesField, orderInclude, presentOrder } from './orders';
import { plateCorrection } from './plates';

export const plateFixFields = z.object({
  reason: z.string().trim().min(3, 'Informe o motivo da correção').max(500),
  printMinutes: minutesField.optional(), absorbLoss: z.boolean().optional(),
  items: z.array(z.object({ productId: idField, lost: nonnegative })).max(50).default([]),
  inputs: z.array(z.object({ inputId: idField, used: nonnegative })).max(200).default([]),
});
type PlateFixData = z.infer<typeof plateFixFields>;
type Move = { productId: string; quantity: Prisma.Decimal; kind: MovementKind; unitCost: Prisma.Decimal | null };

const text = (value: Prisma.Decimal | null | undefined) => value?.toFixed() ?? null;

/**
 * An ended plate is corrected while its order prints, with production:operate and a reason. Its original movements stay,
 * and the difference becomes PRODUCTION_ADJUST_IN/OUT, as in the technical correction of a finished order.
 */
@Injectable()
export class PlateCorrectionService {
  constructor(@Inject(Database) private db: Database, @Inject(StockService) private stock: StockService) {}

  private async plan(tx: Prisma.TransactionClient, id: string, position: number, data: PlateFixData) {
    const order = await tx.productionOrder.findUnique({ where: { id }, include: orderInclude });
    if (!order) throw new NotFoundException('Ordem de produção não encontrada.');
    auditContext({ Ordem: order.number, Placa: position });
    const ids = [...new Set([...order.slots.flatMap(slot => slot.inputs.map(row => row.inputId)), ...order.items.map(item => item.productId)])];
    const products = new Map((await tx.product.findMany({ where: { id: { in: ids } } })).map(product => [product.id, product]));
    const energyRate = (await tx.productionSettings.findUniqueOrThrow({ where: { id: 'default' } })).energyRate;
    const fix = plateCorrection(order, position, data, new Map([...products].map(([key, product]) => [key, product.currentCost])), energyRate);
    const moves: Move[] = [];
    for (const line of fix.lines) {
      if (line.extra.gt(0)) moves.push({ productId: line.inputId, quantity: line.extra.neg(), kind: 'PRODUCTION_ADJUST_OUT', unitCost: products.get(line.inputId)!.currentCost });
      if (line.extra.lt(0)) moves.push({ productId: line.inputId, quantity: line.extra.neg(), kind: 'PRODUCTION_ADJUST_IN', unitCost: line.frozen });
    }
    for (const item of fix.items) {
      const piece = fix.slot.items.find(row => row.productId === item.productId)!;
      const difference = item.good.minus(piece.quantity.minus(piece.lost!));
      if (difference.gt(0)) moves.push({ productId: item.productId, quantity: difference, kind: 'PRODUCTION_ADJUST_IN', unitCost: item.unitCost });
      if (difference.lt(0)) moves.push({ productId: item.productId, quantity: difference, kind: 'PRODUCTION_ADJUST_OUT', unitCost: products.get(item.productId)!.currentCost });
    }
    const sku = (productId: string) => products.get(productId)!.sku;
    const before = this.snapshot(fix.slot.printMinutes, fix.slot.absorbLoss, fix.slot.machineCost,
      fix.slot.items.map(row => ({ productId: row.productId, good: row.quantity.minus(row.lost!), lost: row.lost!, unitCost: row.unitCost })),
      fix.lines.map(line => ({ inputId: line.inputId, used: line.before })), sku);
    const after = this.snapshot(fix.printMinutes, fix.absorbLoss, fix.machineCost, fix.items, fix.lines.map(line => ({ inputId: line.inputId, used: line.target })), sku);
    if (JSON.stringify(before) === JSON.stringify(after)) throw new BadRequestException('Nenhuma alteração para corrigir.');
    return { order, fix, moves, products, before, after };
  }

  private snapshot(printMinutes: number | null, absorbLoss: boolean, machineCost: Prisma.Decimal | null,
    items: { productId: string; good: Prisma.Decimal; lost: Prisma.Decimal; unitCost: Prisma.Decimal | null }[],
    inputs: { inputId: string; used: Prisma.Decimal }[], sku: (id: string) => string) {
    return {
      technical: {
        'Tempo cobrado (min)': printMinutes, 'Perda nas peças boas': absorbLoss ? 'Sim' : 'Não',
        'Peças': items.map(item => sku(item.productId) + ': ' + item.good.toFixed() + ' boas, ' + item.lost.toFixed() + ' perdidas').sort(),
        Consumo: inputs.map(input => sku(input.inputId) + ': ' + input.used.toFixed()).sort(),
      },
      costs: {
        'Custo da máquina': text(machineCost),
        'Custo por peça': items.map(item => sku(item.productId) + ': ' + (text(item.unitCost) ?? '—')).sort(),
      },
    };
  }

  preview(id: string, position: number, data: PlateFixData, seeCosts: boolean) {
    return serial(this.db, async tx => {
      const plan = await this.plan(tx, id, position, data);
      const visible = (snapshot: typeof plan.before) => seeCosts ? { ...snapshot.technical, ...snapshot.costs } : snapshot.technical;
      return {
        before: visible(plan.before), after: visible(plan.after),
        moves: plan.moves.map(row => {
          const product = plan.products.get(row.productId)!;
          return { productId: row.productId, sku: product.sku, name: product.name, kind: row.kind, quantity: row.quantity, ...(seeCosts ? { unitCost: row.unitCost } : {}) };
        }),
      };
    });
  }

  correct(id: string, position: number, data: PlateFixData, userId: string, seeCosts: boolean) {
    return serial(this.db, async tx => {
      const { order, fix, moves, before, after } = await this.plan(tx, id, position, data);
      auditContext({ Motivo: data.reason });
      for (const line of fix.lines) {
        for (const [index, row] of line.rows.entries()) {
          await tx.productionSlotInput.update({
            where: { slotId_productId_inputId: { slotId: fix.slot.id, productId: row.productId, inputId: row.inputId } },
            data: { used: line.split[index], unitCost: line.unitCost },
          });
        }
      }
      await tx.productionSlot.update({ where: { id: fix.slot.id }, data: { printMinutes: fix.printMinutes, machineCost: fix.machineCost, absorbLoss: fix.absorbLoss } });
      for (const item of fix.items) {
        await tx.productionSlotItem.update({
          where: { slotId_productId: { slotId: fix.slot.id, productId: item.productId } },
          data: { lost: item.lost, unitCost: item.unitCost, totalCost: item.totalCost, lossCost: item.lossCost, expenseCost: item.expenseCost },
        });
      }
      const label = 'Correção da placa ' + position + ' da ordem #' + order.number;
      for (const row of moves) {
        const product = await tx.product.findUniqueOrThrow({ where: { id: row.productId } });
        await this.stock.record(tx, product, row.quantity, row.kind, userId, label, row.unitCost, undefined, order.id);
      }
      // The good pieces wait in stock for the order, so a change in their cost reaches the average in full.
      for (const item of fix.items) {
        const piece = fix.slot.items.find(row => row.productId === item.productId)!;
        const goodBefore = piece.quantity.minus(piece.lost!);
        const impact = pieceCostImpact({ goodBefore, goodAfter: item.good, costBefore: piece.unitCost, costAfter: item.unitCost, inStock: goodBefore });
        if (impact.inStock.eq(0)) continue;
        const product = await tx.product.findUniqueOrThrow({ where: { id: item.productId } });
        const average = averageAfterDifference(product.quantity, product.currentCost, impact.inStock);
        if (average?.lt(0)) throw new ConflictException('A correção deixaria negativo o custo médio de ' + product.sku + '.');
        const stored = average && storedDecimal(average);
        await tx.product.update({ where: { id: product.id }, data: { currentCost: stored, revision: { increment: 1 } } });
        auditChange({ [product.sku + ' · custo médio']: product.currentCost }, { [product.sku + ' · custo médio']: stored });
      }
      auditChange({ ...before.technical, ...before.costs }, { ...after.technical, ...after.costs });
      return presentOrder(await tx.productionOrder.findUniqueOrThrow({ where: { id }, include: orderInclude }) as LoadedOrder, seeCosts);
    });
  }
}

const seesCosts = (request: Authenticated) => canAccess(request.identity.permissions, 'stock:view');
const positionField = z.coerce.number().int().min(1).max(20);

@Controller('production/orders')
export class PlateCorrectionController {
  constructor(@Inject(PlateCorrectionService) private plates: PlateCorrectionService) {}

  @Require('production:operate')
  @Audit(false)
  @Post(':id/slots/:position/correction/preview')
  @HttpCode(200)
  preview(@Req() request: Authenticated, @Param('id') id: string, @Param('position') position: string, @Body() body: unknown) {
    return this.plates.preview(parse(idField, id), parse(positionField, position), parse(plateFixFields, body), seesCosts(request));
  }

  @Require('production:operate')
  @Audit('Corrigir placa terminada')
  @Post(':id/slots/:position/correction')
  @HttpCode(200)
  correct(@Req() request: Authenticated, @Param('id') id: string, @Param('position') position: string, @Body() body: unknown) {
    return this.plates.correct(parse(idField, id), parse(positionField, position), parse(plateFixFields, body), request.identity.id, seesCosts(request));
  }
}
