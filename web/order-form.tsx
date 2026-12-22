import { useEffect, useState } from 'react';
import { Plus } from 'lucide-react';
import { ColorBrands, ProductColors, selectionLines } from './color-brands';
import { colorBrands, colorSelections } from './color-choice';
import { CustomerChoice, CustomerPicker } from './customer-picker';
import { expensesSummary, saleEstimate, saleSummary, suggestedMinutes } from './format';
import { blankLine, ExpenseLines, ExpenseRow, ExtraLines, extraPayload, extrasSummary, LineRow, ProductLines, SaleFields } from './order-sections';
import type { Order, OrdersView } from './orders';
import { ConsumptionOption, PlateSource, platesFrom, platesPayload, PrintPlate, PrintPlates } from './print-plates';
import { applyDraft, FromQuotes, noQuotes, QuoteDraft } from './quote-import';
import { QuotePicker } from './quote-picker';
import { api, brl, FoldableBlock, Form, FormBlock, Loading, message, useClosePanel } from './ui';

const orderRows = (order: Order): LineRow[] => order.items.map((item, key) => ({
  key, productId: item.productId, quantity: item.planned, salePrice: item.salePrice ?? '', marginPercent: item.marginPercent ?? '',
  extras: item.extras.map((row, index) => ({ key: index, inputId: row.inputId, quantity: row.quantity })),
}));
const noCustomer: CustomerChoice = { customerId: null, customerName: '', customerContact: '' };

/**
 * Creates an order or, when one is given, edits it while it is still planned. The plates come pending: each one is scheduled
 * later, on its printer's calendar, and a plate that already had a time keeps it.
 * `importQuotes` lets a new order come from quotes, which approves them; it needs quotes:operate too.
 * `quoteIds` brings those quotes as soon as the form opens, as the list of quotes does.
 */
export function OrderForm({ view, order, seeCosts, importQuotes = false, quoteIds, done }: {
  view: OrdersView; order?: Order; seeCosts: boolean; importQuotes?: boolean; quoteIds?: string[]; done: (text: string) => Promise<void>;
}) {
  const [rows, setRows] = useState<LineRow[]>(() => order ? orderRows(order) : [blankLine(0)]);
  const [plates, setPlates] = useState<PrintPlate[]>(() => platesFrom(order?.slots));
  const [customer, setCustomer] = useState<CustomerChoice>(() => order?.customerName || order?.customerId
    ? { customerId: order.customerId, customerName: order.customerName ?? '', customerContact: order.customerContact ?? '' } : noCustomer);
  const [hasCustomer, setHasCustomer] = useState(() => Boolean(order?.customerName || order?.customerId));
  const [discount, setDiscount] = useState(() => order && Number(order.sale.discountPercent) > 0 ? order.sale.discountPercent : '');
  const [paymentId, setPaymentId] = useState(order?.sale.paymentMethodId ?? '');
  const [fee, setFee] = useState(() => order?.sale.customFee ? order.sale.feePercent : '');
  const [expenses, setExpenses] = useState<ExpenseRow[]>(() => (order?.expenses ?? [])
    .filter(row => row.source === 'MANUAL').map((row, key) => ({ key, title: row.title, value: row.value, charged: Boolean(row.charged), productId: row.productId ?? '' })));
  const [typedExpenses, setTypedExpenses] = useState<Record<string, string | null>>({});
  // The brand chosen for each color of the plates. A color the order already uses starts from its brand.
  const [newBrands, setNewBrands] = useState<Record<string, string>>({});
  const [notes, setNotes] = useState(order?.notes ?? '');
  const [draft, setDraft] = useState<QuoteDraft | null>(null);
  const [fromQuotes, setFromQuotes] = useState<FromQuotes>(noQuotes);
  const [picking, setPicking] = useState(false);
  const closePanel = useClosePanel();
  /** Swaps what came from the previous quotes for the new draft, keeping what was typed by hand. */
  function bringQuotes(next: QuoteDraft | null) {
    const form = applyDraft({ rows, expenses }, fromQuotes, next);
    setRows(form.rows);
    setPlates(() => form.plates);
    setExpenses(form.expenses);
    setFromQuotes(form.from);
    setNewBrands(items => ({ ...Object.fromEntries(Object.entries(items).filter(([id]) => !draft?.colorBrands.some(row => row.colorInputId === id))), ...form.brands }));
    if (next?.paymentMethodId) setPaymentId(next.paymentMethodId);
    if (next?.feePercent) setFee(next.feePercent);
    // The customer follows the quotes while nobody typed another one.
    const typed = customer.customerId || customer.customerName.trim();
    const fromDraft = draft && (customer.customerId === draft.customerId && customer.customerName === (draft.customerName ?? ''));
    if (!typed || fromDraft) {
      const chosen = next?.customerName ? { customerId: next.customerId, customerName: next.customerName, customerContact: next.customerContact ?? '' } : noCustomer;
      setCustomer(chosen);
      setHasCustomer(Boolean(chosen.customerName));
    }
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
  // An order may keep a printer, method, product or input that has since left the active lists.
  const printers = [...view.printers, ...(order?.slots ?? []).map(slot => slot.printer)
    .filter((printer, index, list) => !view.printers.some(row => row.id === printer.id) && list.findIndex(row => row.id === printer.id) === index)];
  const payments = order?.sale.paymentMethodId && !view.paymentMethods.some(row => row.id === order.sale.paymentMethodId)
    ? [...view.paymentMethods, { id: order.sale.paymentMethodId, name: order.sale.paymentName ?? 'Forma inativa', feePercent: order.sale.feePercent }] : view.paymentMethods;
  const products = [...view.products, ...(order?.items ?? []).filter(item => !view.products.some(row => row.id === item.productId))
    .map(item => ({ id: item.productId, sku: item.sku, name: item.name, symbol: item.symbol, salePrice: item.salePrice, marginPercent: item.marginPercent, printerId: null }))];
  const inputs = [...view.inputs, ...(order?.inputs ?? []).filter(input => !view.inputs.some(row => row.id === input.inputId))
    .map(input => ({ id: input.inputId, sku: input.sku, name: input.name, symbol: input.symbol }))];
  const productIds = rows.map(row => row.productId);
  // Each color starts from the brand the order already uses for it.
  const usedBrands = Object.fromEntries((order?.inputs ?? []).flatMap(input => input.parts.flatMap(part => part.colorInputId ? [[part.colorInputId, input.inputId]] : [])));
  const chosenBrands = { ...usedBrands, ...newBrands };
  const selections = colorSelections(rows, view.products, view.colors, chosenBrands);
  /** A new brand for a color reaches the plates that still carried the old one. */
  function chooseBrand(colorId: string, inputId: string) {
    setNewBrands(items => ({ ...items, [colorId]: inputId }));
    setPlates(items => items.map(plate => ({ ...plate, inputs: plate.inputs.map(row => row.source === 'c:' + colorId ? { ...row, brandId: undefined } : row) })));
  }
  const inputExpenses = (order?.expenses ?? []).filter(row => row.source === 'INPUT' && (order?.inputs ?? []).some(input => input.inputId === row.inputId
    && input.parts.some(part => productIds.includes(part.productId))));
  const expenseValue = (row: typeof inputExpenses[number]) => {
    const typed = typedExpenses[row.inputId!];
    return typed ?? (typed === null ? row.suggested ?? '' : row.value);
  };
  const expenseValues = [...inputExpenses.map(expenseValue), ...expenses.map(row => row.value)];
  const payment = payments.find(method => method.id === paymentId);
  const charged = expenses.filter(row => row.charged).reduce((sum, row) => sum + (Number(row.value.trim().replace(',', '.')) || 0), 0);
  const sale = saleEstimate(rows, discount, fee.trim() ? fee : payment?.feePercent ?? '0', charged);
  const plateProducts: PlateSource[] = rows.flatMap(row => {
    const product = products.find(item => item.id === row.productId);
    const recipe = view.products.find(item => item.id === row.productId)?.recipe;
    return product && row.quantity.trim() && Number(row.quantity.replace(',', '.')) > 0
      ? [{ id: product.id, label: product.name, quantity: row.quantity, printerId: product.printerId, recipe }] : [];
  });
  // Any active input or recipe color may be consumed, except the order's own products.
  const consumptionOptions = (): ConsumptionOption[] => [
    ...inputs.filter(input => !productIds.includes(input.id)).map(input => ({ id: 'i:' + input.id, name: input.sku + ' · ' + input.name, symbol: input.symbol })),
    ...view.colors.map(color => ({ id: 'c:' + color.id, name: 'Cor · ' + color.label, symbol: color.symbol })),
  ];
  const timeSuggestion = plates.length === 1
    ? suggestedMinutes(rows.filter(row => row.productId).map(row => ({ quantity: row.quantity, printMinutes: view.products.find(item => item.id === row.productId)?.printMinutes })))
    : null;
  if (!order && (!view.printers.length || !view.products.length)) return <div className="info">
    {!view.printers.length ? 'Cadastre uma impressora ativa em Produção → Impressoras.' : 'Cadastre um produto fabricado em Cadastros → Produtos.'}
  </div>;
  return <Form label={order ? 'Salvar alterações' : 'Criar ordem'} cancel="Cancelar" action={async () => {
    const slots = platesPayload(plates, plateProducts, { starts: true });
    if (hasCustomer && !customer.customerId && !customer.customerName.trim()) throw new Error('Informe o nome do cliente ou escolha um cliente cadastrado.');
    const who = hasCustomer ? customer : noCustomer;
    await api('production/orders' + (order ? '/' + order.id : ''), {
      colorBrands: colorBrands(selections), slots, notes, ...(order ? {} : { quoteIds: draft?.quotes.map(quote => quote.id) ?? [] }),
      customerId: who.customerId, customerName: who.customerName.trim() || null, customerContact: who.customerContact.trim() || null,
      manualExpenses: expenses.map(({ title, value, charged: bill, productId }) => ({
        title, value: value.trim().replace(',', '.'), charged: Boolean(bill), productId: productId || null,
      })),
      ...(order ? { inputExpenses: inputExpenses.filter(row => typedExpenses[row.inputId!] !== undefined).map(row => ({ inputId: row.inputId, value: typedExpenses[row.inputId!]?.trim() || null })) } : {}),
      discountPercent: discount.trim() || '0', paymentMethodId: paymentId || null, feePercent: fee.trim() || null,
      items: rows.map(row => ({
        productId: row.productId, quantity: row.quantity, extras: extraPayload(row.extras),
        ...(row.fromStock !== undefined ? { fromStock: row.fromStock.trim().replace(',', '.') || '0' } : {}),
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
    <FormBlock title="Cliente" hint="Opcional. Fica na ordem e na venda ligada a ela.">
      <label className="check"><input type="checkbox" checked={hasCustomer} onChange={event => setHasCustomer(event.target.checked)} />Ordem de um cliente</label>
      {hasCustomer && <CustomerPicker value={customer} onChange={setCustomer} />}
    </FormBlock>
    <FormBlock title="Produtos e cores">
      <ProductLines rows={rows} setRows={setRows} products={products} estimates={order?.budget?.items} seeCosts={seeCosts} scope="esta ordem"
        colors={(row, label) => {
          const product = view.products.find(item => item.id === row.productId);
          const own = selections.filter(({ color }) => product?.colors?.some(item => item.id === color.id));
          return <>
            {own.length > 0 && <ProductColors product={label} lines={selectionLines(own)}>
              <ColorBrands selections={own} chosen={chosenBrands} product={product?.name ?? ''} choose={chooseBrand}
                hint={'A marca vale para as placas que consomem a cor. ' + (order ? 'A sugestão é a marca que a ordem já usa.' : 'A marca com mais saldo livre já vem escolhida.')} />
            </ProductColors>}
            <details className="product-extras" open={Boolean(row.extras?.length)}>
              <summary>Insumos extras · {extrasSummary(row.extras ?? [], inputs)}</summary>
              <p className="hint">O que vai com as peças fora das placas, como um saquinho. Reserva estoque ao iniciar e sai com o produto.</p>
              <ExtraLines rows={row.extras ?? []} of={label} inputs={inputs} excluded={productIds}
                setRows={update => setRows(items => items.map(item => item.key === row.key ? { ...item, extras: update(item.extras ?? []) } : item))} />
            </details>
          </>;
        }} />
    </FormBlock>
    <FormBlock title="Placas" hint="Cada placa tem a sua impressora, tempo, perda e consumo. Depois de salvar, agende cada placa no calendário da impressora.">
      <PrintPlates products={plateProducts} plates={plates} setPlates={setPlates} printers={printers} suggestion={timeSuggestion}
        consumption={{ options: consumptionOptions, hint: 'Uma cor sem marca escolhida usa a marca indicada nas cores do produto. A perda da placa soma ao consumo.' }} />
    </FormBlock>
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
      <ExpenseLines expenses={expenses} setExpenses={setExpenses} chargeable
        products={rows.flatMap(row => products.filter(item => item.id === row.productId).map(item => ({ id: item.id, name: item.sku + ' · ' + item.name })))} />
    </FoldableBlock>
    <FoldableBlock title="Venda e observação" filled={Boolean(paymentId || discount.trim() || fee.trim() || notes.trim())}
      summary={saleSummary({ total: sale?.total, payment: payment?.name, discount, notes })}>
      <SaleFields discount={discount} setDiscount={setDiscount} payments={payments} paymentId={paymentId} setPaymentId={setPaymentId} fee={fee} setFee={setFee} sale={sale} />
      <label>Observação<input name="notes" placeholder="Pedido, cliente ou lote" value={notes} onChange={event => setNotes(event.target.value)} /></label>
    </FoldableBlock>
  </Form>;
}
