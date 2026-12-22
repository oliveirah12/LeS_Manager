import { useEffect, useRef, useState } from 'react';
import { Plus, Trash2 } from 'lucide-react';
import { type LinkedCost, PricingBase, PricingDraft, pricingBlock, pricingDraft, PricingFields, pricingPayload, PricingView } from './pricing';
import { ProductFiles } from './product-files';
import { ProductImageField } from './product-image';
import { ProductPhotos } from './product-photos';
import { recipeCost, RecipeDraft, recipeDraft, RecipeFields, recipePath, recipePayload, RecipeView } from './recipe';
import { referenceKinds, RegistrationData } from './registrations';
import { api, Field, fields, FoldableBlock, Form, FormBlock, Loading, message, Product, type ProductLink, Select, unitOptions, useClosePanel, useData } from './ui';

export type MeasureRow = { key: number; name: string; value: string; unit: string };
export const measureRows = (product?: Product | null): MeasureRow[] => (product?.measures ?? []).map((row, key) => ({ ...row, key }));
export type LinkRow = { key: number; label: string; url: string };
export const linkRows = (product?: Product | null): LinkRow[] => (product?.links ?? []).map((row, key) => ({ key, label: row.label ?? '', url: row.url }));
/** The links to send, in the order shown. A blank label is stored as none. */
export const linksPayload = (rows: LinkRow[]): ProductLink[] => rows.map(row => ({ label: row.label.trim() || null, url: row.url.trim() }));

/** Technical part of the product payload. An empty field clears the stored value. */
export function technicalPayload(input: Record<string, string>, rows: MeasureRow[]) {
  return {
    lengthMm: input.lengthMm || null, widthMm: input.widthMm || null, heightMm: input.heightMm || null, diameterMm: input.diameterMm || null,
    purchaseUrl: input.purchaseUrl?.trim() || null,
    measures: rows.map(({ key }) => ({ name: input['measureName' + key], value: input['measureValue' + key], unit: input['measureUnit' + key] })),
  };
}

const dimensions = { lengthMm: 'Comprimento (mm)', widthMm: 'Largura (mm)', heightMm: 'Altura (mm)', diameterMm: 'Diâmetro (mm)' };
type Technical = Record<keyof typeof dimensions | 'purchaseUrl', string>;
const dimensionNames = Object.keys(dimensions) as (keyof typeof dimensions)[];
export const technicalValues = (product?: Product | null): Technical => ({
  lengthMm: product?.lengthMm ?? '', widthMm: product?.widthMm ?? '', heightMm: product?.heightMm ?? '', diameterMm: product?.diameterMm ?? '',
  purchaseUrl: product?.purchaseUrl ?? '',
});

/** What the folded block holds. Empty when there is nothing. */
export function technicalSummary(technical: Technical, rows: number, links = 0) {
  const measures = dimensionNames.filter(name => technical[name].trim()).length + rows;
  return [measures && (measures === 1 ? '1 medida' : measures + ' medidas'), technical.purchaseUrl.trim() && 'com link de compra',
    links && (links === 1 ? '1 link' : links + ' links')].filter(Boolean).join(' · ');
}

/** Reference links, such as the model's page or a tutorial. Each one may have a label. */
export function LinkFields({ rows, setRows }: { rows: LinkRow[]; setRows: (update: (rows: LinkRow[]) => LinkRow[]) => void }) {
  const change = (key: number, values: Partial<LinkRow>) => setRows(items => items.map(item => item.key === key ? { ...item, ...values } : item));
  return <>
    {rows.map((row, index) => <div className="component-row" style={{ gridTemplateColumns: 'minmax(0, 1fr) minmax(0, 2fr) auto' }} key={row.key}>
      <label>Descrição<input aria-label={'Descrição do link ' + (index + 1)} maxLength={80} placeholder="Ex.: Modelo original" value={row.label}
        onChange={event => change(row.key, { label: event.target.value })} /></label>
      <label>Endereço<input aria-label={'Endereço do link ' + (index + 1)} type="url" required placeholder="https://" value={row.url}
        onChange={event => change(row.key, { url: event.target.value })} /></label>
      <button type="button" className="icon-button" aria-label={'Remover link ' + (index + 1)}
        onClick={() => setRows(items => items.filter(item => item.key !== row.key))}><Trash2 size={18} aria-hidden="true" /></button>
    </div>)}
    {rows.length < 20 && <button type="button" className="btn secondary" style={{ alignSelf: 'flex-start' }}
      onClick={() => setRows(items => [...items, { key: Math.max(-1, ...items.map(item => item.key)) + 1, label: '', url: '' }])}>
      <Plus size={16} aria-hidden="true" />Adicionar link</button>}
  </>;
}

export function TechnicalFields({ technical, change, rows, setRows }: {
  technical: Technical; change: (values: Partial<Technical>) => void; rows: MeasureRow[]; setRows: (update: (rows: MeasureRow[]) => MeasureRow[]) => void;
}) {
  return <>
    <div className="form-grid">
      {dimensionNames.map(name => <label key={name}>{dimensions[name]}
        <input name={name} inputMode="decimal" value={technical[name]} onChange={event => change({ [name]: event.target.value })} /></label>)}
    </div>
    <label>URL de compra<input name="purchaseUrl" type="url" placeholder="https://" value={technical.purchaseUrl}
      onChange={event => change({ purchaseUrl: event.target.value })} /></label>
    {rows.map((row, index) => <div className="component-row" key={row.key}>
      <Field name={'measureName' + row.key} label={'Medida ' + (index + 1)} placeholder="Ex.: Passo da rosca" defaultValue={row.name} />
      <Field name={'measureValue' + row.key} label="Valor" inputMode="decimal" defaultValue={row.value} />
      <Field name={'measureUnit' + row.key} label="Unidade" placeholder="mm" defaultValue={row.unit} />
      <button type="button" className="icon-button" aria-label={'Remover medida ' + (index + 1)}
        onClick={() => setRows(items => items.filter(item => item.key !== row.key))}><Trash2 size={18} aria-hidden="true" /></button>
    </div>)}
    <button type="button" className="btn secondary" style={{ alignSelf: 'flex-start' }}
      onClick={() => setRows(items => [...items, { key: Math.max(-1, ...items.map(item => item.key)) + 1, name: '', value: '', unit: '' }])}>
      <Plus size={16} aria-hidden="true" />Adicionar medida</button>
  </>;
}

/**
 * One form and one save for the whole product: registry, image and files, recipe and price. New files go up first,
 * then the product goes with everything in one call, and the API saves it all or nothing.
 */
export function ProductForm({ data, product, editStock, save, changed }: {
  data: RegistrationData; product: Product | null; editStock: boolean; save: (body: unknown) => Promise<void>; changed: () => Promise<void>;
}) {
  const [measures, setMeasures] = useState(() => measureRows(product));
  const [links, setLinks] = useState(() => linkRows(product));
  const [photos, setPhotos] = useState<File[]>([]);
  const [technical, setTechnical] = useState(() => technicalValues(product));
  const [typeId, setTypeId] = useState(product?.typeId ?? data.productTypes.find(type => type.isDefault)?.id ?? '');
  const [unitId, setUnitId] = useState(product?.unit.id ?? '');
  const [image, setImage] = useState<File | null>(null);
  const [files, setFiles] = useState<File[]>([]);
  // A retry after a failed save reuses what already went up: the API keeps unlinked uploads pending for an hour.
  const sent = useRef(new Map<File, string>());
  const closePanel = useClosePanel();
  const sections = ([['product-general', 'Dados gerais'], ...(data.productTypes.find(type => type.id === typeId)?.isManufactured ? [['product-recipe', 'Ficha técnica']] : []), ['product-technical', 'Medidas e links'],
    ['product-files', 'Fotos e arquivos'], ...(editStock ? [['product-pricing', 'Formação de preço']] : [])]) as [string, string][];
  /** Scrolls to a block, opening it when it is folded. */
  function jump(anchor: string) {
    const block = document.getElementById(anchor);
    if (block instanceof HTMLDetailsElement) block.open = true;
    block?.scrollIntoView({ behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth', block: 'start' });
  }
  const manufactured = !!data.productTypes.find(type => type.id === typeId)?.isManufactured;
  const recipeView = useData<RecipeView>(manufactured ? recipePath(product?.id) : null);
  const pricingView = useData<PricingView | { options: LinkedCost[] }>(editStock ? (product ? 'stock/products/' + product.id + '/pricing' : 'stock/pricing-options') : null);
  // Each part is sent only when the person changed it, so an unrelated edit never trips on an old recipe or price.
  const [recipe, setRecipe] = useState<{ draft: RecipeDraft; changed: boolean }>();
  const [pricing, setPricing] = useState<{ draft: PricingDraft; changed: boolean }>();
  useEffect(() => {
    const view = recipeView.data;
    if (view) setRecipe(current => current ?? { draft: recipeDraft(view, data.units), changed: false });
  }, [recipeView.data]);
  useEffect(() => {
    const view = pricingView.data;
    if (view) setPricing(current => current ?? { draft: pricingDraft('id' in view ? view : undefined), changed: false });
  }, [pricingView.data]);

  const chosen = data.units.find(unit => unit.id === unitId);
  const symbol = data.units.find(unit => unit.familyId === chosen?.familyId && unit.isBase)?.symbol ?? chosen?.symbol ?? 'un';
  const saved = pricingView.data && 'id' in pricingView.data ? pricingView.data : undefined;
  const estimate = manufactured && recipeView.data && recipe && recipe.draft.rows.length + recipe.draft.colorRows.length ? recipeCost(recipeView.data, recipe.draft, data.units) : null;
  // Display only, like the price panel of a saved product: the API never stores this estimate.
  const base: PricingBase = estimate && recipe && recipeView.data ? {
    symbol, source: 'RECIPE', materialCost: estimate.material.toFixed(6), partialCost: estimate.partial, machineCost: estimate.machine?.toFixed(6) ?? null,
    printMinutes: recipe.draft.minutes || null, printer: recipeView.data.printers.find(printer => printer.id === recipe.draft.printerId) ?? null,
    baseCost: estimate.missing ? null : (estimate.material + (estimate.machine ?? 0)).toFixed(6), noEstimate: estimate.missing,
  } : {
    symbol, source: 'AVERAGE', materialCost: null, partialCost: false, machineCost: null, printMinutes: null, printer: null,
    baseCost: saved?.source === 'AVERAGE' ? saved.baseCost : null,
  };

  const fileCount = (product?.fileCount ?? 0) + files.length;
  const photoCount = (product?.photoCount ?? 0) + photos.length;
  const attachments = [(image || product?.imageFileId) && 'Com imagem', photoCount && (photoCount === 1 ? '1 foto' : photoCount + ' fotos'),
    fileCount && (fileCount === 1 ? '1 arquivo' : fileCount + ' arquivos')].filter(Boolean).join(' · ');

  async function upload(kind: 'image' | 'file', file: File) {
    const known = sent.current.get(file);
    if (known) return known;
    const body = new FormData();
    body.append('file', file);
    const stored = await api<{ id: string }>('catalog/uploads/' + kind, body);
    sent.current.set(file, stored.id);
    return stored.id;
  }

  return <Form label={product ? 'Salvar produto' : 'Cadastrar produto'} cancel="Cancelar" action={async values => {
    const input = fields(values);
    const commercial = editStock && pricing?.changed ? pricing.draft : null;
    const block = commercial && pricingBlock(commercial);
    if (block) throw new Error(block);
    const imageFileId = image ? await upload('image', image) : undefined;
    const fileIds: string[] = [];
    for (const file of files) fileIds.push(await upload('file', file));
    // Photos go up as images, so they pass the same checks as the main one.
    const photoIds: string[] = [];
    for (const photo of photos) photoIds.push(await upload('image', photo));
    await save({
      sku: input.sku, name: input.name, typeId: input.typeId, unitId: input.unitId,
      ...Object.fromEntries(referenceKinds.map(kind => [kind.field, input[kind.field] || null])),
      ...technicalPayload(input, measures), links: linksPayload(links),
      ...(imageFileId ? { imageFileId } : {}), ...(fileIds.length ? { fileIds } : {}), ...(photoIds.length ? { photoIds } : {}),
      ...(manufactured && recipe?.changed ? { recipe: recipePayload(recipe.draft) } : {}),
      ...(commercial ? { commercial: pricingPayload(commercial) } : {}),
    });
    closePanel?.();
  }}>
    <nav className="section-nav" aria-label="Seções do produto">
      {sections.map(([anchor, label]) => <button type="button" key={anchor} onClick={() => jump(anchor)}>{label}</button>)}
    </nav>
    <div className="record-page">
    <div className="record-main">
    <FormBlock title="Identificação" anchor="product-general">
      <div className="form-grid">
        <Field name="sku" label="SKU" placeholder="Ex.: CX-KRAFT-2020" defaultValue={product?.sku} />
        <Field name="name" label="Nome do produto" defaultValue={product?.name} />
      </div>
      <div className="form-grid">
        <Select name="typeId" label="Tipo" options={data.productTypes} defaultValue={typeId} onChange={setTypeId} />
        <Select name="unitId" label="Unidade" defaultValue={product?.unit.id} onChange={setUnitId}
          options={unitOptions(product?.deleteBlock ? data.units.filter(unit => unit.familyId === product.unit.familyId) : data.units)} />
      </div>
      {product?.deleteBlock && <p className="hint">Como este produto já tem histórico, só aceita unidades da mesma família.</p>}
    </FormBlock>
    <FormBlock title="Classificação" hint="Ajuda a buscar e filtrar. Nos filamentos, o grupo (material) e a cor também definem quais marcas podem substituir umas às outras.">
      <div className="form-grid">
        {referenceKinds.map(kind => <Select key={kind.id} name={kind.field} label={kind.name} required={false}
          defaultValue={product?.[kind.field] ?? undefined} options={data.references.filter(item => item.kind === kind.id)} />)}
      </div>
    </FormBlock>
    {manufactured && <FormBlock title="Ficha técnica" anchor="product-recipe">
      {message(recipeView.error)}
      {!recipeView.data || !recipe ? recipeView.loading && <Loading label="Carregando ficha técnica…" />
        : <RecipeFields view={recipeView.data} draft={recipe.draft} units={data.units} symbol={symbol} name={product?.name ?? ''}
          change={update => setRecipe(current => current && { draft: update(current.draft), changed: true })} />}
    </FormBlock>}
    <FoldableBlock title="Medidas e links" anchor="product-technical" filled={Boolean(technicalSummary(technical, measures.length, links.length))}
      summary={technicalSummary(technical, measures.length, links.length) || 'Nada informado'}>
      <TechnicalFields technical={technical} change={values => setTechnical(current => ({ ...current, ...values }))} rows={measures} setRows={setMeasures} />
      <h3>Links</h3>
      <LinkFields rows={links} setRows={setLinks} />
    </FoldableBlock>
    <FoldableBlock title="Fotos e arquivos" anchor="product-files" filled={Boolean(attachments)} summary={attachments || 'Nenhum anexo'}>
      <ProductPhotos productId={product?.id} name={product?.name ?? ''} edit={{ photos, change: setPhotos, changed }} />
      <ProductFiles productId={product?.id} edit={{ files, change: setFiles, changed }} />
    </FoldableBlock>

    {editStock && <FormBlock title="Formação de preço" anchor="product-pricing">
      {message(pricingView.error)}
      {!pricingView.data || !pricing ? pricingView.loading && <Loading label="Carregando formação de preço…" />
        : <PricingFields base={base} options={pricingView.data.options} draft={pricing.draft}
          change={update => setPricing(current => current && { draft: update(current.draft), changed: true })} />}
    </FormBlock>}
    </div>
    <aside className="record-aside">
      <ProductImageField product={product ?? undefined} name={product?.name ?? ''} pending={image} choose={setImage} changed={changed} />
    </aside>
    </div>
  </Form>;
}
