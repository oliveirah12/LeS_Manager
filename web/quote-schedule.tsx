import { useMemo, useState } from 'react';
import { MonthGrid, useMonth } from './month-grid';
import { BusyPeriod, dayPeriods, localDay, monthDays } from './slots';
import { Select, useData } from './ui';

const time = (value: string) => new Date(value).toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' });

/**
 * A calendar to look at, not to book: the plates already scheduled or printing on a printer, so whoever quotes can promise a
 * deadline. The quote holds no printer, so nothing here is reserved.
 */
export function QuoteSchedule({ printers }: { printers: { id: string; name: string }[] }) {
  const [printerId, setPrinterId] = useState(printers[0]?.id ?? '');
  const { month, move } = useMonth('');
  const [day, setDay] = useState(localDay(new Date()));
  const days = useMemo(() => monthDays(month.year, month.month), [month]);
  const last = days[days.length - 1];
  const query = new URLSearchParams({ printerId, from: days[0].toISOString(), to: new Date(last.getFullYear(), last.getMonth(), last.getDate() + 1).toISOString() });
  const { data, error, loading } = useData<{ busy: BusyPeriod[] }>(printerId ? 'quotes/schedule?' + query : null);
  const openDay = days.find(item => localDay(item) === day);
  const periods = data && openDay ? dayPeriods(openDay, data.busy) : [];
  if (!printers.length) return <p className="hint">Nenhuma impressora ativa.</p>;
  return <div className="stack">
    <Select name="schedulePrinter" label="Impressora" options={printers} defaultValue={printerId} onChange={setPrinterId} />
    <div className="start-picker" role="group" aria-label="Agenda da impressora">
      <MonthGrid title="Agenda da impressora" month={month} move={move} pick={setDay} look={(item, key) => {
        const taken = data ? dayPeriods(item, data.busy).length : 0;
        return { classes: [key === day && 'chosen', taken > 0 && 'taken'], pressed: key === day,
          label: taken ? taken + (taken === 1 ? ' placa agendada' : ' placas agendadas') : undefined };
      }} />
      <p className="calendar-legend hint" aria-hidden="true"><span className="dot taken" />Placa agendada ou em impressão</p>
      {error && <p role="alert" className="alert">{error}</p>}
      {loading && !data ? <p className="hint">Carregando agenda…</p> : openDay && <div className="start-picker-agenda">
        <strong>Ocupado em {openDay.toLocaleDateString('pt-BR', { weekday: 'long', day: '2-digit', month: '2-digit' })}</strong>
        {periods.length ? <ul className="start-picker-busy">
          {periods.map(period => <li key={period.number + '-' + (period.plate ?? 0) + period.start}>
            <span>{time(period.start)} – {time(period.end)}</span><span>{'Ordem #' + period.number + (period.plate ? ' · placa ' + period.plate : '')}</span>
          </li>)}
        </ul> : <p className="hint">Nenhuma placa neste dia.</p>}
      </div>}
    </div>
  </div>;
}
