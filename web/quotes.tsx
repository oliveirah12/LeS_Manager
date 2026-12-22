import { useCallback, useEffect, useState } from 'react';
import { Ban, CheckCircle2, ClipboardList, Eye, FileText, Pencil, Plus, Send, Trash2, UserRound, X } from 'lucide-react';
import { brandName, missingBalance } from './color-choice';
import { companyBrand, type Company } from './company';
import { DateRangeField } from './date-range';
import { decimal, duration, productsSummary } from './format';
import { loadReportImage } from './pdf';
import { PdfViewer } from './pdf-viewer';
import { OrderForm } from './order-form';
import type { OrdersView } from './orders';
import { ProductThumb } from './product-image';
import { QuoteForm } from './quote-form';
import { quoteReport } from './quote-report';
import type { Quote, QuoteAction, QuoteStatus, QuotesView } from './quote-types';
import { MixedCostHelp } from './margin-help';
import { RecordLink } from './record-link';
import { pageNumber, record, sorting, text, useUrlState } from './url-state';
import {
  api, Badge, brl, by, dateTime, displayDate, Filters, Loading, message, Modal, ModalForm, notify, PageActions, quantity, SearchInput, MultiSelect, sortParam, SortState, Table, Title, type Tone, useData, InfoCard,
} from './ui';

const statuses: Record<QuoteStatus, { name: string; tone?: Tone }> = {
  DRAFT: { name: 'Rascunho' }, SENT: { name: 'Enviado', tone: 'info' }, APPROVED: { name: 'Aprovado', tone: 'ok' }, REJECTED: { name: 'Recusado', tone: 'warn' },
  CANCELED: { name: 'Cancelado', tone: 'danger' },
};
const statusOptions = (Object.keys(statuses) as QuoteStatus[]).map(id => ({ id, name: statuses[id].name }));
const newestFirst = { key: 'number', direction: 'desc' } as const;
const filterFields = ['status', 'from', 'to'] as const;
type QuoteDialog = Exclude<QuoteAction, 'edit'> | 'edit' | 'details' | 'pdf';
type Dialog = { kind: 'new' } | { kind: 'order'; quotes: Marked[] } | { kind: QuoteDialog; quote: Quote };
/** A quote marked to go into a new order: the number and customer, so the choice survives a change of page. */
type Marked = { id: string; number: number; customerName: string };
const summary = (quote: Quote) => productsSummary(quote.items.map(item => ({ sku: item.sku, symbol: item.symbol, planned: item.quantity })));

/** What this profile may create when it approves a quote. */
type Creates = { order: boolean; sale: boolean };
type ApprovalMode = 'ORDER_SALE' | 'SALE' | 'ORDER';
const approvalModes: { id: ApprovalMode; name: string; hint: string; label: string; needs: (create: Creates) => boolean }[] = [
  { id: 'ORDER_SALE', name: 'Produzir e vender', hint: 'Cria a ordem e a venda ligadas. A venda acompanha a ordem e usa o custo dela.', label: 'Aprovar e criar ordem e venda', needs: create => create.order && create.sale },
  { id: 'SALE', name: 'Vender do estoque', hint: 'Cria só a venda, com as peças que já estão prontas. Nada é produzido.', label: 'Aprovar e criar venda', needs: create => create.sale },
  { id: 'ORDER', name: 'Só produzir', hint: 'Cria só a ordem de produção, sem registrar a venda.', label: 'Aprovar e criar ordem', needs: create => create.order },
];

/** The next step keeps its name, and the rest are icons in fixed places so the rows line up. */
function QuoteActions({ quote, edit, approve, open }: { quote: Quote; edit: boolean; approve: boolean; open: (kind: QuoteDialog, quote: Quote) => void }) {
  const can = (action: QuoteAction) => edit && quote.actions.includes(action) && (action !== 'approve' || approve);
  const next = quote.status === 'DRAFT' && can('send') ? { kind: 'send', label: 'Enviar', Icon: Send } as const
    : can('approve') ? { kind: 'approve', label: 'Aprovar', Icon: CheckCircle2 } as const : null;
  const side = (kind: QuoteDialog, label: string, Icon: typeof Eye) => <button type="button" className={'btn ghost small order-action ' + kind} title={label}
    aria-label={label + ' orçamento ' + quote.number} onClick={() => open(kind, quote)}><Icon size={16} aria-hidden="true" /><span className="order-action-label">{label}</span></button>;
  return <div className="order-actions">
    {next && <button type="button" className="btn secondary small order-action-next" aria-label={next.label + ' orçamento ' + quote.number} onClick={() => open(next.kind, quote)}>
      <next.Icon size={15} aria-hidden="true" />{next.label}</button>}
    {side('details', 'Ver', Eye)}
    {side('pdf', 'PDF', FileText)}
    {can('edit') && side('edit', 'Editar', Pencil)}
    {can('reject') && side('reject', 'Recusar', X)}
    {can('cancel') && side('cancel', 'Cancelar', Ban)}
    {can('delete') && side('delete', 'Excluir', Trash2)}
  </div>;
}

export function Quotes({ edit, create, seeCosts }: { edit: boolean; create: Creates; seeCosts: boolean }) {
  const approve = create.order || create.sale;
  const [page, setPage] = useUrlState('pagina', pageNumber, 1);
  const [sort, setSort] = useUrlState<SortState>('ordem', sorting, newestFirst);
  const [filters, setFilters] = useUrlState('filtro', record(filterFields), {});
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
  const { data, error, loading, reload } = useData<QuotesView>('quotes?' + query);
  // The Home shortcut opens the new-quote form once; the address then forgets it, so a reload does not reopen it.
  const [opening, setOpening] = useUrlState('novo', text(), '');
  const [dialog, setDialog] = useState<Dialog | undefined>(() => edit && opening === '1' ? { kind: 'new' } : undefined);
  useEffect(() => { if (opening) setOpening(''); }, []);
  const [marked, setMarked] = useState<Marked[]>([]);
  // Only a quote that could be approved goes into an order, and creating the order approves it.
  const markable = (quote: Quote) => edit && create.order && quote.actions.includes('approve');
  const mark = (quote: Quote) => setMarked(items => items.some(item => item.id === quote.id) ? items.filter(item => item.id !== quote.id)
    : [...items, { id: quote.id, number: quote.number, customerName: quote.customerName }]);
  // A quote approved, rejected or edited away since it was marked leaves the choice when the list shows it again.
  useEffect(() => {
    if (data) setMarked(items => items.filter(item => !data.quotes.some(quote => quote.id === item.id && !markable(quote))));
  }, [data]);
  const applyFilters = (values: Record<string, string>) => {
    setFilters(Object.fromEntries(Object.entries(values).filter(([, value]) => value)));
    setPage(1);
  };
  async function done(text: string) {
    notify(text);
    await reload();
  }
  /** Returns to the default view, where the newest quote is on the first page. */
  async function created(text: string) {
    if (page === 1 && sort?.key === newestFirst.key && sort.direction === newestFirst.direction && !Object.keys(filters).length && !typed) return done(text);
    notify(text);
    setDialog(undefined);
    setPage(1);
    setSort(newestFirst);
    setFilters({});
    setFiltersForm(version => version + 1);
    setTyped('');
    setSearch('');
  }
  const pages = data ? Math.max(1, Math.ceil(data.total / data.pageSize)) : 1;
  const open = (kind: QuoteDialog, quote: Quote) => setDialog({ kind, quote });
  const close = () => setDialog(undefined);
  const decide = (quote: Quote, action: 'send' | 'reject', text: string) => async () => {
    await api('quotes/' + quote.id + '/' + action, {});
    await done(text);
  };
  return <>
    {edit && <PageActions><button type="button" className="btn" onClick={() => setDialog({ kind: 'new' })}><Plus size={16} aria-hidden="true" />Novo orçamento</button></PageActions>}
    {marked.length > 0 && <div className="selection-bar" role="status">
      <span><strong>{marked.length === 1 ? '1 orçamento marcado' : marked.length + ' orçamentos marcados'}</strong>
        <span className="hint">{marked.map(item => '#' + item.number).join(', ')}</span></span>
      <div className="actions">
        <button type="button" className="btn" onClick={() => setDialog({ kind: 'order', quotes: marked })}><ClipboardList size={16} aria-hidden="true" />Criar ordem</button>
        <button type="button" className="btn ghost" onClick={() => setMarked([])}>Desmarcar</button>
      </div>
    </div>}
    <div className="toolbar"><SearchInput value={typed} onChange={setTyped} label="Buscar orçamentos" placeholder="Buscar por cliente, título, produto ou nº" /></div>
    <Filters key={filtersForm} active={Object.keys(filters).length} apply={applyFilters} clear={() => applyFilters({})}>
      <MultiSelect name="status" label="Situação" placeholder="Todas" options={statusOptions} defaultValue={filters.status} />
      <DateRangeField label="Criado em" from={filters.from} to={filters.to} />
    </Filters>
    {message(error)}
    {!data ? loading && <Loading label="Carregando orçamentos…" /> : <Table empty={search || Object.keys(filters).length ? 'Nenhum orçamento encontrado.' : 'Nenhum orçamento.'}
      sort={sort} onSort={next => { setSort(next ?? (sort?.key === newestFirst.key ? { key: newestFirst.key, direction: 'asc' } : newestFirst)); setPage(1); }}
      footer={pages > 1 && <>
        <span>Página {data.page} de {pages} · {data.total} orçamentos</span>
        <div className="actions">
          <button type="button" className="btn secondary small" disabled={page <= 1} onClick={() => setPage(page - 1)}>Anterior</button>
          <button type="button" className="btn secondary small" disabled={page >= pages} onClick={() => setPage(page + 1)}>Próxima</button>
        </div>
      </>}
      columns={[{ label: 'Orçamento', sortKey: 'number' }, { label: 'Cliente', sortKey: 'customer' }, 'Produtos', { label: 'Situação', sortKey: 'status' },
        { label: 'Validade', sortKey: 'validUntil' }, { label: 'Total', end: true }, ...(seeCosts ? [{ label: 'Custo', end: true }] : []), { label: 'Ações', actions: true }]}
      rows={data.quotes.map(quote => [
        markable(quote) ? <label className="row-check cell-title"><input type="checkbox" className="check" checked={marked.some(item => item.id === quote.id)} onChange={() => mark(quote)}
          aria-label={'Marcar orçamento ' + quote.number + ' para uma ordem'} />#{quote.number}</label> : <span className="cell-title">#{quote.number}</span>,
        <span><strong>{quote.customerName}</strong><span className="hint" style={{ display: 'block' }}>{quote.title}</span></span>,
        <span className="muted">{summary(quote)}</span>,
        <span><Badge dot tone={statuses[quote.status].tone}>{statuses[quote.status].name}</Badge>
          {quote.saleLink && <span className="hint" style={{ display: 'block' }}><RecordLink kind="sale" number={quote.saleLink.number} /></span>}
          {quote.productionOrder && <span className="hint" style={{ display: 'block' }}><RecordLink kind="order" number={quote.productionOrder.number} /></span>}</span>,
        <span className="muted">{displayDate(quote.validUntil)}{quote.expired && quote.actions.includes('approve') &&
          <span className="hint" style={{ display: 'block' }}>Vencido</span>}</span>,
        brl(quote.sale?.total),
        ...(seeCosts ? [quote.budget ? <span title="Estimativa com os custos atuais.">≈ {brl(quote.budget.totalCost)}</span> : '—'] : []),
        <QuoteActions quote={quote} edit={edit} approve={approve} open={open} />,
      ])} />}

    {dialog?.kind === 'order' && <Modal wide title="Nova ordem de produção" subtitle={'Com ' + dialog.quotes.map(item => '#' + item.number).join(', ')} close={close}>
      <OrderFromQuotes ids={dialog.quotes.map(item => item.id)} seeCosts={seeCosts} done={async text => { setMarked([]); await done(text); }} /></Modal>}
    {data && dialog?.kind === 'new' && <Modal wide title="Novo orçamento" close={close}><QuoteForm view={data} seeCosts={seeCosts} done={created} /></Modal>}
    {data && dialog?.kind === 'edit' && <Modal wide title={'Editar orçamento #' + dialog.quote.number} status={<Badge dot tone={statuses[dialog.quote.status].tone}>{statuses[dialog.quote.status].name}</Badge>} close={close}>
      <QuoteForm view={data} quote={dialog.quote} seeCosts={seeCosts} done={done} /></Modal>}
    {dialog?.kind === 'details' && <Modal wide title={'Orçamento #' + dialog.quote.number} status={<Badge dot tone={statuses[dialog.quote.status].tone}>{statuses[dialog.quote.status].name}</Badge>} close={close}>
      <QuoteDetails quote={dialog.quote} seeCosts={seeCosts} /></Modal>}
    {dialog?.kind === 'pdf' && <QuotePdf quote={dialog.quote} close={close} />}
    {dialog?.kind === 'send' && <ModalForm title={'Enviar orçamento #' + dialog.quote.number} label="Marcar como enviado" close={close}
      action={decide(dialog.quote, 'send', 'Orçamento marcado como enviado.')}>
      <p className="muted">Gere o PDF e envie ao cliente pelo canal de sempre. Aqui o orçamento passa a constar como enviado e continua editável.</p>
    </ModalForm>}
    {dialog?.kind === 'reject' && <ModalForm title={'Recusar orçamento #' + dialog.quote.number} label="Recusar orçamento" cancel="Voltar" danger close={close}
      action={decide(dialog.quote, 'reject', 'Orçamento recusado.')}>
      <p className="muted">O cliente recusou: o orçamento deixa de ser editável e depois pode ser excluído.</p>
    </ModalForm>}
    {dialog?.kind === 'cancel' && <ModalForm title={'Cancelar orçamento #' + dialog.quote.number} label="Cancelar orçamento" cancel="Voltar" danger close={close}
      action={async values => {
        await api('quotes/' + dialog.quote.id + '/cancel', { reason: String(values.get('reason') ?? '').trim() });
        await done('Orçamento cancelado.');
      }}>
      <p className="muted">Use quando o orçamento não vai mais seguir, por um motivo seu ou do cliente. Ele deixa de ser editável e depois pode ser excluído.</p>
      <label>Motivo<textarea name="reason" rows={3} required minLength={3} maxLength={500} placeholder="Cliente desistiu do pedido" /></label>
    </ModalForm>}
    {dialog?.kind === 'delete' && <ModalForm title={'Excluir orçamento #' + dialog.quote.number} label="Excluir orçamento" cancel="Voltar" danger close={close}
      action={async () => {
        await api('quotes/' + dialog.quote.id, undefined, 'DELETE');
        await done('Orçamento excluído.');
      }}>
      <p className="muted">O orçamento {dialog.quote.status === 'CANCELED' ? 'cancelado' : 'recusado'} de {dialog.quote.customerName} será apagado. A exclusão fica registrada na auditoria.</p>
    </ModalForm>}
    {data && dialog?.kind === 'approve' && <ApproveQuote quote={dialog.quote} create={create} products={data.products} close={close} done={done} />}
  </>;
}

/** The order form of Produção, opened here with the marked quotes already brought in. */
function OrderFromQuotes({ ids, seeCosts, done }: { ids: string[]; seeCosts: boolean; done: (text: string) => Promise<void> }) {
  const { data, error } = useData<OrdersView>('production/orders?' + new URLSearchParams({ page: '1', status: 'PLANNED' }));
  if (!data) return <>{message(error)}{!error && <Loading label="Carregando a produção…" />}</>;
  return <OrderForm view={data} seeCosts={seeCosts} importQuotes quoteIds={ids} done={done} />;
}

/** What may stop the print later does not stop the approval. A brand that can no longer fill its color does. */
function ColorWarnings({ quote }: { quote: Quote }) {
  return <>{quote.colors.map(({ id, label, brand }) => {
    if (!brand) return null;
    if (brand.block) return <p className="alert" role="alert" key={id}>{brand.block} Edite o orçamento antes de aprovar.</p>;
    const missing = brand.needed && brand.free ? missingBalance(Number(brand.needed), Number(brand.free)) : null;
    return missing !== null && <div className="info" role="status" key={id}>
      <strong>Saldo insuficiente de {brandName(brand)} ({label}):</strong> faltam {quantity(String(missing))} {brand.symbol}.
      Você pode aprovar, mas a impressão só começa com saldo.</div>;
  })}</>;
}

/**
 * Approving opens a sale, an order or both. The order's plates come pending: each one is scheduled later in Produção, on
 * its printer's calendar. A sale from stock only needs the pieces ready.
 */
function ApproveQuote({ quote, create, products, close, done }: {
  quote: Quote; create: Creates; products: QuotesView['products']; close: () => void; done: (text: string) => Promise<void>;
}) {
  const modes = approvalModes.filter(option => option.needs(create));
  const [mode, setMode] = useState<ApprovalMode>(modes[0].id);
  const chosen = modes.find(option => option.id === mode)!;
  const produces = mode !== 'SALE';
  // The balance only comes with stock:view. Without it, the API still refuses a sale with missing pieces.
  const missingPieces = quote.items.flatMap(item => {
    const free = products.find(product => product.id === item.productId)?.free;
    const missing = free === undefined ? null : missingBalance(Number(item.quantity), Number(free));
    return missing === null ? [] : [quantity(String(missing)) + ' ' + item.symbol + ' de ' + item.sku];
  });
  const several = quote.slots.length > 1;
  return <ModalForm wide title={'Aprovar orçamento #' + quote.number} subtitle="Escolha o que a aprovação cria com os itens, preços e condições do orçamento." label={chosen.label}
    disabled={mode === 'SALE' && missingPieces.length > 0} close={close} action={async () => {
      const approved = await api<Quote>('quotes/' + quote.id + '/approve', { mode });
      await done(mode === 'SALE' ? 'Orçamento aprovado. Venda #' + approved.saleLink?.number + ' criada como rascunho em Vendas.'
        : 'Orçamento aprovado. Ordem #' + approved.productionOrder?.number + (approved.saleLink ? ' e venda #' + approved.saleLink.number + ' criadas.' : ' criada em Produção › Ordens.')
          + ' Agende as placas na ordem.');
    }}>
    <fieldset className="approval-modes">
      <legend>O que criar</legend>
      {modes.map(option => <label key={option.id}><input type="radio" name="mode" value={option.id} checked={mode === option.id} onChange={() => setMode(option.id)} />
        <span><strong>{option.name}</strong><span className="hint">{option.hint}</span></span></label>)}
    </fieldset>
    <dl className="dl">
      <div><dt>Cliente</dt><dd>{quote.customerName}{quote.customerId ? ' (cadastrado)' : ''}</dd></div>
      {produces && <div><dt>{several ? 'Placas' : 'Impressora'}</dt><dd>{quote.slots.map(slot => (several ? 'Placa ' + slot.position + ': ' : '') + slot.printer.name
        + ' · ' + duration(slot.minutes)).join('; ')}</dd></div>}
      <div><dt>Produtos</dt><dd>{summary(quote)}</dd></div>
      <div><dt>Total</dt><dd>{brl(quote.sale?.total)}</dd></div>
      {quote.paymentTerms && <div><dt>Condições de pagamento</dt><dd>{quote.paymentTerms}</dd></div>}
    </dl>
    {quote.customerActive === false && <div className="info">O cliente cadastrado está inativo. A aprovação mantém o cliente deste orçamento.</div>}
    {quote.expired && <div className="info">A validade deste orçamento terminou em {displayDate(quote.validUntil)}. Confira os preços antes de aprovar.</div>}
    {mode === 'SALE' && (missingPieces.length > 0
      ? <div className="alert" role="alert"><span>O saldo livre não cobre o orçamento. Em falta: {missingPieces.join(', ')}. Para fazer as peças, escolha uma opção que cria a ordem.</span></div>
      : <p className="hint">A venda nasce como rascunho e reserva as peças. Elas saem do estoque quando você concluir a venda.</p>)}
    {mode === 'ORDER_SALE' && <p className="hint">A ordem reserva e produz as peças. Você conclui a venda depois, e pode fazer isso antes de a ordem terminar.</p>}
    {produces && <p className="hint">As placas entram pendentes na ordem. Agende cada uma no calendário da impressora quando for imprimir.</p>}
    {mode !== 'ORDER' && quote.expenses.some(row => row.charged) && <p className="hint">As despesas cobradas do cliente ({quote.expenses.filter(row => row.charged)
      .map(row => row.title).join(', ')}) entram na venda como cobranças à parte.</p>}
    {produces && <ColorWarnings quote={quote} />}
  </ModalForm>;
}

/** The customer's PDF reads the letterhead and the product image through quotes:view routes, so a seller never needs the registrations. */
function QuotePdf({ quote, close }: { quote: Quote; close: () => void }) {
  const build = useCallback(async () => {
    const company = await api<Company>('quotes/letterhead');
    const logo = company.logoFileId ? '/api/quotes/letterhead/logo?v=' + company.logoFileId : null;
    const pictured = quote.items.find(item => item.imageFileId);
    const [brand, image] = await Promise.all([
      companyBrand(company, logo),
      pictured ? loadReportImage('/api/quotes/products/' + pictured.productId + '/image?v=' + pictured.imageFileId) : null,
    ]);
    return quoteReport(quote, { brand, notes: company.notes, footer: company.footer }, image);
  }, [quote]);
  return <PdfViewer title={'PDF do orçamento #' + quote.number} subtitle={quote.customerName} fileName={'orcamento-' + quote.number + '.pdf'} build={build} close={close} />;
}

function QuoteDetails({ quote, seeCosts }: { quote: Quote; seeCosts: boolean }) {
  const budget = seeCosts ? quote.budget : null;
  return <div className="stack">
    <div className="info-cards">
      <InfoCard icon={UserRound} title="Cliente"><dl className="dl">
        <div><dt>Nome</dt><dd>{quote.customerName}<span className="hint" style={{ display: 'block' }}>{quote.customerId ? 'Cliente cadastrado' + (quote.customerActive === false ? ' (inativo)' : '') : 'Cliente avulso'}</span></dd></div>
        {quote.customerContact && <div><dt>Contato</dt><dd>{quote.customerContact}</dd></div>}
      </dl></InfoCard>
      <InfoCard icon={ClipboardList} title="Pedido"><dl className="dl">
        <div><dt>Título</dt><dd>{quote.title}</dd></div>
        {quote.description && <div><dt>Descrição</dt><dd>{quote.description}</dd></div>}
        {quote.details.map((row, index) => <div key={index}><dt>{row.label}</dt><dd>{row.value}</dd></div>)}
        {quote.deliveryDays && <div><dt>Prazo de entrega</dt><dd>{quote.deliveryDays} {quote.deliveryDays === 1 ? 'dia' : 'dias'}</dd></div>}
        {quote.paymentTerms && <div><dt>Condições de pagamento</dt><dd>{quote.paymentTerms}</dd></div>}
        <div><dt>Válido até</dt><dd>{displayDate(quote.validUntil)}{quote.expired && quote.actions.includes('approve') ? ' (vencido)' : ''}</dd></div>
      </dl></InfoCard>
    </div>
    <dl className="dl">
      <div><dt>{quote.slots.length > 1 ? 'Impressoras' : 'Impressora'}</dt><dd>{[...new Set(quote.slots.map(slot => slot.printer.name))].join(', ') || quote.printer.name}</dd></div>
      {quote.slots.length > 1 && <div><dt>Placas</dt><dd>{quote.slots.map(slot => 'Placa ' + slot.position + ': '
        + slot.items.map(item => quantity(item.quantity) + ' × ' + (quote.items.find(row => row.productId === item.productId)?.name ?? item.productId)).join(', ')
        + ' · ' + slot.printer.name + ' · ' + duration(slot.minutes) + (Number(slot.lossPercent) > 0 ? ' · perda ' + decimal(slot.lossPercent) + '%' : '')).join('; ')}</dd></div>}
      <div><dt>Tempo estimado</dt><dd>{quote.printPlates + (quote.printPlates === 1 ? ' placa · ' : ' placas · ')}{duration(quote.estimatedMinutes)}</dd></div>
      <div><dt>Criado por</dt><dd>{quote.user.name} · {dateTime(quote.createdAt)}</dd></div>
      {quote.sentAt && <div><dt>Enviado em</dt><dd>{dateTime(quote.sentAt)}</dd></div>}
      {quote.decidedAt && <div><dt>{quote.status === 'APPROVED' ? 'Aprovado em' : quote.status === 'CANCELED' ? 'Cancelado em' : 'Recusado em'}</dt><dd>{dateTime(quote.decidedAt)}</dd></div>}
      {quote.cancelReason && <div><dt>Motivo do cancelamento</dt><dd>{quote.cancelReason}</dd></div>}
      {quote.saleLink && <div><dt>Venda</dt><dd><RecordLink kind="sale" number={quote.saleLink.number} /></dd></div>}
      {quote.productionOrder && <div><dt>Ordem de produção</dt><dd><RecordLink kind="order" number={quote.productionOrder.number} /></dd></div>}
      {quote.notes && <div><dt>Observação interna</dt><dd>{quote.notes}</dd></div>}
    </dl>
    {budget && <>
      <div className="info"><strong>Custo estimado.</strong> Usa o custo médio dos insumos e das marcas escolhidas, a impressora e a tarifa de agora, como o orçamento da ordem planejada.</div>
      {budget.partialCost && <div className="info" role="alert"><strong>Custo parcial.</strong> Sem custo registrado: {budget.missingCost.join(', ')}.</div>}
      <dl className="dl">
        <div><dt>Insumos</dt><dd>≈ {brl(budget.materialCost)}</dd></div>
        <div><dt>Máquina e energia</dt><dd>≈ {brl(budget.machineCost)}</dd></div>
        <div><dt>Despesas</dt><dd>≈ {brl(budget.expenseCost)}</dd></div>
        {Number(budget.stockCost) > 0 && <div><dt>Peças do estoque</dt><dd>≈ {brl(budget.stockCost)}</dd></div>}
        <div><dt>{Number(budget.stockCost) > 0 ? 'Custo total' : 'Custo de produção'}</dt><dd><strong>≈ {brl(budget.totalCost)}</strong></dd></div>
      </dl>
    </>}
    <Table responsive={false} columns={['Produto', { label: 'Quantidade', end: true }, { label: 'Preço', end: true }, { label: 'Total', end: true },
      ...(budget ? [{ label: 'Custo por peça', end: true }, { label: 'Preço sugerido', end: true }, { label: 'Margem real', end: true }] : [])]}
      rows={quote.items.map(item => {
        const estimate = budget?.items.find(row => row.productId === item.productId);
        return [
          by(item.name, <div className="product-cell"><ProductThumb product={{ id: item.productId, name: item.name, imageFileId: item.imageFileId }} source="quotes/products" /><span><Title name={item.name} code={item.sku} />{item.recipe && <span className="hint" style={{ display: 'block' }}>Ficha personalizada: {[
            ...item.recipe.inputs.map(row => row.sku + (row.quantity ? ' ' + quantity(row.quantity) + ' ' + row.symbol : '')), ...item.recipe.colors.map(row => row.label + (row.quantity ? ' ' + quantity(row.quantity) : '')),
          ].join(' · ')} por peça</span>}
          {(item.extras.length > 0 || item.expenses.length > 0) && <span className="hint" style={{ display: 'block' }}>{[
            ...item.extras.map(row => row.sku + ' ' + quantity(row.quantity) + ' ' + row.symbol), ...item.expenses.map(row => row.title + ' ' + brl(row.value)),
          ].join(' · ')}</span>}</span></div>),
          by(item.quantity, <span>{quantity(item.quantity) + ' ' + item.symbol}{Number(item.fromStock) > 0 && <span className="hint" style={{ display: 'block' }}>{quantity(item.fromStock)} do estoque</span>}</span>),
          by(item.price, <span>{brl(item.price)}{Number(item.fromStock) > 0 && <span className="hint" style={{ display: 'block' }}>Produzidas {brl(item.salePrice)}{item.stockPrice ? ' · estoque ' + brl(item.stockPrice) : ''}</span>}</span>),
          by(item.total, brl(item.total)),
          ...(budget ? [
            by(estimate?.pricedCost, '≈ ' + brl(estimate?.pricedCost)),
            by(estimate?.suggestedPrice, <span className="with-help">{estimate?.suggestedPrice ? brl(estimate.suggestedPrice) : '—'}
              {estimate && Number(estimate.fromStock) > 0 && <MixedCostHelp cost={estimate} symbol={item.symbol} />}</span>),
            by(estimate?.realMargin, <span title={estimate?.belowTargetMargin ? 'O preço está abaixo da margem desejada.' : undefined}>
              {estimate?.realMargin == null ? '—' : decimal(estimate.realMargin) + '%'}{estimate?.belowTargetMargin ? ' ⚠' : ''}</span>),
          ] : []),
        ];
      })} />
    {quote.colors.length > 0 && <Table responsive={false} columns={['Cor', 'Marca']}
      rows={quote.colors.map(({ label, brand }) => [label, by(brand?.sku, brand ? brandName(brand) : 'Média das marcas; escolhida ao aprovar')])} />}
    {quote.slots.some(slot => slot.inputs?.length) && <Table responsive={false} columns={['Produto', 'Placa', 'Consumo', { label: 'Quantidade', end: true }]}
      rows={quote.items.flatMap(item => quote.slots.flatMap(slot => (slot.inputs ?? []).filter(row => row.productId === item.productId).map(row => [
        by(item.sku, item.sku), by(slot.position, 'Placa ' + slot.position + (slot.items.length > 1 ? ' · mista' : '')), by(row.label, row.label),
        by(row.quantity, quantity(row.quantity) + (row.symbol ? ' ' + row.symbol : '') + (Number(slot.lossPercent) > 0 ? ' + ' + decimal(slot.lossPercent) + '%' : '')),
      ])))} />}
    {quote.expenses.length > 0 && <Table responsive={false} columns={['Despesa', 'Cobrança', { label: 'Valor', end: true }]}
      rows={quote.expenses.map(row => [row.title, row.charged ? 'Cobrada do cliente' : 'Custo interno', by(row.value, brl(row.value))])} />}
    {quote.sale && <>
      <h3>Venda</h3>
      <dl className="dl">
        <div><dt>Bruto</dt><dd>{brl(quote.sale.gross)}</dd></div>
        <div><dt>Desconto ({decimal(quote.discountPercent)}%)</dt><dd>{brl(quote.sale.discount)}</dd></div>
        {Number(quote.sale.charges) > 0 && <div><dt>Cobrado à parte</dt><dd>{brl(quote.sale.charges)}</dd></div>}
        <div><dt>Total ao cliente</dt><dd><strong>{brl(quote.sale.total)}</strong></dd></div>
        <div><dt>Pagamento</dt><dd>{quote.paymentName ?? '—'}</dd></div>
        <div><dt>Taxa ({decimal(quote.feePercent)}%)</dt><dd>{brl(quote.sale.fee)}</dd></div>
        <div><dt>Líquido</dt><dd>{brl(quote.sale.net)}</dd></div>
        {seeCosts && quote.sale.profit !== undefined && <div><dt>Resultado</dt><dd>{brl(quote.sale.profit)}{quote.sale.marginPercent != null ? ' · ' + decimal(quote.sale.marginPercent) + '%' : ''}</dd></div>}
      </dl>
    </>}
  </div>;
}
