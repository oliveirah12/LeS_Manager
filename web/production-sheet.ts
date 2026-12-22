import { brandName } from './color-choice';
import { duration, quantity } from './format';
import type { Order, OrderInput, OrderItem } from './orders';
import type { Report, ReportSection } from './pdf';

/**
 * Only what the workbench needs. The function picks each field by name and the type has no price, cost, expense or sale,
 * so a sheet left by the printer shows no value, whoever printed it.
 */
export type SheetOrder = Pick<Order, 'number' | 'notes' | 'plannedStart' | 'expectedEnd' | 'estimatedMinutes' | 'startedAt' | 'finishedAt'> & {
  printer: Pick<Order['printer'], 'name'>;
  items: Pick<OrderItem, 'sku' | 'name' | 'symbol' | 'planned' | 'good' | 'lost'>[];
  inputs: Pick<OrderInput, 'sku' | 'name' | 'brand' | 'symbol' | 'planned' | 'used' | 'replaces' | 'colors'>[];
};

const when = (value: string | Date) => new Date(value).toLocaleString('pt-BR', { dateStyle: 'short', timeStyle: 'short' });
/** What is already recorded, or an empty cell to fill in by hand. */
const recorded = (value: string | null, symbol: string) => value === null ? '' : quantity(value) + ' ' + symbol;

/** Each input has one line with all the order takes of it, so what is written by hand matches what the conclusion asks for. */
export function productionSheet(order: SheetOrder, statusName: string, now = new Date()): Report {
  const colorOf = (input: SheetOrder['inputs'][number]) => input.colors.map(color => color.label).join(', ');
  const colored = order.inputs.filter(input => input.colors.length)
    .sort((a, b) => colorOf(a).localeCompare(colorOf(b), 'pt-BR') || a.sku.localeCompare(b.sku, 'pt-BR'));
  const others = order.inputs.filter(input => !input.colors.length);
  const amounts = (input: SheetOrder['inputs'][number]) => [quantity(input.planned) + ' ' + input.symbol, recorded(input.used, input.symbol)];
  const sections: ReportSection[] = [{
    heading: 'Impressora e horários',
    fields: [
      ['Impressora', order.printer.name], ['Tempo estimado', duration(order.estimatedMinutes)],
      ['Início previsto', order.plannedStart ? when(order.plannedStart) : 'A agendar'], ['Término previsto', order.expectedEnd ? when(order.expectedEnd) : '—'],
      ...(order.startedAt ? [['Início real', when(order.startedAt)] as [string, string]] : []),
      ...(order.finishedAt ? [['Encerrada em', when(order.finishedAt)] as [string, string]] : []),
    ],
  }];
  if (order.notes) sections.push({ heading: 'Observação', notes: [order.notes] });
  sections.push({
    heading: 'Produtos',
    table: {
      writable: true,
      columns: [{ label: 'Produto', weight: 3.4 }, { label: 'Quantidade', end: true, weight: 1.2 }, { label: 'Peças boas', end: true, weight: 1.2 }, { label: 'Peças perdidas', end: true, weight: 1.3 }],
      rows: order.items.map(item => [
        item.name + ' (' + item.sku + ')', quantity(item.planned) + ' ' + item.symbol, recorded(item.good, item.symbol), recorded(item.lost, item.symbol),
      ]),
    },
  });
  if (colored.length) sections.push({
    heading: 'Cores e marcas',
    table: {
      writable: true,
      columns: [{ label: 'Cor', weight: 2 }, { label: 'Marca', weight: 2.6 }, { label: 'Previsto', end: true, weight: 1.2 }, { label: 'Consumo real', end: true, weight: 1.3 }],
      rows: colored.map(input => [colorOf(input), brandName(input), ...amounts(input)]),
    },
  });
  if (others.length) sections.push({
    heading: colored.length ? 'Outros insumos' : 'Insumos',
    table: {
      writable: true,
      columns: [{ label: 'Insumo', weight: 4.6 }, { label: 'Previsto', end: true, weight: 1.2 }, { label: 'Consumo real', end: true, weight: 1.3 }],
      rows: others.map(input => [brandName(input) + (input.replaces.length ? ' · substitui ' + input.replaces.join(', ') : ''), ...amounts(input)]),
    },
  });
  return { title: 'Ficha de produção #' + order.number, status: statusName, generated: 'Gerada em ' + when(now), sections };
}
