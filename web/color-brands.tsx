import { brandName, ColorSelection } from './color-choice';
import { quantity, Select } from './ui';

/** Each color of the products and then its brand. The one with the most free balance comes chosen. */
export function ColorBrands({ selections, chosen, choose, title = 'Cores e marcas', hint }: {
  selections: ColorSelection[]; chosen: Record<string, string>; choose: (colorId: string, inputId: string) => void; title?: string; hint: string;
}) {
  if (!selections.length) return null;
  return <>
    <h3>{title}</h3>
    <p className="hint">{hint}</p>
    {selections.map(({ color, brands, brand, products, missing }) => <div className="stack" role="group" aria-label={color.label} style={{ gap: 4 }} key={color.id}>
      <strong>{color.label}</strong>
      <span className="hint">{products.join(', ')}</span>
      {/* The list changes with the products, and a new list starts over from the brand in use. */}
      {brand ? <Select key={brands.map(item => item.id).join()} name={'colorBrand' + color.id} label="Marca" defaultValue={brand.id}
        options={brands.map(item => ({ id: item.id, name: brandName(item) + (item.free === undefined ? '' : ' · ' + quantity(item.free) + ' ' + color.symbol + ' livres') }))}
        onChange={inputId => choose(color.id, inputId)} />
        : <p className="alert" role="alert">Nenhuma marca ativa pode atender esta cor. Cadastre ou ative uma antes de produzir.</p>}
      {brand && chosen[color.id] && chosen[color.id] !== brand.id && <span className="hint" role="status">
        A marca escolhida antes não está mais disponível. Confira a nova sugestão.</span>}
      {missing !== null && <span className="hint" role="status">
        <strong>Saldo insuficiente:</strong> faltam {quantity(String(missing))} {color.symbol}. Você pode salvar, mas a impressão só começa com saldo.</span>}
    </div>)}
  </>;
}
