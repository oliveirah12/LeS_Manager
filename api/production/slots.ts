import { BadRequestException, ConflictException, NotFoundException } from '@nestjs/common';
import { Prisma, ProductionStatus } from '@prisma/client';
import { z } from 'zod';
import { idField, positive, storedDecimal } from '../shared';
import { printerHourCost, sumValues } from '../stock/cost';
import { percentField } from './sale';
import { overlaps, ScheduledOrder } from './schedule';

/*
 * Plates: each plate of an order or a quote has its own printer, time, share of lost material, pieces and typed consumption.
 * A quote's plates are never scheduled. An order's plates arrive pending and are scheduled one by one; only scheduled plates
 * hold their printer. The document's own fields sum the plates up so lists, reports and older readers keep working.
 */

export const slotMinutesField = z.number().int().positive().max(1000000);
/** Pieces of one product printed on a plate, in the product's base unit. */
export type PlateItem = { productId: string; quantity: Prisma.Decimal };
/** What a plate consumes for one of its products: an exact input or a recipe color, in the input's base unit, before losses. */
export type PlateInput = { productId: string; inputId?: string | null; colorInputId?: string | null; quantity: Prisma.Decimal };
export type PlatePlan = {
  printerId: string; minutes: number; lossPercent?: Prisma.Decimal; plannedStart?: Date | null; items?: PlateItem[]; inputs?: PlateInput[];
};
const startField = z.iso.datetime().transform(value => new Date(value));
const plateItemsField = z.array(z.object({ productId: idField, quantity: positive })).max(50).default([]);
const plateInputField = z.object({ productId: idField, inputId: idField.nullable().optional(), colorInputId: idField.nullable().optional(), quantity: positive })
  .refine(row => Boolean(row.inputId || row.colorInputId), 'Informe o insumo ou a cor de cada consumo da placa');
export const plateInputsField = z.array(plateInputField).max(100);
const plateFields = {
  printerId: idField, minutes: slotMinutesField, items: plateItemsField,
  lossPercent: percentField.default(new Prisma.Decimal(0)),
};
/** The plates of an order. A plate without a start is pending: it holds no printer until someone schedules it. */
export const orderSlotsField = z.array(z.object({
  ...plateFields, inputs: plateInputsField.default([]), plannedStart: startField.nullable().default(null),
})).min(1).max(20);
/** The plates of a quote: never scheduled. Left out on an edit, a plate's consumption stays as it was. */
export const quoteSlotsField = z.array(z.object({ ...plateFields, inputs: plateInputsField.optional() })).min(1).max(20);

type Machine = { powerWatts: Prisma.Decimal; hourlyCost: Prisma.Decimal };
/** The machine cost of some minutes on one printer, with the current energy rate: energy plus depreciation. */
export const machineCostOf = (printer: Machine, energyRate: Prisma.Decimal, minutes: number) =>
  printerHourCost(printer.powerWatts, energyRate, printer.hourlyCost).times(minutes).div(60).toDecimalPlaces(12);
/** Each plate pays the hour of its own printer. */
export const slotsMachineCost = (slots: { minutes: number; printer: Machine }[], energyRate: Prisma.Decimal) =>
  sumValues(slots.map(slot => machineCostOf(slot.printer, energyRate, slot.minutes))).toDecimalPlaces(12);

/** What a plate takes of an input, its lost material included: the typed consumption grown by the plate's loss. */
export const withLoss = (quantity: Prisma.Decimal, lossPercent: Prisma.Decimal) =>
  storedDecimal(quantity.times(lossPercent.div(100).plus(1)).toDecimalPlaces(12));

/** The quote's own fields: the first plate's printer and the total time. */
export const quoteSlotSummary = (slots: { printerId: string; minutes: number }[]) => ({
  printerId: slots[0].printerId, estimatedMinutes: slots.reduce((sum, slot) => sum + slot.minutes, 0),
});

const endOf = (slot: { plannedStart: Date; minutes: number }) => new Date(slot.plannedStart.getTime() + slot.minutes * 60000);
type Timed = { printerId: string; minutes: number; plannedStart?: Date | null };

/**
 * The order's own fields: the first plate's printer, the total time, and the earliest start and latest end of the scheduled
 * plates. While every plate is pending, the order starts now and ends after the total time, only as a reference for the lists.
 */
export function slotSummary(slots: Timed[], now = new Date()) {
  const scheduled = slots.filter((slot): slot is Timed & { plannedStart: Date } => Boolean(slot.plannedStart));
  const estimatedMinutes = slots.reduce((sum, slot) => sum + slot.minutes, 0);
  const plannedStart = scheduled.length ? new Date(Math.min(...scheduled.map(slot => slot.plannedStart.getTime()))) : now;
  return {
    printerId: slots[0].printerId, plannedStart, estimatedMinutes,
    expectedEnd: scheduled.length ? new Date(Math.max(...scheduled.map(slot => endOf(slot).getTime()))) : endOf({ plannedStart, minutes: estimatedMinutes }),
  };
}

/**
 * What each plate prints. A single plate takes every piece, so a simple document needs nothing more. With several plates,
 * each one lists its pieces, and the plates together add up to each product's quantity: no piece is left out or printed twice.
 */
export function plateContents<T extends { items?: PlateItem[] }>(slots: T[], listed: { productId: string; quantity: Prisma.Decimal; sku: string }[]) {
  // Pieces taken from stock are not printed, so a line with nothing to produce stays off the plates.
  const products = listed.filter(product => product.quantity.gt(0));
  if (slots.length === 1 && !slots[0].items?.length) {
    return [{ ...slots[0], items: products.map(({ productId, quantity }) => ({ productId, quantity: storedDecimal(quantity) })) }];
  }
  const filled = slots.map((slot, index) => {
    const name = slots.length > 1 ? 'a placa ' + (index + 1) : 'a placa';
    const items = slot.items ?? [];
    if (!items.length) throw new BadRequestException('Informe o que ' + name + ' imprime.');
    if (new Set(items.map(item => item.productId)).size !== items.length) throw new BadRequestException('Informe cada produto uma vez n' + name + '.');
    if (items.some(item => !products.some(product => product.productId === item.productId))) {
      throw new BadRequestException(name[0].toUpperCase() + name.slice(1) + ' imprime um produto que não está na lista.');
    }
    return { ...slot, items: items.map(item => ({ productId: item.productId, quantity: storedDecimal(item.quantity) })) };
  });
  for (const product of products) {
    const total = sumValues(filled.flatMap(slot => slot.items.filter(item => item.productId === product.productId).map(item => item.quantity)));
    if (!total.eq(product.quantity)) {
      throw new BadRequestException('As placas imprimem ' + total.toFixed() + ' de ' + product.sku + ', mas a lista tem ' + product.quantity.toFixed() + '. Distribua todas as peças entre as placas.');
    }
  }
  return filled;
}

/** Each typed consumption belongs to a product the plate prints, and names an input or a color only once per product. */
export function requirePlateInputs(plates: { items: PlateItem[]; inputs?: PlateInput[] }[]) {
  plates.forEach((plate, index) => {
    const name = plates.length > 1 ? 'da placa ' + (index + 1) : 'da placa';
    const seen = new Set<string>();
    for (const row of plate.inputs ?? []) {
      if (!plate.items.some(item => item.productId === row.productId)) throw new BadRequestException('Um consumo ' + name + ' é de um produto que ela não imprime.');
      const key = row.productId + '|' + (row.colorInputId ?? '') + '|' + (row.inputId ?? '');
      if (seen.has(key)) throw new BadRequestException('Informe cada insumo uma vez por produto no consumo ' + name + '.');
      seen.add(key);
    }
  });
}

export type ConsumptionInput = { id: string; sku: string; active: boolean; isInput: boolean };

/**
 * The one rule for what a plate of a quote or an order consumes: an active product of an input type, in the recipe or not, or a
 * color of the product's recipe. A product of the same document is never an input of it, and an inactive input only stays
 * where the document already had it (`kept`). `inputs` must hold every exact input typed.
 */
export function requirePlateConsumption(plates: { inputs?: PlateInput[] }[], { inputs, recipeColors, productIds, kept = [], skuOf }: {
  inputs: Map<string, ConsumptionInput>; recipeColors: (productId: string) => string[]; productIds: string[]; kept?: string[]; skuOf: (productId: string) => string;
}) {
  plates.forEach((plate, index) => {
    const name = plates.length > 1 ? 'da placa ' + (index + 1) : 'da placa';
    for (const row of plate.inputs ?? []) {
      if (row.colorInputId) {
        if (!recipeColors(row.productId).includes(row.colorInputId)) {
          throw new BadRequestException('Uma cor do consumo ' + name + ' não está na ficha de ' + skuOf(row.productId) + '. Inclua-a na ficha ou escolha um insumo.');
        }
        continue;
      }
      const input = inputs.get(row.inputId!);
      if (!input) throw new NotFoundException('Insumo não encontrado.');
      if ((!input.active && !kept.includes(input.id)) || !input.isInput) throw new ConflictException(input.sku + ' não é um insumo ativo.');
      if (productIds.includes(input.id)) throw new ConflictException(input.sku + ' é um produto deste documento.');
    }
  });
}

type RecipeSource = { id: string; recipe: { inputId: string; quantity: Prisma.Decimal | null }[]; colorRecipe: { quantity: Prisma.Decimal | null; colorInput: { id: string } }[] };
/** What the recipe suggests a plate consumes for its pieces: each line with a quantity, times the pieces. A line without quantity suggests nothing. */
export const recipeConsumption = (items: PlateItem[], products: RecipeSource[]): PlateInput[] => items.flatMap(item => {
  const product = products.find(row => row.id === item.productId);
  if (!product) return [];
  return [
    ...product.recipe.flatMap(row => row.quantity?.gt(0)
      ? [{ productId: item.productId, inputId: row.inputId, colorInputId: null, quantity: storedDecimal(row.quantity.times(item.quantity)) }] : []),
    ...product.colorRecipe.flatMap(row => row.quantity?.gt(0)
      ? [{ productId: item.productId, inputId: null, colorInputId: row.colorInput.id, quantity: storedDecimal(row.quantity.times(item.quantity)) }] : []),
  ];
});

/** A product with no consumption typed on a plate takes what its recipe suggests, so a quick order still reserves and costs its inputs. */
export const withRecipeConsumption = <T extends { items: PlateItem[]; inputs?: PlateInput[] }>(plates: T[], products: RecipeSource[]) => plates.map(plate => {
  const typed = plate.inputs ?? [];
  const missing = plate.items.filter(item => !typed.some(row => row.productId === item.productId));
  return { ...plate, inputs: [...typed, ...recipeConsumption(missing, products)] };
});

const plateItemRows = (items: PlateItem[] = []) => ({ create: items.map(({ productId, quantity }) => ({ productId, quantity })) });

/** The rows of an order's plates, numbered in the order the person listed them. `inputs` are the resolved consumptions of each plate. */
export const slotRows = (slots: (PlatePlan & { resolved?: { productId: string; inputId: string; planned: Prisma.Decimal }[] })[]) => slots.map((slot, index) => ({
  position: index + 1, printerId: slot.printerId, plannedStart: slot.plannedStart ?? null, minutes: slot.minutes,
  expectedEnd: slot.plannedStart ? endOf({ plannedStart: slot.plannedStart, minutes: slot.minutes }) : null,
  lossPercent: slot.lossPercent ?? new Prisma.Decimal(0), items: plateItemRows(slot.items),
  inputs: { create: (slot.resolved ?? []).map(row => ({ productId: row.productId, inputId: row.inputId, planned: row.planned })) },
}));
export const quoteSlotRows = (slots: PlatePlan[]) => slots.map((slot, index) => ({
  position: index + 1, printerId: slot.printerId, minutes: slot.minutes, lossPercent: slot.lossPercent ?? new Prisma.Decimal(0), items: plateItemRows(slot.items),
  inputs: { create: (slot.inputs ?? []).map(row => ({
    productId: row.productId, inputId: row.inputId ?? null, colorInputId: row.colorInputId ?? null, quantity: storedDecimal(row.quantity),
  })) },
}));

/** Two scheduled plates of one document never share a printer at the same time. Pending plates hold nothing. */
export function requireApartSlots(slots: Timed[]) {
  for (let first = 0; first < slots.length; first++) {
    for (let second = first + 1; second < slots.length; second++) {
      const [a, b] = [slots[first], slots[second]];
      if (!a.plannedStart || !b.plannedStart) continue;
      const one = { plannedStart: a.plannedStart, minutes: a.minutes };
      const other = { plannedStart: b.plannedStart, minutes: b.minutes };
      if (a.printerId === b.printerId && overlaps({ start: a.plannedStart, end: endOf(one) }, { start: b.plannedStart, end: endOf(other) })) {
        throw new ConflictException('As placas ' + (first + 1) + ' e ' + (second + 1) + ' se sobrepõem na mesma impressora.');
      }
    }
  }
}

export const slotScheduleFields = {
  position: true, plannedStart: true, expectedEnd: true, startedAt: true, finishedAt: true,
  order: { select: { number: true, status: true, _count: { select: { slots: true } } } },
} as const;
export type ScheduledSlot = {
  position: number; plannedStart: Date | null; expectedEnd: Date | null; startedAt: Date | null; finishedAt: Date | null;
  order: { number: number; status: ProductionStatus; _count: { slots: number } };
};

/**
 * A plate follows its own progress inside the order: scheduled, printing or done. A canceled order holds nothing,
 * and a pending plate, with no start yet, holds no printer.
 */
export function slotAsOrder(slot: ScheduledSlot): ScheduledOrder | null {
  const start = slot.startedAt ?? slot.plannedStart;
  if (!start || !slot.expectedEnd) return null;
  const status: ProductionStatus = slot.order.status === 'CANCELED' ? 'CANCELED' : slot.finishedAt ? 'DONE' : slot.startedAt ? 'PRINTING' : 'PLANNED';
  return {
    number: slot.order.number, ...(slot.order._count.slots > 1 ? { plate: slot.position } : {}), status,
    plannedStart: slot.plannedStart ?? start, expectedEnd: slot.expectedEnd, startedAt: slot.startedAt, finishedAt: slot.finishedAt,
  };
}

/** Narrows the search in the database. A running plate has no filter on its end because a late one is busy until now. */
export const possibleSlotClashes = ({ start, end }: { start: Date; end: Date }): Prisma.ProductionSlotWhereInput => ({
  order: { status: { not: 'CANCELED' } },
  OR: [
    { startedAt: null, plannedStart: { lt: end }, expectedEnd: { gt: start } },
    { startedAt: { lt: end }, finishedAt: null },
    { startedAt: { lt: end }, finishedAt: { gt: start } },
  ],
});

type PlateRow = {
  position: number; printer: { name: string }; plannedStart?: Date | null; minutes: number; lossPercent?: Prisma.Decimal;
  items: { quantity: Prisma.Decimal; product: { sku: string } }[];
};
/** Plain readable lines for the audit, one per plate. */
export const slotValues = (slots: PlateRow[]) =>
  slots.map(slot => 'Placa ' + slot.position + ' · ' + slot.printer.name
    + ' · ' + (slot.items.map(item => item.product.sku + ' × ' + item.quantity.toFixed()).sort().join(', ') || 'sem peças')
    + (slot.plannedStart !== undefined ? ' · ' + (slot.plannedStart?.toISOString() ?? 'pendente') : '') + ' · ' + slot.minutes + ' min'
    + (slot.lossPercent?.gt(0) ? ' · perdas ' + slot.lossPercent.toFixed() + '%' : ''));
