import { useState } from 'react';
import { Plus, Trash2 } from 'lucide-react';
import { fromCents, monthsLater, splitInstallments, toCents } from './format';
import { Badge, brl, displayDate, FormBlock, Table, today, type Tone } from './ui';

export type InstallmentState = 'OPEN' | 'OVERDUE' | 'RECEIVED';
/** `state` is null while the sale is a draft, when the installments are only a plan, and after it is canceled. */
export type Installment = {
  id: string; label: string; number: number; sub: number; dueDate: string; amount: string; state: InstallmentState | null;
  receivedAt: string | null; receivedAmount: string | null; paymentName: string | null; receivedByName: string | null;
  /** The day of the bank entry that paid it, once reconciled. */
  bankDate: string | null;
};
const states: Record<InstallmentState, { name: string; tone?: Tone }> = {
  OPEN: { name: 'Em aberto' }, OVERDUE: { name: 'Vencida', tone: 'warn' }, RECEIVED: { name: 'Recebida', tone: 'ok' },
};

export function InstallmentStatus({ row }: { row: Installment }) {
  if (!row.state) return <span className="muted">—</span>;
  return <span><Badge dot tone={states[row.state].tone}>{states[row.state].name}</Badge>
    {row.receivedAt && <span className="hint" style={{ display: 'block' }}>
      {brl(row.receivedAmount)} em {displayDate(row.receivedAt)}{row.paymentName && ' · ' + row.paymentName}{row.bankDate && ' · conciliada com o banco'}</span>}</span>;
}

export const InstallmentTable = ({ rows }: { rows: Installment[] }) => <Table responsive={false}
  columns={['Parcela', 'Vencimento', { label: 'Valor', end: true }, 'Situação']}
  rows={rows.map(row => [<strong>{row.label}</strong>, <span>{displayDate(row.dueDate)}</span>, brl(row.amount), <InstallmentStatus row={row} />])} />;

export type PlanRow = { key: number; dueDate: string; amount: string };
const planned = (rows: PlanRow[]) => rows.reduce((sum, row) => sum + (toCents(row.amount) ?? 0), 0);

/** Why the plan cannot be saved, or null. It mirrors the API, which has the last word. */
export function planProblem(rows: PlanRow[], total: number) {
  if (!rows.length) return null;
  if (rows.some(row => !toCents(row.amount))) return 'Informe o valor de cada parcela, com até 2 casas.';
  const sum = planned(rows);
  return sum === total ? null : 'As parcelas somam ' + brl(sum / 100) + ', mas o total da venda é ' + brl(total / 100) + '.';
}

/** The titles the conclusion will open: the plan, or a single one due today. A total that rounds to zero opens none, as in the API. */
export const titlesToOpen = (plan: Pick<Installment, 'number' | 'dueDate' | 'amount'>[], total: number, day: string) =>
  plan.length ? plan.map(({ number, dueDate, amount }) => ({ number, dueDate, amount })) : total > 0 ? [{ number: 1, dueDate: day, amount: fromCents(total) }] : [];

/** The dates and amounts the customer agreed to pay. Left empty, the sale opens one installment when it is concluded. */
export function InstallmentPlan({ rows, setRows, total }: { rows: PlanRow[]; setRows: (rows: PlanRow[]) => void; total: number }) {
  const [count, setCount] = useState(String(Math.max(rows.length, 2)));
  const change = (key: number, values: Partial<PlanRow>) => setRows(rows.map(row => row.key === key ? { ...row, ...values } : row));
  const times = /^\d{1,2}$/.test(count.trim()) ? Number(count) : 0;
  const valid = times >= 1 && times <= 60 && total >= times;
  const left = total - planned(rows);
  const split = () => setRows(splitInstallments(total, times, rows[0]?.dueDate || today()).map((row, key) => ({ key, ...row })));
  const add = () => setRows([...rows, {
    key: Math.max(-1, ...rows.map(row => row.key)) + 1, dueDate: rows.length ? monthsLater(rows[rows.length - 1].dueDate || today(), 1) : today(),
    amount: left > 0 ? fromCents(left) : '',
  }]);
  return <FormBlock title="Parcelas" hint="Opcional. Sem parcelas, a conclusão gera uma só, com o total e vencimento no dia.">
    <div className="actions" style={{ alignItems: 'flex-end' }}>
      <label style={{ width: 120 }}>Nº de parcelas<input inputMode="numeric" value={count} onChange={event => setCount(event.target.value)} /></label>
      <button type="button" className="btn secondary" disabled={!valid} onClick={split}>Dividir igualmente</button>
      <button type="button" className="btn ghost" disabled={rows.length >= 60} onClick={add}><Plus size={16} aria-hidden="true" />Adicionar parcela</button>
    </div>
    {rows.map((row, index) => <div className="form-grid" style={{ gridTemplateColumns: '1.3fr 1fr auto', alignItems: 'end' }} role="group"
      aria-label={'Parcela ' + (index + 1)} key={row.key}>
      <label>Vencimento da {index + 1}ª<input type="date" required value={row.dueDate} onChange={event => change(row.key, { dueDate: event.target.value })} /></label>
      <label>Valor (R$)<input inputMode="decimal" required value={row.amount} onChange={event => change(row.key, { amount: event.target.value })} /></label>
      <button type="button" className="btn ghost" aria-label={'Remover parcela ' + (index + 1)} onClick={() => setRows(rows.filter(item => item.key !== row.key))}>
        <Trash2 size={16} aria-hidden="true" /></button>
    </div>)}
    {rows.length > 0 && <p className="hint" role="status">Total da venda {brl(total / 100)}
      {left === 0 ? ' · as parcelas fecham o total' : <strong> · {left > 0 ? 'faltam ' + brl(left / 100) : 'passam ' + brl(-left / 100)}</strong>}</p>}
  </FormBlock>;
}
