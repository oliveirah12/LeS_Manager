import { useState } from 'react';
import { Layers, Plus, Trash2, Wand2 } from 'lucide-react';
import { duration, quantity } from './format';
import {
  blankPlate, PieceRecipe, plateItems, plateMinutes, PlateInputRow, PlateProduct, PrintPlate, recipeRows, timeFields, unsharedPieces, validMinutes,
} from './slots';
import { Badge, dateTime, Modal, Select, useClosePanel } from './ui';

export { platesFrom, platesPayload, siblingsOf, type PlateProduct, type PrintPlate } from './slots';

type Printer = { id: string; name: string };
/** A product the plates print, with what its recipe suggests: the printer, the time per piece and what one piece takes. */
export type PlateSource = PlateProduct & { printerId?: string | null; recipe?: PieceRecipe };
/** What a plate may consume for a product, as a choice of the consumption lines. `id` is `i:` or `c:` and the id. */
export type ConsumptionOption = { id: string; name: string; symbol: string };
/** The consumption editor. Left out, the plates show no consumption, as a quote does without stock access. */
export type Consumption = { options: (productId: string) => ConsumptionOption[]; hint?: string };

/** A plate without a printer takes the one the recipe of its first product suggests, if it is still active. */
export function withDefaultPrinters(plates: PrintPlate[], products: PlateSource[], printers: Printer[]) {
  return plates.map(plate => {
    if (plate.printerId) return plate;
    const printed = plates.length > 1 ? products.filter(product => (plate.items[product.id] ?? '').trim()) : products;
    const suggested = printed.map(product => product.printerId).find(id => id && printers.some(printer => printer.id === id));
    return suggested ? { ...plate, printerId: suggested } : plate;
  });
}

const nextKey = (rows: { key: number }[]) => Math.max(-1, ...rows.map(row => row.key)) + 1;

/**
 * Plates: the form shows a line per plate, and the plates are planned in a panel: printer, time, lost material, pieces and
 * what each one consumes per product. The rules live in slots.ts, so they are tested without React.
 */
export function PrintPlates({ plates, setPlates, products, printers, suggestion, consumption }: {
  plates: PrintPlate[]; products: PlateSource[]; setPlates: (update: (plates: PrintPlate[]) => PrintPlate[]) => void; printers: Printer[];
  suggestion: number | null; consumption?: Consumption;
}) {
  const [open, setOpen] = useState(false);
  const shown = withDefaultPrinters(plates, products, printers);
  const total = shown.reduce((sum, plate) => sum + (validMinutes(plateMinutes(plate)) ? plateMinutes(plate) : 0), 0);
  const ready = shown.every(plate => plate.printerId && validMinutes(plateMinutes(plate)));
  const unshared = unsharedPieces(shown, products);
  return <div className="print-plates">
    <ul className="print-plates-list">
      {shown.map((plate, index) => {
        const printer = printers.find(item => item.id === plate.printerId)?.name;
        const minutes = plateMinutes(plate);
        const pieces = plateItems(plate, products, shown.length === 1);
        const warning = !printer || !validMinutes(minutes) ? 'Incompleta' : shown.length > 1 && products.length && !pieces.length ? 'Sem peças' : null;
        return <li key={plate.key}>
          <strong>{shown.length > 1 ? 'Placa ' + (index + 1) : 'Impressão'}</strong>
          <span className="hint">
            {[printer ?? 'Sem impressora', validMinutes(minutes) ? duration(minutes) : null, Number(plate.lossPercent.replace(',', '.')) > 0 ? 'perda ' + plate.lossPercent + '%' : null,
              plate.start ? 'agendada para ' + dateTime(plate.start) : null].filter(Boolean).join(' · ')}
            {warning && <> <Badge tone="warn">{warning}</Badge></>}
          </span>
          {pieces.length > 0 && <span className="hint">{pieces.map(item => quantity(item.quantity) + ' × ' + products.find(product => product.id === item.productId)!.label).join(' · ')}</span>}
        </li>;
      })}
    </ul>
    {unshared.length > 0 && <PiecesWarning unshared={unshared} />}
    <div className="section-head">
      <span className="hint">{shown.length > 1 && ready ? 'Total: ' + shown.length + ' placas · ' + duration(total) : ''}</span>
      <button type="button" className="btn secondary small" aria-haspopup="dialog" onClick={() => setOpen(true)}>
        <Layers size={14} aria-hidden="true" />Montar placas</button>
    </div>
    {open && <Modal wide title="Montar placas" close={() => setOpen(false)}
      subtitle="Cada placa tem a sua impressora, tempo, perda de material e o que imprime. Uma placa pode misturar produtos.">
      <PlatesPanel plates={plates} setPlates={setPlates} products={products} printers={printers} suggestion={suggestion} consumption={consumption} />
    </Modal>}
  </div>;
}

/** The products whose pieces the plates have not shared out yet, so nothing is left unprinted or printed twice. */
function PiecesWarning({ unshared }: { unshared: (PlateProduct & { printed: string | null })[] }) {
  return <p className="hint" role="status"><Badge tone="warn">Peças a distribuir</Badge>{' '}
    {unshared.map(product => product.label + ': ' + (product.printed === null ? 'quantidade inválida' : quantity(product.printed) + ' de ' + quantity(product.quantity))).join(' · ')}</p>;
}

function PlatesPanel({ plates, setPlates, products, printers, suggestion, consumption }: {
  plates: PrintPlate[]; products: PlateSource[]; setPlates: (update: (plates: PrintPlate[]) => PrintPlate[]) => void; printers: Printer[];
  suggestion: number | null; consumption?: Consumption;
}) {
  const close = useClosePanel();
  const shown = withDefaultPrinters(plates, products, printers);
  const change = (key: number, values: Partial<PrintPlate>) => setPlates(items => items.map(item => item.key === key ? { ...item, ...values } : item));
  const remove = (key: number) => setPlates(items => items.filter(item => item.key !== key));
  const first = plates[0];
  const unshared = unsharedPieces(plates, products);
  // The second plate starts empty, and the first one keeps every piece, so the person only moves what goes to the new plate.
  const add = () => setPlates(items => [
    ...items.map(item => items.length === 1 && !plateItems(item, products).length
      ? { ...item, items: Object.fromEntries(products.map(product => [product.id, product.quantity])) } : item),
    blankPlate(Math.max(-1, ...items.map(item => item.key)) + 1, shown[shown.length - 1]?.printerId),
  ]);
  return <div className="stack">
    {suggestion !== null && plates.length === 1 && !first.hours.trim() && !first.minutes.trim() && <div className="section-head">
      <span className="hint">Pela ficha técnica: <strong>{duration(suggestion)}</strong></span>
      <button type="button" className="btn secondary small" onClick={() => change(first.key, timeFields(suggestion))}>Usar sugestão</button>
    </div>}
    {shown.map((plate, index) => {
      const name = 'Placa ' + (index + 1);
      const printed = plateItems(plate, products, shown.length === 1);
      return <fieldset className="print-plate" key={plate.key}>
        <legend>{name}{plate.start ? ' · agendada para ' + dateTime(plate.start) : ''}</legend>
        <div className="form-grid">
          <Select name={'platePrinter' + plate.key} label="Impressora" options={printers} defaultValue={plate.printerId || undefined}
            onChange={printerId => change(plate.key, { printerId })} />
          <label>Tempo (horas)<input aria-label={'Horas da ' + name.toLowerCase()} inputMode="numeric" placeholder="10" value={plate.hours}
            onChange={event => change(plate.key, { hours: event.target.value })} /></label>
          <label>Minutos<input aria-label={'Minutos da ' + name.toLowerCase()} inputMode="numeric" placeholder="0" value={plate.minutes}
            onChange={event => change(plate.key, { minutes: event.target.value })} /></label>
          <label>Perda de material (%)<input aria-label={'Perda da ' + name.toLowerCase()} inputMode="decimal" placeholder="0" value={plate.lossPercent}
            onChange={event => change(plate.key, { lossPercent: event.target.value })} />
            <span className="hint">Suportes, purga e sobras. Soma ao consumo da placa.</span></label>
        </div>
        {plates.length > 1 && products.length > 0 && <div className="form-grid">
          {products.map(product => <label key={product.id}>{'Peças · ' + product.label}
            <input aria-label={'Peças de ' + product.label + ' na ' + name.toLowerCase()} inputMode="decimal" placeholder="0" value={plate.items[product.id] ?? ''}
              onChange={event => change(plate.key, { items: { ...plate.items, [product.id]: event.target.value } })} /></label>)}
        </div>}
        {consumption && printed.map(item => {
          const product = products.find(row => row.id === item.productId)!;
          return <PlateConsumption key={item.productId} plate={plate} name={name} product={product} pieces={item.quantity} options={consumption.options(product.id)}
            setRows={update => change(plate.key, { inputs: update(plate.inputs) })} />;
        })}
        <button type="button" className="btn ghost small" style={{ justifySelf: 'start' }} disabled={plates.length === 1} onClick={() => remove(plate.key)}>
          <Trash2 size={14} aria-hidden="true" />Remover {name.toLowerCase()}</button>
      </fieldset>;
    })}
    {consumption?.hint && <p className="hint">{consumption.hint}</p>}
    {unshared.length > 0 && <PiecesWarning unshared={unshared} />}
    <div className="actions">
      <button type="button" className="btn secondary" disabled={plates.length >= 20} onClick={add}>
        <Plus size={16} aria-hidden="true" />Adicionar placa</button>
      <button type="button" className="btn" onClick={() => close?.()}>Concluir</button>
    </div>
  </div>;
}

/** What one plate consumes for one of its products. Empty, the recipe decides when the document is saved. */
function PlateConsumption({ plate, name, product, pieces, options, setRows }: {
  plate: PrintPlate; name: string; product: PlateSource; pieces: string; options: ConsumptionOption[];
  setRows: (update: (rows: PlateInputRow[]) => PlateInputRow[]) => void;
}) {
  const rows = plate.inputs.filter(row => row.productId === product.id);
  const change = (key: number, values: Partial<PlateInputRow>) => setRows(items => items.map(item => item.key === key ? { ...item, ...values } : item));
  const suggested = recipeRows(product.id, pieces, product.recipe, nextKey(plate.inputs));
  const where = product.label + ' na ' + name.toLowerCase();
  return <div className="stack" role="group" aria-label={'Consumo de ' + where} style={{ gap: 6 }}>
    <div className="section-head">
      <strong>Consumo · {product.label}</strong>
      <button type="button" className="btn ghost small" disabled={!suggested.length}
        onClick={() => setRows(items => [...items.filter(item => item.productId !== product.id), ...suggested])}>
        <Wand2 size={14} aria-hidden="true" />Usar ficha técnica</button>
    </div>
    {!rows.length && <p className="hint">{suggested.length ? 'Sem consumo informado: ao salvar, vale a ficha técnica para ' + quantity(pieces) + ' peças.'
      : 'A ficha técnica não traz quantidades. Informe o consumo desta placa.'}</p>}
    {rows.map((row, index) => {
      const option = options.find(item => item.id === row.source);
      const available = options.filter(item => item.id === row.source || !rows.some(other => other.source === item.id));
      return <div className="component-row" style={{ gridTemplateColumns: 'minmax(0, 2fr) minmax(0, 1fr) auto' }} key={row.key}>
        <Select name={'plateInput' + plate.key + '-' + row.key} label={'Insumo ou cor ' + (index + 1)} defaultValue={row.source.slice(2) ? row.source : undefined}
          placeholder="Escolha" options={available.map(item => ({ id: item.id, name: item.name }))} onChange={source => change(row.key, { source, brandId: undefined })} />
        <label>{'Na placa' + (option?.symbol ? ' (' + option.symbol + ')' : '')}
          <input aria-label={'Consumo ' + (index + 1) + ' de ' + where} inputMode="decimal" required value={row.quantity}
            onChange={event => change(row.key, { quantity: event.target.value })} /></label>
        <button type="button" className="icon-button" aria-label={'Remover consumo ' + (index + 1) + ' de ' + where}
          onClick={() => setRows(items => items.filter(item => item.key !== row.key))}><Trash2 size={18} aria-hidden="true" /></button>
      </div>;
    })}
    <button type="button" className="btn secondary small" style={{ alignSelf: 'flex-start' }} disabled={rows.length >= options.length}
      onClick={() => setRows(items => [...items, { key: nextKey(items), productId: product.id, source: '', quantity: '' }])}>
      <Plus size={14} aria-hidden="true" />Adicionar consumo</button>
  </div>;
}
