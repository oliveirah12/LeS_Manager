import { BadRequestException, ConflictException } from '@nestjs/common';
import { Prisma, ProductionStatus } from '@prisma/client';
import { z } from 'zod';
import { idField, positive, storedDecimal } from '../shared';
import { printerHourCost, sumValues } from '../stock/cost';
import { overlaps, ScheduledOrder } from './schedule';

/*
 * Plates: each plate of an order or a quote may print on a different day or printer. Each plate has its own printer,
 * start and time, and the document's own fields sum them up so lists, reports and older readers keep working.
 */

export const slotMinutesField = z.number().int().positive().max(1000000);
/** Pieces of one product printed on a plate, in the product's base unit. */
export type PlateItem = { productId: string; quantity: Prisma.Decimal };
export type SlotPlan = { printerId: string; plannedStart: Date; minutes: number; items?: PlateItem[] };
const startField = z.iso.datetime().transform(value => new Date(value));
const plateItemsField = z.array(z.object({ productId: idField, quantity: positive })).max(50).default([]);
const plateFields = { printerId: idField, minutes: slotMinutesField, items: plateItemsField };
/** The plates of an order: each one books its printer. */
export const orderSlotsField = z.array(z.object({ ...plateFields, plannedStart: startField })).min(1).max(20).optional();
/** The plates of a quote: a forecast, so each start is optional. */
export const quoteSlotsField = z.array(z.object({ ...plateFields, plannedStart: startField.nullable().default(null) })).min(1).max(20).optional();

type Machine = { powerWatts: Prisma.Decimal; hourlyCost: Prisma.Decimal };
/** The machine cost of some minutes on one printer, with the current energy rate. */
export const machineCostOf = (printer: Machine, energyRate: Prisma.Decimal, minutes: number) =>
  printerHourCost(printer.powerWatts, energyRate, printer.hourlyCost).times(minutes).div(60).toDecimalPlaces(12);
/** Each plate pays the hour of its own printer. */
export const slotsMachineCost = (slots: { minutes: number; printer: Machine }[], energyRate: Prisma.Decimal) =>
  sumValues(slots.map(slot => machineCostOf(slot.printer, energyRate, slot.minutes))).toDecimalPlaces(12);

/** The plates sent by the form, or the single printer, start and time of older clients. */
export function slotsOf(data: { slots?: SlotPlan[]; printerId?: string; plannedStart?: Date; estimatedMinutes?: number }): SlotPlan[] {
  if (data.slots?.length) return data.slots;
  if (!data.printerId || !data.plannedStart || !data.estimatedMinutes) throw new BadRequestException('Informe a impressora, o início e o tempo de impressão.');
  return [{ printerId: data.printerId, plannedStart: data.plannedStart, minutes: data.estimatedMinutes }];
}

export type QuoteSlotPlan = { printerId: string; plannedStart: Date | null; minutes: number; items?: PlateItem[] };

/** A quote's plates, or the single printer and time of older clients. Without a start, the one saved before stays. */
export function quoteSlotsOf(data: { slots?: QuoteSlotPlan[]; printerId?: string; plannedStart?: Date | null; estimatedMinutes?: number },
  currentStart: Date | null = null): QuoteSlotPlan[] {
  if (data.slots?.length) return data.slots;
  if (!data.printerId || !data.estimatedMinutes) throw new BadRequestException('Informe a impressora e o tempo de impressão.');
  return [{ printerId: data.printerId, minutes: data.estimatedMinutes, plannedStart: data.plannedStart === undefined ? currentStart : data.plannedStart }];
}

/** The quote's own fields: the first plate's printer, the earliest start and the total time. */
export function quoteSlotSummary(slots: QuoteSlotPlan[]) {
  const starts = slots.flatMap(slot => slot.plannedStart ? [slot.plannedStart.getTime()] : []);
  return {
    printerId: slots[0].printerId, estimatedMinutes: slots.reduce((sum, slot) => sum + slot.minutes, 0),
    plannedStart: starts.length ? new Date(Math.min(...starts)) : null,
  };
}

const endOf = (slot: { plannedStart: Date; minutes: number }) => new Date(slot.plannedStart.getTime() + slot.minutes * 60000);

/** The order's own fields: the first plate's printer, the earliest start, the total time and the latest end. */
export function slotSummary(slots: SlotPlan[]) {
  return {
    printerId: slots[0].printerId,
    plannedStart: new Date(Math.min(...slots.map(slot => slot.plannedStart.getTime()))),
    estimatedMinutes: slots.reduce((sum, slot) => sum + slot.minutes, 0),
    expectedEnd: new Date(Math.max(...slots.map(slot => endOf(slot).getTime()))),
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

const plateItemRows = (items: PlateItem[] = []) => ({ create: items.map(({ productId, quantity }) => ({ productId, quantity })) });

/** The rows to create, numbered in the order the person listed them. */
export const slotRows = (slots: SlotPlan[]) => slots.map((slot, index) => ({
  position: index + 1, printerId: slot.printerId, plannedStart: slot.plannedStart, minutes: slot.minutes, expectedEnd: endOf(slot), items: plateItemRows(slot.items),
}));
export const quoteSlotRows = (slots: QuoteSlotPlan[]) => slots.map((slot, index) => ({
  position: index + 1, printerId: slot.printerId, plannedStart: slot.plannedStart, minutes: slot.minutes, items: plateItemRows(slot.items),
}));

/** Two plates of one document never share a printer at the same time. */
export function requireApartSlots(slots: { printerId: string; plannedStart: Date; minutes: number }[]) {
  for (let first = 0; first < slots.length; first++) {
    for (let second = first + 1; second < slots.length; second++) {
      const [a, b] = [slots[first], slots[second]];
      if (a.printerId === b.printerId && overlaps({ start: a.plannedStart, end: endOf(a) }, { start: b.plannedStart, end: endOf(b) })) {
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
  position: number; plannedStart: Date; expectedEnd: Date; startedAt: Date | null; finishedAt: Date | null;
  order: { number: number; status: ProductionStatus; _count: { slots: number } };
};

/** A plate follows its own progress inside the order: waiting, printing or done. A canceled order holds nothing. */
export function slotAsOrder(slot: ScheduledSlot): ScheduledOrder {
  const status: ProductionStatus = slot.order.status === 'CANCELED' ? 'CANCELED' : slot.finishedAt ? 'DONE' : slot.startedAt ? 'PRINTING' : 'PLANNED';
  return {
    number: slot.order.number, ...(slot.order._count.slots > 1 ? { plate: slot.position } : {}), status, plannedStart: slot.plannedStart, expectedEnd: slot.expectedEnd, startedAt: slot.startedAt, finishedAt: slot.finishedAt,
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

type PlateRow = { position: number; printer: { name: string }; plannedStart: Date | null; minutes: number; items: { quantity: Prisma.Decimal; product: { sku: string } }[] };
/** Plain readable lines for the audit, one per plate. */
export const slotValues = (slots: PlateRow[]) =>
  slots.map(slot => 'Placa ' + slot.position + ' · ' + slot.printer.name
    + ' · ' + (slot.items.map(item => item.product.sku + ' × ' + item.quantity.toFixed()).sort().join(', ') || 'sem peças')
    + ' · ' + (slot.plannedStart?.toISOString() ?? 'sem início') + ' · ' + slot.minutes + ' min');

const forecastReachDays = 31;

/**
 * What open quotes expect to print, shown apart from the orders. A forecast books nothing, so it never blocks a start.
 * The search goes back a few days because the database cannot add the minutes to the start.
 */
export const forecastWhere = (printerId: string, { start, end }: { start: Date; end: Date }, ignoreQuoteId?: string): Prisma.QuoteSlotWhereInput => ({
  printerId, plannedStart: { lt: end, gt: new Date(start.getTime() - forecastReachDays * 86_400_000) },
  quote: { status: { in: ['DRAFT', 'SENT'] }, ...(ignoreQuoteId ? { id: { not: ignoreQuoteId } } : {}) },
});
export const forecastFields = { position: true, plannedStart: true, minutes: true, quote: { select: { number: true, _count: { select: { slots: true } } } } } as const;
export type ForecastSlot = { position: number; plannedStart: Date | null; minutes: number; quote: { number: number; _count: { slots: number } } };

export const forecastWithin = (slots: ForecastSlot[], window: { start: Date; end: Date }) => slots
  .flatMap(slot => {
    if (!slot.plannedStart) return [];
    const period = { start: slot.plannedStart, end: endOf({ plannedStart: slot.plannedStart, minutes: slot.minutes }) };
    return overlaps(period, window) ? [{ number: slot.quote.number, ...(slot.quote._count.slots > 1 ? { plate: slot.position } : {}), ...period }] : [];
  })
  .sort((a, b) => a.start.getTime() - b.start.getTime());
