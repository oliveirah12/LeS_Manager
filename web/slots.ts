/** What holds a printer. `group` names the plate group, and `own` marks another group of the document being edited. */
export type BusyPeriod = { number: number; group?: number; own?: boolean; start: string; end: string };

/** How a period is named in a warning: an order, one of its groups, or a group of this same document. */
export const periodName = (period: BusyPeriod) => period.own ? 'o grupo ' + period.group + ' deste documento'
  : 'a ordem #' + period.number + (period.group ? ' (grupo ' + period.group + ')' : '');

const pad = (value: number) => String(value).padStart(2, '0');
const time = (value: string) => new Date(value).getTime();

export const localDay = (date: Date) => date.getFullYear() + '-' + pad(date.getMonth() + 1) + '-' + pad(date.getDate());
/** The same text a datetime-local field holds, in the browser's time zone. */
export const localValue = (date: Date) => localDay(date) + 'T' + pad(date.getHours()) + ':' + pad(date.getMinutes());

/** Six full weeks from Sunday, so the calendar keeps its height from one month to the next. */
export function monthDays(year: number, month: number) {
  const offset = new Date(year, month, 1).getDay();
  return Array.from({ length: 42 }, (_, index) => new Date(year, month, 1 - offset + index));
}

/** Everything that holds the printer on a day, including prints that cross midnight. */
export function dayPeriods(day: Date, busy: BusyPeriod[]) {
  const start = new Date(day.getFullYear(), day.getMonth(), day.getDate()).getTime();
  const end = new Date(day.getFullYear(), day.getMonth(), day.getDate() + 1).getTime();
  return busy.filter(period => time(period.start) < end && start < time(period.end));
}

/** What blocks a start. Before the duration is known, the start itself still counts as one minute. */
export function clashingPeriods(value: string, minutes: number, busy: BusyPeriod[]) {
  const start = time(value);
  if (!Number.isFinite(start)) return [];
  const end = start + Math.max(minutes, 1) * 60000;
  return busy.filter(period => start < time(period.end) && time(period.start) < end);
}

/**
 * Plate groups: the plates of an order or a quote may print on different days or printers, each group with its own printer,
 * time and start. These are the rules of the form; the panel lives in print-groups.tsx.
 */
export type PrintGroup = {
  key: number; plates: string; printerId: string; hours: string; minutes: string; start: string;
  /** What was saved, so an untouched group keeps its time even if it overlaps an order saved before the rule. */
  stored?: { printerId: string; minutes: number; start: string };
};
type SavedSlot = { plates: number | null; printer: { id: string }; plannedStart: string | null; minutes: number };

export const groupMinutes = (group: PrintGroup) => Number(group.hours || 0) * 60 + Number(group.minutes || 0);
export const validMinutes = (minutes: number) => Number.isInteger(minutes) && minutes > 0;
export const blankGroup = (key: number, printerId = ''): PrintGroup => ({ key, plates: '', printerId, hours: '', minutes: '', start: '' });

/** The groups saved in a document, or one empty group for a new one. */
export function groupsFrom(slots: SavedSlot[] | undefined): PrintGroup[] {
  if (!slots?.length) return [blankGroup(0)];
  return slots.map((slot, key) => ({
    key, plates: slot.plates?.toString() ?? '', printerId: slot.printer.id,
    hours: slot.minutes >= 60 ? String(Math.floor(slot.minutes / 60)) : '', minutes: slot.minutes % 60 ? String(slot.minutes % 60) : '',
    start: slot.plannedStart ? localValue(new Date(slot.plannedStart)) : '',
    stored: slot.plannedStart ? { printerId: slot.printer.id, minutes: slot.minutes, start: slot.plannedStart } : undefined,
  }));
}

/** A group nobody touched. Its start field has no seconds, so the saved start is sent and the API reads no move. */
export const untouched = (group: PrintGroup) => Boolean(group.stored && group.printerId === group.stored.printerId && groupMinutes(group) === group.stored.minutes
  && group.start === localValue(new Date(group.stored.start)));
const startOf = (group: PrintGroup) => untouched(group) ? group.stored!.start : new Date(group.start).toISOString();
export const endOf = (group: PrintGroup) => new Date(new Date(group.start).getTime() + groupMinutes(group) * 60000).toISOString();

/** What the API receives. An order needs every start; a quote's start is only a forecast. */
export function groupsPayload(groups: PrintGroup[], forecast: boolean) {
  return groups.map((group, index) => {
    const name = groups.length > 1 ? ' do grupo ' + (index + 1) : '';
    const plates = group.plates.trim();
    if (!group.printerId) throw new Error('Escolha a impressora' + name + '.');
    if (!validMinutes(groupMinutes(group))) throw new Error('Informe o tempo de impressão' + name + ' em horas e minutos inteiros.');
    if (!forecast && !group.start) throw new Error('Escolha o dia e o horário de início' + name + '.');
    if (plates && !(/^\d+$/.test(plates) && Number(plates) >= 1 && Number(plates) <= 1000)) throw new Error('Informe as placas' + name + ' em números inteiros, de 1 a 1.000.');
    return { plates: plates ? Number(plates) : null, printerId: group.printerId, minutes: groupMinutes(group), plannedStart: group.start ? startOf(group) : null };
  });
}

/** The other groups of the same document on a printer, so the calendar shows them as busy too. */
export const siblingsOf = (groups: { key: number; printerId: string; start: string; minutes: number }[], key: number, printerId: string): BusyPeriod[] => groups
  .flatMap((group, index) => group.key !== key && group.printerId === printerId && group.start && validMinutes(group.minutes) ? [{
    number: 0, group: index + 1, own: true, start: new Date(group.start).toISOString(),
    end: new Date(new Date(group.start).getTime() + group.minutes * 60000).toISOString(),
  }] : []);
