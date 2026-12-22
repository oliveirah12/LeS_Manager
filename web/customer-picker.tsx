import { KeyboardEvent, useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import { Search, X } from 'lucide-react';
import { formatDocument } from './format';
import { message, Segmented, useComboPopover, useData } from './ui';

export { formatDocument };

/** A customer of the register, as the pickers read it. */
export type Customer = {
  id: string; name: string; document: string | null; contact: string | null; email: string | null; address: string | null; district: string | null;
  zipCode: string | null; city: string | null; state: string | null; active: boolean;
};
/** What a quote, an order or a sale keeps: the registered customer, when there is one, and always a copy of the name and the contact. */
export type CustomerChoice = { customerId: string | null; customerName: string; customerContact: string };
type Mode = 'registered' | 'walkin';

/** One line that tells two customers with the same name apart. */
export const customerHint = (customer: Pick<Customer, 'document' | 'contact' | 'city' | 'state'>) =>
  [formatDocument(customer.document), customer.contact, [customer.city, customer.state].filter(Boolean).join('/')].filter(Boolean).join(' · ');

/**
 * Chooses a registered customer or types a walk-in one. The form also receives the hidden fields customerId, customerName
 * and customerContact, so it may read the choice from its data. Choosing a registered customer passes it along, so the
 * caller can fill the rest of its copy, such as the document and the address of a sale.
 */
export function CustomerPicker({ value, onChange, disabled = false }: {
  value: CustomerChoice; onChange: (value: CustomerChoice, customer?: Customer) => void; disabled?: boolean;
}) {
  const [mode, setMode] = useState<Mode>(value.customerId ? 'registered' : 'walkin');
  const id = useId();
  const choose = (next: Mode) => {
    setMode(next);
    // A walk-in customer keeps what was typed and drops the link to the register.
    if (next === 'walkin' && value.customerId) onChange({ ...value, customerId: null });
  };
  return <div className="stack" style={{ gap: 8 }}>
    <input type="hidden" name="customerId" value={value.customerId ?? ''} />
    {mode === 'registered' && <>
      <input type="hidden" name="customerName" value={value.customerName} />
      <input type="hidden" name="customerContact" value={value.customerContact} />
    </>}
    <Segmented label="Cliente" value={mode} onChange={next => { if (!disabled) choose(next); }}
      options={[{ id: 'registered', name: 'Cadastrado' }, { id: 'walkin', name: 'Avulso' }]} />
    {mode === 'registered' ? <RegisteredCustomer value={value} onChange={onChange} disabled={disabled} />
      : <div className="form-grid">
        <label htmlFor={id + '-name'}>Nome ou razão social
          <input id={id + '-name'} name="customerName" required maxLength={160} disabled={disabled} value={value.customerName}
            onChange={event => onChange({ customerId: null, customerName: event.target.value, customerContact: value.customerContact })} /></label>
        <label htmlFor={id + '-contact'}>Contato
          <input id={id + '-contact'} name="customerContact" maxLength={160} disabled={disabled} placeholder="Telefone, WhatsApp ou e-mail" value={value.customerContact}
            onChange={event => onChange({ customerId: null, customerName: value.customerName, customerContact: event.target.value })} /></label>
      </div>}
  </div>;
}

/** The chosen customer, or a search of the active ones by name, document or contact. */
function RegisteredCustomer({ value, onChange, disabled }: { value: CustomerChoice; onChange: (value: CustomerChoice, customer?: Customer) => void; disabled: boolean }) {
  const id = useId();
  const input = useRef<HTMLInputElement>(null);
  const list = useRef<HTMLUListElement>(null);
  const [typed, setTyped] = useState('');
  const [search, setSearch] = useState('');
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(0);
  useEffect(() => {
    const timer = setTimeout(() => setSearch(typed.trim()), 250);
    return () => clearTimeout(timer);
  }, [typed]);
  const { data, error } = useData<Customer[]>(value.customerId || disabled ? null : 'customers' + (search ? '?' + new URLSearchParams({ search }) : ''));
  const found = data ?? [];
  useComboPopover(open && !value.customerId, input, list, found.length);
  // Without a choice the form cannot be sent, as with a required select.
  useLayoutEffect(() => { input.current?.setCustomValidity(value.customerId ? '' : 'Escolha um cliente cadastrado ou use Avulso.'); }, [value.customerId]);

  function pick(customer: Customer) {
    setOpen(false);
    setTyped('');
    onChange({ customerId: customer.id, customerName: customer.name, customerContact: customer.contact ?? '' }, customer);
  }
  function keyDown(event: KeyboardEvent<HTMLInputElement>) {
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      setOpen(true);
      if (found.length) setActive((active + (event.key === 'ArrowDown' ? 1 : -1) + found.length) % found.length);
    } else if (open && event.key === 'Enter') {
      event.preventDefault();
      if (found[active]) pick(found[active]);
    } else if (open && event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      setOpen(false);
    }
  }

  if (value.customerId) return <div className="section-head">
    <span><strong>{value.customerName}</strong>{value.customerContact && <span className="hint" style={{ display: 'block' }}>{value.customerContact}</span>}</span>
    {!disabled && <button type="button" className="btn ghost small" onClick={() => onChange({ customerId: null, customerName: '', customerContact: '' })}>
      <X size={14} aria-hidden="true" />Trocar cliente</button>}
  </div>;
  return <div className="combo">
    <label htmlFor={id}>Cliente cadastrado</label>
    <input ref={input} id={id} role="combobox" autoComplete="off" spellCheck={false} placeholder="Buscar por nome, CPF/CNPJ ou contato"
      aria-autocomplete="list" aria-expanded={open} aria-controls={id + '-list'} aria-required disabled={disabled}
      aria-activedescendant={open && found[active] ? id + '-option-' + active : undefined}
      value={typed} onKeyDown={keyDown} onBlur={() => setOpen(false)} onFocus={() => setOpen(true)} onClick={() => setOpen(true)}
      onChange={event => { setTyped(event.target.value); setActive(0); setOpen(true); }} />
    <Search size={16} aria-hidden="true" className="combo-icon" />
    {open && <ul ref={list} id={id + '-list'} role="listbox" aria-label="Clientes cadastrados" className="combo-list" popover="manual"
      onMouseDown={event => event.preventDefault()}>
      {found.map((customer, index) => <li key={customer.id} id={id + '-option-' + index} role="option" aria-selected={false} data-active={index === active}
        onMouseMove={() => setActive(index)} onClick={() => pick(customer)}>
        {customer.name}{customerHint(customer) && <span className="hint" style={{ display: 'block' }}>{customerHint(customer)}</span>}</li>)}
      {data && !found.length && <li role="presentation" className="combo-none">{search ? 'Nenhum cliente encontrado' : 'Nenhum cliente cadastrado'}</li>}
      {!data && <li role="presentation" className="combo-none">Buscando…</li>}
    </ul>}
    {message(error)}
  </div>;
}
