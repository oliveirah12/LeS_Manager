import { useState, type ReactNode } from 'react';
import { ChevronLeft, ChevronRight } from 'lucide-react';
import { localDay, monthDays } from './slots';

const weekdays = ['Dom', 'Seg', 'Ter', 'Qua', 'Qui', 'Sex', 'Sáb'];
export type Month = { year: number; month: number };
/** How one day is drawn: extra classes such as "chosen" or "taken", a longer spoken label and whether it can be picked. */
export type DayLook = { classes?: (string | false | undefined)[]; label?: string; pressed?: boolean; disabled?: boolean };

/** The month of a "YYYY-MM-DD" day, or of today when the day is empty. */
export function monthOf(day: string): Month {
  const anchor = day ? new Date(day + 'T12:00') : new Date();
  return { year: anchor.getFullYear(), month: anchor.getMonth() };
}

/** Keeps the month shown by a calendar. */
export function useMonth(day: string) {
  const [month, setMonth] = useState(() => monthOf(day));
  const move = (step: number) => setMonth(current => {
    const next = new Date(current.year, current.month + step, 1);
    return { year: next.getFullYear(), month: next.getMonth() };
  });
  return { month, setMonth, move };
}

/** A month of six full weeks with its own navigation. The agenda and the period filters share it. */
export function MonthGrid({ title, month, move, look, pick }: {
  title: ReactNode; month: Month; move: (step: number) => void; look: (date: Date, key: string) => DayLook; pick: (key: string) => void;
}) {
  const [today] = useState(() => localDay(new Date()));
  const days = monthDays(month.year, month.month);
  return <>
    <div className="calendar-head">
      <strong>{title}</strong>
      <div className="calendar-month">
        <button type="button" className="icon-button" aria-label="Mês anterior" onClick={() => move(-1)}><ChevronLeft size={18} aria-hidden="true" /></button>
        <span aria-live="polite">{new Date(month.year, month.month, 1).toLocaleDateString('pt-BR', { month: 'long', year: 'numeric' })}</span>
        <button type="button" className="icon-button" aria-label="Próximo mês" onClick={() => move(1)}><ChevronRight size={18} aria-hidden="true" /></button>
      </div>
    </div>
    <div className="calendar-days">
      {weekdays.map(name => <span key={name} className="calendar-weekday" aria-hidden="true">{name}</span>)}
      {days.map(date => {
        const key = localDay(date);
        const day = look(date, key);
        const classes = ['calendar-day', date.getMonth() !== month.month && 'outside', key === today && 'today', ...(day.classes ?? [])];
        return <button type="button" key={key} className={classes.filter(Boolean).join(' ')} aria-pressed={day.pressed ?? false} disabled={day.disabled}
          aria-label={date.toLocaleDateString('pt-BR', { dateStyle: 'long' }) + (day.label ? ', ' + day.label : '')}
          onClick={() => pick(key)}>{date.getDate()}</button>;
      })}
    </div>
  </>;
}
