import { Plus, RotateCcw, Trash2 } from 'lucide-react';
import type { ColorChoice } from './color-choice';
import { ColorLine, InputLine, RecipeDraft, recipeDraft, RecipeLines } from './recipe-draft';
import { Select } from './ui';

type InputOption = { id: string; sku: string; name: string; symbol: string };

/**
 * The recipe of one product for this quote only. It starts from the registered recipe and stays as edited, even if the
 * catalog changes later. Bags and other extras shared by the products stay in their own block.
 */
export function RecipeEditor({ product, draft, base, inputs, colors, wastePercent, change }: {
  product: string; draft: RecipeDraft | null; base: RecipeLines | undefined; inputs: InputOption[]; colors: ColorChoice[]; wastePercent?: string;
  change: (draft: RecipeDraft | null) => void;
}) {
  if (!draft) return <button type="button" className="btn ghost small" style={{ alignSelf: 'flex-start' }} disabled={!base}
    onClick={() => base && change(recipeDraft(base))}>Personalizar ficha</button>;
  const next = (rows: { key: number }[]) => Math.max(-1, ...rows.map(row => row.key)) + 1;
  const setInput = (key: number, values: Partial<InputLine>) => change({ ...draft, inputs: draft.inputs.map(row => row.key === key ? { ...row, ...values } : row) });
  const setColor = (key: number, values: Partial<ColorLine>) => change({ ...draft, colors: draft.colors.map(row => row.key === key ? { ...row, ...values } : row) });
  const symbolOf = (inputId: string) => inputs.find(row => row.id === inputId)?.symbol ?? '';
  return <div className="stack recipe-editor" role="group" aria-label={'Ficha personalizada de ' + product}>
    <div className="recipe-editor-head">
      <strong>Ficha personalizada</strong>
      <button type="button" className="btn ghost small" onClick={() => change(null)}><RotateCcw size={14} aria-hidden="true" />Voltar à ficha do cadastro</button>
    </div>
    <p className="hint">Quantidades por peça, antes da perda{Number(wastePercent) > 0 ? ' de ' + wastePercent + '%' : ''}. Vale só para este orçamento e vai para a ordem na aprovação.</p>
    {draft.inputs.map((row, index) => <div className="component-row" style={{ gridTemplateColumns: 'minmax(0, 2fr) minmax(0, 1fr) auto' }} key={'i' + row.key}>
      <Select name={'recipeInput' + row.key} label={'Insumo ' + (index + 1)} defaultValue={row.inputId} placeholder="Escolha o insumo"
        options={inputs.filter(item => item.id === row.inputId || !draft.inputs.some(other => other.inputId === item.id)).map(item => ({ id: item.id, name: item.sku + ' · ' + item.name }))}
        onChange={inputId => setInput(row.key, { inputId })} />
      <label>{'Por peça' + (symbolOf(row.inputId) ? ' (' + symbolOf(row.inputId) + ')' : '')}
        <input aria-label={'Quantidade do insumo ' + (index + 1)} inputMode="decimal" required value={row.quantity} onChange={event => setInput(row.key, { quantity: event.target.value })} /></label>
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
          <input aria-label={'Quantidade da cor ' + (index + 1)} inputMode="decimal" required value={row.quantity} onChange={event => setColor(row.key, { quantity: event.target.value })} /></label>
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
