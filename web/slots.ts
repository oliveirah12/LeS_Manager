/** What holds a printer. `plate` names the plate of an order with several, and `own` marks another plate of the document being edited. */
export type BusyPeriod = { number: number; plate?: number; own?: boolean; start: string; end: string };

/** How a period is named in a warning: an order, one of its plates, or a plate of this same document. */
export const periodName = (period: BusyPeriod) => period.own ? 'a placa ' + period.plate + ' deste documento'
  : 'a ordem #' + period.number + (period.plate ? ' (placa ' + period.plate + ')' : '');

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
 * Plates: each plate of an order or a quote may print on a different day or printer, with its own printer, time
 * and start. These are the rules of the form; the panel lives in print-plates.tsx.
 */
export type PrintPlate = {
  key: number; printerId: string; hours: string; minutes: string; start: string;
  /** What was saved, so an untouched plate keeps its time even if it overlaps an order saved before the rule. */
  stored?: { printerId: string; minutes: number; start: string };
};
type SavedSlot = { printer: { id: string }; plannedStart: string | null; minutes: number };

export const plateMinutes = (plate: PrintPlate) => Number(plate.hours || 0) * 60 + Number(plate.minutes || 0);
export const validMinutes = (minutes: number) => Number.isInteger(minutes) && minutes > 0;
export const blankPlate = (key: number, printerId = ''): PrintPlate => ({ key, printerId, hours: '', minutes: '', start: '' });

/** The plates saved in a document, or one empty plate for a new one. */
export function platesFrom(slots: SavedSlot[] | undefined): PrintPlate[] {
  if (!slots?.length) return [blankPlate(0)];
  return slots.map((slot, key) => ({
    key, printerId: slot.printer.id,
    hours: slot.minutes >= 60 ? String(Math.floor(slot.minutes / 60)) : '', minutes: slot.minutes % 60 ? String(slot.minutes % 60) : '',
    start: slot.plannedStart ? localValue(new Date(slot.plannedStart)) : '',
    stored: slot.plannedStart ? { printerId: slot.printer.id, minutes: slot.minutes, start: slot.plannedStart } : undefined,
  }));
}

/** A plate nobody touched. Its start field has no seconds, so the saved start is sent and the API reads no move. */
export const untouched = (plate: PrintPlate) => Boolean(plate.stored && plate.printerId === plate.stored.printerId && plateMinutes(plate) === plate.stored.minutes
  && plate.start === localValue(new Date(plate.stored.start)));
const startOf = (plate: PrintPlate) => untouched(plate) ? plate.stored!.start : new Date(plate.start).toISOString();
export const endOf = (plate: PrintPlate) => new Date(new Date(plate.start).getTime() + plateMinutes(plate) * 60000).toISOString();

/** What the API receives. An order needs every start; a quote's start is only a forecast. */
export function platesPayload(plates: PrintPlate[], forecast: boolean) {
  return plates.map((plate, index) => {
    const name = plates.length > 1 ? ' da placa ' + (index + 1) : '';
    if (!plate.printerId) throw new Error('Escolha a impressora' + name + '.');
    if (!validMinutes(plateMinutes(plate))) throw new Error('Informe o tempo de impressão' + name + ' em horas e minutos inteiros.');
    if (!forecast && !plate.start) throw new Error('Escolha o dia e o horário de início' + name + '.');
    return { printerId: plate.printerId, minutes: plateMinutes(plate), plannedStart: plate.start ? startOf(plate) : null };
  });
}

/** The other plates of the same document on a printer, so the calendar shows them as busy too. */
export const siblingsOf = (plates: { key: number; printerId: string; start: string; minutes: number }[], key: number, printerId: string): BusyPeriod[] => plates
  .flatMap((plate, index) => plate.key !== key && plate.printerId === printerId && plate.start && validMinutes(plate.minutes) ? [{
    number: 0, plate: index + 1, own: true, start: new Date(plate.start).toISOString(),
    end: new Date(new Date(plate.start).getTime() + plate.minutes * 60000).toISOString(),
  }] : []);
