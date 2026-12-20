import { useEffect, useRef, useState } from 'react';
import { CalendarRange } from 'lucide-react';
import { rangePresets, rangeSummary, type DayRange } from './format';
import { MonthGrid, monthOf, useMonth } from './month-grid';
import { Modal, today, useClosePanel } from './ui';

/**
 * Two calendars, "De" on the left and "Até" on the right. Each side blocks the days that would put the period
 * out of order, and the days between both ends are shaded. Clicking a chosen day again clears that end.
 */
export function RangeCalendars({ value, onChange }: { value: DayRange; onChange: (value: DayRange) => void }) {
  const start = useMonth(value.from);
  const end = useMonth(value.to || value.from);
  const between = (key: string) => Boolean(value.from && value.to && key > value.from && key < value.to);
  const side = (name: keyof DayRange, title: string, month: ReturnType<typeof useMonth>) => {
    const other = name === 'from' ? 'to' : 'from';
    return <div className="date-range-calendar" role="group" aria-label={title}>
      <MonthGrid title={title} month={month.month} move={month.move}
        pick={key => onChange({ ...value, [name]: value[name] === key ? '' : key })}
        look={(_, key) => ({
          pressed: value[name] === key,
          classes: [value[name] === key && 'chosen', (value[other] === key || between(key)) && 'in-range'],
          disabled: name === 'from' ? Boolean(value.to && key > value.to) : Boolean(value.from && key < value.from),
        })} />
    </div>;
  };
  return <div className="date-range">
    <div className="actions">{rangePresets(today()).map(preset => <button type="button" key={preset.id} className="btn secondary small" onClick={() => {
      onChange(preset.range);
      start.setMonth(monthOf(preset.range.from));
      end.setMonth(monthOf(preset.range.to));
    }}>{preset.name}</button>)}</div>
    <div className="date-range-calendars">
      {side('from', 'De', start)}
      {side('to', 'Até', end)}
    </div>
    <p className="hint" aria-live="polite">{rangeSummary(value)}</p>
  </div>;
}

/**
 * A period filter inside a form: a button with the chosen days that opens the calendars in a panel.
 * Hidden fields carry the days under the usual names, so the form, the API and the address stay as they were.
 */
export function DateRangeField({ label, from = '', to = '' }: { label: string; from?: string; to?: string }) {
  const [range, setRange] = useState<DayRange>({ from, to });
  const field = useRef<HTMLInputElement>(null);
  // "Limpar" resets the filter form, and the period goes back with it.
  useEffect(() => {
    const form = field.current?.form;
    if (!form) return;
    const reset = () => setRange({ from: '', to: '' });
    form.addEventListener('reset', reset);
    return () => form.removeEventListener('reset', reset);
  }, []);
  return <div className="date-range-field">
    <span className="label">{label}</span>
    <input ref={field} type="hidden" name="from" value={range.from} />
    <input type="hidden" name="to" value={range.to} />
    <RangeButton label={label} range={range} apply={setRange} />
  </div>;
}

/** The chosen days on a button that opens the calendars. */
export function RangeButton({ label, range, apply }: { label: string; range: DayRange; apply: (range: DayRange) => void }) {
  const [open, setOpen] = useState(false);
  return <>
    <button type="button" className={'btn secondary' + (!range.from && !range.to ? ' unset' : '')} aria-haspopup="dialog" onClick={() => setOpen(true)}
      aria-label={label + ': ' + rangeSummary(range)}>
      <CalendarRange size={16} aria-hidden="true" />{rangeSummary(range)}
    </button>
    {open && <Modal title={label} subtitle="Escolha o primeiro e o último dia. Um dos lados pode ficar em aberto." wide close={() => setOpen(false)}>
      <RangeDialog initial={range} apply={apply} />
    </Modal>}
  </>;
}

function RangeDialog({ initial, apply }: { initial: DayRange; apply: (range: DayRange) => void }) {
  const [draft, setDraft] = useState(initial);
  const close = useClosePanel()!;
  return <div className="date-range">
    <RangeCalendars value={draft} onChange={setDraft} />
    <div className="actions">
      <button type="button" className="btn" onClick={() => { apply(draft); close(); }}>Aplicar</button>
      <button type="button" className="btn secondary" onClick={() => setDraft({ from: '', to: '' })}>Limpar datas</button>
      <button type="button" className="btn ghost" onClick={close}>Cancelar</button>
    </div>
  </div>;
}
