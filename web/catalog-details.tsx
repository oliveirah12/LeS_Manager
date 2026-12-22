import { ProductFiles } from './product-files';
import { ProductPhotos } from './product-photos';
import { Badge, brl, by, dateTime, Loading, message, Modal, quantity, Table, Title, useData } from './ui';

type Named = { sku: string; name: string; active: boolean; quantity: string };
/** A recipe line may have no quantity: it only says what the product uses, and the plates give the consumption. */
type RecipeLine = { sku: string; name: string; active: boolean; quantity: string | null };
type ProductDetails = {
  sku: string; name: string; active: boolean; symbol: string; type: { name: string; isInput: boolean; isManufactured: boolean };
  technical: {
    lengthMm: string | null; widthMm: string | null; heightMm: string | null; diameterMm: string | null; purchaseUrl: string | null;
    measures: { name: string; value: string; unit: string }[]; links?: { label: string | null; url: string }[];
  };
  kits: Named[];
  recipe: { wastePercent: string; inputs: { sku: string; name: string; symbol: string; quantity: string | null }[]; usedIn: RecipeLine[] } | null;
  orders: { number: number; status: 'PLANNED' | 'PRINTING'; planned: string }[] | null;
  stock: {
    quantity: string; reserved: string; available: string; currentCost: string | null; value: string; lastPurchaseCost: string | null;
    lastPurchase: { date: string | null; unitExpense: string | null; supplier: string | null; number: number | null; expenses: { title: string; amount: string; unit: string }[] };
    minStock: string | null; belowMinimum: boolean; salePrice: string | null; margin: { profit: string; percent: string } | null;
    marginPercent: string | null; suggestedPrice: string | null; belowTargetMargin: boolean; priceCost: string | null; linkedCosts: { name: string; active: boolean }[];
    lastMovement: { kind: string; quantity: string; createdAt: string } | null;
    purchases: { quantity: string; unitCost: string | null; createdAt: string }[];
    estimate: { unitCost: string; partialCost: boolean; producible: string; limiting: string } | null; estimateMissing?: boolean;
  } | null;
};
type KitDetails = {
  sku: string; name: string; active: boolean;
  components: { productId: string; sku: string; name: string; symbol: string; quantity: string; cost?: string | null; yields?: string }[];
  stock: { totalCost: string; partialCost: boolean; available: string; limiting: string | null } | null;
};
export type DetailTarget = { kind: 'products' | 'kits'; id: string; sku: string };

const movementNames: Record<string, string> = {
  INITIAL: 'Carga inicial', PURCHASE: 'Compra', OUT: 'Saída', ADJUSTMENT: 'Ajuste', KIT_OUT: 'Saída de kit', INVENTORY: 'Inventário',
  PRODUCTION_IN: 'Entrada de produção', PRODUCTION_OUT: 'Consumo de produção', PURCHASE_REVERSAL: 'Estorno de compra',
  PRODUCTION_ADJUST_IN: 'Correção de produção (entrada)', PRODUCTION_ADJUST_OUT: 'Correção de produção (saída)', PURCHASE_ADJUST_IN: 'Correção de compra (entrada)', PURCHASE_ADJUST_OUT: 'Correção de compra (saída)', SALE_OUT: 'Venda', SALE_RETURN: 'Cancelamento de venda',
};
const orderNames = { PLANNED: 'Planejada', PRINTING: 'Em impressão' };

export function CatalogDetails({ target, close }: { target: DetailTarget; close: () => void }) {
  return <Modal wide title={'Detalhes de ' + target.sku} close={close}>
    {target.kind === 'products' ? <ProductPanel id={target.id} /> : <KitPanel id={target.id} />}
  </Modal>;
}

function ProductPanel({ id }: { id: string }) {
  const { data, error, loading } = useData<ProductDetails>('catalog/products/' + id + '/details');
  if (!data) return <>{message(error)}{loading && <Loading label="Carregando detalhes…" />}</>;
  const { stock, recipe, symbol, technical } = data;
  const amount = (value: string) => quantity(value) + ' ' + symbol;
  const sizes = ([['Comprimento', technical.lengthMm], ['Largura', technical.widthMm], ['Altura', technical.heightMm], ['Diâmetro', technical.diameterMm]] as const)
    .flatMap(([label, value]) => value === null ? [] : [[label, value] as const]);
  return <div className="stack">
    <dl className="dl">
      <div><dt>Produto</dt><dd>{data.name}</dd></div>
      <div><dt>Tipo</dt><dd>{data.type.name}</dd></div>
      <div><dt>Situação</dt><dd>{data.active ? 'Ativo' : 'Inativo'}</dd></div>
      {sizes.map(([label, value]) => <div key={label}><dt>{label}</dt><dd>{quantity(value)} mm</dd></div>)}
      {technical.measures.map(row => <div key={row.name}><dt>{row.name}</dt><dd>{quantity(row.value)} {row.unit}</dd></div>)}
      {technical.purchaseUrl && <div><dt>URL de compra</dt><dd><a href={technical.purchaseUrl} target="_blank" rel="noopener noreferrer">Abrir link</a></dd></div>}
      {(technical.links ?? []).map((link, index) => <div key={index}><dt>{link.label ?? 'Link ' + (index + 1)}</dt>
        <dd><a href={link.url} target="_blank" rel="noopener noreferrer">{URL.canParse(link.url) ? new URL(link.url).hostname : link.url}</a></dd></div>)}
      {stock && <>
        <div><dt>Saldo</dt><dd>{amount(stock.quantity)}</dd></div>
        <div><dt>Reservado</dt><dd>{amount(stock.reserved)}</dd></div>
        <div><dt>Disponível</dt><dd>{amount(stock.available)}</dd></div>
        <div><dt>Estoque mínimo</dt><dd>{stock.minStock === null ? '—' : amount(stock.minStock)}{stock.belowMinimum && <> <Badge tone="warn">Abaixo</Badge></>}</dd></div>
        <div><dt>Custo médio</dt><dd>{brl(stock.currentCost)}</dd></div>
        <div><dt>Valor em estoque</dt><dd>{brl(stock.value)}</dd></div>
        <div><dt>Última compra</dt><dd>{brl(stock.lastPurchaseCost)}{stock.lastPurchase.date && ' · ' + new Date(stock.lastPurchase.date).toLocaleDateString('pt-BR', { timeZone: 'UTC' })}{stock.lastPurchase.number !== null && ' · nº ' + stock.lastPurchase.number}</dd></div>
        <div><dt>Fornecedor da última compra</dt><dd>{stock.lastPurchase.supplier ?? '—'}</dd></div>
        <div><dt>Despesa unitária da última compra</dt><dd>{brl(stock.lastPurchase.unitExpense)}{stock.lastPurchase.expenses.length > 0 && <span className="hint" style={{ display: 'block' }}>{stock.lastPurchase.expenses.map(row => row.title + ': ' + brl(row.unit) + ' / ' + symbol).join(' · ')}</span>}</dd></div>
        <div><dt>Preço de venda</dt><dd>{brl(stock.salePrice)}</dd></div>
        <div><dt>Margem</dt><dd>{stock.margin ? quantity(stock.margin.percent) + '% · ' + brl(stock.margin.profit) + ' por ' + symbol : '—'}{stock.belowTargetMargin && <> <Badge tone="warn">Abaixo da desejada</Badge></>}</dd></div>
        <div><dt>Margem desejada</dt><dd>{stock.marginPercent === null ? '—' : quantity(stock.marginPercent) + '%'}</dd></div>
        <div><dt>Custo para o preço</dt><dd>{brl(stock.priceCost)}{stock.linkedCosts.length > 0 && <span className="hint" style={{ display: 'block' }}>
          Com {stock.linkedCosts.map(cost => cost.name + (cost.active ? '' : ' (inativo)')).join(', ')}</span>}</dd></div>
        <div><dt>Preço sugerido</dt><dd>{brl(stock.suggestedPrice)}</dd></div>
        <div><dt>Última movimentação</dt><dd>{stock.lastMovement
          ? (movementNames[stock.lastMovement.kind] ?? stock.lastMovement.kind) + ' · ' + dateTime(stock.lastMovement.createdAt) : '—'}</dd></div>
      </>}
    </dl>
    {stock?.estimate && <>
      <h3>Produção estimada</h3>
      {stock.estimate.partialCost && <div className="info" role="alert">Há insumo sem custo registrado, então o custo considera apenas os demais.</div>}
      <dl className="dl">
        <div><dt>Insumos por peça, com perda</dt><dd>≈ {brl(stock.estimate.unitCost)}</dd></div>
        <div><dt>Dá para produzir</dt><dd>{quantity(stock.estimate.producible)} {symbol}</dd></div>
        <div><dt>Insumo limitante</dt><dd>{stock.estimate.limiting}</dd></div>
      </dl>
      <p className="hint">Não inclui máquina e energia, que dependem da impressora e do tempo de cada ordem.</p>
    </>}
    {stock?.estimateMissing && <p className="hint">Sem estimativa de custo: a ficha técnica tem insumo sem quantidade, e o consumo é informado em cada placa.</p>}
    {recipe && recipe.inputs.length > 0 && <>
      <h3>Ficha técnica · perda de {quantity(recipe.wastePercent)}%</h3>
      <Table responsive={false} columns={['Insumo', { label: 'Por peça', end: true }]}
        rows={recipe.inputs.map(row => [by(row.name, <Title name={row.name} code={row.sku} />),
          by(row.quantity ?? '', row.quantity === null ? <span title="Sem quantidade na ficha">—</span> : quantity(row.quantity) + ' ' + row.symbol)])} />
      {recipe.inputs.some(row => row.quantity === null) && <p className="hint">— sem quantidade: a placa informa o consumo.</p>}
    </>}
    {recipe && recipe.usedIn.length > 0 && <>
      <h3>Produtos que consomem</h3>
      <Table responsive={false} columns={['Produto', { label: 'Por peça', end: true }]}
        rows={recipe.usedIn.map(row => [by(row.name, <Title name={row.name} code={row.sku} />), by(row.quantity ?? '', row.quantity === null ? '—' : amount(row.quantity))])} />
    </>}
    {data.kits.length > 0 && <>
      <h3>Kits que usam</h3>
      <Table responsive={false} columns={['Kit', { label: 'Quantidade', end: true }]}
        rows={data.kits.map(row => [by(row.name, <Title name={row.name} code={row.sku} />), by(row.quantity, amount(row.quantity))])} />
    </>}
    {!!data.orders?.length && <>
      <h3>Ordens em andamento</h3>
      <Table responsive={false} columns={['Ordem', 'Situação', { label: 'Previsto', end: true }]}
        rows={data.orders.map(row => [by(row.number, '#' + row.number),
          by(orderNames[row.status], <Badge dot tone={row.status === 'PRINTING' ? 'info' : undefined}>{orderNames[row.status]}</Badge>), by(row.planned, amount(row.planned))])} />
    </>}
    {!!stock?.purchases.length && <>
      <h3>Últimas compras</h3>
      <Table responsive={false} columns={['Data', { label: 'Quantidade', end: true }, { label: 'Custo unitário', end: true }]}
        rows={stock.purchases.map(row => [by(Date.parse(row.createdAt), dateTime(row.createdAt)), by(row.quantity, amount(row.quantity)), by(row.unitCost, brl(row.unitCost))])} />
    </>}
    <ProductPhotos productId={id} name={data.name} />
    <ProductFiles productId={id} />
  </div>;
}

function KitPanel({ id }: { id: string }) {
  const { data, error, loading } = useData<KitDetails>('catalog/kits/' + id + '/details');
  if (!data) return <>{message(error)}{loading && <Loading label="Carregando detalhes…" />}</>;
  const { stock } = data;
  return <div className="stack">
    <dl className="dl">
      <div><dt>Kit</dt><dd>{data.name}</dd></div>
      <div><dt>Situação</dt><dd>{data.active ? 'Ativo' : 'Inativo'}</dd></div>
      {stock && <>
        <div><dt>Custo do kit</dt><dd>{brl(stock.totalCost)}</dd></div>
        <div><dt>Disponíveis</dt><dd>{quantity(stock.available)}</dd></div>
        <div><dt>Item limitante</dt><dd>{stock.limiting ?? '—'}</dd></div>
      </>}
    </dl>
    {stock?.partialCost && <div className="info" role="alert">Há componente sem custo registrado, então o custo considera apenas os demais.</div>}
    <Table responsive={false} columns={['Componente', { label: 'Quantidade', end: true },
      ...(stock ? [{ label: 'Custo', end: true }, { label: 'Rende', end: true }] : [])]}
      rows={data.components.map(row => [
        by(row.name, <Title name={row.name} code={row.sku} />), by(row.quantity, quantity(row.quantity) + ' ' + row.symbol),
        ...(stock ? [by(row.cost, brl(row.cost)), by(row.yields ?? '0', quantity(row.yields ?? '0'))] : []),
      ])} />
  </div>;
}
