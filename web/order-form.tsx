import { useEffect, useState } from 'react';
import { ColorBrands, ColorLine, ProductColors, selectionLines } from './color-brands';
import { colorBrands, colorSelections } from './color-choice';
import { expensesSummary, saleEstimate, saleSummary, suggestedMinutes } from './format';
import { blankLine, ExpenseLines, ExtraLines, ExtraRow, extraPayload, extrasSummary, LineRow, ProductLines, SaleFields } from './order-sections';
import type { Order, OrderInput, OrdersView } from './orders';
import { platesFrom, platesPayload, PrintPlate, PrintPlates } from './print-plates';
import { applyDraft, FromQuotes, noQuotes, QuoteDraft } from './quote-import';
import { QuotePicker } from './quote-picker';
import { Plus, Trash2 } from 'lucide-react';
import { api, brl, FoldableBlock, Form, FormBlock, Loading, message, quantity, Select, useClosePanel } from './ui';

type Brand = { key: number; inputId: string; planned: string };
/** The brands of one recipe color across the order, with what each one takes. */
type ColorGroup = {
  id: string; label: string; symbol: string; familyId: string; typeId: string; groupId: string | null; colorId: string;
  brands: { inputId: string; planned: number }[]; productIds: string[];
};

/** Groups the color lines of the order by color, keeping only the products still in the form. */
function colorGroups(inputs: OrderInput[], productIds: string[]) {
  const groups = new Map<string, ColorGroup>();
  for (const input of inputs) {
    for (const part of input.parts) {
      if (!part.colorInputId || !productIds.includes(part.productId)) continue;
      const color = input.colors.find(item => item.id === part.colorInputId)!;
      const group = groups.get(color.id) ?? { ...color, symbol: input.symbol, familyId: input.familyId, brands: [], productIds: [] };
      if (!group.productIds.includes(part.productId)) group.productIds.push(part.productId);
      const brand = group.brands.find(item => item.inputId === input.inputId);
      if (brand) brand.planned += Number(part.planned);
      else group.brands.push({ inputId: input.inputId, planned: Number(part.planned) });
      groups.set(color.id, group);
    }
  }
  return [...groups.values()];
}

/** The exact part of each input: what the recipe names directly, outside any color. */
function exactInputs(inputs: OrderInput[], productIds: string[]) {
  return inputs.map(input => {
    const parts = input.parts.filter(part => !part.colorInputId && productIds.includes(part.productId));
    return { ...input, planned: String(parts.reduce((sum, part) => sum + Number(part.planned), 0)), parts };
  }).filter(input => input.parts.length > 0);
}

const orderRows = (order: Order): LineRow[] => order.items.map((item, key) => ({
  key, productId: item.productId, quantity: item.planned, salePrice: item.salePrice ?? '', marginPercent: item.marginPercent ?? '',
}));

/** Creates an order or, when one is given, edits it while it is still planned. */
/**
 * `importQuotes` lets a new order come from quotes, which approves them; it needs quotes:operate too.
 * `quoteIds` brings those quotes as soon as the form opens, as the list of quotes does.
 */
export function OrderForm({ view, order, seeCosts, importQuotes = false, quoteIds, done }: {
  view: OrdersView; order?: Order; seeCosts: boolean; importQuotes?: boolean; quoteIds?: string[]; done: (text: string) => Promise<void>;
}) {
  const [rows, setRows] = useState<LineRow[]>(() => order ? orderRows(order) : [blankLine(0)]);
  const [plates, setPlates] = useState<PrintPlate[]>(() => platesFrom(order?.slots));
  const [blocked, setBlocked] = useState<Record<number, string>>({});
  const [discount, setDiscount] = useState(() => order && Number(order.sale.discountPercent) > 0 ? order.sale.discountPercent : '');
  const [paymentId, setPaymentId] = useState(order?.sale.paymentMethodId ?? '');
  const [fee, setFee] = useState(() => order?.sale.customFee ? order.sale.feePercent : '');
  const [expenses, setExpenses] = useState<{ key: number; title: string; value: string }[]>(() => (order?.expenses ?? [])
    .filter(row => row.source === 'MANUAL').map((row, key) => ({ key, title: row.title, value: row.value })));
  const [substitutes, setSubstitutes] = useState<Record<string, string>>({});
  const [typedInputs, setTypedInputs] = useState<Record<string, string>>({});
  const [typedExpenses, setTypedExpenses] = useState<Record<string, string | null>>({});
  // Only a color the person touched is sent. Its brands then replace the ones in the order.
  const [splits, setSplits] = useState<Record<string, Brand[]>>({});
  const [newBrands, setNewBrands] = useState<Record<string, string>>({});
  const [notes, setNotes] = useState(order?.notes ?? '');
  // Only new extras: once saved, they are part of the exact inputs.
  const [extras, setExtras] = useState<ExtraRow[]>([]);
  const [draft, setDraft] = useState<QuoteDraft | null>(null);
  const [fromQuotes, setFromQuotes] = useState<FromQuotes>(noQuotes);
  const [picking, setPicking] = useState(false);
  const closePanel = useClosePanel();
  /** Swaps what came from the previous quotes for the new draft, keeping what was typed by hand. */
  function bringQuotes(next: QuoteDraft | null) {
    const form = applyDraft({ rows, expenses, extras }, fromQuotes, next);
    setRows(form.rows);
    setPlates(() => form.plates);
    setBlocked(() => ({}));
    setExpenses(form.expenses);
    setExtras(form.extras);
    setFromQuotes(form.from);
    setNewBrands(items => ({ ...Object.fromEntries(Object.entries(items).filter(([id]) => !draft?.colorBrands.some(row => row.colorInputId === id))), ...form.brands }));
    if (next?.paymentMethodId) setPaymentId(next.paymentMethodId);
    if (next?.feePercent) setFee(next.feePercent);
    // The note follows the quotes until someone writes their own.
    if (!notes.trim() || notes === draft?.notes) setNotes(next?.notes ?? '');
    setDraft(next);
  }
  const [bringing, setBringing] = useState(Boolean(quoteIds?.length));
  const [bringError, setBringError] = useState<string>();
  useEffect(() => {
    if (!quoteIds?.length) return;
    let current = true;
    api<QuoteDraft>('quotes/import?' + new URLSearchParams({ ids: quoteIds.join(',') }))
      .then(next => { if (current) bringQuotes(next); })
      .catch(failure => { if (current) setBringError(failure instanceof Error ? failure.message : String(failure)); })
      .finally(() => { if (current) setBringing(false); });
    return () => { current = false; };
  }, []);
  // An order may keep a printer, method or product that has since left the active lists.
  const printers = [...view.printers, ...(order?.slots ?? []).map(slot => slot.printer)
    .filter((printer, index, list) => !view.printers.some(row => row.id === printer.id) && list.findIndex(row => row.id === printer.id) === index)];
  const payments = order?.sale.paymentMethodId && !view.paymentMethods.some(row => row.id === order.sale.paymentMethodId)
    ? [...view.paymentMethods, { id: order.sale.paymentMethodId, name: order.sale.paymentName ?? 'Forma inativa', feePercent: order.sale.feePercent }] : view.paymentMethods;
  const products = [...view.products, ...(order?.items ?? []).filter(item => !view.products.some(row => row.id === item.productId))
    .map(item => ({ id: item.productId, sku: item.sku, name: item.name, symbol: item.symbol, salePrice: item.salePrice, marginPercent: item.marginPercent }))];
  const productIds = rows.map(row => row.productId);
  const orderInputs = exactInputs(order?.inputs ?? [], productIds);
  const colors = colorGroups(order?.inputs ?? [], productIds);
  // Products entering the order choose a brand per color, starting from the one the order already uses.
  // Once someone types the split of a color, it covers these products too.
  const entering = rows.filter(row => !order?.items.some(item => item.productId === row.productId));
  const chosenBrands = { ...Object.fromEntries(colors.map(group => [group.id, group.brands[0].inputId])), ...newBrands };
  const selections = colorSelections(entering, view.products, view.colors, chosenBrands).filter(({ color }) => !splits[color.id]);
  const inputExpenses = (order?.expenses ?? []).filter(row => row.source === 'INPUT' && (order?.inputs ?? []).some(input => input.inputId === row.inputId
    && input.parts.some(part => productIds.includes(part.productId))));
  const expenseValue = (row: typeof inputExpenses[number]) => {
    const typed = typedExpenses[row.inputId!];
    return typed ?? (typed === null ? row.suggested ?? '' : row.value);
  };
  const expenseValues = [...inputExpenses.map(expenseValue), ...expenses.map(row => row.value)];
  const brandsOf = (group: ColorGroup) => splits[group.id] ?? group.brands.map((brand, key) => ({ key, inputId: brand.inputId, planned: String(brand.planned) }));
  const setBrands = (group: ColorGroup, update: (brands: Brand[]) => Brand[]) => setSplits(items => ({ ...items, [group.id]: update(items[group.id] ?? brandsOf(group)) }));
  /** The brands of a color already in the order, split by quantity. Each product keeps its share of the color. */
  const splitEditor = (group: ColorGroup) => {
    const brands = brandsOf(group);
    const options = view.inputs.filter(item => item.familyId === group.familyId && item.typeId === group.typeId
      && item.groupId === group.groupId && item.colorId === group.colorId);
    const total = brands.reduce((sum, brand) => sum + (Number(brand.planned.replace(',', '.')) || 0), 0);
    return <div className="stack" style={{ gap: 4 }} key={group.id}>
      <strong>{group.label}</strong>
      {brands.map((brand, index) => <div className="component-row" key={brand.key}>
        <Select name={'brand' + group.id + brand.key} label={'Marca ' + (index + 1)} defaultValue={brand.inputId}
          options={options.filter(item => item.id === brand.inputId || !brands.some(other => other.inputId === item.id)).map(item => ({ id: item.id, name: item.sku + ' · ' + item.name }))}
          onChange={inputId => setBrands(group, items => items.map(item => item.key === brand.key ? { ...item, inputId } : item))} />
        <label>{'Quantidade (' + group.symbol + ')'}<input aria-label={'Quantidade da marca ' + (index + 1) + ' de ' + group.label} inputMode="decimal" required value={brand.planned}
          onChange={event => setBrands(group, items => items.map(item => item.key === brand.key ? { ...item, planned: event.target.value } : item))} /></label>
        <button type="button" className="icon-button" aria-label={'Remover marca ' + (index + 1) + ' de ' + group.label} disabled={brands.length === 1}
          onClick={() => setBrands(group, items => items.filter(item => item.key !== brand.key))}><Trash2 size={18} aria-hidden="true" /></button>
      </div>)}
      <div className="section-head">
        <span className="hint">Total da cor: <strong className="num">{quantity(String(total))} {group.symbol}</strong></span>
        <button type="button" className="btn secondary small" disabled={brands.length >= options.length}
          onClick={() => setBrands(group, items => [...items, { key: Math.max(-1, ...items.map(item => item.key)) + 1, inputId: '', planned: '' }])}>
          <Plus size={16} aria-hidden="true" />Dividir com outra marca</button>
      </div>
    </div>;
  };
  const splitLine = (group: ColorGroup): ColorLine => ({
    id: group.id, label: group.label,
    decided: brandsOf(group).map(brand => (view.inputs.find(item => item.id === brand.inputId)?.sku ?? 'Escolha a marca') + ' · ' + (brand.planned.trim() || '0') + ' ' + group.symbol).join(' + '),
    warning: brandsOf(group).some(brand => !brand.inputId || !brand.planned.trim()) ? 'Incompleta' : undefined,
  });
  const payment = payments.find(method => method.id === paymentId);
  const sale = saleEstimate(rows, discount, fee.trim() ? fee : payment?.feePercent ?? '0');
  const plateProducts = rows.flatMap(row => {
    const product = products.find(item => item.id === row.productId);
    return product && row.quantity.trim() ? [{ id: product.id, label: product.name, quantity: row.quantity }] : [];
  });
  const timeSuggestion = plates.length === 1
    ? suggestedMinutes(rows.filter(row => row.productId).map(row => ({ quantity: row.quantity, printMinutes: view.products.find(item => item.id === row.productId)?.printMinutes })))
    : null;
  if (!order && (!view.printers.length || !view.products.length)) return <div className="info">
    {!view.printers.length ? 'Cadastre uma impressora ativa em Produção → Impressoras.' : 'Monte a ficha técnica de um produto fabricado em Cadastros → Produtos.'}
  </div>;
  return <Form label={order ? 'Salvar alterações' : 'Criar ordem'} cancel="Cancelar" action={async () => {
    const slots = platesPayload(plates, false, plateProducts);
    const clash = plates.map(plate => blocked[plate.key]).find(Boolean);
    if (clash) throw new Error(clash);
    // The split lives in a panel outside the form, so the browser does not check its fields.
    if (colors.some(group => splits[group.id]?.some(brand => !brand.inputId || !brand.planned.trim())))
      throw new Error('Complete a divisão das cores: cada marca precisa do insumo e da quantidade.');
    const edits = order ? {
      replacements: orderInputs.filter(input => substitutes[input.inputId] && substitutes[input.inputId] !== input.inputId)
        .map(input => ({ inputId: input.inputId, substituteId: substitutes[input.inputId] })),
      inputs: orderInputs.filter(input => typedInputs[input.inputId]?.trim()).map(input => ({ inputId: input.inputId, planned: typedInputs[input.inputId].trim() })),
      colorSplits: colors.filter(group => splits[group.id]).map(group => ({
        colorInputId: group.id, lines: splits[group.id].map(brand => ({ inputId: brand.inputId, planned: brand.planned.trim() })),
      })),
      inputExpenses: inputExpenses.filter(row => typedExpenses[row.inputId!] !== undefined).map(row => ({ inputId: row.inputId, value: typedExpenses[row.inputId!]?.trim() || null })),
    } : {};
    await api('production/orders' + (order ? '/' + order.id : ''), {
      ...edits, colorBrands: colorBrands(selections),
      slots, notes, ...(order ? {} : { quoteIds: draft?.quotes.map(quote => quote.id) ?? [] }),
      manualExpenses: expenses.map(({ title, value }) => ({ title, value })), extraInputs: extraPayload(extras),
      discountPercent: discount.trim() || '0', paymentMethodId: paymentId || null, feePercent: fee.trim() || null,
      items: rows.map(row => ({
        productId: row.productId, quantity: row.quantity,
        ...(row.salePrice.trim() ? { salePrice: row.salePrice.trim() } : seeCosts || order ? { salePrice: null } : {}),
        ...(seeCosts ? { marginPercent: row.marginPercent.trim() || null } : {}),
      })),
    }, order ? 'PATCH' : 'POST');
    await done(order ? 'Ordem atualizada.' : draft ? 'Ordem criada e ' + (draft.quotes.length === 1 ? 'orçamento aprovado.' : draft.quotes.length + ' orçamentos aprovados.') : 'Ordem criada.');
    closePanel?.();
  }}>
    {order?.linkedSale && order.linkedSale.status !== 'CANCELED' && <div className="info">{order.linkedSale.status === 'DONE'
      ? 'A venda #' + order.linkedSale.number + ' já foi concluída com estes produtos. Para mudar produtos ou quantidades, cancele antes a venda.'
      : 'A venda #' + order.linkedSale.number + ' acompanha os produtos e as quantidades desta ordem. Preço, desconto e pagamento do cliente mudam na venda.'}</div>}
    {!order && importQuotes && <FormBlock title="Orçamentos"
      hint="Traga orçamentos em rascunho ou enviados. Os itens vêm com o desconto de cada um no preço, e as placas, despesas e insumos extras vêm junto. Ao criar a ordem, eles ficam aprovados.">
      {bringing && <Loading label="Trazendo os orçamentos…" />}
      {bringError && message(bringError)}
      {draft && <ul className="quote-chosen">{draft.quotes.map(quote => <li key={quote.id}>#{quote.number} · {quote.customerName}</li>)}</ul>}
      {draft && draft.conflicts.length > 0 && <div className="info"><strong>Marcas diferentes para a mesma cor.</strong>
        <ul>{draft.conflicts.map(text => <li key={text}>{text}</li>)}</ul>Troque nas cores do produto, se precisar.</div>}
      <div><button type="button" className="btn secondary" onClick={() => setPicking(true)}>
        <Plus size={16} aria-hidden="true" />{draft ? 'Mudar orçamentos' : 'Trazer orçamentos'}</button></div>
      {picking && <QuotePicker chosen={draft?.quotes.map(quote => quote.id) ?? []} close={() => setPicking(false)} apply={bringQuotes} />}
    </FormBlock>}
    <FormBlock title="Impressora e agenda">
      <PrintPlates products={plateProducts} plates={plates} setPlates={setPlates} printers={printers} ignoreOrderId={order?.id} suggestion={timeSuggestion}
        blocked={blocked} setBlocked={setBlocked} />
    </FormBlock>
    <FormBlock title="Produtos e cores">
      <ProductLines rows={rows} setRows={setRows} products={products} estimates={order?.budget?.items} seeCosts={seeCosts} scope="esta ordem"
        colors={(row, label) => {
          const product = view.products.find(item => item.id === row.productId);
          // A product already in the order splits its colors by quantity; one entering picks a brand per color.
          const groups = colors.filter(group => group.productIds.includes(row.productId));
          const own = selections.filter(({ color }) => !groups.some(group => group.id === color.id) && product?.colors?.some(item => item.id === color.id)
            && entering.some(item => item.productId === row.productId));
          return <ProductColors product={label} lines={[...groups.map(splitLine), ...selectionLines(own)]}>
            {groups.length > 0 && <>
              <p className="hint">Escolha a marca de cada cor ou divida entre marcas. Cada produto mantém sua parte da cor.</p>
              {groups.map(group => <div key={group.id}>
                {group.productIds.length > 1 && <p className="hint">Também usada em {group.productIds.filter(id => id !== row.productId)
                  .map(id => products.find(item => item.id === id)?.name ?? id).join(', ')}. A divisão vale para a cor toda na ordem.</p>}
                {splitEditor(group)}
              </div>)}
            </>}
            {own.length > 0 && <ColorBrands selections={own} chosen={chosenBrands} product={product?.name ?? ''}
              choose={(colorId, inputId) => setNewBrands(items => ({ ...items, [colorId]: inputId }))}
              hint={'A marca com mais saldo livre já vem escolhida. ' + (order ? 'Nas cores que já estão na ordem, a sugestão é a marca em uso.'
                : 'Para dividir uma cor entre marcas, edite a ordem planejada.')} />}
          </ProductColors>;
        }} />
    </FormBlock>
    {orderInputs.length > 0 && <FormBlock title="Insumos exatos">
      <p className="hint">Troque por outro insumo da mesma família ou ajuste o total. Produtos novos usam a ficha técnica ao salvar.</p>
      {orderInputs.map(input => {
        const options = view.inputs.filter(item => item.familyId === input.familyId && item.id !== input.inputId && !rows.some(row => row.productId === item.id));
        return <div className="form-grid" key={input.inputId}>
          <Select name={'substitute' + input.inputId} label={'Insumo ' + input.sku} required={false} placeholder={input.sku + ' · manter'}
            options={options.map(item => ({ id: item.id, name: item.sku + ' · ' + item.name }))}
            onChange={value => setSubstitutes(items => ({ ...items, [input.inputId]: value }))} />
          <label>{'Total (' + input.symbol + ')'}<input aria-label={'Total de ' + input.sku} inputMode="decimal" placeholder={quantity(input.planned)} value={typedInputs[input.inputId] ?? ''}
            onChange={event => setTypedInputs(items => ({ ...items, [input.inputId]: event.target.value }))} />
            <span className="hint">{input.replaces.length ? 'Substitui ' + input.replaces.join(', ') + '. ' : ''}Vazio: mantém a proporção.</span></label>
        </div>;
      })}
    </FormBlock>}
    <FoldableBlock title="Insumos extras" filled={extras.length > 0} summary={extrasSummary(extras, view.inputs)}
      hint={'O que vai na peça sem estar na ficha técnica, como um saquinho. Cada um é dividido entre os produtos e reserva estoque ao iniciar.'
        + (order ? ' Depois de salvo, entra em Insumos exatos, somado ao que o produto já usa.' : '')}>
      <ExtraLines rows={extras} setRows={setExtras} inputs={view.inputs} productIds={rows.map(row => row.productId)} />
    </FoldableBlock>
    <FoldableBlock title="Despesas" filled={expenseValues.length > 0} summary={expensesSummary(expenseValues)}
      hint="As despesas de compra dos insumos entram sozinhas, pelo consumo. Adicione aqui o que for só desta ordem.">
      {inputExpenses.map(row => {
        const typed = typedExpenses[row.inputId!];
        return <label key={row.id}>{row.title}
          <input aria-label={row.title} inputMode="decimal" value={expenseValue(row)}
            onChange={event => setTypedExpenses(items => ({ ...items, [row.inputId!]: event.target.value }))} />
          {row.edited && typed !== null && <button type="button" className="btn ghost small" style={{ alignSelf: 'flex-start' }}
            onClick={() => setTypedExpenses(items => ({ ...items, [row.inputId!]: null }))}>Usar sugestão: {brl(row.suggested)}</button>}
        </label>;
      })}
      <ExpenseLines expenses={expenses} setExpenses={setExpenses} />
    </FoldableBlock>
    <FoldableBlock title="Venda e observação" filled={Boolean(paymentId || discount.trim() || fee.trim() || notes.trim())}
      summary={saleSummary({ total: sale?.total, payment: payment?.name, discount, notes })}>
      <SaleFields discount={discount} setDiscount={setDiscount} payments={payments} paymentId={paymentId} setPaymentId={setPaymentId} fee={fee} setFee={setFee} sale={sale} />
      <label>Observação<input name="notes" placeholder="Pedido, cliente ou lote" value={notes} onChange={event => setNotes(event.target.value)} /></label>
    </FoldableBlock>
  </Form>;
}
