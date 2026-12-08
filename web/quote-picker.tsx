import { useEffect, useState } from 'react';
import type { QuoteDraft } from './quote-import';
import type { QuotesView } from './quote-types';
import { api, brl, Loading, message, Modal, SearchInput, useData } from './ui';

const statusNames = { DRAFT: 'Rascunho', SENT: 'Enviado' } as Record<string, string>;

/**
 * Picks the quotes a new order comes from: drafts and sent quotes, the ones creating the order may approve.
 * The choice starts from the quotes already in the form, so unticking one takes its lines back out.
 */
export function QuotePicker({ chosen, close, apply }: {
  chosen: string[]; close: () => void; apply: (draft: QuoteDraft | null) => void;
}) {
  const [typed, setTyped] = useState('');
  const [search, setSearch] = useState('');
  const [picked, setPicked] = useState(chosen);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  useEffect(() => {
    const timer = setTimeout(() => setSearch(typed.trim()), 300);
    return () => clearTimeout(timer);
  }, [typed]);
  const query = new URLSearchParams({ status: 'DRAFT,SENT', sort: 'number:desc', ...(search ? { search } : {}) });
  const { data, error: loadError } = useData<QuotesView>('quotes?' + query);
  const toggle = (id: string) => setPicked(ids => ids.includes(id) ? ids.filter(item => item !== id) : [...ids, id]);
  async function bring() {
    setBusy(true);
    setError(undefined);
    try {
      apply(picked.length ? await api<QuoteDraft>('quotes/import?' + new URLSearchParams({ ids: picked.join(',') })) : null);
      close();
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure));
    } finally {
      setBusy(false);
    }
  }
  return <Modal wide title="Orçamentos da ordem" subtitle="Ao criar a ordem, os orçamentos escolhidos ficam aprovados." close={close}>
    <div className="stack">
      <div className="toolbar"><SearchInput value={typed} onChange={setTyped} label="Buscar orçamentos" placeholder="Buscar por cliente, produto ou nº do orçamento" /></div>
      {message(loadError ?? error)}
      {!data ? <Loading label="Carregando orçamentos…" /> : !data.quotes.length ? <p className="muted">Nenhum orçamento em rascunho ou enviado.</p>
        : <ul className="quote-picker">
          {data.quotes.map(quote => <li key={quote.id}><label>
            <input type="checkbox" className="check" checked={picked.includes(quote.id)} onChange={() => toggle(quote.id)} />
            <span><strong>#{quote.number} · {quote.customerName}</strong>
              <span className="hint">{[quote.title, statusNames[quote.status], quote.sale ? brl(quote.sale.total) : null].filter(Boolean).join(' · ')}</span></span>
          </label></li>)}
        </ul>}
      {data && data.total > data.quotes.length && <p className="hint">Mostrando os {data.quotes.length} mais recentes. Busque para achar outros.</p>}
      <div className="actions">
        <button type="button" className="btn" disabled={busy || (!picked.length && !chosen.length)} aria-busy={busy} onClick={bring}>
          {picked.length ? 'Trazer ' + picked.length + (picked.length === 1 ? ' orçamento' : ' orçamentos') : 'Tirar os orçamentos'}</button>
        <button type="button" className="btn ghost" onClick={close}>Cancelar</button>
      </div>
    </div>
  </Modal>;
}
