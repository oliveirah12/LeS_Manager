import { ProductionStatus } from '@prisma/client';

export type Period = { start: Date; end: Date };
/** `group` is the plate group of the order, when the order prints in more than one session. */
export type ScheduledOrder = {
  number: number; group?: number; status: ProductionStatus; plannedStart: Date; expectedEnd: Date; startedAt: Date | null; finishedAt: Date | null;
};

/** When an order holds its printer. A late print keeps it until someone finishes or cancels the order. */
export function busyPeriod(order: ScheduledOrder, now: Date): Period | null {
  if (order.status === 'CANCELED') return null;
  if (order.status === 'PLANNED') return { start: order.plannedStart, end: order.expectedEnd };
  const start = order.startedAt ?? order.plannedStart;
  if (order.status === 'DONE') return { start, end: order.finishedAt ?? order.expectedEnd };
  return { start, end: order.expectedEnd > now ? order.expectedEnd : now };
}

/** Ends are open, so a print may start at the exact minute the previous one ends. */
export const overlaps = (a: Period, b: Period) => a.start < b.end && b.start < a.end;

/** Whole periods, even past the window, so the calendar knows whether a print started near its edge still fits. */
export const busyWithin = (orders: ScheduledOrder[], window: Period, now: Date) => orders
  .flatMap(order => {
    const busy = busyPeriod(order, now);
    return busy && overlaps(busy, window) ? [{ number: order.number, ...(order.group ? { group: order.group } : {}), start: busy.start, end: busy.end }] : [];
  })
  .sort((a, b) => a.start.getTime() - b.start.getTime());

export function findClash<T extends ScheduledOrder>(orders: T[], period: Period, now: Date) {
  for (const order of orders) {
    const busy = busyPeriod(order, now);
    if (busy && overlaps(busy, period)) return { order, busy };
  }
  return null;
}
