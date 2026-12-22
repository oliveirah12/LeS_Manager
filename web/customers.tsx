import { useState } from 'react';
import { Pencil, Plus, Trash2 } from 'lucide-react';
import { type Customer, customerHint, formatDocument } from './customer-picker';
import { api, Badge, by, Field, fields, Loading, matches, message, Modal, ModalForm, notify, PageActions, SearchInput, Segmented, Table, useData } from './ui';
import { text, useUrlState } from './url-state';

type RegisteredCustomer = Customer & { notes: string | null; quotes: number; orders: number; sales: number; deleteBlock: string | null };
type Situation = 'active' | 'inactive' | 'all';

/** The optional customer register. Quotes, orders and sales may pick one of them or type a walk-in customer. */
export function Customers({ edit }: { edit: boolean }) {
  const { data, error, loading, reload } = useData<RegisteredCustomer[]>('customers/register');
  const [customer, setCustomer] = useState<RegisteredCustomer | null>();
  const [removal, setRemoval] = useState<RegisteredCustomer>();
  const [query, setQuery] = useUrlState('busca', text(), '');
  const [situation, setSituation] = useUrlState<Situation>('situacao', text(['active', 'inactive', 'all'] as const), 'active');
  const visible = (data ?? []).filter(row => (situation === 'all' || row.active === (situation === 'active'))
    && matches(query, row.name, row.document, formatDocument(row.document), row.contact, row.email, row.city));
  return <>
    {edit && <PageActions><button type="button" className="btn" onClick={() => setCustomer(null)}><Plus size={16} aria-hidden="true" />Novo cliente</button></PageActions>}
    {message(error)}
    {!data ? loading && <Loading label="Carregando clientes…" /> : <>
      <div className="toolbar">
        <SearchInput value={query} onChange={setQuery} placeholder="Buscar por nome, CPF/CNPJ, contato ou cidade" />
        <Segmented label="Situação" value={situation} onChange={setSituation}
          options={[{ id: 'active', name: 'Ativos' }, { id: 'inactive', name: 'Inativos' }, { id: 'all', name: 'Todos' }]} />
      </div>
      <Table empty={query ? 'Nenhum cliente encontrado.' : 'Nenhum cliente cadastrado.'}
        columns={['Cliente', 'CPF/CNPJ', 'Contato', 'Cidade', 'Situação', { label: 'Documentos', end: true }, ...(edit ? [{ label: 'Ações', actions: true }] : [])]}
        rows={visible.map(row => [
          by(row.name, <span><span className="cell-title">{row.name}</span>{row.email && <span className="hint" style={{ display: 'block' }}>{row.email}</span>}</span>),
          by(row.document, row.document ? formatDocument(row.document) : '—'), by(row.contact, row.contact ?? '—'),
          by(row.city, [row.city, row.state].filter(Boolean).join('/') || '—'),
          by(row.active ? 'Ativo' : 'Inativo', row.active ? <Badge tone="ok">Ativo</Badge> : <Badge>Inativo</Badge>),
          by(row.quotes + row.orders + row.sales, <span className="num" title={row.quotes + ' orçamentos · ' + row.orders + ' ordens · ' + row.sales + ' vendas'}>
            {row.quotes + row.orders + row.sales}</span>),
          ...(edit ? [<div className="actions">
            <button type="button" className="btn secondary small" onClick={() => setCustomer(row)}><Pencil size={14} aria-hidden="true" />Editar</button>
            <button type="button" className={'btn ghost small' + (row.deleteBlock ? ' unavailable' : '')} title={row.deleteBlock ?? undefined}
              onClick={() => setRemoval(row)}><Trash2 size={14} aria-hidden="true" />Excluir</button>
          </div>] : []),
        ])} />
    </>}
    {edit && customer !== undefined && <ModalForm wide title={customer ? 'Editar cliente' : 'Novo cliente'} subtitle={customer ? customerHint(customer) || undefined : undefined}
      label="Salvar" close={() => setCustomer(undefined)}
      action={async values => {
        const input = fields(values);
        await api('customers' + (customer ? '/' + customer.id : ''), {
          name: input.name, document: input.document, contact: input.contact, email: input.email, address: input.address, district: input.district,
          zipCode: input.zipCode, city: input.city, state: input.state, notes: input.notes, active: !customer || values.has('active'),
        }, customer ? 'PATCH' : 'POST');
        notify(customer ? 'Alterações salvas.' : 'Cliente cadastrado.');
        await reload();
      }}>
      <div className="form-grid">
        <Field name="name" label="Nome ou razão social" defaultValue={customer?.name} />
        <Field name="document" label="CPF ou CNPJ" required={false} defaultValue={formatDocument(customer?.document) || undefined} hint="Opcional. Um mesmo documento não se repete." />
      </div>
      <div className="form-grid">
        <Field name="contact" label="Telefone ou WhatsApp" required={false} defaultValue={customer?.contact ?? undefined} />
        <Field name="email" label="E-mail" type="email" required={false} defaultValue={customer?.email ?? undefined} />
      </div>
      <Field name="address" label="Endereço" required={false} placeholder="Rua, número e complemento" defaultValue={customer?.address ?? undefined} />
      <div className="form-grid">
        <Field name="district" label="Bairro" required={false} defaultValue={customer?.district ?? undefined} />
        <Field name="zipCode" label="CEP" required={false} inputMode="numeric" placeholder="00000-000" defaultValue={customer?.zipCode ?? undefined} />
      </div>
      <div className="form-grid">
        <Field name="city" label="Cidade" required={false} defaultValue={customer?.city ?? undefined} />
        <Field name="state" label="UF" required={false} placeholder="SP" defaultValue={customer?.state ?? undefined} />
      </div>
      <label>Observações<textarea name="notes" rows={2} maxLength={500} defaultValue={customer?.notes ?? undefined} /></label>
      {customer && <label className="check"><input name="active" type="checkbox" defaultChecked={customer.active} />Ativo nas listas de orçamento, ordem e venda</label>}
    </ModalForm>}
    {edit && removal?.deleteBlock && <Modal title={'Não é possível excluir ' + removal.name} close={() => setRemoval(undefined)}>
      <p className="muted">{removal.deleteBlock}</p>
    </Modal>}
    {edit && removal && !removal.deleteBlock && <ModalForm title={'Excluir ' + removal.name} label="Excluir definitivamente" danger close={() => setRemoval(undefined)}
      action={async () => {
        await api('customers/' + removal.id, undefined, 'DELETE');
        notify(removal.name + ' excluído.');
        await reload();
      }}>
      <p className="muted">Esta ação não pode ser desfeita, e a exclusão fica registrada na auditoria.</p>
    </ModalForm>}
  </>;
}
