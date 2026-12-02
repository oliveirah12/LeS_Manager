import { useState, type ReactNode } from 'react';
import { Palette } from 'lucide-react';
import { brandName, ColorSelection } from './color-choice';
import { Badge, Modal, quantity, Select, useClosePanel } from './ui';

/** One color of a product as its block shows it: what was decided and what needs a look. */
export type ColorLine = { id: string; label: string; decided: string; warning?: string };

/** The lines of colors whose brand is picked from a list, as in the quote and the products entering an order. */
export const selectionLines = (selections: ColorSelection[]): ColorLine[] => selections.map(({ color, brand, missing }) => ({
  id: color.id, label: color.label, decided: brand ? brandName(brand) : 'Sem marca disponível',
  warning: !brand ? 'Sem marca' : missing !== null ? 'Faltam ' + quantity(String(missing)) + ' ' + color.symbol : undefined,
}));

/**
 * The colors of one product inside its block. The form shows only what was decided; the brands are picked in a panel,
 * so a product with many colors does not crowd the form. Choices apply at once, and "Concluir" only closes the panel.
 */
export function ProductColors({ product, lines, children }: { product: string; lines: ColorLine[]; children: ReactNode }) {
  const [open, setOpen] = useState(false);
  if (!lines.length) return null;
  const pending = lines.filter(line => line.warning).length;
  return <div className="product-colors">
    <div className="section-head">
      <strong>Cores{pending > 0 && <> <Badge tone="warn">{pending === 1 ? '1 pede atenção' : pending + ' pedem atenção'}</Badge></>}</strong>
      <button type="button" className="btn secondary small" aria-haspopup="dialog" onClick={() => setOpen(true)}>
        <Palette size={14} aria-hidden="true" />Escolher marcas</button>
    </div>
    <ul className="product-colors-list">
      {lines.map(line => <li key={line.id}>
        <span>{line.label}</span>
        <span className="hint">{line.decided}{line.warning && <> <Badge tone="warn">{line.warning}</Badge></>}</span>
      </li>)}
    </ul>
    {open && <Modal title={'Cores de ' + product} subtitle="As escolhas valem na hora. Concluir só fecha o painel." close={() => setOpen(false)}>
      <div className="stack">{children}<Conclude /></div>
    </Modal>}
  </div>;
}

function Conclude() {
  const close = useClosePanel();
  return <div className="actions"><button type="button" className="btn" onClick={() => close?.()}>Concluir</button></div>;
}

/**
 * Each color of a product and then its brand. The one with the most free balance comes chosen.
 * A color shared with other products of the document has one brand for all of them, and the panel says so.
 */
export function ColorBrands({ selections, chosen, choose, product, hint }: {
  selections: ColorSelection[]; chosen: Record<string, string>; choose: (colorId: string, inputId: string) => void; product: string; hint: string;
}) {
  return <>
    <p className="hint">{hint}</p>
    {selections.map(({ color, brands, brand, products, missing }) => {
      const others = products.filter(name => name !== product);
      return <div className="stack" role="group" aria-label={color.label} style={{ gap: 4 }} key={color.id}>
        <strong>{color.label}</strong>
        {others.length > 0 && <span className="hint">Também usada em {others.join(', ')}. A marca vale para todos.</span>}
        {/* The list changes with the products, and a new list starts over from the brand in use. */}
        {brand ? <Select key={brands.map(item => item.id).join()} name={'colorBrand' + color.id} label="Marca" defaultValue={brand.id}
          options={brands.map(item => ({ id: item.id, name: brandName(item) + (item.free === undefined ? '' : ' · ' + quantity(item.free) + ' ' + color.symbol + ' livres') }))}
          onChange={inputId => choose(color.id, inputId)} />
          : <p className="alert" role="alert">Nenhuma marca ativa pode atender esta cor. Cadastre ou ative uma antes de produzir.</p>}
        {brand && chosen[color.id] && chosen[color.id] !== brand.id && <span className="hint" role="status">
          A marca escolhida antes não está mais disponível. Confira a nova sugestão.</span>}
        {missing !== null && <span className="hint" role="status">
          <strong>Saldo insuficiente:</strong> faltam {quantity(String(missing))} {color.symbol}. Você pode salvar, mas a impressão só começa com saldo.</span>}
      </div>;
    })}
  </>;
}
