import { Plus, RotateCcw, Trash2 } from 'lucide-react';
import type { ColorChoice } from './color-choice';
import type { ColorLine, InputLine, RecipeDraft } from './recipe-draft';
import { Select } from './ui';

type InputOption = { id: string; sku: string; name: string; symbol: string };
/** A recipe as the API sends it. A line without quantity only names what the plates may consume. */
export type QuoteRecipe = { inputs: { inputId: string; quantity: string | null }[]; colors: { colorInputId: string; quantity: string | null }[] };

/** The editable copy of a recipe. A line without quantity stays blank. */
export const quoteRecipeDraft = (recipe: QuoteRecipe): RecipeDraft => ({
  inputs: recipe.inputs.map((row, key) => ({ key, inputId: row.inputId, quantity: row.quantity ?? '' })),
  colors: recipe.colors.map((row, key) => ({ key, colorInputId: row.colorInputId, quantity: row.quantity ?? '' })),
});

/** What the API receives. A blank quantity is sent as none; a line without its input or color is an error the person sees. */
export function quoteRecipePayload(draft: RecipeDraft, sku: string) {
  if (!draft.inputs.length && !draft.colors.length) throw new Error('A ficha personalizada de ' + sku + ' precisa de pelo menos um insumo ou uma cor.');
  if ([...draft.inputs.map(row => row.inputId), ...draft.colors.map(row => row.colorInputId)].some(id => !id)) throw new Error('Escolha o insumo ou a cor de cada linha da ficha de ' + sku + '.');
  const amount = (text: string) => {
    const value = text.trim().replace(',', '.');
    if (!value) return null;
    if (!/^\d+(\.\d{1,12})?$/.test(value)) throw new Error('Informe quantidades válidas na ficha de ' + sku + '.');
    return value;
  };
  return {
    inputs: draft.inputs.map(row => ({ inputId: row.inputId, quantity: amount(row.quantity) })),
    colors: draft.colors.map(row => ({ colorInputId: row.colorInputId, quantity: amount(row.quantity) })),
  };
}

/**
 * The recipe of one product for this quote only. It starts from the registered recipe and stays as edited, even if the
 * catalog changes later. Bags and other extras shared by the products stay in their own block.
 */
export function RecipeEditor({ product, draft, base, inputs, colors, wastePercent, change }: {
  product: string; draft: RecipeDraft | null; base: QuoteRecipe | undefined; inputs: InputOption[]; colors: ColorChoice[]; wastePercent?: string;
  change: (draft: RecipeDraft | null) => void;
}) {
  if (!draft) return <button type="button" className="btn ghost small" style={{ alignSelf: 'flex-start' }} disabled={!base}
    onClick={() => base && change(quoteRecipeDraft(base))}>Personalizar ficha</button>;
  const next = (rows: { key: number }[]) => Math.max(-1, ...rows.map(row => row.key)) + 1;
  const setInput = (key: number, values: Partial<InputLine>) => change({ ...draft, inputs: draft.inputs.map(row => row.key === key ? { ...row, ...values } : row) });
  const setColor = (key: number, values: Partial<ColorLine>) => change({ ...draft, colors: draft.colors.map(row => row.key === key ? { ...row, ...values } : row) });
  const symbolOf = (inputId: string) => inputs.find(row => row.id === inputId)?.symbol ?? '';
  return <div className="stack recipe-editor" role="group" aria-label={'Ficha personalizada de ' + product}>
    <div className="recipe-editor-head">
      <strong>Ficha personalizada</strong>
      <button type="button" className="btn ghost small" onClick={() => change(null)}><RotateCcw size={14} aria-hidden="true" />Voltar à ficha do cadastro</button>
    </div>
    <p className="hint">Quantidades por peça, antes da perda{Number(wastePercent) > 0 ? ' de ' + wastePercent + '%' : ''}, só para sugerir o consumo das placas. Sem quantidade, a linha só diz o que as placas podem consumir. Vale só para este orçamento.</p>
    {draft.inputs.map((row, index) => <div className="component-row" style={{ gridTemplateColumns: 'minmax(0, 2fr) minmax(0, 1fr) auto' }} key={'i' + row.key}>
      <Select name={'recipeInput' + row.key} label={'Insumo ' + (index + 1)} defaultValue={row.inputId} placeholder="Escolha o insumo"
        options={inputs.filter(item => item.id === row.inputId || !draft.inputs.some(other => other.inputId === item.id)).map(item => ({ id: item.id, name: item.sku + ' · ' + item.name }))}
        onChange={inputId => setInput(row.key, { inputId })} />
      <label>{'Por peça' + (symbolOf(row.inputId) ? ' (' + symbolOf(row.inputId) + ')' : '')}
        <input aria-label={'Quantidade do insumo ' + (index + 1)} inputMode="decimal" placeholder="Opcional" value={row.quantity} onChange={event => setInput(row.key, { quantity: event.target.value })} /></label>
      <button type="button" className="icon-button" aria-label={'Remover insumo ' + (index + 1)}
        onClick={() => change({ ...draft, inputs: draft.inputs.filter(item => item.key !== row.key) })}><Trash2 size={18} aria-hidden="true" /></button>
    </div>)}
    {draft.colors.map((row, index) => {
      const color = colors.find(item => item.id === row.colorInputId);
      return <div className="component-row" style={{ gridTemplateColumns: 'minmax(0, 2fr) minmax(0, 1fr) auto' }} key={'c' + row.key}>
        <Select name={'recipeColor' + row.key} label={'Cor ' + (index + 1)} defaultValue={row.colorInputId} placeholder="Escolha a cor"
          options={colors.filter(item => item.id === row.colorInputId || !draft.colors.some(other => other.colorInputId === item.id)).map(item => ({ id: item.id, name: item.label }))}
          onChange={colorInputId => setColor(row.key, { colorInputId })} />
        <label>{'Por peça' + (color?.symbol ? ' (' + color.symbol + ')' : '')}
          <input aria-label={'Quantidade da cor ' + (index + 1)} inputMode="decimal" placeholder="Opcional" value={row.quantity} onChange={event => setColor(row.key, { quantity: event.target.value })} /></label>
        <button type="button" className="icon-button" aria-label={'Remover cor ' + (index + 1)}
          onClick={() => change({ ...draft, colors: draft.colors.filter(item => item.key !== row.key) })}><Trash2 size={18} aria-hidden="true" /></button>
      </div>;
    })}
    <div className="actions" style={{ justifyContent: 'flex-start' }}>
      <button type="button" className="btn secondary small" onClick={() => change({ ...draft, inputs: [...draft.inputs, { key: next(draft.inputs), inputId: '', quantity: '' }] })}>
        <Plus size={14} aria-hidden="true" />Adicionar insumo</button>
      <button type="button" className="btn secondary small" onClick={() => change({ ...draft, colors: [...draft.colors, { key: next(draft.colors), colorInputId: '', quantity: '' }] })}>
        <Plus size={14} aria-hidden="true" />Adicionar cor</button>
    </div>
  </div>;
}
