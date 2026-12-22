import { useEffect, useId, useRef, useState } from 'react';
import { CalendarClock, CheckCircle2, ChevronDown, Eye, FileText, Pencil, Play, Plus, Wrench, X } from 'lucide-react';
import type { ColorChoice, ColoredProduct } from './color-choice';
import { DateRangeField } from './date-range';
import { decimal, duration, productsSummary } from './format';
import { CorrectOrder, CorrectPlate, RevisionHistory } from './order-correction';
import { OrderForm } from './order-form';
import { OrderPdf } from './order-pdf';
import { RecordLink } from './record-link';
import { siblingsOf } from './slots';
import { StartPicker } from './start-picker';
import { pageNumber, record, sorting, text, useUrlState } from './url-state';
import {
  api, Badge, brl, by, dateTime, Field, Filters, Form, Loading, message, Modal, ModalForm, notify, PageActions, quantity, SearchInput, MultiSelect, Select, sortParam, SortState, Table, Title, type Tone, useClosePanel, useData,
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
  /** Approved pieces on the ended plates, and pieces still waiting on the open ones. */
  approved: string; waiting: string;
  /** Pieces an ended order still owes, when a reprint was dismissed: they wait for a complementary production. */
  short?: string;
  /** Inputs outside the plates, while the order is planned. */
  extras: { inputId: string; sku: string; name: string; symbol: string; quantity: string }[];
};
type SaleValues = { gross: string; discount: string; charges?: string; total: string; fee: string; net: string; partial: boolean; profit?: string; marginPercent?: string | null };
type Sale = { discountPercent: string; paymentMethodId: string | null; paymentName: string | null; feePercent: string; customFee: boolean; values: SaleValues | null };
export type OrderInput = {
  inputId: string; sku: string; name: string; brand: string | null; symbol: string; familyId: string; planned: string; used: string | null;
  /** What the order holds in stock now: its running plates and its extras. A pending plate holds nothing until it starts. */
  held: string;
  parts: { productId: string; planned: string; colorInputId: string | null }[]; replaces: string[];
  colors: { id: string; label: string; typeId: string; groupId: string | null; colorId: string }[];
};
export type PlateStatus = 'PENDING' | 'SCHEDULED' | 'PRINTING' | 'DONE';
export type Disposition = 'DISCARD' | 'REUSE';
/** A plate of the order: pending until scheduled on its printer, then printing and done. */
export type OrderSlot = {
  position: number; status: PlateStatus; printer: { id: string; name: string }; plannedStart: string | null; minutes: number; expectedEnd: string | null;
  startedAt: string | null; finishedAt: string | null; printMinutes: number | null; machineCost?: string | null; absorbLoss: boolean; lossPercent: string;
  /** The plate whose missing pieces this one reprints. */
  replaces: number | null;
  /** The pieces it prints. Once it ends, what came off it, the approved ones, the lost ones and their destination, and, with stock:view, its costs. */
  items: {
    productId: string; quantity: string; produced: string | null; lost: string | null; approved: string | null; disposition: Disposition | null;
    reuseProduct: { id: string; sku: string; name: string } | null; unitCost?: string | null; totalCost?: string | null; lossCost?: string | null;
  }[];
  /** While open, what was typed for it and what it takes with its lost material; once ended, what it used. */
  inputs: { productId: string; inputId: string; colorInputId: string | null; quantity: string | null; planned: string; used: string | null }[];
  /** What ending it takes of the plan, while it prints. */
  shares: { productId: string; inputId: string; planned: string }[];
};
export type Order = {
  slots: OrderSlot[];
  id: string; number: number; revision: number; status: Status; notes: string | null; printer: { id: string; name: string }; user: { name: string };
  customerId: string | null; customerName: string | null; customerContact: string | null;
  /** The earliest scheduled or real start and the latest end. Null while every plate is pending. */
  plannedStart: string | null; estimatedMinutes: number; expectedEnd: string | null; startedAt: string | null; finishedAt: string | null; printMinutes: number | null;
  powerWatts?: string | null; energyRate?: string | null; hourlyCost?: string | null;
  machineCost?: string | null; totalCost?: string | null; lossCost?: string | null; absorbLoss: boolean; items: OrderItem[]; inputs: OrderInput[];
  budget: Budget | null; sale: Sale; linkedSale: { id: string; number: number; status: 'DRAFT' | 'DONE' | 'CANCELED' } | null; expenses: OrderExpense[]; expenseCost?: string | null;
};
export type OrderExpense = {
  id: string; source: 'INPUT' | 'MANUAL'; inputId: string | null; title: string; value: string; edited: boolean; suggested: string | null;
  /** A manual expense billed to the customer too, such as a freight. */
  charged?: boolean;
  /** The product whose pieces carry it; null spreads it over every produced piece. */
  productId?: string | null; sku?: string | null;
};
type Budget = {
  machineCost: string; expenseCost: string; materialCost: string; totalCost: string; partialCost: boolean; missingCost: string[];
  items: { productId: string; totalCost: string; unitCost: string; suggestedPrice: string | null; belowTargetMargin: boolean }[];
};
export type OrdersView = {
  orders: Order[]; page: number; pageSize: number; total: number; printers: { id: string; name: string }[]; filterPrinters: { id: string; name: string }[];
  paymentMethods: { id: string; name: string; feePercent: string | null }[];
  inputs: { id: string; sku: string; name: string; symbol: string; familyId: string; typeId: string; groupId: string | null; colorId: string | null }[];
  colors: ColorChoice[];
  /** Whether this profile may create a product for reused pieces (catalog:operate). */
  createProducts?: boolean;
  products: (ColoredProduct & {
    sku: string; symbol: string; unitId: string; familyId?: string; typeId: string; printMinutes?: string | null; printerId?: string | null; salePrice?: string | null; marginPercent?: string | null;
    recipe: { inputs: { inputId: string; quantity: string | null }[]; colors: { colorInputId: string; quantity: string | null }[] };
  })[];
};
/** The values only come with stock:view. */
type PreviewItem = { productId: string; sku: string; name: string; symbol: string; good: string; lost: string; unitCost?: string | null; fullUnitCost?: string; lossCost?: string; reuseValue?: string };
type PreviewTotals = { printMinutes: number; machineCost?: string; expenseCost?: string; totalCost?: string; lossCost?: string; items: PreviewItem[] };
/** One plate, and the whole order when it is the last one. */
type Preview = PreviewTotals & {
  position: number; last: boolean; partialCost?: boolean; order: PreviewTotals | null;
  /** Whether a new pending plate reprints the missing pieces. */
  replace: boolean;
  sale: (SaleValues & { feePercent: string; paymentName: string | null }) | null;
  /** Pieces still short after this plate, which a new pending plate reprints. */
  missing: { productId: string; sku: string; name: string; symbol: string; quantity: string }[];
};
type OrderDialog = 'edit' | 'schedule' | 'start' | 'finish' | 'correctPlate' | 'cancel' | 'details' | 'correct' | 'pdf';
type Dialog = { kind: 'new' } | { kind: OrderDialog; order: Order };

const statuses: Record<Status, { name: string; tone?: Tone }> = {
  PLANNED: { name: 'Planejada' }, PRINTING: { name: 'Em impressão', tone: 'info' }, DONE: { name: 'Concluída', tone: 'ok' }, CANCELED: { name: 'Cancelada', tone: 'warn' },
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
const plateStatuses: Record<PlateStatus, string> = { PENDING: 'Pendente', SCHEDULED: 'Agendada', PRINTING: 'Em impressão', DONE: 'Concluída' };
const plateTones: Record<PlateStatus, Tone | undefined> = { PENDING: undefined, SCHEDULED: 'warn', PRINTING: 'info', DONE: 'ok' };
/** How a plate stands, with its schedule when it has one. */
const plateWhen = (slot: OrderSlot) => slot.status === 'PENDING' ? 'Pendente · sem horário'
  : slot.status === 'SCHEDULED' ? 'Agendada para ' + dateTime(slot.plannedStart!) : plateStatuses[slot.status] + ' · ' + dateTime(slot.finishedAt ?? slot.startedAt!);

/** The next step of the order keeps its name, and the rest are icons in fixed places so the rows line up. */
function OrderActions({ order, edit, correct, open }: {
  order: Order; edit: boolean; correct: boolean; open: (kind: OrderDialog, order: Order) => void;
}) {
  const open_ = openPlates(order).length > 0;
  const next = edit && order.status === 'PLANNED' ? { kind: 'start', label: 'Iniciar', Icon: Play } as const
    : edit && order.status === 'PRINTING' && open_ ? { kind: 'finish', label: order.slots.length > 1 ? 'Terminar placa' : 'Concluir', Icon: CheckCircle2 } as const
    : edit && order.status === 'PRINTING' && waitingPlates(order).length ? { kind: 'start', label: 'Iniciar placa', Icon: Play } as const
    : correct && order.status === 'DONE' ? { kind: 'correct', label: 'Corrigir', Icon: Wrench } as const : null;
  const cancelable = edit && (order.status === 'PLANNED' || order.status === 'PRINTING');
  const side = (kind: 'details' | 'pdf' | 'edit' | 'cancel' | 'start' | 'schedule' | 'correctPlate', label: string, Icon: typeof Eye) => <button type="button" className={'btn ghost small order-action ' + kind} title={label}
    aria-label={label + ' ordem ' + order.number} onClick={() => open(kind, order)}><Icon size={16} aria-hidden="true" /><span className="order-action-label">{label}</span></button>;
  return <div className="order-actions">
    {next && <button type="button" className="btn secondary small order-action-next" aria-label={next.label + ' ordem ' + order.number} onClick={() => open(next.kind, order)}>
      <next.Icon size={15} aria-hidden="true" />{next.label}</button>}
    {side('details', 'Ver', Eye)}
    {side('pdf', 'PDF', FileText)}
    {edit && order.status === 'PLANNED' && side('edit', 'Editar', Pencil)}
    {edit && (order.status === 'PLANNED' || order.status === 'PRINTING') && waitingPlates(order).length > 0 && side('schedule', 'Agendar placas', CalendarClock)}
    {edit && order.status === 'PRINTING' && waitingPlates(order).length > 0 && open_ && side('start', 'Iniciar placa', Play)}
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
        order.printer.name, <span><Badge dot tone={statuses[order.status].tone}>{statuses[order.status].name}</Badge>
          {(order.status === 'PLANNED' || order.status === 'PRINTING') && order.slots.some(slot => slot.status === 'PENDING') && <span className="hint" style={{ display: 'block' }}>
            {order.slots.filter(slot => slot.status === 'PENDING').length === 1 ? '1 placa pendente' : order.slots.filter(slot => slot.status === 'PENDING').length + ' placas pendentes'}</span>}
          {order.linkedSale && <span className="hint" style={{ display: 'block' }}><RecordLink kind="sale" number={order.linkedSale.number} /></span>}</span>,
        <span className="muted">{order.startedAt ?? order.plannedStart ? dateTime(order.startedAt ?? order.plannedStart!) : 'A agendar'}</span>,
        <span className="muted">{order.finishedAt ?? order.expectedEnd ? dateTime(order.finishedAt ?? order.expectedEnd!) : '—'}</span>,
        ...(seeCosts ? [order.budget ? <span title="Estimativa com os custos atuais. Nada é congelado até concluir.">≈ {brl(order.budget.totalCost)}
          <span className="hint" style={{ display: 'block' }}>{order.budget.partialCost ? 'Orçamento parcial' : 'Orçamento'}</span></span> : brl(order.totalCost)] : []),
        <OrderActions order={order} edit={edit} correct={correct} open={open} />,
      ])} />}

    {data && dialog?.kind === 'new' && <Modal wide title="Nova ordem de produção" close={() => setDialog(undefined)}><OrderForm view={data} seeCosts={seeCosts} importQuotes={importQuotes} done={created} /></Modal>}
    {data && dialog?.kind === 'edit' && <Modal wide title={'Editar ordem #' + dialog.order.number} subtitle="Nada muda no estoque até a impressão começar." close={() => setDialog(undefined)}>
      <OrderForm view={data} order={dialog.order} seeCosts={seeCosts} done={done} /></Modal>}
    {dialog?.kind === 'start' && <ModalForm title={(dialog.order.status === 'PLANNED' ? 'Iniciar ordem #' : 'Iniciar placa da ordem #') + dialog.order.number}
      subtitle={dialog.order.status === 'PLANNED' ? 'A placa reserva os insumos dela ao começar, e os extras dos produtos ficam reservados até a conclusão.' : 'A placa reserva os insumos dela ao começar. Se faltar saldo, a placa não começa.'}
      label="Iniciar impressão" close={() => setDialog(undefined)} action={async values => {
        const position = values.get('position');
        await api('production/orders/' + dialog.order.id + '/start', { startedAt: iso(values.get('startedAt')), ...(position ? { position: Number(position) } : {}) });
        await done(dialog.order.slots.length > 1 ? 'Placa iniciada.' : 'Impressão iniciada.');
      }}>
      {dialog.order.slots.length > 1 && <Select name="position" label="Placa" defaultValue={String(waitingPlates(dialog.order)[0]?.position ?? '')}
        options={waitingPlates(dialog.order).map(slot => ({ id: String(slot.position), name: plateName(slot) + ' · ' + plateWhen(slot).toLowerCase() }))} />}
      <p className="hint">O início real vale para o custo e o tempo, mesmo que a placa esteja pendente ou agendada para outro horário.</p>
      <Field name="startedAt" label="Início real" type="datetime-local" defaultValue={localValue()} />
      {dialog.order.status === 'PLANNED' && <InputsTable inputs={dialog.order.inputs} />}
    </ModalForm>}
    {data && dialog?.kind === 'finish' && <Modal wide title={(dialog.order.slots.length > 1 ? 'Terminar placa da ordem #' : 'Concluir ordem #') + dialog.order.number} close={() => setDialog(undefined)}>
      <FinishOrder order={dialog.order} products={data.products} createProducts={data.createProducts ?? false} seeCosts={seeCosts} done={done} /></Modal>}
    {data && dialog?.kind === 'schedule' && <SchedulePlate order={dialog.order} printers={data.printers} close={() => setDialog(undefined)} done={done} />}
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
    {dialog?.kind === 'details' && <Modal wide title={'Ordem #' + dialog.order.number} status={<Badge dot tone={statuses[dialog.order.status].tone}>{statuses[dialog.order.status].name}</Badge>} close={() => setDialog(undefined)}>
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

type ReuseTarget = { id: string; sku: string; name: string; familyId?: string };
function FinishOrder({ order, products, createProducts, seeCosts, done }: {
  order: Order; products: ReuseTarget[]; createProducts: boolean; seeCosts: boolean; done: (text: string) => Promise<void>;
}) {
  const open = openPlates(order);
  const [position, setPosition] = useState(open[0]?.position);
  const slot = order.slots.find(row => row.position === position);
  if (!slot) return <p className="muted">Nenhuma placa está imprimindo.</p>;
  return <div className="stack">
    {open.length > 1 && <Select name="plate" label="Placa" defaultValue={String(position)} onChange={value => setPosition(Number(value))}
      options={open.map(row => ({ id: String(row.position), name: plateName(row) + ' · iniciada ' + dateTime(row.startedAt!) }))} />}
    <FinishPlate key={slot.position} order={order} slot={slot} products={products} createProducts={createProducts} seeCosts={seeCosts} done={done} />
  </div>;
}

/** What happens to the lost pieces of one product: discarded, reused only as a record, or reused as pieces of another product, existing or new. */
type LostChoice = 'DISCARD' | 'RECORD' | 'PRODUCT' | 'NEW';
type PieceRow = { produced: string; approved: string; lost: LostChoice; reuseProductId: string; newSku: string; newName: string };
const amount = (text: string) => Number(text.trim().replace(',', '.'));
const exact = (value: number) => String(Math.round(value * 1e6) / 1e6);

function FinishPlate({ order, slot, products, createProducts, seeCosts, done }: {
  order: Order; slot: OrderSlot; products: ReuseTarget[]; createProducts: boolean; seeCosts: boolean; done: (text: string) => Promise<void>;
}) {
  const [review, setReview] = useState<{ payload: Record<string, unknown>; preview: Preview; absorb: boolean; shipOut: boolean }>();
  const [pieces, setPieces] = useState<Record<string, PieceRow>>(() => Object.fromEntries(slot.items.map(item =>
    [item.productId, { produced: item.quantity, approved: item.quantity, lost: 'DISCARD' as LostChoice, reuseProductId: '', newSku: '', newName: '' }])));
  const [typedUse, setTypedUse] = useState<Record<string, string>>({});
  // A plate that already reprints pieces starts without a new reprint, so a bad batch does not loop forever.
  const [replace, setReplace] = useState(slot.replaces === null);
  const closePanel = useClosePanel();
  const several = order.slots.length > 1;
  const path = 'production/orders/' + order.id + '/slots/' + slot.position;
  const product = (productId: string) => order.items.find(item => item.productId === productId)!;
  const change = (productId: string, values: Partial<PieceRow>) => setPieces(items => ({ ...items, [productId]: { ...items[productId], ...values } }));
  const lostOf = (productId: string) => {
    const row = pieces[productId];
    return Math.max(0, amount(row.produced) - amount(row.approved)) || 0;
  };
  // Missing pieces leave the plate's consumption to the new plate, so the suggestion follows the pieces that came off it.
  const inputs = [...new Set(slot.shares.map(row => row.inputId))].map(inputId => {
    const parts = slot.shares.filter(row => row.inputId === inputId);
    const planned = parts.reduce((sum, row) => sum + Number(row.planned), 0);
    const suggested = parts.reduce((sum, row) => {
      const item = slot.items.find(line => line.productId === row.productId);
      const made = item ? Math.min(1, Math.max(0, amount(pieces[row.productId]?.produced ?? item.quantity) / Number(item.quantity))) : 1;
      return sum + Number(row.planned) * (Number.isFinite(made) ? made : 1);
    }, 0);
    const input = order.inputs.find(line => line.inputId === inputId);
    return { inputId, sku: input?.sku ?? inputId, symbol: input?.symbol ?? '', planned: exact(planned), suggested: exact(suggested) };
  });
  // Reused pieces only enter a product of the same unit family that the order does not consume.
  const reuseOptions = (productId: string) => {
    const familyId = products.find(item => item.id === productId)?.familyId;
    return products.filter(item => item.id !== productId && (!familyId || item.familyId === familyId) && !order.inputs.some(input => input.inputId === item.id))
      .map(item => ({ id: item.id, name: item.sku + ' · ' + item.name }));
  };
  const lost = review?.preview.items.filter(item => Number(item.lost) > 0) ?? [];
  const totals = review?.preview.order;
  const last = review ? review.preview.last : order.slots.every(row => row.position === slot.position || row.finishedAt);
  return <>
    <div hidden={!!review}>
      <Form label={seeCosts ? 'Conferir custos' : 'Conferir término'} cancel="Cancelar" action={async values => {
        const minutes = String(values.get('printMinutes') ?? '').trim();
        const items = slot.items.map(item => {
          const row = pieces[item.productId];
          const sku = product(item.productId).sku;
          if (!row.produced.trim() || !(amount(row.produced) >= 0)) throw new Error('Informe as peças produzidas de ' + sku + '.');
          if (!row.approved.trim() || !(amount(row.approved) >= 0)) throw new Error('Informe as peças aprovadas de ' + sku + '.');
          if (amount(row.approved) > amount(row.produced)) throw new Error('As peças aprovadas de ' + sku + ' passam das produzidas.');
          const hasLoss = lostOf(item.productId) > 0;
          if (hasLoss && row.lost === 'PRODUCT' && !row.reuseProductId) throw new Error('Escolha o produto que recebe as peças reaproveitadas de ' + sku + '.');
          if (hasLoss && row.lost === 'NEW' && (!row.newSku.trim() || !row.newName.trim())) throw new Error('Informe o SKU e o nome do produto novo que recebe as peças de ' + sku + '.');
          return {
            productId: item.productId, produced: row.produced.trim().replace(',', '.'), approved: row.approved.trim().replace(',', '.'),
            ...(hasLoss ? {
              disposition: row.lost === 'DISCARD' ? 'DISCARD' : 'REUSE', reuseProductId: row.lost === 'PRODUCT' ? row.reuseProductId : null,
              ...(row.lost === 'NEW' ? { reuseProduct: { sku: row.newSku.trim(), name: row.newName.trim() } } : {}),
            } : {}),
          };
        });
        const payload = {
          finishedAt: iso(values.get('finishedAt')), absorbLoss: values.has('absorbLoss'), shipOut: values.has('shipOut'), replace,
          ...(minutes ? { printMinutes: Number(minutes) } : {}), items,
          inputs: inputs.map(input => ({ inputId: input.inputId, used: String(values.get('used' + input.inputId) || input.suggested).trim().replace(',', '.') })),
        };
        const preview = await api<Preview>(path + '/preview', payload);
        setReview({ payload, preview, absorb: payload.absorbLoss, shipOut: payload.shipOut });
      }}>
        {several && <p className="hint">{last ? 'É a última placa: se nada faltar, a ordem é concluída com a soma de todas as placas.'
          : 'As peças aprovadas desta placa entram no estoque, reservadas para a ordem, e os insumos dela saem do estoque.'}</p>}
        <div className="form-grid">
          <Field name="finishedAt" label="Término real" type="datetime-local" defaultValue={localValue()} />
          <Field name="printMinutes" label="Tempo cobrado (min)" inputMode="numeric" required={false} hint="Vazio: diferença entre início e término." />
        </div>
        <h3>Peças</h3>
        <label className="check"><input type="checkbox" checked={replace} onChange={event => setReplace(event.target.checked)} />Criar placa para as peças que faltam</label>
        <p className="hint">{replace ? 'Se saírem menos peças aprovadas do que a ordem precisa, uma nova placa pendente reimprime as que faltam, na mesma impressora.'
          : 'Sem nova placa, as peças que faltarem ficam registradas como produção complementar, e a ordem pode ser concluída sem elas.'}</p>
        {slot.items.map(item => {
          const row = pieces[item.productId];
          const line = product(item.productId);
          const lostCount = lostOf(item.productId);
          return <fieldset className="print-plate" key={item.productId}>
            <legend>{line.sku + ' · ' + line.name}</legend>
            <div className="form-grid">
              <label>{'Produzidas (' + line.symbol + ')'}<input aria-label={'Peças produzidas de ' + line.sku} inputMode="decimal" required value={row.produced}
                onChange={event => change(item.productId, { produced: event.target.value, ...(row.approved === row.produced ? { approved: event.target.value } : {}) })} />
                <span className="hint">Previstas nesta placa: {quantity(item.quantity)}</span></label>
              <label>{'Aprovadas (' + line.symbol + ')'}<input aria-label={'Peças aprovadas de ' + line.sku} inputMode="decimal" required value={row.approved}
                onChange={event => change(item.productId, { approved: event.target.value })} />
                <span className="hint">{lostCount > 0 ? 'Reprovadas: ' + quantity(exact(lostCount)) : 'Nenhuma reprovada'}</span></label>
            </div>
            {lostCount > 0 && <div className="stack" role="radiogroup" aria-label={'Destino das peças reprovadas de ' + line.sku} style={{ gap: 4 }}>
              <label className="check"><input type="radio" name={'lost' + item.productId} checked={row.lost === 'DISCARD'} onChange={() => change(item.productId, { lost: 'DISCARD' })} />
                Descartar</label>
              <label className="check"><input type="radio" name={'lost' + item.productId} checked={row.lost === 'RECORD'} onChange={() => change(item.productId, { lost: 'RECORD' })} />
                Reaproveitar, só registrar</label>
              <label className="check"><input type="radio" name={'lost' + item.productId} checked={row.lost === 'PRODUCT'} onChange={() => change(item.productId, { lost: 'PRODUCT' })} />
                Reaproveitar como outro produto</label>
              {createProducts && <label className="check"><input type="radio" name={'lost' + item.productId} checked={row.lost === 'NEW'}
                onChange={() => change(item.productId, { lost: 'NEW', newSku: row.newSku || line.sku + '-R', newName: row.newName || line.name + ' (reaproveitada)' })} />
                Reaproveitar como produto novo</label>}
              {row.lost === 'PRODUCT' && <Select key={'reuse' + item.productId + row.reuseProductId} name={'reuse' + item.productId} label="Produto que recebe as peças"
                defaultValue={row.reuseProductId || undefined} options={reuseOptions(item.productId)} onChange={reuseProductId => change(item.productId, { reuseProductId })} />}
              {row.lost === 'NEW' && <>
                <div className="form-grid">
                  <label>SKU<input aria-label={'SKU do produto novo para ' + line.sku} value={row.newSku} onChange={event => change(item.productId, { newSku: event.target.value })} /></label>
                  <label>Nome<input aria-label={'Nome do produto novo para ' + line.sku} value={row.newName} onChange={event => change(item.productId, { newName: event.target.value })} /></label>
                </div>
                <p className="hint">O produto é cadastrado junto com o término, com a mesma unidade e o mesmo tipo de {line.sku}. Complete o cadastro depois em Cadastros › Produtos.</p>
              </>}
              {(row.lost === 'PRODUCT' || row.lost === 'NEW') && <p className="hint">As peças entram no estoque desse produto pelo custo cheio delas.</p>}
            </div>}
          </fieldset>;
        })}
        <h3>Consumo real</h3>
        <div className="form-grid">{inputs.map(input => {
          const typed = typedUse[input.inputId];
          return <div className="stack" style={{ gap: 6 }} key={input.inputId}>
            <label>{input.sku} ({input.symbol})
              <input name={'used' + input.inputId} inputMode="decimal" required value={typed ?? input.suggested}
                onChange={event => setTypedUse(items => ({ ...items, [input.inputId]: event.target.value }))} /></label>
            {typed !== undefined && typed !== input.suggested
              ? <button type="button" className="btn ghost small" style={{ alignSelf: 'flex-start' }} onClick={() => setTypedUse(({ [input.inputId]: _removed, ...others }) => others)}>
                Usar sugestão: {quantity(input.suggested)} {input.symbol}</button>
              : <span className="hint">{input.suggested === input.planned ? 'Previsto' : 'Sugerido pelas peças produzidas. Previsto'}: {quantity(input.planned)} {input.symbol}</span>}
          </div>;
        })}</div>
        <label className="check"><input name="absorbLoss" type="checkbox" />Embutir a perda no custo das peças aprovadas</label>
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
      {review.preview.missing.length > 0 && (review.preview.replace
        ? <div className="info" role="status"><strong>Faltam peças.</strong> Uma nova placa pendente vai reimprimir {missingText(review.preview.missing)}, na mesma impressora. Agende-a depois na ordem.</div>
        : <div className="info" role="status"><strong>Faltam peças.</strong> {missingText(review.preview.missing)} ficam como produção complementar, sem nova placa.
          {review.preview.last ? ' A ordem é concluída com o que as placas produziram.' : ''}</div>)}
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
        await done(last ? 'Ordem concluída.' : 'Placa ' + slot.position + ' terminada. As peças aprovadas estão no estoque, reservadas para a ordem.'
          + (review.preview.missing.length && review.preview.replace ? ' Uma nova placa pendente reimprime as que faltam.' : ''));
        closePanel?.();
      }} />
    </div>}
  </>;
}

const missingText = (items: Preview['missing']) => items.map(item => quantity(item.quantity) + ' ' + item.symbol + ' de ' + item.sku).join(', ');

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

/** The strip at the top of an order: when it starts and ends, how long it takes and how many plates are done. */
function OrderSummary({ order }: { order: Order }) {
  const done = order.slots.filter(slot => slot.status === 'DONE').length;
  const progress = order.slots.length ? Math.round(done / order.slots.length * 100) : 0;
  return <div className="summary-strip">
    <div className="summary-tile"><span>Início previsto</span><strong>{order.plannedStart ? dateTime(order.plannedStart) : 'A agendar'}</strong></div>
    <div className="summary-tile"><span>Término previsto</span><strong>{order.expectedEnd ? dateTime(order.expectedEnd) : '—'}</strong></div>
    <div className="summary-tile"><span>Tempo estimado</span><strong>{duration(order.estimatedMinutes)}</strong></div>
    <div className="summary-tile"><span>Progresso</span><strong>{done} de {order.slots.length} {order.slots.length === 1 ? 'placa' : 'placas'}</strong>
      <span className="progress" role="progressbar" aria-label="Placas concluídas" aria-valuemin={0} aria-valuemax={100} aria-valuenow={progress}>
        <span style={{ width: progress + '%' }} /></span></div>
  </div>;
}

function OrderDetails({ order, seeCosts }: { order: Order; seeCosts: boolean }) {
  const finished = order.items.some(item => item.good !== null);
  const short = order.items.filter(item => Number(item.short ?? 0) > 0);
  return <div className="stack">
    {short.length > 0 && <div className="info" role="status"><strong>Produção complementar.</strong> A ordem foi concluída sem {short
      .map(item => quantity(item.short!) + ' ' + item.symbol + ' de ' + item.sku).join(', ')}. Crie outra ordem para essas peças.</div>}
    <OrderSummary order={order} />
    <dl className="dl">
      <div><dt>{order.slots.length > 1 ? 'Impressoras' : 'Impressora'}</dt><dd>{[...new Set(order.slots.map(slot => slot.printer.name))].join(', ') || order.printer.name}</dd></div>
      {order.customerName && <div><dt>Cliente</dt><dd>{order.customerName}{order.customerId ? ' (cadastrado)' : ''}{order.customerContact ? ' · ' + order.customerContact : ''}</dd></div>}
      {order.linkedSale && <div><dt>Venda</dt><dd><RecordLink kind="sale" number={order.linkedSale.number} />
        <span className="hint" style={{ display: 'block' }}>O preço e o resultado ficam na venda, com o custo desta ordem.</span></dd></div>}
      <div><dt>Criada por</dt><dd>{order.user.name}</dd></div>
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
    <Table responsive={false} columns={['Placa', 'Peças', 'Impressora', 'Início', { label: 'Tempo', end: true }, 'Situação']}
      rows={order.slots.map(slot => [
        by(slot.position, <span>{'Placa ' + slot.position}{slot.replaces && <span className="hint" style={{ display: 'block' }}>Repõe a placa {slot.replaces}</span>}</span>),
        by(platePieces(order, slot), <span>{platePieces(order, slot)}{slot.items.filter(item => item.disposition && Number(item.lost) > 0).map(item => <span key={item.productId} className="hint" style={{ display: 'block' }}>
          {quantity(item.lost!) + ' ' + (order.items.find(row => row.productId === item.productId)?.sku ?? '') + ': '
            + (item.disposition === 'DISCARD' ? 'descartadas' : item.reuseProduct ? 'reaproveitadas em ' + item.reuseProduct.sku : 'reaproveitadas')}</span>)}</span>),
        by(slot.printer.name, slot.printer.name + (Number(slot.lossPercent) > 0 ? ' · perda ' + decimal(slot.lossPercent) + '%' : '')),
        by(slot.startedAt ?? slot.plannedStart, slot.startedAt ?? slot.plannedStart ? dateTime(slot.startedAt ?? slot.plannedStart!) + (slot.startedAt ? '' : ' (agendado)') : '—'),
        by(slot.printMinutes ?? slot.minutes, duration(slot.printMinutes ?? slot.minutes)),
        by(slot.status, <Badge dot tone={plateTones[slot.status]}>{plateStatuses[slot.status]}</Badge>),
      ])} />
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
      rows={order.expenses.map(row => [row.title + (row.sku ? ' · ' + row.sku : ''),
        row.source === 'INPUT' ? (row.edited ? 'Insumo (editada)' : 'Insumo') : (row.sku ? 'Do produto' : 'Manual') + (row.charged ? ' · cobrada do cliente' : ''), by(row.value, brl(row.value))])} />}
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
      {Number(sale.charges ?? 0) > 0 && <div><dt>Cobrado à parte</dt><dd>{brl(sale.charges)}</dd></div>}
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

/**
 * Schedules a plate that has not started on a day, time and printer, or takes it back to pending. Only scheduled plates hold
 * their printer, so the calendar shows the other orders and this order's own plates.
 */
function SchedulePlate({ order, printers, close, done }: { order: Order; printers: { id: string; name: string }[]; close: () => void; done: (text: string) => Promise<void> }) {
  const waiting = waitingPlates(order);
  const [position, setPosition] = useState(waiting[0]?.position);
  const slot = waiting.find(row => row.position === position);
  const [printerId, setPrinterId] = useState(slot?.printer.id ?? '');
  const [hours, setHours] = useState(slot && slot.minutes >= 60 ? String(Math.floor(slot.minutes / 60)) : '');
  const [minutes, setMinutes] = useState(slot && slot.minutes % 60 ? String(slot.minutes % 60) : '');
  const [start, setStart] = useState(slot?.plannedStart ? localValue(new Date(slot.plannedStart)) : '');
  const [blocked, setBlocked] = useState('');
  const [removing, setRemoving] = useState(false);
  if (!slot) return <ModalForm title={'Agendar placas da ordem #' + order.number} label="Fechar" close={close} action={async () => close()}>
    <p className="muted">Todas as placas já começaram.</p></ModalForm>;
  const total = Number(hours || 0) * 60 + Number(minutes || 0);
  const choose = (next: number) => {
    const plate = waiting.find(row => row.position === next)!;
    setPosition(next);
    setPrinterId(plate.printer.id);
    setHours(plate.minutes >= 60 ? String(Math.floor(plate.minutes / 60)) : '');
    setMinutes(plate.minutes % 60 ? String(plate.minutes % 60) : '');
    setStart(plate.plannedStart ? localValue(new Date(plate.plannedStart)) : '');
    setBlocked('');
    setRemoving(false);
  };
  const remove = async () => {
    try {
      await api('production/orders/' + order.id + '/slots/' + slot.position, undefined, 'DELETE');
      const open = order.slots.some(row => row.position !== slot.position && !row.finishedAt);
      await done(open ? 'Placa ' + slot.position + ' excluída. As peças dela ficam em falta na ordem.' : 'Placa ' + slot.position + ' excluída e ordem concluída com o que as placas produziram.');
      close();
    } catch (failure) { notify(failure instanceof Error ? failure.message : String(failure)); }
  };
  // The other plates of this order that hold a printer: scheduled or printing.
  const others = order.slots.filter(row => !row.finishedAt && (row.startedAt ?? row.plannedStart)).map(row => ({
    key: row.position, printerId: row.printer.id, start: localValue(new Date((row.startedAt ?? row.plannedStart)!)), minutes: row.minutes,
  }));
  const options = printers.some(row => row.id === slot.printer.id) ? printers : [slot.printer, ...printers];
  const send = async (plannedStart: string | null) => {
    if (!(Number.isInteger(total) && total > 0)) throw new Error('Informe o tempo da placa em horas e minutos inteiros.');
    await api('production/orders/' + order.id + '/slots/' + slot.position + '/schedule', { plannedStart, printerId, minutes: total });
  };
  return <ModalForm wide title={'Agendar placa da ordem #' + order.number} subtitle="A placa agendada reserva a impressora no horário. Os insumos só são reservados quando a ordem começa."
    label="Agendar placa" close={close}
    extra={<>
      {order.status === 'PRINTING' && <button type="button" className="btn secondary" onClick={() => setRemoving(true)}>Excluir placa</button>}
      {slot.plannedStart && <button type="button" className="btn secondary" onClick={async () => {
        try {
          await send(null);
          await done('Placa ' + slot.position + ' voltou para pendente.');
          close();
        } catch (failure) { notify(failure instanceof Error ? failure.message : String(failure)); }
      }}>Voltar para pendente</button>}
    </>}
    action={async () => {
      if (!start) throw new Error('Escolha o dia e o horário de início.');
      if (blocked) throw new Error(blocked);
      await send(new Date(start).toISOString());
      await done('Placa ' + slot.position + ' agendada para ' + dateTime(new Date(start).toISOString()) + '.');
    }}>
    {waiting.length > 1 && <Select name="position" label="Placa" defaultValue={String(position)} onChange={value => choose(Number(value))}
      options={waiting.map(row => ({ id: String(row.position), name: plateName(row) + ' · ' + plateWhen(row).toLowerCase() }))} />}
    <p className="hint">{platePieces(order, slot)}{slot.replaces ? ' · repõe a placa ' + slot.replaces : ''}</p>
    {removing && <div className="alert" role="alert">
      <span>Excluir a placa {slot.position}? O consumo dela sai do plano e as peças dela ficam em falta, como produção complementar.
        {order.slots.some(row => row.position !== slot.position && !row.finishedAt) ? '' : ' Como não sobra outra placa aberta, a ordem é concluída.'}</span>
      <div className="actions">
        <button type="button" className="btn ghost small" onClick={() => setRemoving(false)}>Manter</button>
        <button type="button" className="btn small danger" onClick={remove}>Confirmar exclusão</button>
      </div>
    </div>}
    <div className="form-grid" key={slot.position}>
      <Select name="printerId" label="Impressora" options={options} defaultValue={printerId} onChange={value => { setPrinterId(value); setBlocked(''); }} />
      <label>Tempo (horas)<input inputMode="numeric" value={hours} placeholder="1" onChange={event => setHours(event.target.value)} /></label>
      <label>Minutos<input inputMode="numeric" value={minutes} placeholder="0" onChange={event => setMinutes(event.target.value)} /></label>
    </div>
    <StartPicker key={slot.position + printerId} printerId={printerId} minutes={total} value={start} onChange={setStart} ignoreOrderId={order.id}
      siblings={siblingsOf(others, slot.position, printerId)} onBlocked={setBlocked} />
  </ModalForm>;
}
