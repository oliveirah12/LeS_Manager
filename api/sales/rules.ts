export type SaleStatus = 'DRAFT' | 'DONE' | 'CANCELED';
export const saleStatusNames: Record<SaleStatus, string> = { DRAFT: 'Rascunho', DONE: 'Concluída', CANCELED: 'Cancelada' };

/** Where each action is allowed. A draft holds its pieces and may change; a concluded sale has left the stock and may only be canceled. */
const allowed = { edit: ['DRAFT'], conclude: ['DRAFT'], delete: ['DRAFT'], cancel: ['DONE'] } as const satisfies Record<string, readonly SaleStatus[]>;
export type SaleAction = keyof typeof allowed;

const refusals: Record<SaleAction, string> = {
  edit: 'Só uma venda em rascunho pode ser editada.',
  conclude: 'Só uma venda em rascunho pode ser concluída.',
  delete: 'Só uma venda em rascunho pode ser excluída. Uma concluída é cancelada.',
  cancel: 'Só uma venda concluída pode ser cancelada.',
};

/** Why the action is refused in this situation, or null when it is allowed. */
export function saleBlock(status: SaleStatus, action: SaleAction) {
  return (allowed[action] as readonly SaleStatus[]).includes(status) ? null : refusals[action];
}

/** The actions the panel may offer, so the buttons follow the same rule as the API. */
export const saleActions = (status: SaleStatus) => (Object.keys(allowed) as SaleAction[]).filter(action => !saleBlock(status, action));

/** The first product that appears twice, or null. Each product is one line of the sale. */
export function repeatedProduct(items: { productId: string }[]) {
  const seen = new Set<string>();
  for (const item of items) {
    if (seen.has(item.productId)) return item.productId;
    seen.add(item.productId);
  }
  return null;
}
