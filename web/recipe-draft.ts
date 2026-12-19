import type { ColoredProduct } from './color-choice';

/** One line of a recipe edited in the quote, per piece and before waste. */
export type InputLine = { key: number; inputId: string; quantity: string };
export type ColorLine = { key: number; colorInputId: string; quantity: string };
export type RecipeDraft = { inputs: InputLine[]; colors: ColorLine[] };
/** A recipe as the API sends it: the registered one of a product, or the one edited in a quote. */
export type RecipeLines = { inputs: { inputId: string; quantity: string }[]; colors: { colorInputId: string; quantity: string }[] };

export const recipeDraft = (recipe: RecipeLines): RecipeDraft => ({
  inputs: recipe.inputs.map((row, key) => ({ key, inputId: row.inputId, quantity: row.quantity })),
  colors: recipe.colors.map((row, key) => ({ key, colorInputId: row.colorInputId, quantity: row.quantity })),
});

/** What the API receives. A blank line is an error the person sees, never a line silently dropped. */
export function recipePayload(draft: RecipeDraft, sku: string) {
  if (!draft.inputs.length && !draft.colors.length) throw new Error('A ficha personalizada de ' + sku + ' precisa de pelo menos um insumo ou uma cor.');
  if ([...draft.inputs.map(row => row.inputId), ...draft.colors.map(row => row.colorInputId)].some(id => !id)) throw new Error('Escolha o insumo ou a cor de cada linha da ficha de ' + sku + '.');
  const amount = (text: string) => {
    const value = text.trim().replace(',', '.');
    if (!(Number(value) > 0)) throw new Error('Informe quantidades maiores que zero na ficha de ' + sku + '.');
    return value;
  };
  return {
    inputs: draft.inputs.map(row => ({ inputId: row.inputId, quantity: amount(row.quantity) })),
    colors: draft.colors.map(row => ({ colorInputId: row.colorInputId, quantity: amount(row.quantity) })),
  };
}

/** The product as the brand choice sees it: an edited recipe replaces its exact inputs and colors, waste included in what a piece needs. */
export function withDraft<P extends ColoredProduct & { wastePercent?: string }>(product: P, draft: RecipeDraft | null | undefined): P {
  if (!draft) return product;
  const factor = 1 + Number(product.wastePercent ?? 0) / 100;
  return {
    ...product, exactInputIds: draft.inputs.map(row => row.inputId),
    colors: draft.colors.map(row => ({ id: row.colorInputId, needed: String(Number(row.quantity.replace(',', '.')) * factor) })),
  };
}
