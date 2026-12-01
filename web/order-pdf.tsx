import { useCallback, useState } from 'react';
import { orderReport, ReportRevision } from './order-report';
import type { Order } from './orders';
import { PdfViewer } from './pdf-viewer';
import { productionSheet } from './production-sheet';
import { api, Segmented } from './ui';

const documents = {
  sheet: { name: 'Ficha de produção', file: 'ficha-producao-', hint: 'Para a bancada. Não mostra preços, custos, despesas nem venda, mas inclui a observação da ordem.' },
  report: { name: 'Relatório completo', file: 'relatorio-ordem-', hint: 'Para a gestão. Pode mostrar preços, despesas e venda. Os custos só aparecem para quem tem acesso ao Estoque.' },
};
type Kind = keyof typeof documents;
const options = (Object.keys(documents) as Kind[]).map(id => ({ id, name: documents[id].name }));

/** Starts on the sheet, the one without values, so a report is only made on purpose. */
export function OrderPdf({ order, statusName, seeCosts, close }: { order: Order; statusName: string; seeCosts: boolean; close: () => void }) {
  const [kind, setKind] = useState<Kind>('sheet');
  const build = useCallback(async () => {
    if (kind === 'sheet') return productionSheet(order, statusName);
    const revisions = order.revision > 0 ? await api<ReportRevision[]>('production/orders/' + order.id + '/revisions') : [];
    return orderReport(order, statusName, seeCosts, revisions);
  }, [kind, order, statusName, seeCosts]);
  return <PdfViewer title={documents[kind].name + ' · ordem #' + order.number} subtitle={statusName} fileName={documents[kind].file + order.number + '.pdf'} build={build} close={close}>
    <Segmented label="Documento" options={options} value={kind} onChange={setKind} />
    <p className="hint">{documents[kind].hint}</p>
  </PdfViewer>;
}
