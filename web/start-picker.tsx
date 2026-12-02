import { useEffect, useMemo, useState } from 'react';
import { MonthGrid, useMonth } from './month-grid';
import { BusyPeriod, clashingPeriods, dayPeriods, localDay, monthDays, periodName } from './slots';
import { useData } from './ui';

/** Days read past the grid, so a long print started on its last days still sees the orders ahead. The API allows 62 days in all. */
const marginDays = 20;

/** Shows the date only when the period leaves the chosen day. */
function periodTime(value: string, day: string) {
  const date = new Date(value);
  const hour = date.toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' });
  return localDay(date) === day ? hour : date.toLocaleDateString('pt-BR', { day: '2-digit', month: '2-digit' }) + ' ' + hour;
}
const periodText = (period: BusyPeriod, day: string) => periodTime(period.start, day) + ' – ' + periodTime(period.end, day);

/**
 * Picks a day, shows what holds the printer on it, and takes any start outside those periods.
 * A forecast books nothing: the start is optional, a busy time only warns, and the day alone is enough to look at the agenda.
 * Open quotes show apart, with a hollow dot: they book nothing, so they never block. `siblings` are the other groups of the same document.
 */
export function StartPicker({
  printerId, minutes, value, onChange, onBlocked, ignoreOrderId, ignoreQuoteId, siblings = [], keepValue = false, forecast = false, title, path = 'production/orders/schedule',
}: {
  printerId: string; minutes: number; value: string; onChange: (value: string) => void; onBlocked?: (reason: string) => void;
  ignoreOrderId?: string; ignoreQuoteId?: string; siblings?: BusyPeriod[]; keepValue?: boolean; forecast?: boolean; title?: string; path?: string;
}) {
  const { month, move } = useMonth(value.slice(0, 10));
  const [day, setDay] = useState(value.slice(0, 10));
  const [hour, setHour] = useState(value.slice(11, 16));
  const days = useMemo(() => monthDays(month.year, month.month), [month]);
  const last = days[days.length - 1];
  const query = new URLSearchParams({
    printerId, from: days[0].toISOString(), to: new Date(last.getFullYear(), last.getMonth(), last.getDate() + 1 + marginDays).toISOString(),
    ...(ignoreOrderId ? { ignoreOrderId } : {}), ...(ignoreQuoteId ? { ignoreQuoteId } : {}),
  });
  const { data, error, loading, reload } = useData<{ busy: BusyPeriod[]; forecast?: BusyPeriod[] }>(printerId ? path + '?' + query : null);
  // The other groups are compared by content, as the parent builds a new list on every render.
  const ownKey = siblings.map(period => period.group + period.start + period.end).join();
  const busy = useMemo(() => data && [...data.busy, ...siblings].sort((a, b) => a.start.localeCompare(b.start)), [data, ownKey]);
  const quotes = useMemo(() => data?.forecast ?? [], [data]);
  const openDay = days.find(item => localDay(item) === day);
  const periods = useMemo(() => busy && openDay ? dayPeriods(openDay, busy) : [], [busy, openDay]);
  const planned = useMemo(() => openDay ? dayPeriods(openDay, quotes) : [], [quotes, openDay]);
  // An order saved before the rule may overlap another, and keeping its time stays allowed.
  const clashes = useMemo(() => busy && openDay && value && !keepValue ? clashingPeriods(value, minutes, busy) : [], [busy, openDay, value, minutes, keepValue]);
  const warning = clashes.length ? 'Horário ocupado: conflita com ' + clashes.map(period => periodName(period) + ' (' + periodText(period, day) + ')').join(' e ') + '.' : '';

  // Another month's agenda says nothing about the chosen time, so the last answer stands until its month is back.
  useEffect(() => {
    if (keepValue) onBlocked?.('');
    else if (busy && openDay) onBlocked?.(warning);
  }, [busy, openDay, warning, keepValue]);

  const choose = (nextDay: string, nextHour: string) => {
    setDay(nextDay);
    setHour(nextHour);
    onChange(nextDay && nextHour ? nextDay + 'T' + nextHour : '');
  };

  const heading = title ?? (forecast ? 'Agenda e início previsto' : 'Início previsto');
  return <div className="start-picker" role="group" aria-label={heading}>
    <MonthGrid title={heading} month={month} move={move} pick={key => choose(key, hour)} look={(item, key) => {
      const taken = busy ? dayPeriods(item, busy).length : 0;
      const expected = dayPeriods(item, quotes).length;
      const label = [taken && taken + (taken === 1 ? ' impressão agendada' : ' impressões agendadas'), expected && expected + (expected === 1 ? ' previsão de orçamento' : ' previsões de orçamento')];
      return { classes: [key === day && 'chosen', taken > 0 && 'taken', expected > 0 && 'forecast'], pressed: key === day, label: label.filter(Boolean).join(', ') || undefined };
    }} />
    <p className="calendar-legend hint" aria-hidden="true"><span className="dot taken" />Ordem de produção<span className="dot forecast" />Previsão de orçamento, sem reserva</p>
    {error && <p role="alert" className="alert">{error} <button type="button" className="btn ghost small" onClick={() => void reload()}>Tentar de novo</button></p>}
    {!printerId ? <p className="hint">Escolha a impressora para ver a agenda.</p>
      : !day ? <p className="hint">Escolha um dia para ver os horários ocupados.</p>
      : loading && !data ? <p className="hint">Carregando agenda…</p>
      : openDay && data && <div className="start-picker-agenda">
        <strong>Ocupado em {openDay.toLocaleDateString('pt-BR', { weekday: 'long', day: '2-digit', month: '2-digit' })}</strong>
        {periods.length || planned.length ? <ul className="start-picker-busy">
          {periods.map(period => <li key={'o' + period.number + '-' + (period.group ?? 0) + (period.own ? 'own' : '')} className={clashes.includes(period) ? 'blocking' : undefined}>
            <span>{periodText(period, day)}</span><span>{period.own ? 'Grupo ' + period.group + ' deste documento'
              : 'Ordem #' + period.number + (period.group ? ' · grupo ' + period.group : '')}</span>
          </li>)}
          {planned.map(period => <li key={'q' + period.number + '-' + (period.group ?? 0)} className="forecast">
            <span>{periodText(period, day)}</span><span>Orçamento #{period.number}{period.group ? ' · grupo ' + period.group : ''} · previsão</span>
          </li>)}
        </ul> : <p className="hint">Nenhum horário ocupado neste dia.</p>}
      </div>}
    <label>{forecast ? 'Horário de início (opcional)' : 'Horário de início'}
      <input name="startTime" type="time" required={!forecast} disabled={!day} aria-invalid={Boolean(warning) && !forecast} value={hour} onChange={event => choose(day, event.target.value)} />
      {forecast && <span className="hint">Sem horário, o dia serve só para consulta e nenhum início é guardado.</span>}
    </label>
    {forecast && (day || hour) && <button type="button" className="btn ghost small" style={{ justifySelf: 'start' }} onClick={() => choose('', '')}>Limpar início previsto</button>}
    {warning && (forecast
      ? <div role="status" className="info">{warning} Você pode salvar, mas precisará de um horário livre para aprovar.</div>
      : <p role="alert" className="alert">{warning}</p>)}
  </div>;
}
