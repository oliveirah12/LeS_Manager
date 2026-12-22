import { useCallback, useEffect, useState } from 'react';
import { CheckCircle2, Eye, FileText, PackageCheck, Pencil, Plus, ReceiptText, Trash2, Undo2, UserRound } from 'lucide-react';
import { companyBrand, type Company } from './company';
import { DateRangeField, RangeButton } from './date-range';
import { CustomerChoice, CustomerPicker } from './customer-picker';
import { ProductThumb } from './product-image';
import { chargedTotalCents, formatDocument, lineTotal, percent, productsSummary, rangePresets, saleEstimate, saleSummary } from './format';
import { Installment, InstallmentPlan, InstallmentTable, PlanRow, planProblem, titlesToOpen } from './installments';
import { blankLine, LineRow, ProductLines, SaleFields } from './order-sections';
import { PdfViewer } from './pdf-viewer';
import { saleInvoice } from './sale-invoice';
import { saleReceipt } from './sale-receipt';
import { RecordLink } from './record-link';
import { pageNumber, record, sorting, text, useUrlState } from './url-state';
import {
  api, Badge, brl, dateTime, displayDate, Filters, FoldableBlock, Form, FormBlock, Loading, message, Modal, ModalForm, MultiSelect, notify, PageActions, quantity,
  InfoCard, SearchInput, sortParam, SortState, Table, Title, today, type Tone, useClosePanel, useData,
} from './ui';

type SaleStatus = 'DRAFT' | 'DONE' | 'CANCELED';
type SaleAction = 'edit' | 'conclude' | 'delete' | 'cancel' | 'deliver';
type SaleItem = { productId: string; sku: string; name: string; symbol: string; imageFileId?: string | null; quantity: string; salePrice: string; unitCost?: string;
  /** Quantity times price, exact from the API. */
  total?: string;
  /** Pieces missing in stock since the order of the sale ended or was canceled. */
  short: string;
};
type KitPart = { productId: string; sku: string; symbol: string; quantity: string };
/** `components` hold what the whole line takes from stock, frozen when the draft was saved. */
type SaleKit = { kitId: string; sku: string; name: string; quantity: string; salePrice: string; unitCost?: string; total?: string; components: KitPart[] };
/** The customer's copy kept by the sale, for the invoice. Every field but the name is optional. */
export type SaleCustomer = {
  customerId: string | null; customerName: string; customerContact: string | null; customerDocument: string | null; customerEmail: string | null;
  customerAddress: string | null; customerDistrict: string | null; customerZipCode: string | null; customerCity: string | null; customerState: string | null;
};
/** An amount charged on top of the items, such as freight. It adds to the total after the discount and never to the cost. */
export type SaleCharge = { id: string; title: string; value: string };
export type Sale = SaleCustomer & {
  id: string; number: number; status: SaleStatus; statusName: string; notes: string | null; paymentTerms: string | null;
  /** False when the registered customer was inactivated since. Null without a registered customer. */
  customerActive: boolean | null; charges: SaleCharge[]; chargesTotal: string;
  discountPercent: string; paymentMethodId: string | null; paymentName: string | null; feePercent: string; customFee: boolean;
  createdAt: string; updatedAt: string; concludedAt: string | null; userName: string;
  canceledAt: string | null; cancelReason: string | null; canceledByName: string | null; items: SaleItem[]; kits: SaleKit[];
  installments: Installment[]; received: string;
  quote: { id: string; number: number } | null; order: { id: string; number: number; status: 'PLANNED' | 'PRINTING' | 'DONE' | 'CANCELED' } | null;
  /** Concluded, and the pieces have not left stock yet. */
  waitingDelivery: boolean;
  gross: string; discount: string; total: string; fee: string; net: string;
  cost?: string; result?: { profit: string; marginPercent: string | null }; actions: SaleAction[];
};
type SaleProduct = { id: string; sku: string; name: string; symbol: string; quantity: string; free: string; salePrice: string | null; currentCost?: string | null };
/** `components` are per kit here, and `free` is how many whole kits the free balance forms. */
type KitOption = { id: string; sku: string; name: string; free: string; components: KitPart[]; currentCost?: string };
type SalesView = {
  page: number; pageSize: number; total: number; sales: Sale[]; products: SaleProduct[]; kits: KitOption[];
  paymentMethods: { id: string; name: string; feePercent: string | null }[];
};

const statuses: Record<SaleStatus, { name: string; tone?: Tone }> = {
  DRAFT: { name: 'Rascunho', tone: 'brand' }, DONE: { name: 'Concluída', tone: 'ok' }, CANCELED: { name: 'Cancelada', tone: 'warn' },
};
const statusOptions = (Object.keys(statuses) as SaleStatus[]).map(id => ({ id, name: statuses[id].name }));
const newestFirst = { key: 'number', direction: 'desc' } as const;
const filterFields = ['status', 'from', 'to'] as const;
const rangeFields = ['from', 'to'] as const;
type Range = Partial<Record<typeof rangeFields[number], string>>;
/** A draft left alone this long gets a warning, since it keeps holding its pieces. */
const staleDays = 7;
type SaleView = 'details' | 'pdf' | 'invoice' | SaleAction;
type Dialog = { kind: 'new' } | { kind: SaleView; sale: Sale };
type Totals = { count: number; total: string; net: string; average: string | null; result?: { cost: string; profit: string; marginPercent: string | null; unknown: number } };

const summary = (sale: Sale) => productsSummary([
  ...sale.items.map(item => ({ sku: item.sku, symbol: item.symbol, planned: item.quantity })),
  ...sale.kits.map(kit => ({ sku: kit.sku, symbol: 'kit', planned: kit.quantity })),
]);
const lines = (sale: Sale) => [...sale.items.map(item => quantity(item.quantity) + ' ' + item.symbol + ' ' + item.sku),
  ...sale.kits.map(kit => quantity(kit.quantity) + ' kit ' + kit.sku)].join(', ');
const number = (value: string) => Number(value.trim().replace(',', '.')) || 0;
/** The address in one line: street, district, ZIP code and city/UF. Empty when nothing was given. */
const customerPlace = (sale: SaleCustomer) => [sale.customerAddress, sale.customerDistrict, sale.customerZipCode,
  [sale.customerCity, sale.customerState].filter(Boolean).join('/')].filter(Boolean).join(' · ');
const stale = (sale: Sale) => sale.status === 'DRAFT' && !orderOpen(sale) && Date.now() - new Date(sale.updatedAt).getTime() > staleDays * 86400000;

/** While the order is open it holds the pieces, and the sale follows its products and quantities. */
const orderOpen = (sale: Sale) => sale.order?.status === 'PLANNED' || sale.order?.status === 'PRINTING';
const shortPieces = (sale: Sale) => sale.items.filter(item => Number(item.short) > 0).map(item => quantity(item.short) + ' ' + item.symbol + ' de ' + item.sku).join(', ');
/** What the sale waits for, in one short line. Null when nothing is pending. */
function pending(sale: Sale) {
  if (sale.status === 'CANCELED') return null;
  if (orderOpen(sale)) return sale.waitingDelivery ? 'Baixa quando a ordem terminar' : 'Em produção';
  const missing = shortPieces(sale);
  if (missing) return 'Em falta: ' + missing;
  return sale.waitingDelivery ? 'Aguardando a baixa' : null;
}

function SaleActions({ sale, edit, cancel, open }: { sale: Sale; edit: boolean; cancel: boolean; open: (kind: Dialog['kind'], sale: Sale) => void }) {
  const can = (action: SaleAction) => (action === 'cancel' ? cancel : edit) && sale.actions.includes(action);
  const side = (kind: SaleView, label: string, Icon: typeof Eye) => <button type="button" className={'btn ghost small order-action ' + kind} title={label}
    aria-label={label + ' venda ' + sale.number} onClick={() => open(kind, sale)}><Icon size={16} aria-hidden="true" /><span className="order-action-label">{label}</span></button>;
  return <div className="order-actions">
    {can('conclude') && <button type="button" className="btn secondary small order-action-next" aria-label={'Concluir venda ' + sale.number} onClick={() => open('conclude', sale)}>
      <CheckCircle2 size={15} aria-hidden="true" />Concluir</button>}
    {can('deliver') && <button type="button" className="btn secondary small order-action-next" aria-label={'Dar baixa da venda ' + sale.number} onClick={() => open('deliver', sale)}>
      <PackageCheck size={15} aria-hidden="true" />Dar baixa</button>}
    {side('details', 'Ver', Eye)}
    {sale.status === 'DONE' && side('pdf', 'Recibo', FileText)}
    {sale.status !== 'CANCELED' && side('invoice', 'Dados para nota', ReceiptText)}
    {can('edit') && side('edit', 'Editar', Pencil)}
    {can('delete') && side('delete', 'Excluir', Trash2)}
    {can('cancel') && side('cancel', 'Cancelar', Undo2)}
  </div>;
}

const count = (value: number, one: string, many: string) => value + ' ' + (value === 1 ? one : many);
/** What the period sold, by the day each sale was concluded. It has its own dates, apart from the filters of the list. */
function SalesSummary({ totals, range, apply }: { totals: ReturnType<typeof useData<Totals>>; range: Range; apply: (range: Range) => void }) {
  const { data, error } = totals;
  const result = data?.result;
  return <section className="stack" aria-label="Resumo do período">
    <div className="toolbar"><strong>Vendas concluídas</strong><RangeButton label="Concluídas em" range={{ from: range.from ?? '', to: range.to ?? '' }} apply={apply} /></div>
    {message(error)}
    {data && <div className="kpis">
      <div className="card kpi"><span>Vendido</span><strong>{brl(data.total)}</strong><small>{count(data.count, 'venda', 'vendas')}{data.count > 1 && ' · média de ' + brl(data.average)}</small></div>
      <div className="card kpi"><span>Líquido da taxa</span><strong>{brl(data.net)}</strong><small>Depois da forma de pagamento</small></div>
      {result && <div className="card kpi"><span>Lucro</span><strong>{result.unknown < data.count ? brl(result.profit) : '—'}</strong>
        <small>{result.marginPercent !== null && 'Margem de ' + percent(Number(result.marginPercent))}{result.unknown > 0 &&
          (result.marginPercent !== null ? ' · ' : '') + count(result.unknown, 'venda sem custo conhecido ficou', 'vendas sem custo conhecido ficaram') + ' de fora'}</small></div>}
    </div>}
  </section>;
}

export function Sales({ edit, cancel, receive, seeCosts }: { edit: boolean; cancel: boolean; receive: boolean; seeCosts: boolean }) {
  const [page, setPage] = useUrlState('pagina', pageNumber, 1);
  const [sort, setSort] = useUrlState<SortState>('ordem', sorting, newestFirst);
  const [filters, setFilters] = useUrlState('filtro', record(filterFields), {});
  const [filtersForm, setFiltersForm] = useState(0);
  const [search, setSearch] = useUrlState('busca', text(), '');
  const [typed, setTyped] = useState(search);
  useEffect(() => {
    const timer = setTimeout(() => {
      if (typed.trim() === search) return;
      setSearch(typed.trim());
      setPage(1);
    }, 300);
    return () => clearTimeout(timer);
  }, [typed, search]);
  const query = new URLSearchParams({ page: String(page), sort: sortParam(sort)!, ...filters, ...(search ? { search } : {}) });
  const { data, error, loading, reload } = useData<SalesView>('sales?' + query);
  const [range, setRange] = useUrlState<Range>('resumo', record(rangeFields), rangePresets(today())[0].range);
  const totals = useData<Totals>('sales/totals?' + new URLSearchParams(range));
  // The Home shortcut opens the new-sale form once; the address then forgets it, so a reload does not reopen it.
  const [opening, setOpening] = useUrlState('novo', text(), '');
  const [dialog, setDialog] = useState<Dialog | undefined>(() => edit && opening === '1' ? { kind: 'new' } : undefined);
  useEffect(() => { if (opening) setOpening(''); }, []);
  const applyFilters = (values: Record<string, string>) => {
    setFilters(Object.fromEntries(Object.entries(values).filter(([, value]) => value)));
    setPage(1);
  };
  async function done(message: string) {
    notify(message);
    await Promise.all([reload(), totals.reload()]);
  }
  /** Returns to the default view, where the newest sale is on the first page. */
  async function created(message: string) {
    if (page === 1 && sort?.key === newestFirst.key && sort.direction === newestFirst.direction && !Object.keys(filters).length && !typed) return done(message);
    notify(message);
    setPage(1);
    setSort(newestFirst);
    setFilters({});
    setFiltersForm(version => version + 1);
    setTyped('');
    setSearch('');
  }
  const pages = data ? Math.max(1, Math.ceil(data.total / data.pageSize)) : 1;
  const open = (kind: Dialog['kind'], sale: Sale) => setDialog(kind === 'new' ? { kind } : { kind, sale });
  const close = () => setDialog(undefined);
  return <>
    {edit && <PageActions><button type="button" className="btn" onClick={() => setDialog({ kind: 'new' })}><Plus size={16} aria-hidden="true" />Nova venda</button></PageActions>}
    <SalesSummary totals={totals} range={range} apply={setRange} />
    <div className="toolbar"><SearchInput value={typed} onChange={setTyped} label="Buscar vendas" placeholder="Buscar por cliente, produto ou nº" /></div>
    <Filters key={filtersForm} active={Object.keys(filters).length} apply={applyFilters} clear={() => applyFilters({})}>
      <MultiSelect name="status" label="Situação" placeholder="Todas" options={statusOptions} defaultValue={filters.status} />
      <DateRangeField label="Criada em" from={filters.from} to={filters.to} />
    </Filters>
    {message(error)}
    {!data ? loading && <Loading label="Carregando vendas…" /> : <Table empty={search || Object.keys(filters).length ? 'Nenhuma venda encontrada.' : 'Nenhuma venda.'}
      sort={sort} onSort={next => { setSort(next ?? (sort?.key === newestFirst.key ? { key: newestFirst.key, direction: 'asc' } : newestFirst)); setPage(1); }}
      footer={pages > 1 && <>
        <span>Página {data.page} de {pages} · {data.total} vendas</span>
        <div className="actions">
          <button type="button" className="btn secondary small" disabled={page <= 1} onClick={() => setPage(page - 1)}>Anterior</button>
          <button type="button" className="btn secondary small" disabled={page >= pages} onClick={() => setPage(page + 1)}>Próxima</button>
        </div>
      </>}
      columns={[{ label: 'Venda', sortKey: 'number' }, { label: 'Cliente', sortKey: 'customer' }, 'Produtos', { label: 'Situação', sortKey: 'status' },
        { label: 'Data', sortKey: 'createdAt' }, { label: 'Total', end: true }, ...(seeCosts ? [{ label: 'Margem', end: true }] : []), { label: 'Ações', actions: true }]}
      rows={data.sales.map(sale => [
        <span className="cell-title">#{sale.number}</span>,
        <span><strong>{sale.customerName}</strong>{sale.customerContact && <span className="hint" style={{ display: 'block' }}>{sale.customerContact}</span>}</span>,
        <span className="muted">{summary(sale)}</span>,
        <span><Badge dot tone={statuses[sale.status].tone}>{statuses[sale.status].name}</Badge>
          {sale.order && <span className="hint" style={{ display: 'block' }}><RecordLink kind="order" number={sale.order.number} />{sale.order.status === 'CANCELED' && ' cancelada'}</span>}
          {pending(sale) && <span className="hint" style={{ display: 'block' }}>{pending(sale)}</span>}
          {stale(sale) && <span className="hint" style={{ display: 'block' }} title="O rascunho continua segurando as peças no estoque.">Parado há mais de {staleDays} dias</span>}</span>,
        <span className="muted">{dateTime(sale.canceledAt ?? sale.concludedAt ?? sale.createdAt)}</span>,
        brl(sale.total),
        ...(seeCosts ? [sale.result?.marginPercent && sale.status !== 'CANCELED' ? <span title={sale.order?.status === 'DONE' ? 'Custo da ordem de produção.' : sale.status === 'DRAFT' ? 'Estimativa com o custo médio de hoje.' : 'Custo congelado na baixa.'}>
          {sale.status === 'DRAFT' && sale.order?.status !== 'DONE' && '≈ '}{sale.result.marginPercent.replace('.', ',')}%</span> : '—'] : []),
        <SaleActions sale={sale} edit={edit} cancel={cancel} open={open} />,
      ])} />}

    {data && dialog?.kind === 'new' && <Modal wide title="Nova venda" close={close}><SaleForm view={data} seeCosts={seeCosts} done={created} /></Modal>}
    {data && dialog?.kind === 'edit' && <Modal wide title={'Editar venda #' + dialog.sale.number} subtitle="Rascunho" close={close}>
      <SaleForm view={data} sale={dialog.sale} seeCosts={seeCosts} done={done} /></Modal>}
    {dialog?.kind === 'details' && <Modal wide title={'Venda #' + dialog.sale.number} status={<Badge dot tone={statuses[dialog.sale.status].tone}>{dialog.sale.statusName}</Badge>} close={close}>
      <SaleDetails sale={dialog.sale} seeCosts={seeCosts} /></Modal>}
    {dialog?.kind === 'pdf' && <ReceiptPdf sale={dialog.sale} close={close} />}
    {dialog?.kind === 'invoice' && <InvoicePdf sale={dialog.sale} close={close} />}
    {dialog?.kind === 'conclude' && <ConcludeSale sale={dialog.sale} receive={receive} close={close} done={done} />}
    {dialog?.kind === 'deliver' && <ModalForm title={'Dar baixa da venda #' + dialog.sale.number} label="Dar baixa" cancel="Voltar" close={close}
      action={async () => {
        await api('sales/' + dialog.sale.id + '/deliver', {});
        await done('Baixa feita. As peças saíram do estoque.');
      }}>
      <p className="muted">Esta venda já foi concluída, mas as peças ainda não saíram. Agora saem todas de uma vez: {lines(dialog.sale)}.</p>
      {shortPieces(dialog.sale) && <div className="info">Em falta quando a ordem terminou: {shortPieces(dialog.sale)}. A baixa só acontece se o estoque já tiver todas as peças livres.</div>}
    </ModalForm>}
    {dialog?.kind === 'cancel' && <CancelSale sale={dialog.sale} receive={receive} close={close} done={done} />}
    {dialog?.kind === 'delete' && <ModalForm title={'Excluir venda #' + dialog.sale.number} label="Excluir rascunho" cancel="Voltar" danger close={close}
      action={async () => {
        await api('sales/' + dialog.sale.id, undefined, 'DELETE');
        await done('Rascunho excluído. As peças voltaram a ficar livres.');
      }}>
      <p className="muted">O rascunho de {dialog.sale.customerName} será apagado e as peças que ele segurava ficam livres. A exclusão fica registrada na auditoria.</p>
    </ModalForm>}
  </>;
}

/** The letterhead comes through sales:view routes, so a seller never needs the registrations. */
function ReceiptPdf({ sale, close }: { sale: Sale; close: () => void }) {
  const build = useCallback(async () => {
    const company = await api<Company>('sales/letterhead');
    const brand = await companyBrand(company, company.logoFileId ? '/api/sales/letterhead/logo?v=' + company.logoFileId : null);
    return saleReceipt(sale, { brand, footer: company.footer });
  }, [sale]);
  return <PdfViewer title={'Recibo da venda #' + sale.number} subtitle={sale.customerName} fileName={'venda-' + sale.number + '.pdf'} build={build} close={close} />;
}

/** The base to issue the invoice in another system: company, customer, items, charges, discount, total and payment. */
function InvoicePdf({ sale, close }: { sale: Sale; close: () => void }) {
  const build = useCallback(async () => {
    const company = await api<Company>('sales/letterhead');
    const brand = await companyBrand(company, company.logoFileId ? '/api/sales/letterhead/logo?v=' + company.logoFileId : null);
    return saleInvoice(sale, { brand, footer: company.footer });
  }, [sale]);
  return <PdfViewer title={'Dados para nota fiscal · venda #' + sale.number} subtitle={sale.customerName} fileName={'nota-venda-' + sale.number + '.pdf'} build={build} close={close} />;
}

type SaleDialog = { sale: Sale; receive: boolean; close: () => void; done: (message: string) => Promise<void> };

/** Takes the pieces out of stock and, for who operates the finance, receives the ticked installments along the way. */
function ConcludeSale({ sale, receive, close, done }: SaleDialog) {
  const titles = titlesToOpen(sale.installments, chargedTotalCents([...sale.items, ...sale.kits], sale.discountPercent, sale.charges), today());
  const [chosen, setChosen] = useState<number[]>([]);
  const all = chosen.length === titles.length;
  const sum = titles.filter(row => chosen.includes(row.number)).reduce((value, row) => value + Number(row.amount), 0);
  const early = orderOpen(sale);
  const missing = shortPieces(sale);
  const effect = early ? 'As peças saem do estoque quando a ordem #' + sale.order!.number + ' terminar.' : 'As peças saíram do estoque.';
  const describe = (row: typeof titles[number]) => 'Parcela ' + row.number + ' · ' + displayDate(row.dueDate) + ' · ' + brl(row.amount);
  return <ModalForm title={'Concluir venda #' + sale.number} label={chosen.length ? 'Concluir e receber ' + brl(sum) : early ? 'Concluir antes da ordem' : 'Concluir e dar baixa'} cancel="Voltar" close={close}
    action={async values => {
      await api('sales/' + sale.id + '/conclude', { receive: chosen, ...(chosen.length ? { receivedAt: String(values.get('receivedAt')) } : {}) });
      await done(chosen.length ? 'Venda concluída e recebimento registrado. ' + effect : 'Venda concluída. ' + effect);
    }}>
    {early ? <div className="info" role="status"><strong>A ordem #{sale.order!.number} ainda não terminou.</strong> Concluir agora só gera as parcelas a receber. A baixa das peças acontece quando a ordem
      terminar. A venda deixa de ser editável, e a ordem só pode ser cancelada se você cancelar antes a venda.</div>
      : <p className="muted">Todas as peças saem do estoque agora, e a venda deixa de ser editável.{sale.order?.status === 'DONE' ? ' O custo é o da ordem #' + sale.order.number + '.' : ' O custo é o médio de hoje.'}</p>}
    {missing && <div className="alert" role="alert"><span>Em falta: {missing}. Só dá para concluir se o estoque já tiver todas as peças livres. Se não tiver, reponha o saldo ou edite a venda.</span></div>}
    <dl className="dl">
      <div><dt>Cliente</dt><dd>{sale.customerName}</dd></div>
      <div><dt>Produtos</dt><dd>{lines(sale)}</dd></div>
      <div><dt>Total</dt><dd>{brl(sale.total)}</dd></div>
      <div><dt>Pagamento</dt><dd>{sale.paymentName ?? 'Não informado'}</dd></div>
    </dl>
    {titles.length > 0 && <FormBlock title="Parcelas a receber" hint={receive ? 'Marque o que o cliente já pagou. O restante fica em aberto em Financeiro · A receber.'
      : 'As parcelas ficam em aberto em Financeiro · A receber.'}>
      {receive ? <>
        {titles.length > 1 && <label className="check"><input type="checkbox" checked={all}
          onChange={() => setChosen(all ? [] : titles.map(row => row.number))} /><strong>Todas</strong></label>}
        {titles.map(row => <label className="check" key={row.number}><input type="checkbox" checked={chosen.includes(row.number)}
          onChange={event => setChosen(event.target.checked ? [...chosen, row.number] : chosen.filter(item => item !== row.number))} />{describe(row)}</label>)}
        {chosen.length > 0 && <label>Recebido em<input type="date" name="receivedAt" defaultValue={today()} max={today()} required /></label>}
      </> : titles.map(row => <span key={row.number}>{describe(row)}</span>)}
    </FormBlock>}
  </ModalForm>;
}

/** A sale with receipts shows them first, and the same confirmation undoes them together with the sale. */
function CancelSale({ sale, receive, close, done }: SaleDialog) {
  const received = sale.installments.filter(row => row.receivedAt);
  const effect = sale.waitingDelivery ? 'Nenhuma peça tinha saído do estoque.' : 'As peças voltaram ao estoque.';
  return <ModalForm title={'Cancelar venda #' + sale.number} label={received.length ? 'Estornar e cancelar venda' : 'Cancelar venda'} cancel="Voltar" danger close={close}
    disabled={received.length > 0 && !receive}
    action={async values => {
      await api('sales/' + sale.id + '/cancel', { reason: String(values.get('reason') ?? ''), reverseReceipts: received.length > 0 });
      await done(received.length ? 'Venda cancelada e recebimentos estornados. ' + effect : 'Venda cancelada. ' + effect);
    }}>
    <p className="muted">{sale.waitingDelivery ? 'As peças de ' + lines(sale) + ' ainda não saíram do estoque, então nada muda no saldo.'
      : 'As peças de ' + lines(sale) + ' voltam ao estoque pelo custo em que saíram, sem mudar o custo médio.'} A venda fica no histórico como cancelada.</p>
    {orderOpen(sale) && <div className="info">A ordem #{sale.order!.number} continua. As peças dela vão ficar livres no estoque, e só saem por uma nova venda. Se não for mais produzir, cancele a ordem depois.</div>}
    {received.length > 0 && <>
      <div className="alert" role="alert"><span>Esta venda já recebeu <strong>{brl(sale.received)}</strong>: {received.map(row =>
        'parcela ' + row.label + ', ' + brl(row.receivedAmount) + ' em ' + displayDate(row.receivedAt!)).join('; ')}.
        {receive ? ' O registro é estornado junto com a venda. Devolver o dinheiro ao cliente continua por sua conta, fora do painel.'
          : ' Só quem opera o Financeiro pode estornar os recebimentos e cancelar.'}</span></div>
      {receive && <label className="check"><input type="checkbox" required />Estornar os recebimentos desta venda</label>}
    </>}
    <label>Motivo<textarea name="reason" rows={2} required minLength={3} maxLength={300} placeholder="Cliente desistiu da compra" /></label>
  </ModalForm>;
}

function SaleDetails({ sale, seeCosts: viewsCosts }: { sale: Sale; seeCosts: boolean }) {
  // The cost stays out while the order is open, since it is only known when the order ends.
  const seeCosts = viewsCosts && sale.result !== undefined;
  return <div className="stack">
    {sale.status !== 'CANCELED' && sale.order?.status === 'CANCELED' && <div className="info">A ordem #{sale.order.number} foi cancelada. A venda agora usa só as peças do estoque{shortPieces(sale) && '. Em falta: ' + shortPieces(sale)}.</div>}
    {sale.status !== 'CANCELED' && sale.order?.status !== 'CANCELED' && pending(sale) && <div className="info">{orderOpen(sale)
      ? 'A ordem #' + sale.order!.number + ' está produzindo estas peças. O custo da venda aparece quando ela terminar.' : pending(sale) + '.'}</div>}
    <div className="info-cards">
      <InfoCard icon={FileText} title="Origem"><dl className="dl">
        {sale.quote && <div><dt>Orçamento</dt><dd><RecordLink kind="quote" number={sale.quote.number} /></dd></div>}
        {sale.order && <div><dt>Produção</dt><dd><RecordLink kind="order" number={sale.order.number} /></dd></div>}
        <div><dt>Criada</dt><dd>{dateTime(sale.createdAt)} por {sale.userName}</dd></div>
        {sale.concludedAt && <div><dt>Concluída</dt><dd>{dateTime(sale.concludedAt)}</dd></div>}
        {sale.canceledAt && <div><dt>Cancelada</dt><dd>{dateTime(sale.canceledAt)}{sale.canceledByName && ' por ' + sale.canceledByName} · {sale.cancelReason}</dd></div>}
      </dl></InfoCard>
      <InfoCard icon={UserRound} title="Cliente"><dl className="dl">
        <div><dt>Nome</dt><dd>{sale.customerName}{sale.customerContact && ' · ' + sale.customerContact}
          <span className="hint" style={{ display: 'block' }}>{sale.customerId ? 'Cliente cadastrado' + (sale.customerActive === false ? ' (inativo)' : '') : 'Cliente avulso'}</span></dd></div>
        {sale.customerDocument && <div><dt>CPF/CNPJ</dt><dd>{formatDocument(sale.customerDocument)}</dd></div>}
        {sale.customerEmail && <div><dt>E-mail</dt><dd>{sale.customerEmail}</dd></div>}
        {customerPlace(sale) && <div><dt>Endereço</dt><dd>{customerPlace(sale)}</dd></div>}
      </dl></InfoCard>
    </div>
    <dl className="dl">
      <div><dt>Pagamento</dt><dd>{sale.paymentName ?? 'Não informado'} · taxa de {sale.feePercent.replace('.', ',')}%</dd></div>
      {sale.paymentTerms && <div><dt>Condições</dt><dd>{sale.paymentTerms}</dd></div>}
      {sale.notes && <div><dt>Observação</dt><dd>{sale.notes}</dd></div>}
    </dl>
    <Table responsive={false} columns={['Produto', { label: 'Quantidade', end: true }, { label: 'Preço', end: true }, { label: 'Subtotal', end: true },
      ...(seeCosts ? [{ label: sale.status === 'DRAFT' && sale.order?.status !== 'DONE' ? 'Custo hoje' : 'Custo', end: true }] : [])]}
      rows={sale.items.map(item => [
        <div className="product-cell"><ProductThumb product={{ id: item.productId, name: item.name, imageFileId: item.imageFileId }} source="sales/products" />
          <Title name={item.name} code={item.sku} /></div>,
        quantity(item.quantity) + ' ' + item.symbol, brl(item.salePrice), brl(lineTotal(item)),
        ...(seeCosts ? [brl(item.unitCost)] : []),
      ]).concat(sale.kits.map(kit => [
        <span><strong>Kit {kit.sku}</strong><span className="hint" style={{ display: 'block' }}>{kit.name} · {kit.components.map(part => quantity(part.quantity) + ' ' + part.symbol + ' ' + part.sku).join(', ')}</span></span>,
        quantity(kit.quantity) + ' kit', brl(kit.salePrice), brl(lineTotal(kit)),
        ...(seeCosts ? [brl(kit.unitCost)] : []),
      ]))} />
    {sale.charges.length > 0 && <Table responsive={false} columns={['Despesa cobrada do cliente', { label: 'Valor', end: true }]}
      rows={sale.charges.map(charge => [charge.title, brl(charge.value)])} />}
    <dl className="totals">
      <div><dt>Bruto</dt><dd>{brl(sale.gross)}</dd></div>
      <div><dt>Desconto</dt><dd>{brl(sale.discount)}</dd></div>
      {sale.charges.length > 0 && <div><dt>Despesas cobradas</dt><dd>{brl(sale.chargesTotal)}</dd></div>}
      <div className="grand"><dt>Total da venda</dt><dd>{brl(sale.total)}</dd></div>
      <div><dt>Taxa</dt><dd>{brl(sale.fee)}</dd></div>
      <div><dt>Líquido</dt><dd><strong>{brl(sale.net)}</strong></dd></div>
      {seeCosts && sale.result && sale.status !== 'CANCELED' && <>
        <div><dt>Custo</dt><dd>{brl(sale.cost)}</dd></div>
        <div><dt>Lucro</dt><dd><strong>{brl(sale.result.profit)}{sale.result.marginPercent && ' (' + sale.result.marginPercent.replace('.', ',') + '%)'}</strong></dd></div>
      </>}
    </dl>
    {sale.installments.length > 0 && <InstallmentTable rows={sale.installments} />}
  </div>;
}

/** The customer's data for the invoice, as the form types it. Blank means none. */
type InvoiceFields = Record<'customerDocument' | 'customerEmail' | 'customerAddress' | 'customerDistrict' | 'customerZipCode' | 'customerCity' | 'customerState', string>;
const invoiceFields = (from?: Partial<SaleCustomer> & { document?: string | null; email?: string | null; address?: string | null; district?: string | null;
  zipCode?: string | null; city?: string | null; state?: string | null }): InvoiceFields => ({
  customerDocument: formatDocument(from?.customerDocument ?? from?.document), customerEmail: from?.customerEmail ?? from?.email ?? '',
  customerAddress: from?.customerAddress ?? from?.address ?? '', customerDistrict: from?.customerDistrict ?? from?.district ?? '',
  customerZipCode: from?.customerZipCode ?? from?.zipCode ?? '', customerCity: from?.customerCity ?? from?.city ?? '', customerState: from?.customerState ?? from?.state ?? '',
});

function InvoiceFieldsEditor({ value, onChange }: { value: InvoiceFields; onChange: (value: InvoiceFields) => void }) {
  const input = (name: keyof InvoiceFields, label: string, props: { placeholder?: string; inputMode?: 'numeric' | 'email'; type?: string; maxLength?: number } = {}) =>
    <label>{label}<input name={name} maxLength={props.maxLength ?? 160} type={props.type} inputMode={props.inputMode} placeholder={props.placeholder}
      value={value[name]} onChange={event => onChange({ ...value, [name]: event.target.value })} /></label>;
  return <>
    <div className="form-grid">{input('customerDocument', 'CPF ou CNPJ', { maxLength: 18 })}{input('customerEmail', 'E-mail', { type: 'email', inputMode: 'email' })}</div>
    {input('customerAddress', 'Endereço', { placeholder: 'Rua, número e complemento' })}
    <div className="form-grid">{input('customerDistrict', 'Bairro')}{input('customerZipCode', 'CEP', { inputMode: 'numeric', placeholder: '00000-000', maxLength: 9 })}</div>
    <div className="form-grid">{input('customerCity', 'Cidade')}{input('customerState', 'UF', { placeholder: 'SP', maxLength: 2 })}</div>
  </>;
}

/** An amount charged to the customer on top of the items, such as freight, as the form types it. */
type ChargeRow = { key: number; title: string; value: string };
const chargeSum = (rows: { value: string }[]) => rows.reduce((sum, row) => sum + number(row.value), 0);
/** The estimate with the charges: they add after the discount, and the payment fee falls on the whole total. */
function chargedEstimate(items: ReturnType<typeof saleEstimate>, charges: ChargeRow[], feePercent: string) {
  const charged = chargeSum(charges);
  if (!items && !charged) return null;
  const base = items ?? { gross: 0, discount: 0, total: 0 };
  const total = base.total + charged;
  const fee = total * number(feePercent) / 100;
  return { gross: base.gross, discount: base.discount, total, fee, net: total - fee };
}

function ChargeLines({ rows, setRows }: { rows: ChargeRow[]; setRows: (update: (rows: ChargeRow[]) => ChargeRow[]) => void }) {
  const change = (key: number, values: Partial<ChargeRow>) => setRows(items => items.map(item => item.key === key ? { ...item, ...values } : item));
  return <>
    <p className="hint">Frete, embalagem especial ou outro valor que o cliente paga. Somam ao total depois do desconto e não entram no custo.</p>
    {rows.map((row, index) => <div className="component-row" style={{ gridTemplateColumns: 'minmax(0, 2fr) minmax(0, 1fr) auto' }} key={row.key}>
      <label>Descrição<input aria-label={'Descrição da despesa ' + (index + 1)} required maxLength={120} placeholder="Frete" value={row.title}
        onChange={event => change(row.key, { title: event.target.value })} /></label>
      <label>Valor (R$)<input aria-label={'Valor da despesa ' + (index + 1)} required inputMode="decimal" pattern="\d+([.,]\d{1,2})?" value={row.value}
        onChange={event => change(row.key, { value: event.target.value })} /></label>
      <button type="button" className="icon-button" aria-label={'Remover despesa ' + (index + 1)}
        onClick={() => setRows(items => items.filter(item => item.key !== row.key))}><Trash2 size={18} aria-hidden="true" /></button>
    </div>)}
    {rows.length < 20 && <button type="button" className="btn secondary" style={{ alignSelf: 'flex-start' }}
      onClick={() => setRows(items => [...items, { key: Math.max(-1, ...items.map(item => item.key)) + 1, title: '', value: '' }])}>
      <Plus size={16} aria-hidden="true" />Adicionar despesa</button>}
  </>;
}

/** Creates a draft or, when one is given, edits it. Each line shows how much of the product is free for this sale. */
function SaleForm({ view, sale, seeCosts, done }: { view: SalesView; sale?: Sale; seeCosts: boolean; done: (message: string) => Promise<void> }) {
  const [rows, setRows] = useState<LineRow[]>(() => sale ? sale.items.map((item, key) => ({ key, productId: item.productId, quantity: item.quantity, salePrice: item.salePrice, marginPercent: '' }))
    : view.products.length ? [blankLine(0)] : []);
  const [kitRows, setKitRows] = useState<LineRow[]>(() => (sale?.kits ?? []).map((kit, key) => ({ key, productId: kit.kitId, quantity: kit.quantity, salePrice: kit.salePrice, marginPercent: '' })));
  const [discount, setDiscount] = useState(() => sale && Number(sale.discountPercent) > 0 ? sale.discountPercent : '');
  const [paymentId, setPaymentId] = useState(sale?.paymentMethodId ?? '');
  const [fee, setFee] = useState(() => sale?.customFee ? sale.feePercent : '');
  const [notes, setNotes] = useState(sale?.notes ?? '');
  const [terms, setTerms] = useState(sale?.paymentTerms ?? '');
  const [customer, setCustomer] = useState<CustomerChoice>(() => ({ customerId: sale?.customerId ?? null, customerName: sale?.customerName ?? '', customerContact: sale?.customerContact ?? '' }));
  const [invoice, setInvoice] = useState<InvoiceFields>(() => invoiceFields(sale));
  const [charges, setCharges] = useState<ChargeRow[]>(() => (sale?.charges ?? []).map((charge, key) => ({ key, title: charge.title, value: charge.value })));
  const [plan, setPlan] = useState<PlanRow[]>(() => (sale?.installments ?? []).map((row, key) => ({ key, dueDate: row.dueDate, amount: row.amount })));
  const closePanel = useClosePanel();
  // What this draft holds counts as free for it, and a product it holds stays listed even if nothing else is left.
  const held = (productId: string) => {
    const item = sale?.items.find(row => row.productId === productId);
    return item ? number(item.quantity) - number(item.short) : 0;
  };
  // The order decides what this sale delivers, so only its prices and conditions change here.
  const following = sale && orderOpen(sale) ? sale.order! : null;
  const products = [...view.products, ...(sale?.items ?? []).filter(item => !view.products.some(row => row.id === item.productId))
    .map(item => ({ id: item.productId, sku: item.sku, name: item.name, symbol: item.symbol, quantity: '0', free: '0', salePrice: item.salePrice, currentCost: item.unitCost }))];
  const payments = sale?.paymentMethodId && !view.paymentMethods.some(row => row.id === sale.paymentMethodId)
    ? [...view.paymentMethods, { id: sale.paymentMethodId, name: sale.paymentName ?? 'Forma inativa', feePercent: sale.feePercent }] : view.paymentMethods;
  const payment = payments.find(method => method.id === paymentId);
  // A kit this draft holds stays listed with its frozen components, and its own kits count as free for it.
  const kits = [...view.kits, ...(sale?.kits ?? []).filter(kit => !view.kits.some(row => row.id === kit.kitId)).map(kit => ({
    id: kit.kitId, sku: kit.sku, name: kit.name, free: '0', currentCost: kit.unitCost,
    components: kit.components.map(part => ({ ...part, quantity: String(number(part.quantity) / number(kit.quantity)) })),
  }))];
  const kitOptions = kits.map(kit => ({ id: kit.id, sku: kit.sku, name: kit.name, symbol: 'kit', salePrice: null }));
  const estimate = chargedEstimate(saleEstimate([...rows, ...kitRows], discount, '0'), charges, fee.trim() ? fee : payment?.feePercent ?? '0');
  const total = chargedTotalCents([...rows, ...kitRows], discount, charges);
  const cost = rows.reduce((sum, row) => sum + number(row.quantity) * number(products.find(item => item.id === row.productId)?.currentCost ?? '0'), 0)
    + kitRows.reduce((sum, row) => sum + number(row.quantity) * number(kits.find(item => item.id === row.productId)?.currentCost ?? '0'), 0);
  if (!sale && !view.products.length && !view.kits.length) return <div className="info">Nenhum produto ativo tem saldo no estoque para vender.</div>;
  return <Form label={sale ? 'Salvar alterações' : 'Salvar rascunho'} cancel="Cancelar" action={async () => {
    if (!rows.length && !kitRows.length) throw new Error('Inclua ao menos um produto ou kit.');
    const problem = planProblem(plan, total);
    if (problem) throw new Error(problem);
    await api('sales' + (sale ? '/' + sale.id : ''), {
      customerId: customer.customerId, customerName: customer.customerName, customerContact: customer.customerContact, ...invoice, notes, paymentTerms: terms,
      charges: charges.map(row => ({ title: row.title.trim(), value: row.value.trim().replace(',', '.') })),
      discountPercent: discount.trim() || '0', paymentMethodId: paymentId || null, feePercent: fee.trim() || null,
      items: rows.map(row => ({ productId: row.productId, quantity: row.quantity.trim().replace(',', '.'), salePrice: row.salePrice.trim().replace(',', '.') })),
      kits: kitRows.map(row => ({ kitId: row.productId, quantity: row.quantity.trim().replace(',', '.'), salePrice: row.salePrice.trim().replace(',', '.') })),
      installments: plan.map(row => ({ dueDate: row.dueDate, amount: row.amount.trim().replace(',', '.') })),
      ...(sale ? { updatedAt: sale.updatedAt } : {}),
    }, sale ? 'PATCH' : 'POST');
    await done(sale?.order?.status === 'CANCELED' ? 'Venda atualizada. Agora ela é um rascunho comum, sem ligação com a ordem cancelada.' : sale ? 'Venda atualizada.' : 'Rascunho salvo. As peças ficam reservadas até concluir ou excluir a venda.');
    closePanel?.();
  }}>
    <FormBlock title="Cliente" hint="Escolha um cliente do cadastro ou digite um cliente avulso. Só o nome é obrigatório.">
      <CustomerPicker value={customer} onChange={(value, picked) => {
        setCustomer(value);
        // A registered customer brings its data. Clearing the choice keeps what is typed, for a walk-in customer.
        if (picked) setInvoice(invoiceFields(picked));
      }} />
      {sale?.customerId && sale.customerId === customer.customerId && sale.customerActive === false && <p className="hint">Este cliente foi inativado no cadastro, mas continua nesta venda.</p>}
    </FormBlock>
    <FoldableBlock title="Dados para nota fiscal" filled={Object.values(invoice).some(value => value.trim())}
      summary={[formatDocument(invoice.customerDocument.replace(/[^0-9A-Za-z]/g, '').toUpperCase()), invoice.customerCity].filter(Boolean).join(' · ') || 'Opcionais'}>
      <p className="hint">Copiados do cadastro do cliente, quando houver. O que mudar aqui vale só para esta venda.</p>
      <InvoiceFieldsEditor value={invoice} onChange={setInvoice} />
    </FoldableBlock>
    <FormBlock title="Produtos" hint={following ? 'Os produtos e as quantidades seguem a ordem #' + following.number + '. Para mudá-los, edite a ordem enquanto ela estiver planejada.'
      : 'Só aparecem produtos ativos com saldo. O rascunho reserva as peças, e a baixa acontece ao concluir.'}>
      <ProductLines locked={following !== null} rows={rows} setRows={setRows} products={products} seeCosts={false} scope="esta venda" priceRequired optional={kits.length > 0}
        colors={row => {
          const product = products.find(item => item.id === row.productId);
          if (!product || following) return null;
          const free = number(product.free) + held(product.id);
          const unitCost = number(product.currentCost ?? '0');
          const price = number(row.salePrice);
          return <p className="hint">
            Livre para esta venda: {quantity(String(free))} {product.symbol}
            {number(row.quantity) > free && <strong role="alert"> · passa do saldo livre</strong>}
            {seeCosts && product.currentCost && <> · custo médio {brl(unitCost)}{price > 0 && <> · margem {((price - unitCost) / price * 100).toFixed(1).replace('.', ',')}%</>}</>}
          </p>;
        }} />
    </FormBlock>
    {kits.length > 0 && !following && <FormBlock title="Kits" hint="Cada kit tira os seus componentes do estoque. O rascunho guarda o kit como está agora.">
      <ProductLines rows={kitRows} setRows={setKitRows} products={kitOptions} seeCosts={false} scope="esta venda" priceRequired noun="kit" optional
        colors={row => {
          const kit = kits.find(item => item.id === row.productId);
          if (!kit) return null;
          const free = number(kit.free) + number(sale?.kits.find(item => item.kitId === kit.id)?.quantity ?? '0');
          const unitCost = number(kit.currentCost ?? '0');
          const price = number(row.salePrice);
          return <p className="hint">
            Leva {kit.components.map(part => quantity(part.quantity) + ' ' + part.symbol + ' ' + part.sku).join(' + ')} · livre para esta venda: {quantity(String(free))} kits
            {number(row.quantity) > free && <strong role="alert"> · passa do saldo livre</strong>}
            {seeCosts && kit.currentCost && <> · custo {brl(unitCost)}{price > 0 && <> · margem {((price - unitCost) / price * 100).toFixed(1).replace('.', ',')}%</>}</>}
          </p>;
        }} />
    </FormBlock>}
    <FoldableBlock title="Despesas cobradas do cliente" filled={charges.length > 0}
      summary={charges.length ? charges.length + (charges.length === 1 ? ' despesa · ' : ' despesas · ') + brl(chargeSum(charges)) : 'Nenhuma'}>
      <ChargeLines rows={charges} setRows={setCharges} />
    </FoldableBlock>
    <FoldableBlock title="Pagamento e observação interna" filled={Boolean(paymentId || discount.trim() || fee.trim() || notes.trim() || terms.trim())}
      summary={saleSummary({ total: estimate?.total, payment: payment?.name, discount, notes })}>
      <SaleFields discount={discount} setDiscount={setDiscount} payments={payments} paymentId={paymentId} setPaymentId={setPaymentId} fee={fee} setFee={setFee} sale={estimate} />
      {seeCosts && !following && estimate && cost > 0 && <p className="hint">Custo de hoje {brl(cost)} · lucro estimado {brl(Number(estimate.net) - cost)}</p>}
      <label>Condições de pagamento<input name="paymentTerms" maxLength={500} value={terms} placeholder="Ex.: 50% no pedido e 50% na entrega" onChange={event => setTerms(event.target.value)} />
        <span className="hint">Saem nos dados para nota fiscal.</span></label>
      <label>Observação interna<input name="notes" maxLength={500} value={notes} onChange={event => setNotes(event.target.value)} /></label>
    </FoldableBlock>
    <InstallmentPlan rows={plan} setRows={setPlan} total={total} />
  </Form>;
}
