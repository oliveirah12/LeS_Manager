import { Controller, Get, Inject, Injectable } from '@nestjs/common';
import { Require } from '../access/access';
import { brazilToday } from '../receivables/rules';
import { Database, dayRange } from '../shared';
import { plateStatus } from './orders';

const dayOfBrazil = new Intl.DateTimeFormat('sv-SE', { timeZone: 'America/Sao_Paulo' });

/** The calendar day `days` after `day`, both as YYYY-MM-DD. */
export function addDays(day: string, days: number) {
  return new Date(Date.parse(day + 'T12:00:00Z') + days * 86400000).toISOString().slice(0, 10);
}

/** Monday to Sunday of the week that holds `day`. */
export function weekOf(day: string) {
  const monday = addDays(day, -((new Date(day + 'T12:00:00Z').getUTCDay() + 6) % 7));
  return Array.from({ length: 7 }, (_, index) => addDays(monday, index));
}

/** How many moments fall on each day, in Brasília time. Days without any count zero. */
export function countByDay(days: string[], moments: Date[]) {
  const counts = new Map(days.map(day => [day, 0]));
  for (const moment of moments) {
    const day = dayOfBrazil.format(moment);
    if (counts.has(day)) counts.set(day, counts.get(day)! + 1);
  }
  return days.map(day => ({ day, plates: counts.get(day)! }));
}

@Injectable()
export class ProductionSummaryService {
  constructor(@Inject(Database) private db: Database) {}

  /** What the home page shows of production: finished plates, the week, the open orders and today's plates. */
  async summary() {
    const today = brazilToday();
    const week = weekOf(today);
    const recent = dayRange(addDays(today, -29), today)!;
    const before = dayRange(addDays(today, -59), addDays(today, -30))!;
    const live = { order: { status: { not: 'CANCELED' as const } } };
    const [last30, previous30, finished, open, done, plates] = await Promise.all([
      this.db.productionSlot.count({ where: { ...live, finishedAt: recent } }),
      this.db.productionSlot.count({ where: { ...live, finishedAt: before } }),
      this.db.productionSlot.findMany({ where: { ...live, finishedAt: dayRange(week[0], week[6]) }, select: { finishedAt: true } }),
      this.db.productionOrder.groupBy({ by: ['status'], where: { status: { in: ['PLANNED', 'PRINTING'] } }, _count: true }),
      this.db.productionOrder.count({ where: { status: 'DONE', finishedAt: recent } }),
      // Today's plates, plus any still printing from an earlier day.
      this.db.productionSlot.findMany({
        where: { ...live, OR: [{ plannedStart: dayRange(today, today) }, { startedAt: { not: null }, finishedAt: null }] },
        select: {
          position: true, plannedStart: true, startedAt: true, finishedAt: true, printer: { select: { name: true } },
          order: { select: { id: true, number: true } }, items: { select: { quantity: true, product: { select: { name: true } } } },
        },
      }),
    ]);
    const count = (status: 'PLANNED' | 'PRINTING') => open.find(row => row.status === status)?._count ?? 0;
    return {
      plates: { last30, previous30 },
      week: countByDay(week, finished.map(slot => slot.finishedAt!)),
      orders: { planned: count('PLANNED'), printing: count('PRINTING'), done },
      today: plates
        .map(slot => ({
          orderId: slot.order.id, orderNumber: slot.order.number, position: slot.position, printer: slot.printer.name, status: plateStatus(slot),
          start: (slot.startedAt ?? slot.plannedStart)!.toISOString(),
          pieces: slot.items.map(item => item.quantity.toFixed() + ' × ' + item.product.name).join(', '),
        }))
        .sort((a, b) => a.start.localeCompare(b.start)),
    };
  }
}

@Controller('production/summary')
export class ProductionSummaryController {
  constructor(@Inject(ProductionSummaryService) private production: ProductionSummaryService) {}

  @Require('production:view')
  @Get()
  summary() { return this.production.summary(); }
}
