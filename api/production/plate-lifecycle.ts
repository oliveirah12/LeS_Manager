import {
  BadRequestException, Body, ConflictException, Controller, Delete, ForbiddenException, HttpCode, Inject, Injectable, NotFoundException, Param, Post, Req,
} from '@nestjs/common';
import { LostDisposition, Prisma } from '@prisma/client';
import { z } from 'zod';
import { Authenticated, Require } from '../access/access';
import { canAccess } from '../access/security';
import { Audit, auditChange } from '../audit/recorder';
import { Database, idField, nameField, nonnegative, parse, serial, skuField, storedDecimal, symbolOf } from '../shared';
import { StockService } from '../stock/stock';
import { resolveExpenses } from './expenses';
import {
  dispositionNames, heldInputs, lastOpenPlate, LoadedOrder, minutesField, orderFee, orderInclude, orderInputs, plateStatus, plateStatusNames,
  presentOrder, ProductionOrderService, requireSaleShipment, seesCosts, skuOf, soldPieces, statusNames, stockPiecesCost,
} from './orders';
import { orderClosing, plateClosing, PlateClosing, PlateFinish, replacementPlate, reuseTargetBlock, stockExtras } from './plates';
import { chargedValue, orderSale, saleResult } from './sale';
import { overlaps } from './schedule';
import { withLoss } from './slots';
import { settleSale } from '../sales/delivery';

/*
 * The life of an order's plates: scheduled on a printer, started with the real start, ended with its pieces and consumption,
 * reprinted when pieces are missing, or dismissed while pending. The pure rules live in plates.ts and slots.ts.
 */

const zero = new Prisma.Decimal(0);
const dateField = z.iso.datetime().transform(value => new Date(value));
const positionField = z.coerce.number().int().min(1).max(99);
/** Without a plate, the first one not started yet starts. The real start is typed, apart from the schedule. */
const startFields = z.object({ startedAt: dateField.optional(), position: positionField.optional() });
/** A start books the printer; null takes the plate back to pending. */
const scheduleFields = z.object({ plannedStart: dateField.nullable(), printerId: idField.optional(), minutes: minutesField.optional() });
export const finishFields = z.object({
  finishedAt: dateField, printMinutes: minutesField.optional(), absorbLoss: z.boolean().default(false), shipOut: z.boolean().default(false),
  /** Missing pieces go to a new pending plate unless the person dismisses it; then the order may end short. */
  replace: z.boolean().default(true),
  /** Per product: the pieces that came off the plate, the approved ones and what happens to the lost ones. */
  items: z.array(z.object({
    productId: idField, produced: nonnegative.optional(), approved: nonnegative.optional(), lost: nonnegative.optional(),
    disposition: z.enum(LostDisposition).optional(), reuseProductId: idField.nullable().optional(),
    /** A product created by the finish to receive the reused pieces, with the unit and type of the piece. Needs catalog:operate. */
    reuseProduct: z.object({ sku: skuField, name: nameField }).nullable().optional(),
  })).max(50).default([]),
  inputs: z.array(z.object({ inputId: idField, used: nonnegative })).max(200).default([]),
});
type Finish = z.infer<typeof finishFields>;

@Injectable()
export class PlateLifecycleService {
  constructor(
    @Inject(Database) private db: Database, @Inject(StockService) private stock: StockService, @Inject(ProductionOrderService) private orders: ProductionOrderService,
  ) {}

  private present(tx: Prisma.TransactionClient, id: string, seeCosts: boolean) {
    return tx.productionOrder.findUniqueOrThrow({ where: { id }, include: orderInclude }).then(order => presentOrder(order, seeCosts));
  }

  /**
   * Schedules one plate on a day, time and printer, or takes it back to pending. Only scheduled plates hold their printer,
   * so the time must be free of the other orders and of this order's own plates.
   */
  schedule(id: string, position: number, data: z.infer<typeof scheduleFields>, seeCosts: boolean) {
    return serial(this.db, async tx => {
      const order = await this.orders.load(tx, id);
      if (order.status !== 'PLANNED' && order.status !== 'PRINTING') throw new ConflictException('Só uma ordem planejada ou em impressão agenda placas.');
      const slot = order.slots.find(row => row.position === position);
      if (!slot) throw new NotFoundException('Placa não encontrada.');
      if (slot.startedAt) throw new ConflictException('Esta placa já começou.');
      const printerId = data.printerId ?? slot.printerId;
      const minutes = data.minutes ?? slot.minutes;
      const printer = await tx.printer.findUnique({ where: { id: printerId } });
      if (!printer || (!printer.active && printerId !== slot.printerId)) throw new ConflictException('Escolha uma impressora ativa.');
      const expectedEnd = data.plannedStart && new Date(data.plannedStart.getTime() + minutes * 60000);
      if (data.plannedStart && expectedEnd) {
        const period = { start: data.plannedStart, end: expectedEnd };
        const sibling = order.slots.find(row => row.id !== slot.id && row.printerId === printerId && !row.finishedAt && (row.startedAt ?? row.plannedStart) && row.expectedEnd
          && overlaps(period, { start: (row.startedAt ?? row.plannedStart)!, end: row.expectedEnd }));
        if (sibling) throw new ConflictException('A placa ' + sibling.position + ' desta ordem ocupa a impressora nesse horário.');
        await this.orders.requireFreeSlot(tx, printerId, data.plannedStart, minutes, id);
      }
      await tx.productionSlot.update({ where: { id: slot.id }, data: { printerId, minutes, plannedStart: data.plannedStart, expectedEnd } });
      if (order.slots[0].id === slot.id) await tx.productionOrder.update({ where: { id }, data: { printerId } });
      await this.orders.refreshDates(tx, id);
      const name = 'Placa ' + slot.position;
      auditChange(
        { [name]: plateStatusNames[plateStatus(slot)], 'Início agendado': slot.plannedStart?.toISOString() ?? null, Impressora: slot.printer.name, 'Tempo (min)': slot.minutes },
        { [name]: data.plannedStart ? plateStatusNames.SCHEDULED : plateStatusNames.PENDING, 'Início agendado': data.plannedStart?.toISOString() ?? null, Impressora: printer.name, 'Tempo (min)': minutes },
      );
      return this.present(tx, id, seeCosts);
    });
  }

  /**
   * Only a running plate holds its inputs, so starting one checks the free balance for what it adds to the reservation: its
   * own consumption and, on the order's first plate, the extras of the products. A pending plate, even a reprint, holds nothing.
   */
  private async requireInputs(tx: Prisma.TransactionClient, order: LoadedOrder, slotId: string) {
    const before = order.status === 'PRINTING' ? heldInputs(order) : new Map<string, Prisma.Decimal>();
    const after = heldInputs(order, slot => slot.startedAt !== null || slot.id === slotId);
    const symbols = new Map(orderInputs(order).map(input => [input.inputId, input.symbol]));
    for (const [inputId, amount] of after) {
      const needed = amount.minus(before.get(inputId) ?? zero);
      if (!needed.gt(0)) continue;
      const product = await tx.product.findUniqueOrThrow({ where: { id: inputId } });
      if (!product.active) throw new ConflictException('O insumo ' + product.sku + ' está inativo. Troque o consumo da placa antes de iniciá-la.');
      const free = product.quantity.minus(await this.stock.reservedBalance(tx, product.id));
      if (free.lt(needed)) {
        throw new ConflictException('Saldo insuficiente de ' + product.sku + ' para esta placa: faltam ' + needed.minus(free).toFixed() + ' ' + (symbols.get(inputId) ?? '') + '.');
      }
    }
  }

  /** Starting a plate takes the real start typed by the person, whatever the schedule said, and reserves what the plate takes. */
  start(id: string, data: z.infer<typeof startFields>, seeCosts: boolean) {
    return serial(this.db, async tx => {
      const order = await this.orders.load(tx, id);
      if (order.status !== 'PLANNED' && order.status !== 'PRINTING') throw new ConflictException('Só uma ordem planejada ou em impressão pode iniciar uma placa.');
      const slot = data.position === undefined ? order.slots.find(row => !row.startedAt) : order.slots.find(row => row.position === data.position);
      if (!slot) throw new NotFoundException('Placa não encontrada.');
      if (slot.startedAt) throw new ConflictException('Esta placa já foi iniciada.');
      if (!slot.printer.active) throw new ConflictException('A impressora desta placa está inativa.');
      await this.requireInputs(tx, order, slot.id);
      const startedAt = data.startedAt ?? new Date();
      const expectedEnd = new Date(startedAt.getTime() + slot.minutes * 60000);
      await tx.productionSlot.update({ where: { id: slot.id }, data: { startedAt, expectedEnd } });
      const plate = order.slots.length > 1 ? 'Placa ' + slot.position : null;
      auditChange(
        { ...(order.status === 'PLANNED' ? { 'Situação': statusNames.PLANNED } : {}), ...(plate ? { [plate]: plateStatusNames[plateStatus(slot)] } : {}) },
        { ...(order.status === 'PLANNED' ? { 'Situação': statusNames.PRINTING } : {}), ...(plate ? { [plate]: plateStatusNames.PRINTING } : {}), 'Início real': startedAt.toISOString() },
      );
      await tx.productionOrder.update({
        where: { id }, data: { status: 'PRINTING', startedAt: order.startedAt && order.startedAt < startedAt ? order.startedAt : startedAt },
      });
      await this.orders.refreshDates(tx, id);
      return this.present(tx, id, seeCosts);
    });
  }

  /**
   * The products that receive reused pieces: an existing one must be active, manufactured, of the piece's unit family and no input
   * of the order. With \`create\`, a product typed on the spot is created with the piece's unit and type, so the finish saves both.
   */
  private async reuseTargets(tx: Prisma.TransactionClient, order: LoadedOrder, closing: PlateClosing, data: Finish, create: boolean) {
    const inputIds = order.items.flatMap(item => item.consumption.map(row => row.inputId));
    const items = [...data.items];
    const created: string[] = [];
    for (const item of closing.costing.items.filter(row => row.disposition === 'REUSE' && row.lost.gt(0))) {
      const index = items.findIndex(row => row.productId === item.productId);
      const typed = items[index];
      const line = order.items.find(row => row.productId === item.productId)!;
      const piece = { id: line.productId, sku: line.product.sku, familyId: line.product.unit.familyId };
      if (typed.reuseProductId) {
        const target = await tx.product.findUnique({ where: { id: typed.reuseProductId }, include: { type: true, unit: true } });
        if (!target) throw new NotFoundException('Produto do reaproveitamento não encontrado.');
        const block = reuseTargetBlock(piece, { ...target, isManufactured: target.type.isManufactured, familyId: target.unit.familyId }, inputIds);
        if (block) throw new ConflictException(block);
      } else if (typed.reuseProduct && create) {
        if (await tx.product.findUnique({ where: { sku: typed.reuseProduct.sku } })) throw new ConflictException('Já existe um produto com o SKU ' + typed.reuseProduct.sku + '.');
        const origin = await tx.product.findUniqueOrThrow({ where: { id: line.productId } });
        const product = await tx.product.create({ data: { sku: typed.reuseProduct.sku, name: typed.reuseProduct.name, unitId: origin.unitId, typeId: origin.typeId } });
        created.push(product.sku + ' · ' + product.name);
        items[index] = { ...typed, reuseProductId: product.id, reuseProduct: null };
      }
    }
    return { data: { ...data, items }, created };
  }

  /**
   * Ending a plate counts its own pieces, losses and consumption: its inputs leave stock and its reservation, its approved pieces
   * enter stock at the plate's cost, held for the order, and reused pieces enter the chosen product. Missing pieces go to a new
   * pending plate unless the person dismisses it. When no plate is left open, the order ends with the sum of every plate.
   */
  finish(id: string, position: number | null, typed: Finish, userId: string, seeCosts: boolean) {
    return serial(this.db, async tx => {
      const order = await this.orders.load(tx, id);
      const energyRate = await this.orders.energyRate(tx);
      const at = position ?? lastOpenPlate(order);
      const { data, created } = await this.reuseTargets(tx, order, plateClosing(order, at, energyRate, typed as PlateFinish), typed, true);
      const plate = plateClosing(order, at, energyRate, data as PlateFinish);
      const { slot, costing } = plate;
      const reason = 'Ordem de produção #' + order.number + (order.slots.length > 1 ? ' · placa ' + slot.position : '');
      for (const [inputId, amount] of plate.used) {
        if (!amount.gt(0)) continue;
        const product = await tx.product.findUniqueOrThrow({ where: { id: inputId } });
        await this.stock.record(tx, product, amount.neg(), 'PRODUCTION_OUT', userId, reason, product.currentCost, undefined, id);
      }
      for (const row of costing.rows) {
        await tx.productionConsumption.update({
          where: { orderId_productId_inputId: { orderId: id, productId: row.productId, inputId: row.inputId } }, data: { released: { increment: row.planned } },
        });
      }
      // The plate now keeps what it really took.
      await tx.productionSlotInput.deleteMany({ where: { slotId: slot.id } });
      await tx.productionSlotInput.createMany({ data: costing.rows.map(row => ({
        slotId: slot.id, productId: row.productId, inputId: row.inputId, planned: row.planned, used: row.used, unitCost: row.unitCost,
      })) });
      await tx.productionSlot.update({
        where: { id: slot.id }, data: { finishedAt: data.finishedAt, printMinutes: plate.printMinutes, machineCost: plate.machineCost, absorbLoss: data.absorbLoss },
      });
      const targets = new Map<string, string>();
      for (const item of costing.items) {
        await tx.productionSlotItem.update({
          where: { slotId_productId: { slotId: slot.id, productId: item.productId } },
          data: {
            produced: item.produced, lost: item.lost, lostDisposition: item.disposition, reuseProductId: item.reuseProductId,
            unitCost: item.unitCost, totalCost: item.totalCost, lossCost: item.lossCost, expenseCost: item.expenseCost,
          },
        });
        if (item.good.gt(0)) {
          const product = await tx.product.findUniqueOrThrow({ where: { id: item.productId } });
          await this.stock.record(tx, product, item.good, 'PRODUCTION_IN', userId, reason, item.unitCost, undefined, id);
        }
        if (item.reuseProductId && item.lost.gt(0)) {
          const target = await tx.product.findUniqueOrThrow({ where: { id: item.reuseProductId } });
          targets.set(item.productId, target.sku);
          await this.stock.record(tx, target, item.lost, 'PRODUCTION_IN', userId, reason + ' · reaproveitamento de ' + skuOf(order, item.productId), item.fullUnitCost, undefined, id);
        }
      }
      const added = plate.replace ? await this.addReplacement(tx, order, slot, plate.missing) : null;
      const name = order.slots.length > 1 ? 'Placa ' + slot.position : 'Impressão';
      const short = plate.missing.map(row => skuOf(order, row.productId) + ' × ' + row.quantity.toFixed()).join(', ');
      const ended = {
        [name]: plateStatusNames.DONE, 'Término real': data.finishedAt.toISOString(), 'Tempo (min)': plate.printMinutes, 'Custo da placa': costing.totalCost.toFixed(),
        'Peças produzidas': costing.items.map(item => skuOf(order, item.productId) + ' × ' + item.produced.toFixed()).sort(),
        'Peças aprovadas': costing.items.map(item => skuOf(order, item.productId) + ' × ' + item.good.toFixed()).sort(),
        'Peças perdidas': costing.items.filter(item => item.lost.gt(0)).map(item => skuOf(order, item.productId) + ' × ' + item.lost.toFixed()
          + ' · ' + dispositionNames[item.disposition!] + (targets.has(item.productId) ? ' em ' + targets.get(item.productId) : '')).sort(),
        ...(created.length ? { 'Produto criado para o reaproveitamento': created } : {}),
        Consumo: [...plate.used].map(([inputId, amount]) => skuOf(order, inputId) + ' × ' + amount.toFixed()).sort(),
        'Perda nas peças boas': data.absorbLoss ? 'Sim' : 'Não',
        ...(added ? { 'Nova placa': 'Placa ' + added.position + ' · ' + short } : {}),
        ...(plate.missing.length && !added ? { 'Peças em falta': short + ' (sem reposição)' } : {}),
      };
      if (!plate.last) {
        auditChange({ [name]: plateStatusNames.PRINTING }, ended);
        return this.present(tx, id, seeCosts);
      }
      return this.conclude(tx, order, plate, data, userId, seeCosts, ended);
    });
  }

  /**
   * The pending plate that reprints the missing pieces. Its consumption grows the plan, but it holds nothing until it starts,
   * when the start checks the balance and the inputs like any other plate.
   */
  private async addReplacement(tx: Prisma.TransactionClient, order: LoadedOrder, slot: LoadedOrder['slots'][number], missing: { productId: string; quantity: Prisma.Decimal }[]) {
    const plan = replacementPlate(slot, missing);
    const position = Math.max(...order.slots.map(row => row.position)) + 1;
    if (position > 99) throw new ConflictException('A ordem chegou ao máximo de placas. Termine a placa sem criar a reposição.');
    await tx.productionSlot.create({
      data: {
        orderId: order.id, position, printerId: plan.printerId, minutes: plan.minutes, lossPercent: plan.lossPercent, replacesId: slot.id,
        items: { create: plan.items.map(row => ({ productId: row.productId, quantity: storedDecimal(row.quantity) })) },
        inputs: { create: plan.inputs.map(row => ({ productId: row.productId, inputId: row.inputId, planned: row.planned })) },
      },
    });
    for (const row of plan.inputs) {
      const amount = withLoss(row.planned, plan.lossPercent);
      await tx.productionConsumption.upsert({
        where: { orderId_productId_inputId: { orderId: order.id, productId: row.productId, inputId: row.inputId } },
        create: { orderId: order.id, productId: row.productId, inputId: row.inputId, planned: amount }, update: { planned: { increment: amount } },
      });
    }
    await this.orders.refreshDates(tx, order.id);
    return { position };
  }

  /**
   * A pending or scheduled plate that will not print is dismissed, and its consumption leaves the plan. The pieces it would print
   * stay missing, shown as a shortfall. Without another open plate, the order ends with what its plates made.
   */
  remove(id: string, position: number, userId: string, seeCosts: boolean) {
    return serial(this.db, async tx => {
      const order = await this.orders.load(tx, id);
      if (order.status !== 'PRINTING') throw new ConflictException('Só uma ordem em impressão exclui placas. Uma ordem planejada muda as placas pela edição.');
      const slot = order.slots.find(row => row.position === position);
      if (!slot) throw new NotFoundException('Placa não encontrada.');
      if (slot.startedAt) throw new ConflictException('Só uma placa pendente ou agendada pode ser excluída.');
      for (const row of slot.inputs) {
        const line = order.items.flatMap(item => item.consumption).find(item => item.productId === row.productId && item.inputId === row.inputId);
        if (!line) continue;
        const planned = Prisma.Decimal.max(line.released, line.planned.minus(withLoss(row.planned, slot.lossPercent)));
        await tx.productionConsumption.update({ where: { orderId_productId_inputId: { orderId: id, productId: row.productId, inputId: row.inputId } }, data: { planned } });
      }
      await tx.productionSlot.delete({ where: { id: slot.id } });
      await this.orders.refreshDates(tx, id);
      const name = 'Placa ' + slot.position;
      const removed = { [name]: plateStatusNames[plateStatus(slot)] + ' · ' + slot.items.map(item => skuOf(order, item.productId) + ' × ' + item.quantity.toFixed()).join(', ') };
      if (order.slots.some(row => row.id !== slot.id && !row.finishedAt)) {
        auditChange(removed, { [name]: 'Excluída' });
        return this.present(tx, id, seeCosts);
      }
      const finishedAt = new Date(Math.max(...order.slots.filter(row => row.finishedAt).map(row => row.finishedAt!.getTime())));
      return this.conclude(tx, await this.orders.load(tx, id), null, { finishedAt, shipOut: false }, userId, seeCosts, { ...removed, [name + ' (excluída)']: 'Sim' });
    });
  }

  /**
   * The last open plate ended or left: the order freezes the sum of its plates, its sale and its expenses. The pieces from
   * stock take their share of the extras now, which goes with them to the sale and never into the produced pieces.
   */
  private async conclude(tx: Prisma.TransactionClient, order: LoadedOrder, plate: PlateClosing | null, data: { finishedAt: Date; shipOut: boolean }, userId: string, seeCosts: boolean, ended: Record<string, unknown>) {
    const id = order.id;
    requireSaleShipment(order, data);
    const extras = stockExtras(order, plate);
    const total = orderClosing(order, plate, extras);
    for (const row of extras) {
      const product = await tx.product.findUniqueOrThrow({ where: { id: row.inputId } });
      await this.stock.record(tx, product, row.quantity.neg(), 'PRODUCTION_OUT', userId, 'Ordem de produção #' + order.number + ' · peças do estoque', product.currentCost, undefined, id);
      await tx.productionConsumption.update({
        where: { orderId_productId_inputId: { orderId: id, productId: row.productId, inputId: row.inputId } }, data: { released: { increment: row.quantity } },
      });
    }
    for (const line of total.lines) {
      await tx.productionConsumption.update({
        where: { orderId_productId_inputId: { orderId: id, productId: line.productId, inputId: line.inputId } }, data: { used: line.used, unitCost: line.unitCost },
      });
    }
    const used = new Map<string, Prisma.Decimal>();
    for (const line of total.lines) used.set(line.inputId, (used.get(line.inputId) ?? zero).plus(line.used));
    const uses = new Map<string, { unitExpense: Prisma.Decimal | null; quantity: Prisma.Decimal }>();
    for (const row of order.items.flatMap(item => item.consumption)) uses.set(row.inputId, { unitExpense: row.input.lastPurchaseExpense, quantity: used.get(row.inputId) ?? row.planned });
    for (const row of resolveExpenses(order.expenses, uses)) {
      await tx.productionExpense.update({ where: { id: row.id }, data: { value: storedDecimal(row.value) } });
    }
    for (const item of total.items) {
      await tx.productionItem.update({
        where: { orderId_productId: { orderId: id, productId: item.productId } },
        data: { good: item.good, lost: item.lost, unitCost: item.unitCost, totalCost: item.totalCost, lossCost: item.lossCost, expenseCost: item.expenseCost },
      });
      // The pieces taken from stock leave with the produced ones; their average, with their share of the extras, is frozen for the sale.
      const line = order.items.find(row => row.productId === item.productId)!;
      const leaving = soldPieces(item.good, line);
      const stocked = await tx.product.findUniqueOrThrow({ where: { id: item.productId } });
      if (line.fromStock.gt(0)) {
        const extra = total.stockCost.get(item.productId) ?? zero;
        const stockUnitCost = stocked.currentCost === null && extra.eq(0) ? null : (stocked.currentCost ?? zero).plus(extra.div(line.fromStock)).toDecimalPlaces(12);
        await tx.productionItem.update({ where: { orderId_productId: { orderId: id, productId: item.productId } }, data: { stockUnitCost } });
      }
      if (!data.shipOut || !leaving.gt(0)) continue;
      await this.stock.record(tx, stocked, leaving.neg(), 'OUT', userId, 'Encomenda · ordem de produção #' + order.number, stocked.currentCost, undefined, id);
    }
    const feePercent = orderFee(order);
    // Only good pieces and the ones from stock can be sold, so a loss or a shortfall lowers the sale of the order.
    const sale = order.sale ? null : orderSale(total.items.map(item => {
      const line = order.items.find(row => row.productId === item.productId)!;
      return { quantity: soldPieces(item.good, line), salePrice: line.salePrice };
    }), order.discountPercent, feePercent, chargedValue(order.expenses));
    const short = total.items.filter(item => item.good.lt(item.planned)).map(item => skuOf(order, item.productId) + ' × ' + item.planned.minus(item.good).toFixed());
    auditChange({ 'Situação': statusNames.PRINTING }, {
      ...ended, 'Situação': statusNames.DONE, 'Custo total': total.totalCost.toFixed(), Despesas: total.expenseCost.toFixed(), 'Custo da perda': total.lossCost.toFixed(),
      ...(short.length ? { 'Produção complementar': short } : {}),
      'Saída direta': data.shipOut ? 'Sim' : 'Não',
      'Venda bruta': sale?.gross.toFixed() ?? null, 'Desconto (%)': order.discountPercent.toFixed(), 'Forma de pagamento': order.paymentMethod?.name ?? null,
      'Taxa (%)': feePercent.toFixed(), 'Venda líquida': sale?.net.toFixed() ?? null,
    });
    const updated = await tx.productionOrder.update({
      where: { id },
      data: {
        status: 'DONE', finishedAt: data.finishedAt, printMinutes: total.printMinutes, absorbLoss: total.absorbLoss, machineCost: total.machineCost,
        energyRate: await this.orders.energyRate(tx), powerWatts: order.printer.powerWatts, hourlyCost: order.printer.hourlyCost,
        totalCost: total.totalCost, lossCost: total.lossCost, expenseCost: total.expenseCost,
        // The sale is frozen with the cost, so a later change in the method or the fee never rewrites this order.
        feePercent, paymentName: order.paymentMethod?.name ?? null, saleGross: sale?.gross ?? null, saleDiscount: sale?.discount ?? null,
        saleTotal: sale?.total ?? null, saleFee: sale?.fee ?? null, saleNet: sale?.net ?? null,
      },
      include: orderInclude,
    });
    await settleSale(tx, this.stock, id, userId);
    return presentOrder(updated, seeCosts);
  }

  /** An operator without stock:view still reviews pieces and time before ending a plate, just without the values. */
  async preview(id: string, position: number | null, data: Finish, seeCosts: boolean) {
    const order = await this.orders.load(this.db, id);
    const energyRate = await this.orders.energyRate(this.db);
    const at = position ?? lastOpenPlate(order);
    // Checks the targets without creating anything: a product typed on the spot only exists once the plate ends.
    await this.reuseTargets(this.db, order, plateClosing(order, at, energyRate, data as PlateFinish), data, false);
    const plate = plateClosing(order, at, energyRate, data as PlateFinish);
    const total = plate.last ? orderClosing(order, plate, stockExtras(order, plate)) : null;
    const named = (productId: string) => {
      const product = order.items.find(row => row.productId === productId)!.product;
      return { sku: product.sku, name: product.name, symbol: symbolOf(product) };
    };
    const feePercent = orderFee(order);
    if (total) requireSaleShipment(order, data);
    const sale = total && !order.sale && orderSale(total.items.map(item => {
      const line = order.items.find(row => row.productId === item.productId)!;
      return { quantity: soldPieces(item.good, line), salePrice: line.salePrice };
    }), order.discountPercent, feePercent, chargedValue(order.expenses));
    const priced = sale && { ...sale, feePercent, paymentName: order.paymentMethod?.name ?? null };
    const pieces = (items: { productId: string; planned: Prisma.Decimal; good: Prisma.Decimal; lost: Prisma.Decimal }[]) =>
      items.map(item => ({ productId: item.productId, planned: item.planned, good: item.good, lost: item.lost, ...named(item.productId) }));
    const missing = plate.missing.map(row => ({ productId: row.productId, quantity: row.quantity, ...named(row.productId) }));
    const common = { position: plate.slot.position, last: plate.last, replace: plate.replace, printMinutes: plate.printMinutes, missing };
    if (!seeCosts) {
      return { ...common, items: pieces(plate.costing.items), sale: priced, order: total && { printMinutes: total.printMinutes, items: pieces(total.items) } };
    }
    return {
      ...common, machineCost: plate.machineCost, expenseCost: plate.costing.expenseCost,
      totalCost: plate.costing.totalCost, lossCost: plate.costing.lossCost, partialCost: plate.costing.partialCost,
      items: plate.costing.items.map(item => ({ ...item, ...named(item.productId) })),
      order: total && {
        printMinutes: total.printMinutes, machineCost: total.machineCost, expenseCost: total.expenseCost, totalCost: total.totalCost, lossCost: total.lossCost,
        items: total.items.map(item => ({ ...item, ...named(item.productId) })),
      },
      sale: priced && { ...priced, ...saleResult(priced, total!.totalCost.plus(stockPiecesCost(order))) },
    };
  }
}

/** Creating a product for the reused pieces is a catalog change, so it also needs catalog:operate. */
function finishData(request: Authenticated, body: unknown) {
  const data = parse(finishFields, body);
  if (data.items.some(item => item.reuseProduct) && !canAccess(request.identity.permissions, 'catalog:operate')) {
    throw new ForbiddenException('Cadastrar um produto para as peças reaproveitadas exige acesso ao cadastro de produtos.');
  }
  if (data.items.some(item => item.reuseProduct && item.reuseProductId)) throw new BadRequestException('Escolha um produto ou cadastre um novo, não os dois.');
  return data;
}

@Controller('production/orders')
export class PlateLifecycleController {
  constructor(@Inject(PlateLifecycleService) private plates: PlateLifecycleService) {}

  @Require('production:operate')
  @Audit('Agendar placa da ordem de produção')
  @Post(':id/slots/:position/schedule')
  @HttpCode(200)
  schedule(@Req() request: Authenticated, @Param('id') id: string, @Param('position') position: string, @Body() body: unknown) {
    return this.plates.schedule(parse(idField, id), parse(positionField, position), parse(scheduleFields, body), seesCosts(request));
  }

  @Require('production:operate')
  @Audit('Excluir placa pendente da ordem de produção')
  @Delete(':id/slots/:position')
  remove(@Req() request: Authenticated, @Param('id') id: string, @Param('position') position: string) {
    return this.plates.remove(parse(idField, id), parse(positionField, position), request.identity.id, seesCosts(request));
  }

  @Require('production:operate')
  @Audit('Iniciar ordem de produção')
  @Post(':id/start')
  @HttpCode(200)
  start(@Req() request: Authenticated, @Param('id') id: string, @Body() body: unknown) {
    return this.plates.start(parse(idField, id), parse(startFields, body), seesCosts(request));
  }

  @Require('production:operate')
  @Audit('Terminar placa da ordem de produção')
  @Post(':id/slots/:position/finish')
  @HttpCode(200)
  finishSlot(@Req() request: Authenticated, @Param('id') id: string, @Param('position') position: string, @Body() body: unknown) {
    return this.plates.finish(parse(idField, id), parse(positionField, position), finishData(request, body), request.identity.id, seesCosts(request));
  }

  @Require('production:operate')
  @Audit(false)
  @Post(':id/slots/:position/preview')
  @HttpCode(200)
  previewSlot(@Req() request: Authenticated, @Param('id') id: string, @Param('position') position: string, @Body() body: unknown) {
    return this.plates.preview(parse(idField, id), parse(positionField, position), finishData(request, body), seesCosts(request));
  }

  @Require('production:operate')
  @Audit(false)
  @Post(':id/preview')
  @HttpCode(200)
  preview(@Req() request: Authenticated, @Param('id') id: string, @Body() body: unknown) {
    return this.plates.preview(parse(idField, id), null, finishData(request, body), seesCosts(request));
  }

  @Require('production:operate')
  @Audit('Concluir ordem de produção')
  @Post(':id/finish')
  @HttpCode(200)
  finish(@Req() request: Authenticated, @Param('id') id: string, @Body() body: unknown) {
    return this.plates.finish(parse(idField, id), null, finishData(request, body), request.identity.id, seesCosts(request));
  }
}
