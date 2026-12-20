import { createContext, useContext } from 'react';

/** A quote, a sale and an order point at each other. Each link opens the other screen searching for the number. */
const targets = {
  quote: { label: 'Orçamento', href: (number: number) => '#/orcamentos?busca=' + number },
  sale: { label: 'Venda', href: (number: number) => '#/vendas?busca=' + number },
  // The orders screen opens on the work in progress, so the link asks for every status.
  order: { label: 'Ordem', href: (number: number) => '#/producao/ordens?busca=' + number + '&filtro.status=PLANNED,PRINTING,DONE,CANCELED' },
};
export type RecordKind = keyof typeof targets;

/** The kinds whose screen this profile opens. The others show only the number. */
export const OpenRecords = createContext<readonly RecordKind[]>([]);

export function RecordLink({ kind, number }: { kind: RecordKind; number: number }) {
  const name = targets[kind].label + ' #' + number;
  return useContext(OpenRecords).includes(kind) ? <a href={targets[kind].href(number)}>{name}</a> : <>{name}</>;
}
