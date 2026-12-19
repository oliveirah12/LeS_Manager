import { useState } from 'react';
import { Plus, Trash2 } from 'lucide-react';
import { ColorBrands, ProductColors, selectionLines } from './color-brands';
import { colorBrands, colorSelections } from './color-choice';
import { expensesSummary, saleEstimate, saleSummary, subtractQuantities, suggestedMinutes } from './format';
import { blankLine, ExpenseLines, ExpenseRow, ExtraLines, ExtraRow, extraPayload, extrasSummary, LineRow, ProductLines, SaleFields } from './order-sections';
import type { Quote, QuotesView } from './quote-types';
import { platesFrom, platesPayload, PrintPlate, PrintPlates } from './print-plates';
import { RecipeEditor } from './quote-recipe';
import { RecipeDraft, recipeDraft, recipePayload, withDraft } from './recipe-draft';
import { MixedCostHelp } from './margin-help';
import { api, brl, dateTime, Field, FoldableBlock, Form, FormBlock, quantity, Select, today, useClosePanel } from './ui';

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

/** Creates a quote or, when one is given, edits it while it is a draft or sent. */
export function QuoteForm({ view, quote, seeCosts, done }: { view: QuotesView; quote?: Quote; seeCosts: boolean; done: (text: string) => Promise<void> }) {
  const [rows, setRows] = useState<LineRow[]>(() => quote ? quote.items.map((item, key) => ({
    key, productId: item.productId, quantity: item.quantity, salePrice: item.salePrice, marginPercent: item.marginPercent ?? '',
    fromStock: Number(item.fromStock) > 0 ? item.fromStock : '',
  })) : [blankLine(0)]);
  // Edited recipes by product. Only the ones touched here are sent, so a saved recipe stays exactly as it was.
  const [recipes, setRecipes] = useState<Record<string, RecipeDraft | null>>(() =>
    Object.fromEntries((quote?.items ?? []).flatMap(item => item.recipe ? [[item.productId, recipeDraft(item.recipe)]] : [])));
  const [touched, setTouched] = useState<Set<string>>(() => new Set());
  const [brands, setBrands] = useState<Record<string, string>>(() =>
    Object.fromEntries((quote?.colors ?? []).flatMap(color => color.brand ? [[color.id, color.brand.id]] : [])));
  const [details, setDetails] = useState<DetailRow[]>(() => (quote?.details ?? []).map((row, key) => ({ key, ...row })));
  const [expenses, setExpenses] = useState<ExpenseRow[]>(() => (quote?.expenses ?? []).map((row, key) => ({ key, ...row })));
  const [extras, setExtras] = useState<ExtraRow[]>(() => (quote?.extraInputs ?? []).map((row, key) => ({ key, inputId: row.inputId, quantity: row.quantity, allocation: row.allocation })));
  // An extra that has since become inactive stays on the quote that already had it.
  const extraOptions = [...view.inputs, ...(quote?.extraInputs ?? []).filter(row => !view.inputs.some(item => item.id === row.inputId))
    .map(row => ({ id: row.inputId, sku: row.sku, name: row.name, symbol: row.symbol }))];
  const [plates, setPlates] = useState<PrintPlate[]>(() => platesFrom(quote?.slots));
  const [blocked, setBlocked] = useState<Record<number, string>>({});
  const [discount, setDiscount] = useState(() => quote && Number(quote.discountPercent) > 0 ? quote.discountPercent : '');
  const [paymentId, setPaymentId] = useState(quote?.paymentMethodId ?? '');
  const [fee, setFee] = useState(() => quote?.customFee ? quote.feePercent : '');
  const [notes, setNotes] = useState(quote?.notes ?? '');
  const closePanel = useClosePanel();
  // A quote may keep a printer, method or product that has since left the active lists.
  const printers = [...view.printers, ...(quote?.slots ?? []).map(slot => slot.printer)
    .filter((printer, index, list) => !view.printers.some(row => row.id === printer.id) && list.findIndex(row => row.id === printer.id) === index)];
  const payments = quote?.paymentMethodId && !view.paymentMethods.some(row => row.id === quote.paymentMethodId)
    ? [...view.paymentMethods, { id: quote.paymentMethodId, name: quote.paymentName ?? 'Forma inativa', feePercent: quote.feePercent }] : view.paymentMethods;
  const products = [...view.products, ...(quote?.items ?? []).filter(item => !view.products.some(row => row.id === item.productId))
    .map(item => ({ id: item.productId, sku: item.sku, name: item.name, symbol: item.symbol, salePrice: item.salePrice, marginPercent: item.marginPercent }))];
  // The plates and the colors count only what is produced: the quantity minus the pieces from stock.
  const produced = (row: typeof rows[number]) => row.fromStock?.trim() ? subtractQuantities(row.quantity, row.fromStock) ?? row.quantity : row.quantity;
  const colored = view.products.map(product => withDraft(product, recipes[product.id]));
  const selections = colorSelections(rows.map(row => ({ ...row, quantity: produced(row) })), colored, view.colors, brands);
  // Frozen lines may name an input that has since left the active list.
  const recipeInputs = [...view.inputs, ...(quote?.items ?? []).flatMap(item => item.recipe?.inputs ?? [])
    .filter((row, index, list) => !view.inputs.some(input => input.id === row.inputId) && list.findIndex(other => other.inputId === row.inputId) === index)
    .map(row => ({ id: row.inputId, sku: row.sku, name: row.name, symbol: row.symbol }))];
  const payment = payments.find(method => method.id === paymentId);
  const sale = saleEstimate(rows, discount, fee.trim() ? fee : payment?.feePercent ?? '0');
  const plateProducts = rows.flatMap(row => {
    const product = products.find(item => item.id === row.productId);
    const quantity = produced(row);
    return product && quantity.trim() && Number(quantity.replace(',', '.')) > 0 ? [{ id: product.id, label: product.name, quantity }] : [];
  });
  const timeSuggestion = plates.length === 1
    ? suggestedMinutes(rows.filter(row => row.productId).map(row => ({ quantity: produced(row), printMinutes: view.products.find(item => item.id === row.productId)?.printMinutes })))
    : null;
  const changeDetail = (key: number, values: Partial<DetailRow>) => setDetails(items => items.map(item => item.key === key ? { ...item, ...values } : item));
  if (!quote && (!view.printers.length || !view.products.length)) return <div className="info">
    {!view.printers.length ? 'Cadastre uma impressora ativa em Produção → Impressoras.' : 'Monte a ficha técnica de um produto fabricado em Cadastros → Produtos.'}
  </div>;
  return <Form label={quote ? 'Salvar alterações' : 'Criar orçamento'} cancel="Cancelar" action={async values => {
    const slots = platesPayload(plates, true, plateProducts);
    const text = (name: string) => String(values.get(name) ?? '');
    await api('quotes' + (quote ? '/' + quote.id : ''), {
      customerName: text('customerName'), customerContact: text('customerContact'), title: text('title'), description: text('description'),
      details: details.map(({ label, value }) => ({ label, value })),
      deliveryDays: wholeOrNull(text('deliveryDays'), 'o prazo de entrega'),
      colorBrands: colorBrands(selections), slots, validUntil: text('validUntil'), notes,
      manualExpenses: expenses.map(({ title, value }) => ({ title, value })), extraInputs: extraPayload(extras),
      discountPercent: discount.trim() || '0', paymentMethodId: paymentId || null, feePercent: fee.trim() || null,
      items: rows.map(row => ({
        productId: row.productId, quantity: row.quantity, fromStock: row.fromStock?.trim().replace(',', '.') || '0', salePrice: row.salePrice.trim(),
        ...(seeCosts ? { marginPercent: row.marginPercent.trim() || null } : {}),
        ...(seeCosts && touched.has(row.productId) ? {
          recipe: recipes[row.productId] ? recipePayload(recipes[row.productId]!, products.find(item => item.id === row.productId)?.sku ?? '') : null,
        } : {}),
      })),
    }, quote ? 'PATCH' : 'POST');
    await done(quote ? 'Orçamento atualizado.' : 'Orçamento criado.');
    closePanel?.();
  }}>
    <FormBlock title="Cliente">
      <div className="form-grid">
        <Field name="customerName" label="Nome" defaultValue={quote?.customerName} />
        <Field name="customerContact" label="Contato" required={false} placeholder="Telefone, e-mail ou rede social" defaultValue={quote?.customerContact ?? undefined} />
      </div>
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
          const stock = Number((row.fromStock ?? '').replace(',', '.')) || 0;
          const total = Number(row.quantity.replace(',', '.')) || 0;
          return <>
            <div className="form-grid">
              <label>{'Do estoque' + (product ? ' (' + products.find(item => item.id === row.productId)?.symbol + ')' : '')}
                <input aria-label={'Peças do estoque de ' + label} inputMode="decimal" placeholder="0" value={row.fromStock ?? ''}
                  onChange={event => setRows(items => items.map(item => item.key === row.key ? { ...item, fromStock: event.target.value } : item))} />
                <span className="hint">{stock > total ? 'Passa da quantidade do produto.' : 'A produzir: ' + quantity(produced(row) || '0')
                  + (free !== undefined ? ' · livre no estoque: ' + quantity(free) : '')}</span>
                {(() => {
                  const estimate = quote?.budget?.items.find(item => item.productId === row.productId);
                  return estimate && Number(estimate.fromStock) > 0 && <span className="hint with-help">Custo por peça salvo: {brl(estimate.unitCost)}, média do estoque e da produção.
                    <MixedCostHelp cost={estimate} symbol={products.find(item => item.id === row.productId)?.symbol ?? ''} /></span>;
                })()}
                {free !== undefined && stock > Number(free) && <span className="hint" role="alert"><strong>Passa do saldo livre.</strong> A aprovação recusa se o saldo não cobrir as peças do estoque.</span>}</label>
            </div>
            <ProductColors product={label} lines={selectionLines(own)}>
              <ColorBrands selections={own} chosen={brands} product={product?.name ?? ''} choose={(colorId, inputId) => setBrands(items => ({ ...items, [colorId]: inputId }))}
                hint="A marca define o custo do orçamento e vai para a ordem quando ele é aprovado. O cliente vê só a cor." />
            </ProductColors>
            {seeCosts && <RecipeEditor product={label} draft={recipes[row.productId] ?? null} base={product?.recipe} wastePercent={product?.wastePercent}
              inputs={recipeInputs.filter(input => !rows.some(other => other.productId === input.id))} colors={view.colors}
              change={draft => { setRecipes(items => ({ ...items, [row.productId]: draft })); setTouched(items => new Set(items).add(row.productId)); }} />}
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
        onClick={() => setDetails(items => [...items, { key: Math.max(-1, ...items.map(item => item.key)) + 1, label: '', value: '' }])}>
        <Plus size={16} aria-hidden="true" />Adicionar detalhe</button>
    </FoldableBlock>
    <FormBlock title="Produção e prazo">
      <PrintPlates products={plateProducts} forecast path="quotes/schedule" plates={plates} setPlates={setPlates} printers={printers} ignoreQuoteId={quote?.id}
        suggestion={timeSuggestion} blocked={blocked} setBlocked={setBlocked} />
      <p className="hint">O início previsto não reserva a impressora nem aparece para o cliente. No prazo de entrega, considere também acabamento, embalagem e envio.</p>
      <div className="form-grid">
        <Field name="deliveryDays" label="Prazo de entrega (dias)" inputMode="numeric" required={false} defaultValue={quote?.deliveryDays?.toString()} />
        <Field name="validUntil" label="Válido até" type="date" defaultValue={quote?.validUntil ?? validitySuggestion(view.quoteValidityDays)}
          hint={quote ? undefined : 'Sugerido pelo cadastro da empresa: ' + view.quoteValidityDays + ' dias.'} />
      </div>
    </FormBlock>
    <FoldableBlock title="Insumos extras" filled={extras.length > 0} summary={extrasSummary(extras, extraOptions)}
      hint="O que vai na peça sem estar na ficha técnica, como um saquinho. Entra no custo, vira consumo da ordem na aprovação e o cliente não vê.">
      <ExtraLines rows={extras} setRows={setExtras} inputs={extraOptions} productIds={rows.map(row => row.productId)} total />
    </FoldableBlock>
    <FoldableBlock title="Despesas" filled={expenses.length > 0} summary={expensesSummary(expenses.map(row => row.value))}
      hint="As despesas de compra dos insumos entram sozinhas no custo. Adicione aqui o que for só deste orçamento. O cliente não vê despesas.">
      <ExpenseLines expenses={expenses} setExpenses={setExpenses} />
    </FoldableBlock>
    <FoldableBlock title="Pagamento e observação interna" filled={Boolean(paymentId || discount.trim() || fee.trim() || notes.trim())}
      summary={saleSummary({ total: sale?.total, payment: payment?.name, discount, notes })}>
      <SaleFields discount={discount} setDiscount={setDiscount} payments={payments} paymentId={paymentId} setPaymentId={setPaymentId} fee={fee} setFee={setFee} sale={sale} />
      <label>Observação interna<input name="notes" placeholder="Não aparece no PDF" value={notes} onChange={event => setNotes(event.target.value)} /></label>
    </FoldableBlock>
  </Form>;
}
