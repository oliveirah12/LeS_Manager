import { useState } from 'react';
import { Plus, Trash2 } from 'lucide-react';
import { ColorBrands, ProductColors, selectionLines } from './color-brands';
import { colorBrands, colorSelections } from './color-choice';
import { CustomerChoice, CustomerPicker } from './customer-picker';
import { expensesSummary, saleEstimate, saleSummary, subtractQuantities, suggestedMinutes } from './format';
import { blankLine, ExpenseLines, ExpenseRow, ExtraLines, extraPayload, extrasSummary, LineRow, ProductLines, SaleFields } from './order-sections';
import type { Quote, QuotesView } from './quote-types';
import { ConsumptionOption, PlateSource, platesFrom, platesPayload, PrintPlate, PrintPlates } from './print-plates';
import { QuoteRecipe, quoteRecipeDraft, quoteRecipePayload, RecipeEditor } from './quote-recipe';
import { QuoteSchedule } from './quote-schedule';
import { productPlates } from './slots';
import type { RecipeDraft } from './recipe-draft';
import { withDraft } from './recipe-draft';
import { withRecipeRows } from './slots';
import { MixedCostHelp } from './margin-help';
import { api, brl, Field, FoldableBlock, Form, FormBlock, quantity, today, useClosePanel } from './ui';

type DetailRow = { key: number; label: string; value: string };

/** Calendar day `days` after today in Brasília, as the API suggests it. */
function validitySuggestion(days: number) {
  const date = new Date(today() + 'T12:00:00Z');
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
}
const wholeOrNull = (text: string, label: string) => {
  if (!text.trim()) return null;
  const value = Number(text);
  if (!Number.isInteger(value) || value < 1) throw new Error('Informe ' + label + ' em números inteiros maiores que zero.');
  return value;
};
const typedNumber = (text: string | undefined) => Number((text ?? '').trim().replace(',', '.')) || 0;
/** The draft as the plates read it: a blank quantity suggests nothing. */
const draftRecipe = (draft: RecipeDraft): QuoteRecipe => ({
  inputs: draft.inputs.filter(row => row.inputId).map(row => ({ inputId: row.inputId, quantity: row.quantity.trim().replace(',', '.') || null })),
  colors: draft.colors.filter(row => row.colorInputId).map(row => ({ colorInputId: row.colorInputId, quantity: row.quantity.trim().replace(',', '.') || null })),
});
const keyAfter = (rows: { key: number }[]) => Math.max(-1, ...rows.map(row => row.key)) + 1;

/** Creates a quote or, when one is given, edits it while it is a draft or sent. */
export function QuoteForm({ view, quote, seeCosts, done }: { view: QuotesView; quote?: Quote; seeCosts: boolean; done: (text: string) => Promise<void> }) {
  const [customer, setCustomer] = useState<CustomerChoice>(() => ({
    customerId: quote?.customerId ?? null, customerName: quote?.customerName ?? '', customerContact: quote?.customerContact ?? '',
  }));
  const [rows, setRows] = useState<LineRow[]>(() => quote ? quote.items.map((item, key) => ({
    key, productId: item.productId, quantity: item.quantity, salePrice: item.salePrice, marginPercent: item.marginPercent ?? '',
    fromStock: Number(item.fromStock) > 0 ? item.fromStock : '', stockPrice: item.stockPrice ?? '',
    extras: item.extras.map((row, index) => ({ key: index, inputId: row.inputId, quantity: row.quantity })),
    expenses: item.expenses.map((row, index) => ({ key: index, title: row.title, value: row.value })),
  })) : [blankLine(0)]);
  // Edited recipes by product. Only the ones touched here are sent, so a saved recipe stays exactly as it was.
  const [recipes, setRecipes] = useState<Record<string, RecipeDraft | null>>(() =>
    Object.fromEntries((quote?.items ?? []).flatMap(item => item.recipe ? [[item.productId, quoteRecipeDraft(item.recipe)]] : [])));
  const [touched, setTouched] = useState<Set<string>>(() => new Set());
  const [brands, setBrands] = useState<Record<string, string>>(() =>
    Object.fromEntries((quote?.colors ?? []).flatMap(color => color.brand ? [[color.id, color.brand.id]] : [])));
  const [details, setDetails] = useState<DetailRow[]>(() => (quote?.details ?? []).map((row, key) => ({ key, ...row })));
  const [expenses, setExpenses] = useState<ExpenseRow[]>(() => (quote?.expenses ?? []).map((row, key) => ({ key, ...row })));
  // Without stock access the plates come without consumption, and the API keeps what each one had.
  const [plates, setPlates] = useState<PrintPlate[]>(() => platesFrom(quote?.slots));
  const [discount, setDiscount] = useState(() => quote && Number(quote.discountPercent) > 0 ? quote.discountPercent : '');
  const [paymentId, setPaymentId] = useState(quote?.paymentMethodId ?? '');
  const [fee, setFee] = useState(() => quote?.customFee ? quote.feePercent : '');
  const [notes, setNotes] = useState(quote?.notes ?? '');
  const [paymentTerms, setPaymentTerms] = useState(quote?.paymentTerms ?? '');
  const closePanel = useClosePanel();
  // A quote may keep a printer, method, product or input that has since left the active lists.
  const printers = [...view.printers, ...(quote?.slots ?? []).map(slot => slot.printer)
    .filter((printer, index, list) => !view.printers.some(row => row.id === printer.id) && list.findIndex(row => row.id === printer.id) === index)];
  const payments = quote?.paymentMethodId && !view.paymentMethods.some(row => row.id === quote.paymentMethodId)
    ? [...view.paymentMethods, { id: quote.paymentMethodId, name: quote.paymentName ?? 'Forma inativa', feePercent: quote.feePercent }] : view.paymentMethods;
  const products = [...view.products, ...(quote?.items ?? []).filter(item => !view.products.some(row => row.id === item.productId))
    .map(item => ({ id: item.productId, sku: item.sku, name: item.name, symbol: item.symbol, salePrice: item.salePrice, marginPercent: item.marginPercent, printerId: null }))];
  const known = (list: { inputId: string; sku: string; name: string; symbol: string }[]) => list
    .filter((row, index, all) => !view.inputs.some(input => input.id === row.inputId) && all.findIndex(other => other.inputId === row.inputId) === index)
    .map(row => ({ id: row.inputId, sku: row.sku, name: row.name, symbol: row.symbol }));
  const extraOptions = [...view.inputs, ...known((quote?.items ?? []).flatMap(item => item.extras))];
  const recipeInputs = [...view.inputs, ...known((quote?.items ?? []).flatMap(item => item.recipe?.inputs ?? []))];
  // The plates and the colors count only what is produced: the quantity minus the pieces from stock.
  const produced = (row: LineRow) => row.fromStock?.trim() ? subtractQuantities(row.quantity, row.fromStock) ?? row.quantity : row.quantity;
  const colored = view.products.map(product => withDraft(product, recipes[product.id]));
  const selections = colorSelections(rows.map(row => ({ ...row, quantity: produced(row) })), colored, view.colors, brands);
  const payment = payments.find(method => method.id === paymentId);
  // The customer sees one total per line: the pieces from stock at their own price, the produced ones at the line's price.
  const priced = rows.flatMap(row => {
    const stock = typedNumber(row.fromStock);
    return stock > 0 ? [{ quantity: String(stock), salePrice: row.stockPrice?.trim() || row.salePrice }, { quantity: produced(row), salePrice: row.salePrice }] : [row];
  });
  const charged = expenses.filter(row => row.charged).reduce((sum, row) => sum + typedNumber(row.value), 0);
  const sale = saleEstimate(priced, discount, fee.trim() ? fee : payment?.feePercent ?? '0', charged);
  // What a plate may consume for a product: the lines of its recipe, as edited here or as registered.
  const recipeOf = (productId: string): QuoteRecipe | undefined => recipes[productId] ? draftRecipe(recipes[productId]!) : view.products.find(item => item.id === productId)?.recipe;
  const plateProducts: PlateSource[] = rows.flatMap(row => {
    const product = products.find(item => item.id === row.productId);
    const pieces = produced(row);
    return product && pieces.trim() && typedNumber(pieces) > 0
      ? [{ id: product.id, label: product.name, quantity: pieces, printerId: product.printerId, recipe: recipeOf(product.id) }] : [];
  });
  const consumptionOptions = (productId: string): ConsumptionOption[] => {
    const recipe = recipeOf(productId);
    return [
      ...(recipe?.inputs ?? []).flatMap(row => {
        const input = recipeInputs.find(item => item.id === row.inputId);
        return input ? [{ id: 'i:' + input.id, name: input.sku + ' · ' + input.name, symbol: input.symbol }] : [];
      }),
      ...(recipe?.colors ?? []).flatMap(row => {
        const color = view.colors.find(item => item.id === row.colorInputId);
        return color ? [{ id: 'c:' + color.id, name: color.label, symbol: color.symbol }] : [];
      }),
    ];
  };
  const timeSuggestion = plates.length === 1
    ? suggestedMinutes(rows.filter(row => row.productId).map(row => ({ quantity: produced(row), printMinutes: view.products.find(item => item.id === row.productId)?.printMinutes })))
    : null;
  const changeRow = (key: number, values: Partial<LineRow>) => setRows(items => items.map(item => item.key === key ? { ...item, ...values } : item));
  const changeDetail = (key: number, values: Partial<DetailRow>) => setDetails(items => items.map(item => item.key === key ? { ...item, ...values } : item));
  if (!quote && (!view.printers.length || !view.products.length)) return <div className="info">
    {!view.printers.length ? 'Cadastre uma impressora ativa em Produção → Impressoras.' : 'Monte a ficha técnica de um produto fabricado em Cadastros → Produtos.'}
  </div>;
  return <Form label={quote ? 'Salvar alterações' : 'Criar orçamento'} cancel="Cancelar" action={async values => {
    const slots = platesPayload(seeCosts ? withRecipeRows(plates, plateProducts) : plates, plateProducts, { inputs: seeCosts });
    const text = (name: string) => String(values.get(name) ?? '');
    if (customer.customerId === null && !customer.customerName.trim()) throw new Error('Informe o nome do cliente ou escolha um cliente cadastrado.');
    await api('quotes' + (quote ? '/' + quote.id : ''), {
      customerId: customer.customerId, ...(customer.customerName.trim() ? { customerName: customer.customerName.trim() } : {}),
      customerContact: customer.customerContact.trim() || null, title: text('title'), description: text('description'),
      details: details.map(({ label, value }) => ({ label, value })),
      deliveryDays: wholeOrNull(text('deliveryDays'), 'o prazo de entrega'),
      colorBrands: colorBrands(selections), slots, validUntil: text('validUntil'), notes, paymentTerms: paymentTerms.trim() || null,
      manualExpenses: expenses.map(({ title, value, charged: bill }) => ({ title, value: value.trim().replace(',', '.'), charged: Boolean(bill) })),
      discountPercent: discount.trim() || '0', paymentMethodId: paymentId || null, feePercent: fee.trim() || null,
      items: rows.map(row => {
        const stock = row.fromStock?.trim().replace(',', '.') || '0';
        return {
          productId: row.productId, quantity: row.quantity, fromStock: stock, salePrice: row.salePrice.trim(),
          stockPrice: Number(stock) > 0 && row.stockPrice?.trim() ? row.stockPrice.trim().replace(',', '.') : null,
          extras: extraPayload(row.extras),
          expenses: (row.expenses ?? []).map(({ title, value }) => ({ title, value: value.trim().replace(',', '.') })),
          ...(seeCosts ? { marginPercent: row.marginPercent.trim() || null } : {}),
          ...(seeCosts && touched.has(row.productId) ? {
            recipe: recipes[row.productId] ? quoteRecipePayload(recipes[row.productId]!, products.find(item => item.id === row.productId)?.sku ?? '') : null,
          } : {}),
        };
      }),
    }, quote ? 'PATCH' : 'POST');
    await done(quote ? 'Orçamento atualizado.' : 'Orçamento criado.');
    closePanel?.();
  }}>
    <FormBlock title="Cliente" hint="Escolha um cliente cadastrado ou digite um cliente avulso.">
      {quote?.customerId && quote.customerActive === false && <div className="info">O cliente cadastrado deste orçamento está inativo. Ele continua neste orçamento, mas não pode ser escolhido em outros.</div>}
      <CustomerPicker value={customer} onChange={setCustomer} />
    </FormBlock>
    <FormBlock title="Pedido" hint="O título e a descrição aparecem no PDF do cliente.">
      <Field name="title" label="Título" placeholder="Estatueta decorativa" defaultValue={quote?.title} />
      <label>Descrição<textarea name="description" rows={3} maxLength={2000} defaultValue={quote?.description ?? undefined} /></label>
    </FormBlock>
    <FormBlock title="Produtos e cores">
      <ProductLines rows={rows} setRows={setRows} products={products} estimates={quote?.budget?.items} seeCosts={seeCosts} scope="este orçamento" priceRequired
        colors={(row, label) => {
          const product = colored.find(item => item.id === row.productId);
          const own = selections.filter(({ color }) => product?.colors?.some(item => item.id === color.id));
          const free = view.products.find(item => item.id === row.productId)?.free;
          const symbol = products.find(item => item.id === row.productId)?.symbol ?? '';
          const stock = typedNumber(row.fromStock);
          const estimate = quote?.budget?.items.find(item => item.productId === row.productId);
          return <>
            <div className="form-grid">
              <label>{'Do estoque (' + symbol + ')'}
                <input aria-label={'Peças do estoque de ' + label} inputMode="decimal" placeholder="0" value={row.fromStock ?? ''}
                  onChange={event => changeRow(row.key, { fromStock: event.target.value })} />
                <span className="hint">{stock > typedNumber(row.quantity) ? 'Passa da quantidade do produto.' : 'A produzir: ' + quantity(produced(row) || '0')
                  + (free !== undefined ? ' · livre no estoque: ' + quantity(free) : '')}</span>
                {free !== undefined && stock > Number(free) && <span className="hint" role="alert"><strong>Passa do saldo livre.</strong> A aprovação recusa se o saldo não cobrir as peças do estoque.</span>}</label>
              {stock > 0 && <label>Preço das peças do estoque
                <input aria-label={'Preço das peças do estoque de ' + label} inputMode="decimal" placeholder={row.salePrice || 'Mesmo preço'} value={row.stockPrice ?? ''}
                  onChange={event => changeRow(row.key, { stockPrice: event.target.value })} />
                {estimate?.suggestedStockPrice && estimate.suggestedStockPrice !== row.stockPrice && <button type="button" className="btn ghost small" style={{ alignSelf: 'flex-start' }}
                  onClick={() => changeRow(row.key, { stockPrice: estimate.suggestedStockPrice! })}>Usar sugerido: {brl(estimate.suggestedStockPrice)}</button>}
                <span className="hint">Vazio: o mesmo preço das peças produzidas. O cliente vê um preço só por item, a média das duas partes.</span></label>}
            </div>
            {estimate && Number(estimate.fromStock) > 0 && <span className="hint with-help">Custo por peça salvo: {brl(estimate.unitCost)}, média do estoque e da produção.
              <MixedCostHelp cost={estimate} symbol={symbol} /></span>}
            {plates.length > 0 && productPlates(plates, plateProducts, row.productId).length > 0 && <ul className="product-plates">
              {productPlates(plates, plateProducts, row.productId).map(plate => <li key={plate.key}>
                <strong>{plate.name}</strong> · {quantity(plate.pieces)} {symbol}{plate.mixed ? ' · com outros produtos' : ''}
                {seeCosts && plate.inputs.length > 0 && <span className="hint">{' · ' + plate.inputs.map(input => (consumptionOptions(row.productId)
                  .find(option => option.id === input.source)?.name ?? 'Insumo') + ' ' + quantity(input.quantity)).join(' · ')}</span>}
              </li>)}
            </ul>}
            <ProductColors product={label} lines={selectionLines(own)}>
              <ColorBrands selections={own} chosen={brands} product={product?.name ?? ''} choose={(colorId, inputId) => setBrands(items => ({ ...items, [colorId]: inputId }))}
                hint="A marca define o custo do orçamento e vai para a ordem quando ele é aprovado. O cliente vê só a cor." />
            </ProductColors>
            {seeCosts && <RecipeEditor product={label} draft={recipes[row.productId] ?? null} base={view.products.find(item => item.id === row.productId)?.recipe}
              wastePercent={product?.wastePercent} inputs={recipeInputs.filter(input => !rows.some(other => other.productId === input.id))} colors={view.colors}
              change={draft => { setRecipes(items => ({ ...items, [row.productId]: draft })); setTouched(items => new Set(items).add(row.productId)); }} />}
            <details className="product-extras" open={Boolean(row.extras?.length || row.expenses?.length)}>
              <summary>Extras e despesas do produto · {extrasSummary(row.extras ?? [], extraOptions)} · {expensesSummary((row.expenses ?? []).map(item => item.value))}</summary>
              <p className="hint">O que vai com as peças fora das placas, como um saquinho, e as despesas só deste produto. Entram no custo de cada peça e o cliente não vê.</p>
              <ExtraLines rows={row.extras ?? []} of={label} inputs={extraOptions} excluded={rows.map(item => item.productId)}
                setRows={update => setRows(items => items.map(item => item.key === row.key ? { ...item, extras: update(item.extras ?? []) } : item))} />
              <ExpenseLines expenses={row.expenses ?? []} of={label}
                setExpenses={update => setRows(items => items.map(item => item.key === row.key ? { ...item, expenses: update(item.expenses ?? []) } : item))} />
            </details>
          </>;
        }} />
    </FormBlock>
    <FoldableBlock title="Detalhes para o cliente" filled={details.length > 0} hint="Linhas livres da tabela do PDF, como tamanho e personalização."
      summary={details.length ? details.map(row => row.label.trim()).filter(Boolean).join(', ') || 'Em preenchimento' : 'Nenhum detalhe'}>
      {details.map((row, index) => <div className="component-row" style={{ gridTemplateColumns: 'minmax(0, 1fr) minmax(0, 2fr) auto' }} key={row.key}>
        <label>Descrição<input aria-label={'Descrição do detalhe ' + (index + 1)} required maxLength={60} value={row.label} placeholder="Tamanho"
          onChange={event => changeDetail(row.key, { label: event.target.value })} /></label>
        <label>Detalhe<input aria-label={'Detalhe ' + (index + 1)} required maxLength={300} value={row.value} placeholder="15 cm de altura"
          onChange={event => changeDetail(row.key, { value: event.target.value })} /></label>
        <button type="button" className="icon-button" aria-label={'Remover detalhe ' + (index + 1)}
          onClick={() => setDetails(items => items.filter(item => item.key !== row.key))}><Trash2 size={18} aria-hidden="true" /></button>
      </div>)}
      <button type="button" className="btn secondary" style={{ alignSelf: 'flex-start' }} disabled={details.length >= 20}
        onClick={() => setDetails(items => [...items, { key: keyAfter(items), label: '', value: '' }])}>
        <Plus size={16} aria-hidden="true" />Adicionar detalhe</button>
    </FoldableBlock>
    <FormBlock title="Placas e prazo">
      <PrintPlates products={plateProducts} plates={plates} setPlates={setPlates} printers={printers} suggestion={timeSuggestion}
        consumption={seeCosts ? { options: consumptionOptions, hint: 'O consumo de cada placa forma o custo do orçamento e vai para a ordem na aprovação. A perda da placa soma ao consumo.' } : undefined} />
      <p className="hint">As placas são agendadas na ordem de produção, depois da aprovação. No prazo de entrega, considere também acabamento, embalagem e envio.</p>
      <details className="product-extras">
        <summary>Consultar a agenda das impressoras</summary>
        <p className="hint">Só para consulta: mostra as placas das ordens já agendadas ou em impressão. O orçamento não reserva horário.</p>
        <QuoteSchedule printers={view.printers} />
      </details>
      <div className="form-grid">
        <Field name="deliveryDays" label="Prazo de entrega (dias)" inputMode="numeric" required={false} defaultValue={quote?.deliveryDays?.toString()} />
        <Field name="validUntil" label="Válido até" type="date" defaultValue={quote?.validUntil ?? validitySuggestion(view.quoteValidityDays)}
          hint={quote ? undefined : 'Sugerido pelo cadastro da empresa: ' + view.quoteValidityDays + ' dias.'} />
      </div>
    </FormBlock>
    <FoldableBlock title="Despesas gerais" filled={expenses.length > 0} summary={expensesSummary(expenses.map(row => row.value))}
      hint="As despesas de compra dos insumos entram sozinhas no custo. Adicione aqui o que for do pedido todo, como frete. Uma despesa cobrada do cliente entra no total e no PDF.">
      <ExpenseLines expenses={expenses} setExpenses={setExpenses} chargeable />
    </FoldableBlock>
    <FoldableBlock title="Pagamento e observação interna" filled={Boolean(paymentId || discount.trim() || fee.trim() || notes.trim() || paymentTerms.trim())}
      summary={saleSummary({ total: sale?.total, payment: payment?.name, discount, notes })}>
      <SaleFields discount={discount} setDiscount={setDiscount} payments={payments} paymentId={paymentId} setPaymentId={setPaymentId} fee={fee} setFee={setFee} sale={sale} />
      <label>Condições de pagamento<input name="paymentTerms" maxLength={500} placeholder="50% na aprovação e 50% na entrega" value={paymentTerms}
        onChange={event => setPaymentTerms(event.target.value)} /><span className="hint">Aparece no PDF do cliente.</span></label>
      <label>Observação interna<input name="notes" maxLength={500} placeholder="Não aparece no PDF" value={notes} onChange={event => setNotes(event.target.value)} /></label>
    </FoldableBlock>
  </Form>;
}
