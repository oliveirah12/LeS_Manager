import { useState } from 'react';
import { CalendarClock, Plus, Trash2 } from 'lucide-react';
import { duration, quantity } from './format';
import { blankPlate, endOf, plateItems, plateMinutes, PlateProduct, PrintPlate, siblingsOf, unsharedPieces, untouched, validMinutes } from './slots';
import { StartPicker } from './start-picker';
import { Badge, dateTime, Modal, Select, useClosePanel } from './ui';

export { platesFrom, platesPayload, siblingsOf, type PlateProduct, type PrintPlate } from './slots';

type Printer = { id: string; name: string };

/**
 * Plates: the form shows only what was decided, and the plates are planned in a panel with one calendar each.
 * With several plates, each one also lists the pieces it prints. The rules live in slots.ts, so they are tested without React.
 */
export function PrintPlates({ plates, setPlates, products, printers, forecast = false, path, ignoreOrderId, ignoreQuoteId, suggestion, blocked, setBlocked }: {
  plates: PrintPlate[]; products: PlateProduct[]; setPlates: (update: (plates: PrintPlate[]) => PrintPlate[]) => void; printers: Printer[]; forecast?: boolean; path?: string;
  ignoreOrderId?: string; ignoreQuoteId?: string; suggestion: number | null;
  blocked: Record<number, string>; setBlocked: (update: (blocked: Record<number, string>) => Record<number, string>) => void;
}) {
  const [open, setOpen] = useState(false);
  const total = plates.reduce((sum, plate) => sum + (validMinutes(plateMinutes(plate)) ? plateMinutes(plate) : 0), 0);
  const ready = plates.every(plate => plate.printerId && validMinutes(plateMinutes(plate)));
  const unshared = unsharedPieces(plates, products);
  return <div className="print-plates">
    <ul className="print-plates-list">
      {plates.map((plate, index) => {
        const printer = printers.find(item => item.id === plate.printerId)?.name;
        const minutes = plateMinutes(plate);
        const pieces = plates.length > 1 ? plateItems(plate, products) : [];
        const warning = blocked[plate.key] ? 'Horário ocupado' : !printer || !validMinutes(minutes) ? 'Incompleto' : !forecast && !plate.start ? 'Sem início'
          : plates.length > 1 && products.length && !pieces.length ? 'Sem peças' : null;
        return <li key={plate.key}>
          <strong>{plates.length > 1 ? 'Placa ' + (index + 1) : 'Impressão'}</strong>
          <span className="hint">
            {[printer ?? 'Sem impressora', validMinutes(minutes) ? duration(minutes) : null,
              plate.start ? dateTime(plate.start) + (validMinutes(minutes) ? ' até ' + dateTime(endOf(plate)) : '') : forecast ? 'sem início previsto' : null]
              .filter(Boolean).join(' · ')}
            {warning && <> <Badge tone="warn">{warning}</Badge></>}
          </span>
          {pieces.length > 0 && <span className="hint">{pieces.map(item => quantity(item.quantity) + ' × ' + products.find(product => product.id === item.productId)!.label).join(' · ')}</span>}
        </li>;
      })}
    </ul>
    {unshared.length > 0 && <PiecesWarning unshared={unshared} />}
    <div className="section-head">
      <span className="hint">{plates.length > 1 && ready ? 'Total: ' + plates.length + ' placas · ' + duration(total) : ''}</span>
      <button type="button" className="btn secondary small" aria-haspopup="dialog" onClick={() => setOpen(true)}>
        <CalendarClock size={14} aria-hidden="true" />Agendar placas</button>
    </div>
    {open && <Modal wide title="Agendar placas" close={() => setOpen(false)}
      subtitle={forecast ? 'Cada placa pode ir para outro dia ou impressora. O início é só uma previsão e não reserva a impressora.'
        : 'Cada placa pode ir para outro dia ou impressora e reserva a sua impressora no horário escolhido.'}>
      <PlatesPanel plates={plates} setPlates={setPlates} products={products} printers={printers} forecast={forecast} path={path} ignoreOrderId={ignoreOrderId}
        ignoreQuoteId={ignoreQuoteId} suggestion={suggestion} setBlocked={setBlocked} />
    </Modal>}
  </div>;
}

/** The products whose pieces the plates have not shared out yet, so nothing is left unprinted or printed twice. */
function PiecesWarning({ unshared }: { unshared: (PlateProduct & { printed: string | null })[] }) {
  return <p className="hint" role="status"><Badge tone="warn">Peças a distribuir</Badge>{' '}
    {unshared.map(product => product.label + ': ' + (product.printed === null ? 'quantidade inválida' : quantity(product.printed) + ' de ' + quantity(product.quantity))).join(' · ')}</p>;
}

function PlatesPanel({ plates, setPlates, products, printers, forecast, path, ignoreOrderId, ignoreQuoteId, suggestion, setBlocked }: {
  plates: PrintPlate[]; products: PlateProduct[]; setPlates: (update: (plates: PrintPlate[]) => PrintPlate[]) => void; printers: Printer[]; forecast: boolean; path?: string;
  ignoreOrderId?: string; ignoreQuoteId?: string; suggestion: number | null;
  setBlocked: (update: (blocked: Record<number, string>) => Record<number, string>) => void;
}) {
  const close = useClosePanel();
  const change = (key: number, values: Partial<PrintPlate>) => setPlates(items => items.map(item => item.key === key ? { ...item, ...values } : item));
  const remove = (key: number) => {
    setPlates(items => items.filter(item => item.key !== key));
    setBlocked(items => Object.fromEntries(Object.entries(items).filter(([item]) => Number(item) !== key)));
  };
  const timed = plates.map(plate => ({ key: plate.key, printerId: plate.printerId, start: plate.start, minutes: plateMinutes(plate) }));
  const first = plates[0];
  const unshared = unsharedPieces(plates, products);
  // The second plate starts empty, and the first one keeps every piece, so the person only moves what goes to the new plate.
  const add = () => setPlates(items => [
    ...items.map(item => items.length === 1 && !plateItems(item, products).length
      ? { ...item, items: Object.fromEntries(products.map(product => [product.id, product.quantity])) } : item),
    blankPlate(Math.max(-1, ...items.map(item => item.key)) + 1, items[items.length - 1]?.printerId),
  ]);
  return <div className="stack">
    {suggestion !== null && plates.length === 1 && !first.hours.trim() && !first.minutes.trim() && <div className="section-head">
      <span className="hint">Pela ficha técnica: <strong>{duration(suggestion)}</strong></span>
      <button type="button" className="btn secondary small" onClick={() => change(first.key, {
        hours: suggestion >= 60 ? String(Math.floor(suggestion / 60)) : '', minutes: suggestion % 60 ? String(suggestion % 60) : '',
      })}>Usar sugestão</button>
    </div>}
    {plates.map((plate, index) => {
      const name = 'Placa ' + (index + 1);
      const minutes = plateMinutes(plate);
      return <fieldset className="print-plate" key={plate.key}>
        <legend>{name}</legend>
        <div className="form-grid">
          <Select name={'platePrinter' + plate.key} label="Impressora" options={printers} defaultValue={plate.printerId || undefined}
            onChange={printerId => change(plate.key, { printerId })} />
          <label>Tempo (horas)<input aria-label={'Horas da ' + name.toLowerCase()} inputMode="numeric" placeholder="10" value={plate.hours}
            onChange={event => change(plate.key, { hours: event.target.value })} /></label>
          <label>Minutos<input aria-label={'Minutos da ' + name.toLowerCase()} inputMode="numeric" placeholder="0" value={plate.minutes}
            onChange={event => change(plate.key, { minutes: event.target.value })} /></label>
        </div>
        {plates.length > 1 && products.length > 0 && <div className="form-grid">
          {products.map(product => <label key={product.id}>{'Peças · ' + product.label}
            <input aria-label={'Peças de ' + product.label + ' na ' + name.toLowerCase()} inputMode="decimal" placeholder="0" value={plate.items[product.id] ?? ''}
              onChange={event => change(plate.key, { items: { ...plate.items, [product.id]: event.target.value } })} /></label>)}
        </div>}
        <StartPicker title={'Início da ' + name.toLowerCase()} forecast={forecast} path={path} printerId={plate.printerId} minutes={validMinutes(minutes) ? minutes : 0}
          value={plate.start} onChange={start => change(plate.key, { start })} ignoreOrderId={ignoreOrderId} ignoreQuoteId={ignoreQuoteId}
          siblings={siblingsOf(timed, plate.key, plate.printerId)} keepValue={untouched(plate)}
          onBlocked={reason => setBlocked(items => items[plate.key] === reason ? items : { ...items, [plate.key]: reason })} />
        {plate.start && validMinutes(minutes) && <p className="hint" role="status">Término previsto: <strong>{dateTime(endOf(plate))}</strong></p>}
        <button type="button" className="btn ghost small" style={{ justifySelf: 'start' }} disabled={plates.length === 1} onClick={() => remove(plate.key)}>
          <Trash2 size={14} aria-hidden="true" />Remover {name.toLowerCase()}</button>
      </fieldset>;
    })}
    {unshared.length > 0 && <PiecesWarning unshared={unshared} />}
    <div className="actions">
      <button type="button" className="btn secondary" disabled={plates.length >= 20} onClick={add}>
        <Plus size={16} aria-hidden="true" />Adicionar placa</button>
      <button type="button" className="btn" onClick={() => close?.()}>Concluir</button>
    </div>
  </div>;
}
