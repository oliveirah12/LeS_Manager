import { BadRequestException, ConflictException, NotFoundException } from '@nestjs/common';
import { LostDisposition, Prisma } from '@prisma/client';
import { storedDecimal } from '../shared';
import { allocate, productionCosting, sumValues } from '../stock/cost';
import { blendedCost, lossChangeBlock } from './correction-rules';
import { suggestedExpense } from './expenses';
import { productionPart, stockExpenses } from './extras';
import type { LoadedOrder } from './orders';
import { machineCostOf, withLoss } from './slots';

/*
 * Ending one plate: the pieces that came off it, the approved and the lost ones, its inputs and machine time are counted
 * on their own, and its approved pieces enter stock. Each plate consumes what was typed for it, grown by its lost material, and
 * its share of the product's extras by pieces. The pieces from stock keep their own share of the extras, taken when the order
 * ends, so the plan always closes exactly. Missing pieces go to a new pending plate, unless the person dismisses it.
 */

type Slot = LoadedOrder['slots'][number];
type SlotItem = Slot['items'][number];
const zero = new Prisma.Decimal(0);
const round = (value: Prisma.Decimal) => value.toDecimalPlaces(12);
const elapsedMinutes = (start: Date, end: Date) => Math.max(1, Math.round((end.getTime() - start.getTime()) / 60000));

/** The pieces of an ended plate that entered stock: what came off it minus the lost ones. */
export const goodPieces = (item: Pick<SlotItem, 'quantity' | 'produced' | 'lost'>) => (item.produced ?? item.quantity).minus(item.lost ?? 0);

export type PlateFinishItem = {
  productId: string; produced?: Prisma.Decimal; approved?: Prisma.Decimal; lost?: Prisma.Decimal;
  disposition?: LostDisposition; reuseProductId?: string | null;
  /** A product created on the spot to receive the reused pieces. */
  reuseProduct?: { sku: string; name: string } | null;
};
export type PlateFinish = {
  finishedAt: Date; printMinutes?: number; absorbLoss: boolean; shipOut: boolean;
  /** Whether a new pending plate reprints the missing pieces. Without it the order may end short. */
  replace?: boolean;
  items: PlateFinishItem[]; inputs: { inputId: string; used: Prisma.Decimal }[];
};

/** Why a product cannot receive the reused pieces of another one, or null when it can. */
export function reuseTargetBlock(
  piece: { id: string; sku: string; familyId: string },
  target: { id: string; sku: string; active: boolean; isManufactured: boolean; familyId: string },
  orderInputIds: string[],
) {
  if (target.id === piece.id) return 'Escolha outro produto para receber as peças reaproveitadas de ' + piece.sku + '.';
  if (!target.active) return target.sku + ' está inativo e não recebe peças reaproveitadas.';
  if (!target.isManufactured) return target.sku + ' não é um produto fabricado e não recebe peças reaproveitadas.';
  if (target.familyId !== piece.familyId) return target.sku + ' usa outra família de unidade que ' + piece.sku + '.';
  if (orderInputIds.includes(target.id)) return target.sku + ' é insumo desta ordem e não recebe peças reaproveitadas.';
  return null;
}

/** Pieces of a product on every plate. It passes the order's quantity when lost pieces are reprinted. */
export const platePieces = (order: LoadedOrder, productId: string) =>
  sumValues(order.slots.flatMap(slot => slot.items.filter(item => item.productId === productId).map(item => item.quantity)));

/** Pieces of a product on the plates already ended, other than `except`. */
const endedPieces = (order: LoadedOrder, productId: string, except?: string) => sumValues(order.slots
  .filter(slot => slot.finishedAt && slot.id !== except)
  .flatMap(slot => slot.items.filter(item => item.productId === productId).map(item => item.quantity)));

/** Approved pieces of a product on the plates already ended, other than `except`. */
const approvedPieces = (order: LoadedOrder, productId: string, except?: string) => sumValues(order.slots
  .filter(slot => slot.finishedAt && slot.id !== except)
  .flatMap(slot => slot.items.filter(item => item.productId === productId && item.lost !== null).map(goodPieces)));

/** Pieces of a product still waiting on open plates, other than `except`. */
const openPieces = (order: LoadedOrder, productId: string, except?: string) => sumValues(order.slots
  .filter(slot => !slot.finishedAt && slot.id !== except)
  .flatMap(slot => slot.items.filter(item => item.productId === productId).map(item => item.quantity)));

/** What the open plates typed for a consumption line, with their lost material, other than `except`. */
const openTyped = (order: LoadedOrder, row: { productId: string; inputId: string }, except?: string) => sumValues(order.slots
  .filter(slot => !slot.finishedAt && slot.id !== except)
  .flatMap(slot => slot.inputs.filter(input => input.productId === row.productId && input.inputId === row.inputId).map(input => withLoss(input.planned, slot.lossPercent))));

/**
 * What a plate consumes of the order's plan, line by line, in each input's base unit: what was typed for it with its lost
 * material, plus its share of the line's extras (the part no open plate typed). The extras are shared by the pieces still to
 * come: this plate's, the other open plates', the `coming` ones a new plate will reprint, and the pieces from stock, which
 * take theirs when the order ends. Only the open plates count, so a plate ended before changes nothing but the balance left.
 */
export function plateShares(order: LoadedOrder, slot: Slot, coming = new Map<string, Prisma.Decimal>()) {
  return slot.items.flatMap(piece => {
    const item = order.items.find(row => row.productId === piece.productId)!;
    return item.consumption.flatMap(row => {
      const left = Prisma.Decimal.max(0, row.planned.minus(row.released));
      const own = slot.inputs.find(input => input.productId === row.productId && input.inputId === row.inputId);
      const typed = own ? withLoss(own.planned, slot.lossPercent) : zero;
      const extras = Prisma.Decimal.max(0, left.minus(typed).minus(openTyped(order, row, slot.id)));
      const pieces = piece.quantity.plus(openPieces(order, piece.productId, slot.id)).plus(coming.get(piece.productId) ?? zero).plus(item.fromStock);
      const share = pieces.gt(0) ? round(extras.times(piece.quantity).div(pieces)) : extras;
      const planned = Prisma.Decimal.min(left, typed.plus(share));
      return planned.gt(0) ? [{
        productId: row.productId, inputId: row.inputId, familyId: row.input.unit.familyId, unitCost: row.input.currentCost,
        unitExpense: row.input.lastPurchaseExpense, planned,
      }] : [];
    });
  });
}

/**
 * The share of the order's typed and manual expenses for a plate. The shares follow the order's pieces: each plate takes the
 * part of its pieces in the total still to be shared, counted on the pieces of the plates already ended, so a reprint never
 * makes the sum drift, and the last plate takes exactly what is left.
 */
/**
 * The part of each line's extras that the pieces from stock will take, as the plates still open leave it: the extras shared by
 * the pieces still to come, open and from stock. It prices the stock pieces of an open order, apart from the produced ones.
 */
export function stockShares(order: LoadedOrder) {
  return order.items.filter(item => item.fromStock.gt(0)).flatMap(item => item.consumption.flatMap(row => {
    const extras = Prisma.Decimal.max(0, row.planned.minus(row.released).minus(openTyped(order, row)));
    const pieces = openPieces(order, item.productId).plus(item.fromStock);
    const quantity = round(extras.times(item.fromStock).div(pieces));
    return quantity.gt(0) ? [{ productId: row.productId, inputId: row.inputId, quantity, unitCost: row.input.currentCost }] : [];
  }));
}

export function expenseShare(value: Prisma.Decimal, { ordered, ended, pieces, last }: { ordered: Prisma.Decimal; ended: Prisma.Decimal; pieces: Prisma.Decimal; last: boolean }) {
  const taken = (count: Prisma.Decimal) => ordered.gt(0) ? round(value.times(Prisma.Decimal.min(ordered, count)).div(ordered)) : value;
  return last ? value.minus(taken(ended)) : taken(ended.plus(pieces)).minus(taken(ended));
}

/**
 * What the pieces from stock take of each line's extras when the order ends: what is left of the line once no plate is open.
 * Without stock pieces the last plate already took the whole rest; an order ended by removing its last pending plate leaves
 * that plate's share unconsumed, since nothing printed it.
 */
export function stockExtras(order: LoadedOrder, plate: { rows: { productId: string; inputId: string; planned: Prisma.Decimal }[] } | null) {
  return order.items.filter(item => item.fromStock.gt(0)).flatMap(item => item.consumption.flatMap(row => {
    const now = plate ? sumValues(plate.rows.filter(line => line.productId === row.productId && line.inputId === row.inputId).map(line => line.planned)) : zero;
    const quantity = row.planned.minus(row.released).minus(now);
    return quantity.gt(0) ? [{ productId: row.productId, inputId: row.inputId, quantity, unitCost: row.input.currentCost }] : [];
  }));
}

/** The approved and lost pieces typed for each product of a plate. Approved pieces win over a typed loss. */
function finishedPieces(order: LoadedOrder, slot: Slot, data: PlateFinish) {
  if (data.items.some(row => !slot.items.some(item => item.productId === row.productId))) throw new BadRequestException('Produto fora desta placa.');
  return slot.items.map(piece => {
    const sku = order.items.find(row => row.productId === piece.productId)!.product.sku;
    const typed = data.items.find(row => row.productId === piece.productId);
    const produced = storedDecimal(typed?.produced ?? piece.quantity);
    const lost = typed?.approved !== undefined ? produced.minus(storedDecimal(typed.approved)) : storedDecimal(typed?.lost ?? zero);
    if (lost.lt(0)) throw new BadRequestException('As peças aprovadas de ' + sku + ' passam das peças produzidas nesta placa.');
    if (lost.gt(produced)) throw new BadRequestException('A perda de ' + sku + ' passa das peças desta placa.');
    const disposition = lost.gt(0) ? typed?.disposition ?? 'DISCARD' : null;
    const reuseProductId = disposition === 'REUSE' ? typed?.reuseProductId ?? null : null;
    if ((typed?.reuseProductId || typed?.reuseProduct) && disposition !== 'REUSE') throw new BadRequestException('Só peças reaproveitadas entram em outro produto.');
    if (reuseProductId === piece.productId) throw new BadRequestException('Escolha outro produto para receber as peças reaproveitadas de ' + sku + '.');
    // The new product is created by the finish itself; the preview only shows what it receives.
    const intoProduct = Boolean(reuseProductId || (disposition === 'REUSE' && typed?.reuseProduct));
    return { productId: piece.productId, planned: piece.quantity, produced, lost, good: produced.minus(lost), disposition, reuseProductId, intoProduct };
  });
}

/** Everything ending a plate decides, shared by the preview and the real finish so both show the same numbers. */
export function plateClosing(order: LoadedOrder, position: number, energyRate: Prisma.Decimal, data: PlateFinish) {
  if (order.status !== 'PRINTING') throw new ConflictException('Só uma ordem em impressão tem placas para terminar.');
  const slot = order.slots.find(row => row.position === position);
  if (!slot) throw new NotFoundException('Placa não encontrada.');
  if (!slot.startedAt || slot.finishedAt) throw new ConflictException('Esta placa não está imprimindo.');
  if (data.finishedAt <= slot.startedAt) throw new BadRequestException('O término precisa ser depois do início.');
  const pieces = finishedPieces(order, slot, data);
  // Pieces still missing after this plate and every open one go to a new plate, unless the person dismisses it.
  const missing = pieces.flatMap(piece => {
    const item = order.items.find(row => row.productId === piece.productId)!;
    const short = item.planned.minus(approvedPieces(order, piece.productId, slot.id)).minus(piece.good).minus(openPieces(order, piece.productId, slot.id));
    return short.gt(0) ? [{ productId: piece.productId, quantity: short }] : [];
  });
  const replace = data.replace !== false && missing.length > 0;
  const last = !replace && order.slots.every(row => row.id === slot.id || row.finishedAt);
  if (data.shipOut && !last) throw new BadRequestException('A saída direta acontece com a última placa, quando a ordem termina.');
  const rows = plateShares(order, slot, new Map(replace ? missing.map(row => [row.productId, row.quantity]) : []));
  const planned = new Map<string, Prisma.Decimal>();
  for (const row of rows) planned.set(row.inputId, (planned.get(row.inputId) ?? zero).plus(row.planned));
  if (data.inputs.some(row => !planned.has(row.inputId))) throw new BadRequestException('Insumo fora desta placa.');
  const used = new Map([...planned].map(([inputId, amount]) => [inputId, storedDecimal(data.inputs.find(row => row.inputId === inputId)?.used ?? amount)]));
  const printMinutes = data.printMinutes ?? elapsedMinutes(slot.startedAt, data.finishedAt);
  const machineCost = machineCostOf(slot.printer, energyRate, printMinutes);
  // An input expense nobody typed follows this plate's consumption. A typed or manual one is shared by the pieces each plate prints.
  const shares = {
    ordered: sumValues(order.items.map(item => item.planned)), ended: sumValues(order.items.map(item => endedPieces(order, item.productId, slot.id))),
    pieces: sumValues(pieces.map(item => item.planned)), last,
  };
  const pieceShare = (value: Prisma.Decimal) => expenseShare(value, shares);
  /**
   * A product's own expense falls only on its pieces: the produced part is shared by the plates that print the product, and
   * the last of them, with no other open plate or reprint of it, closes the rest.
   */
  const productShare = (productId: string, value: Prisma.Decimal) => {
    const item = order.items.find(row => row.productId === productId);
    const piece = pieces.find(row => row.productId === productId);
    if (!item || !piece) return zero;
    const closes = last || (!order.slots.some(row => row.id !== slot.id && !row.finishedAt && row.items.some(line => line.productId === productId))
      && !(replace && missing.some(row => row.productId === productId)));
    return expenseShare(productionPart(value, item), {
      ordered: item.planned, ended: endedPieces(order, productId, slot.id), pieces: piece.planned, last: closes,
    });
  };
  const expenses = order.expenses.map(row => {
    if (row.productId) return { inputId: null, productId: row.productId, value: productShare(row.productId, row.value) };
    if (row.source !== 'INPUT' || row.edited) return { inputId: row.inputId, value: pieceShare(row.value) };
    const amount = used.get(row.inputId!);
    const unitExpense = rows.find(line => line.inputId === row.inputId)?.unitExpense ?? null;
    return { inputId: row.inputId, value: amount ? suggestedExpense({ unitExpense, quantity: amount }) : zero };
  });
  // Plates ended before plates had pieces froze their time but charged no piece, so the plate holding the pieces takes it.
  const uncharged = pieces.length ? order.slots
    .filter(row => row.finishedAt && row.id !== slot.id && !row.items.some(item => item.lost !== null)).map(row => row.machineCost ?? zero) : [];
  const charged = round(sumValues([machineCost, ...uncharged]));
  const costed = productionCosting({
    items: pieces.map(piece => ({ productId: piece.productId, planned: piece.produced, lost: piece.lost })), rows, used, machineCost: charged, absorbLoss: data.absorbLoss, expenses,
  });
  // Lost pieces reused in another product enter it at the plate's cost per piece, and stop counting as a loss here.
  const items = costed.items.map(item => {
    const piece = pieces.find(row => row.productId === item.productId)!;
    const reuseValue = piece.intoProduct && item.lost.gt(0) ? round(item.fullUnitCost.times(item.lost)) : zero;
    const totalCost = round(item.totalCost.minus(reuseValue));
    return {
      ...item, produced: piece.produced, disposition: piece.disposition, reuseProductId: piece.reuseProductId, reuseValue, totalCost,
      lossCost: piece.intoProduct ? zero : item.lossCost,
      unitCost: !item.good.gt(0) ? null : data.absorbLoss ? round(totalCost.div(item.good)) : item.unitCost,
    };
  });
  const costing = {
    ...costed, items, totalCost: sumValues(items.map(item => item.totalCost)), lossCost: sumValues(items.map(item => item.lossCost)),
  };
  return { slot, last, printMinutes, machineCost, used, rows, costing, absorbLoss: data.absorbLoss, missing, replace };
}
export type PlateClosing = ReturnType<typeof plateClosing>;

/**
 * The pending plate that reprints what a plate left missing: same printer and loss, with the time and the typed consumption
 * in proportion to the pieces. Its consumption grows the order's plan, so the new pieces reserve their inputs like any other.
 */
export function replacementPlate(slot: Slot, missing: { productId: string; quantity: Prisma.Decimal }[]) {
  const platePieces = sumValues(slot.items.map(item => item.quantity));
  const shortPieces = sumValues(missing.map(row => row.quantity));
  const minutes = Math.max(1, platePieces.gt(0) ? Math.round(shortPieces.times(slot.minutes).div(platePieces).toNumber()) : slot.minutes);
  const inputs = missing.flatMap(row => {
    const pieces = slot.items.find(item => item.productId === row.productId)?.quantity ?? zero;
    if (!pieces.gt(0)) return [];
    return slot.inputs.filter(input => input.productId === row.productId).map(input => {
      // A plate already ended stores what it took, losses included, so the typed share comes back without them.
      const typed = slot.finishedAt ? round(input.planned.div(slot.lossPercent.div(100).plus(1))) : input.planned;
      return { productId: row.productId, inputId: input.inputId, planned: storedDecimal(round(typed.times(row.quantity).div(pieces))) };
    }).filter(input => input.planned.gt(0));
  });
  return { printerId: slot.printerId, minutes, lossPercent: slot.lossPercent, items: missing, inputs };
}

/**
 * The order's totals when its last plate ends: the plates ended before, as frozen then, plus this one. Each product's
 * unit cost is the average its good pieces entered stock at. Plates ended before plates had pieces counted nothing.
 */
type PieceCost = { good: Prisma.Decimal; lost: Prisma.Decimal; unitCost: Prisma.Decimal | null; totalCost: Prisma.Decimal; lossCost: Prisma.Decimal; expenseCost: Prisma.Decimal };

/** What the ended plates froze for a product, one row per plate. Plates ended before plates had pieces counted nothing. */
const endedPieceCosts = (order: LoadedOrder, productId: string, except?: string): PieceCost[] => order.slots
  .filter(slot => slot.finishedAt && slot.id !== except)
  .flatMap(slot => slot.items.filter(row => row.productId === productId && row.lost !== null).map(row => ({
    good: goodPieces(row), lost: row.lost!, unitCost: row.unitCost, totalCost: row.totalCost!, lossCost: row.lossCost!, expenseCost: row.expenseCost!,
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

/**
 * Without a closing plate the order ends because its last open plate was dismissed: it sums only the plates already ended.
 * `extras` are the parts of the lines the pieces from stock take as the order ends.
 */
export function orderClosing(order: LoadedOrder, plate: PlateClosing | null, extras: ReturnType<typeof stockExtras> = []) {
  const ended = order.slots.filter(slot => slot.finishedAt && slot.id !== plate?.slot.id);
  const items = order.items.map(item => summedPieces(item.productId, item.planned, [
    ...endedPieceCosts(order, item.productId, plate?.slot.id), ...(plate?.costing.items.filter(row => row.productId === item.productId) ?? []),
  ]));
  const lines = order.items.flatMap(item => item.consumption).map(line => {
    const uses = [
      ...ended.flatMap(slot => slot.inputs.filter(row => row.productId === line.productId && row.inputId === line.inputId))
        .map(row => ({ used: row.used ?? zero, unitCost: row.unitCost })),
      ...(plate?.costing.rows.filter(row => row.productId === line.productId && row.inputId === line.inputId) ?? []),
      ...extras.filter(row => row.productId === line.productId && row.inputId === line.inputId).map(row => ({ used: row.quantity, unitCost: row.unitCost })),
    ];
    const used = sumValues(uses.map(row => row.used));
    const paid = sumValues(uses.map(row => row.used.times(row.unitCost ?? 0)));
    return { productId: line.productId, inputId: line.inputId, used, unitCost: used.gt(0) ? round(paid.div(used)) : line.input.currentCost };
  });
  const minutes = [...ended.map(slot => slot.printMinutes ?? 0), plate?.printMinutes ?? 0];
  // What the pieces from stock take of the extras stays out of the produced pieces: it goes with them to the sale.
  const stockCost = new Map<string, Prisma.Decimal>();
  for (const row of extras) stockCost.set(row.productId, round((stockCost.get(row.productId) ?? zero).plus(row.quantity.times(row.unitCost ?? 0))));
  // So does their part of each product's own expenses.
  for (const [productId, value] of stockExpenses(order.expenses, order.items)) stockCost.set(productId, round((stockCost.get(productId) ?? zero).plus(value)));
  return {
    items, lines, stockCost, printMinutes: minutes.reduce((sum, value) => sum + value, 0),
    machineCost: round(sumValues([...ended.map(slot => slot.machineCost ?? zero), plate?.machineCost ?? zero])),
    totalCost: sumValues(items.map(item => item.totalCost)), lossCost: sumValues(items.map(item => item.lossCost)),
    expenseCost: sumValues(items.map(item => item.expenseCost)),
    absorbLoss: Boolean(plate?.absorbLoss) || ended.some(slot => slot.absorbLoss),
  };
}

type CostedItem = {
  productId: string; good: Prisma.Decimal; lost: Prisma.Decimal; unitCost: Prisma.Decimal | null;
  totalCost: Prisma.Decimal; lossCost: Prisma.Decimal; expenseCost: Prisma.Decimal;
};
type FrozenCost = { unitCost: Prisma.Decimal | null; totalCost: Prisma.Decimal | null; lossCost: Prisma.Decimal | null; expenseCost: Prisma.Decimal | null };

/**
 * A frozen cost moved by what a correction changed. Before and after are rebuilt the same way, so only the difference reaches
 * the stored value, and a correction that changes nothing keeps it to the last decimal.
 */
export function shiftedCost(stored: FrozenCost, before: CostedItem, after: CostedItem) {
  const shift = (key: 'totalCost' | 'lossCost' | 'expenseCost') => round((stored[key] ?? before[key]).plus(after[key]).minus(before[key]));
  return {
    productId: after.productId, good: after.good, lost: after.lost, totalCost: shift('totalCost'), lossCost: shift('lossCost'), expenseCost: shift('expenseCost'),
    unitCost: after.unitCost === null ? null
      : stored.unitCost === null || before.unitCost === null ? after.unitCost : round(stored.unitCost.plus(after.unitCost).minus(before.unitCost)),
  };
}

export type PlateFix = { printMinutes?: number; absorbLoss?: boolean; items: { productId: string; lost: Prisma.Decimal }[]; inputs: { inputId: string; used: Prisma.Decimal }[] };

/**
 * Correcting an ended plate while its order prints. More of an input leaves at the current average and less returns at the
 * plate's frozen cost. The pieces' costs move only by what the correction changed, so the plate keeps its own expenses.
 * Pieces reused in another product already entered it, so their loss stays as it was.
 */
export function plateCorrection(order: LoadedOrder, position: number, data: PlateFix, averages: Map<string, Prisma.Decimal | null>, energyRate: Prisma.Decimal) {
  if (order.status !== 'PRINTING') throw new ConflictException('Só a placa de uma ordem em impressão é corrigida aqui. Depois da conclusão, use a correção técnica.');
  const slot = order.slots.find(row => row.position === position);
  if (!slot) throw new NotFoundException('Placa não encontrada.');
  if (!slot.finishedAt || !slot.items.some(item => item.lost !== null)) throw new ConflictException('Só uma placa terminada, com peças, pode ser corrigida.');
  if (data.items.some(row => !slot.items.some(item => item.productId === row.productId))) throw new BadRequestException('Produto fora desta placa.');
  if (data.inputs.some(row => !slot.inputs.some(input => input.inputId === row.inputId))) throw new BadRequestException('Insumo fora desta placa.');
  const lines = [...new Set(slot.inputs.map(row => row.inputId))].map(inputId => {
    const rows = slot.inputs.filter(row => row.inputId === inputId);
    const before = sumValues(rows.map(row => row.used ?? zero));
    const typed = data.inputs.find(row => row.inputId === inputId);
    const target = typed ? storedDecimal(typed.used) : before;
    const extra = target.minus(before);
    const frozen = rows[0].unitCost;
    return {
      inputId, rows, before, target, extra, frozen, unitCost: blendedCost(before, frozen, extra, averages.get(inputId) ?? null),
      split: extra.eq(0) ? rows.map(row => row.used ?? zero) : allocate(target, rows.map(row => row.planned)),
    };
  });
  const familyOf = (inputId: string) => order.items.flatMap(item => item.consumption).find(row => row.inputId === inputId)!.input.unit.familyId;
  const costingRows = (cost: (line: typeof lines[number]) => Prisma.Decimal | null) => lines.flatMap(line => line.rows.map(row => ({
    productId: row.productId, inputId: row.inputId, planned: row.planned, familyId: familyOf(row.inputId), unitCost: cost(line),
  })));
  const items = slot.items.map(piece => {
    const typed = data.items.find(row => row.productId === piece.productId);
    const lost = typed ? storedDecimal(typed.lost) : piece.lost!;
    const item = order.items.find(row => row.productId === piece.productId)!;
    const produced = piece.produced ?? piece.quantity;
    if (lost.gt(produced)) throw new BadRequestException('A perda de ' + item.product.sku + ' passa das peças desta placa.');
    if (piece.reuseProductId && !lost.eq(piece.lost!)) {
      throw new BadRequestException('As peças perdidas de ' + item.product.sku + ' já entraram em outro produto, então a perda não muda por aqui.');
    }
    const reprinted = sumValues(order.slots.filter(row => row.replacesId === slot.id)
      .flatMap(row => row.items.filter(line => line.productId === piece.productId).map(line => line.quantity)));
    const block = lossChangeBlock({ sku: item.product.sku, before: piece.lost!, after: lost, reprinted, reused: piece.reuseProductId ? piece.lost! : zero });
    if (block) throw new BadRequestException(block);
    // Pieces reused in another product left at their frozen cost, so neither costing counts them.
    const reused = piece.reuseProductId ? piece.lost! : zero;
    return { productId: piece.productId, planned: produced.minus(reused), lost: lost.minus(reused), reused };
  });
  const printMinutes = data.printMinutes ?? slot.printMinutes ?? 0;
  const storedMachine = slot.machineCost ?? zero;
  const machineCost = printMinutes === slot.printMinutes ? storedMachine
    : slot.printMinutes ? round(storedMachine.times(printMinutes).div(slot.printMinutes)) : machineCostOf(slot.printer, energyRate, printMinutes);
  const absorbLoss = data.absorbLoss ?? slot.absorbLoss;
  // Each product keeps the expenses the plate froze for it, its own ones included.
  const expenses = slot.items.map(item => ({ inputId: null, productId: item.productId, value: item.expenseCost ?? zero }));
  const before = productionCosting({
    items: slot.items.map(piece => {
      const reused = items.find(row => row.productId === piece.productId)!.reused;
      return { productId: piece.productId, planned: (piece.produced ?? piece.quantity).minus(reused), lost: piece.lost!.minus(reused) };
    }),
    rows: costingRows(line => line.frozen), used: new Map(lines.map(line => [line.inputId, line.before])), machineCost: storedMachine, absorbLoss: slot.absorbLoss, expenses,
  });
  const after = productionCosting({
    items, rows: costingRows(line => line.unitCost), used: new Map(lines.map(line => [line.inputId, line.target])), machineCost, absorbLoss, expenses,
  });
  const costs = slot.items.map(piece => {
    const cost = shiftedCost(piece, before.items.find(row => row.productId === piece.productId)!, after.items.find(row => row.productId === piece.productId)!);
    return { ...cost, lost: cost.lost.plus(items.find(row => row.productId === piece.productId)!.reused) };
  });
  return { slot, lines, printMinutes, machineCost, absorbLoss, items: costs };
}
