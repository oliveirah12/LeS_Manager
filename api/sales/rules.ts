export type SaleStatus = 'DRAFT' | 'DONE' | 'CANCELED';
export const saleStatusNames: Record<SaleStatus, string> = { DRAFT: 'Rascunho', DONE: 'Concluída', CANCELED: 'Cancelada' };

/** Where each action is allowed. A draft holds its pieces and may change; a concluded sale has left the stock and may only be canceled. */
const allowed = { edit: ['DRAFT'], conclude: ['DRAFT'], delete: ['DRAFT'], cancel: ['DONE'], deliver: ['DONE'] } as const satisfies Record<string, readonly SaleStatus[]>;
export type SaleAction = keyof typeof allowed;

const refusals: Record<SaleAction, string> = {
  edit: 'Só uma venda em rascunho pode ser editada.',
  conclude: 'Só uma venda em rascunho pode ser concluída.',
  delete: 'Só uma venda em rascunho pode ser excluída. Uma concluída é cancelada.',
  cancel: 'Só uma venda concluída pode ser cancelada.',
  deliver: 'Só uma venda concluída que ainda espera as peças pode ter a baixa feita.',
};
/** `orderOpen`: the order that makes the pieces has not ended. `waiting`: the sale was concluded and its pieces have not left yet. */
export type SaleProgress = { orderOpen: boolean; waiting: boolean };
const settled: SaleProgress = { orderOpen: false, waiting: false };

/** Why the action is refused in this situation, or null when it is allowed. */
export function saleBlock(status: SaleStatus, action: SaleAction, { orderOpen, waiting } = settled) {
  if (!(allowed[action] as readonly SaleStatus[]).includes(status)) return refusals[action];
  if (action === 'delete' && orderOpen) return 'Cancele antes a ordem de produção ligada a esta venda.';
  if (action === 'deliver' && !waiting) return refusals.deliver;
  if (action === 'deliver' && orderOpen) return 'As peças saem do estoque quando a ordem de produção terminar.';
  return null;
}

/** The actions the panel may offer, so the buttons follow the same rule as the API. */
export const saleActions = (status: SaleStatus, progress = settled) => (Object.keys(allowed) as SaleAction[]).filter(action => !saleBlock(status, action, progress));

/** The first product that appears twice, or null. Each product is one line of the sale. */
export function repeatedProduct(items: { productId: string }[]) {
  const seen = new Set<string>();
  for (const item of items) {
    if (seen.has(item.productId)) return item.productId;
    seen.add(item.productId);
  }
  return null;
}
