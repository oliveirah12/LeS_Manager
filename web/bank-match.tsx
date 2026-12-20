import { ReactNode, useEffect, useState } from 'react';
import { fromCents, toCents } from './format';
import { api, Badge, brl, displayDate, Empty, Field, fields, FormBlock, Loading, message, ModalForm, notify, SearchInput, Segmented, useData } from './ui';

type Entry = { provider: string; date: string; key: string; amount: string; title: string; reference: string | null };
type Suggestion = {
  id: string; label: string; saleNumber: number; customerName: string; dueDate: string; receivedAt: string | null; amount: string; exact: boolean;
};
export type MatchedTitle = { label: string; saleNumber: number; customerName: string; amount: string };
type Difference = 'FEE' | 'OPEN';

const name = (row: { saleNumber: number; label: string }) => 'Venda #' + row.saleNumber + ' · parcela ' + row.label;
export const matchedNames = (titles: MatchedTitle[]) => titles.map(name).join(', ');
const cents = (value: string) => toCents(value) ?? 0;

/** Ties a credit of the statement to the installments it paid. A smaller credit asks what the missing part is. */
export function MatchForm({ entry, summary, close, done, onlyReference }: {
  entry: Entry; summary: ReactNode; close: () => void; done: () => Promise<void>; onlyReference: () => void;
}) {
  const [typed, setTyped] = useState('');
  const [search, setSearch] = useState('');
  useEffect(() => {
    const timer = setTimeout(() => setSearch(typed.trim()), 300);
    return () => clearTimeout(timer);
  }, [typed]);
  const target = { provider: entry.provider, date: entry.date, key: entry.key };
  const { data, error, loading } = useData<{ more: boolean; titles: Suggestion[] }>('receivables/bank?' + new URLSearchParams({ ...target, ...(search ? { search } : {}) }));
  // The chosen rows are kept whole, so a new search does not drop them.
  const [chosen, setChosen] = useState<Suggestion[]>([]);
  const [difference, setDifference] = useState<Difference>();
  const ids = new Set(chosen.map(row => row.id));
  const value = cents(entry.amount.replace(/^-/, ''));
  const sum = chosen.reduce((total, row) => total + cents(row.amount), 0);
  const missing = sum - value;
  const open = chosen.filter(row => !row.receivedAt);
  // Without an open installment there is nowhere to leave a balance.
  const reason = open.length ? difference : 'FEE';
  const toggle = (row: Suggestion) => setChosen(ids.has(row.id) ? chosen.filter(item => item.id !== row.id) : [...chosen, row]);
  const option = (row: Suggestion) => <label className="check" key={row.id}>
    <input type="checkbox" checked={ids.has(row.id)} onChange={() => toggle(row)} />
    <span style={{ flex: 1 }}><strong>{row.customerName}</strong> {row.exact && <Badge tone="ok">Mesmo valor</Badge>}
      <span className="hint" style={{ display: 'block' }}>{name(row)} · {row.receivedAt ? 'já recebida em ' + displayDate(row.receivedAt) : 'vence em ' + displayDate(row.dueDate)}</span></span>
    <strong className="num">{brl(row.amount)}</strong>
  </label>;
  const listed = data?.titles.filter(row => !ids.has(row.id)) ?? [];

  return <ModalForm title="Conciliar entrada" subtitle={displayDate(entry.date) + ' · ' + entry.title} label="Conciliar" close={close}
    extra={<button type="button" className="btn ghost" onClick={onlyReference}>Não é de uma venda</button>}
    action={async values => {
      if (!chosen.length) throw new Error('Marque ao menos uma parcela.');
      if (missing < 0) throw new Error('O lançamento tem ' + brl(fromCents(-missing)) + ' a mais que as parcelas marcadas.');
      if (missing > 0 && !reason) throw new Error('Diga o que é a diferença de ' + brl(fromCents(missing)) + '.');
      await api('receivables/bank', {
        ...target, installments: chosen.map(row => row.id), ...(missing > 0 ? { difference: reason } : {}), reference: fields(values).reference ?? '',
      });
      notify(open.length ? 'Lançamento conciliado e ' + (open.length === 1 ? 'parcela recebida.' : open.length + ' parcelas recebidas.') : 'Lançamento conciliado.');
      await done();
    }}>
    {summary}
    <FormBlock title="Parcelas que esta entrada pagou" hint="As parcelas em aberto são recebidas na data do lançamento. As que você já recebeu só ganham a ligação com o banco.">
      {chosen.map(option)}
      <div className="toolbar"><SearchInput value={typed} onChange={setTyped} label="Buscar parcelas" placeholder="Buscar por cliente ou nº da venda" /></div>
      {message(error)}
      {!data ? loading && <Loading label="Buscando parcelas…" /> : listed.length ? listed.map(option)
        : !chosen.length && <Empty>{search ? 'Nenhuma parcela encontrada.' : 'Nenhuma parcela de venda a conciliar.'}</Empty>}
      {data?.more && <p className="hint">Há mais parcelas. Use a busca para encontrar as outras.</p>}
    </FormBlock>
    {chosen.length > 0 && <div className="info" role="status"><span>{chosen.length === 1 ? '1 parcela soma ' : chosen.length + ' parcelas somam '}
      <strong>{brl(fromCents(sum))}</strong>{missing === 0 ? ', o mesmo valor do lançamento.' : missing > 0 ? ', e faltam ' + brl(fromCents(missing)) + ' no lançamento.'
        : ', e sobram ' + brl(fromCents(-missing)) + ' no lançamento. Escolha outras parcelas.'}</span></div>}
    {missing > 0 && (open.length ? <fieldset className="approval-modes">
      <legend>O que é a diferença?</legend>
      <label><input type="radio" name="difference" checked={difference === 'FEE'} onChange={() => setDifference('FEE')} />
        <span><strong>Taxa do pagamento</strong><span className="hint">O cliente pagou tudo e a taxa ficou no caminho. As parcelas fecham pelo valor cheio.</span></span></label>
      <label><input type="radio" name="difference" checked={difference === 'OPEN'} onChange={() => setDifference('OPEN')} />
        <span><strong>Ainda falta receber</strong><span className="hint">O saldo fica em aberto numa subparcela da última parcela.</span></span></label>
    </fieldset> : <p className="hint">As parcelas escolhidas já foram recebidas, então a diferença é registrada como taxa do pagamento.</p>)}
    <Field name="reference" label="Referência interna (opcional)" defaultValue={entry.reference ?? ''} required={false} placeholder="Pedido, nota fiscal ou documento" />
  </ModalForm>;
}

/** The entry already tied to installments: it shows them and only offers to undo the link, which keeps the receipts. */
export function MatchedForm({ entry, titles, summary, close, done }: {
  entry: Entry; titles: MatchedTitle[]; summary: ReactNode; close: () => void; done: () => Promise<void>;
}) {
  const [choice, setChoice] = useState<'keep' | 'undo'>('keep');
  return <ModalForm title="Lançamento conciliado" subtitle={displayDate(entry.date) + ' · ' + entry.title} close={close}
    label={choice === 'undo' ? 'Desfazer conciliação' : 'Salvar referência'} danger={choice === 'undo'} action={async values => {
      await api('finance/reconciliation', { provider: entry.provider, date: entry.date, key: entry.key, matched: choice === 'keep', reference: fields(values).reference ?? '' });
      notify(choice === 'undo' ? 'Conciliação desfeita. As parcelas continuam recebidas.' : 'Referência salva.');
      await done();
    }}>
    {summary}
    <FormBlock title="Parcelas pagas por esta entrada">
      {titles.map(row => <span key={name(row)} style={{ display: 'flex', justifyContent: 'space-between', gap: 12 }}>
        <span><strong>{row.customerName}</strong><span className="hint" style={{ display: 'block' }}>{name(row)}</span></span><strong className="num">{brl(row.amount)}</strong></span>)}
    </FormBlock>
    <Segmented label="Conciliação" value={choice} onChange={setChoice} options={[{ id: 'keep', name: 'Manter' }, { id: 'undo', name: 'Desfazer' }]} />
    {choice === 'undo' ? <p className="hint">O lançamento volta a pendente e as parcelas continuam recebidas. Para reabrir uma parcela, use Estornar em A receber.</p>
      : <Field name="reference" label="Referência interna (opcional)" defaultValue={entry.reference ?? ''} required={false} placeholder="Pedido, nota fiscal ou documento" />}
  </ModalForm>;
}
