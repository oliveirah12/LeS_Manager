import { useState } from 'react';
import { CalendarRange, CheckCircle2, ChevronRight, PlugZap, RefreshCw, Settings } from 'lucide-react';
import { MatchedForm, matchedNames, MatchedTitle, MatchForm } from './bank-match';
import { RangeCalendars } from './date-range';
import { rangePresets } from './format';
import {
  api, Badge, brl, by, dateTime, displayDate, Empty, Field, FileField, fields, Loading, matches, message, ModalForm, notify, PageActions, relativeTime,
  SearchInput, Segmented, Select, Table, today, useData,
} from './ui';
import { dateRange, text, useUrlState } from './url-state';

type Balance = { available: string; updatedAt: string };
type Provider = { id: string; name: string };
type Transaction = { key: string | null; date: string; direction: string; amount: string; type: string; title: string; description: string;
  reconciliation: { reference: string | null; updatedAt: string; titles: MatchedTitle[] } | null };
type BankView = { transactions: Transaction[]; totals: { credits: string; debits: string }; importedDays: number; requestedDays: number };
type Range = { from: string; to: string };
type Page = 'balance' | 'statement' | 'reconciliation' | 'integration';
/** What the API tells about the saved integration. Secrets never come back. */
type Connection = { provider: string; configured: false } | {
  provider: string; configured: true; environment: 'sandbox' | 'production'; clientId: string; account: string | null;
  certificate: { subject: string; expiresAt: string }; updatedAt: string; updatedBy: string;
};

const presets = () => rangePresets(today());
const credit = (row: Transaction) => row.direction === 'C';
/** What a reconciled entry is about: the installments it paid, its reference, or both. */
const reconciled = (row: Transaction) => row.reconciliation
  && ([matchedNames(row.reconciliation.titles), row.reconciliation.reference].filter(Boolean).join(' · ') || 'Conciliado');

/** The period's two calendars inside a form, carried by hidden fields. */
function PeriodFields({ initial }: { initial: Range }) {
  const [value, setValue] = useState(initial);
  return <>
    <input type="hidden" name="from" value={value.from} />
    <input type="hidden" name="to" value={value.to} />
    <RangeCalendars value={value} onChange={setValue} />
  </>;
}

export function Finance({ page, edit, admin, openStatement, openIntegration }: {
  page: Page; edit: boolean; admin: boolean; openStatement: () => void; openIntegration: () => void;
}) {
  const [selected, setSelected] = useUrlState('banco', text(), '');
  const providers = useData<Provider[]>('finance/providers');
  const provider = providers.data?.find(item => item.id === selected) ?? providers.data?.[0];
  if (!provider) return message(providers.error) || (providers.loading ? <Loading label="Carregando provedores…" /> :
    <Empty>Nenhum provedor bancário disponível.</Empty>);
  return <>
    {(providers.data?.length ?? 0) > 1 && <div className="toolbar" style={{ maxWidth: 320 }}>
      <Select name="provider" label="Banco" defaultValue={provider.id} options={providers.data ?? []} onChange={id => { if (id) setSelected(id); }} />
    </div>}
    {page === 'integration' ? <Integration key={provider.id} provider={provider} /> : <>
      {admin && <MissingIntegration provider={provider} open={openIntegration} />}
      {page === 'balance' ? <BalanceScreen provider={provider} edit={edit} openStatement={openStatement} /> :
        <Statement key={provider.id} provider={provider} reconciling={page === 'reconciliation'} edit={edit} />}
    </>}
  </>;
}

const environments = [{ id: 'sandbox', name: 'Sandbox (dados de teste)' }, { id: 'production', name: 'Produção' }];
const daysUntil = (date: string) => Math.ceil((Date.parse(date) - Date.now()) / 86400000);

/** Reminds administrators to set up the bank before the first sync fails. */
function MissingIntegration({ provider, open }: { provider: Provider; open: () => void }) {
  const { data } = useData<Connection>('finance/connection?' + new URLSearchParams({ provider: provider.id }));
  if (!data || data.configured) return null;
  return <div className="info" role="status" style={{ display: 'flex', alignItems: 'center', gap: 12, flexWrap: 'wrap' }}>
    <span>A integração com o {provider.name} ainda não foi configurada. Sem ela, o saldo e o extrato não são sincronizados.</span>
    <button type="button" className="btn secondary small" onClick={open}><Settings size={14} aria-hidden="true" />Configurar integração</button>
  </div>;
}

/** Shows the certificate expiry with a warning a month ahead. */
function Expiry({ date }: { date: string }) {
  const days = daysUntil(date);
  const label = 'Vence em ' + displayDate(date.slice(0, 10));
  if (days <= 0) return <Badge tone="danger">Venceu em {displayDate(date.slice(0, 10))}</Badge>;
  if (days <= 30) return <Badge tone="warn">{label} · faltam {days} {days === 1 ? 'dia' : 'dias'}</Badge>;
  return <span>{label}</span>;
}

function Integration({ provider }: { provider: Provider }) {
  const { data, error, loading, reload } = useData<Connection>('finance/connection?' + new URLSearchParams({ provider: provider.id }));
  const [editing, setEditing] = useState(false);
  const [testing, setTesting] = useState(false);
  const [result, setResult] = useState<{ ok: boolean; text: string }>();
  const current = data?.configured ? data : undefined;

  async function test() {
    setTesting(true);
    setResult(undefined);
    try {
      await api('finance/connection/test', { provider: provider.id });
      setResult({ ok: true, text: 'Conectado ao ' + provider.name + '. O saldo foi lido com sucesso.' });
    } catch (err) {
      setResult({ ok: false, text: (err as Error).message });
    } finally {
      setTesting(false);
    }
  }

  return <>
    <PageActions>
      {current && <button type="button" className="btn secondary" disabled={testing} onClick={test}>
        {testing ? <span className="spinner" aria-hidden="true" /> : <PlugZap size={16} aria-hidden="true" />}{testing ? 'Testando…' : 'Testar conexão'}</button>}
      <button type="button" className="btn" onClick={() => setEditing(true)}><Settings size={16} aria-hidden="true" />
        {current ? 'Editar configuração' : 'Configurar'}</button>
    </PageActions>
    {message(error)}
    {result && <p role="status" className={result.ok ? 'success' : 'alert'}>{result.ok && <CheckCircle2 size={16} aria-hidden="true" />} {result.text}</p>}
    {loading && !data ? <Loading label="Carregando integração…" /> : <section className="card" style={{ padding: 24, display: 'grid', gap: 10, maxWidth: 560 }}>
      <span className="muted">Situação · {provider.name}</span>
      {current ? <>
        <strong style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
          <CheckCircle2 size={18} aria-hidden="true" style={{ color: 'var(--ok)' }} />Configurada
          <Badge tone={current.environment === 'production' ? 'brand' : undefined}>{current.environment === 'production' ? 'Produção' : 'Sandbox'}</Badge>
        </strong>
        <span>Client ID <span className="mono">{current.clientId}</span>{current.account && <> · Conta {current.account}</>}</span>
        <span>Certificado de <strong>{current.certificate.subject}</strong> · <Expiry date={current.certificate.expiresAt} /></span>
        <span className="muted" style={{ fontSize: '.85rem' }}>Alterada por {current.updatedBy} {relativeTime(current.updatedAt)}</span>
      </> : <>
        <strong>Não configurada</strong>
        <span className="muted">Crie uma integração no portal do {provider.name} com permissão de consulta de extrato. Comece pelo ambiente
          Sandbox, depois troque para Produção com as credenciais definitivas.</span>
      </>}
    </section>}
    {editing && <ModalForm title={current ? 'Editar integração' : 'Configurar integração'} subtitle={provider.name} label="Salvar"
      close={() => setEditing(false)} action={async form => {
        // Blank fields keep what is saved: the browser would otherwise send empty files and an empty secret.
        for (const name of ['certificate', 'privateKey']) {
          const file = form.get(name);
          if (file instanceof File && !file.size) form.delete(name);
        }
        if (!form.get('secret')) form.delete('secret');
        form.set('provider', provider.id);
        await api('finance/connection', form);
        setResult(undefined);
        notify('Integração salva.');
        await reload();
      }}>
      <Select name="environment" label="Ambiente" options={environments} defaultValue={current?.environment ?? 'sandbox'} />
      <Field name="clientId" label="Client ID" defaultValue={current?.clientId} autoComplete="off" />
      <Field name="secret" label="Client Secret" type="password" required={!current} autoComplete="new-password"
        hint={current ? 'Deixe em branco para manter o atual.' : undefined} />
      <Field name="account" label="Conta corrente" required={false} defaultValue={current?.account ?? ''} autoComplete="off"
        hint="Opcional quando a integração tem uma única conta." />
      <FileField name="certificate" label="Certificado (.crt ou .pem)" accept=".crt,.pem,.cer" required={!current}
        hint={current ? 'Envie somente para trocar o certificado atual.' : undefined} />
      <FileField name="privateKey" label="Chave privada (.key ou .pem)" accept=".key,.pem" required={!current}
        hint="A chave fica cifrada no servidor e nunca é exibida." />
    </ModalForm>}
  </>;
}

function SyncForm({ provider, range, close, done }: { provider: Provider; range: Range; close: () => void; done: () => Promise<void> }) {
  return <ModalForm title="Sincronizar com o banco" label="Sincronizar" close={close} action={async () => {
    await api('finance/refresh', { ...range, provider: provider.id });
    notify('Saldo e extrato atualizados.');
    await done();
  }}>
    <p className="muted">Consulta o saldo e o extrato de {displayDate(range.from)} a {displayDate(range.to)} no {provider.name}.
      Os dias consultados substituem a versão gravada, e as conciliações dos lançamentos identificados são preservadas.</p>
  </ModalForm>;
}

function BalanceScreen({ provider, edit, openStatement }: { provider: Provider; edit: boolean; openStatement: () => void }) {
  const { data, error, loading, reload } = useData<{ balance: Balance | null }>('finance/balance?' + new URLSearchParams({ provider: provider.id }));
  const [sync, setSync] = useState(false);
  const balance = data?.balance;
  return <>
    {edit && <PageActions><button type="button" className="btn" onClick={() => setSync(true)}><RefreshCw size={16} aria-hidden="true" />Sincronizar</button></PageActions>}
    {message(error)}
    {loading && !data ? <Loading label="Consultando saldo…" /> : <section className="card" style={{ padding: 24, display: 'flex', flexDirection: 'column', gap: 6, maxWidth: 560 }}>
      <span className="muted">Saldo disponível · {provider.name}</span>
      <strong className="num" style={{ fontSize: '2.2rem', letterSpacing: '-.02em', lineHeight: 1.15 }}>{brl(balance?.available ?? null)}</strong>
      <span className="muted" style={{ fontSize: '.85rem' }}>{balance ? 'Sincronizado ' + relativeTime(balance.updatedAt) + ' · ' + dateTime(balance.updatedAt)
        : 'Aguardando a primeira sincronização.'}</span>
      <div className="actions" style={{ marginTop: 12 }}>
        <button type="button" className="btn secondary" onClick={openStatement}>Ver extrato<ChevronRight size={16} aria-hidden="true" /></button>
      </div>
    </section>}
    {sync && <SyncForm provider={provider} range={presets()[0].range} close={() => setSync(false)} done={reload} />}
  </>;
}

function Statement({ provider, reconciling, edit }: { provider: Provider; reconciling: boolean; edit: boolean }) {
  const [range, setRange] = useUrlState<Range>('periodo', dateRange, presets()[0].range);
  const [dialog, setDialog] = useState<'period' | 'sync'>();
  const [transaction, setTransaction] = useState<Transaction>();
  const [onlyReference, setOnlyReference] = useState(false);
  const openEntry = (row: Transaction | undefined) => { setTransaction(row); setOnlyReference(false); };
  const closeEntry = () => openEntry(undefined);
  const [query, setQuery] = useUrlState('busca', text(), '');
  const [status, setStatus] = useUrlState('situacao', text(['pending', 'done', 'all'] as const), reconciling ? 'pending' : 'all');
  const { data, error, loading, reload } = useData<BankView>('finance?' + new URLSearchParams({ ...range, provider: provider.id }));
  const transactions = data?.transactions ?? [];
  const pending = transactions.filter(row => row.key && !row.reconciliation);
  const rows = transactions.filter(row => matches(query, row.title, row.type, row.description, row.reconciliation?.reference,
    ...(row.reconciliation?.titles ?? []).flatMap(title => [title.customerName, '#' + title.saleNumber])) &&
    (status === 'all' || (status === 'pending' ? row.key && !row.reconciliation : row.reconciliation)));
  const description = (row: Transaction) => <><span className="cell-title">{row.title || row.type}</span>
    {row.description && <span className="cell-sub">{row.description}</span>}</>;
  const amount = (row: Transaction) => <strong style={{ color: credit(row) ? 'var(--ok)' : undefined }}>{credit(row) ? '+ ' : '− '}{brl(Math.abs(Number(row.amount)))}</strong>;
  const summary = transaction && <div className="info" style={{ justifyContent: 'space-between' }}><span>{transaction.description || transaction.type}</span>{amount(transaction)}</div>;
  const entry = transaction?.key ? {
    provider: provider.id, date: transaction.date, key: transaction.key, amount: transaction.amount, title: transaction.title || transaction.type,
    reference: transaction.reconciliation?.reference ?? null,
  } : undefined;

  return <>
    {edit && <PageActions><button type="button" className="btn" onClick={() => setDialog('sync')}><RefreshCw size={16} aria-hidden="true" />Sincronizar período</button></PageActions>}
    <div className="toolbar">
      <button type="button" className="btn secondary" onClick={() => setDialog('period')}>
        <CalendarRange size={16} aria-hidden="true" />{displayDate(range.from)} – {displayDate(range.to)}</button>
      <SearchInput value={query} onChange={setQuery} placeholder="Buscar descrição ou referência" />
      {reconciling && <Segmented label="Situação" value={status} onChange={setStatus}
        options={[{ id: 'pending', name: 'Pendentes' }, { id: 'done', name: 'Conciliados' }, { id: 'all', name: 'Todos' }]} />}
    </div>
    {message(error)}
    {data && <div className="kpis">
      <div className="card kpi"><span>Entradas</span><strong style={{ color: 'var(--ok)' }}>{brl(data?.totals.credits ?? null)}</strong>
        <small>{transactions.filter(credit).length} lançamentos</small></div>
      <div className="card kpi"><span>Saídas</span><strong>{brl(data?.totals.debits ?? null)}</strong>
        <small>{transactions.filter(row => !credit(row)).length} lançamentos</small></div>
      {reconciling ? <div className="card kpi"><span>A conciliar</span><strong style={{ color: pending.length ? 'var(--warn)' : undefined }}>{pending.length}</strong>
        <small>{transactions.length - pending.length} conferidos ou sem identificador</small></div>
        : <div className="card kpi"><span>Dias importados</span><strong>{data.importedDays} de {data.requestedDays}</strong>
          <small>{data.importedDays < data.requestedDays ? 'Sincronize para completar o período' : 'Período completo'}</small></div>}
    </div>}
    {loading && !data ? <Loading label="Carregando lançamentos…" /> : data && <Table empty={transactions.length ? 'Nenhum lançamento com esses filtros.' : 'Nenhum lançamento importado para o período.'}
      columns={['Descrição', 'Data', { label: 'Valor', end: true }, ...(reconciling ? ['Conciliação', ...(edit ? [{ label: 'Ações', actions: true }] : [])] : [])]}
      rows={rows.map(row => [
        by(row.title || row.type, description(row)), by(row.date, displayDate(row.date)),
        by((credit(row) ? '' : '-') + row.amount.replace(/^-/, ''), amount(row)),
        ...(reconciling ? [
          by(reconciled(row) ?? (row.key ? 'Pendente' : 'Sem identificador'),
            row.reconciliation ? <Badge tone="ok"><CheckCircle2 size={12} aria-hidden="true" />{reconciled(row)}</Badge>
              : row.key ? <Badge tone="warn">Pendente</Badge> : <Badge>Sem identificador</Badge>),
          ...(edit ? [row.key ? <button type="button" className="btn secondary small" onClick={() => openEntry(row)}>
            {row.reconciliation ? 'Editar' : 'Conciliar'}</button> : <span />] : []),
        ] : []),
      ])} />}

    {dialog === 'period' && <ModalForm title="Período" label="Aplicar" close={() => setDialog(undefined)} action={async values => {
      const { from, to } = fields(values);
      if (!from || !to) throw new Error('Escolha o primeiro e o último dia.');
      if (from > to || Date.parse(to) - Date.parse(from) >= 90 * 86400000) throw new Error('Selecione um período de até 90 dias.');
      setRange({ from, to });
    }}>
      <PeriodFields initial={range} />
      <p className="hint">Até 90 dias por consulta.</p>
    </ModalForm>}
    {dialog === 'sync' && <SyncForm provider={provider} range={range} close={() => setDialog(undefined)} done={reload} />}
    {entry && transaction?.reconciliation?.titles.length ? <MatchedForm entry={entry} titles={transaction.reconciliation.titles} summary={summary} close={closeEntry} done={reload} />
      : entry && transaction && credit(transaction) && !onlyReference ? <MatchForm entry={entry} summary={summary} close={closeEntry} done={reload} onlyReference={() => setOnlyReference(true)} />
      : transaction && <ModalForm title="Conciliar lançamento" subtitle={displayDate(transaction.date) + ' · ' + (transaction.title || transaction.type)}
      label="Salvar conciliação" close={closeEntry} action={async values => {
        const { matched, reference } = fields(values);
        await api('finance/reconciliation', { provider: provider.id, date: transaction.date, key: transaction.key, matched: matched === 'yes', reference });
        notify(matched === 'yes' ? 'Lançamento conciliado.' : 'Conciliação removida.');
        await reload();
      }}>
      {summary}
      <Select name="matched" label="Situação" defaultValue="yes" options={[{ id: 'yes', name: 'Conciliado' }, { id: 'no', name: 'Pendente' }]} />
      <Field name="reference" label="Referência interna (opcional)" defaultValue={transaction.reconciliation?.reference ?? ''} required={false}
        placeholder="Pedido, nota fiscal ou documento" />
    </ModalForm>}
  </>;
}
