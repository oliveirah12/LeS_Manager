import { useEffect, useState } from 'react';
import { CalendarRange, CheckCircle2, Undo2 } from 'lucide-react';
import { DateRangeField } from './date-range';
import { fromCents, toCents } from './format';
import { Installment, InstallmentStatus } from './installments';
import { api, brl, displayDate, Field, fields, Filters, Loading, message, ModalForm, notify, SearchInput, Segmented, Select, Table, today, useData } from './ui';
import { pageNumber, record, text, useUrlState } from './url-state';

type Title = Installment & { sale: { id: string; number: number; customerName: string; paymentMethodId: string | null; paymentName: string | null } };
type Total = { amount: string; count: number };
type ReceivablesView = {
  page: number; pageSize: number; total: number; titles: Title[]; paymentMethods: { id: string; name: string }[]; totals: { open: Total; overdue: Total };
};
type Situation = 'pending' | 'overdue' | 'received' | 'all';
const situations: { id: Situation; name: string }[] = [
  { id: 'pending', name: 'Abertas' }, { id: 'overdue', name: 'Vencidas' }, { id: 'received', name: 'Recebidas' }, { id: 'all', name: 'Todas' },
];
const stateOf: Record<Situation, string> = { pending: 'OPEN,OVERDUE', overdue: 'OVERDUE', received: 'RECEIVED', all: '' };
type Dialog = { kind: 'receive' | 'reverse' | 'due'; title: Title };
const installments = (count: number) => count + (count === 1 ? ' parcela' : ' parcelas');
const subtitle = (title: Title) => 'Venda #' + title.sale.number + ' · parcela ' + title.label + ' · ' + title.sale.customerName;

export function Receivables({ edit }: { edit: boolean }) {
  const [page, setPage] = useUrlState('pagina', pageNumber, 1);
  const [situation, setSituation] = useUrlState<Situation>('situacao', text(situations.map(item => item.id)), 'pending');
  const [period, setPeriod] = useUrlState('filtro', record(['from', 'to'] as const), {});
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
  const query = new URLSearchParams({ page: String(page), ...(stateOf[situation] ? { state: stateOf[situation] } : {}), ...period, ...(search ? { search } : {}) });
  const { data, error, loading, reload } = useData<ReceivablesView>('receivables?' + query);
  const [dialog, setDialog] = useState<Dialog>();
  const pages = data ? Math.max(1, Math.ceil(data.total / data.pageSize)) : 1;
  // Receiving the last title of the last page leaves that page empty, so the list steps back to one that exists.
  useEffect(() => { if (data && page > pages) setPage(pages); }, [data, page, pages]);
  const applyPeriod = (values: Record<string, string>) => {
    setPeriod(Object.fromEntries(Object.entries(values).filter(([, value]) => value)));
    setPage(1);
  };
  const close = () => setDialog(undefined);
  async function done(text: string) {
    notify(text);
    await reload();
  }
  const action = (kind: Dialog['kind'], title: Title, label: string, Icon: typeof Undo2, style = 'ghost') => <button type="button" className={'btn small ' + style}
    aria-label={label + ' parcela ' + title.label + ' da venda ' + title.sale.number} onClick={() => setDialog({ kind, title })}><Icon size={15} aria-hidden="true" />{label}</button>;
  return <>
    <div className="toolbar">
      <SearchInput value={typed} onChange={setTyped} label="Buscar parcelas" placeholder="Buscar por cliente ou nº da venda" />
      <Segmented label="Situação" value={situation} options={situations} onChange={value => { setSituation(value); setPage(1); }} />
    </div>
    <Filters active={period.from || period.to ? 1 : 0} apply={applyPeriod} clear={() => applyPeriod({})}>
      <DateRangeField label="Vencimento" from={period.from} to={period.to} />
    </Filters>
    {message(error)}
    {data && <div className="kpis">
      <div className="card kpi"><span>A vencer</span><strong>{brl(data.totals.open.amount)}</strong><small>{installments(data.totals.open.count)}</small></div>
      <div className="card kpi"><span>Vencidas</span><strong style={{ color: data.totals.overdue.count ? 'var(--warn)' : undefined }}>{brl(data.totals.overdue.amount)}</strong>
        <small>{installments(data.totals.overdue.count)}</small></div>
    </div>}
    {!data ? loading && <Loading label="Carregando parcelas…" /> : <Table
      empty={search || period.from || period.to || situation !== 'pending' ? 'Nenhuma parcela encontrada.' : 'Nada a receber.'}
      footer={pages > 1 && <>
        <span>Página {data.page} de {pages} · {data.total} parcelas</span>
        <div className="actions">
          <button type="button" className="btn secondary small" disabled={page <= 1} onClick={() => setPage(page - 1)}>Anterior</button>
          <button type="button" className="btn secondary small" disabled={page >= pages} onClick={() => setPage(page + 1)}>Próxima</button>
        </div>
      </>}
      columns={['Cliente', 'Venda', 'Vencimento', { label: 'Valor', end: true }, 'Situação', ...(edit ? [{ label: 'Ações', actions: true }] : [])]}
      rows={data.titles.map(row => [
        <span className="cell-title">{row.sale.customerName}</span>,
        <span>#{row.sale.number} <span className="muted">· parcela {row.label}</span></span>,
        // Drawn as an element so the table does not offer to sort only the page on screen, by text.
        <span>{displayDate(row.dueDate)}</span>, brl(row.amount), <InstallmentStatus row={row} />,
        ...(edit ? [<div className="actions">{row.receivedAt ? action('reverse', row, 'Estornar', Undo2)
          : <>{action('receive', row, 'Receber', CheckCircle2, 'secondary')}{action('due', row, 'Vencimento', CalendarRange)}</>}</div>] : []),
      ])} />}

    {data && dialog?.kind === 'receive' && <ReceiveForm title={dialog.title} methods={data.paymentMethods} close={close} done={done} />}
    {dialog?.kind === 'reverse' && <ModalForm title="Estornar recebimento" subtitle={subtitle(dialog.title)} label="Estornar" cancel="Voltar" danger close={close}
      action={async () => {
        await api('receivables/' + dialog.title.id + '/reverse', {});
        await done('Recebimento estornado. A parcela voltou a ficar em aberto.');
      }}>
      <p className="muted">O recebimento de {brl(dialog.title.receivedAmount)} em {displayDate(dialog.title.receivedAt!)} é desfeito e a parcela volta a ficar em aberto
        com {brl(dialog.title.amount)}.{dialog.title.receivedAmount !== dialog.title.amount && ' A subparcela que guardava o saldo deixa de existir.'}
        {dialog.title.bankDate && ' O lançamento do banco de ' + displayDate(dialog.title.bankDate) + ' volta a ficar pendente na Conciliação, e as outras parcelas que ele pagou continuam recebidas.'}</p>
    </ModalForm>}
    {dialog?.kind === 'due' && <ModalForm title="Alterar vencimento" subtitle={subtitle(dialog.title)} label="Salvar" close={close}
      action={async values => {
        await api('receivables/' + dialog.title.id, { dueDate: fields(values).dueDate }, 'PATCH');
        await done('Vencimento alterado.');
      }}>
      <Field name="dueDate" label="Novo vencimento" type="date" defaultValue={dialog.title.dueDate} />
    </ModalForm>}
  </>;
}

/** Receives a title in full or in part. A smaller amount shows, before saving, the sub-installment the rest becomes. */
function ReceiveForm({ title, methods, close, done }: {
  title: Title; methods: { id: string; name: string }[]; close: () => void; done: (text: string) => Promise<void>;
}) {
  const total = toCents(title.amount) ?? 0;
  const [amount, setAmount] = useState(fromCents(total).replace('.', ','));
  const received = toCents(amount);
  const rest = received ? total - received : 0;
  const next = title.number + '.' + (title.sub + 1);
  // The sale's own method stays available after it is inactivated.
  const { paymentMethodId, paymentName } = title.sale;
  const options = paymentMethodId && !methods.some(method => method.id === paymentMethodId)
    ? [...methods, { id: paymentMethodId, name: paymentName ?? 'Forma inativa' }] : methods;
  return <ModalForm title="Receber parcela" subtitle={subtitle(title)} label="Registrar recebimento" close={close} action={async values => {
    const form = fields(values);
    if (!received) throw new Error('Informe o valor recebido, com até 2 casas.');
    if (rest < 0) throw new Error('O valor recebido passa do valor da parcela, ' + brl(title.amount) + '.');
    await api('receivables/' + title.id + '/receive', { receivedAt: form.receivedAt, amount: fromCents(received), paymentMethodId: form.paymentMethodId || null });
    await done(rest ? 'Recebimento registrado. O saldo ficou na parcela ' + next + '.' : 'Parcela recebida.');
  }}>
    <div className="form-grid">
      <label>Valor recebido (R$)<input inputMode="decimal" required value={amount} onChange={event => setAmount(event.target.value)} /></label>
      <label>Recebido em<input type="date" name="receivedAt" defaultValue={today()} max={today()} required /></label>
    </div>
    <Select name="paymentMethodId" label="Forma de pagamento" required={false} placeholder="Não informada" options={options} defaultValue={paymentMethodId ?? ''} />
    {rest > 0 && <div className="info" role="status"><span>Faltam {brl(rest / 100)}, que ficam em aberto na parcela {next}, com vencimento em {displayDate(title.dueDate)}.</span></div>}
    {rest < 0 && <p className="hint" role="alert"><strong>Passa do valor da parcela, {brl(title.amount)}.</strong></p>}
  </ModalForm>;
}
