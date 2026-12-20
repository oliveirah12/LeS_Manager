import { useState } from 'react';
import { CircleHelp } from 'lucide-react';
import { brl, marginExample, percent } from './format';
import { Modal, useClosePanel } from './ui';

const typed = (value: string | null | undefined) => Number((value ?? '').trim().replace(',', '.'));
/** Common margins and the markup over cost each one means. */
const table = [30, 50, 70, 90];

/**
 * The "?" beside a margin field. It explains that the margin is a share of the sale price, not a markup over cost,
 * with the product's own numbers when they are known and a R$ 10,00 cost otherwise.
 */
export function MarginHelp({ cost, margin, salePercent = 0, suggested }: {
  cost?: string | number | null; margin: string; salePercent?: number; suggested?: string | null;
}) {
  const [open, setOpen] = useState(false);
  return <>
    <button type="button" className="icon-button help-button" aria-label="Como a margem forma o preço" onClick={() => setOpen(true)}>
      <CircleHelp size={16} aria-hidden="true" />
    </button>
    {open && <Modal title="Como a margem forma o preço" close={() => setOpen(false)}>
      <MarginExplanation cost={cost} margin={margin} salePercent={salePercent} suggested={suggested} />
    </Modal>}
  </>;
}

function MarginExplanation({ cost, margin, salePercent, suggested }: {
  cost?: string | number | null; margin: string; salePercent: number; suggested?: string | null;
}) {
  const close = useClosePanel();
  const known = typed(String(cost ?? '')) > 0;
  const base = known ? typed(String(cost)) : 10;
  const rate = typed(margin) > 0 && typed(margin) < 100 ? typed(margin) : 30;
  // The server's suggestion only matches the typed margin, so an example on other numbers is computed here.
  const example = marginExample(base, rate, salePercent, known && rate === typed(margin) ? typed(suggested) : null);
  const divisor = salePercent ? '(1 − ' + percent(rate) + ' − ' + percent(salePercent) + ' sobre a venda)' : '(1 − ' + percent(rate) + ')';
  return <div className="margin-help">
    <p><strong>Margem é a parte do preço de venda que fica como lucro</strong>, depois de pagar todos os custos. Ela não é um acréscimo sobre o custo.</p>
    <p className="margin-help-formula">Preço = custo ÷ (1 − margem{salePercent ? ' − custos sobre a venda' : ''})</p>
    {example ? <>
      <h3>{known ? 'Com os números deste produto' : 'Exemplo com custo de ' + brl(base)}</h3>
      <ul>
        <li>{brl(base)} ÷ {divisor} = <strong>{brl(example.price)}</strong></li>
        <li>Lucro: {percent(rate)} de {brl(example.price)} = <strong>{brl(example.profit)}</strong></li>
        <li>Isso é o mesmo que acrescentar {percent(example.markup)} sobre o custo.</li>
      </ul>
      {example.marginForMarkup > 0 && <div className="info">Se a ideia era <strong>acrescentar {percent(rate)} sobre o custo</strong> ({brl(base * (1 + rate / 100))}),
        use margem de <strong>{percent(example.marginForMarkup)}</strong>.</div>}
    </> : <p className="hint">A margem somada aos custos sobre a venda chega a 100%, e nenhum preço cobriria isso.</p>}
    <h3>Margem e acréscimo equivalentes</h3>
    <table className="margin-help-table">
      <thead><tr><th scope="col">Margem</th><th scope="col" className="end">Acréscimo sobre o custo</th></tr></thead>
      <tbody>{table.map(value => <tr key={value}><td>{percent(value)}</td><td className="end">{percent(value / (100 - value) * 100)}</td></tr>)}</tbody>
    </table>
    <div className="actions"><button type="button" className="btn secondary" onClick={() => close?.()}>Fechar</button></div>
  </div>;
}

/** The two parts of a line that takes pieces from stock, as the quote's estimate sends them. */
export type MixedCost = {
  produced: string; producedUnitCost: string; fromStock: string; stockUnitCost: string | null; unitCost: string; suggestedPrice: string | null;
};

/**
 * The "?" beside the suggested price of a line with pieces from stock. Those cost the product's average and the others what
 * producing them costs, so the price starts from the average of both parts, weighted by pieces.
 */
export function MixedCostHelp({ cost, symbol }: { cost: MixedCost; symbol: string }) {
  const [open, setOpen] = useState(false);
  const stock = typed(cost.fromStock) * typed(cost.stockUnitCost);
  const made = typed(cost.produced) * typed(cost.producedUnitCost);
  const pieces = typed(cost.fromStock) + typed(cost.produced);
  return <>
    <button type="button" className="icon-button help-button" aria-label="Como o custo do estoque entra no preço" onClick={() => setOpen(true)}>
      <CircleHelp size={16} aria-hidden="true" />
    </button>
    {open && <Modal title="Custo de peças do estoque e produzidas" close={() => setOpen(false)}>
      <div className="margin-help">
        <p>Parte das peças sai do estoque e parte é produzida, então cada parte entra pelo seu custo:</p>
        <ul>
          <li><strong>{cost.fromStock} {symbol} do estoque</strong> × {cost.stockUnitCost === null ? 'sem custo médio registrado' : brl(cost.stockUnitCost) + ' (custo médio)'} = {brl(stock)}</li>
          <li><strong>{cost.produced} {symbol} produzidas</strong> × {brl(cost.producedUnitCost)} (insumos, máquina e despesas) = {brl(made)}</li>
        </ul>
        <p className="margin-help-formula">Custo por peça = ({brl(stock)} + {brl(made)}) ÷ {pieces} = {brl(cost.unitCost)}</p>
        <p>O preço sugerido{cost.suggestedPrice ? ' (' + brl(cost.suggestedPrice) + ')' : ''} parte desse custo médio, somado aos custos vinculados ao produto e à margem desejada.
          Os extras, como saquinho e chaveiro, entram só nas peças produzidas.</p>
      </div>
    </Modal>}
  </>;
}
