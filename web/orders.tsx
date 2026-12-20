import { useEffect, useId, useRef, useState } from 'react';
import { CheckCircle2, ChevronDown, Eye, FileText, Pencil, Play, Plus, RotateCcw, Square, Wrench, X } from 'lucide-react';
import type { ColorChoice, ColoredProduct } from './color-choice';
import { DateRangeField } from './date-range';
import { addQuantities, decimal, duration, productsSummary, suggestedConsumption } from './format';
import { CorrectOrder, CorrectPlate, RevisionHistory } from './order-correction';
import { OrderForm } from './order-form';
import { OrderPdf } from './order-pdf';
import { RecordLink } from './record-link';
import { pageNumber, record, sorting, text, useUrlState } from './url-state';
import {
  api, Badge, brl, by, dateTime, Field, Filters, Form, Loading, message, Modal, ModalForm, notify, PageActions, quantity, SearchInput, MultiSelect, Select, sortParam, SortState, Table, Title, useClosePanel, useData,
} from './ui';

type Status = 'PLANNED' | 'PRINTING' | 'DONE' | 'CANCELED';
export type OrderItem = {
  productId: string; sku: string; name: string; symbol: string; planned: string;
  /** Pieces taken from stock, on top of what the order produces. They leave with the produced ones. */
  fromStock: string;
  good: string | null; lost: string | null; unitCost?: string | null; totalCost?: string | null; lossCost?: string | null;
  salePrice: string | null; marginPercent?: string | null;
  /** The average of the pieces from stock: frozen when the order ends, today's while it is open. */
  stockUnitCost?: string | null;
};
type SaleValues = { gross: string; discount: string; total: string; fee: string; net: string; partial: boolean; profit?: string; marginPercent?: string | null };
type Sale = { discountPercent: string; paymentMethodId: string | null; paymentName: string | null; feePercent: string; customFee: boolean; values: SaleValues | null };
export type OrderInput = {
  inputId: string; sku: string; name: string; brand: string | null; symbol: string; familyId: string; planned: string; used: string | null;
  /** What the open plates still hold of the plan. */
  held: string;
  parts: { productId: string; planned: string; colorInputId: string | null }[]; replaces: string[];
  colors: { id: string; label: string; typeId: string; groupId: string | null; colorId: string }[];
};
/** A plate of the order: its own printer, start and time, and its progress. */
export type OrderSlot = {
  position: number; printer: { id: string; name: string }; plannedStart: string; minutes: number; expectedEnd: string;
  startedAt: string | null; finishedAt: string | null; printMinutes: number | null; machineCost?: string | null; absorbLoss: boolean;
  /** The pieces it prints. Once it ends, its losses and, with stock:view, its costs. */
  items: { productId: string; quantity: string; lost: string | null; unitCost?: string | null; totalCost?: string | null; lossCost?: string | null }[];
  /** Its share of the plan while open, and what it used once ended. */
  inputs: { productId: string; inputId: string; planned: string; used: string | null }[];
};
export type Order = {
  slots: OrderSlot[];
  id: string; number: number; revision: number; status: Status; notes: string | null; printer: { id: string; name: string }; user: { name: string };
  plannedStart: string; estimatedMinutes: number; expectedEnd: string; startedAt: string | null; finishedAt: string | null; printMinutes: number | null;
  powerWatts?: string | null; energyRate?: string | null; hourlyCost?: string | null;
  machineCost?: string | null; totalCost?: string | null; lossCost?: string | null; absorbLoss: boolean; items: OrderItem[]; inputs: OrderInput[];
  budget: Budget | null; sale: Sale; linkedSale: { id: string; number: number; status: 'DRAFT' | 'DONE' | 'CANCELED' } | null; expenses: OrderExpense[]; expenseCost?: string | null;
};
export type OrderExpense = { id: string; source: 'INPUT' | 'MANUAL'; inputId: string | null; title: string; value: string; edited: boolean; suggested: string | null };
type Budget = {
  machineCost: string; expenseCost: string; materialCost: string; totalCost: string; partialCost: boolean; missingCost: string[];
  items: { productId: string; totalCost: string; unitCost: string; suggestedPrice: string | null; belowTargetMargin: boolean }[];
};
export type OrdersView = {
  orders: Order[]; page: number; pageSize: number; total: number; printers: { id: string; name: string }[]; filterPrinters: { id: string; name: string }[];
  paymentMethods: { id: string; name: string; feePercent: string | null }[];
  inputs: { id: string; sku: string; name: string; symbol: string; familyId: string; typeId: string; groupId: string | null; colorId: string | null }[];
  colors: ColorChoice[];
  products: (ColoredProduct & { sku: string; symbol: string; printMinutes?: string | null; salePrice?: string | null; marginPercent?: string | null })[];
};
/** The values only come with stock:view. */
type PreviewItem = { productId: string; sku: string; name: string; symbol: string; good: string; lost: string; unitCost?: string | null; fullUnitCost?: string; lossCost?: string };
type PreviewTotals = { printMinutes: number; machineCost?: string; expenseCost?: string; totalCost?: string; lossCost?: string; items: PreviewItem[] };
/** One plate, and the whole order when it is the last one. */
type Preview = PreviewTotals & {
  position: number; last: boolean; partialCost?: boolean; order: PreviewTotals | null;
  sale: (SaleValues & { feePercent: string; paymentName: string | null }) | null;
};
type OrderDialog = 'edit' | 'start' | 'finish' | 'replace' | 'correctPlate' | 'cancel' | 'details' | 'correct' | 'pdf';
type Dialog = { kind: 'new' } | { kind: OrderDialog; order: Order };

const statuses: Record<Status, { name: string; tone?: 'ok' | 'warn' | 'brand' }> = {
  PLANNED: { name: 'Planejada' }, PRINTING: { name: 'Em impressão', tone: 'brand' }, DONE: { name: 'Concluída', tone: 'ok' }, CANCELED: { name: 'Cancelada', tone: 'warn' },
};
const statusOptions = (Object.keys(statuses) as Status[]).map(id => ({ id, name: statuses[id].name }));
const newestFirst = { key: 'start', direction: 'desc' } as const;
const filterFields = ['status', 'printerId', 'from', 'to'] as const;
/** The screen opens on the work still open. "Todas" ticks every status, so the address can tell it from the default. */
const openOrders = { status: 'PLANNED,PRINTING' };
const everyStatus = statusOptions.map(option => option.id).join(',');
const isOpenView = (filters: Partial<Record<string, string>>) => JSON.stringify(filters) === JSON.stringify(openOrders);
const localValue = (date = new Date()) => new Date(date.getTime() - date.getTimezoneOffset() * 60000).toISOString().slice(0, 16);
const iso = (value: FormDataEntryValue | null) => new Date(String(value)).toISOString();

/** A short line that opens, in place, what each product of the order is. */
function OrderProducts({ order }: { order: Order }) {
  const [open, setOpen] = useState(false);
  const list = useId();
  return <div className={'order-products' + (open ? ' open' : '')}>
    <button type="button" className="order-products-toggle" aria-expanded={open} aria-controls={list}
      aria-label={(open ? 'Ocultar' : 'Mostrar') + ' produtos da ordem ' + order.number + ': ' + productsSummary(order.items)} onClick={() => setOpen(!open)}>
      <span>{productsSummary(order.items)}</span><ChevronDown size={15} aria-hidden="true" />
    </button>
    <ul id={list} hidden={!open}>
      {order.items.map(item => <li key={item.productId}>
        <Title name={item.name} code={item.sku} />
        <span className="order-product-values">
          <span>{quantity(item.planned)} {item.symbol}{Number(item.fromStock) > 0 ? ' + ' + quantity(item.fromStock) + ' do estoque' : ''}</span>
          <span>Preço: {item.salePrice === null ? '—' : brl(item.salePrice)}</span>
          {item.good !== null && <span>Boas: {quantity(item.good)}</span>}
          {item.lost !== null && <span>Perdidas: {quantity(item.lost)}</span>}
        </span>
      </li>)}
    </ul>
  </div>;
}

const waitingPlates = (order: Order) => order.slots.filter(slot => !slot.startedAt);
const plateName = (slot: OrderSlot) => 'Placa ' + slot.position + ' · ' + slot.printer.name;
/** What a plate prints, named by the order's own products. */
const platePieces = (order: Order, slot: OrderSlot) => slot.items
  .map(item => quantity(item.quantity) + ' × ' + (order.items.find(row => row.productId === item.productId)?.name ?? item.productId)
    + (item.lost && Number(item.lost) > 0 ? ' (' + quantity(item.lost) + ' perdidas)' : '')).join(' · ');
const plateStatus = (slot: OrderSlot) => slot.finishedAt ? 'Terminada' : slot.startedAt ? 'Imprimindo' : 'Aguardando';

/** The next step of the order keeps its name, and the rest are icons in fixed places so the rows line up. */
function OrderActions({ order, edit, correct, open }: {
  order: Order; edit: boolean; correct: boolean; open: (kind: OrderDialog, order: Order) => void;
}) {
  const next = edit && order.status === 'PLANNED' ? { kind: 'start', label: 'Iniciar', Icon: Play } as const
    : edit && order.status === 'PRINTING' && waitingPlates(order).length ? { kind: 'start', label: 'Iniciar placa', Icon: Play } as const
    : edit && order.status === 'PRINTING' ? { kind: 'finish', label: order.slots.length > 1 ? 'Terminar placa' : 'Concluir', Icon: CheckCircle2 } as const
    : correct && order.status === 'DONE' ? { kind: 'correct', label: 'Corrigir', Icon: Wrench } as const : null;
  const cancelable = edit && (order.status === 'PLANNED' || order.status === 'PRINTING');
  const side = (kind: 'details' | 'pdf' | 'edit' | 'cancel' | 'finish' | 'replace' | 'correctPlate', label: string, Icon: typeof Eye) => <button type="button" className={'btn ghost small order-action ' + kind} title={label}
    aria-label={label + ' ordem ' + order.number} onClick={() => open(kind, order)}><Icon size={16} aria-hidden="true" /><span className="order-action-label">{label}</span></button>;
  return <div className="order-actions">
    {next && <button type="button" className="btn secondary small order-action-next" aria-label={next.label + ' ordem ' + order.number} onClick={() => open(next.kind, order)}>
      <next.Icon size={15} aria-hidden="true" />{next.label}</button>}
    {side('details', 'Ver', Eye)}
    {side('pdf', 'PDF', FileText)}
    {edit && order.status === 'PLANNED' && side('edit', 'Editar', Pencil)}
    {edit && order.status === 'PRINTING' && waitingPlates(order).length > 0 && openPlates(order).length > 0 && side('finish', 'Terminar placa', Square)}
    {edit && order.status === 'PRINTING' && awaitingReplacement(order).length > 0 && side('replace', 'Repor peças', RotateCcw)}
    {edit && order.status === 'PRINTING' && order.slots.some(slot => slot.finishedAt && slot.items.some(item => item.lost !== null)) && side('correctPlate', 'Corrigir placa', Wrench)}
    {cancelable && side('cancel', 'Cancelar', X)}
  </div>;
}

export function ProductionOrders({ edit, correct, seeCosts, importQuotes }: { edit: boolean; correct: boolean; seeCosts: boolean; importQuotes: boolean }) {
  const [page, setPage] = useUrlState('pagina', pageNumber, 1);
  const [sort, setSort] = useUrlState<SortState>('ordem', sorting, newestFirst);
  const [filters, setFilters] = useUrlState('filtro', record(filterFields), openOrders);
  const [filtersForm, setFiltersForm] = useState(0);
  const [search, setSearch] = useUrlState('busca', text(), '');
  const [typed, setTyped] = useState(search);
  // Waits for a pause in the typing, so the server is not asked once per letter.
  useEffect(() => {
    const timer = setTimeout(() => {
      if (typed.trim() === search) return;
      setSearch(typed.trim());
      setPage(1);
    }, 300);
    return () => clearTimeout(timer);
  }, [typed, search]);
  const query = new URLSearchParams({ page: String(page), sort: sortParam(sort)!, ...filters, ...(search ? { search } : {}) });
  const { data, error, loading, reload } = useData<OrdersView>('production/orders?' + query);
  // The list reloads with each filter, and the form must stay on screen with what was typed.
  const printerOptions = useRef<OrdersView['filterPrinters']>([]);
  if (data) printerOptions.current = data.filterPrinters;
  const applyFilters = (values: Record<string, string>) => {
    setFilters({ ...Object.fromEntries(Object.entries(values).filter(([, value]) => value)), status: values.status || everyStatus });
    setPage(1);
  };
  const [dialog, setDialog] = useState<Dialog>();
  async function done(text: string) {
    notify(text);
    await reload();
  }
  /** Returns to the default view, where the newest starts are on the first page. */
  async function created(text: string) {
    if (page === 1 && sort?.key === newestFirst.key && sort.direction === newestFirst.direction && isOpenView(filters) && !typed) return done(text);
    notify(text);
    setDialog(undefined);
    setPage(1);
    setSort(newestFirst);
    setFilters(openOrders);
    setFiltersForm(version => version + 1);
    setTyped('');
    setSearch('');
  }
  const pages = data ? Math.max(1, Math.ceil(data.total / data.pageSize)) : 1;
  const open = (kind: OrderDialog, order: Order) => setDialog({ kind, order });
  return <>
    {edit && <PageActions><button type="button" className="btn" onClick={() => setDialog({ kind: 'new' })}><Plus size={16} aria-hidden="true" />Nova ordem</button></PageActions>}
    <div className="toolbar"><SearchInput value={typed} onChange={setTyped} label="Buscar ordens" placeholder="Buscar por produto, SKU ou nº da ordem" /></div>
    <Filters key={filtersForm} active={Object.entries(filters).filter(([field, value]) => !(field === 'status' && value === everyStatus)).length} apply={applyFilters} clear={() => applyFilters(openOrders)}>
      <MultiSelect name="status" label="Situação" placeholder="Todas" options={statusOptions} defaultValue={filters.status} />
      <MultiSelect name="printerId" label="Impressora" placeholder="Todas" options={printerOptions.current} defaultValue={filters.printerId} />
      <DateRangeField label="Início" from={filters.from} to={filters.to} />
    </Filters>
    {message(error)}
    {!data ? loading && <Loading label="Carregando ordens…" /> : <Table empty={search || !isOpenView(filters) ? 'Nenhuma ordem encontrada.' : 'Nenhuma ordem planejada ou em impressão.'}
      sort={sort} onSort={next => { setSort(next ?? (sort?.key === newestFirst.key ? { key: newestFirst.key, direction: 'asc' } : newestFirst)); setPage(1); }}
      footer={pages > 1 && <>
        <span>Página {data.page} de {pages} · {data.total} ordens</span>
        <div className="actions">
          <button type="button" className="btn secondary small" disabled={page <= 1} onClick={() => setPage(page - 1)}>Anterior</button>
          <button type="button" className="btn secondary small" disabled={page >= pages} onClick={() => setPage(page + 1)}>Próxima</button>
        </div>
      </>}
      columns={[{ label: 'Ordem', sortKey: 'number' }, 'Produtos', { label: 'Impressora', sortKey: 'printer' }, { label: 'Situação', sortKey: 'status' }, { label: 'Início', sortKey: 'start' }, 'Previsão',
        ...(seeCosts ? [{ label: 'Custo', end: true }] : []), { label: 'Ações', actions: true }]}
      rows={data.orders.map(order => [
        <span className="cell-title">#{order.number}</span>,
        <OrderProducts key={order.id} order={order} />,
        order.printer.name, <span><Badge tone={statuses[order.status].tone}>{statuses[order.status].name}</Badge>
          {order.linkedSale && <span className="hint" style={{ display: 'block' }}><RecordLink kind="sale" number={order.linkedSale.number} /></span>}</span>,
        <span className="muted">{dateTime(order.startedAt ?? order.plannedStart)}</span>,
        <span className="muted">{dateTime(order.finishedAt ?? order.expectedEnd)}</span>,
        ...(seeCosts ? [order.budget ? <span title="Estimativa com os custos atuais. Nada é congelado até concluir.">≈ {brl(order.budget.totalCost)}
          <span className="hint" style={{ display: 'block' }}>{order.budget.partialCost ? 'Orçamento parcial' : 'Orçamento'}</span></span> : brl(order.totalCost)] : []),
        <OrderActions order={order} edit={edit} correct={correct} open={open} />,
      ])} />}

    {data && dialog?.kind === 'new' && <Modal wide title="Nova ordem de produção" close={() => setDialog(undefined)}><OrderForm view={data} seeCosts={seeCosts} importQuotes={importQuotes} done={created} /></Modal>}
    {data && dialog?.kind === 'edit' && <Modal wide title={'Editar ordem #' + dialog.order.number} subtitle="Nada muda no estoque até a impressão começar." close={() => setDialog(undefined)}>
      <OrderForm view={data} order={dialog.order} seeCosts={seeCosts} done={done} /></Modal>}
    {dialog?.kind === 'start' && <ModalForm title={(dialog.order.status === 'PLANNED' ? 'Iniciar ordem #' : 'Iniciar placa da ordem #') + dialog.order.number}
      subtitle={dialog.order.status === 'PLANNED' ? 'Os insumos de todas as placas ficam reservados até a conclusão.' : 'Os insumos já estão reservados desde a primeira placa.'}
      label="Iniciar impressão" close={() => setDialog(undefined)} action={async values => {
        const position = values.get('position');
        await api('production/orders/' + dialog.order.id + '/start', { startedAt: iso(values.get('startedAt')), ...(position ? { position: Number(position) } : {}) });
        await done(dialog.order.slots.length > 1 ? 'Placa iniciada.' : 'Impressão iniciada.');
      }}>
      {dialog.order.slots.length > 1 && <Select name="position" label="Placa" defaultValue={String(waitingPlates(dialog.order)[0]?.position ?? '')}
        options={waitingPlates(dialog.order).map(slot => ({ id: String(slot.position), name: plateName(slot) + ' · previsto ' + dateTime(slot.plannedStart) }))} />}
      <Field name="startedAt" label="Início real" type="datetime-local" defaultValue={localValue()} />
      {dialog.order.status === 'PLANNED' && <InputsTable inputs={dialog.order.inputs} />}
    </ModalForm>}
    {dialog?.kind === 'finish' && <Modal wide title={(dialog.order.slots.length > 1 ? 'Terminar placa da ordem #' : 'Concluir ordem #') + dialog.order.number} close={() => setDialog(undefined)}>
      <FinishOrder order={dialog.order} seeCosts={seeCosts} done={done} /></Modal>}
    {data && dialog?.kind === 'replace' && <ReplacePieces order={dialog.order} printers={data.printers} close={() => setDialog(undefined)} done={done} />}
    {dialog?.kind === 'correctPlate' && <Modal wide title={'Corrigir placa da ordem #' + dialog.order.number} subtitle="Correção auditada de uma placa terminada." close={() => setDialog(undefined)}>
      <CorrectPlate order={dialog.order} seeCosts={seeCosts} done={done} /></Modal>}
    {dialog?.kind === 'cancel' && <ModalForm title={'Cancelar ordem #' + dialog.order.number} label="Cancelar ordem" cancel="Voltar" danger close={() => setDialog(undefined)}
      disabled={dialog.order.linkedSale?.status === 'DONE'}
      action={async values => {
        const inputs = dialog.order.status === 'PRINTING'
          ? dialog.order.inputs.filter(input => Number(input.held) > 0).map(input => ({ inputId: input.inputId, used: String(values.get('used' + input.inputId) || '0') })) : [];
        await api('production/orders/' + dialog.order.id + '/cancel', { inputs });
        await done(dialog.order.linkedSale?.status === 'DRAFT' ? 'Ordem cancelada. A venda #' + dialog.order.linkedSale.number + ' voltou a ser um rascunho comum.' : 'Ordem cancelada.');
      }}>
      {dialog.order.linkedSale?.status === 'DONE' && <div className="alert" role="alert"><span>A venda #{dialog.order.linkedSale.number} já foi concluída e espera estas peças. Cancele antes a venda.</span></div>}
      {dialog.order.linkedSale?.status === 'DRAFT' && <div className="info">A venda #{dialog.order.linkedSale.number} volta a ser um rascunho comum, que usa só as peças do estoque. Depois você pode editá-la ou excluí-la.</div>}
      {dialog.order.status === 'PRINTING' ? <>
        <p className="muted">Informe quanto as placas ainda abertas gastaram até aqui. Só isso sai do estoque, e o restante da reserva é liberado.</p>
        {dialog.order.slots.some(slot => slot.finishedAt && slot.items.some(item => item.lost !== null)) && <div className="info">As peças das placas já terminadas continuam no estoque e deixam de ficar reservadas para a ordem.</div>}
        {dialog.order.inputs.filter(input => Number(input.held) > 0).map(input => <Field key={input.inputId} name={'used' + input.inputId} label={input.sku + ' gasto (' + input.symbol + ')'}
          inputMode="decimal" required={false} placeholder="0" hint={'Reservado: ' + quantity(input.held) + ' ' + input.symbol} />)}
      </> : <p className="muted">A ordem ainda não iniciou, então nada muda no estoque.</p>}
    </ModalForm>}
    {data && dialog?.kind === 'correct' && <Modal wide title={'Corrigir ordem #' + dialog.order.number} subtitle="Correção técnica auditada de uma ordem concluída." close={() => setDialog(undefined)}>
      <CorrectOrder order={dialog.order} view={data} seeCosts={seeCosts} done={done} /></Modal>}
    {dialog?.kind === 'details' && <Modal wide title={'Ordem #' + dialog.order.number} subtitle={statuses[dialog.order.status].name} close={() => setDialog(undefined)}>
      <OrderDetails order={dialog.order} seeCosts={seeCosts} /></Modal>}
    {dialog?.kind === 'pdf' && <OrderPdf order={dialog.order} statusName={statuses[dialog.order.status].name} seeCosts={seeCosts} close={() => setDialog(undefined)} />}
  </>;
}

function InputsTable({ inputs }: { inputs: OrderInput[] }) {
  return <Table responsive={false} columns={['Insumo', { label: 'Previsto', end: true }, ...(inputs.some(input => input.used !== null) ? [{ label: 'Real', end: true }] : [])]}
    rows={inputs.map(input => [
      by(input.name, <><Title name={input.name} code={input.sku} />{input.replaces.length > 0 && <span className="hint" style={{ display: 'block' }}>Substitui {input.replaces.join(', ')}</span>}
        {input.colors.length > 0 && <span className="hint" style={{ display: 'block' }}>Por cor: {input.colors.map(color => color.label).join(', ')}</span>}</>),
      by(input.planned, quantity(input.planned) + ' ' + input.symbol),
      ...(inputs.some(row => row.used !== null) ? [by(input.used, input.used === null ? '—' : quantity(input.used) + ' ' + input.symbol)] : []),
    ])} />;
}

/** The order's plates still printing. Ending one opens its own form, and the last one also ends the order. */
const openPlates = (order: Order) => order.slots.filter(slot => slot.startedAt && !slot.finishedAt);

function FinishOrder({ order, seeCosts, done }: { order: Order; seeCosts: boolean; done: (text: string) => Promise<void> }) {
  const open = openPlates(order);
  const [position, setPosition] = useState(open[0]?.position);
  const slot = order.slots.find(row => row.position === position);
  if (!slot) return <p className="muted">Nenhuma placa está imprimindo.</p>;
  return <div className="stack">
    {open.length > 1 && <Select name="plate" label="Placa" defaultValue={String(position)} onChange={value => setPosition(Number(value))}
      options={open.map(row => ({ id: String(row.position), name: plateName(row) + ' · iniciada ' + dateTime(row.startedAt!) }))} />}
    <FinishPlate key={slot.position} order={order} slot={slot} seeCosts={seeCosts} done={done} />
  </div>;
}

function FinishPlate({ order, slot, seeCosts, done }: { order: Order; slot: OrderSlot; seeCosts: boolean; done: (text: string) => Promise<void> }) {
  const [review, setReview] = useState<{ payload: Record<string, unknown>; preview: Preview; absorb: boolean; shipOut: boolean }>();
  const [lostPieces, setLostPieces] = useState<Record<string, string>>({});
  const [printed, setPrinted] = useState<Record<string, string>>({});
  const [typedUse, setTypedUse] = useState<Record<string, string>>({});
  const closePanel = useClosePanel();
  const several = order.slots.length > 1;
  const last = order.slots.every(row => row.position === slot.position || row.finishedAt);
  const path = 'production/orders/' + order.id + '/slots/' + slot.position;
  const product = (productId: string) => order.items.find(item => item.productId === productId)!;
  // This plate's share of each input, with the products that share it, so a lost piece lowers the suggestion.
  const inputs = [...new Set(slot.inputs.map(row => row.inputId))].map(inputId => {
    const parts = slot.inputs.filter(row => row.inputId === inputId);
    return { ...order.inputs.find(input => input.inputId === inputId)!, planned: parts.reduce((sum, row) => addQuantities(sum, row.planned), '0'), parts };
  });
  const lost = review?.preview.items.filter(item => Number(item.lost) > 0) ?? [];
  const hasLoss = (productId: string) => Number((lostPieces[productId] ?? '').replace(',', '.')) > 0;
  const lossItems = slot.items.map(item => ({
    productId: item.productId, planned: item.quantity, lost: lostPieces[item.productId] ?? '', printedPercent: printed[item.productId] ?? '',
  }));
  const clearTyped = (inputId: string) => setTypedUse(({ [inputId]: _removed, ...others }) => others);
  const totals = review?.preview.order;
  return <>
    <div hidden={!!review}>
      <Form label={seeCosts ? 'Conferir custos' : 'Conferir término'} cancel="Cancelar" action={async values => {
        const minutes = String(values.get('printMinutes') ?? '').trim();
        const payload = {
          finishedAt: iso(values.get('finishedAt')), absorbLoss: values.has('absorbLoss'), shipOut: values.has('shipOut'),
          ...(minutes ? { printMinutes: Number(minutes) } : {}),
          items: slot.items.map(item => ({ productId: item.productId, lost: String(values.get('lost' + item.productId) || '0') })),
          inputs: inputs.map(input => ({ inputId: input.inputId, used: String(values.get('used' + input.inputId) || input.planned) })),
        };
        const preview = await api<Preview>(path + '/preview', payload);
        setReview({ payload, preview, absorb: payload.absorbLoss, shipOut: payload.shipOut });
      }}>
        {several && <p className="hint">{last ? 'É a última placa: ao terminar, a ordem é concluída com a soma de todas as placas.'
          : 'As peças boas desta placa entram no estoque, reservadas para a ordem, e os insumos dela saem do estoque.'}</p>}
        <div className="form-grid">
          <Field name="finishedAt" label="Término real" type="datetime-local" defaultValue={localValue()} />
          <Field name="printMinutes" label="Tempo cobrado (min)" inputMode="numeric" required={false} hint="Vazio: diferença entre início e término." />
        </div>
        <h3>Peças perdidas (opcional)</h3>
        {slot.items.map(item => <div className="form-grid" key={item.productId}>
          <label>{product(item.productId).sku} ({product(item.productId).symbol})
            <input name={'lost' + item.productId} inputMode="decimal" placeholder="0" value={lostPieces[item.productId] ?? ''}
              onChange={event => setLostPieces(values => ({ ...values, [item.productId]: event.target.value }))} />
            <span className="hint">De {quantity(item.quantity)} {product(item.productId).symbol} {several ? 'nesta placa' : ''}</span></label>
          {hasLoss(item.productId) && <label>Quanto da peça perdida foi impresso (%)
            <input name={'printed' + item.productId} inputMode="decimal" placeholder="100" value={printed[item.productId] ?? ''}
              onChange={event => setPrinted(values => ({ ...values, [item.productId]: event.target.value }))} />
            <span className="hint">Vazio: gastou todo o material da peça.</span></label>}
        </div>)}
        <h3>Consumo real</h3>
        <div className="form-grid">{inputs.map(input => {
          const suggested = suggestedConsumption(input.planned, input.parts, lossItems);
          const typed = typedUse[input.inputId];
          return <div className="stack" style={{ gap: 6 }} key={input.inputId}>
            <label>{input.sku} ({input.symbol})
              <input name={'used' + input.inputId} inputMode="decimal" required value={typed ?? suggested}
                onChange={event => setTypedUse(values => ({ ...values, [input.inputId]: event.target.value }))} /></label>
            {typed !== undefined && typed !== suggested
              ? <button type="button" className="btn ghost small" style={{ alignSelf: 'flex-start' }} onClick={() => clearTyped(input.inputId)}>
                Usar sugestão: {quantity(suggested)} {input.symbol}</button>
              : <span className="hint">{suggested === input.planned ? 'Previsto' : 'Sugerido pela perda. Previsto'}: {quantity(input.planned)} {input.symbol}</span>}
          </div>;
        })}</div>
        <label className="check"><input name="absorbLoss" type="checkbox" />Embutir a perda no custo das peças boas</label>
        {last && order.linkedSale && order.linkedSale.status !== 'CANCELED' && <p className="hint">{order.linkedSale.status === 'DONE'
          ? 'A venda #' + order.linkedSale.number + ' já foi concluída. As peças dela saem do estoque junto com a conclusão da ordem. Se faltar alguma, a venda fica aguardando.'
          : 'As peças ficam reservadas para a venda #' + order.linkedSale.number + ' e saem do estoque quando ela for concluída.'}</p>}
        {last && order.linkedSale?.status === 'CANCELED' && <p className="hint">A venda #{order.linkedSale.number} foi cancelada. As peças ficam livres no estoque.</p>}
        {last && !order.linkedSale && <label className="check"><input name="shipOut" type="checkbox" />Produzir e já dar saída (encomenda)</label>}
        {last && !order.linkedSale && order.items.some(item => Number(item.fromStock) > 0) && <p className="hint">Com a saída, as peças do estoque ({order.items.filter(item => Number(item.fromStock) > 0)
          .map(item => quantity(item.fromStock) + ' ' + item.symbol + ' de ' + item.sku).join(', ')}) saem junto com as produzidas. Sem ela, a reserva delas acaba com a ordem.</p>}
      </Form>
    </div>
    {review && <div className="stack">
      {review.preview.partialCost && <div className="info">Há insumo sem custo registrado, então o custo considera apenas os demais.</div>}
      {lost.length > 0 && !seeCosts && <div className="info">{review.absorb ? 'A perda será embutida no custo das peças boas.' : 'As peças boas mantêm o custo normal, e a perda fica registrada na ordem.'}</div>}
      {lost.length > 0 && seeCosts && (review.absorb
        ? <div className="info" role="alert"><strong>A perda será embutida no custo.</strong> {lost.map(item => item.sku + ' passa de ' + brl(item.fullUnitCost) + ' para ' +
          (item.unitCost === null ? '— (nenhuma peça boa)' : brl(item.unitCost)) + ' por ' + item.symbol).join('; ')}. Isso aumenta o custo médio em estoque.</div>
        : <div className="info">As peças boas mantêm o custo normal. A perda de <strong>{brl(review.preview.lossCost)}</strong> fica registrada na ordem.</div>)}
      {several && <h3>{'Placa ' + slot.position}</h3>}
      <PiecesTable items={review.preview.items} seeCosts={seeCosts} printMinutes={review.preview.printMinutes} machineCost={review.preview.machineCost}
        expenseCost={review.preview.expenseCost} totalCost={review.preview.totalCost} />
      {several && totals && <><h3>Ordem inteira</h3>
        <PiecesTable items={totals.items} seeCosts={seeCosts} printMinutes={totals.printMinutes} machineCost={totals.machineCost}
          expenseCost={totals.expenseCost} totalCost={totals.totalCost} /></>}
      {review.preview.sale && <SaleSummary sale={review.preview.sale} paymentName={review.preview.sale.paymentName} feePercent={review.preview.sale.feePercent} seeCosts={seeCosts} />}
      {review.shipOut && <p className="hint">As peças boas da ordem saem do estoque na mesma operação.</p>}
      <Form label={last ? 'Confirmar conclusão' : 'Confirmar término'} extra={<button type="button" className="btn secondary" onClick={() => setReview(undefined)}>Voltar</button>} action={async () => {
        await api(path + '/finish', review.payload);
        await done(last ? 'Ordem concluída.' : 'Placa ' + slot.position + ' terminada. As peças boas estão no estoque, reservadas para a ordem.');
        closePanel?.();
      }} />
    </div>}
  </>;
}

function PiecesTable({ items, seeCosts, printMinutes, machineCost, expenseCost, totalCost }: {
  items: PreviewItem[]; seeCosts: boolean; printMinutes: number; machineCost?: string; expenseCost?: string; totalCost?: string;
}) {
  return <Table columns={['Produto', { label: 'Boas', end: true }, { label: 'Perdidas', end: true },
    ...(seeCosts ? [{ label: 'Custo por peça', end: true }, { label: 'Valor da perda', end: true }] : [])]}
    rows={items.map(item => [
      by(item.name, <Title name={item.name} code={item.sku} />), by(item.good, quantity(item.good) + ' ' + item.symbol), by(item.lost, quantity(item.lost) + ' ' + item.symbol),
      ...(seeCosts ? [by(item.unitCost, <strong>{brl(item.unitCost)}</strong>), by(item.lossCost, brl(item.lossCost))] : []),
    ])}
    footer={seeCosts ? <><span>Máquina e energia: {brl(machineCost)} · {duration(printMinutes)} · Despesas: {brl(expenseCost)}</span>
      <span>Custo total: <strong>{brl(totalCost)}</strong></span></> : <span>Tempo cobrado: {duration(printMinutes)}</span>} />;
}

function OrderDetails({ order, seeCosts }: { order: Order; seeCosts: boolean }) {
  const finished = order.items.some(item => item.good !== null);
  return <div className="stack">
    <dl className="dl">
      <div><dt>{order.slots.length > 1 ? 'Impressoras' : 'Impressora'}</dt><dd>{[...new Set(order.slots.map(slot => slot.printer.name))].join(', ') || order.printer.name}</dd></div>
      {order.linkedSale && <div><dt>Venda</dt><dd><RecordLink kind="sale" number={order.linkedSale.number} />
        <span className="hint" style={{ display: 'block' }}>O preço e o resultado ficam na venda, com o custo desta ordem.</span></dd></div>}
      <div><dt>Criada por</dt><dd>{order.user.name}</dd></div>
      <div><dt>Início previsto</dt><dd>{dateTime(order.plannedStart)}</dd></div>
      <div><dt>Término previsto</dt><dd>{dateTime(order.expectedEnd)}</dd></div>
      <div><dt>Tempo estimado</dt><dd>{duration(order.estimatedMinutes)}</dd></div>
      {order.startedAt && <div><dt>Início real</dt><dd>{dateTime(order.startedAt)}</dd></div>}
      {order.finishedAt && <div><dt>Encerrada em</dt><dd>{dateTime(order.finishedAt)}</dd></div>}
      {order.printMinutes !== null && <div><dt>Tempo cobrado</dt><dd>{duration(order.printMinutes)}</dd></div>}
      {seeCosts && order.machineCost != null && <div><dt>Máquina e energia</dt><dd>{brl(order.machineCost)}</dd></div>}
      {seeCosts && order.items.some(item => Number(item.fromStock) > 0) && <div><dt>Peças do estoque</dt><dd>{order.items.filter(item => Number(item.fromStock) > 0)
        .map(item => quantity(item.fromStock) + ' ' + item.sku + ' × ' + brl(item.stockUnitCost)).join(' · ')}
        <span className="hint" style={{ display: 'block' }}>Entram no resultado da venda pelo custo médio, {order.status === 'DONE' ? 'congelado na conclusão' : 'de hoje'}. Não fazem parte do custo de produção.</span></dd></div>}
      {seeCosts && order.expenseCost != null && <div><dt>Despesas</dt><dd>{brl(order.expenseCost)}</dd></div>}
      {seeCosts && order.totalCost != null && <div><dt>Custo total</dt><dd>{brl(order.totalCost)}</dd></div>}
      {seeCosts && order.lossCost != null && <div><dt>Valor da perda</dt><dd>{brl(order.lossCost)}{order.absorbLoss ? ' (embutida nas peças boas)' : ''}</dd></div>}
      {order.notes && <div><dt>Observação</dt><dd>{order.notes}</dd></div>}
    </dl>
    {order.slots.length > 1 && <Table responsive={false} columns={['Placa', 'Peças', 'Impressora', 'Início', { label: 'Tempo', end: true }, 'Situação']}
      rows={order.slots.map(slot => [
        by(slot.position, 'Placa ' + slot.position),
        by(platePieces(order, slot), platePieces(order, slot)),
        by(slot.printer.name, slot.printer.name),
        by(slot.startedAt ?? slot.plannedStart, dateTime(slot.startedAt ?? slot.plannedStart) + (slot.startedAt ? '' : ' (previsto)')),
        by(slot.printMinutes ?? slot.minutes, duration(slot.printMinutes ?? slot.minutes)),
        by(plateStatus(slot), plateStatus(slot)),
      ])} />}
    {order.budget && <BudgetSummary budget={order.budget} minutes={order.estimatedMinutes} />}
    {order.sale.values && <SaleSummary sale={order.sale.values} paymentName={order.sale.paymentName} feePercent={order.sale.feePercent} seeCosts={seeCosts} />}
    <Table responsive={false} columns={['Produto', { label: 'Ordem', end: true },
      ...(finished ? [{ label: 'Boas', end: true }, { label: 'Perdidas', end: true }, ...(seeCosts ? [{ label: 'Custo por peça', end: true }] : [])] : []),
      { label: 'Preço', end: true },
      ...(order.budget ? [{ label: 'Total estimado', end: true }, { label: 'Estimado por peça', end: true }, { label: 'Preço sugerido', end: true }] : [])]}
      rows={order.items.map(item => {
        const estimate = order.budget?.items.find(row => row.productId === item.productId);
        return [
          by(item.name, <Title name={item.name} code={item.sku} />),
          by(item.planned, quantity(item.planned) + ' ' + item.symbol + (Number(item.fromStock) > 0 ? ' + ' + quantity(item.fromStock) + ' do estoque' : '')),
          ...(finished ? [by(item.good ?? '0', quantity(item.good ?? '0')), by(item.lost ?? '0', quantity(item.lost ?? '0')), ...(seeCosts ? [by(item.unitCost, brl(item.unitCost))] : [])] : []),
          by(item.salePrice, item.salePrice === null ? '—' : brl(item.salePrice)),
          ...(order.budget ? [by(estimate?.totalCost, '≈ ' + brl(estimate?.totalCost)), by(estimate?.unitCost, '≈ ' + brl(estimate?.unitCost)),
            by(estimate?.suggestedPrice, <span title={estimate?.belowTargetMargin ? 'O preço confirmado está abaixo da margem desejada.' : undefined}>
              {estimate?.suggestedPrice ? brl(estimate.suggestedPrice) : '—'}{estimate?.belowTargetMargin ? ' ⚠' : ''}</span>)] : []),
        ];
      })} />
    <InputsTable inputs={order.inputs} />
    {order.expenses.length > 0 && <Table responsive={false} columns={['Despesa', 'Origem', { label: 'Valor', end: true }]}
      rows={order.expenses.map(row => [row.title, row.source === 'INPUT' ? (row.edited ? 'Insumo (editada)' : 'Insumo') : 'Manual', by(row.value, brl(row.value))])} />}
    {order.revision > 0 && <RevisionHistory orderId={order.id} seeCosts={seeCosts} />}
  </div>;
}

function SaleSummary({ sale, paymentName, feePercent, seeCosts }: { sale: SaleValues; paymentName: string | null; feePercent: string; seeCosts: boolean }) {
  return <>
    <h3>Venda</h3>
    {sale.partial && <div className="info">Há item sem preço, então a venda considera apenas os demais.</div>}
    <dl className="dl">
      <div><dt>Bruto</dt><dd>{brl(sale.gross)}</dd></div>
      <div><dt>Desconto</dt><dd>{brl(sale.discount)}</dd></div>
      <div><dt>Total da venda</dt><dd>{brl(sale.total)}</dd></div>
      <div><dt>Pagamento</dt><dd>{paymentName ?? '—'}</dd></div>
      <div><dt>Taxa ({decimal(feePercent)}%)</dt><dd>{brl(sale.fee)}</dd></div>
      <div><dt>Líquido</dt><dd><strong>{brl(sale.net)}</strong></dd></div>
      {seeCosts && sale.profit !== undefined && <div><dt>Resultado</dt><dd>{brl(sale.profit)}{sale.marginPercent != null ? ' · ' + decimal(sale.marginPercent) + '%' : ''}</dd></div>}
    </dl>
  </>;
}

function BudgetSummary({ budget, minutes }: { budget: Budget; minutes: number }) {
  return <>
    <div className="info"><strong>Orçamento estimado.</strong> Usa o custo médio, a impressora e a tarifa de agora. Nada é congelado até a ordem ser concluída.</div>
    {budget.partialCost && <div className="info" role="alert"><strong>Orçamento parcial.</strong> Sem custo registrado: {budget.missingCost.join(', ')}. O total considera apenas os demais insumos.</div>}
    <dl className="dl">
      <div><dt>Insumos previstos</dt><dd>≈ {brl(budget.materialCost)}</dd></div>
      <div><dt>Máquina e energia ({duration(minutes)})</dt><dd>≈ {brl(budget.machineCost)}</dd></div>
      <div><dt>Despesas</dt><dd>≈ {brl(budget.expenseCost)}</dd></div>
      <div><dt>Total estimado</dt><dd><strong>≈ {brl(budget.totalCost)}</strong></dd></div>
    </dl>
  </>;
}

/** Each product's lost pieces that no plate reprints yet: lost on ended plates minus what the plates print beyond the order. */
export function awaitingReplacement(order: Order) {
  return order.items.flatMap(item => {
    const rows = order.slots.flatMap(slot => slot.items.filter(row => row.productId === item.productId));
    const lost = rows.reduce((sum, row) => addQuantities(sum, row.lost ?? '0'), '0');
    const pieces = rows.reduce((sum, row) => addQuantities(sum, row.quantity), '0');
    const open = Number(lost) - (Number(pieces) - Number(item.planned));
    return open > 0 ? [{ ...item, open: String(Math.round(open * 1e6) / 1e6) }] : [];
  });
}

/** Lost pieces return to a plate that has not started, or to a new plate. Their inputs are reserved at once. */
function ReplacePieces({ order, printers, close, done }: { order: Order; printers: { id: string; name: string }[]; close: () => void; done: (text: string) => Promise<void> }) {
  const awaiting = awaitingReplacement(order);
  const waiting = waitingPlates(order);
  const [productId, setProductId] = useState(awaiting[0]?.productId ?? '');
  const [target, setTarget] = useState<'new' | 'plate'>(waiting.length ? 'plate' : 'new');
  const chosen = awaiting.find(item => item.productId === productId);
  return <ModalForm title={'Repor peças da ordem #' + order.number} subtitle="As peças voltam para uma placa, e os insumos delas ficam reservados agora."
    label="Repor peças" close={close} action={async values => {
      const hours = Number(values.get('hours') || 0);
      const minutes = hours * 60 + Number(values.get('minutes') || 0);
      if (target === 'new' && !(Number.isInteger(minutes) && minutes > 0)) throw new Error('Informe o tempo da nova placa em horas e minutos inteiros.');
      await api('production/orders/' + order.id + '/replace', {
        productId, quantity: String(values.get('quantity')).trim(),
        ...(target === 'plate' ? { position: Number(values.get('position')) }
          : { slot: { printerId: String(values.get('printerId')), plannedStart: iso(values.get('plannedStart')), minutes } }),
      });
      await done('Peças repostas. Os insumos delas estão reservados.');
    }}>
    {awaiting.length > 1 && <Select name="productId" label="Produto" defaultValue={productId} onChange={setProductId}
      options={awaiting.map(item => ({ id: item.productId, name: item.name + ' · ' + quantity(item.open) + ' ' + item.symbol + ' perdidas' }))} />}
    <Field key={productId} name="quantity" label={'Peças de ' + (chosen?.name ?? '') + ' (' + (chosen?.symbol ?? '') + ')'} inputMode="decimal" defaultValue={chosen?.open}
      hint={'Perdidas e ainda sem reposição: ' + quantity(chosen?.open ?? '0')} />
    {waiting.length > 0 && <div className="segmented" role="radiogroup" aria-label="Para onde vão as peças">
      <label className="check"><input type="radio" name="target" checked={target === 'plate'} onChange={() => setTarget('plate')} />Somar a uma placa que não começou</label>
      <label className="check"><input type="radio" name="target" checked={target === 'new'} onChange={() => setTarget('new')} />Criar uma placa nova</label>
    </div>}
    {target === 'plate'
      ? <Select name="position" label="Placa" options={waiting.map(slot => ({ id: String(slot.position), name: plateName(slot) + ' · prevista ' + dateTime(slot.plannedStart) }))} />
      : <div className="form-grid">
        <Select name="printerId" label="Impressora" options={printers} defaultValue={order.slots[order.slots.length - 1]?.printer.id} />
        <Field name="plannedStart" label="Início previsto" type="datetime-local" defaultValue={localValue()} />
        <Field name="hours" label="Tempo (horas)" inputMode="numeric" required={false} placeholder="1" />
        <Field name="minutes" label="Minutos" inputMode="numeric" required={false} placeholder="0" />
      </div>}
  </ModalForm>;
}
