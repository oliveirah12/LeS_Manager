import { BadRequestException, ConflictException, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { storedDecimal } from '../shared';
import { productionCosting, sumValues } from '../stock/cost';
import { suggestedExpense } from './expenses';
import type { LoadedOrder } from './orders';
import { machineCostOf } from './slots';

/*
 * Ending one plate: its pieces, losses, inputs and machine time are counted on their own, and its good pieces enter stock.
 * The plates of an order share its plan without rounding drift: each one takes what the plan reaches with its pieces
 * minus what the plates ended before already took, so the last plate always closes the plan exactly.
 */

type Slot = LoadedOrder['slots'][number];
const zero = new Prisma.Decimal(0);
const round = (value: Prisma.Decimal) => value.toDecimalPlaces(12);
const elapsedMinutes = (start: Date, end: Date) => Math.max(1, Math.round((end.getTime() - start.getTime()) / 60000));

export type PlateFinish = {
  finishedAt: Date; printMinutes?: number; absorbLoss: boolean; shipOut: boolean;
  items: { productId: string; lost: Prisma.Decimal }[]; inputs: { inputId: string; used: Prisma.Decimal }[];
};

/** Pieces of a product on every plate. It passes the order's quantity when lost pieces are reprinted. */
export const platePieces = (order: LoadedOrder, productId: string) =>
  sumValues(order.slots.flatMap(slot => slot.items.filter(item => item.productId === productId).map(item => item.quantity)));

/** Pieces of a product on the plates already ended, other than `except`. */
const endedPieces = (order: LoadedOrder, productId: string, except?: string) => sumValues(order.slots
  .filter(slot => slot.finishedAt && slot.id !== except)
  .flatMap(slot => slot.items.filter(item => item.productId === productId).map(item => item.quantity)));

/** The share of the order's plan a plate consumes, line by line, in each input's base unit. */
export function plateShares(order: LoadedOrder, slot: Slot) {
  return slot.items.flatMap(piece => {
    const item = order.items.find(row => row.productId === piece.productId)!;
    const reach = endedPieces(order, piece.productId, slot.id).plus(piece.quantity);
    const pieces = platePieces(order, piece.productId);
    return item.consumption.map(row => ({
      productId: row.productId, inputId: row.inputId, familyId: row.input.unit.familyId, unitCost: row.input.currentCost,
      unitExpense: row.input.lastPurchaseExpense, planned: round(row.planned.times(reach).div(pieces)).minus(row.released),
    }));
  });
}

/** Everything ending a plate decides, shared by the preview and the real finish so both show the same numbers. */
export function plateClosing(order: LoadedOrder, position: number, energyRate: Prisma.Decimal, data: PlateFinish) {
  if (order.status !== 'PRINTING') throw new ConflictException('Só uma ordem em impressão tem placas para terminar.');
  const slot = order.slots.find(row => row.position === position);
  if (!slot) throw new NotFoundException('Placa não encontrada.');
  if (!slot.startedAt || slot.finishedAt) throw new ConflictException('Esta placa não está imprimindo.');
  if (data.finishedAt <= slot.startedAt) throw new BadRequestException('O término precisa ser depois do início.');
  const last = order.slots.every(row => row.id === slot.id || row.finishedAt);
  if (data.shipOut && !last) throw new BadRequestException('A saída direta acontece com a última placa, quando a ordem termina.');
  if (data.items.some(row => !slot.items.some(item => item.productId === row.productId))) throw new BadRequestException('Produto fora desta placa.');
  const items = slot.items.map(piece => {
    const lost = storedDecimal(data.items.find(row => row.productId === piece.productId)?.lost ?? zero);
    if (lost.gt(piece.quantity)) {
      throw new BadRequestException('A perda de ' + order.items.find(row => row.productId === piece.productId)!.product.sku + ' passa das peças desta placa.');
    }
    return { productId: piece.productId, planned: piece.quantity, lost };
  });
  const rows = plateShares(order, slot);
  const planned = new Map<string, Prisma.Decimal>();
  for (const row of rows) planned.set(row.inputId, (planned.get(row.inputId) ?? zero).plus(row.planned));
  if (data.inputs.some(row => !planned.has(row.inputId))) throw new BadRequestException('Insumo fora desta placa.');
  const used = new Map([...planned].map(([inputId, amount]) => [inputId, storedDecimal(data.inputs.find(row => row.inputId === inputId)?.used ?? amount)]));
  const printMinutes = data.printMinutes ?? elapsedMinutes(slot.startedAt, data.finishedAt);
  const machineCost = machineCostOf(slot.printer, energyRate, printMinutes);
  // An input expense nobody typed follows this plate's consumption. A typed or manual one is shared by the pieces each plate prints.
  const total = sumValues(order.items.map(item => platePieces(order, item.productId)));
  const before = sumValues(order.items.map(item => endedPieces(order, item.productId, slot.id)));
  const after = before.plus(sumValues(items.map(item => item.planned)));
  const pieceShare = (value: Prisma.Decimal) => round(value.times(after).div(total)).minus(round(value.times(before).div(total)));
  const expenses = order.expenses.map(row => {
    if (row.source !== 'INPUT' || row.edited) return { inputId: row.inputId, value: pieceShare(row.value) };
    const amount = used.get(row.inputId!);
    const unitExpense = rows.find(line => line.inputId === row.inputId)?.unitExpense ?? null;
    return { inputId: row.inputId, value: amount ? suggestedExpense({ unitExpense, quantity: amount }) : zero };
  });
  // Plates ended before plates had pieces froze their time but charged no piece, so the plate holding the pieces takes it.
  const uncharged = items.length ? order.slots
    .filter(row => row.finishedAt && row.id !== slot.id && !row.items.some(item => item.lost !== null)).map(row => row.machineCost ?? zero) : [];
  const charged = round(sumValues([machineCost, ...uncharged]));
  const costing = productionCosting({ items, rows, used, machineCost: charged, absorbLoss: data.absorbLoss, expenses });
  return { slot, last, printMinutes, machineCost, used, rows, costing, absorbLoss: data.absorbLoss };
}
export type PlateClosing = ReturnType<typeof plateClosing>;

/**
 * The order's totals when its last plate ends: the plates ended before, as frozen then, plus this one. Each product's
 * unit cost is the average its good pieces entered stock at. Plates ended before plates had pieces counted nothing.
 */
type PieceCost = { good: Prisma.Decimal; lost: Prisma.Decimal; unitCost: Prisma.Decimal | null; totalCost: Prisma.Decimal; lossCost: Prisma.Decimal; expenseCost: Prisma.Decimal };

/** What the ended plates froze for a product, one row per plate. Plates ended before plates had pieces counted nothing. */
const endedPieceCosts = (order: LoadedOrder, productId: string, except?: string): PieceCost[] => order.slots
  .filter(slot => slot.finishedAt && slot.id !== except)
  .flatMap(slot => slot.items.filter(row => row.productId === productId && row.lost !== null).map(row => ({
    good: row.quantity.minus(row.lost!), lost: row.lost!, unitCost: row.unitCost, totalCost: row.totalCost!, lossCost: row.lossCost!, expenseCost: row.expenseCost!,
  })));

/** A product's total over its plates. The unit cost is the average its good pieces entered stock at. */
function summedPieces(productId: string, planned: Prisma.Decimal, pieces: PieceCost[]) {
  const good = sumValues(pieces.map(row => row.good));
  return {
    productId, planned, good, lost: sumValues(pieces.map(row => row.lost)),
    unitCost: good.gt(0) ? round(sumValues(pieces.map(row => row.unitCost ? row.unitCost.times(row.good) : zero)).div(good)) : null,
    totalCost: sumValues(pieces.map(row => row.totalCost)), lossCost: sumValues(pieces.map(row => row.lossCost)), expenseCost: sumValues(pieces.map(row => row.expenseCost)),
  };
}

/** The products some ended plate counted, as a canceled order keeps them. */
export const endedItems = (order: LoadedOrder) => order.items
  .map(item => ({ item, pieces: endedPieceCosts(order, item.productId) })).filter(row => row.pieces.length)
  .map(({ item, pieces }) => summedPieces(item.productId, item.planned, pieces));

export function orderClosing(order: LoadedOrder, plate: PlateClosing) {
  const ended = order.slots.filter(slot => slot.finishedAt && slot.id !== plate.slot.id);
  const items = order.items.map(item => summedPieces(item.productId, item.planned, [
    ...endedPieceCosts(order, item.productId, plate.slot.id), ...plate.costing.items.filter(row => row.productId === item.productId),
  ]));
  const lines = order.items.flatMap(item => item.consumption).map(line => {
    const uses = [
      ...ended.flatMap(slot => slot.inputs.filter(row => row.productId === line.productId && row.inputId === line.inputId)),
      ...plate.costing.rows.filter(row => row.productId === line.productId && row.inputId === line.inputId),
    ];
    const used = sumValues(uses.map(row => row.used));
    const paid = sumValues(uses.map(row => row.used.times(row.unitCost ?? 0)));
    return { productId: line.productId, inputId: line.inputId, used, unitCost: used.gt(0) ? round(paid.div(used)) : line.input.currentCost };
  });
  const minutes = [...ended.map(slot => slot.printMinutes ?? 0), plate.printMinutes];
  return {
    items, lines, printMinutes: minutes.reduce((sum, value) => sum + value, 0),
    machineCost: round(sumValues([...ended.map(slot => slot.machineCost ?? zero), plate.machineCost])),
    totalCost: sumValues(items.map(item => item.totalCost)), lossCost: sumValues(items.map(item => item.lossCost)),
    expenseCost: sumValues(items.map(item => item.expenseCost)),
    absorbLoss: plate.absorbLoss || ended.some(slot => slot.absorbLoss),
  };
}

/**
 * Reprinting lost pieces. Only what the ended plates lost and no plate reprints yet can return, and each line of the plan
 * grows by the same rate per piece it already had, so the new pieces reserve their inputs like any other.
 */
export function replacement(order: LoadedOrder, productId: string, quantity: Prisma.Decimal) {
  if (order.status !== 'PRINTING') throw new ConflictException('Só uma ordem em impressão repõe peças.');
  const item = order.items.find(row => row.productId === productId);
  if (!item) throw new NotFoundException('Produto fora da ordem.');
  const pieces = platePieces(order, productId);
  const lost = sumValues(order.slots.flatMap(slot => slot.items.filter(row => row.productId === productId && row.lost !== null).map(row => row.lost!)));
  const open = lost.minus(pieces.minus(item.planned));
  if (quantity.gt(open)) {
    throw new BadRequestException(open.gt(0) ? 'Dá para repor até ' + open.toFixed() + ' de ' + item.product.sku + ', o que foi perdido e ainda não voltou para uma placa.'
      : 'Nenhuma peça perdida de ' + item.product.sku + ' espera reposição.');
  }
  return item.consumption.map(row => ({
    inputId: row.inputId, sku: row.input.sku, amount: round(row.planned.times(pieces.plus(quantity)).div(pieces)).minus(row.planned),
  }));
}
