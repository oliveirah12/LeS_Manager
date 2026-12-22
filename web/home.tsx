import { ArrowDownRight, ArrowUpRight, Boxes, CalendarClock, ChartColumn, ChevronRight, Package, PackageX, Plus, Printer, RefreshCw, Tag, Wallet } from 'lucide-react';
import { decimal, displayDate } from './format';
import type { Page } from './main';
import { RecordLink } from './record-link';
import {
  Badge, baseUnit, brl, dateTime, Empty, Identity, Loading, message, PageActions, Product, quantity, relativeTime, StockView, today, type Tone, useData,
} from './ui';

type Movement = { id: string; kind: string; quantity: string; createdAt: string; product: Pick<Product, 'sku' | 'name' | 'unit'>; user: { name: string } };
type Provider = { id: string; name: string };
type Transaction = { key: string | null; reconciliation: unknown };
/** Exact sums computed by the API. */
type Totals = { credits: string; debits: string };
const kindLabels: Record<string, string> = {
  PURCHASE: 'Compra', OUT: 'Saída', ADJUSTMENT: 'Ajuste', INITIAL: 'Carga inicial', KIT_OUT: 'Saída de kit', INVENTORY: 'Inventário',
  PRODUCTION_IN: 'Entrada de produção', PRODUCTION_OUT: 'Consumo de produção', PURCHASE_REVERSAL: 'Estorno de compra',
  PRODUCTION_ADJUST_IN: 'Correção de produção (entrada)', PRODUCTION_ADJUST_OUT: 'Correção de produção (saída)', PURCHASE_ADJUST_IN: 'Correção de compra (entrada)', PURCHASE_ADJUST_OUT: 'Correção de compra (saída)', SALE_OUT: 'Venda', SALE_RETURN: 'Cancelamento de venda',
};

type Navigate = (page: Page, query?: string) => void;

export function Home({ identity, can, navigate }: { identity: Identity; can: (permission: string) => boolean; navigate: Navigate }) {
  const stock = can('stock:view');
  const finance = can('finance:view');
  const catalog = can('catalog:view');
  const quoting = can('quotes:operate');
  const selling = can('sales:operate');
  const stocking = stock && can('stock:operate');
  const sales = can('sales:view');
  const production = can('production:view');
  return <>
    {(quoting || selling || stocking) && <PageActions>
      {stocking && <button type="button" className={'btn' + (quoting || selling ? ' ghost' : '')} onClick={() => navigate('stock')}>
        <Package size={16} aria-hidden="true" />Ir para o estoque</button>}
      {quoting && <button type="button" className={'btn' + (selling ? ' secondary' : '')} onClick={() => navigate('quotes', 'novo=1')}>
        <Plus size={16} aria-hidden="true" />Novo orçamento</button>}
      {selling && <button type="button" className="btn" onClick={() => navigate('sales', 'novo=1')}>
        <Plus size={16} aria-hidden="true" />Nova venda</button>}
    </PageActions>}
    <Overview sales={sales} costs={stock} production={production} />
    {stock && <StockSummary navigate={navigate} />}
    {finance && <FinanceSummary navigate={navigate} edit={can('finance:operate')} />}
    {!stock && !finance && !sales && !production && <section className="section">
      <div className="section-head"><div><h2>Atalhos</h2><p>Áreas disponíveis para o perfil {identity.profileName}.</p></div></div>
      <div className="list card">
        {catalog && <button type="button" className="list-row" onClick={() => navigate('products')}>
          <span className="icon-tile brand"><Tag size={16} aria-hidden="true" /></span>
          <span className="grow"><span className="title">Catálogo</span><span className="sub">Produtos e kits</span></span>
          <ChevronRight size={16} aria-hidden="true" className="muted" /></button>}
        {can('registrations:view') && <button type="button" className="list-row" onClick={() => navigate('GRUPO')}>
          <span className="icon-tile"><Boxes size={16} aria-hidden="true" /></span>
          <span className="grow"><span className="title">Cadastros</span><span className="sub">Classificações e unidades</span></span>
          <ChevronRight size={16} aria-hidden="true" className="muted" /></button>}
        {!catalog && !can('registrations:view') && <Empty>Seu perfil ainda não tem acesso a nenhum módulo. Fale com o administrador.</Empty>}
      </div>
    </section>}
  </>;
}

/* Stock only: products, stock value and movements. No bank data here. */
function StockSummary({ navigate }: { navigate: (page: Page) => void }) {
  const view = useData<StockView>('stock');
  const history = useData<{ movements: Movement[] }>('stock/movements');
  const products = view.data?.products ?? [];
  const empty = products.filter(product => Number(product.quantity) === 0);
  const below = products.filter(product => product.belowMinimum);
  const kits = view.data?.kits ?? [];
  return <section className="stack" aria-labelledby="home-stock">
    <div className="section-head">
      <h2 id="home-stock"><Package size={18} aria-hidden="true" />Estoque</h2>
      <button type="button" className="btn ghost small" onClick={() => navigate('stock')}>Abrir estoque<ChevronRight size={16} aria-hidden="true" /></button>
    </div>
    {message(view.error)}
    {view.loading && !view.data ? <Loading label="Carregando estoque…" /> : <div className="kpis">
      <div className="card kpi"><span>Produtos ativos</span><strong>{products.length}</strong><small>{empty.length ? empty.length + ' sem saldo' : 'Todos com saldo'}</small></div>
      <div className="card kpi"><span>Valor em estoque</span><strong>{brl(view.data?.totalValue ?? null)}</strong><small>Pelo custo médio</small></div>
      <div className="card kpi"><span>Kits disponíveis</span><strong>{kits.filter(kit => Number(kit.available) > 0).length}</strong>
        <small>de {kits.length} ativos</small></div>
    </div>}
    <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 22rem), 1fr))', gap: 12, alignItems: 'start' }}>
      <section className="card">
        <div className="section-head" style={{ padding: '14px 16px', borderBottom: '1px solid var(--line)' }}><h3>Últimas movimentações</h3></div>
        {message(history.error)}
        {history.loading && !history.data ? <div style={{ padding: '0 16px' }}><Loading /></div> :
          history.data?.movements.length ? <div className="list">{history.data.movements.slice(0, 6).map(movement => {
            const entering = !movement.quantity.startsWith('-');
            return <div className="list-row" key={movement.id}>
              <span className={'icon-tile' + (entering ? ' ok' : '')}>{entering ? <ArrowUpRight size={16} aria-hidden="true" /> : <ArrowDownRight size={16} aria-hidden="true" />}</span>
              <span className="grow"><span className="title">{movement.product.name}</span>
                <span className="sub">{kindLabels[movement.kind]} · {movement.user.name} · {relativeTime(movement.createdAt)}</span></span>
              <span className="num" style={{ fontWeight: 600, color: entering ? 'var(--ok)' : undefined, whiteSpace: 'nowrap' }}>
                {entering ? '+ ' : ''}{quantity(movement.quantity)} {baseUnit(movement.product).symbol}</span>
            </div>;
          })}</div> : <Empty>Nenhuma movimentação registrada.</Empty>}
      </section>
      <section className="card">
        <div className="section-head" style={{ padding: '14px 16px', borderBottom: '1px solid var(--line)' }}><h3>Sem saldo</h3>
          {empty.length > 0 && <span className="badge tone-warn">{empty.length}</span>}</div>
        {view.data && (empty.length ? <div className="list">{empty.slice(0, 5).map(product =>
          <button type="button" className="list-row" key={product.id} onClick={() => navigate('stock')}>
            <span className="icon-tile warn"><PackageX size={16} aria-hidden="true" /></span>
            <span className="grow"><span className="title">{product.name}</span><span className="sub mono">{product.sku}</span></span>
            <ChevronRight size={16} aria-hidden="true" className="muted" />
          </button>)}</div> : <Empty>Todos os produtos ativos têm saldo.</Empty>)}
      </section>
      {below.length > 0 && <section className="card">
        <div className="section-head" style={{ padding: '14px 16px', borderBottom: '1px solid var(--line)' }}><h3>Abaixo do mínimo</h3>
          <span className="badge tone-warn">{below.length}</span></div>
        <div className="list">{below.slice(0, 5).map(product =>
          <button type="button" className="list-row" key={product.id} onClick={() => navigate('stock')}>
            <span className="icon-tile warn"><PackageX size={16} aria-hidden="true" /></span>
            <span className="grow"><span className="title">{product.name}</span>
              <span className="sub">Livre {quantity(product.available)} · mínimo {quantity(product.minStock)} {baseUnit(product).symbol}</span></span>
            <ChevronRight size={16} aria-hidden="true" className="muted" />
          </button>)}</div>
      </section>}
    </div>
  </section>;
}

/* Bank only: balance and reconciliation of the provider's statement. No stock data here. */
function FinanceSummary({ navigate, edit }: { navigate: (page: Page) => void; edit: boolean }) {
  const providers = useData<Provider[]>('finance/providers');
  const provider = providers.data?.[0];
  const to = today();
  const from = new Date(Date.parse(to) - 29 * 86400000).toISOString().slice(0, 10);
  const balance = useData<{ balance: { available: string; updatedAt: string } | null }>(provider ? 'finance/balance?' + new URLSearchParams({ provider: provider.id }) : null);
  const statement = useData<{ transactions: Transaction[]; importedDays: number; totals: Totals }>(provider ? 'finance?' + new URLSearchParams({ provider: provider.id, from, to }) : null);
  const transactions = statement.data?.transactions ?? [];
  const pending = transactions.filter(row => row.key && !row.reconciliation).length;
  const current = balance.data?.balance;
  return <section className="stack" aria-labelledby="home-finance">
    <div className="section-head">
      <h2 id="home-finance"><Wallet size={18} aria-hidden="true" />Financeiro{provider ? ' · ' + provider.name : ''}</h2>
      <button type="button" className="btn ghost small" onClick={() => navigate('statement')}>Ver extrato<ChevronRight size={16} aria-hidden="true" /></button>
    </div>
    {message(providers.error || balance.error || statement.error)}
    {(providers.loading || balance.loading) && !current ? <Loading label="Carregando dados bancários…" /> : <div className="kpis">
      <div className="card kpi"><span>Saldo disponível</span><strong>{brl(current?.available ?? null)}</strong>
        <small>{current ? 'Sincronizado ' + relativeTime(current.updatedAt) : 'Aguardando a primeira sincronização'}</small></div>
      <div className="card kpi"><span>Entradas · 30 dias</span><strong style={{ color: 'var(--ok)' }}>{brl(statement.data?.totals.credits ?? null)}</strong><small>Extrato importado</small></div>
      <div className="card kpi"><span>Saídas · 30 dias</span><strong>{brl(statement.data?.totals.debits ?? null)}</strong><small>Extrato importado</small></div>
      <button type="button" className="card kpi" style={{ textAlign: 'left', cursor: 'pointer', color: 'inherit', font: 'inherit' }} onClick={() => navigate('reconciliation')}>
        <span>A conciliar · 30 dias</span><strong style={{ color: pending ? 'var(--warn)' : undefined }}>{pending}</strong>
        <small>{pending ? 'Abrir conciliação' : 'Tudo conferido'}</small></button>
    </div>}
    {current && edit && <p className="muted" style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: '.85rem' }}>
      <RefreshCw size={14} aria-hidden="true" />Última sincronização em {dateTime(current.updatedAt)}. Atualize pelo Extrato.</p>}
  </section>;
}

type Trend = { current: number; previous: number };
type SaleTotals = { count: number; total: string; result?: { marginPercent: string | null; unknown: number } };
type TodayPlate = { orderId: string; orderNumber: number; position: number; printer: string; status: 'PENDING' | 'SCHEDULED' | 'PRINTING' | 'DONE'; start: string; pieces: string };
type ProductionSummary = {
  plates: { last30: number; previous30: number }; week: { day: string; plates: number }[];
  orders: { planned: number; printing: number; done: number }; today: TodayPlate[];
};
const plateNames: Record<TodayPlate['status'], [string, Tone | undefined]> = {
  PENDING: ['Pendente', undefined], SCHEDULED: ['Agendada', 'warn'], PRINTING: ['Em impressão', 'info'], DONE: ['Concluída', 'ok'],
};

/** Change against the previous period, with an arrow and a word so it never relies on color. Up is good for every figure here. */
function Delta({ current, previous }: Trend) {
  if (!previous) return <small>Sem base nos 30 dias anteriores</small>;
  const change = (current - previous) / previous * 100;
  const up = change >= 0;
  return <small className={'delta ' + (up ? 'up' : 'down')}>
    {up ? <ArrowUpRight size={14} aria-hidden="true" /> : <ArrowDownRight size={14} aria-hidden="true" />}
    {(up ? '+' : '') + change.toLocaleString('pt-BR', { maximumFractionDigits: 1 })}% <span className="muted">sobre os 30 dias anteriores</span>
  </small>;
}

/** The last 30 days next to the 30 before them: sales, margin and finished plates, each shown only with its permission. */
function Overview({ sales, costs, production }: { sales: boolean; costs: boolean; production: boolean }) {
  const to = today();
  const shift = (days: number) => new Date(Date.parse(to + 'T12:00:00Z') - days * 86400000).toISOString().slice(0, 10);
  const recent = useData<SaleTotals>(sales ? 'sales/totals?' + new URLSearchParams({ from: shift(29), to }) : null);
  const before = useData<SaleTotals>(sales ? 'sales/totals?' + new URLSearchParams({ from: shift(59), to: shift(30) }) : null);
  const plates = useData<ProductionSummary>(production ? 'production/summary' : null);
  if (!sales && !production) return null;
  const margin = recent.data?.result;
  return <section className="stack" aria-labelledby="home-overview">
    <h2 id="home-overview" className="sr-only">Últimos 30 dias</h2>
    {message(recent.error || before.error || plates.error)}
    <div className="kpis">
      {sales && <div className="card kpi"><span>Vendas · 30 dias</span><strong>{brl(recent.data?.total ?? null)}</strong>
        {recent.data && before.data ? <Delta current={Number(recent.data.total)} previous={Number(before.data.total)} />
          : <small>{recent.loading ? 'Carregando…' : ''}</small>}</div>}
      {sales && <div className="card kpi"><span>Vendas concluídas · 30 dias</span><strong>{recent.data?.count ?? '—'}</strong>
        {recent.data && before.data ? <Delta current={recent.data.count} previous={before.data.count} /> : <small />}</div>}
      {sales && costs && <div className="card kpi"><span>Margem média · 30 dias</span>
        <strong className={margin?.marginPercent ? 'accent' : undefined}>{margin?.marginPercent ? decimal(margin.marginPercent) + '%' : '—'}</strong>
        <small>{margin?.unknown ? margin.unknown + (margin.unknown === 1 ? ' venda aguarda' : ' vendas aguardam') + ' o custo da ordem' : 'Sobre o total vendido'}</small></div>}
      {production && <div className="card kpi"><span>Placas impressas · 30 dias</span><strong>{plates.data?.plates.last30 ?? '—'}</strong>
        {plates.data ? <Delta current={plates.data.plates.last30} previous={plates.data.plates.previous30} /> : <small />}</div>}
    </div>
    {production && plates.data && <ProductionOverview summary={plates.data} />}
  </section>;
}

const weekday = (day: string) => new Date(day + 'T12:00:00Z').toLocaleDateString('pt-BR', { weekday: 'short', timeZone: 'UTC' }).replace('.', '');

function ProductionOverview({ summary }: { summary: ProductionSummary }) {
  const now = today();
  const top = Math.max(1, ...summary.week.map(row => row.plates));
  const { planned, printing, done } = summary.orders;
  const total = planned + printing + done;
  const parts = [
    { key: 'printing', name: 'Em impressão', value: printing }, { key: 'planned', name: 'Planejadas', value: planned }, { key: 'done', name: 'Concluídas em 30 dias', value: done },
  ];
  return <div className="dashboard-grid">
    <section className="card chart-card" aria-labelledby="home-week">
      <div className="section-head"><h3 id="home-week"><ChartColumn size={16} aria-hidden="true" />Placas da semana</h3>
        <span className="muted">{summary.week.reduce((sum, row) => sum + row.plates, 0)} no total</span></div>
      <div className="week-bars" aria-hidden="true">
        {summary.week.map(row => <div key={row.day} className={'week-bar' + (row.day === now ? ' current' : '')} title={weekday(row.day) + ': ' + row.plates + (row.plates === 1 ? ' placa' : ' placas')}>
          <span className="value">{row.day === now || row.plates === top && row.plates > 0 ? row.plates : ''}</span>
          <span className="bar" style={{ height: row.plates ? Math.max(4, row.plates / top * 100) + '%' : 0 }} />
          <span className="day">{weekday(row.day)}</span>
        </div>)}
      </div>
      <table className="sr-only"><caption>Placas terminadas por dia nesta semana</caption>
        <tbody>{summary.week.map(row => <tr key={row.day}><th scope="row">{displayDate(row.day)}</th><td>{row.plates}</td></tr>)}</tbody></table>
    </section>
    <section className="card chart-card" aria-labelledby="home-orders">
      <div className="section-head"><h3 id="home-orders"><Printer size={16} aria-hidden="true" />Ordens de produção</h3><span className="muted">{total} no total</span></div>
      {total ? <div className="segmented-bar" role="img" aria-label={parts.map(part => part.name + ': ' + part.value).join(', ')}>
        {parts.filter(part => part.value).map(part => <span key={part.key} className={'part ' + part.key} style={{ flexGrow: part.value }}
          title={part.name + ': ' + part.value + ' (' + Math.round(part.value / total * 100) + '%)'}>{part.value / total >= .12 ? part.value : ''}</span>)}
      </div> : <Empty>Nenhuma ordem aberta ou concluída nos últimos 30 dias.</Empty>}
      <ul className="legend">{parts.map(part => <li key={part.key}><span className={'swatch ' + part.key} aria-hidden="true" />{part.name}<strong>{part.value}</strong></li>)}</ul>
    </section>
    <section className="card" aria-labelledby="home-today">
      <div className="section-head" style={{ padding: '14px 16px', borderBottom: '1px solid var(--line)' }}>
        <h3 id="home-today"><CalendarClock size={16} aria-hidden="true" />Impressões de hoje</h3>
        {summary.today.length > 0 && <span className="badge">{summary.today.length}</span>}</div>
      {summary.today.length ? <div className="list">{summary.today.map(plate => <div className="list-row" key={plate.orderId + plate.position}>
        <span className={'icon-tile' + (plate.status === 'PRINTING' ? ' info' : plate.status === 'DONE' ? ' ok' : '')}><Printer size={16} aria-hidden="true" /></span>
        <span className="grow"><span className="title">Placa {plate.position} · <RecordLink kind="order" number={plate.orderNumber} /></span>
          <span className="sub">{plate.pieces || 'Sem peças'} · {plate.printer}</span></span>
        <span className="today-time"><strong className="num">{timeOf(plate.start)}</strong><Badge dot tone={plateNames[plate.status][1]}>{plateNames[plate.status][0]}</Badge></span>
      </div>)}</div> : <Empty>Nenhuma placa agendada para hoje.</Empty>}
    </section>
  </div>;
}

const timeOf = (value: string) => new Date(value).toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit', timeZone: 'America/Sao_Paulo' });
