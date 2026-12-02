import { useState } from 'react';
import { CalendarClock, Plus, Trash2 } from 'lucide-react';
import { duration } from './format';
import { blankGroup, endOf, groupMinutes, PrintGroup, siblingsOf, untouched, validMinutes } from './slots';
import { StartPicker } from './start-picker';
import { Badge, dateTime, Modal, Select, useClosePanel } from './ui';

export { groupsFrom, groupsPayload, siblingsOf, type PrintGroup } from './slots';

type Printer = { id: string; name: string };
const plural = (count: number, one: string, many: string) => count + ' ' + (count === 1 ? one : many);

/**
 * Plate groups: the form shows only what was decided, and the groups are planned in a panel with one calendar each.
 * The rules live in slots.ts, so they are tested without React.
 */
export function PrintGroups({ groups, setGroups, printers, forecast = false, path, ignoreOrderId, ignoreQuoteId, suggestion, blocked, setBlocked }: {
  groups: PrintGroup[]; setGroups: (update: (groups: PrintGroup[]) => PrintGroup[]) => void; printers: Printer[]; forecast?: boolean; path?: string;
  ignoreOrderId?: string; ignoreQuoteId?: string; suggestion: number | null;
  blocked: Record<number, string>; setBlocked: (update: (blocked: Record<number, string>) => Record<number, string>) => void;
}) {
  const [open, setOpen] = useState(false);
  const total = groups.reduce((sum, group) => sum + (validMinutes(groupMinutes(group)) ? groupMinutes(group) : 0), 0);
  const plates = groups.reduce((sum, group) => sum + (Number(group.plates) || 0), 0);
  const ready = groups.every(group => group.printerId && validMinutes(groupMinutes(group)));
  return <div className="print-groups">
    <ul className="print-groups-list">
      {groups.map((group, index) => {
        const printer = printers.find(item => item.id === group.printerId)?.name;
        const minutes = groupMinutes(group);
        const warning = blocked[group.key] ? 'Horário ocupado' : !printer || !validMinutes(minutes) ? 'Incompleto' : !forecast && !group.start ? 'Sem início' : null;
        return <li key={group.key}>
          <strong>{groups.length > 1 ? 'Grupo ' + (index + 1) : 'Impressão'}{group.plates.trim() ? ' · ' + plural(Number(group.plates), 'placa', 'placas') : ''}</strong>
          <span className="hint">
            {[printer ?? 'Sem impressora', validMinutes(minutes) ? duration(minutes) : null,
              group.start ? dateTime(group.start) + (validMinutes(minutes) ? ' até ' + dateTime(endOf(group)) : '') : forecast ? 'sem início previsto' : null]
              .filter(Boolean).join(' · ')}
            {warning && <> <Badge tone="warn">{warning}</Badge></>}
          </span>
        </li>;
      })}
    </ul>
    <div className="section-head">
      <span className="hint">{groups.length > 1 && ready ? 'Total: ' + (plates ? plural(plates, 'placa', 'placas') + ' · ' : '') + duration(total) : ''}</span>
      <button type="button" className="btn secondary small" aria-haspopup="dialog" onClick={() => setOpen(true)}>
        <CalendarClock size={14} aria-hidden="true" />Agendar placas</button>
    </div>
    {open && <Modal wide title="Agendar placas" close={() => setOpen(false)}
      subtitle={forecast ? 'Cada grupo pode ir para outro dia ou impressora. O início é só uma previsão e não reserva a impressora.'
        : 'Cada grupo pode ir para outro dia ou impressora e reserva a sua impressora no horário escolhido.'}>
      <GroupsPanel groups={groups} setGroups={setGroups} printers={printers} forecast={forecast} path={path} ignoreOrderId={ignoreOrderId}
        ignoreQuoteId={ignoreQuoteId} suggestion={suggestion} setBlocked={setBlocked} />
    </Modal>}
  </div>;
}

function GroupsPanel({ groups, setGroups, printers, forecast, path, ignoreOrderId, ignoreQuoteId, suggestion, setBlocked }: {
  groups: PrintGroup[]; setGroups: (update: (groups: PrintGroup[]) => PrintGroup[]) => void; printers: Printer[]; forecast: boolean; path?: string;
  ignoreOrderId?: string; ignoreQuoteId?: string; suggestion: number | null;
  setBlocked: (update: (blocked: Record<number, string>) => Record<number, string>) => void;
}) {
  const close = useClosePanel();
  const change = (key: number, values: Partial<PrintGroup>) => setGroups(items => items.map(item => item.key === key ? { ...item, ...values } : item));
  const remove = (key: number) => {
    setGroups(items => items.filter(item => item.key !== key));
    setBlocked(items => Object.fromEntries(Object.entries(items).filter(([item]) => Number(item) !== key)));
  };
  const timed = groups.map(group => ({ key: group.key, printerId: group.printerId, start: group.start, minutes: groupMinutes(group) }));
  const first = groups[0];
  return <div className="stack">
    {suggestion !== null && groups.length === 1 && !first.hours.trim() && !first.minutes.trim() && <div className="section-head">
      <span className="hint">Pela ficha técnica: <strong>{duration(suggestion)}</strong></span>
      <button type="button" className="btn secondary small" onClick={() => change(first.key, {
        hours: suggestion >= 60 ? String(Math.floor(suggestion / 60)) : '', minutes: suggestion % 60 ? String(suggestion % 60) : '',
      })}>Usar sugestão</button>
    </div>}
    {groups.map((group, index) => {
      const name = 'Grupo ' + (index + 1);
      const minutes = groupMinutes(group);
      return <fieldset className="print-group" key={group.key}>
        <legend>{name}</legend>
        <div className="form-grid">
          <label>Placas<input aria-label={'Placas do ' + name.toLowerCase()} inputMode="numeric" placeholder="Opcional" value={group.plates}
            onChange={event => change(group.key, { plates: event.target.value })} /></label>
          <Select name={'groupPrinter' + group.key} label="Impressora" options={printers} defaultValue={group.printerId || undefined}
            onChange={printerId => change(group.key, { printerId })} />
          <label>Tempo (horas)<input aria-label={'Horas do ' + name.toLowerCase()} inputMode="numeric" placeholder="10" value={group.hours}
            onChange={event => change(group.key, { hours: event.target.value })} /></label>
          <label>Minutos<input aria-label={'Minutos do ' + name.toLowerCase()} inputMode="numeric" placeholder="0" value={group.minutes}
            onChange={event => change(group.key, { minutes: event.target.value })} /></label>
        </div>
        <StartPicker title={'Início do ' + name.toLowerCase()} forecast={forecast} path={path} printerId={group.printerId} minutes={validMinutes(minutes) ? minutes : 0}
          value={group.start} onChange={start => change(group.key, { start })} ignoreOrderId={ignoreOrderId} ignoreQuoteId={ignoreQuoteId}
          siblings={siblingsOf(timed, group.key, group.printerId)} keepValue={untouched(group)}
          onBlocked={reason => setBlocked(items => items[group.key] === reason ? items : { ...items, [group.key]: reason })} />
        {group.start && validMinutes(minutes) && <p className="hint" role="status">Término previsto: <strong>{dateTime(endOf(group))}</strong></p>}
        <button type="button" className="btn ghost small" style={{ justifySelf: 'start' }} disabled={groups.length === 1} onClick={() => remove(group.key)}>
          <Trash2 size={14} aria-hidden="true" />Remover {name.toLowerCase()}</button>
      </fieldset>;
    })}
    <div className="actions">
      <button type="button" className="btn secondary" disabled={groups.length >= 20}
        onClick={() => setGroups(items => [...items, blankGroup(Math.max(-1, ...items.map(item => item.key)) + 1, items[items.length - 1]?.printerId)])}>
        <Plus size={16} aria-hidden="true" />Adicionar grupo</button>
      <button type="button" className="btn" onClick={() => close?.()}>Concluir</button>
    </div>
  </div>;
}
