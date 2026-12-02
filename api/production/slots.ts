import { BadRequestException, ConflictException } from '@nestjs/common';
import { Prisma, ProductionStatus } from '@prisma/client';
import { z } from 'zod';
import { idField } from '../shared';
import { printerHourCost, sumValues } from '../stock/cost';
import { overlaps, ScheduledOrder } from './schedule';

/*
 * Print sessions: the plates of an order or a quote may print on different days or printers. Each session has its own
 * printer, start and time, and the document's own fields sum them up so lists, reports and older readers keep working.
 */

export const platesField = z.number().int('Informe as placas em números inteiros, de 1 a 1.000').min(1, 'Informe as placas em números inteiros, de 1 a 1.000')
  .max(1000, 'Informe as placas em números inteiros, de 1 a 1.000');
export const slotMinutesField = z.number().int().positive().max(1000000);
export type SlotPlan = { plates: number | null; printerId: string; plannedStart: Date; minutes: number };
const startField = z.iso.datetime().transform(value => new Date(value));
const groupFields = { plates: platesField.nullable().default(null), printerId: idField, minutes: slotMinutesField };
/** The groups of an order: each one books its printer. */
export const orderSlotsField = z.array(z.object({ ...groupFields, plannedStart: startField })).min(1).max(20).optional();
/** The groups of a quote: a forecast, so each start is optional. */
export const quoteSlotsField = z.array(z.object({ ...groupFields, plannedStart: startField.nullable().default(null) })).min(1).max(20).optional();

type Machine = { powerWatts: Prisma.Decimal; hourlyCost: Prisma.Decimal };
/** The machine cost of some minutes on one printer, with the current energy rate. */
export const machineCostOf = (printer: Machine, energyRate: Prisma.Decimal, minutes: number) =>
  printerHourCost(printer.powerWatts, energyRate, printer.hourlyCost).times(minutes).div(60).toDecimalPlaces(12);
/** Each group pays the hour of its own printer. */
export const slotsMachineCost = (slots: { minutes: number; printer: Machine }[], energyRate: Prisma.Decimal) =>
  sumValues(slots.map(slot => machineCostOf(slot.printer, energyRate, slot.minutes))).toDecimalPlaces(12);

/** The sessions sent by the form, or the single printer, start and time of older clients. */
export function slotsOf(data: { slots?: SlotPlan[]; printerId?: string; plannedStart?: Date; estimatedMinutes?: number }): SlotPlan[] {
  if (data.slots?.length) return data.slots;
  if (!data.printerId || !data.plannedStart || !data.estimatedMinutes) throw new BadRequestException('Informe a impressora, o início e o tempo de impressão.');
  return [{ plates: null, printerId: data.printerId, plannedStart: data.plannedStart, minutes: data.estimatedMinutes }];
}

export type QuoteSlotPlan = { plates: number | null; printerId: string; plannedStart: Date | null; minutes: number };

/** A quote's groups, or the single printer and time of older clients. Without a start, the one saved before stays. */
export function quoteSlotsOf(data: { slots?: QuoteSlotPlan[]; printerId?: string; plannedStart?: Date | null; estimatedMinutes?: number; printPlates: number | null },
  currentStart: Date | null = null): QuoteSlotPlan[] {
  if (data.slots?.length) return data.slots;
  if (!data.printerId || !data.estimatedMinutes) throw new BadRequestException('Informe a impressora e o tempo de impressão.');
  return [{
    plates: data.printPlates, printerId: data.printerId, minutes: data.estimatedMinutes,
    plannedStart: data.plannedStart === undefined ? currentStart : data.plannedStart,
  }];
}

/** The quote's own fields: the groups' plates when any group has them, the earliest start and the total time. */
export function quoteSlotSummary(slots: QuoteSlotPlan[], printPlates: number | null) {
  const starts = slots.flatMap(slot => slot.plannedStart ? [slot.plannedStart.getTime()] : []);
  const plates = slots.flatMap(slot => slot.plates ?? []);
  return {
    printerId: slots[0].printerId, estimatedMinutes: slots.reduce((sum, slot) => sum + slot.minutes, 0),
    plannedStart: starts.length ? new Date(Math.min(...starts)) : null,
    printPlates: slots.length > 1 && plates.length ? plates.reduce((sum, value) => sum + value, 0) : slots[0].plates ?? printPlates,
  };
}

const endOf = (slot: { plannedStart: Date; minutes: number }) => new Date(slot.plannedStart.getTime() + slot.minutes * 60000);

/** The order's own fields: the first session's printer, the earliest start, the total time and the latest end. */
export function slotSummary(slots: SlotPlan[]) {
  return {
    printerId: slots[0].printerId,
    plannedStart: new Date(Math.min(...slots.map(slot => slot.plannedStart.getTime()))),
    estimatedMinutes: slots.reduce((sum, slot) => sum + slot.minutes, 0),
    expectedEnd: new Date(Math.max(...slots.map(slot => endOf(slot).getTime()))),
  };
}

/** The rows to create, numbered in the order the person listed them. */
export const slotRows = (slots: SlotPlan[]) => slots.map((slot, index) => ({
  position: index + 1, plates: slot.plates, printerId: slot.printerId, plannedStart: slot.plannedStart, minutes: slot.minutes, expectedEnd: endOf(slot),
}));

/** Two sessions of one document never share a printer at the same time. */
export function requireApartSlots(slots: { printerId: string; plannedStart: Date; minutes: number }[]) {
  for (let first = 0; first < slots.length; first++) {
    for (let second = first + 1; second < slots.length; second++) {
      const [a, b] = [slots[first], slots[second]];
      if (a.printerId === b.printerId && overlaps({ start: a.plannedStart, end: endOf(a) }, { start: b.plannedStart, end: endOf(b) })) {
        throw new ConflictException('Os grupos ' + (first + 1) + ' e ' + (second + 1) + ' se sobrepõem na mesma impressora.');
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

/** A session follows its own progress inside the order: waiting, printing or done. A canceled order holds nothing. */
export function slotAsOrder(slot: ScheduledSlot): ScheduledOrder {
  const status: ProductionStatus = slot.order.status === 'CANCELED' ? 'CANCELED' : slot.finishedAt ? 'DONE' : slot.startedAt ? 'PRINTING' : 'PLANNED';
  return {
    number: slot.order.number, ...(slot.order._count.slots > 1 ? { group: slot.position } : {}), status, plannedStart: slot.plannedStart, expectedEnd: slot.expectedEnd, startedAt: slot.startedAt, finishedAt: slot.finishedAt,
  };
}

/** Narrows the search in the database. A running session has no filter on its end because a late one is busy until now. */
export const possibleSlotClashes = ({ start, end }: { start: Date; end: Date }): Prisma.ProductionSlotWhereInput => ({
  order: { status: { not: 'CANCELED' } },
  OR: [
    { startedAt: null, plannedStart: { lt: end }, expectedEnd: { gt: start } },
    { startedAt: { lt: end }, finishedAt: null },
    { startedAt: { lt: end }, finishedAt: { gt: start } },
  ],
});

/** Plain readable lines for the audit, one per session. */
export const slotValues = (slots: { position: number; plates: number | null; printer: { name: string }; plannedStart: Date | null; minutes: number }[]) =>
  slots.map(slot => 'Grupo ' + slot.position + (slot.plates ? ' · ' + slot.plates + (slot.plates === 1 ? ' placa' : ' placas') : '') + ' · ' + slot.printer.name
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
    return overlaps(period, window) ? [{ number: slot.quote.number, ...(slot.quote._count.slots > 1 ? { group: slot.position } : {}), ...period }] : [];
  })
  .sort((a, b) => a.start.getTime() - b.start.getTime());
